// Integration tests of the competition endpoints (brick-play
// docs/plans/competition-mode.md §3, §5.2, §13–§15) against `wrangler dev`.
//
// Spawns fresh local Workers (own --persist-to directories) on 127.0.0.1:
//   8791 main suite (quota caps raised), 8792 quota caps (no TOTP),
//   8793 TOTP gate (create edge limit raised via a generated config),
//   8794 malformed TOTP secret, 8795 TOTP gate with the real config,
//   8796 stage/names persistence across a Worker restart (same --persist-to)
//   and a scripted legacy-room migration (the SQLite file rewritten offline).
// COMPETITION_BASE_URL=http://host:port runs only the main suite against an
// already running Worker (it must allow origin-less requests and have high
// COMPETITION_MAX_ACTIVE / COMPETITION_DAILY_CREATES).
// No Origin header is sent (the default allowlist admits origin-less requests),
// and every request carries its own CF-Connecting-IP so the per-IP edge limits
// only trip where a test means them to.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { bytesToBase64 } from "../src/brick-payload.ts";
import { base32Decode, totpAt } from "../src/totp.ts";
import { encodePayload, type EncDoc, type EncPlacement } from "./payload-encoder.ts";

let passed = 0;

function check(cond: unknown, msg: string): void {
  if (!cond) {
    console.error(`  FAIL: ${msg}`);
    throw new Error(`Assertion failed: ${msg}`);
  }
  console.log(`  PASS: ${msg}`);
  passed++;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let ipCounter = 0;
const freshIp = () => `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;
const token = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[b & 63]).join("");
const roomId = () => "T" + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b & 31]).join("");
const b64 = (doc: EncDoc) => bytesToBase64(encodePayload(doc));

// ── Payloads ────────────────────────────────────────────────────────────────────

const at = (part: string, color: number, i: number): EncPlacement => ({ part, color, x: i * 20, y: -24, z: 0 });
const FREE_EMPTY = b64({ mode: "free" });
const FREE_A = b64({ mode: "free", loose: [at("3001.dat", 4, 0)] });
const FREE_B = b64({ mode: "free", loose: [at("3001.dat", 4, 0), at("3003.dat", 1, 1)] });
const FREE_C = b64({ mode: "free", loose: [at("3001.dat", 4, 0), at("3003.dat", 1, 1), at("3024.dat", 15, 2)] });
const KIT = [
  { part: "3001.dat", color: 4, count: 2 },
  { part: "3003.dat", color: 1, count: 1 },
];
const GLUED: EncPlacement[] = [
  { part: "3811.dat", color: 2, x: 0, y: 0, z: 0 },
  { part: "3001.dat", color: 14, x: 40, y: -24, z: 0 },
];
const SET: EncDoc = { mode: "puzzle", kit: KIT, glued: GLUED };
const SET_STARTER = b64(SET);
const SET_WITHIN = b64({ ...SET, loose: [at("3001.dat", 4, 0), at("3003.dat", 1, 1)] }); // 4 bricks
const SET_OVER = b64({ ...SET, loose: [0, 1, 2].map((i) => at("3001.dat", 4, i)) });
const SET_FOREIGN = b64({ ...SET, loose: [at("3005.dat", 4, 0)] });
const SET_MOVED = b64({ ...SET, glued: [GLUED[0], { ...GLUED[1], x: 60 }] });
const SET_FREE = b64({ mode: "free", glued: GLUED });
const TRUNCATED = bytesToBase64(Uint8Array.from([0x42, 0x46, 0x01, 0x00, 0x01]));

// ── HTTP ───────────────────────────────────────────────────────────────────────

interface CreateOpts {
  roomId?: string;
  hostKey?: string;
  max?: number;
  startAt?: number;
  minutes?: number;
  starter?: string;
  ip?: string;
  totp?: unknown;
  origin?: string;
  namesShown?: boolean;
}

async function create(base: string, o: CreateOpts = {}) {
  const id = o.roomId ?? roomId();
  const hostKey = o.hostKey ?? token();
  const body: Record<string, unknown> = {
    roomId: id,
    hostKey,
    settings: {
      maxParticipants: o.max ?? 10,
      startAt: o.startAt ?? Date.now(),
      buildMinutes: o.minutes ?? 10,
      ...(o.namesShown === undefined ? {} : { namesShown: o.namesShown }),
    },
    starter: o.starter ?? FREE_EMPTY,
  };
  if (o.totp !== undefined) body.totp = o.totp;
  const headers: Record<string, string> = { "Content-Type": "application/json", "CF-Connecting-IP": o.ip ?? freshIp() };
  if (o.origin) headers.Origin = o.origin;
  const res = await fetch(`${base}/competition/create`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* plain-text responses (403 origin) */
  }
  return { status: res.status, json, roomId: id.toUpperCase(), hostKey, headers: res.headers };
}

async function rawPost(base: string, body: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/competition/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": freshIp(), ...headers },
    body,
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: res.status, json };
}

// ── WebSocket client ─────────────────────────────────────────────────────────────

type Msg = Record<string, any>;
type Pred = string | ((m: Msg) => boolean);

const errOf = (code: string) => (m: Msg) => m.type === "error" && m.code === code;

class Client {
  readonly queue: Msg[] = [];
  /** Every text frame received, verbatim (for on-the-wire privacy checks). */
  readonly raw: string[] = [];
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void }[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  readonly ws: WebSocket;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (e) => {
      if (typeof e.data !== "string" || e.data === "pong") return;
      this.raw.push(e.data);
      const m = JSON.parse(e.data) as Msg;
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
      else this.queue.push(m);
    });
    this.closed = new Promise((resolve) => ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })));
  }

  static connect(base: string, room: string, ip = freshIp()): Promise<Client> {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/competition/${room}`, {
      headers: { "CF-Connecting-IP": ip },
    } as unknown as string[]);
    const c = new Client(ws);
    return new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(c));
      ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")));
    });
  }

  send(o: unknown): void {
    this.ws.send(typeof o === "string" ? o : JSON.stringify(o));
  }

  next(pred: Pred, timeoutMs = 4000): Promise<Msg> {
    const p = typeof pred === "string" ? (m: Msg) => m.type === pred : pred;
    const i = this.queue.findIndex(p);
    if (i >= 0) return Promise.resolve(this.queue.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred: p, resolve: (m: Msg) => { clearTimeout(t); resolve(m); } };
      const t = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error(`timeout waiting for ${typeof pred === "string" ? pred : pred.toString().slice(0, 120)}; queue: ${JSON.stringify(this.queue).slice(0, 400)}`));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  /** Resolves true if nothing matching arrives within `ms`. */
  async none(pred: Pred, ms = 700): Promise<boolean> {
    try {
      await this.next(pred, ms);
      return false;
    } catch {
      return true;
    }
  }

  async closeCode(timeoutMs = 4000): Promise<number> {
    const t = sleep(timeoutMs).then(() => ({ code: -1, reason: "timeout" }));
    return (await Promise.race([this.closed, t])).code;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

const sockets: Client[] = [];
async function open(base: string, room: string, ip?: string): Promise<Client> {
  const c = await Client.connect(base, room, ip);
  sockets.push(c);
  return c;
}

async function participant(base: string, room: string, tok: string, name?: string) {
  const c = await open(base, room);
  const welcome = await c.next("welcome");
  c.send({ type: "join", token: tok, ...(name ? { name } : {}) });
  const reply = await c.next((m) => m.type === "joined" || m.type === "error");
  return { c, welcome, reply };
}

async function spectator(base: string, room: string, hostKey?: string) {
  const c = await open(base, room);
  const welcome = await c.next("welcome");
  c.send({ type: "spectate" });
  const counts = await c.next("counts");
  const seats = c.queue.filter((m) => m.type === "seat").map((m) => m);
  c.queue.splice(0, c.queue.length, ...c.queue.filter((m) => m.type !== "seat"));
  if (hostKey) {
    c.send({ type: "host_auth", hostKey });
    await c.next("host_ok");
  }
  return { c, welcome, counts, seats };
}

// ── Main suite ─────────────────────────────────────────────────────────────────

async function testCreate(base: string): Promise<void> {
  console.log("\n--- 1. POST /competition/create ---");
  const startAt = Date.now();
  const ok = await create(base, { startAt, minutes: 15, max: 20 });
  check(ok.status === 201, `create returns 201 (got ${ok.status} ${JSON.stringify(ok.json)})`);
  check(ok.json.ok === true && ok.json.roomId === ok.roomId && ok.json.kind === "free", "201 body has ok, roomId, kind");
  check(
    ok.json.settings.maxParticipants === 20 && ok.json.settings.startAt >= startAt && ok.json.settings.startAt <= Date.now() && ok.json.settings.endAt === ok.json.settings.startAt + 15 * 60000 && ok.json.settings.buildMinutes === 15,
    "201 settings carry endAt = startAt + buildMinutes",
  );
  check(typeof ok.json.now === "number", "201 carries server now");
  const lower = await create(base, { roomId: ok.roomId.toLowerCase() });
  check(lower.status === 409 && lower.json.code === "exists", `existing id (any case) → 409 exists (got ${lower.status})`);
  const set = await create(base, { starter: SET_STARTER });
  check(set.status === 201 && set.json.kind === "set", "puzzle starter with kit → kind set");

  check((await rawPost(base, "{nope")).json.code === "bad_request", "invalid JSON → 400 bad_request");
  const badId = await create(base, { roomId: "ab" });
  check(badId.status === 400 && badId.json.code === "bad_request", "short roomId → 400 bad_request");
  check((await create(base, { roomId: "CREATE" })).status === 400, "reserved roomId CREATE → 400");
  check((await create(base, { max: 51 })).json.code === "bad_request", "maxParticipants 51 → 400");
  check((await create(base, { minutes: 0 })).json.code === "bad_request", "buildMinutes 0 → 400");
  check((await create(base, { startAt: Date.now() + 8 * 86400_000 })).json.code === "bad_request", "startAt > now + 7 d → 400");
  check((await create(base, { hostKey: "short" })).json.code === "bad_request", "short hostKey → 400");
  const badStarter = await create(base, { starter: "QkZY" });
  check(badStarter.status === 400 && badStarter.json.code === "bad_starter", "undecodable starter → 400 bad_starter");
  const noKit = await create(base, { starter: b64({ mode: "puzzle", glued: GLUED }) });
  check(noKit.json.code === "bad_starter", "puzzle starter without kit → 400 bad_starter");
  const emptyKit = await create(base, { starter: b64({ mode: "puzzle", kit: [], glued: GLUED }) });
  check(emptyKit.status === 400 && emptyKit.json.code === "bad_starter", "set starter with an empty kit → 400 bad_starter (CR-7)");
  const before = Date.now();
  const slow = await create(base, { startAt: before - 10 * 60_000, minutes: 5 });
  check(
    slow.status === 201 && slow.json.settings.startAt >= before - 1000 && slow.json.settings.endAt === slow.json.settings.startAt + 5 * 60_000,
    "startAt 10 min in the past (slow host clock) → 201, clamped to now (CR-6)",
  );
  check((await create(base, { startAt: Date.now() - 16 * 60_000 })).json.code === "bad_request", "startAt > 15 min in the past → 400");
  const big = await rawPost(base, JSON.stringify({ pad: "x".repeat(49 * 1024) }));
  check(big.status === 400 && big.json.code === "bad_request", "body > 48 KB → 400 bad_request");

  const evil = await create(base, { origin: "https://evil.example" });
  check(evil.status === 403, `foreign Origin → 403 (got ${evil.status})`);
  const allowed = await create(base, { origin: "https://rakenna.palikkaharrastajat.fi" });
  check(
    allowed.status === 201 && allowed.headers.get("Access-Control-Allow-Origin") === "https://rakenna.palikkaharrastajat.fi",
    "allowed Origin → 201 with Access-Control-Allow-Origin",
  );
  const pre = await fetch(`${base}/competition/create`, {
    method: "OPTIONS",
    headers: { Origin: "https://rakenna.palikkaharrastajat.fi", "Access-Control-Request-Method": "POST" },
  });
  check(pre.status === 204, "preflight from rakenna → 204");
  const get = await fetch(`${base}/competition/create`, { headers: { "CF-Connecting-IP": freshIp() } });
  check(get.status === 405, `GET /competition/create → 405 (got ${get.status})`);

  const ip = freshIp();
  const codes: number[] = [];
  for (let i = 0; i < 6; i++) codes.push((await create(base, { ip })).status);
  const last = await create(base, { ip });
  check(codes.slice(0, 5).every((c) => c === 201) && last.status === 429 && last.json.code === "rate_limited", `6+ creates/min from one IP → 429 rate_limited (got ${codes.join(",")},${last.status})`);

  // CR-5: an IPv6 /64 is one key.
  const net = `2001:db8:${ipCounter++ & 0xffff}:7`;
  const v6: number[] = [];
  for (let i = 1; i <= 5; i++) v6.push((await create(base, { ip: `${net}::${i}` })).status);
  const sameNet = await create(base, { ip: `${net}:ffff:ffff:ffff:ffff` });
  const otherNet = await create(base, { ip: `2001:db8:${ipCounter++ & 0xffff}:8::1` });
  check(
    v6.every((c) => c === 201) && sameNet.status === 429 && otherNet.status === 201,
    `IPv6 addresses of one /64 share the create limit; another /64 doesn't (${v6.join(",")},${sameNet.status},${otherNet.status})`,
  );
}

async function testUnknownRoom(base: string): Promise<void> {
  console.log("\n--- 2. Unknown room ---");
  const c = await open(base, roomId());
  const m = await c.next("error");
  check(m.code === "not_found", "unknown room → error not_found");
  check((await c.closeCode()) === 4004, "unknown room closes 4004");
}

async function testNoCreateViaRoomRoute(base: string): Promise<void> {
  console.log("\n--- 2b. The room route never creates (only /competition/create, behind its gates) ---");
  const id = roomId();
  const body = JSON.stringify({
    roomId: id,
    hostKey: token(),
    settings: { maxParticipants: 5, startAt: Date.now(), buildMinutes: 5 },
    starter: FREE_EMPTY,
    createdBy: "forged",
  });
  for (const extra of [{}, { "X-Competition-Create": "1" }]) {
    const res = await fetch(`${base}/competition/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": freshIp(), ...extra },
      body,
    });
    await res.text();
    check(res.status === 405, `POST /competition/:id${Object.keys(extra).length ? " (with the internal header)" : ""} → 405 (got ${res.status})`);
  }
  const c = await open(base, id);
  check((await c.next("error")).code === "not_found", "…and the room still doesn't exist");
}

async function testSeatsAndSpectators(base: string): Promise<void> {
  console.log("\n--- 3–9. Seats, spectators, throttling, host, end, persistence ---");
  const created = await create(base, { max: 2, minutes: 10 });
  const room = created.roomId;
  const [t1, t2, t3, t4, t6] = [token(), token(), token(), token(), token()];

  // 3. name_required → joined; resume elsewhere replaces the old socket.
  const p1 = await open(base, room);
  const welcome = await p1.next("welcome");
  check(welcome.roomId === room && welcome.kind === "free" && welcome.starter === FREE_EMPTY && welcome.seatsTaken === 0, "welcome carries roomId, kind, starter, seatsTaken");
  check(welcome.settings.maxParticipants === 2 && typeof welcome.now === "number", "welcome carries settings and now");
  p1.send({ type: "join", token: t1 });
  check((await p1.next("error")).code === "name_required", "join without name → name_required");
  p1.send({ type: "join", token: t1, name: "  Aino\u0007 " });
  const j1 = await p1.next("joined");
  check(j1.seat === 1 && j1.name === "Aino" && j1.resumed === false && j1.model === undefined, "join with name → joined seat 1 (sanitised name, no model)");
  check(typeof j1.now === "number" && j1.settings.maxParticipants === 2, "joined carries now + settings");
  const { c: p1b, reply: r1b } = await participant(base, room, t1, "ignored");
  check(r1b.type === "joined" && r1b.seat === 1 && r1b.resumed === true && r1b.name === "Aino", "same token elsewhere → resumed seat 1, name kept");
  check((await p1.closeCode()) === 4001, "older socket of the seat closed 4001");

  // 4. Capacity: disconnects never free seats.
  const { c: p2, reply: r2 } = await participant(base, room, t2, "Bo");
  check(r2.type === "joined" && r2.seat === 2, "second participant → seat 2");
  const { c: p3, reply: r3 } = await participant(base, room, t3, "Cy");
  check(r3.type === "error" && r3.code === "full", "third token → full");
  check(p3.ws.readyState === WebSocket.OPEN, "full leaves the socket open");
  p1b.close();
  await p1b.closed;
  await sleep(200);
  const { reply: r4 } = await participant(base, room, t4, "Di");
  check(r4.type === "error" && r4.code === "full", "after seat 1 disconnects a new token is still full");
  const { c: p1c, reply: r1c } = await participant(base, room, t1);
  check(r1c.type === "joined" && r1c.seat === 1 && r1c.resumed, "seat 1 rejoins with its token");

  // 5. Spectators, live models, thumbnails, online flips.
  p1c.send({ type: "model", b: FREE_A, seq: 1 });
  const acc1 = await p1c.next("accepted");
  check(typeof acc1.modelAt === "number" && acc1.bricks === 1, "accepted model → participant gets accepted { modelAt, bricks } (§17 Q5)");
  check(acc1.seq === 1, "accepted echoes the model's seq");
  const s1 = await spectator(base, room);
  check(s1.welcome.starter === FREE_EMPTY, "late spectator gets welcome with the starter");
  const seat1 = s1.seats.find((s) => s.seat === 1);
  check(seat1 && seat1.model === FREE_A && seat1.bricks === 1 && typeof seat1.modelAt === "number" && seat1.online === true, "spectate → full seat 1 with model, bricks, online");
  check(s1.seats.length === 2 && s1.seats.some((s) => s.seat === 2 && s.name === "Bo"), "spectate lists every seat");
  check(s1.counts.seatsTaken === 2 && s1.counts.maxParticipants === 2 && s1.counts.online === 2 && s1.counts.spectators === 1, `counts after spectate (${JSON.stringify(s1.counts)})`);
  const thumb = "data:image/webp;base64,UklGRg==";
  p1c.send({ type: "thumb", t: thumb });
  const th = await s1.c.next((m) => m.type === "seat" && m.thumb);
  check(th.seat === 1 && th.thumb === thumb && typeof th.thumbAt === "number" && th.model === undefined, "thumbnail fans out as a partial seat (no model)");
  const s2 = await spectator(base, room);
  const s2seat1 = s2.seats.find((s) => s.seat === 1);
  check(s2seat1?.model === FREE_A && s2seat1?.thumb === thumb, "second late spectator sees model + thumbnail");
  await sleep(2100);
  p1c.send({ type: "model", b: FREE_B, seq: 2 });
  const accB = await p1c.next("accepted");
  check(accB.seq === 2, "each accepted echoes its own seq");
  check(accB.bricks === 2 && accB.modelAt > acc1.modelAt, "a newer accepted model gets a newer modelAt");
  const live1 = await s1.c.next((m) => m.type === "seat" && m.model === FREE_B);
  const live2 = await s2.c.next((m) => m.type === "seat" && m.model === FREE_B);
  check(live1.bricks === 2 && live2.bricks === 2 && live1.thumb === undefined, "live model reaches both spectators with server bricks");
  p2.close();
  const off = await s1.c.next((m) => m.type === "seat" && m.seat === 2);
  check(off.online === false && off.model === undefined, "participant disconnect → partial seat online:false");

  // 6. Throttle.
  p1c.send({ type: "model", b: FREE_C, seq: 3 });
  const thr = await p1c.next("error");
  check(thr.code === "throttled" && thr.retryInMs > 0 && thr.retryInMs <= 2000, `model within 2 s → throttled (retryInMs ${thr.retryInMs})`);
  check(thr.seq === 3 && thr.frame === "model", `throttled names the frame and its seq (${thr.frame} ${thr.seq})`);
  check(await p1c.none((m) => m.type === "error", 300), "a throttled model produces exactly one error");
  p1c.send({ type: "thumb", t: thumb, seq: 4 });
  const thrT = await p1c.next("error");
  check(thrT.code === "throttled" && thrT.frame === "thumb" && thrT.seq === 4 && thrT.retryInMs > 2000, `thumb within 10 s → throttled frame thumb (${JSON.stringify(thrT)})`);
  await sleep(2100);
  p1c.send({ type: "model", b: FREE_B, seq: 5 });
  check(await p1c.none("error", 500), "re-sending the stored model is accepted silently");
  const accSame = await p1c.next("accepted");
  check(accSame.modelAt === accB.modelAt && accSame.bricks === 2, "…and still acknowledged with accepted (same modelAt, no fan-out)");
  check(accSame.seq === 5, "…echoing its seq");
  check(await s1.c.none((m) => m.type === "seat" && m.model, 300), "an unchanged model is not fanned out");

  // 7. Host auth, kick.
  s1.c.send({ type: "host_auth", hostKey: token() });
  check((await s1.c.next("error")).code === "forbidden", "wrong host key → forbidden");
  s2.c.send({ type: "kick", seat: 1 });
  check((await s2.c.next("error")).code === "forbidden", "kick without host auth → forbidden");
  s1.c.send({ type: "host_auth", hostKey: created.hostKey });
  await s1.c.next("host_ok");
  check(true, "right host key → host_ok");
  s1.c.send({ type: "start_now" });
  check((await s1.c.next("error")).code === "invalid_state", "start_now while building → invalid_state");
  s1.c.send({ type: "kick", seat: 1 });
  check((await p1c.next("error")).code === "kicked", "kicked participant gets error kicked");
  check((await p1c.closeCode()) === 4003, "kicked participant closed 4003");
  check((await s2.c.next("seat_removed")).seat === 1, "spectators get seat_removed");
  const cnt = await s2.c.next((m) => m.type === "counts" && m.seatsTaken === 1);
  check(cnt.seatsTaken === 1, "counts reflect the freed capacity");
  const { c: pk, reply: rk } = await participant(base, room, t1);
  check(rk.type === "error" && rk.code === "kicked", "kicked token cannot rejoin");
  check((await pk.closeCode()) === 4003, "kicked rejoin closed 4003");
  const { c: p6, reply: r6 } = await participant(base, room, t6, "Eve");
  check(r6.type === "joined" && r6.seat === 3, "freed capacity → new token gets seat 3 (numbers never reused)");
  const newSeat = await s1.c.next((m) => m.type === "seat" && m.seat === 3);
  check(newSeat.name === "Eve" && newSeat.online === true, "spectators see the new seat");
  p6.send({ type: "model", b: FREE_C });
  await s1.c.next((m) => m.type === "seat" && m.seat === 3 && m.model === FREE_C);
  p6.send({ type: "rename", name: "Eeva" });
  check((await s1.c.next((m) => m.type === "seat" && m.seat === 3 && m.name === "Eeva")).model === undefined, "rename fans out a partial seat");

  // 8. end_now.
  s1.c.send({ type: "end_now" });
  const st = await p6.next("settings");
  check(st.settings.endAt <= Date.now() + 1000 && typeof st.now === "number", "end_now → settings to participants");
  check((await s2.c.next("settings")).settings.endAt === st.settings.endAt, "end_now → settings to spectators");
  s1.c.send({ type: "end_now" });
  check((await s1.c.next("error")).code === "invalid_state", "end_now after the end → invalid_state");
  p6.send({ type: "rename", name: "Late" });
  check((await p6.next("error")).code === "ended", "rename after end → ended");
  const { reply: late } = await participant(base, room, token(), "Late");
  check(late.type === "error" && late.code === "ended", "new token after end → ended");
  await sleep(5500);
  p6.send({ type: "model", b: FREE_A, seq: 9 });
  const endedErr = await p6.next("error");
  check(endedErr.code === "ended" && endedErr.seq === 9 && endedErr.frame === "model", "model after endAt + 5 s → ended (with seq)");
  const { reply: back } = await participant(base, room, t6);
  check(back.type === "joined" && back.resumed && back.model === FREE_C && back.name === "Eeva", "resumed token after end gets its frozen model");

  // 9. Persistence after all sockets close.
  for (const c of sockets) c.close();
  await sleep(4000);
  const s3 = await spectator(base, room);
  const frozen = s3.seats.find((s) => s.seat === 3);
  check(frozen?.model === FREE_C && frozen.bricks === 3 && frozen.online === false, "after ≥ 4 s with no sockets the final model persists");
  check(!s3.seats.some((s) => s.seat === 1), "kicked seat stays removed");
  const seat2 = s3.seats.find((s) => s.seat === 2);
  check(seat2 && seat2.model === undefined && seat2.bricks === 0, "seat without a model keeps no model");
  s3.c.close();
}

async function testSetCompetition(base: string): Promise<void> {
  console.log("\n--- 10. Set competition: kit enforcement ---");
  const { roomId: room } = await create(base, { starter: SET_STARTER });
  const s = await spectator(base, room);
  check(s.welcome.kind === "set" && s.welcome.starter === SET_STARTER, "welcome: kind set + starter");
  const { c: p, reply } = await participant(base, room, token(), "Kit");
  check(reply.type === "joined" && reply.bricks === 2 && reply.model === undefined, "joined: starter bricks, no model yet");
  await s.c.next((m) => m.type === "seat" && m.seat === 1);
  for (const [build, reason] of [
    [SET_OVER, "kit_exceeded"],
    [SET_FOREIGN, "not_in_kit"],
    [SET_MOVED, "glued_changed"],
    [SET_FREE, "mode_changed"],
  ] as const) {
    p.send({ type: "model", b: build, seq: 40 });
    const e = await p.next("error");
    check(e.code === "rejected_build" && e.reason === reason && e.seq === 40, `rejected_build ${reason} (with seq)`);
    const rs = await p.next("resync");
    check(rs.model === SET_STARTER && rs.modelAt === undefined, `${reason}: resync carries the starter (no accepted model yet)`);
    check(!p.queue.some((m) => m.type === "accepted"), `${reason}: no accepted for a rejected build`);
  }
  const over = (await (async () => {
    p.send({ type: "model", b: SET_OVER });
    return p.next("error");
  })());
  check(over.detail?.part === "3001.dat" && over.detail?.allowed === 2 && over.detail?.used === 3, `kit_exceeded detail ${JSON.stringify(over.detail)}`);
  await p.next("resync");
  check(await s.c.none((m) => m.type === "seat" && m.model, 500), "spectators receive nothing for rejected builds");
  p.send({ type: "model", b: SET_WITHIN });
  const acc = await s.c.next((m) => m.type === "seat" && m.model === SET_WITHIN);
  check(acc.bricks === 4, "within-kit build accepted with server-computed bricks");
  check((await p.next("accepted")).bricks === 4, "participant gets accepted with the server-computed bricks");
  await sleep(2100);
  p.send({ type: "model", b: SET_OVER });
  check((await p.next("error")).reason === "kit_exceeded", "later over-kit build rejected");
  const rs = await p.next("resync");
  check(rs.model === SET_WITHIN && typeof rs.modelAt === "number", "resync carries the last accepted model");
  p.close();
  s.c.close();
}

async function testFreeAndFrames(base: string): Promise<void> {
  console.log("\n--- 11–12. Free competition, malformed, frame limits ---");
  const { roomId: room } = await create(base);
  const { c: p } = await participant(base, room, token(), "Free");
  p.send({ type: "model", b: SET_WITHIN });
  check(await p.none("error", 500), "free competition accepts any well-formed build");
  const accNoSeq = await p.next("accepted");
  check(!("seq" in accNoSeq) && !("frame" in accNoSeq), "a model without seq is accepted without seq (older clients)");
  await sleep(2100);
  p.send({ type: "model", b: TRUNCATED });
  const e = await p.next("error");
  check(e.code === "rejected_build" && e.reason === "malformed", "malformed build → rejected_build malformed");
  check((await p.next("resync")).model === SET_WITHIN, "malformed → resync with the last accepted model");
  p.send(JSON.stringify({ type: "rename", name: "x".repeat(70 * 1024) }));
  check((await p.next("error")).code === "too_large", "frame > 64 KiB → too_large");
  p.send({ type: "model", b: "A".repeat(40004), seq: 11 });
  const big = await p.next("error");
  check(big.code === "too_large" && big.seq === 11 && big.frame === "model", "model > 40000 chars → too_large (with seq)");
  p.send({ type: "model", seq: 12, b: "A".repeat(70 * 1024) });
  const huge = await p.next("error");
  check(huge.code === "too_large" && huge.seq === 12 && huge.frame === "model", "model frame > 64 KiB → too_large still echoes seq");
  p.send({ type: "model", b: "QkY-", seq: 13 });
  const bad = await p.next("error");
  check(bad.code === "bad_request" && bad.seq === 13, "invalid base64 → bad_request (with seq)");
  p.send({ type: "model", b: FREE_A, seq: -1 });
  const negSeq = await p.next((m) => m.type === "error" || m.type === "accepted");
  check(!("seq" in negSeq), "an invalid seq is not echoed");
  p.send({ type: "kick", seat: 1 });
  check((await p.next("error")).code === "forbidden", "participant kick → forbidden");
  const s = await spectator(base, room);
  s.c.send({ type: "model", b: FREE_A });
  check((await s.c.next("error")).code === "not_joined", "spectator model → not_joined");
  const ping = await open(base, room);
  await ping.next("welcome");
  const pong = new Promise<boolean>((resolve) => {
    ping.ws.addEventListener("message", (ev) => ev.data === "pong" && resolve(true));
    setTimeout(() => resolve(false), 2000);
  });
  ping.send("ping");
  check(await pong, "ping → pong auto-response");
  for (const c of [p, s.c, ping]) c.close();
}

async function testWaitingAndStartNow(base: string): Promise<void> {
  console.log("\n--- 13. Waiting phase + start_now ---");
  const created = await create(base, { startAt: Date.now() + 60_000, minutes: 5 });
  const s = await spectator(base, created.roomId, created.hostKey);
  const { c: p, reply } = await participant(base, created.roomId, token(), "Early");
  check(reply.type === "joined", "joining before the start is allowed");
  await s.c.next((m) => m.type === "seat" && m.seat === 1);
  p.send({ type: "model", b: FREE_A, seq: 1 });
  const ns = await p.next("error");
  check(
    ns.code === "not_started" && ns.seq === 1 && ns.frame === "model" && ns.retryInMs > 50_000 && ns.retryInMs <= 60_000,
    `model before the start → not_started with seq and the time left (${JSON.stringify(ns)})`,
  );
  p.send({ type: "thumb", t: "data:image/webp;base64,UklGRg==", seq: 2 });
  const nsT = await p.next("error");
  check(nsT.code === "not_started" && nsT.seq === 2 && nsT.frame === "thumb", "thumb before the start → not_started frame thumb");
  check(await s.c.none((m) => m.type === "seat" && m.model, 300), "…and not fanned out");
  s.c.send({ type: "extend", minutes: 5 });
  check((await s.c.next("error")).code === "invalid_state", "extend while waiting → invalid_state");
  s.c.send({ type: "start_now" });
  const st = await p.next("settings");
  check(Math.abs(st.settings.startAt - Date.now()) < 5000 && st.settings.endAt === st.settings.startAt + 5 * 60000, "start_now → startAt = now, endAt = now + buildMinutes");
  p.send({ type: "model", b: FREE_A, seq: 3 });
  check((await s.c.next((m) => m.type === "seat" && m.model)).model === FREE_A, "after start_now models are accepted");
  check((await p.next("accepted")).seq === 3, "…and the resent model is acknowledged by seq");
  p.close();
  s.c.close();
}

async function testExtend(base: string): Promise<void> {
  console.log("\n--- 13b. Host +5 min (extend) ---");
  const created = await create(base, { minutes: 110 });
  const room = created.roomId;
  const host = await spectator(base, room, created.hostKey);
  const viewer = await spectator(base, room);
  const { c: p, reply } = await participant(base, room, token(), "Ext");
  check(reply.type === "joined", "participant joined");
  const endAt0 = host.welcome.settings.endAt as number;

  viewer.c.send({ type: "extend", minutes: 5 });
  check((await viewer.c.next("error")).code === "forbidden", "extend from a non-host spectator → forbidden");
  p.send({ type: "extend", minutes: 5 });
  check((await p.next("error")).code === "forbidden", "extend from a participant → forbidden");
  host.c.send({ type: "extend", minutes: 11 });
  check((await host.c.next("error")).code === "bad_request", "extend 11 min → bad_request");
  host.c.send({ type: "extend" });
  check((await host.c.next("error")).code === "bad_request", "extend without minutes → bad_request");

  host.c.send({ type: "extend", minutes: 5 });
  const sp = await p.next("settings");
  check(
    sp.settings.endAt === endAt0 + 300000 && sp.settings.buildMinutes === 115 && typeof sp.now === "number",
    `extend 5 → settings to the participant with endAt + 300000, buildMinutes 115 (${JSON.stringify(sp.settings)})`,
  );
  check(sp.settings.startAt === host.welcome.settings.startAt, "…startAt unchanged");
  const sv = await viewer.c.next("settings");
  check(sv.settings.endAt === sp.settings.endAt, "…and to a spectator");
  check((await host.c.next("settings")).settings.endAt === sp.settings.endAt, "…and to the host");
  const late = await spectator(base, room);
  check(late.welcome.settings.endAt === sp.settings.endAt && late.welcome.settings.buildMinutes === 115, "a new spectator's welcome has the extended settings");
  late.c.close();

  host.c.send({ type: "extend", minutes: 5 });
  const s120 = await p.next("settings");
  check(s120.settings.buildMinutes === 120 && s120.settings.endAt === endAt0 + 600000, "115 + 5 → 120 is allowed");
  await host.c.next("settings");
  await viewer.c.next("settings");
  host.c.send({ type: "extend", minutes: 1 });
  check((await host.c.next("error")).code === "limit_reached", "past 120 minutes → limit_reached");
  check(await p.none("settings", 300), "…and no settings broadcast");

  host.c.send({ type: "end_now" });
  await p.next("settings");
  await host.c.next("settings");
  host.c.send({ type: "extend", minutes: 1 });
  check((await host.c.next("error")).code === "invalid_state", "extend after end_now → invalid_state");
  p.close();
  viewer.c.close();
  host.c.close();
}

async function testSocketLimits(base: string): Promise<void> {
  console.log("\n--- 14. Per-socket and WS edge limits ---");
  const { roomId: room, hostKey } = await create(base);
  const pend = await open(base, room);
  await pend.next("welcome");
  for (let i = 0; i < 4; i++) pend.send({ type: "nonsense" });
  for (let i = 0; i < 3; i++) check((await pend.next("error")).code === "bad_request", `pending message ${i + 1} answered`);
  check((await pend.next("error")).code === "rate_limited", "4th message from a pending socket → rate_limited");
  check((await pend.closeCode()) === 4029, "pending socket closed 4029");

  const spam = await spectator(base, room);
  for (let i = 0; i < 15; i++) spam.c.send({ type: "spectate" });
  await spam.c.next(errOf("rate_limited"));
  check((await spam.c.closeCode()) === 4029, "burst of 15 messages → rate_limited + 4029");

  // host_auth awaits a hash; frames handled meanwhile must still count against
  // the socket's bucket (the attachment is re-read after the await).
  const authSpam = await spectator(base, room);
  authSpam.c.send({ type: "host_auth", hostKey });
  for (let i = 0; i < 14; i++) authSpam.c.send({ type: "spectate" });
  await authSpam.c.next(errOf("rate_limited"));
  check((await authSpam.c.closeCode()) === 4029, "burst right after host_auth still → rate_limited + 4029");

  const brute = await spectator(base, room);
  for (let i = 0; i < 6; i++) brute.c.send({ type: "host_auth", hostKey: token() });
  for (let i = 0; i < 5; i++) await brute.c.next(errOf("forbidden"));
  await brute.c.next(errOf("rate_limited"));
  check((await brute.c.closeCode()) === 4029, "6th host_auth attempt on a socket → rate_limited + 4029");
  const good = await spectator(base, room, hostKey);
  check(good.c.ws.readyState === WebSocket.OPEN, "a fresh socket can still authenticate");
  good.c.close();

  const ip = freshIp();
  let opened = 0;
  let refused = 0;
  for (let i = 0; i < 121; i++) {
    try {
      const c = await Client.connect(base, room, ip);
      opened++;
      c.close();
    } catch {
      refused++;
    }
  }
  check(opened === 120 && refused === 1, `121 upgrades/min from one IP → 120 open, 1 refused (got ${opened}/${refused})`);
}

// ── Gate instances ──────────────────────────────────────────────────────────────

async function testQuota(base: string): Promise<void> {
  console.log("\n--- 15. Global quota without TOTP (max active 2, daily 3) ---");
  const a = await create(base);
  const b = await create(base);
  check(a.status === 201 && b.status === 201, "two creates fit");
  const c = await create(base);
  check(c.status === 429 && c.json.code === "quota_exceeded", `3rd active competition → 429 quota_exceeded (got ${c.status})`);
  const dup = await create(base, { roomId: a.roomId });
  check(dup.status === 409, "duplicate id → 409");
  check((await create(base)).json.code === "quota_exceeded", "the 409 did not release the existing reservation");
  const host = await spectator(base, a.roomId, a.hostKey);
  host.c.send({ type: "end_now" });
  await host.c.next("settings");
  await sleep(300);
  const c2 = await create(base);
  check(c2.status === 201, "end_now frees an active slot");
  const d = await create(base);
  check(d.status === 429 && d.json.code === "quota_exceeded", "4th create of the day → quota_exceeded (daily 3)");
  host.c.close();
}

const RFC_SEED_B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const BOB_SEED_B32 = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

async function wrongCode(): Promise<string> {
  const valid = new Set<string>();
  for (const s of [RFC_SEED_B32, BOB_SEED_B32]) {
    for (const o of [-2, -1, 0, 1, 2]) valid.add(await totpAt(base32Decode(s)!, Date.now(), o));
  }
  for (let n = 0; ; n++) {
    const c = String(n).padStart(6, "0");
    if (!valid.has(c)) return c;
  }
}

async function testTotp(base: string): Promise<void> {
  console.log("\n--- 16. TOTP gate (quota caps 1/1 bypassed; create edge limit raised to isolate the lockout) ---");
  const missing = await create(base);
  check(missing.status === 403 && missing.json.code === "totp_required", `no code → 403 totp_required (got ${missing.status} ${missing.json.code})`);
  const wrong = await create(base, { totp: await wrongCode() });
  check(wrong.status === 403 && wrong.json.code === "totp_invalid", "wrong code → 403 totp_invalid");
  const num = await create(base, { totp: 123456 });
  check(num.status === 403 && num.json.code === "totp_invalid", "non-string code → 403 totp_invalid");
  const alice = await totpAt(base32Decode(RFC_SEED_B32)!, Date.now());
  const bob = await totpAt(base32Decode(BOB_SEED_B32)!, Date.now());
  const ok1 = await create(base, { totp: alice });
  check(ok1.status === 201, `alice's code → 201 (got ${ok1.status} ${JSON.stringify(ok1.json)})`);
  const prev = await totpAt(base32Decode(BOB_SEED_B32)!, Date.now(), -1);
  check((await create(base, { totp: prev })).status === 201, "previous-step code of a second seed → 201");
  const ip = freshIp();
  const statuses: number[] = [];
  for (let i = 0; i < 5; i++) statuses.push((await create(base, { ip, totp: bob })).status);
  check(statuses.every((s) => s === 201), `with TOTP the global quota (1 active, 1/day) is bypassed (${statuses.join(",")})`);

  // CR-1: a parallel burst from one IP can't exceed 5 attempts.
  const burstIp = freshIp();
  const burstCode = await wrongCode();
  const burst = await Promise.all(Array.from({ length: 12 }, () => create(base, { ip: burstIp, totp: burstCode })));
  const invalid = burst.filter((r) => r.json.code === "totp_invalid").length;
  const limited = burst.filter((r) => r.status === 429 && r.json.code === "rate_limited").length;
  check(invalid === 5 && limited === 7, `12 parallel wrong codes from one IP → 5 totp_invalid + 7 rate_limited (got ${invalid} + ${limited})`);
  const afterBurst = await create(base, { ip: burstIp, totp: await totpAt(base32Decode(RFC_SEED_B32)!, Date.now()) });
  check(afterBurst.status === 429, "after the burst even a valid code from that IP → 429");
  const missingLocked = await create(base, { ip: burstIp });
  check(missingLocked.status === 429 && missingLocked.json.code === "rate_limited", "a locked IP without a code → 429 too");
  // Correct codes are refunded: many valid creates from one IP never lock it.
  const goodIp = freshIp();
  const goods: number[] = [];
  for (let i = 0; i < 7; i++) goods.push((await create(base, { ip: goodIp, totp: await totpAt(base32Decode(RFC_SEED_B32)!, Date.now()) })).status);
  check(goods.every((c) => c === 201), `7 correct codes from one IP all succeed (attempts refunded) (${goods.join(",")})`);

  const attacker = freshIp();
  for (let i = 0; i < 5; i++) {
    const r = await create(base, { ip: attacker, totp: await wrongCode() });
    check(r.json.code === "totp_invalid", `failed attempt ${i + 1} → totp_invalid`);
  }
  const locked = await create(base, { ip: attacker, totp: await totpAt(base32Decode(RFC_SEED_B32)!, Date.now()) });
  check(locked.status === 429 && locked.json.code === "rate_limited", "after 5 failures even a valid code from that IP → 429 rate_limited");
  const other = await create(base, { totp: await totpAt(base32Decode(RFC_SEED_B32)!, Date.now()) });
  check(other.status === 201, "other IPs are not locked out");
}

async function testTotpEdgeLimit(base: string): Promise<void> {
  console.log("\n--- 16b. TOTP gate with the real config: per-IP create limit still applies (§17 Q2) ---");
  const ip = freshIp();
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    statuses.push((await create(base, { ip, totp: await totpAt(base32Decode(RFC_SEED_B32)!, Date.now()) })).status);
  }
  const last = await create(base, { ip, totp: await totpAt(base32Decode(RFC_SEED_B32)!, Date.now()) });
  check(
    statuses.slice(0, 5).every((c) => c === 201) && last.status === 429 && last.json.code === "rate_limited",
    `with TOTP, 6+ valid creates/min from one IP → 429 rate_limited (${statuses.join(",")},${last.status})`,
  );
  check((await create(base, { totp: await totpAt(base32Decode(RFC_SEED_B32)!, Date.now()) })).status === 201, "another IP is unaffected");
}

async function testMisconfigured(base: string): Promise<void> {
  console.log("\n--- 17. Malformed COMPETITION_TOTP_SEEDS ---");
  const r = await create(base, { totp: "123456" });
  check(r.status === 500 && r.json.code === "server_misconfigured", `malformed secret → 500 server_misconfigured (got ${r.status})`);
  const r2 = await create(base);
  check(r2.status === 500, "…never open, even without a code");
}

// ── Harness ─────────────────────────────────────────────────────────────────────

/** No frame `c` received (from index `from` on) contains any of `names`. */
function wireFree(c: Client, names: string[], from = 0): boolean {
  return c.raw.slice(from).every((f) => names.every((n) => !f.includes(n)));
}

async function testNamesToggle(base: string): Promise<void> {
  console.log("\n--- 18. Names toggle (hidden by default for new competitions; host always sees names) ---");
  // Names with a space: base64 payloads can never contain them by accident.
  const [AINO, BERTTA, BERTIL, CEA] = ["Aino K", "Bertta L", "Bertil M", "Cea N"];
  const ALL = [AINO, BERTTA, BERTIL, CEA];
  const legacy = await create(base);
  check(legacy.json.settings?.namesShown === true, "create without namesShown → 201 settings.namesShown true (stage-1 clients)");
  const badFlag = await create(base, { namesShown: "no" as unknown as boolean });
  check(badFlag.status === 400 && badFlag.json.code === "bad_request", "namesShown not a boolean → 400 bad_request");
  const created = await create(base, { namesShown: false, max: 10 });
  check(created.status === 201 && created.json.settings.namesShown === false, "create with namesShown false → 201 echoes it");
  const room = created.roomId;

  const host = await spectator(base, room, created.hostKey);
  check(host.welcome.settings.namesShown === false, "welcome.settings.namesShown false");
  const hostNames0 = await host.c.next("names");
  check(hostNames0.shown === false && Array.isArray(hostNames0.names) && hostNames0.names.length === 0, "host_ok is followed by names {shown:false, names:[]} (no seats yet)");
  const viewer = await spectator(base, room);
  const t1 = token();
  const { c: p1, reply: j1 } = await participant(base, room, t1, AINO);
  check(j1.type === "joined" && j1.name === AINO, "joined carries the participant's own name while hidden");
  check(Number.isInteger(j1.anon) && j1.anon >= 1 && j1.anon <= 10, `joined carries anon 1..max (${j1.anon})`);
  const { c: p2, reply: j2 } = await participant(base, room, token(), BERTTA);
  check(j2.anon !== j1.anon && j2.anon >= 1 && j2.anon <= 10, "anon numbers are unique per seat");
  const v1 = await viewer.c.next((m) => m.type === "seat" && m.seat === 1);
  check(v1.name === undefined && v1.anon === j1.anon && v1.online === true, "non-host spectator: seat frame without name, with anon");
  const h1 = await host.c.next((m) => m.type === "seat" && m.seat === 1);
  check(h1.name === AINO && h1.anon === j1.anon, "host: seat frame with name and anon");
  await host.c.next((m) => m.type === "seat" && m.seat === 2);
  check((await viewer.c.next((m) => m.type === "seat" && m.seat === 2)).name === undefined, "…for every seat");
  p1.send({ type: "model", b: FREE_A });
  const vm = await viewer.c.next((m) => m.type === "seat" && m.model === FREE_A);
  check(vm.name === undefined && vm.anon === j1.anon, "live model fan-out has no name for the non-host");
  check((await host.c.next((m) => m.type === "seat" && m.model === FREE_A)).name === AINO, "…and the name for the host");

  const late = await spectator(base, room);
  check(late.welcome.settings.namesShown === false, "late spectator: welcome says names hidden");
  check(late.seats.length === 2 && late.seats.every((x) => x.name === undefined && Number.isInteger(x.anon)), "late spectator sync: seats with anon, no names");
  check(late.seats.find((x) => x.seat === 1)?.model === FREE_A, "…but with the model");

  p2.send({ type: "rename", name: BERTIL });
  check((await host.c.next((m) => m.type === "seat" && m.seat === 2)).name === BERTIL, "rename while hidden reaches the host");
  check(await viewer.c.none((m) => m.type === "seat" && m.seat === 2, 500), "…and nothing reaches a non-host spectator");
  const lateHost = await spectator(base, room, created.hostKey);
  const lhn = await lateHost.c.next("names");
  check(
    lhn.shown === false && JSON.stringify(lhn.names) === JSON.stringify([{ seat: 1, name: AINO }, { seat: 2, name: BERTIL }]),
    `a late host gets every name after host_ok (${JSON.stringify(lhn.names)})`,
  );

  viewer.c.send({ type: "names_set", shown: true });
  check((await viewer.c.next("error")).code === "forbidden", "names_set from a non-host spectator → forbidden");
  p1.send({ type: "names_set", shown: true });
  check((await p1.next("error")).code === "forbidden", "names_set from a participant → forbidden");
  host.c.send({ type: "names_set", shown: "yes" });
  check((await host.c.next("error")).code === "bad_request", "names_set with a non-boolean → bad_request");
  check(wireFree(viewer.c, ALL) && wireFree(late.c, ALL), "hidden: no name ever reached a non-host spectator on the wire");
  check(wireFree(p1, [BERTTA, BERTIL]) && wireFree(p2, [AINO]), "hidden: no participant received another participant's name");

  // Toggle on: every name to everyone.
  host.c.send({ type: "names_set", shown: true });
  const vn = await viewer.c.next("names");
  check(
    vn.shown === true && JSON.stringify(vn.names) === JSON.stringify([{ seat: 1, name: AINO }, { seat: 2, name: BERTIL }]),
    `names on → non-host spectator gets names {shown:true, all names} (${JSON.stringify(vn)})`,
  );
  check((await late.c.next("names")).names.length === 2, "…every spectator does");
  check((await viewer.c.next("settings")).settings.namesShown === true, "…followed by settings namesShown true");
  check((await p1.next("settings")).settings.namesShown === true, "participants get settings namesShown true");
  check((await host.c.next("names")).shown === true, "the host gets names too");
  await host.c.next("settings");
  await sleep(2100);
  p1.send({ type: "model", b: FREE_B });
  check((await viewer.c.next((m) => m.type === "seat" && m.model === FREE_B)).name === AINO, "names shown: live seat frames carry the name");
  const shownLate = await spectator(base, room);
  check(shownLate.welcome.settings.namesShown === true && shownLate.seats.some((x) => x.name === AINO), "names shown: late spectator sync carries names");
  shownLate.c.close();

  // Toggle off again: withheld again, everywhere.
  const mark = viewer.c.raw.length;
  const markLate = late.c.raw.length;
  host.c.send({ type: "names_set", shown: false });
  const off = await viewer.c.next("names");
  check(off.shown === false && off.names.length === 0, "names off → non-host gets names {shown:false, names:[]}");
  check((await viewer.c.next("settings")).settings.namesShown === false, "…and settings namesShown false");
  const hoff = await host.c.next("names");
  check(hoff.shown === false && hoff.names.length === 2, "the host still gets every name with shown:false");
  p2.send({ type: "rename", name: CEA });
  check((await host.c.next((m) => m.type === "seat" && m.seat === 2)).name === CEA, "rename after names off reaches the host");
  check(await viewer.c.none((m) => m.type === "seat" && m.seat === 2, 500), "…but not a non-host spectator");
  await sleep(2100); // model floor
  p1.send({ type: "model", b: FREE_C });
  check((await viewer.c.next((m) => m.type === "seat" && m.model === FREE_C)).name === undefined, "names off: live seat frames have no name again");
  const offLate = await spectator(base, room);
  check(offLate.seats.length === 2 && offLate.seats.every((x) => x.name === undefined), "names off: late spectator sync without names");
  // A participant joining while hidden.
  const { c: p3 } = await participant(base, room, token(), "Dan O");
  await viewer.c.next((m) => m.type === "seat" && m.seat === 3);
  check(
    wireFree(viewer.c, [...ALL, "Dan O"], mark) && wireFree(late.c, [...ALL, "Dan O"], markLate) && wireFree(offLate.c, [...ALL, "Dan O"]),
    "names off again: no name reached a non-host spectator after the toggle",
  );

  // Kick while hidden: no name in seat_removed.
  host.c.send({ type: "kick", seat: 3 });
  const rem = await viewer.c.next("seat_removed");
  check(rem.seat === 3 && rem.name === undefined, "seat_removed carries no name");
  check(wireFree(viewer.c, ["Dan O"]), "…and the kicked name never reached the non-host");

  // A resumed participant still gets its own name.
  const { reply: back } = await participant(base, room, t1);
  check(back.type === "joined" && back.name === AINO && back.anon === j1.anon, "resumed participant: own name and the same anon");
  for (const c of [p1, p2, p3, viewer.c, late.c, offLate.c, host.c, lateHost.c]) c.close();
}

async function testStage(base: string): Promise<void> {
  console.log("\n--- 19. Stage (host-driven presentation state, spotlight) ---");
  const created = await create(base, { namesShown: false });
  const room = created.roomId;
  const host = await spectator(base, room, created.hostKey);
  const st0 = host.welcome.stage;
  check(
    st0 && st0.v === 0 && st0.view === "grid" && st0.spotlight.seat === null && st0.spotlight.intervalMs === 15000 && typeof st0.spotlight.since === "number",
    `welcome.stage default (${JSON.stringify(st0)})`,
  );
  const viewer = await spectator(base, room);
  const { c: p1 } = await participant(base, room, token(), "Pia");
  const { c: p2 } = await participant(base, room, token(), "Ron");

  viewer.c.send({ type: "stage_set", view: "spotlight" });
  check((await viewer.c.next("error")).code === "forbidden", "stage_set from a non-host spectator → forbidden");
  p1.send({ type: "stage_set", view: "spotlight" });
  check((await p1.next("error")).code === "forbidden", "stage_set from a participant → forbidden");
  for (const bad of [{}, { view: "vote" }, { intervalMs: 10000 }, { spotlightSeat: 99 }, { spotlightSeat: "1" }]) {
    await sleep(150); // stay inside the host socket's burst budget (10 frames, +10/s)
    host.c.send({ type: "stage_set", ...bad });
    check((await host.c.next("error")).code === "bad_request", `stage_set ${JSON.stringify(bad)} → bad_request`);
  }
  check(await viewer.c.none("stage", 300), "rejected stage_set broadcasts nothing");

  await sleep(1000); // refill the burst budget
  const before = Date.now();
  host.c.send({ type: "stage_set", view: "spotlight", spotlightSeat: 2 });
  const sv = await viewer.c.next("stage");
  check(
    sv.v === 1 && sv.view === "spotlight" && sv.spotlight.seat === 2 && sv.spotlight.since >= before - 1000 && sv.spotlight.intervalMs === 15000,
    `stage → non-host spectator (${JSON.stringify(sv)})`,
  );
  check(JSON.stringify(await p1.next("stage")) === JSON.stringify(sv), "…to participants");
  check(JSON.stringify(await host.c.next("stage")) === JSON.stringify(sv), "…and to the host");
  const late = await spectator(base, room);
  check(JSON.stringify({ type: "stage", ...late.welcome.stage }) === JSON.stringify(sv), "a late joiner's welcome.stage is the current stage");

  await sleep(20);
  host.c.send({ type: "stage_set", spotlightSeat: null, intervalMs: 8000 });
  const auto = await viewer.c.next("stage");
  check(
    auto.v === 2 && auto.view === "spotlight" && auto.spotlight.seat === null && auto.spotlight.intervalMs === 8000 && auto.spotlight.since > sv.spotlight.since,
    "auto-cycle: interval 8 s, since reset",
  );
  host.c.send({ type: "stage_set", view: "grid" });
  const g = await viewer.c.next("stage");
  check(g.v === 3 && g.view === "grid" && g.spotlight.since === auto.spotlight.since, "a view change keeps the spotlight clock");

  host.c.send({ type: "stage_set", spotlightSeat: 1 });
  check((await viewer.c.next("stage")).spotlight.seat === 1, "pin seat 1");
  host.c.send({ type: "kick", seat: 1 });
  const unpinned = await viewer.c.next("stage");
  check(unpinned.v === 5 && unpinned.spotlight.seat === null, "kicking the pinned seat unpins it (stage broadcast)");
  host.c.send({ type: "stage_set", spotlightSeat: 1 });
  check((await host.c.next("error")).code === "bad_request", "pinning a kicked seat → bad_request");

  // The host's close flushes the coalesced stage.
  await sleep(500);
  host.c.send({ type: "stage_set", view: "spotlight", spotlightSeat: 2, intervalMs: 30000 });
  const last = await viewer.c.next("stage");
  for (const c of [p1, p2, viewer.c, late.c, host.c]) c.close();
  await sleep(1500);
  const again = await spectator(base, room);
  check(JSON.stringify({ type: "stage", ...again.welcome.stage }) === JSON.stringify(last), "after every socket closed, a new spectator gets the last stage");
  check(again.seats.length === 1 && again.seats[0].name === undefined, "…and names are still withheld");
  again.c.close();
}

/** The miniflare SQLite file of the room whose meta.room_id is `room`. */
function roomDb(persist: string, room: string): string {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".sqlite")) files.push(p);
    }
  };
  walk(persist);
  for (const f of files) {
    const db = new DatabaseSync(f);
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'room_id'").get() as { value?: string } | undefined;
      if (row?.value === room) return f;
    } catch {
      /* not a competition room */
    } finally {
      db.close();
    }
  }
  throw new Error(`no SQLite file for room ${room} under ${persist}`);
}

async function testRestart(port: number, instances: Instance[]): Promise<void> {
  console.log("\n--- 20. Stage + names across a Worker restart; legacy-room migration ---");
  const persist = mkdtempSync(join(tmpdir(), "competition-restart-"));
  instances.push({ base: "", stop: () => rmSync(persist, { recursive: true, force: true }) });
  const vars = { COMPETITION_MAX_ACTIVE: "1000", COMPETITION_DAILY_CREATES: "1000" };
  let w = await startWorker(port, vars, undefined, persist);
  instances.push(w);
  // Room A: the stage is written by the 10 s flush timer while the host stays connected.
  const a = await create(w.base, { namesShown: false });
  const hostA = await spectator(w.base, a.roomId, a.hostKey);
  const { reply: ja } = await participant(w.base, a.roomId, token(), "Aada P");
  hostA.c.send({ type: "stage_set", view: "spotlight", spotlightSeat: 1, intervalMs: 30000 });
  const stA = await hostA.c.next("stage");
  // Room B: names turned on; the stage is written when the host socket closes.
  const b = await create(w.base, { namesShown: false });
  const hostB = await spectator(w.base, b.roomId, b.hostKey);
  const { c: pb } = await participant(w.base, b.roomId, token(), "Bea Q");
  hostB.c.send({ type: "names_set", shown: true });
  await hostB.c.next("settings");
  hostB.c.send({ type: "stage_set", view: "spotlight" });
  const stB = await hostB.c.next("stage");
  // Room C: turned into a pre-stage-2 ("legacy") room offline below.
  const c = await create(w.base);
  const { c: pc } = await participant(w.base, c.roomId, token(), "Cid R");
  pb.close();
  hostB.c.close();
  pc.close();
  await sleep(11000); // > FLUSH_DELAY_MS, room A's host still connected
  w.stop();
  for (let i = 0; i < 40 && (await isUp(w.base)); i++) await sleep(250);
  await sleep(1500); // let workerd release its SQLite files

  // Rewrite room C as a pre-stage-2 build left it: no anon column, no schema/names_shown/stage keys.
  const dbFile = roomDb(persist, c.roomId);
  const db = new DatabaseSync(dbFile);
  db.exec("ALTER TABLE seats DROP COLUMN anon");
  db.exec("DELETE FROM meta WHERE key IN ('schema', 'names_shown', 'stage')");
  db.close();

  w = await startWorker(port, vars, undefined, persist);
  instances.push(w);
  const sa = await spectator(w.base, a.roomId);
  check(
    JSON.stringify({ type: "stage", ...sa.welcome.stage }) === JSON.stringify(stA),
    `restart: room A's stage (timer flush, host connected) survived (${JSON.stringify(sa.welcome.stage)} vs ${JSON.stringify(stA)})`,
  );
  check(sa.welcome.settings.namesShown === false && sa.seats.length === 1 && sa.seats[0].name === undefined, "restart: room A's names are still hidden");
  check(sa.seats[0].anon === ja.anon, "restart: anon is stable");
  check(wireFree(sa.c, ["Aada P"]), "restart: no name on the wire to the spectator");
  const ha = await spectator(w.base, a.roomId, a.hostKey);
  check((await ha.c.next("names")).names[0]?.name === "Aada P", "restart: the host still gets the name");
  const sb = await spectator(w.base, b.roomId);
  check(JSON.stringify({ type: "stage", ...sb.welcome.stage }) === JSON.stringify(stB), "restart: room B's stage (written on host close) survived");
  check(sb.welcome.settings.namesShown === true && sb.seats[0]?.name === "Bea Q", "restart: room B's names stay shown");
  const sc = await spectator(w.base, c.roomId);
  check(
    sc.welcome.settings.namesShown === true && sc.seats[0]?.name === "Cid R" && sc.seats[0]?.anon === 1,
    "legacy room: migrated on load (names shown, anon = seat)",
  );
  check(sc.welcome.stage?.v === 0 && sc.welcome.stage.view === "grid", "legacy room: default stage");
  const { reply: jc } = await participant(w.base, c.roomId, token(), "Dee S");
  check(jc.type === "joined" && jc.seat === 2 && Number.isInteger(jc.anon) && jc.anon !== 1, "legacy room: a new seat gets a fresh, unique anon");
  for (const x of [sa.c, ha.c, sb.c, sc.c]) x.close();
}

interface Instance {
  base: string;
  stop: () => void;
}

async function isUp(base: string): Promise<boolean> {
  try {
    return (await fetch(`${base}/turn-credentials`)).status === 200;
  } catch {
    return false;
  }
}

async function startWorker(
  port: number,
  vars: Record<string, string>,
  createLimit?: number,
  keepPersist?: string,
): Promise<Instance> {
  const base = `http://127.0.0.1:${port}`;
  if (await isUp(base)) throw new Error(`port ${port} is already in use`);
  // `keepPersist`: reuse this directory and leave its removal to the caller (restart tests).
  const persist = keepPersist ?? mkdtempSync(join(tmpdir(), "competition-test-"));
  const args = ["wrangler", "dev", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", persist];
  if (createLimit !== undefined) {
    // A copy of wrangler.toml with a raised per-IP create limit (to test the
    // TOTP lockout without the edge limiter masking it).
    const original = readFileSync("wrangler.toml", "utf8");
    const patched = original
      .replace('main = "src/index.ts"', `main = ${JSON.stringify(resolve("src/index.ts"))}`)
      .replace(/(name = "COMPETITION_CREATE_LIMITER"[\s\S]*?simple = \{ limit = )\d+/, `$1${createLimit}`);
    if (patched === original || !patched.includes(`limit = ${createLimit}`)) throw new Error("could not patch wrangler.toml");
    const config = join(persist, "wrangler.toml");
    writeFileSync(config, patched);
    args.push("--config", config);
  }
  for (const [k, v] of Object.entries(vars)) args.push("--var", `${k}:${v}`);
  const proc: ChildProcess = spawn("npx", args, { cwd: process.cwd(), stdio: "ignore", detached: true });
  const stop = () => {
    try {
      process.kill(-proc.pid!, "SIGTERM");
    } catch {
      /* gone */
    }
    if (!keepPersist) rmSync(persist, { recursive: true, force: true });
  };
  const start = Date.now();
  while (Date.now() - start < 30000) {
    if (await isUp(base)) return { base, stop };
    await sleep(500);
  }
  stop();
  throw new Error(`wrangler dev did not start on ${base} within 30 s`);
}

async function run(): Promise<void> {
  const instances: Instance[] = [];
  const external = process.env.COMPETITION_BASE_URL;
  try {
    const main = external
      ? { base: external, stop: () => {} }
      : await startWorker(8791, { COMPETITION_MAX_ACTIVE: "1000", COMPETITION_DAILY_CREATES: "1000" });
    instances.push(main);
    console.log(`Competition integration tests against ${main.base}`);
    await testCreate(main.base);
    await testUnknownRoom(main.base);
    await testNoCreateViaRoomRoute(main.base);
    await testSeatsAndSpectators(main.base);
    await testSetCompetition(main.base);
    await testFreeAndFrames(main.base);
    await testWaitingAndStartNow(main.base);
    await testExtend(main.base);
    await testSocketLimits(main.base);
    await testNamesToggle(main.base);
    await testStage(main.base);
    if (!external) {
      await testRestart(8796, instances);
      const quota = await startWorker(8792, { COMPETITION_MAX_ACTIVE: "2", COMPETITION_DAILY_CREATES: "3" });
      instances.push(quota);
      await testQuota(quota.base);
      const totp = await startWorker(8793, {
        COMPETITION_TOTP_SEEDS: `alice:${RFC_SEED_B32},bob:${BOB_SEED_B32}`,
        COMPETITION_MAX_ACTIVE: "1",
        COMPETITION_DAILY_CREATES: "1",
      }, 1000);
      instances.push(totp);
      await testTotp(totp.base);
      const totpEdge = await startWorker(8795, { COMPETITION_TOTP_SEEDS: `alice:${RFC_SEED_B32}` });
      instances.push(totpEdge);
      await testTotpEdgeLimit(totpEdge.base);
      const broken = await startWorker(8794, { COMPETITION_TOTP_SEEDS: "alice:short" });
      instances.push(broken);
      await testMisconfigured(broken.base);
    }
    console.log(`\nALL COMPETITION TESTS PASSED (${passed} checks)\n`);
    process.exitCode = 0;
  } catch (err) {
    console.error("\nCompetition test suite failed:", err);
    console.log(`Summary: ${passed} passed before the failure`);
    process.exitCode = 1;
  } finally {
    for (const c of sockets) c.close();
    for (const i of [...instances].reverse()) i.stop();
    setTimeout(() => process.exit(process.exitCode ?? 0), 200);
  }
}

run();
