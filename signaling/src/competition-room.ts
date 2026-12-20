// One Durable Object per Brick Play competition ("Kisa"). Server-authoritative
// seats, clock, starter kit and final builds; participants and spectators talk
// to it over plain WebSockets (hibernation API). Protocol: brick-play
// docs/plans/competition-mode.md §3; decisions live in competition-logic.ts and
// brick-payload.ts so this class stays a thin storage + socket shell.
//
// Hibernation: everything needed after a wake is rebuilt in the constructor
// from SQLite (meta + seat summaries, starter re-decoded) and from each
// socket's attachment `{ role, seat?, host?, lastModelAt?, lastThumbAt? }`.
// Accepted models/thumbnails are fanned out immediately but written lazily: a
// dirty map is flushed by an in-memory timer FLUSH_DELAY_MS (10 s) later (one
// UPDATE per dirty seat; the pending timer keeps the object from hibernating
// with unwritten builds), and synchronously on `end_now`, participant
// disconnects and the end + grace alarm.

import { DurableObject } from "cloudflare:workers";
import { isAllowedOrigin, type Env } from "./index.ts";
import {
  bricksOf,
  bytesToBase64,
  decodePayload,
  decodeBase64Payload,
  isDecodeError,
  validateBuild,
  type CompetitionKind,
  type Decoded,
} from "./brick-payload.ts";
import {
  CLOSE_FULL_SPECTATORS,
  CLOSE_KICKED,
  CLOSE_NOT_FOUND,
  CLOSE_PURGED,
  CLOSE_RATE_LIMITED,
  CLOSE_REPLACED,
  COUNTS_INTERVAL_MS,
  FLUSH_DELAY_MS,
  INTERNAL_CREATE_HEADER,
  MAX_SPECTATORS,
  MODEL_FLOOR_MS,
  THUMB_FLOOR_MS,
  applyHostCommand,
  applyStageSet,
  checkThrottle,
  constantTimeEqual,
  decideJoin,
  nameVisible,
  nextAlarm,
  parseClientMessage,
  parseStoredStage,
  pickAnon,
  phaseAt,
  purgeAtFor,
  spendMessage,
  sanitizeName,
  sha256Hex,
  stageAfterKick,
  updatesClosed,
  validateCreate,
  type ClientMessage,
  type ErrorCode,
  type Settings,
  type SocketBudget,
  type FrameRef,
  type Stage,
  type StagePatch,
} from "./competition-logic.ts";

interface Attachment {
  role: "pending" | "participant" | "spectator";
  seat?: number;
  host?: boolean;
  lastModelAt?: number;
  lastThumbAt?: number;
  budget?: SocketBudget;
}

interface Meta {
  roomId: string;
  hostKeyHash: string;
  kind: CompetitionKind;
  starter: string;
  settings: Settings;
  createdAt: number;
  purgeAt: number;
}

interface SeatState {
  seat: number;
  /** Random display number (phase 2 E4); legacy rows: the seat number. */
  anon: number;
  tokenHash: string;
  name: string;
  kicked: boolean;
  bricks: number;
  modelAt: number | null;
  thumbAt: number | null;
}

interface Dirty {
  model?: string;
  thumb?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS seats (
  seat INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  anon INTEGER,
  joined_at INTEGER NOT NULL,
  kicked INTEGER NOT NULL DEFAULT 0,
  bricks INTEGER NOT NULL DEFAULT 0,
  model TEXT, model_at INTEGER,
  thumb TEXT, thumb_at INTEGER
);`;

/** meta.schema of rooms written by this build (phase 2 stage 2: seats.anon, names_shown, stage). */
const SCHEMA_VERSION = 2;

export class CompetitionRoom extends DurableObject<Env> {
  private meta: Meta | null = null;
  private starter: Decoded | null = null;
  private seats = new Map<number, SeatState>();
  private dirty = new Map<number, Dirty>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = new WeakSet<WebSocket>();
  private lastCountsAt = 0;
  private countsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Presentation state; written lazily with the dirty seats (phase 2 E3). */
  private stage: Stage = parseStoredStage(undefined, 0);
  private stageDirty = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.load();
  }

  // ── Storage ────────────────────────────────────────────────────────────────

  private sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  /** Rebuild in-memory state; an unknown room touches no storage. */
  private load(): void {
    const hasMeta = this.sql()
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .toArray().length > 0;
    if (!hasMeta) return;
    const kv = new Map<string, string>();
    for (const row of this.sql().exec<{ key: string; value: string }>("SELECT key, value FROM meta")) {
      kv.set(row.key, row.value);
    }
    if (!kv.has("host_key_hash")) return;
    if (Number(kv.get("schema") ?? 1) < SCHEMA_VERSION) this.ensureSchemaV2();
    const num = (k: string) => Number(kv.get(k));
    this.meta = {
      roomId: kv.get("room_id")!,
      hostKeyHash: kv.get("host_key_hash")!,
      kind: kv.get("kind") === "set" ? "set" : "free",
      starter: kv.get("starter")!,
      settings: {
        maxParticipants: num("max_participants"),
        startAt: num("start_at"),
        endAt: num("end_at"),
        buildMinutes: num("build_minutes"),
        // Rooms from before the names toggle always showed names.
        namesShown: kv.get("names_shown") !== "0",
      },
      createdAt: num("created_at"),
      purgeAt: num("purge_at"),
    };
    this.stage = parseStoredStage(kv.get("stage"), this.meta.createdAt);
    const decoded = decodeBase64Payload(this.meta.starter);
    this.starter = isDecodeError(decoded) ? null : decoded;
    for (const r of this.sql().exec<{
      seat: number;
      anon: number | null;
      token_hash: string;
      name: string;
      kicked: number;
      bricks: number;
      model_at: number | null;
      thumb_at: number | null;
    }>("SELECT seat, anon, token_hash, name, kicked, bricks, model_at, thumb_at FROM seats ORDER BY seat")) {
      this.seats.set(r.seat, {
        seat: r.seat,
        anon: r.anon ?? r.seat,
        tokenHash: r.token_hash,
        name: r.name,
        kicked: r.kicked !== 0,
        bricks: r.bricks,
        modelAt: r.model_at,
        thumbAt: r.thumb_at,
      });
    }
  }

  /**
   * Lazy migration of a pre-stage-2 room (one ALTER + one UPDATE + one meta
   * row, once per room). Never runs for unknown rooms: load() returns before.
   */
  private ensureSchemaV2(): void {
    this.ctx.storage.transactionSync(() => {
      const hasAnon =
        this.sql().exec("SELECT 1 FROM pragma_table_info('seats') WHERE name = 'anon'").toArray().length > 0;
      if (!hasAnon) this.sql().exec("ALTER TABLE seats ADD COLUMN anon INTEGER");
      this.sql().exec("UPDATE seats SET anon = seat WHERE anon IS NULL");
      this.writeMeta({ schema: SCHEMA_VERSION });
    });
  }

  private writeMeta(entries: Record<string, string | number>): void {
    for (const [k, v] of Object.entries(entries)) {
      this.sql().exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", k, String(v));
    }
  }

  private storedColumn(seat: number, column: "model" | "thumb"): string | null {
    const row = this.sql()
      .exec<{ v: string | null }>(`SELECT ${column} AS v FROM seats WHERE seat = ?`, seat)
      .toArray()[0];
    return row?.v ?? null;
  }

  private currentModel(seat: number): string | null {
    return this.dirty.get(seat)?.model ?? this.storedColumn(seat, "model");
  }

  /** Write every dirty seat (one UPDATE each) and a changed stage (one meta row). */
  private flush(): void {
    for (const [seatNo, d] of this.dirty) {
      const s = this.seats.get(seatNo);
      if (!s) continue;
      this.sql().exec(
        "UPDATE seats SET bricks = ?, model = COALESCE(?, model), model_at = ?, thumb = COALESCE(?, thumb), thumb_at = ? WHERE seat = ?",
        s.bricks,
        d.model ?? null,
        s.modelAt,
        d.thumb ?? null,
        s.thumbAt,
        seatNo,
      );
    }
    this.dirty.clear();
    if (this.stageDirty) {
      this.writeMeta({ stage: JSON.stringify(this.stage) });
      this.stageDirty = false;
    }
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  private async rearm(): Promise<void> {
    if (!this.meta) return;
    const t = nextAlarm({
      now: Date.now(),
      flushAt: null,
      endAt: this.meta.settings.endAt,
      purgeAt: this.meta.purgeAt,
    });
    const current = await this.ctx.storage.getAlarm();
    if (current !== t) await this.ctx.storage.setAlarm(t);
  }

  /**
   * Write the dirty seats FLUSH_DELAY_MS from now. An in-memory timer, not a
   * storage alarm: the dirty map lives in memory, and a pending timer keeps the
   * object from hibernating (which would discard the map) until it has been
   * written. It also saves the billed `setAlarm` row write per cycle. The alarm
   * stays for the end + grace flush and the purge.
   */
  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, FLUSH_DELAY_MS);
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────

  override async fetch(request: Request): Promise<Response> {
    const origin = request.headers.get("Origin");
    if (!isAllowedOrigin(origin, this.env)) {
      return new Response("Forbidden origin", { status: 403 });
    }
    // Creation only from the Worker's /competition/create path, after its
    // TOTP / quota / limiter checks (it sets this header; the public room
    // route forwards nothing but GET).
    if (request.method === "POST" && request.headers.get(INTERNAL_CREATE_HEADER) === "1") {
      return this.create(request, origin);
    }
    if (request.method === "GET") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected WebSocket", { status: 426 });
      }
      return this.openSocket();
    }
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST, OPTIONS" } });
  }

  private async create(request: Request, origin: string | null): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON body", code: "bad_request" }, 400, origin);
    }
    const result = validateCreate(body, Date.now());
    if (!result.ok) return json({ error: result.error, code: result.code }, 400, origin);
    const v = result.value;
    const hostKeyHash = await sha256Hex(v.hostKey);
    // Re-check after the await: two racing creates must not both win.
    if (this.meta) return json({ error: "Competition already exists", code: "exists" }, 409, origin);

    const now = Date.now();
    const purgeAt = purgeAtFor(v.settings.endAt, 0);
    const createdBy = (body as Record<string, unknown>).createdBy;
    this.ctx.storage.transactionSync(() => {
      this.sql().exec(SCHEMA);
      this.writeMeta({
        room_id: v.roomId,
        host_key_hash: hostKeyHash,
        kind: v.kind,
        starter: v.starter,
        max_participants: v.settings.maxParticipants,
        build_minutes: v.settings.buildMinutes,
        start_at: v.settings.startAt,
        end_at: v.settings.endAt,
        created_at: now,
        purge_at: purgeAt,
        created_by: typeof createdBy === "string" ? createdBy : "",
        names_shown: v.settings.namesShown ? 1 : 0,
        schema: SCHEMA_VERSION,
      });
    });
    this.meta = {
      roomId: v.roomId,
      hostKeyHash,
      kind: v.kind,
      starter: v.starter,
      settings: v.settings,
      createdAt: now,
      purgeAt,
    };
    this.starter = v.decodedStarter;
    this.stage = parseStoredStage(undefined, now);
    await this.rearm();
    return json(
      { ok: true, roomId: v.roomId, kind: v.kind, settings: v.settings, now: Date.now() },
      201,
      origin,
    );
  }

  private openSocket(): Response {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    if (!this.meta) {
      // Unknown room: a plain (non-hibernating) socket, no storage writes.
      server.accept();
      send(server, { type: "error", code: "not_found", message: "No such competition" });
      tryClose(server, CLOSE_NOT_FOUND, "not_found");
      return new Response(null, { status: 101, webSocket: client });
    }
    this.ctx.acceptWebSocket(server, ["c"]);
    server.serializeAttachment({ role: "pending" } satisfies Attachment);
    const now = Date.now();
    send(server, {
      type: "welcome",
      roomId: this.meta.roomId,
      now,
      kind: this.meta.kind,
      settings: this.meta.settings,
      seatsTaken: this.seatsTaken(),
      starter: this.meta.starter,
      stage: this.stage,
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  // ── Socket helpers ───────────────────────────────────────────────────────────

  private att(ws: WebSocket): Attachment {
    return (ws.deserializeAttachment() as Attachment | null) ?? { role: "pending" };
  }

  private setAtt(ws: WebSocket, att: Attachment): void {
    ws.serializeAttachment(att);
  }

  private sockets(except?: WebSocket): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((s) => s !== except && !this.closed.has(s) && s.readyState === WebSocket.OPEN);
  }

  private spectators(except?: WebSocket): WebSocket[] {
    return this.sockets(except).filter((s) => this.att(s).role === "spectator");
  }

  private seatSockets(seat: number, except?: WebSocket): WebSocket[] {
    return this.sockets(except).filter((s) => {
      const a = this.att(s);
      return a.role === "participant" && a.seat === seat;
    });
  }

  private onlineSeats(except?: WebSocket): Set<number> {
    const online = new Set<number>();
    for (const s of this.sockets(except)) {
      const a = this.att(s);
      if (a.role === "participant" && a.seat !== undefined && !this.seats.get(a.seat)?.kicked) {
        online.add(a.seat);
      }
    }
    return online;
  }

  private seatsTaken(): number {
    let n = 0;
    for (const s of this.seats.values()) if (!s.kicked) n++;
    return n;
  }

  private error(ws: WebSocket, code: ErrorCode, extra: object = {}): void {
    send(ws, { type: "error", code, ...extra });
  }

  private toSpectators(msg: unknown): void {
    const data = JSON.stringify(msg);
    for (const s of this.spectators()) sendRaw(s, data);
  }

  private toAll(msg: unknown): void {
    const data = JSON.stringify(msg);
    for (const s of this.sockets()) sendRaw(s, data);
  }

  /** Whether `ws` may receive participant names (host, or names shown). */
  private seesNames(ws: WebSocket): boolean {
    return nameVisible({ host: this.att(ws).host === true, namesShown: this.meta!.settings.namesShown });
  }

  /** A `seat` frame; `name` only when `withName` (see `nameVisible`). */
  private seatMessage(
    s: SeatState,
    online: boolean,
    extra: { model?: string | null; thumb?: string | null } = {},
    withName = true,
  ): Record<string, unknown> {
    const msg: Record<string, unknown> = { type: "seat", seat: s.seat, anon: s.anon };
    if (withName) msg.name = s.name;
    msg.online = online;
    msg.bricks = s.bricks;
    if (extra.model) {
      msg.model = extra.model;
      if (s.modelAt !== null) msg.modelAt = s.modelAt;
    }
    if (extra.thumb) {
      msg.thumb = extra.thumb;
      if (s.thumbAt !== null) msg.thumbAt = s.thumbAt;
    }
    return msg;
  }

  /**
   * Fan a `seat` frame out to the spectators, serialised once with and once
   * without the name. `nameChanged`: a rename, which is pointless (and
   * dropped) for sockets that may not see names.
   */
  private seatToSpectators(
    s: SeatState,
    online: boolean,
    extra: { model?: string | null; thumb?: string | null } = {},
    nameChanged = false,
  ): void {
    let named: string | null = null;
    let anonymous: string | null = null;
    for (const ws of this.spectators()) {
      if (this.seesNames(ws)) {
        named ??= JSON.stringify(this.seatMessage(s, online, extra, true));
        sendRaw(ws, named);
      } else if (!nameChanged) {
        anonymous ??= JSON.stringify(this.seatMessage(s, online, extra, false));
        sendRaw(ws, anonymous);
      }
    }
  }

  /** Every non-kicked seat's name, for a `names` frame. */
  private allNames(): { seat: number; name: string }[] {
    return [...this.seats.values()]
      .filter((s) => !s.kicked)
      .sort((a, b) => a.seat - b.seat)
      .map((s) => ({ seat: s.seat, name: s.name }));
  }

  private countsMessage(except?: WebSocket): Record<string, unknown> {
    return {
      type: "counts",
      seatsTaken: this.seatsTaken(),
      maxParticipants: this.meta!.settings.maxParticipants,
      online: this.onlineSeats(except).size,
      spectators: this.spectators(except).length,
    };
  }

  /** Fan out `counts` to spectators, at most once per COUNTS_INTERVAL_MS. */
  private scheduleCounts(except?: WebSocket): void {
    if (!this.meta) return;
    const wait = this.lastCountsAt + COUNTS_INTERVAL_MS - Date.now();
    if (wait <= 0) {
      this.lastCountsAt = Date.now();
      const msg = this.countsMessage(except);
      const data = JSON.stringify(msg);
      for (const s of this.spectators(except)) sendRaw(s, data);
      return;
    }
    if (this.countsTimer !== null) return;
    this.countsTimer = setTimeout(() => {
      this.countsTimer = null;
      this.scheduleCounts();
    }, wait);
  }

  // ── WebSocket events ──────────────────────────────────────────────────────────

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.meta || !this.starter) {
      this.error(ws, "not_found", { message: "No such competition" });
      tryClose(ws, CLOSE_NOT_FOUND, "not_found");
      return;
    }
    const parsed = parseClientMessage(message);
    // Per-socket budget (§13): every frame that reaches us counts (the
    // ping auto-response never does).
    const att = this.att(ws);
    const spent = spendMessage(att.budget, Date.now(), {
      pending: att.role === "pending",
      auth: parsed.ok && (parsed.msg.type === "join" || parsed.msg.type === "host_auth"),
    });
    this.setAtt(ws, { ...att, budget: spent.budget });
    if (!spent.ok) {
      this.error(ws, "rate_limited", { message: "Too many messages" });
      this.closed.add(ws);
      tryClose(ws, CLOSE_RATE_LIMITED, "rate_limited");
      this.onGone(ws, true);
      return;
    }
    if (!parsed.ok) {
      if (!parsed.ignore) this.error(ws, parsed.code, { message: parsed.message, ...parsed.ref });
      return;
    }
    await this.handle(ws, parsed.msg);
  }

  private async handle(ws: WebSocket, msg: ClientMessage): Promise<void> {
    const att = this.att(ws);
    switch (msg.type) {
      case "join":
        if (att.role !== "pending") return this.error(ws, "invalid_state", { message: "already joined" });
        return this.join(ws, msg.token, msg.name);
      case "spectate":
        if (att.role !== "pending") return this.error(ws, "invalid_state", { message: "already joined" });
        return this.spectate(ws);
      case "host_auth":
        if (att.role !== "spectator") return this.error(ws, "invalid_state", { message: "spectate first" });
        return this.hostAuth(ws, msg.hostKey);
      case "model":
      case "thumb":
      case "rename": {
        // Every reply to a model/thumb frame echoes its kind and `seq`.
        const ref: FrameRef | undefined =
          msg.type === "rename"
            ? undefined
            : { frame: msg.type, ...(msg.seq === undefined ? {} : { seq: msg.seq }) };
        const seat = att.role === "participant" && att.seat !== undefined ? this.seats.get(att.seat) : undefined;
        if (!seat) return this.error(ws, "not_joined", ref);
        if (seat.kicked) {
          this.error(ws, "kicked", ref);
          tryClose(ws, CLOSE_KICKED, "kicked");
          return;
        }
        if (msg.type === "model") return this.model(ws, att, seat, msg.bytes, ref!);
        if (msg.type === "thumb") return this.thumb(ws, att, seat, msg.t, ref!);
        return this.rename(ws, seat, msg.name);
      }
      case "kick":
      case "start_now":
      case "end_now":
      case "extend":
      case "names_set":
      case "stage_set":
        if (att.role !== "spectator" || !att.host) return this.error(ws, "forbidden");
        if (msg.type === "kick") return this.kick(ws, msg.seat);
        if (msg.type === "names_set") return this.namesSet(msg.shown);
        if (msg.type === "stage_set") return this.stageSet(ws, msg.patch);
        return this.hostCommand(ws, msg.type, msg.type === "extend" ? msg.minutes : 0);
    }
  }

  private async join(ws: WebSocket, token: string, name: string | undefined): Promise<void> {
    const tokenHash = await sha256Hex(token);
    const meta = this.meta!;
    const now = Date.now();
    const decision = decideJoin({ seats: [...this.seats.values()], tokenHash, name, settings: meta.settings, now });
    if (decision.action === "error") {
      this.error(ws, decision.code);
      if (decision.fatal) tryClose(ws, CLOSE_KICKED, "kicked");
      return;
    }
    let seat: SeatState;
    const wasOnline = this.onlineSeats(ws);
    if (decision.action === "create") {
      const used = [...this.seats.values()].filter((x) => !x.kicked).map((x) => x.anon);
      seat = {
        seat: decision.seat,
        anon: pickAnon(used, meta.settings.maxParticipants),
        tokenHash,
        name: decision.name,
        kicked: false,
        bricks: bricksOf(this.starter!),
        modelAt: null,
        thumbAt: null,
      };
      this.sql().exec(
        "INSERT INTO seats (seat, anon, token_hash, name, joined_at, bricks) VALUES (?, ?, ?, ?, ?, ?)",
        seat.seat,
        seat.anon,
        tokenHash,
        seat.name,
        now,
        seat.bricks,
      );
      this.seats.set(seat.seat, seat);
      if (this.seats.size === 1) {
        // First seat ever: keep the builds for the full retention period.
        meta.purgeAt = purgeAtFor(meta.settings.endAt, 1);
        this.writeMeta({ purge_at: meta.purgeAt });
        await this.rearm();
      }
    } else {
      seat = this.seats.get(decision.seat)!;
    }
    this.setAtt(ws, { ...this.att(ws), role: "participant", seat: seat.seat });
    for (const old of this.seatSockets(seat.seat, ws)) {
      this.closed.add(old);
      tryClose(old, CLOSE_REPLACED, "replaced");
    }
    const model = this.currentModel(seat.seat);
    const joined: Record<string, unknown> = {
      type: "joined",
      seat: seat.seat,
      anon: seat.anon,
      name: seat.name,
      resumed: decision.action === "resume",
      now,
      settings: meta.settings,
      bricks: seat.bricks,
    };
    if (model) {
      joined.model = model;
      if (seat.modelAt !== null) joined.modelAt = seat.modelAt;
    }
    send(ws, joined);
    if (decision.action === "create" || !wasOnline.has(seat.seat)) {
      this.seatToSpectators(seat, true);
      this.scheduleCounts();
    }
  }

  private spectate(ws: WebSocket): void {
    if (this.spectators(ws).length >= MAX_SPECTATORS) {
      this.error(ws, "full_spectators");
      tryClose(ws, CLOSE_FULL_SPECTATORS, "full_spectators");
      return;
    }
    this.setAtt(ws, { ...this.att(ws), role: "spectator" });
    const online = this.onlineSeats();
    const withName = this.seesNames(ws);
    const stored = new Map<number, { model: string | null; thumb: string | null }>();
    for (const r of this.sql().exec<{ seat: number; model: string | null; thumb: string | null }>(
      "SELECT seat, model, thumb FROM seats WHERE kicked = 0 ORDER BY seat",
    )) {
      stored.set(r.seat, { model: r.model, thumb: r.thumb });
    }
    for (const s of [...this.seats.values()].sort((a, b) => a.seat - b.seat)) {
      if (s.kicked) continue;
      const d = this.dirty.get(s.seat);
      const st = stored.get(s.seat);
      send(
        ws,
        this.seatMessage(s, online.has(s.seat), {
          model: d?.model ?? st?.model ?? null,
          thumb: d?.thumb ?? st?.thumb ?? null,
        }, withName),
      );
    }
    send(ws, this.countsMessage());
    this.scheduleCounts();
  }

  private async hostAuth(ws: WebSocket, hostKey: string): Promise<void> {
    const hash = await sha256Hex(hostKey);
    if (!constantTimeEqual(hash, this.meta!.hostKeyHash)) return this.error(ws, "forbidden");
    // Re-read the attachment: frames handled during the await may have updated
    // its rate-limit buckets, and writing back the pre-await copy would undo
    // them.
    this.setAtt(ws, { ...this.att(ws), host: true });
    send(ws, { type: "host_ok" });
    // The spectate sync before host_auth was public; the host always gets names.
    send(ws, { type: "names", shown: this.meta!.settings.namesShown, names: this.allNames() });
  }

  /**
   * The start/end gate shared by `model` and `thumb`. Before the start the
   * frame is answered with `not_started` and the time left, so a client whose
   * clock runs ahead keeps the frame pending and sends it again.
   */
  private closedFor(ws: WebSocket, ref: FrameRef, now: number): boolean {
    const settings = this.meta!.settings;
    if (updatesClosed(settings, now)) {
      this.error(ws, "ended", ref);
      return true;
    }
    if (phaseAt(settings, now) === "waiting") {
      this.error(ws, "not_started", { ...ref, retryInMs: Math.max(0, settings.startAt - now) });
      return true;
    }
    return false;
  }

  private async model(
    ws: WebSocket,
    att: Attachment,
    seat: SeatState,
    bytes: Uint8Array,
    ref: FrameRef,
  ): Promise<void> {
    const meta = this.meta!;
    const now = Date.now();
    if (this.closedFor(ws, ref, now)) return;
    const throttle = checkThrottle(seat.modelAt, now, MODEL_FLOOR_MS);
    if (!throttle.ok) return this.error(ws, "throttled", { ...ref, retryInMs: throttle.retryInMs });
    const ack = ref.seq === undefined ? {} : { seq: ref.seq };

    const b64 = bytesToBase64(bytes);
    const current = this.currentModel(seat.seat);
    if (b64 === current) {
      // Identical to the stored model: accepted without a store or fan-out.
      send(ws, { type: "accepted", ...ack, modelAt: seat.modelAt, bricks: seat.bricks });
      return;
    }

    const decoded = decodePayload(bytes);
    const verdict = isDecodeError(decoded)
      ? ({ ok: false, reason: decoded.error, detail: undefined } as const)
      : validateBuild(this.starter!, decoded, meta.kind);
    if (!verdict.ok) {
      const err: Record<string, unknown> = { ...ref, reason: verdict.reason, message: "Build rejected" };
      if (verdict.detail) err.detail = verdict.detail;
      this.error(ws, "rejected_build", err);
      const resync: Record<string, unknown> = { type: "resync", model: current ?? meta.starter };
      if (current && seat.modelAt !== null) resync.modelAt = seat.modelAt;
      send(ws, resync);
      return;
    }

    seat.bricks = verdict.bricks;
    seat.modelAt = now;
    this.dirty.set(seat.seat, { ...this.dirty.get(seat.seat), model: b64 });
    this.setAtt(ws, { ...att, lastModelAt: now });
    send(ws, { type: "accepted", ...ack, modelAt: now, bricks: seat.bricks });
    this.seatToSpectators(seat, true, { model: b64 });
    this.scheduleFlush();
  }

  private async thumb(ws: WebSocket, att: Attachment, seat: SeatState, t: string, ref: FrameRef): Promise<void> {
    const now = Date.now();
    if (this.closedFor(ws, ref, now)) return;
    if (seat.modelAt === null) return;
    const throttle = checkThrottle(seat.thumbAt, now, THUMB_FLOOR_MS);
    if (!throttle.ok) return this.error(ws, "throttled", { ...ref, retryInMs: throttle.retryInMs });
    seat.thumbAt = now;
    this.dirty.set(seat.seat, { ...this.dirty.get(seat.seat), thumb: t });
    this.setAtt(ws, { ...att, lastThumbAt: now });
    this.seatToSpectators(seat, true, { thumb: t });
    this.scheduleFlush();
  }

  private rename(ws: WebSocket, seat: SeatState, raw: string): void {
    if (Date.now() > this.meta!.settings.endAt) return this.error(ws, "ended");
    const name = sanitizeName(raw);
    if (name === null) return this.error(ws, "bad_request", { message: "name must be 1–24 characters" });
    seat.name = name;
    this.sql().exec("UPDATE seats SET name = ? WHERE seat = ?", name, seat.seat);
    this.seatToSpectators(seat, this.onlineSeats().has(seat.seat), {}, true);
  }

  private kick(ws: WebSocket, seatNo: number): void {
    const seat = this.seats.get(seatNo);
    if (!seat || seat.kicked) return this.error(ws, "bad_request", { message: `no seat ${seatNo}` });
    seat.kicked = true;
    this.sql().exec("UPDATE seats SET kicked = 1 WHERE seat = ?", seatNo);
    for (const s of this.seatSockets(seatNo)) {
      this.error(s, "kicked");
      this.closed.add(s);
      tryClose(s, CLOSE_KICKED, "kicked");
    }
    this.toSpectators({ type: "seat_removed", seat: seatNo });
    const unpinned = stageAfterKick(this.stage, seatNo, Date.now());
    if (unpinned) this.setStage(unpinned);
    // Capacity changed: send counts right away rather than throttled.
    this.lastCountsAt = 0;
    this.scheduleCounts();
  }

  /** Host names toggle: written at once (privacy state is never coalesced). */
  private namesSet(shown: boolean): void {
    const meta = this.meta!;
    if (meta.settings.namesShown !== shown) {
      meta.settings = { ...meta.settings, namesShown: shown };
      this.writeMeta({ names_shown: shown ? 1 : 0 });
    }
    const full = JSON.stringify({ type: "names", shown, names: this.allNames() });
    const none = JSON.stringify({ type: "names", shown, names: [] });
    for (const s of this.spectators()) sendRaw(s, this.seesNames(s) ? full : none);
    this.toAll({ type: "settings", now: Date.now(), settings: meta.settings });
  }

  private stageSet(ws: WebSocket, patch: StagePatch): void {
    const result = applyStageSet(this.stage, patch, { now: Date.now(), seats: [...this.seats.values()] });
    if (!result.ok) return this.error(ws, result.code, { message: result.message });
    this.setStage(result.stage);
  }

  /** Adopt a new stage: broadcast now, persist with the next flush (≤ 1 write per FLUSH_DELAY_MS). */
  private setStage(stage: Stage): void {
    this.stage = stage;
    this.stageDirty = true;
    this.toAll({ type: "stage", ...stage });
    this.scheduleFlush();
  }

  private async hostCommand(
    ws: WebSocket,
    cmd: "start_now" | "end_now" | "extend",
    minutes: number,
  ): Promise<void> {
    const meta = this.meta!;
    const now = Date.now();
    const result = applyHostCommand(cmd, meta.settings, now, minutes);
    if (!result.ok) return this.error(ws, result.code, { message: result.message });
    const next = result.settings;
    if (cmd === "end_now") this.flush();
    meta.settings = next;
    meta.purgeAt = purgeAtFor(next.endAt, this.seats.size);
    this.writeMeta({
      start_at: next.startAt,
      end_at: next.endAt,
      build_minutes: next.buildMinutes,
      purge_at: meta.purgeAt,
    });
    this.toAll({ type: "settings", now, settings: next });
    await this.rearm();
    try {
      const quota = this.env.COMPETITION_QUOTA.get(this.env.COMPETITION_QUOTA.idFromName("global"));
      await quota.setEnd(meta.roomId, next.endAt);
    } catch (e) {
      console.warn("CompetitionRoom: quota setEnd failed", e);
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.onGone(ws);
    tryClose(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.onGone(ws);
  }

  private onGone(ws: WebSocket, force = false): void {
    if (!this.meta) return;
    const alreadyClosed = !force && this.closed.has(ws);
    this.closed.add(ws);
    const att = this.att(ws);
    if (att.role === "participant" && att.seat !== undefined) {
      this.flush();
      const seat = this.seats.get(att.seat);
      if (!alreadyClosed && seat && !seat.kicked && this.seatSockets(att.seat, ws).length === 0) {
        this.seatToSpectators(seat, false);
        this.scheduleCounts(ws);
      }
    } else if (att.role === "spectator") {
      if (att.host && this.stageDirty) this.flush();
      this.scheduleCounts(ws);
    }
  }

  // ── Alarm: flush, end-of-competition flush, purge ───────────────────────────

  override async alarm(): Promise<void> {
    if (!this.meta) return;
    this.flush();
    if (Date.now() >= this.meta.purgeAt) {
      for (const s of this.ctx.getWebSockets()) {
        this.closed.add(s);
        tryClose(s, CLOSE_PURGED, "purged");
      }
      try {
        this.sql().exec("DROP TABLE IF EXISTS seats");
        this.sql().exec("DROP TABLE IF EXISTS meta");
      } catch {
        /* deleteAll below removes everything anyway */
      }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.meta = null;
      this.starter = null;
      this.seats.clear();
      this.dirty.clear();
      this.stageDirty = false;
      return;
    }
    await this.rearm();
  }
}

function send(ws: WebSocket, msg: unknown): void {
  sendRaw(ws, JSON.stringify(msg));
}

function sendRaw(ws: WebSocket, data: string): void {
  try {
    ws.send(data);
  } catch {
    /* socket gone */
  }
}

function tryClose(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    /* already closed */
  }
}

function json(data: unknown, status: number, origin: string | null): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json", Vary: "Origin" };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return new Response(JSON.stringify(data), { status, headers });
}
