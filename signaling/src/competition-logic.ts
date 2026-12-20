// Pure decisions of the CompetitionRoom Durable Object (no Workers APIs), so
// they can be unit-tested under plain Node. See brick-play
// docs/plans/competition-mode.md §3 (wire protocol) and §5.

import {
  base64ToBytes,
  bytesToBase64,
  decodePayload,
  hasGluedYaw,
  isDecodeError,
  validateBuild,
  type CompetitionKind,
  type Decoded,
} from "./brick-payload.ts";

export const MAX_PARTICIPANTS = 50;
export const MAX_SPECTATORS = 200;
export const MAX_FRAME = 65536;
export const MAX_MODEL_B64 = 40000;
export const MAX_THUMB = 60000;
export const MAX_CREATE_BODY = 48 * 1024;
export const MAX_BUILD_MINUTES = 120;
/** `extend` adds 1..10 minutes per command (phase 2 §2.2, E9; the UI sends 5). */
export const EXTEND_MAX_MINUTES = 10;
export const MODEL_FLOOR_MS = 2000;
export const THUMB_FLOOR_MS = 10000;
export const GRACE_MS = 5000;
export const PURGE_AFTER_MS = 7 * 24 * 3600 * 1000;
export const FLUSH_DELAY_MS = 10000;
export const COUNTS_INTERVAL_MS = 1000;
/** A host clock this far behind is still accepted; startAt is clamped to now (CR-6). */
export const START_PAST_SLACK_MS = 15 * 60 * 1000;
export const START_FUTURE_MAX_MS = 7 * 24 * 3600 * 1000;
/** Purge delay of a competition nobody ever joined (§13). */
export const PURGE_UNUSED_AFTER_MS = 2 * 3600 * 1000;
export const MAX_NAME_LENGTH = 24;
/** Set by the Worker on the create request it forwards to the room after its checks. */
export const INTERNAL_CREATE_HEADER = "X-Competition-Create";

export const ROOM_ID_RE = /^[A-Za-z0-9]{4,16}$/;
export const SECRET_RE = /^[A-Za-z0-9_-]{22,64}$/;
const THUMB_RE = /^data:image\/(?:webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

// Close codes.
export const CLOSE_REPLACED = 4001;
export const CLOSE_KICKED = 4003;
export const CLOSE_NOT_FOUND = 4004;
export const CLOSE_FULL_SPECTATORS = 4008;
export const CLOSE_PURGED = 1001;
export const CLOSE_RATE_LIMITED = 4029;

// §13 rate limiting.
export const BURST_CAPACITY = 10; // messages
export const BURST_PER_SEC = 10;
export const SUSTAINED_CAPACITY = 60; // messages per 10 s
export const SUSTAINED_PER_SEC = 6;
export const MAX_AUTH_ATTEMPTS = 5; // join + host_auth per socket
export const MAX_PENDING_MESSAGES = 3;
export const DEFAULT_DAILY_CREATES = 30;
export const DEFAULT_MAX_ACTIVE = 10;
export const TOTP_MAX_FAILURES = 5; // per IP per rolling hour
export const TOTP_FAILURE_WINDOW_MS = 3600 * 1000;
export const TOTP_GLOBAL_WARN = 50;

export interface Settings {
  maxParticipants: number;
  startAt: number;
  endAt: number;
  buildMinutes: number;
  /**
   * Whether non-host sockets receive participant names (phase 2 stage 2, the
   * host's names toggle). Absent at create → true (stage-1 clients need names).
   */
  namesShown: boolean;
}

export type Phase = "waiting" | "building" | "ended";

export type ErrorCode =
  | "bad_request"
  | "too_large"
  | "not_found"
  | "full"
  | "full_spectators"
  | "ended"
  | "name_required"
  | "kicked"
  | "throttled"
  | "forbidden"
  | "not_joined"
  | "invalid_state"
  | "rejected_build"
  | "rate_limited"
  | "not_started"
  | "limit_reached";

// ── Room ids, secrets ─────────────────────────────────────────────────────────

/** Uppercased room id, or null when it doesn't match §2 (or is reserved). */
export function normaliseRoomId(raw: unknown): string | null {
  if (typeof raw !== "string" || !ROOM_ID_RE.test(raw)) return null;
  const id = raw.toUpperCase();
  return id === "CREATE" ? null : id;
}

/** Constant-time comparison of two strings (length leaks, contents don't). */
export function constantTimeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  }
  return diff === 0;
}

/** SHA-256 hex digest (Web Crypto; available in Workers and Node ≥ 20). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Create ────────────────────────────────────────────────────────────────────

export interface CreateRequest {
  roomId: string;
  hostKey: string;
  kind: CompetitionKind;
  settings: Settings;
  /** Canonical standard base64 of the starter bytes. */
  starter: string;
  decodedStarter: Decoded;
}

export type CreateResult =
  | { ok: true; value: CreateRequest }
  | { ok: false; code: "bad_request" | "bad_starter"; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isIntIn(v: unknown, lo: number, hi: number): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi;
}

/** Validate a `POST /competition/create` body (§3.1). */
export function validateCreate(body: unknown, now: number): CreateResult {
  const bad = (error: string): CreateResult => ({ ok: false, code: "bad_request", error });
  if (!isRecord(body)) return bad("Body must be a JSON object");
  const roomId = normaliseRoomId(body.roomId);
  if (!roomId) return bad("roomId must be 4–16 alphanumeric characters (not CREATE)");
  if (typeof body.hostKey !== "string" || !SECRET_RE.test(body.hostKey)) {
    return bad("hostKey must be 22–64 base64url characters");
  }
  const s = body.settings;
  if (!isRecord(s)) return bad("settings must be an object");
  if (!isIntIn(s.maxParticipants, 1, MAX_PARTICIPANTS)) {
    return bad(`settings.maxParticipants must be an integer 1–${MAX_PARTICIPANTS}`);
  }
  if (!isIntIn(s.buildMinutes, 1, MAX_BUILD_MINUTES)) {
    return bad(`settings.buildMinutes must be an integer 1–${MAX_BUILD_MINUTES}`);
  }
  if (!isIntIn(s.startAt, now - START_PAST_SLACK_MS, now + START_FUTURE_MAX_MS)) {
    return bad("settings.startAt must be an integer between now − 15 min and now + 7 days");
  }
  if (s.namesShown !== undefined && typeof s.namesShown !== "boolean") {
    return bad("settings.namesShown must be a boolean");
  }
  if (typeof body.starter !== "string" || body.starter.length > MAX_MODEL_B64) {
    return bad(`starter must be base64 of at most ${MAX_MODEL_B64} characters`);
  }
  const bytes = base64ToBytes(body.starter);
  if (!bytes) return { ok: false, code: "bad_starter", error: "starter is not valid base64" };
  const decoded = decodePayload(bytes);
  if (isDecodeError(decoded)) {
    return { ok: false, code: "bad_starter", error: `starter: ${decoded.error} (${decoded.message})` };
  }
  let kind: CompetitionKind;
  if (decoded.mode === "free") kind = "free";
  else if (decoded.kit !== null) kind = "set";
  else return { ok: false, code: "bad_starter", error: "puzzle starter without a kit block" };
  if (kind === "set") {
    // An empty kit opens as a fully glued fixed model (nobody can build), and a
    // count of 0 comes back as 1 from the Elm encoder (clamp 1 255) → kit_changed.
    if (decoded.kit!.length === 0) {
      return { ok: false, code: "bad_starter", error: "set starter has an empty kit" };
    }
    if (decoded.kit!.some((k) => k.count === 0)) {
      return { ok: false, code: "bad_starter", error: "set starter has a kit count of 0" };
    }
    // HashPayload.encode never writes yaw, so no client could ever resubmit
    // a glued yaw placement unchanged (§4.2 rule 3 compares the mode exactly).
    if (hasGluedYaw(decoded)) {
      return { ok: false, code: "bad_starter", error: "set starter has glued yaw rotations" };
    }
    // A starter that fails its own rules (e.g. loose parts beyond its kit)
    // would reject every build; refuse it up front.
    const self = validateBuild(decoded, decoded, kind);
    if (!self.ok) {
      return { ok: false, code: "bad_starter", error: `starter violates its own kit (${self.reason})` };
    }
  }
  const startAt = Math.max(s.startAt as number, now);
  const buildMinutes = s.buildMinutes as number;
  return {
    ok: true,
    value: {
      roomId,
      hostKey: body.hostKey,
      kind,
      settings: {
        maxParticipants: s.maxParticipants as number,
        startAt,
        endAt: startAt + buildMinutes * 60000,
        buildMinutes,
        namesShown: s.namesShown !== false,
      },
      starter: bytesToBase64(bytes),
      decodedStarter: decoded,
    },
  };
}

// ── Limiter keys (CR-5) ───────────────────────────────────────────────────────

/** Expand an IPv6 address to 8 hextets; null if it isn't one. */
function ipv6Hextets(ip: string): number[] | null {
  let addr = ip.toLowerCase().split("%")[0];
  // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4) → two hextets.
  const v4 = addr.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const o = v4.slice(2).map(Number);
    if (o.some((n) => n > 255)) return null;
    addr = `${v4[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":"));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * The per-IP limiter key: IPv4 as is, IPv6 truncated to its /64 (one host
 * controls a whole /64), IPv4-mapped IPv6 as the IPv4 address.
 */
export function limiterKey(ip: string | null | undefined): string {
  const raw = (ip ?? "").trim();
  if (raw === "") return "unknown";
  if (!raw.includes(":")) return raw;
  const h = ipv6Hextets(raw);
  if (!h) return raw;
  if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
    return `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`;
  }
  return h.slice(0, 4).map((x) => x.toString(16)).join(":") + "::/64";
}

// ── Names, phases, throttles, alarms ──────────────────────────────────────────

/**
 * Strip control/format/separator characters, trim, and cap at 24 code points.
 * Returns null when nothing is left (or the input isn't a string).
 */
export function sanitizeName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  if (cleaned.length === 0) return null;
  const chars = Array.from(cleaned);
  return chars.length <= MAX_NAME_LENGTH ? cleaned : chars.slice(0, MAX_NAME_LENGTH).join("").trimEnd();
}

export function phaseAt(settings: Pick<Settings, "startAt" | "endAt">, now: number): Phase {
  if (now < settings.startAt) return "waiting";
  if (now <= settings.endAt) return "building";
  return "ended";
}

/** Whether `model`/`thumb` updates are past the end + grace window. */
export function updatesClosed(settings: Pick<Settings, "endAt">, now: number): boolean {
  return now > settings.endAt + GRACE_MS;
}

export type ThrottleResult = { ok: true } | { ok: false; retryInMs: number };

export function checkThrottle(last: number | null | undefined, now: number, floorMs: number): ThrottleResult {
  if (last === null || last === undefined) return { ok: true };
  const elapsed = now - last;
  if (elapsed >= floorMs) return { ok: true };
  return { ok: false, retryInMs: Math.max(1, floorMs - elapsed) };
}

/**
 * The next alarm time: the earliest of a pending write flush, the end + grace
 * flush (only while still in the future) and the purge time.
 */
export function nextAlarm(args: {
  now: number;
  flushAt: number | null;
  endAt: number;
  purgeAt: number;
}): number {
  let t = args.purgeAt;
  if (args.flushAt !== null) t = Math.min(t, args.flushAt);
  const endFlush = args.endAt + GRACE_MS;
  if (endFlush > args.now) t = Math.min(t, endFlush);
  return t;
}

/** Purge time: end + 7 days, or end + 2 h when no seat was ever taken (§13). */
export function purgeAtFor(endAt: number, seatsEver: number): number {
  return endAt + (seatsEver > 0 ? PURGE_AFTER_MS : PURGE_UNUSED_AFTER_MS);
}

// ── Per-socket budgets (§13) ─────────────────────────────────────────────────────

/** Token buckets and counters kept in each socket's attachment. */
export interface SocketBudget {
  /** Burst bucket tokens (cap 10, +10/s). */
  burst: number;
  /** Sustained bucket tokens (cap 60, +6/s, i.e. 60 per 10 s). */
  sustained: number;
  /** Time of the last refill. */
  at: number;
  /** Messages received while pending (neither joined nor spectating). */
  pending: number;
  /** `join` + `host_auth` attempts. */
  attempts: number;
}

export function newBudget(now: number): SocketBudget {
  return { burst: BURST_CAPACITY, sustained: SUSTAINED_CAPACITY, at: now, pending: 0, attempts: 0 };
}

/**
 * Charge one incoming message. `ok: false` → `error rate_limited` + close 4029.
 * `pending` = the socket is still pending; `auth` = the message is a
 * join/host_auth attempt.
 */
export function spendMessage(
  budget: SocketBudget | undefined,
  now: number,
  kind: { pending: boolean; auth: boolean },
): { ok: boolean; budget: SocketBudget } {
  const b = { ...(budget ?? newBudget(now)) };
  const dt = Math.max(0, now - b.at) / 1000;
  b.burst = Math.min(BURST_CAPACITY, b.burst + dt * BURST_PER_SEC);
  b.sustained = Math.min(SUSTAINED_CAPACITY, b.sustained + dt * SUSTAINED_PER_SEC);
  b.at = now;
  let ok = b.burst >= 1 && b.sustained >= 1;
  if (ok) {
    b.burst -= 1;
    b.sustained -= 1;
  }
  if (kind.pending) {
    b.pending += 1;
    if (b.pending > MAX_PENDING_MESSAGES) ok = false;
  }
  if (kind.auth) {
    b.attempts += 1;
    if (b.attempts > MAX_AUTH_ATTEMPTS) ok = false;
  }
  return { ok, budget: b };
}

// ── Global quota (§13) ─────────────────────────────────────────────────────────

export function utcDayStart(now: number): number {
  return Math.floor(now / 86400000) * 86400000;
}

/** A positive integer env override, else the default. */
export function parseLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function decideQuota(args: {
  createsToday: number;
  active: number;
  dailyLimit: number;
  maxActive: number;
}): { ok: true } | { ok: false; code: "quota_exceeded"; error: string } {
  if (args.createsToday >= args.dailyLimit) {
    return { ok: false, code: "quota_exceeded", error: "Daily competition limit reached" };
  }
  if (args.active >= args.maxActive) {
    return { ok: false, code: "quota_exceeded", error: "Too many active competitions" };
  }
  return { ok: true };
}

// ── TOTP attempt ledger (CR-1) ───────────────────────────────────────────────────

/**
 * In-memory per-key TOTP attempts over a rolling window. `attempt` checks and
 * pre-charges in one synchronous step, so parallel requests can't all pass the
 * check; a correct code is refunded. Losing it on eviction is acceptable.
 */
export class AttemptLedger {
  private readonly byKey = new Map<string, number[]>();
  private all: number[] = [];
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max = TOTP_MAX_FAILURES, windowMs = TOTP_FAILURE_WINDOW_MS) {
    this.max = max;
    this.windowMs = windowMs;
  }

  private live(key: string, now: number): number[] {
    const list = (this.byKey.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (list.length > 0) this.byKey.set(key, list);
    else this.byKey.delete(key);
    return list;
  }

  private sweep(now: number): void {
    this.all = this.all.filter((t) => t > now - this.windowMs);
    if (this.byKey.size > 10000) for (const key of [...this.byKey.keys()]) this.live(key, now);
  }

  blocked(key: string, now: number): boolean {
    return this.live(key, now).length >= this.max;
  }

  /** Pre-charge one attempt; `{ ok: false }` when the key is locked out. */
  attempt(key: string, now: number): { ok: true; at: number } | { ok: false } {
    this.sweep(now);
    const list = this.live(key, now);
    if (list.length >= this.max) return { ok: false };
    list.push(now);
    this.byKey.set(key, list);
    this.all.push(now);
    return { ok: true, at: now };
  }

  /** Undo the charge of a successful attempt. */
  refund(key: string, at: number): void {
    const list = this.byKey.get(key);
    const i = list ? list.indexOf(at) : -1;
    if (list && i >= 0) {
      list.splice(i, 1);
      if (list.length === 0) this.byKey.delete(key);
    }
    const j = this.all.indexOf(at);
    if (j >= 0) this.all.splice(j, 1);
  }

  /** Charged (failed or in-flight) attempts across all keys in the window. */
  globalCount(now: number): number {
    this.sweep(now);
    return this.all.length;
  }
}

// ── Client messages ───────────────────────────────────────────────────────────

export type ClientMessage =
  | { type: "join"; token: string; name?: string }
  | { type: "spectate" }
  | { type: "host_auth"; hostKey: string }
  | { type: "model"; b: string; bytes: Uint8Array; seq?: number }
  | { type: "thumb"; t: string; seq?: number }
  | { type: "rename"; name: string }
  | { type: "kick"; seat: number }
  | { type: "start_now" }
  | { type: "end_now" }
  | { type: "extend"; minutes: number }
  | { type: "names_set"; shown: boolean }
  | { type: "stage_set"; patch: StagePatch };

export type ParseResult =
  | { ok: true; msg: ClientMessage }
  | { ok: false; ignore: true }
  | { ok: false; ignore?: false; code: ErrorCode; message: string; ref?: FrameRef };

/**
 * What a reply to a `model`/`thumb` frame echoes so the client can match it
 * to the frame it sent: the client's per-socket `seq` (when it sent one) and
 * the frame kind.
 */
export interface FrameRef {
  frame: "model" | "thumb";
  seq?: number;
}

/** A client sequence number: a non-negative safe integer, else absent. */
export function seqOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

function refOf(frame: "model" | "thumb", seq: unknown): FrameRef {
  const s = seqOf(seq);
  return s === undefined ? { frame } : { frame, seq: s };
}

/**
 * Best-effort `frame`/`seq` of a frame too large to parse. Base64 and data
 * URLs contain no quotes, so these keys can't be matched inside a payload.
 */
function sniffRef(raw: string): FrameRef | undefined {
  const type = /"type"\s*:\s*"(model|thumb)"/.exec(raw);
  if (!type) return undefined;
  const seq = /"seq"\s*:\s*(\d{1,15})[\s,}]/.exec(raw);
  return refOf(type[1] as "model" | "thumb", seq ? Number(seq[1]) : undefined);
}

function utf8Length(s: string): number {
  // Cheap upper bound first; exact only when it could matter.
  if (s.length * 3 <= MAX_FRAME) return s.length;
  return new TextEncoder().encode(s).byteLength;
}

/** Parse and shape-check one client frame. Binary frames and `ping` are ignored. */
export function parseClientMessage(raw: string | ArrayBuffer): ParseResult {
  if (typeof raw !== "string") return { ok: false, ignore: true };
  if (raw === "ping" || raw === "pong") return { ok: false, ignore: true };
  const err = (code: ErrorCode, message: string, ref?: FrameRef): ParseResult =>
    ref ? { ok: false, code, message, ref } : { ok: false, code, message };
  if (raw.length > MAX_FRAME || utf8Length(raw) > MAX_FRAME) {
    return err("too_large", `frame exceeds ${MAX_FRAME} bytes`, sniffRef(raw));
  }
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return err("bad_request", "invalid JSON");
  }
  if (!isRecord(v) || typeof v.type !== "string") return err("bad_request", "expected an object with a type");
  switch (v.type) {
    case "join": {
      if (typeof v.token !== "string" || !SECRET_RE.test(v.token)) {
        return err("bad_request", "token must be 22–64 base64url characters");
      }
      if (v.name !== undefined && v.name !== null && typeof v.name !== "string") {
        return err("bad_request", "name must be a string");
      }
      return { ok: true, msg: { type: "join", token: v.token, name: typeof v.name === "string" ? v.name : undefined } };
    }
    case "spectate":
      return { ok: true, msg: { type: "spectate" } };
    case "host_auth":
      if (typeof v.hostKey !== "string" || v.hostKey.length === 0 || v.hostKey.length > 128) {
        return err("bad_request", "hostKey must be a string");
      }
      return { ok: true, msg: { type: "host_auth", hostKey: v.hostKey } };
    case "model": {
      const ref = refOf("model", v.seq);
      if (typeof v.b !== "string") return err("bad_request", "b must be a base64 string", ref);
      if (v.b.length > MAX_MODEL_B64) return err("too_large", `model exceeds ${MAX_MODEL_B64} characters`, ref);
      const bytes = base64ToBytes(v.b);
      if (!bytes) return err("bad_request", "b is not valid base64", ref);
      const msg: ClientMessage = { type: "model", b: v.b, bytes };
      if (ref.seq !== undefined) msg.seq = ref.seq;
      return { ok: true, msg };
    }
    case "thumb": {
      const ref = refOf("thumb", v.seq);
      if (typeof v.t !== "string") return err("bad_request", "t must be a data URL", ref);
      if (v.t.length > MAX_THUMB) return err("too_large", `thumbnail exceeds ${MAX_THUMB} characters`, ref);
      if (!THUMB_RE.test(v.t)) return err("bad_request", "t must be a data:image/(webp|jpeg);base64 URL", ref);
      const msg: ClientMessage = { type: "thumb", t: v.t };
      if (ref.seq !== undefined) msg.seq = ref.seq;
      return { ok: true, msg };
    }
    case "rename":
      if (typeof v.name !== "string") return err("bad_request", "name must be a string");
      return { ok: true, msg: { type: "rename", name: v.name } };
    case "kick":
      if (!isIntIn(v.seat, 1, Number.MAX_SAFE_INTEGER)) return err("bad_request", "seat must be a positive integer");
      return { ok: true, msg: { type: "kick", seat: v.seat } };
    case "start_now":
      return { ok: true, msg: { type: "start_now" } };
    case "end_now":
      return { ok: true, msg: { type: "end_now" } };
    case "extend":
      if (!isIntIn(v.minutes, 1, EXTEND_MAX_MINUTES)) {
        return err("bad_request", `minutes must be an integer 1–${EXTEND_MAX_MINUTES}`);
      }
      return { ok: true, msg: { type: "extend", minutes: v.minutes } };
    case "names_set":
      if (typeof v.shown !== "boolean") return err("bad_request", "shown must be a boolean");
      return { ok: true, msg: { type: "names_set", shown: v.shown } };
    case "stage_set": {
      const patch = parseStagePatch(v);
      if (typeof patch === "string") return err("bad_request", patch);
      return { ok: true, msg: { type: "stage_set", patch } };
    }
    default:
      return err("bad_request", `unknown message type ${JSON.stringify(v.type).slice(0, 40)}`);
  }
}

// ── Join decision ─────────────────────────────────────────────────────────────

export interface SeatSummary {
  seat: number;
  tokenHash: string;
  name: string;
  kicked: boolean;
}

export type JoinDecision =
  | { action: "resume"; seat: number }
  | { action: "create"; seat: number; name: string }
  | { action: "error"; code: "ended" | "name_required" | "full" | "kicked"; fatal: boolean };

/** §3.2 `join`: resume a known token, else ended → name_required → full → create. */
export function decideJoin(args: {
  seats: readonly SeatSummary[];
  tokenHash: string;
  name: unknown;
  settings: Settings;
  now: number;
}): JoinDecision {
  const known = args.seats.find((s) => s.tokenHash === args.tokenHash);
  if (known) {
    return known.kicked
      ? { action: "error", code: "kicked", fatal: true }
      : { action: "resume", seat: known.seat };
  }
  if (args.now > args.settings.endAt) return { action: "error", code: "ended", fatal: false };
  const name = sanitizeName(args.name);
  if (name === null) return { action: "error", code: "name_required", fatal: false };
  const active = args.seats.filter((s) => !s.kicked).length;
  if (active >= args.settings.maxParticipants) return { action: "error", code: "full", fatal: false };
  const seat = args.seats.reduce((m, s) => Math.max(m, s.seat), 0) + 1;
  return { action: "create", seat, name };
}

// ── Host commands ─────────────────────────────────────────────────────────────

export type HostCommandResult =
  | { ok: true; settings: Settings }
  | { ok: false; code: "invalid_state" | "limit_reached"; message: string };

/**
 * New settings after a host command:
 * - `start_now` (waiting only): startAt = now, endAt = now + buildMinutes;
 * - `end_now` (building only): endAt = now;
 * - `extend` (building only, phase 2 E9): endAt += minutes, buildMinutes +=
 *   minutes, `limit_reached` when the total would pass MAX_BUILD_MINUTES.
 */
export function applyHostCommand(
  cmd: "start_now" | "end_now" | "extend",
  settings: Settings,
  now: number,
  minutes = 0,
): HostCommandResult {
  const phase = phaseAt(settings, now);
  if (cmd === "start_now") {
    if (phase !== "waiting") return { ok: false, code: "invalid_state", message: "already started" };
    return { ok: true, settings: { ...settings, startAt: now, endAt: now + settings.buildMinutes * 60000 } };
  }
  if (phase !== "building") return { ok: false, code: "invalid_state", message: "not building" };
  if (cmd === "end_now") return { ok: true, settings: { ...settings, endAt: now } };
  if (settings.buildMinutes + minutes > MAX_BUILD_MINUTES) {
    return {
      ok: false,
      code: "limit_reached",
      message: `build time would exceed ${MAX_BUILD_MINUTES} minutes`,
    };
  }
  return {
    ok: true,
    settings: { ...settings, endAt: settings.endAt + minutes * 60000, buildMinutes: settings.buildMinutes + minutes },
  };
}

// ── Stage, spotlight, names (phase 2 stage 2) ─────────────────────────────────

export const STAGE_VIEWS = ["grid", "spotlight"] as const;
export type StageView = (typeof STAGE_VIEWS)[number];
export const SPOTLIGHT_INTERVALS = [8000, 15000, 30000] as const;
export const DEFAULT_SPOTLIGHT_INTERVAL = 15000;

/**
 * Host-driven presentation state, broadcast to every socket. With
 * `spotlight.seat = null` clients rotate through the eligible seats themselves:
 * `eligible[floor((serverNow − since) / intervalMs) mod n]` (phase 2 E2).
 */
export interface Stage {
  v: number;
  view: StageView;
  spotlight: { seat: number | null; since: number; intervalMs: number };
}

export interface StagePatch {
  view?: StageView;
  spotlightSeat?: number | null;
  intervalMs?: number;
}

export function defaultStage(since: number): Stage {
  return { v: 0, view: "grid", spotlight: { seat: null, since, intervalMs: DEFAULT_SPOTLIGHT_INTERVAL } };
}

/** Shape-check a `stage_set` frame; a string is the error message. */
export function parseStagePatch(v: Record<string, unknown>): StagePatch | string {
  const patch: StagePatch = {};
  if (v.view !== undefined) {
    if (!(STAGE_VIEWS as readonly unknown[]).includes(v.view)) return `view must be one of ${STAGE_VIEWS.join(", ")}`;
    patch.view = v.view as StageView;
  }
  if (v.spotlightSeat !== undefined) {
    if (v.spotlightSeat !== null && !isIntIn(v.spotlightSeat, 1, Number.MAX_SAFE_INTEGER)) {
      return "spotlightSeat must be a positive integer or null";
    }
    patch.spotlightSeat = v.spotlightSeat as number | null;
  }
  if (v.intervalMs !== undefined) {
    if (!(SPOTLIGHT_INTERVALS as readonly unknown[]).includes(v.intervalMs)) {
      return `intervalMs must be one of ${SPOTLIGHT_INTERVALS.join(", ")}`;
    }
    patch.intervalMs = v.intervalMs as number;
  }
  if (Object.keys(patch).length === 0) return "stage_set needs view, spotlightSeat or intervalMs";
  return patch;
}

/**
 * Apply a host `stage_set`. A pinned seat must exist and not be kicked.
 * Setting the seat or the interval restarts the rotation clock (`since = now`).
 */
export function applyStageSet(
  stage: Stage,
  patch: StagePatch,
  ctx: { now: number; seats: readonly { seat: number; kicked: boolean }[] },
): { ok: true; stage: Stage } | { ok: false; code: "bad_request"; message: string } {
  const spotlight = { ...stage.spotlight };
  if (patch.spotlightSeat !== undefined) {
    if (patch.spotlightSeat !== null && !ctx.seats.some((s) => s.seat === patch.spotlightSeat && !s.kicked)) {
      return { ok: false, code: "bad_request", message: `no seat ${patch.spotlightSeat}` };
    }
    spotlight.seat = patch.spotlightSeat;
    spotlight.since = ctx.now;
  }
  if (patch.intervalMs !== undefined) {
    spotlight.intervalMs = patch.intervalMs;
    spotlight.since = ctx.now;
  }
  return { ok: true, stage: { v: stage.v + 1, view: patch.view ?? stage.view, spotlight } };
}

/** The stage after `seat` was kicked: unpinned (and re-timed) if it was pinned, else null (unchanged). */
export function stageAfterKick(stage: Stage, seat: number, now: number): Stage | null {
  if (stage.spotlight.seat !== seat) return null;
  return { ...stage, v: stage.v + 1, spotlight: { ...stage.spotlight, seat: null, since: now } };
}

/** A stored stage (JSON) with every field checked; the default on anything malformed. */
export function parseStoredStage(raw: string | undefined, fallbackSince: number): Stage {
  const fallback = defaultStage(fallbackSince);
  if (raw === undefined) return fallback;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!isRecord(v) || !isRecord(v.spotlight)) return fallback;
  const sp = v.spotlight;
  const seat = sp.seat === null || isIntIn(sp.seat, 1, Number.MAX_SAFE_INTEGER) ? (sp.seat as number | null) : null;
  return {
    v: isIntIn(v.v, 0, Number.MAX_SAFE_INTEGER) ? v.v : 0,
    view: (STAGE_VIEWS as readonly unknown[]).includes(v.view) ? (v.view as StageView) : "grid",
    spotlight: {
      seat,
      since: isIntIn(sp.since, 0, Number.MAX_SAFE_INTEGER) ? sp.since : fallbackSince,
      intervalMs: (SPOTLIGHT_INTERVALS as readonly unknown[]).includes(sp.intervalMs)
        ? (sp.intervalMs as number)
        : DEFAULT_SPOTLIGHT_INTERVAL,
    },
  };
}

/** Whether a socket may see participant names: the host always, everyone else only while shown. */
export function nameVisible(args: { host: boolean; namesShown: boolean }): boolean {
  return args.host || args.namesShown;
}

/**
 * A random display number for a new seat (phase 2 E4): 1..max, unique among
 * `used` (the non-kicked seats' numbers). Past the range (can't happen while
 * capacity holds) the next number above the largest used one.
 */
export function pickAnon(used: Iterable<number>, max: number, rand: () => number = Math.random): number {
  const taken = new Set(used);
  const free: number[] = [];
  for (let n = 1; n <= max; n++) if (!taken.has(n)) free.push(n);
  if (free.length === 0) return Math.max(0, ...taken) + 1;
  return free[Math.min(free.length - 1, Math.floor(rand() * free.length))];
}
