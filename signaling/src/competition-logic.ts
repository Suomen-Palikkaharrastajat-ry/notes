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
export const MAX_BUILD_MINUTES = 240;
export const MODEL_FLOOR_MS = 2000;
export const THUMB_FLOOR_MS = 10000;
export const GRACE_MS = 5000;
export const PURGE_AFTER_MS = 7 * 24 * 3600 * 1000;
export const FLUSH_DELAY_MS = 3000;
export const COUNTS_INTERVAL_MS = 1000;
export const START_PAST_SLACK_MS = 60 * 1000;
export const START_FUTURE_MAX_MS = 7 * 24 * 3600 * 1000;
/** Purge delay of a competition nobody ever joined (§13). */
export const PURGE_UNUSED_AFTER_MS = 2 * 3600 * 1000;
export const MAX_NAME_LENGTH = 24;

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
  | "rate_limited";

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
    return bad("settings.startAt must be an integer between now − 60 s and now + 7 days");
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
  const startAt = s.startAt as number;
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
      },
      starter: bytesToBase64(bytes),
      decodedStarter: decoded,
    },
  };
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

// ── Client messages ───────────────────────────────────────────────────────────

export type ClientMessage =
  | { type: "join"; token: string; name?: string }
  | { type: "spectate" }
  | { type: "host_auth"; hostKey: string }
  | { type: "model"; b: string; bytes: Uint8Array }
  | { type: "thumb"; t: string }
  | { type: "rename"; name: string }
  | { type: "kick"; seat: number }
  | { type: "start_now" }
  | { type: "end_now" };

export type ParseResult =
  | { ok: true; msg: ClientMessage }
  | { ok: false; ignore: true }
  | { ok: false; ignore?: false; code: ErrorCode; message: string };

function utf8Length(s: string): number {
  // Cheap upper bound first; exact only when it could matter.
  if (s.length * 3 <= MAX_FRAME) return s.length;
  return new TextEncoder().encode(s).byteLength;
}

/** Parse and shape-check one client frame. Binary frames and `ping` are ignored. */
export function parseClientMessage(raw: string | ArrayBuffer): ParseResult {
  if (typeof raw !== "string") return { ok: false, ignore: true };
  if (raw === "ping" || raw === "pong") return { ok: false, ignore: true };
  const err = (code: ErrorCode, message: string): ParseResult => ({ ok: false, code, message });
  if (raw.length > MAX_FRAME || utf8Length(raw) > MAX_FRAME) {
    return err("too_large", `frame exceeds ${MAX_FRAME} bytes`);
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
      if (typeof v.b !== "string") return err("bad_request", "b must be a base64 string");
      if (v.b.length > MAX_MODEL_B64) return err("too_large", `model exceeds ${MAX_MODEL_B64} characters`);
      const bytes = base64ToBytes(v.b);
      if (!bytes) return err("bad_request", "b is not valid base64");
      return { ok: true, msg: { type: "model", b: v.b, bytes } };
    }
    case "thumb":
      if (typeof v.t !== "string") return err("bad_request", "t must be a data URL");
      if (v.t.length > MAX_THUMB) return err("too_large", `thumbnail exceeds ${MAX_THUMB} characters`);
      if (!THUMB_RE.test(v.t)) return err("bad_request", "t must be a data:image/(webp|jpeg);base64 URL");
      return { ok: true, msg: { type: "thumb", t: v.t } };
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

/** New settings after `start_now` (waiting only) or `end_now` (building only); null if not allowed. */
export function applyHostCommand(
  cmd: "start_now" | "end_now",
  settings: Settings,
  now: number,
): Settings | null {
  const phase = phaseAt(settings, now);
  if (cmd === "start_now") {
    if (phase !== "waiting") return null;
    return { ...settings, startAt: now, endAt: now + settings.buildMinutes * 60000 };
  }
  if (phase !== "building") return null;
  return { ...settings, endAt: now };
}
