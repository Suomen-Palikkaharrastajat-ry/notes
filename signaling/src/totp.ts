// RFC 6238 TOTP (HMAC-SHA1, 30 s step, 6 digits) for the competition organizer
// gate (brick-play docs/plans/competition-mode.md §14). Web Crypto only, so it
// runs in Workers and in Node ≥ 20 tests alike.

import { constantTimeEqual } from "./competition-logic.ts";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1; // accept steps −1, 0, +1
export const MIN_SEED_BYTES = 16;
const LABEL_RE = /^[a-z0-9_-]{1,32}$/;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export interface TotpSeed {
  label: string;
  key: Uint8Array;
}

/** RFC 4648 base32 (case-insensitive, optional `=` padding); null if invalid. */
export function base32Decode(input: string): Uint8Array | null {
  const s = input.trim().replace(/=+$/, "").toUpperCase();
  if (s.length === 0 || !/^[A-Z2-7]+$/.test(s)) return null;
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 255);
    }
  }
  return Uint8Array.from(out);
}

/** RFC 4648 base32 without padding (authenticator apps accept it unpadded). */
export function base32Encode(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export type SeedsResult = { ok: true; seeds: TotpSeed[] } | { ok: false; error: string };

/**
 * Parse `COMPETITION_TOTP_SEEDS` (`label:BASE32SEED`, comma-separated).
 * Unset/blank → no seeds (no gate). Any malformed entry fails the whole value,
 * so a typo never silently opens the gate.
 */
export function parseTotpSeeds(raw: string | undefined): SeedsResult {
  if (raw === undefined || raw.trim() === "") return { ok: true, seeds: [] };
  const seeds: TotpSeed[] = [];
  const labels = new Set<string>();
  for (const entry of raw.split(",")) {
    const item = entry.trim();
    const i = item.indexOf(":");
    if (i < 0) return { ok: false, error: "entry without ':'" };
    const label = item.slice(0, i).trim();
    if (!LABEL_RE.test(label)) return { ok: false, error: `bad label ${JSON.stringify(label.slice(0, 40))}` };
    if (labels.has(label)) return { ok: false, error: `duplicate label ${label}` };
    const key = base32Decode(item.slice(i + 1));
    if (!key) return { ok: false, error: `seed of ${label} is not base32` };
    if (key.length < MIN_SEED_BYTES) return { ok: false, error: `seed of ${label} is shorter than ${MIN_SEED_BYTES} bytes` };
    labels.add(label);
    seeds.push({ label, key });
  }
  return { ok: true, seeds };
}

/** RFC 4226 HOTP with HMAC-SHA1, `digits` long (zero-padded). */
export async function hotp(key: Uint8Array, counter: number, digits = TOTP_DIGITS): Promise<string> {
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c % 256;
    c = Math.floor(c / 256);
  }
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, msg));
  const off = mac[mac.length - 1] & 0x0f;
  const bin =
    ((mac[off] & 0x7f) * 2 ** 24) + (mac[off + 1] << 16) + (mac[off + 2] << 8) + mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

/** RFC 6238 TOTP at `nowMs`, shifted by `stepOffset` steps. */
export function totpAt(key: Uint8Array, nowMs: number, stepOffset = 0, digits = TOTP_DIGITS): Promise<string> {
  return hotp(key, Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS) + stepOffset, digits);
}

/**
 * The label of the seed whose code (steps −1/0/+1) equals `code`, else null.
 * Every seed and step is computed and compared in constant time per string.
 */
export async function verifyTotp(seeds: readonly TotpSeed[], code: string, nowMs: number): Promise<string | null> {
  if (!/^\d{6}$/.test(code)) return null;
  let match: string | null = null;
  for (const seed of seeds) {
    for (let off = -TOTP_WINDOW; off <= TOTP_WINDOW; off++) {
      const expected = await totpAt(seed.key, nowMs, off);
      if (constantTimeEqual(expected, code) && match === null) match = seed.label;
    }
  }
  return match;
}

export function otpauthUri(label: string, seedBase32: string): string {
  return (
    `otpauth://totp/Palikkaharrastajat:${encodeURIComponent(label)}` +
    `?secret=${seedBase32}&issuer=Palikkaharrastajat&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`
  );
}
