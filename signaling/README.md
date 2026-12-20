# broadcast-signaling

A Cloudflare Worker with four SQLite-backed Durable Object classes, shared by
the Palikkaharrastajat apps:

| Class | Binding | Route | Used by | Purpose |
|-------|---------|-------|---------|---------|
| `Room` | `ROOMS` | `GET /room/:id` (WebSocket) | notes `web/` (live preview), brick-play (`#/watch`, `#/play` + `#/grid`), brick-racer, brick-sails | WebRTC signaling relay: SDP offers/answers and ICE candidates between one broadcaster and its viewers. Content travels peer-to-peer and never reaches the Worker. |
| `CollabRoom` | `COLLAB_ROOMS` | `POST /collab/create`, `GET /collab/:id` (WebSocket) | notes `web/` | Yjs collaborative editing with SQLite persistence and compaction. |
| `CompetitionRoom` | `COMPETITIONS` | `POST /competition/create`, `GET /competition/:id` (WebSocket) | brick-play competitions ("Kisa") | Server-authoritative timed building competition: seats, clock, starter kit, kit enforcement and final builds. |
| `CompetitionQuota` | `COMPETITION_QUOTA` | (internal, DO RPC) | `/competition/create` | Global singleton: create quota and the per-IP TOTP failure lockout. |

Plus `GET /turn-credentials` (STUN and optional Cloudflare TURN ICE servers).

Everything is sized for the Workers **Free** plan: the classes are SQLite-backed
(`new_sqlite_classes`, the form the Free plan requires) and the WebSocket
Hibernation API keeps billed duration low.

- [Routes](#routes)
- [WebRTC signaling (`Room`)](#webrtc-signaling-room)
- [Collaborative editing (`CollabRoom`)](#collaborative-editing-collabroom)
- [Competition rooms (`CompetitionRoom`)](#competition-rooms-competitionroom)
- [Rate limiting and quotas](#rate-limiting-and-quotas)
- [Competition TOTP (organizer verification)](#competition-totp-organizer-verification)
- [Configuration: bindings, migrations, variables and secrets](#configuration-bindings-migrations-variables-and-secrets)
- [Origin allowlist and CORS](#origin-allowlist-and-cors)
- [Local development](#local-development)
- [Tests](#tests)
- [Deploy](#deploy)
- [Wire the clients to it](#wire-the-clients-to-it)

---

## Routes

| Method & path | Handler | Notes |
|---------------|---------|-------|
| `OPTIONS *` | Worker | CORS preflight; `403` for a disallowed `Origin`, else `204`. |
| `GET /turn-credentials` | Worker | `{ iceServers }`; other methods → `405` (`Allow: GET, OPTIONS`). |
| `GET /room/{id}?role=broadcaster\|viewer[&takeover=1]` | `Room` | WebSocket; id `[A-Za-z0-9]{4,12}`. |
| `POST /collab/create` | Worker → `CollabRoom` | `503` when `COLLAB_ENABLED="false"`. |
| `GET /collab/{id}?token=…` | `CollabRoom` | WebSocket (or JSON probe without `Upgrade`). |
| `POST /competition/create` | Worker → `CompetitionQuota` → `CompetitionRoom` | See [Competition rooms](#competition-rooms-competitionroom). |
| `GET /competition/{id}` | `CompetitionRoom` | WebSocket; id `[A-Za-z0-9]{4,16}`, not `CREATE`. |
| anything else | Worker | `404`. |

Room ids are case-insensitive: each class maps `id.toUpperCase()` to its own
Durable Object (`idFromName`), so the same id in different classes never clashes.
Every route checks the `Origin` header (see [Origin allowlist](#origin-allowlist-and-cors)).

---

## WebRTC signaling (`Room`)

`wss://<worker-host>/room/{roomId}?role=broadcaster|viewer`

- **Single broadcaster**: a second `role=broadcaster` while one is open gets
  `409 Conflict` ("Broadcaster already connected"), preventing room hijacking.
- **Stale broadcaster takeover**: broadcasters may send a `ping` text frame every
  10 s, answered `pong` by the WebSocket auto-response (without waking the
  object). A broadcaster connecting with `&takeover=1` replaces an open
  broadcaster whose last `ping` is older than 25 s (`BROADCASTER_STALE_MS`
  overrides this, for tests). A broadcaster that never pinged is never replaced.
- **Relay**: the broadcaster gets `viewer_join` / `viewer_leave` / `viewers{count}`;
  it sends `offer` / `candidate` addressed by `viewerId` and `close` (viewers get
  `closed`); viewers send `answer` / `candidate`, forwarded with their `viewerId`.
  Text frames ≤ 64 KB, JSON objects only, fields validated before relaying.
- **No storage**: state lives in the sockets (tags + attachments). An orphan
  idle alarm (15 min) is only scheduled while viewers wait without a
  broadcaster; it closes them with `1001 idle timeout`.
- A non-WebSocket request gets `426 Expected WebSocket`.

---

## Collaborative editing (`CollabRoom`)

Real-time Yjs collaboration (`y-protocols/sync`, awareness relay) for the notes editor.

- `POST /collab/create` with `{ "roomId", "token", "initialMarkdown"? }`:
  `roomId` 4–16 alphanumerics (not `CREATE`), `token` ≥ 16 characters,
  `initialMarkdown` ≤ 512 KB. Returns `200 { ok: true, roomId }`, `409` if the
  room exists, `400` on invalid input, `503` when `COLLAB_ENABLED="false"`.
- `wss://<worker-host>/collab/{roomId}?token={token}`: the SHA-256 of `token` must
  match `meta.token_hash` (`401` otherwise, `404` unknown room, `429` when 20
  sockets are open). Without `Upgrade` a valid token gets the JSON probe
  `{ ok, activeConnections, maxConnections: 20 }`.
- Binary frames ≤ 512 KB (larger ones close the socket with `1009`; the close
  reason text still says "256 KB"); text frames are ignored.
- SQLite: `meta(token_hash, created_at)` and `updates(update_data BLOB, created_at)`.
  On wake the updates are replayed; above 50 rows, and when the last
  collaborator leaves, they are compacted into one snapshot in a transaction.
- Retention: when the last socket closes an alarm is set for 7 days; a reconnect
  deletes it; when it fires the storage is deleted.
- Kill switch: `COLLAB_ENABLED = "false"` makes both collab routes return `503`
  (with CORS headers) while everything else keeps working.

---

## Competition rooms (`CompetitionRoom`)

Timed building competitions for brick-play. The normative protocol is
`brick-play/docs/plans/competition-mode.md` (§3 wire protocol, §4 payloads,
§13–§15 limits and TOTP); this is a summary of what the Worker implements.

### Create: `POST /competition/create`

```json
{ "roomId": "K7P2X4Q", "hostKey": "<22–64 base64url>",
  "settings": { "maxParticipants": 20, "startAt": 1766152800000, "buildMinutes": 15,
                "namesShown": false },
  "starter": "<standard base64 of the uncompressed BF v1 payload, ≤ 40000 chars>",
  "totp": "123456" }
```

Checks, in order: origin (`403`), method (`405`), TOTP secret well-formed (`500
server_misconfigured`), per-IP create limit, body ≤ 48 KB,
JSON, fields (`400 bad_request`: roomId `^[A-Za-z0-9]{4,16}$` not `CREATE`,
hostKey `^[A-Za-z0-9_-]{22,64}$`, maxParticipants 1–50, buildMinutes 1–120,
`namesShown` a boolean when present (absent → `true`, see [Names toggle](#names-toggle-privacy)),
`now − 15 min ≤ startAt ≤ now + 7 days`; a past `startAt` — a slow host
clock — is stored as `now`), starter (`400 bad_starter`: must decode; free mode
→ kind `free`; puzzle with a kit block → kind `set`; refused: puzzle without a
kit block, a set starter with an empty kit or a kit count of 0, one that
violates its own kit, or one with glued yaw rotations), then either the TOTP gate (`403 totp_required` / `403 totp_invalid` /
`429 rate_limited`) or the global quota (`429 quota_exceeded`), and finally
`409 {"code":"exists"}` if the id is taken.

Success: `201 { ok: true, roomId, kind, settings: { maxParticipants, startAt, endAt, buildMinutes, namesShown }, now }`.
Errors are `{ "error": "<message>", "code": "<code>" }` (the origin `403` is plain text).

The host key is stored only as a SHA-256 hash and is sent later in a WebSocket
message (`host_auth`), never in a URL query.

### WebSocket: `GET /competition/{roomId}`

No query parameters; any other method than `GET` is `405` (rooms are created
only through `POST /competition/create`, whose request to the room carries an
internal marker header). The upgrade is always accepted; an unknown room gets
`error not_found` and close `4004` without touching storage. The first frame is
`welcome { roomId, now, kind, settings, seatsTaken, starter, stage }`. Client `ping`
text frames get `pong` from the auto-response (not billed as a wake).

| Client → server | From | Effect |
|-----------------|------|--------|
| `join { token, name? }` | pending | Known token → `joined` (resumed; the older socket of that seat closes `4001`). Unknown: after the end `ended`; no valid name `name_required`; capacity used `full`; kicked token `kicked` + `4003`; else a new seat. |
| `spectate` | pending | One full `seat` per non-kicked seat, then `counts`. > 200 spectators → `full_spectators` + `4008`. |
| `host_auth { hostKey }` | spectator | Constant-time hash compare → `host_ok` + `names { shown, names }` (every non-kicked seat's name: the spectate sync before it was public), or `forbidden`. |
| `model { b, seq? }` | participant | Before the start `not_started { retryInMs }` (time until `startAt`; the client keeps the model and sends it again); `ended` after `endAt + 5 s`; `throttled { retryInMs }` within 2 s of the seat's last accepted model; identical model → `accepted` only (no store, no fan-out); else decoded and validated — `error rejected_build { reason, detail? }` + `resync { model, modelAt? }`, or stored, acknowledged with `accepted { seq?, modelAt, bricks }` and fanned out to spectators as `seat` with server-computed `bricks`. |
| `thumb { t, seq? }` | participant | `data:image/(webp\|jpeg);base64,…` ≤ 60000 chars; same start/end rules as `model`; floor 10 s; ignored (no reply) before the seat's first accepted model; fanned out as `seat` with `thumb`. No `accepted`. |
| `rename { name }` | participant | Until `endAt`; fanned out (while names are hidden, to hosts only). |
| `kick { seat }` | host | Seat marked kicked (frees capacity, token can't return), its sockets get `kicked` + `4003`, spectators `seat_removed` + `counts`. |
| `start_now` / `end_now` | host | Waiting only / building only; `settings { now, settings }` to everyone. |
| `extend { minutes }` | host | "+5 min" (phase 2 F5). `minutes` is an integer 1–10 (else `bad_request`; the UI sends 5). Building only (waiting or ended → `invalid_state`; no reopening after the end). `buildMinutes + minutes > 120` → `limit_reached`. Else `endAt += minutes · 60000` and `buildMinutes += minutes`, written to meta with the new purge time (end + 7 d, or + 2 h if nobody ever joined), the end + grace alarm is re-armed, the quota's active window moves to the new `endAt`, and `settings { now, settings }` goes to everyone. |
| `names_set { shown }` | host | The names toggle (phase 2 F2). `shown` must be a boolean (else `bad_request`); any phase; idempotent. Written to meta at once, then `names { shown, names }` to every spectator — all names to hosts, and to everyone when `shown`; `names: []` to non-hosts when hidden — then `settings` to everyone. |
| `stage_set { view?, spotlightSeat?, intervalMs? }` | host | Presentation state (phase 2 F0/F1). `view` ∈ `grid`, `spotlight`; `spotlightSeat` a non-kicked seat or `null` (auto-cycle); `intervalMs` ∈ 8000, 15000, 30000. At least one field; anything else → `bad_request`. Setting `spotlightSeat` or `intervalMs` restarts the cycle (`since = now`). `v++`, then `stage` to everyone. |

Host commands (`kick`, `start_now`, `end_now`, `extend`, `names_set`, `stage_set`) need a spectator socket
that passed `host_auth`; from anyone else they get `forbidden`. Their errors
carry no `seq`/`frame` (those are only for `model`/`thumb` replies). A
`settings` frame whose `endAt` grew while building is how clients learn of an
extension (there is no separate frame).

`seq` is a per-socket increasing integer chosen by the client (a non-negative
safe integer; anything else is treated as absent). Every reply to a `model` or
`thumb` frame echoes it: `accepted`, and every `error` for that frame
(`not_started`, `throttled`, `ended`, `rejected_build`, `too_large`,
`bad_request`, `not_joined`, `kicked`). Errors also carry `frame: "model" | "thumb"`,
so a `throttled` says which kind to retry. A `too_large` frame over 64 KiB is
not parsed; its `type`/`seq` are found by a plain scan when present. Frames
without `seq` get replies without `seq` (older clients).

Server → client: `welcome`, `joined { seat, anon, name, resumed, now, settings, model?, bricks, modelAt? }`
(always the participant's own name),
`accepted { seq?, modelAt, bricks }` (to the participant, for every accepted model, including an unchanged one), `resync`, `settings`, `seat { seat, anon, name?, online, bricks, modelAt?, model?, thumbAt?, thumb? }`
(full on spectate, partial afterwards; `name` only when the recipient may see names), `seat_removed`, `counts { seatsTaken,
maxParticipants, online, spectators }` (≤ 1/s), `host_ok`, `names { shown, names: [{ seat, name }] }` (spectators),
`stage { v, view, spotlight: { seat, since, intervalMs } }` (everyone), `error { code, message?, retryInMs?, reason?, detail?, frame?, seq? }`.

Error codes: `bad_request`, `too_large` (frame > 64 KiB, model > 40000, thumb > 60000),
`not_found`, `full`, `full_spectators`, `ended`, `name_required`, `kicked`,
`throttled`, `forbidden`, `not_joined`, `invalid_state`, `rejected_build`,
`rate_limited`, `not_started`, `limit_reached` (`extend` past the 120-minute total). HTTP-only codes: `exists`, `bad_starter`, `quota_exceeded`,
`totp_required`, `totp_invalid`, `server_misconfigured`.
`rejected_build.reason` ∈ `malformed`, `too_many_parts` (> 3000 placements),
`mode_changed`, `kit_changed`, `not_in_kit`, `kit_exceeded`, `glued_changed`,
`submodels_changed`.

Close codes: `4001` replaced by a newer socket of the same seat, `4003` kicked,
`4004` not found, `4008` too many spectators, `4029` rate limited, `1001` purged.

### Names toggle (privacy)

`settings.namesShown` decides whether participant names leave the server for
anyone but the host. The brick-play share dialog creates competitions with
`namesShown: false` (children's names stay off projected and shared screens);
a create without the field — a stage-1 client, which requires `name` — gets
`true`, and so do rooms created before the toggle existed. The host can switch
it at any time with `names_set`.

One rule (`nameVisible`): a socket that passed `host_auth`, or any socket while
`namesShown`, gets names; otherwise `name` is omitted everywhere it would flow
to that socket: the spectate sync, `seat` fan-out (joins, models, thumbnails,
online flips — serialised once per audience, host and public), renames (sent
to hosts only while hidden) and `names` frames. `joined` always carries the
participant's own name; participants never receive other seats. `seat_removed`
and `counts` carry no names. Export is client-side and uses what the client
holds, so it follows the toggle. Turning names off cannot recall names already
sent: non-host clients drop the names they hold when a `settings`/`names` frame
says `shown: false`, and the server sends none until they are shown again.

Every seat has a display number `anon` (in `seat` and `joined`): random in
1..maxParticipants, unique among non-kicked seats, fixed when the seat is
created. Clients label a seat without a name "Rakennelma {anon}" / "Build {anon}"
— the seat number would reveal the join order.

### Stage (presentation state)

One `stage` object per room, driven by the host (typically from a phone on the
host link) and followed by every socket — a projector opens the *spectator*
link in presentation mode and never needs the host key:
`{ v, view: "grid" | "spotlight", spotlight: { seat: int | null, since, intervalMs } }`.
Default: `v 0`, `grid`, `seat null`, `since` = creation time, `15000`. With
`seat: null` the clients rotate the spotlight themselves —
`eligible[floor((serverNow − since) / intervalMs) mod n]` over the non-kicked
seats with a model ordered by `anon` — so there are no server timers or writes
per rotation. Kicking the pinned seat unpins it (`v++`, `since = now`,
broadcast). `v` grows with every change; frames on one socket arrive in order,
so clients simply apply each `stage` (after an eviction before the flush, `v`
can restart from the last written value). Late joiners get the current stage in `welcome.stage`.

### Kit enforcement

`src/brick-payload.ts` is a TypeScript port of brick-studio's
`Studio.HashPayload` decoder (stricter than the Elm one: unknown flag bits,
out-of-range indices, rotation mode 3, orthogonal index > 23, varints > 5 bytes,
|coordinate| > 2²⁴, truncation and trailing bytes are all `malformed`). In a
`set` competition each build must keep puzzle mode and the starter's exact kit,
keep the glued base unchanged (part, colour, exact position, rotation mode and
base, yaw/quaternion within ±2), keep the starter's submodels with no unglued
submodel references, and use loose parts only from the kit within its counts.
Free competitions only check well-formedness and size. The shared fixtures
(`scripts/fixtures/competition-payloads.json`, a byte-identical copy of
`brick-play/tests/fixtures/competition-payloads.json`) keep the Elm and TS codecs
in lockstep.

### Storage, hibernation, write coalescing, purge

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
-- room_id, host_key_hash, kind, starter, max_participants, build_minutes,
-- start_at, end_at, created_at, purge_at, created_by (TOTP label or ""),
-- names_shown (0/1), stage (JSON), schema (2)
CREATE TABLE seats (seat INTEGER PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, anon INTEGER, joined_at INTEGER NOT NULL, kicked INTEGER NOT NULL DEFAULT 0,
  bricks INTEGER NOT NULL DEFAULT 0, model TEXT, model_at INTEGER, thumb TEXT, thumb_at INTEGER);
```

- On wake the constructor reloads `meta`, the seat summaries (not the model and
  thumbnail blobs) and re-decodes the starter; each socket's attachment holds
  `{ role, seat?, host?, lastModelAt?, lastThumbAt?, budget }`.
- Seat tokens and the host key are stored as SHA-256 hex only.
- Accepted models/thumbnails are fanned out immediately and written lazily: one
  `UPDATE` per dirty seat from an in-memory timer 10 s later (not a storage alarm:
  the pending timer keeps the object from hibernating, which would discard the
  unwritten builds, and saves a billed `setAlarm` per cycle), and synchronously on
  `end_now`, when a participant disconnects and at `endAt + 5 s`. An eviction
  (deploy, crash) before a flush can lose ≤ 10 s of a build (the client's next push heals it).
- Stage changes are coalesced the same way: a dirty flag rides the 10 s flush
  timer (≤ 1 meta row per 10 s however fast the host taps), and is also written
  on `end_now`, when a host socket closes, when a participant disconnects and by
  the alarm. Losing ≤ 10 s of stage on eviction is harmless. The names toggle is
  privacy state and is written at once.
- Schema migration: rooms created before phase 2 stage 2 (no `meta.schema`) are
  migrated lazily when they load — `ALTER TABLE seats ADD COLUMN anon` (guarded
  by `pragma_table_info`), `anon = seat` for existing rows, `schema = 2` — one
  small write per legacy room. Missing `names_shown` reads as shown, a missing
  `stage` as the default. Unknown rooms are never touched. No Durable Object
  migration tag is needed (SQLite columns aren't class migrations).
- The alarm also fires at `endAt + 5 s` (final flush) and at `purge_at`:
  `endAt + 7 days`, or `endAt + 2 hours` if nobody ever took a seat. Purging
  closes every socket with `1001 purged` and deletes all storage.

---

## Rate limiting and quotas

| Limit | Where | Scope | Over the limit |
|-------|-------|-------|----------------|
| 5 creates / 60 s per IP | `COMPETITION_CREATE_LIMITER` (Workers Rate Limiting) | always (with or without TOTP) | `429 rate_limited` |
| 120 WebSocket upgrades / 60 s per IP | `COMPETITION_WS_LIMITER` | always | `429 rate_limited` (before the upgrade) |
| 30 creates per UTC day, 10 active competitions | `CompetitionQuota` (`COMPETITION_DAILY_CREATES`, `COMPETITION_MAX_ACTIVE`) | **only without TOTP seeds** | `429 quota_exceeded` |
| 5 failed TOTP codes per IP per rolling hour, while the quota object stays in memory (see below) | `CompetitionQuota` (in memory) | with TOTP seeds | `429 rate_limited` (checked before the code) |
| 10 msg/s burst, 60 msg / 10 s sustained | `CompetitionRoom`, per socket | always | `error rate_limited` + close `4029` |
| 5 `join` + `host_auth` attempts | per socket | always | `error rate_limited` + close `4029` |
| 3 messages while pending (not joined/spectating) | per socket | always | `error rate_limited` + close `4029` |

- The per-IP key is `CF-Connecting-IP` (`"unknown"` if absent); IPv6 addresses
  are keyed by their /64 (one host controls a whole /64), IPv4-mapped IPv6 as
  the IPv4 address. The edge limits are skipped when their bindings are absent; local `wrangler dev` simulates them.
- "Active" = created and not yet past `endAt`; `start_now`/`end_now`/`extend` update the
  quota's end time, so ending a competition frees its slot and an extension keeps it. A create that fails
  after reserving (e.g. `409`) releases its reservation.
- Ping auto-responses don't count against the socket budget.
- The TOTP lockout lives in the quota object's memory, not in SQLite (a spray
  from many IPs can't burn the account's rows-written quota). It resets when
  the quota object is evicted, which can happen after a minute or two without
  requests. So the "5 per hour" holds only for guesses close together: an
  attacker who spaces guesses a few minutes apart may never be locked out and
  gets tens of guesses per hour per IP. The 5/min per-IP create edge limit
  (`COMPETITION_CREATE_LIMITER`) still applies to every guess, and a guess
  succeeds with probability ≈ 3·10⁻⁶ per configured seed. Each code costs one attempt, charged *before* the code is checked in a
  single synchronous call, so parallel requests can't overrun the limit; a
  correct code is refunded. More than 50 failed codes per hour across all IPs is logged
  (`console.warn`, visible in `npx wrangler tail`); there is no global lockout.

---

## Competition TOTP (organizer verification)

With the secret `COMPETITION_TOTP_SEEDS` set, creating a competition requires a
6-digit code from an authenticator app (RFC 6238: HMAC-SHA1, 30 s step,
±1 step accepted). Each organizer has their own labelled seed, so one can be
revoked without affecting the others. With TOTP on, the global create quota
is off; the gate, its per-IP failure lockout and the 5/min per-IP create limit
remain. Without the secret anyone on an allowed origin can create
competitions, within the quota.

The secret's format is comma-separated `label:BASE32SEED` entries, e.g.
`alice:JBSWY3DP…,bob:GEZDGNBV…`: label `[a-z0-9_-]{1,32}` (unique), seed RFC 4648
base32 of at least 16 bytes (`totp:new` makes 20). One malformed entry makes
every create fail with `500 server_misconfigured` (and an error in the log) —
the gate never fails open.

### 1. Generate a seed for an organizer

```bash
cd signaling
npm run totp:new -- alice                 # QR code in the terminal
npm run totp:new -- alice --out alice.png # also write a PNG (or .svg)
```

It prints the base32 seed, the
`otpauth://totp/Palikkaharrastajat:alice?secret=…&issuer=Palikkaharrastajat&algorithm=SHA1&digits=6&period=30`
URI, a **QR code** of that URI, and the `alice:SEED` entry for the secret.
Nothing is stored or sent; an image is written only with `--out` (mode 0600).
The QR code is generated locally (the `qrcode` dev dependency) — never use an
online QR generator, the URI contains the secret.

### 2. Add it to the organizer's authenticator app

In Aegis, Google Authenticator, 1Password, Bitwarden, Microsoft Authenticator or
similar, choose "add account → scan QR code" and scan the code from the
terminal (or the `--out` image). If scanning isn't possible, enter the seed
manually: time-based, SHA-1, 6 digits, 30 s. Do the scan in person or send the
image over a private channel, then delete the image and any copy of the seed
outside your password manager.

To show the QR code again for an **existing** seed — a second phone, or a
replaced one — use `totp:qr`. It asks for the seed without echoing it, so the
seed doesn't end up in shell history:

```bash
npm run totp:qr -- alice                  # prompts: Base32 seed for alice:
npm run totp:qr -- alice --out alice.svg  # also write an image
```

(`npm run totp:qr -- alice:SEED` also works, but leaves the seed in history.)

### 3. Set the secret

```bash
npx wrangler secret put COMPETITION_TOTP_SEEDS
# paste: alice:SEED_A
```

`secret put` **replaces the whole value** and deploys a new Worker version at
once. Keep the current list somewhere safe (a password manager entry): Cloudflare
won't show a secret's value again (`npx wrangler secret list` shows names only).

### 4. Verify

```bash
curl -s -X POST https://<worker-host>/competition/create \
  -H 'Content-Type: application/json' \
  -d '{"roomId":"CHECK1234","hostKey":"abcdefghijklmnopqrstuvwxyz012345","settings":{"maxParticipants":1,"startAt":'"$(date +%s)000"',"buildMinutes":1},"starter":"QkYBAAAAAAA="}'
# → {"error":"Verification code required","code":"totp_required"}
```

Adding `"totp":"<code from the app>"` returns `201` and creates a 1-minute test
competition (purged 2 h after its end, since nobody joined). The organizer's
label is stored in the competition's `created_by`.

### Add, revoke or rotate an organizer

- **Add**: `npm run totp:new -- bob` (shows bob's QR code), then `secret put` the full list
  `alice:SEED_A,bob:SEED_B`.
- **Revoke**: `secret put` the list without that entry. Codes from the removed
  seed stop working with the new deployment.
- **Rotate**: generate a new seed for the same label, enroll it in the app, then
  `secret put` the list with the old seed replaced. (Briefly listing both under
  different labels, e.g. `alice` and `alice2`, avoids a gap.)

### Turn it off

```bash
npx wrangler secret delete COMPETITION_TOTP_SEEDS
```

Creation is then open to every allowed origin again, and the global quota
(`COMPETITION_DAILY_CREATES`, default 30/day; `COMPETITION_MAX_ACTIVE`,
default 10) applies again; the 5/min per-IP create limit applies either way.

### Local testing

Put the secret in `signaling/.dev.vars` (gitignored; never commit it):

```
COMPETITION_TOTP_SEEDS=alice:GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
```

or pass it on the command line:
`npx wrangler dev --var COMPETITION_TOTP_SEEDS:alice:GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`.
That seed is the RFC 6238 test seed — use it only locally.

### Troubleshooting

- **`totp_invalid` for a code that looks right**: the phone's clock is off.
  The Worker accepts the previous, current and next 30 s step (about ±30–60 s
  of drift); turn on automatic time on the phone. Also check the app entry is
  TOTP/SHA-1/6 digits/30 s and matches the seed that is in the secret.
- **`429 rate_limited` on create** (with TOTP): 5 wrong codes from that IP in
  the last hour (for IPv6: from that /64). Wait for the oldest failure to age
  out (rolling hour). Other IPs are unaffected.
- **`500 server_misconfigured`**: the secret doesn't parse — a missing `:`,
  a label with capitals or spaces, a duplicate label, a seed that isn't base32 or
  is shorter than 16 bytes, or a trailing comma. `npx wrangler tail` shows the
  exact reason; `secret put` a corrected list.
- A code can be reused within its window (no replay blocking); the gate is meant
  to keep strangers from creating competitions, not to authenticate hosts —
  host actions need the per-competition host key.

---

## Configuration: bindings, migrations, variables and secrets

`wrangler.toml` declares:

- Durable Objects: `ROOMS` → `Room`, `COLLAB_ROOMS` → `CollabRoom`,
  `COMPETITIONS` → `CompetitionRoom`, `COMPETITION_QUOTA` → `CompetitionQuota`.
- Migrations: `v1` `Room`, `v2` `CollabRoom`, `v3` `CompetitionRoom` +
  `CompetitionQuota` (all `new_sqlite_classes`). Deploy `v3` before brick-play
  ships competitions.
- Rate limiting (`[[ratelimits]]`): `COMPETITION_CREATE_LIMITER` (namespace
  `2001`, 5 / 60 s) and `COMPETITION_WS_LIMITER` (namespace `2002`, 120 / 60 s).
  Namespace ids are arbitrary but must be unique per account.

| Name | Kind | Default | Meaning |
|------|------|---------|---------|
| `ALLOWED_ORIGINS` | var or secret | built-in list | Comma/whitespace-separated origin allowlist; replaces the defaults. |
| `TURN_KEY_ID`, `TURN_API_TOKEN` | secrets | unset | Cloudflare Realtime TURN key (see [TURN](#cloudflare-turn-optional)). |
| `COLLAB_ENABLED` | var | enabled | `"false"` disables the collab routes (`503`). |
| `BROADCASTER_STALE_MS` | var | `25000` | Test override of the `Room` takeover limit. |
| `COMPETITION_TOTP_SEEDS` | secret | unset (open) | `label:BASE32SEED,…`; enables the TOTP gate. |
| `COMPETITION_DAILY_CREATES` | var | `30` | Creates per UTC day (only without TOTP). |
| `COMPETITION_MAX_ACTIVE` | var | `10` | Concurrently active competitions (only without TOTP). |

Vars go in `[vars]` in `wrangler.toml` or `--var NAME:value` for `wrangler dev`;
secrets via `npx wrangler secret put NAME`, or `.dev.vars` locally.

---

## Origin allowlist and CORS

Every route checks the request's `Origin` (preventing Cross-Site WebSocket
Hijacking and cross-site use of the HTTP endpoints). Allowed origins get
`Access-Control-Allow-Origin: <origin>` and `Vary: Origin`; others get
`403 Forbidden origin`.

**Defaults** (`DEFAULT_ALLOWED_ORIGINS` in `src/cors.ts`, used when
`ALLOWED_ORIGINS` is unset or blank):

- `https://muistio.palikkaharrastajat.fi` (notes)
- `https://rakenna.palikkaharrastajat.fi` (brick-play)
- `https://pienajot.palikkaharrastajat.fi` (brick-racer)
- `https://ohoi.palikkaharrastajat.fi` (brick-sails)
- `https://kaupunki.palikkaharrastajat.fi` (brick-city)
- `https://kerhotila.palikkaharrastajat.fi` (kerhotila)

There are **no localhost defaults**. With the defaults, requests without an
`Origin` header (curl, scripts, the integration tests) are allowed.

**`ALLOWED_ORIGINS`** (comma- or whitespace-separated) **replaces** the defaults
— it is not additive — and then origin-less requests are rejected too. List
every origin you need, production and local:

```toml
[vars]
ALLOWED_ORIGINS = "https://example.com, https://preview.example.com"
```

or `npx wrangler secret put ALLOWED_ORIGINS`.

Preflight (`OPTIONS`) from an allowed origin returns `204` with
`Access-Control-Allow-Methods: GET, POST, OPTIONS`,
`Access-Control-Allow-Headers: Content-Type`,
`Access-Control-Expose-Headers: X-Turn-Status` and `Access-Control-Max-Age: 86400`.

---

## Local development

```bash
cd signaling
npm install
npx wrangler dev                     # http://localhost:8787
```

Browsers send an `Origin`, and there are no localhost defaults, so pass the dev
origins explicitly. For brick-play on its sandbox port 5175:

```bash
npx wrangler dev --var ALLOWED_ORIGINS:"http://localhost:5175 http://127.0.0.1:5175"
# then, in brick-play:
VITE_SIGNALING_URL=http://localhost:8787 devenv shell -- make dev WATCH_PORT=5175
```

For the notes editor use `http://localhost:5173`. Setting `ALLOWED_ORIGINS`
also rejects origin-less requests, so give curl an allowed `Origin` header
(`-H 'Origin: http://localhost:5175'`).

Local state persists in `.wrangler/state` (gitignored); use `--persist-to <dir>`
for a throwaway database. Local secrets go in `.dev.vars` (gitignored). The rate
limit bindings are simulated locally; without `CF-Connecting-IP` every local
request shares the key `"unknown"`, so very frequent reconnects can hit the
120 upgrades/min limit.

---

## Tests

```bash
npm run typecheck          # tsc --noEmit over src/
npm run test:unit          # node --test: CORS, payload codec + shared fixtures, competition logic, TOTP
npm run test:competition   # competition integration tests (spawns wrangler dev)
npm test                   # unit, competition integration, then the phase 2 suite
```

- `scripts/test-brick-payload.ts` — hand-built vectors (via the test-only
  encoder `scripts/payload-encoder.ts`, a mirror of the Elm encoder) and the
  shared fixtures; when `../../brick-play/tests/fixtures/competition-payloads.json`
  exists it must be byte-identical to `scripts/fixtures/competition-payloads.json`
  (re-copy it after brick-play changes it: `cp ../../brick-play/tests/fixtures/competition-payloads.json scripts/fixtures/`).
- `scripts/test-competition-logic.ts`, `scripts/test-totp-qr.ts` (enrollment QR helpers), `scripts/test-totp.ts` (RFC 4226/6238
  vectors) — pure functions.
- `scripts/test-competition.ts` — starts fresh `wrangler dev` instances with
  their own `--persist-to` on `127.0.0.1:8791` (main suite) and `8792`–`8796`
  (quota caps; TOTP gate from a generated config with a raised create limit, so
  the lockout is tested on its own; malformed TOTP secret; TOTP gate with the real
  config; stage + names across a Worker restart on the same `--persist-to`, plus a
  legacy-room migration made by rewriting one room's SQLite file offline with
  `node:sqlite`, Node ≥ 22.5). The names checks assert on the raw frames that no
  name ever reaches a non-host spectator while hidden. It sends no `Origin` and a
  distinct `CF-Connecting-IP` per client. `COMPETITION_BASE_URL=http://host:port`
  runs only the main suite against a running Worker. Takes ~1 min.
- `scripts/test-phase2.ts` — collab and `Room` integration tests on port 8788
  (`BASE_URL` overrides; also spawns 8789 and 8790). Its CORS checks use an
  origin from the default allowlist, so it needs a Worker with the defaults.

---

## Deploy

```bash
cd signaling
npm install
npx wrangler login        # once; add --device on headless machines
npx wrangler deploy
```

For CI deployments, authenticate with `CLOUDFLARE_API_TOKEN` as described in
[Cloudflare's CI/CD guide](https://developers.cloudflare.com/workers/ci-cd/).

This prints the Worker host, e.g. `https://broadcast-signaling.<subdomain>.workers.dev`
(production: `https://broadcast-signaling.palikkaharrastajat.workers.dev`).
The first deploy with this version applies migration `v3`. Then optionally set
`COMPETITION_TOTP_SEEDS` (above) and TURN (below).

### Cloudflare TURN (optional)

For viewers behind restrictive NATs.

Cloudflare Realtime TURN provides relay servers for peers behind restrictive NATs
where direct STUN hole punching fails (e.g. symmetric NATs or restrictive firewalls).

#### 1. Distinguish the credentials

It is easy to mix up the different IDs and tokens:
- **`ACCOUNT_ID`**: Your Cloudflare Account ID (found on the Cloudflare dashboard
  home page sidebar under "Account ID"). **Do not use a Zone ID** (which is tied
  to a domain).
- **`CLOUDFLARE_API_TOKEN`**: A User API token created in Cloudflare Dashboard
  (*My Profile → API Tokens → Create Custom Token*) with **Account → Calls → Write**
  permission. This token is used **only once** to create the TURN key. It is **not**
  the secret stored in Wrangler.
- **`result.uid` (`TURN_KEY_ID`)**: The TURN Key ID returned in the JSON response
  when creating the TURN key.
- **`result.key` (`TURN_API_TOKEN`)**: The TURN Key API token returned in the
  JSON response. **This is what Wrangler needs**, NOT `CLOUDFLARE_API_TOKEN` and
  NOT `result.secret`.

#### 2. Create the TURN key

Verify your user API token first:

```bash
curl "https://api.cloudflare.com/client/v4/user/tokens/verify" \
  --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
```

The response should report `"status":"active"`. Then create the TURN key:

```bash
: "${ACCOUNT_ID:?Set ACCOUNT_ID to your Cloudflare account ID}"
: "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN to your Cloudflare API token}"
curl --request POST \
  "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/calls/turn_keys" \
  --header 'Content-Type: application/json' \
  --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  --data '{"name":"broadcast-signaling"}'
```

The response will look like:
```json
{
  "result": {
    "uid": "f10e4...",
    "key": "2b9a7...",
    "name": "broadcast-signaling"
  },
  "success": true
}
```

#### 3. Test the TURN key directly

Confirm that the new key generates ICE servers:

```bash
TURN_KEY_ID="<paste result.uid>"
TURN_API_TOKEN="<paste result.key>"
curl --request POST \
  "https://rtc.live.cloudflare.com/v1/turn/keys/$TURN_KEY_ID/credentials/generate-ice-servers" \
  --header "Authorization: Bearer $TURN_API_TOKEN" \
  --header "Content-Type: application/json" \
  --data '{"ttl": 86400}'
```

You should receive a JSON response containing `iceServers` with `turn:` URLs and temporary `username`/`credential` values.

#### 4. Configure Worker secrets

Store `result.uid` and `result.key` in Wrangler:

```bash
npx wrangler secret put TURN_KEY_ID     # paste result.uid
npx wrangler secret put TURN_API_TOKEN  # paste result.key
```

Each `wrangler secret put` immediately deploys a new Worker version with the secret bound.

#### 5. Verify the deployed Worker

Check your deployed Worker endpoint:

```bash
curl -i https://<worker-host>/turn-credentials
```

Inspect the `X-Turn-Status` header:
- `X-Turn-Status: success` — TURN is working! The response contains both STUN and Cloudflare TURN servers.
- `X-Turn-Status: missing-secrets` (or `missing-key-id` / `missing-api-token`) — secrets have not been configured on this Worker environment.
- `X-Turn-Status: cf-error-401` — `TURN_API_TOKEN` is invalid. Ensure you used `result.key`, not `CLOUDFLARE_API_TOKEN`.
- `X-Turn-Status: cf-error-404` — `TURN_KEY_ID` was not found. Ensure you used `result.uid`.

Cloudflare Realtime TURN does not require using Realtime SFU. The self-serve
TURN service has a 1,000 GB free tier, then costs $0.05 per real-time GB sent
from Cloudflare to the TURN client. Traffic between TURN and Realtime SFU or
Stream is not charged. See Cloudflare's [TURN pricing FAQ](https://developers.cloudflare.com/realtime/turn/faq/)
for current billing details; this is separate from Workers and Durable Objects
allowances.

## Wire the clients to it

All clients read the Worker URL at build time from `VITE_SIGNALING_URL`
(default `https://broadcast-signaling.palikkaharrastajat.workers.dev`).

```bash
# notes editor (Jaa / Share button)
cd ../web && VITE_SIGNALING_URL=https://broadcast-signaling.<subdomain>.workers.dev npm run build
# brick-play, brick-racer, brick-sails: set VITE_SIGNALING_URL (repo variable in their deploy.yml)
```

Locally: run `npx wrangler dev` here with the matching `--var ALLOWED_ORIGINS:…`
(see [Local development](#local-development)) and start the client with
`VITE_SIGNALING_URL=http://localhost:8787`.
