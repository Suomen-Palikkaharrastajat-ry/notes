// Pure decoder and kit validator for Brick Play's binary "BF" v1 payloads
// (the bytes `Studio.HashPayload.encodeBytes` / brick-play `Link.*Hash` return,
// before any deflate or base64url step). Used by the CompetitionRoom Durable
// Object to enforce set-competition kits server-side.
//
// Source of truth: brick-studio packages/brick-frame-studio/src/Studio/HashPayload.elm
// (encoder + decoder) and brick-play src/Link.elm. This decoder is *stricter*
// than the Elm one: out-of-range dictionary indices, unknown header flag bits,
// a kit flag without puzzle mode, rotation mode 3, an orthogonal index above
// 23, varints longer than 5 bytes, |coordinate| > 2^24, truncated input and
// trailing bytes are all `malformed`; more than MAX_PLACEMENTS placements is
// `too_many_parts`. The Elm encoder never produces any of those.

export const MAX_PLACEMENTS = 3000;
export const MAX_COORD = 1 << 24;

export type Mode = "free" | "puzzle";

export interface Rotation {
  /** 0 orthogonal, 1 orthogonal + yaw, 2 quaternion. */
  mode: 0 | 1 | 2;
  /** Canonical orientation index 0–23 (modes 0 and 1; 0 for mode 2). */
  base: number;
  /** Yaw in centi-degrees (u16, mode 1). */
  yaw?: number;
  /** Quaternion x, y, z as i16 (mode 2). */
  q?: [number, number, number];
}

export interface Placement {
  part: string;
  color: number;
  rot: Rotation;
  x: number;
  y: number;
  z: number;
}

export interface KitItem {
  part: string;
  color: number;
  count: number;
}

export interface Submodel {
  name: string;
  glued: Placement[];
  loose: Placement[];
}

export interface Decoded {
  mode: Mode;
  parts: string[];
  colors: number[];
  main: { glued: Placement[]; loose: Placement[] };
  kit: KitItem[] | null;
  submodels: Submodel[];
}

export interface DecodeError {
  error: "malformed" | "too_many_parts";
  message: string;
}

export type RejectReason =
  | "malformed"
  | "too_many_parts"
  | "mode_changed"
  | "kit_changed"
  | "not_in_kit"
  | "kit_exceeded"
  | "glued_changed"
  | "submodels_changed";

export type ValidateResult =
  | { ok: true; bricks: number }
  | { ok: false; reason: RejectReason; detail?: Record<string, unknown> };

export type CompetitionKind = "free" | "set";

// ── Base64 (standard alphabet, padded) ─────────────────────────────────────────

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const B64_INDEX: Int16Array = (() => {
  const t = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i;
  return t;
})();

/** Standard padded base64 of `bytes`. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64[n >> 18] + B64[(n >> 12) & 63] + "==";
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + "=";
  }
  return out;
}

/** Strict standard padded base64 → bytes; `null` on any invalid character or length. */
export function base64ToBytes(s: string): Uint8Array | null {
  if (typeof s !== "string" || s.length % 4 !== 0 || !B64_RE.test(s)) return null;
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((s.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    const a = B64_INDEX[s.charCodeAt(i)];
    const b = B64_INDEX[s.charCodeAt(i + 1)];
    const c = s[i + 2] === "=" ? 0 : B64_INDEX[s.charCodeAt(i + 2)];
    const d = s[i + 3] === "=" ? 0 : B64_INDEX[s.charCodeAt(i + 3)];
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

// ── Names ─────────────────────────────────────────────────────────────────────

/** `HashPayload.ensureDat`: append `.dat` unless the name ends .dat/.ldr/.mpd (any case). */
export function ensureDat(name: string): string {
  const lower = name.toLowerCase();
  return lower.endsWith(".dat") || lower.endsWith(".ldr") || lower.endsWith(".mpd")
    ? name
    : name + ".dat";
}

/** `LDraw.Parser.normaliseName`, used by `Document.submodelByName`. */
export function normaliseName(raw: string): string {
  let v = raw.toLowerCase().replaceAll("\\", "/").trim();
  for (;;) {
    if (v.startsWith("./")) v = v.slice(2);
    else if (v.startsWith("/")) v = v.slice(1);
    else if (v.startsWith("ldraw/")) v = v.slice(6);
    else break;
  }
  if (v.startsWith("parts/s/")) return "s/" + v.slice(8);
  if (v.startsWith("parts/")) return v.slice(6);
  if (v.startsWith("p/48/")) return "48/" + v.slice(5);
  if (v.startsWith("p/8/")) return "8/" + v.slice(4);
  if (v.startsWith("p/")) return v.slice(2);
  if (v.startsWith("models/")) return v.slice(7);
  return v;
}

/** Kit / count key: lower-cased part file name and colour code. */
export function kitKey(part: string, color: number): string {
  return part.toLowerCase() + ":" + color;
}

// ── Decoder ───────────────────────────────────────────────────────────────────

class Malformed extends Error {
  readonly kind: "malformed" | "too_many_parts";
  constructor(message: string, kind: "malformed" | "too_many_parts" = "malformed") {
    super(message);
    this.kind = kind;
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Reader {
  pos = 0;
  placements = 0;
  private readonly b: Uint8Array;
  constructor(b: Uint8Array) {
    this.b = b;
  }
  get remaining(): number {
    return this.b.length - this.pos;
  }
  u8(): number {
    if (this.pos >= this.b.length) throw new Malformed("truncated");
    return this.b[this.pos++];
  }
  u16(): number {
    const lo = this.u8();
    return lo | (this.u8() << 8);
  }
  i16(): number {
    const v = this.u16();
    return v >= 0x8000 ? v - 0x10000 : v;
  }
  str(len: number): string {
    if (this.pos + len > this.b.length) throw new Malformed("truncated string");
    const slice = this.b.subarray(this.pos, this.pos + len);
    this.pos += len;
    try {
      return utf8.decode(slice);
    } catch {
      throw new Malformed("invalid UTF-8");
    }
  }
  /** LEB128 unsigned (≤ 5 bytes) then zigzag. */
  varint(): number {
    let acc = 0;
    let mul = 1;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      acc += (b & 0x7f) * mul;
      if ((b & 0x80) === 0) {
        return acc % 2 === 0 ? acc / 2 : -(acc + 1) / 2;
      }
      mul *= 128;
    }
    throw new Malformed("varint longer than 5 bytes");
  }
}

function readRotation(r: Reader): Rotation {
  const flag = r.u8();
  const mode = flag >> 6;
  if (mode === 0 || mode === 1) {
    if (flag & 0x20) throw new Malformed("rotation flag bit 5 set");
    const base = flag & 0x1f;
    if (base > 23) throw new Malformed(`orientation index ${base} > 23`);
    return mode === 0 ? { mode: 0, base } : { mode: 1, base, yaw: r.u16() };
  }
  if (mode === 2) {
    if (flag & 0x3f) throw new Malformed("quaternion flag low bits set");
    return { mode: 2, base: 0, q: [r.i16(), r.i16(), r.i16()] };
  }
  throw new Malformed("rotation mode 3");
}

function readPlacements(r: Reader, parts: string[], colors: number[]): Placement[] {
  const count = r.u16();
  r.placements += count;
  if (r.placements > MAX_PLACEMENTS) {
    throw new Malformed(`more than ${MAX_PLACEMENTS} placements`, "too_many_parts");
  }
  // Every placement takes at least 6 bytes; reject absurd counts before looping.
  if (count * 6 > r.remaining) throw new Malformed("truncated placements");
  const out: Placement[] = [];
  let x = 0;
  let y = 0;
  let z = 0;
  for (let i = 0; i < count; i++) {
    const pIdx = r.u8();
    const cIdx = r.u8();
    if (pIdx >= parts.length) throw new Malformed(`part index ${pIdx} out of range`);
    if (cIdx >= colors.length) throw new Malformed(`colour index ${cIdx} out of range`);
    const rot = readRotation(r);
    x += r.varint();
    y += r.varint();
    z += r.varint();
    if (Math.abs(x) > MAX_COORD || Math.abs(y) > MAX_COORD || Math.abs(z) > MAX_COORD) {
      throw new Malformed("coordinate out of range");
    }
    out.push({ part: parts[pIdx], color: colors[cIdx], rot, x, y, z });
  }
  return out;
}

/** Decode uncompressed `BF` v1 bytes. Never throws. */
export function decodePayload(bytes: Uint8Array): Decoded | DecodeError {
  try {
    return decodeOrThrow(bytes);
  } catch (e) {
    if (e instanceof Malformed) return { error: e.kind, message: e.message };
    return { error: "malformed", message: String(e) };
  }
}

export function isDecodeError(v: Decoded | DecodeError): v is DecodeError {
  return "error" in v;
}

function decodeOrThrow(bytes: Uint8Array): Decoded {
  const r = new Reader(bytes);
  if (r.u8() !== 0x42 || r.u8() !== 0x46) throw new Malformed("bad magic");
  if (r.u8() !== 0x01) throw new Malformed("unsupported version");
  const flags = r.u8();
  if (flags & 0xf0) throw new Malformed("unknown header flag bits");
  const puzzle = (flags & 1) !== 0;
  const hasKit = (flags & 2) !== 0;
  const hasGlued = (flags & 4) !== 0;
  const hasSubmodels = (flags & 8) !== 0;
  if (hasKit && !puzzle) throw new Malformed("kit flag without puzzle mode");

  const parts: string[] = [];
  for (let n = r.u8(); n > 0; n--) parts.push(ensureDat(r.str(r.u8())));
  const colors: number[] = [];
  for (let n = r.u8(); n > 0; n--) colors.push(r.u16());

  const glued = hasGlued ? readPlacements(r, parts, colors) : [];
  const loose = readPlacements(r, parts, colors);

  let kit: KitItem[] | null = null;
  if (puzzle && hasKit) {
    kit = [];
    for (let n = r.u8(); n > 0; n--) {
      const pIdx = r.u8();
      const cIdx = r.u8();
      const count = r.u8();
      if (pIdx >= parts.length) throw new Malformed(`kit part index ${pIdx} out of range`);
      if (cIdx >= colors.length) throw new Malformed(`kit colour index ${cIdx} out of range`);
      kit.push({ part: parts[pIdx], color: colors[cIdx], count });
    }
  }

  const submodels: Submodel[] = [];
  if (hasSubmodels) {
    for (let n = r.u8(); n > 0; n--) {
      const name = r.str(r.u8());
      const sg = readPlacements(r, parts, colors);
      const sl = readPlacements(r, parts, colors);
      submodels.push({ name, glued: sg, loose: sl });
    }
  }

  if (r.remaining !== 0) throw new Malformed(`${r.remaining} trailing bytes`);
  return { mode: puzzle ? "puzzle" : "free", parts, colors, main: { glued, loose }, kit, submodels };
}

// ── Rotations ─────────────────────────────────────────────────────────────────

/**
 * Re-encode tolerance for yaw / quaternion components (§4.2 rule 3). The
 * rotation mode and orthogonal base must match exactly. Note that
 * `HashPayload.encode` never writes yaw (mode 1), so a glued yaw placement can
 * only ever match itself; `validateCreate` therefore refuses set starters with
 * glued yaw rotations (participants could never submit a build).
 */
export const ROTATION_TOLERANCE = 2;

export function sameRotation(a: Rotation, b: Rotation): boolean {
  if (a.mode !== b.mode || a.base !== b.base) return false;
  if (a.mode === 1) return Math.abs((a.yaw ?? 0) - (b.yaw ?? 0)) <= ROTATION_TOLERANCE;
  if (a.mode === 2) {
    const qa = a.q ?? [0, 0, 0];
    const qb = b.q ?? [0, 0, 0];
    return qa.every((v, i) => Math.abs(v - qb[i]) <= ROTATION_TOLERANCE);
  }
  return true;
}

/** Whether any glued placement (main or submodel) uses the yaw rotation mode. */
export function hasGluedYaw(d: Decoded): boolean {
  return allGroups(d).some((g) => g.glued.some((p) => p.rot.mode === 1));
}

// ── Validation ────────────────────────────────────────────────────────────────

function referenceNames(d: Decoded): Set<string> {
  const names = new Set<string>();
  for (const s of d.submodels) {
    names.add(normaliseName(s.name));
    names.add(normaliseName(ensureDat(s.name)));
  }
  return names;
}

function isReference(p: Placement, refs: Set<string>): boolean {
  return refs.size > 0 && p.part.trim() !== "" && refs.has(normaliseName(p.part));
}

function allGroups(d: Decoded): { glued: Placement[]; loose: Placement[] }[] {
  return [d.main, ...d.submodels];
}

/** Server-side brick count: every non-reference placement, glued included. */
export function bricksOf(d: Decoded): number {
  const refs = referenceNames(d);
  let n = 0;
  for (const g of allGroups(d)) {
    for (const p of g.glued) if (!isReference(p, refs)) n++;
    for (const p of g.loose) if (!isReference(p, refs)) n++;
  }
  return n;
}

function kitCounts(kit: KitItem[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const k of kit) {
    const key = kitKey(k.part, k.color);
    m.set(key, (m.get(key) ?? 0) + k.count);
  }
  // A zero count offers nothing; treat it as absent so the comparison is a multiset one.
  for (const [key, n] of m) if (n === 0) m.delete(key);
  return m;
}

function splitKey(key: string): { part: string; color: number } {
  const i = key.lastIndexOf(":");
  return { part: key.slice(0, i), color: Number(key.slice(i + 1)) };
}

/** Starter placement in `a` with no equal partner in `b` (multiset, greedy), or null. */
function unmatchedGlued(a: Placement[], b: Placement[]): Placement | null {
  const used = new Array<boolean>(b.length).fill(false);
  for (const p of a) {
    const key = kitKey(p.part, p.color);
    let found = -1;
    for (let i = 0; i < b.length; i++) {
      const q = b[i];
      if (
        !used[i] &&
        q.x === p.x &&
        q.y === p.y &&
        q.z === p.z &&
        kitKey(q.part, q.color) === key &&
        sameRotation(p.rot, q.rot)
      ) {
        found = i;
        break;
      }
    }
    if (found < 0) return p;
    used[found] = true;
  }
  return null;
}

function placementDetail(p: Placement): Record<string, unknown> {
  return { part: p.part, color: p.color, x: p.x, y: p.y, z: p.z };
}

/**
 * Validate a decoded build against the competition's decoded starter (§4.2).
 * Check order for `set`: mode → kit → submodel names → unglued references →
 * glued base → loose counts.
 */
export function validateBuild(
  starter: Decoded,
  build: Decoded,
  kind: CompetitionKind,
): ValidateResult {
  const bricks = bricksOf(build);
  if (kind === "free") return { ok: true, bricks };

  if (build.mode !== "puzzle" || build.kit === null) {
    return { ok: false, reason: "mode_changed" };
  }

  const starterKit = kitCounts(starter.kit ?? []);
  const buildKit = kitCounts(build.kit);
  for (const [key, count] of starterKit) {
    if (buildKit.get(key) !== count) {
      return {
        ok: false,
        reason: "kit_changed",
        detail: { ...splitKey(key), allowed: count, used: buildKit.get(key) ?? 0 },
      };
    }
  }
  for (const [key, count] of buildKit) {
    if (!starterKit.has(key)) {
      return { ok: false, reason: "kit_changed", detail: { ...splitKey(key), allowed: 0, used: count } };
    }
  }

  // Submodel names must match the starter's exactly (as a set, normalised).
  const starterSubs = new Map(starter.submodels.map((s) => [normaliseName(s.name), s]));
  const buildSubs = new Map(build.submodels.map((s) => [normaliseName(s.name), s]));
  if (
    starterSubs.size !== buildSubs.size ||
    build.submodels.length !== buildSubs.size ||
    [...buildSubs.keys()].some((n) => !starterSubs.has(n))
  ) {
    return { ok: false, reason: "submodels_changed" };
  }

  const refs = referenceNames(build);
  for (const g of allGroups(build)) {
    const ref = g.loose.find((p) => isReference(p, refs));
    if (ref) return { ok: false, reason: "submodels_changed", detail: { part: ref.part } };
  }

  const pairs: [Placement[], Placement[]][] = [[starter.main.glued, build.main.glued]];
  for (const [name, s] of starterSubs) pairs.push([s.glued, buildSubs.get(name)!.glued]);
  for (const [a, b] of pairs) {
    if (a.length !== b.length) {
      const extra = unmatchedGlued(b, a) ?? unmatchedGlued(a, b);
      return { ok: false, reason: "glued_changed", detail: extra ? placementDetail(extra) : undefined };
    }
    const missing = unmatchedGlued(a, b);
    if (missing) return { ok: false, reason: "glued_changed", detail: placementDetail(missing) };
  }

  const used = new Map<string, number>();
  for (const g of allGroups(build)) {
    for (const p of g.loose) {
      if (isReference(p, refs)) continue;
      const key = kitKey(p.part, p.color);
      used.set(key, (used.get(key) ?? 0) + 1);
    }
  }
  for (const [key, n] of used) {
    const allowed = starterKit.get(key);
    if (allowed === undefined) {
      return { ok: false, reason: "not_in_kit", detail: { ...splitKey(key), allowed: 0, used: n } };
    }
    if (n > allowed) {
      return { ok: false, reason: "kit_exceeded", detail: { ...splitKey(key), allowed, used: n } };
    }
  }
  return { ok: true, bricks };
}

/** Decode base64 then bytes; `malformed`/`too_many_parts` on failure. */
export function decodeBase64Payload(b64: string): Decoded | DecodeError {
  const bytes = base64ToBytes(b64);
  if (!bytes) return { error: "malformed", message: "invalid base64" };
  return decodePayload(bytes);
}

type SummaryPlacement = { part: string; color: number; rot: Rotation; x: number; y: number; z: number };

function summaryPlacement(p: Placement): SummaryPlacement {
  return { part: p.part, color: p.color, rot: p.rot, x: p.x, y: p.y, z: p.z };
}

function looseCountsOf(ps: Placement[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of ps) {
    const key = kitKey(p.part, p.color);
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/**
 * The `decoded` summary of the shared fixtures (brick-play
 * tests/fixtures/competition-payloads.json): main glued placements in wire
 * order, main loose counts (submodel references included), per-submodel
 * glued + loose counts, and the §4.2 `bricks` count.
 */
export function summarize(d: Decoded): {
  mode: Mode;
  kit: KitItem[] | null;
  glued: SummaryPlacement[];
  looseCounts: Record<string, number>;
  submodels: { name: string; glued: SummaryPlacement[]; looseCounts: Record<string, number> }[];
  bricks: number;
} {
  return {
    mode: d.mode,
    kit: d.kit,
    glued: d.main.glued.map(summaryPlacement),
    looseCounts: looseCountsOf(d.main.loose),
    submodels: d.submodels.map((s) => ({
      name: s.name,
      glued: s.glued.map(summaryPlacement),
      looseCounts: looseCountsOf(s.loose),
    })),
    bricks: bricksOf(d),
  };
}
