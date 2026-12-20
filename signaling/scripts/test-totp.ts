// Unit tests of src/totp.ts against RFC 6238 Appendix B (SHA-1) and the
// COMPETITION_TOTP_SEEDS format of brick-play docs/plans/competition-mode.md §14.

import test from "node:test";
import assert from "node:assert/strict";

import {
  base32Decode,
  base32Encode,
  hotp,
  otpauthUri,
  parseTotpSeeds,
  totpAt,
  verifyTotp,
} from "../src/totp.ts";

const RFC_SEED = new TextEncoder().encode("12345678901234567890");
const RFC_SEED_B32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("base32: RFC 4648 vectors and round trip", () => {
  assert.equal(base32Encode(RFC_SEED), RFC_SEED_B32);
  assert.deepEqual(base32Decode(RFC_SEED_B32), RFC_SEED);
  assert.deepEqual(base32Decode("gezdgnbvgy3tqojq"), RFC_SEED.slice(0, 10));
  assert.equal(base32Encode(new TextEncoder().encode("foobar")), "MZXW6YTBOI");
  assert.deepEqual(base32Decode("MZXW6YTBOI======"), new TextEncoder().encode("foobar"));
  assert.equal(base32Decode("MZXW1"), null);
  assert.equal(base32Decode(""), null);
  for (let n = 0; n < 40; n++) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 53 + 7) & 255);
    if (n > 0) assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
  }
});

test("HOTP: RFC 4226 Appendix D", async () => {
  const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
  for (let i = 0; i < expected.length; i++) assert.equal(await hotp(RFC_SEED, i), expected[i]);
});

test("TOTP: RFC 6238 Appendix B (SHA-1, 8 digits) and their 6-digit forms", async () => {
  const vectors: [number, string][] = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [t, code] of vectors) {
    assert.equal(await totpAt(RFC_SEED, t * 1000, 0, 8), code, `T=${t}`);
    assert.equal(await totpAt(RFC_SEED, t * 1000), code.slice(2), `T=${t} (6 digits)`);
  }
});

test("verifyTotp: ±1 step window, multiple seeds, returns the label", async () => {
  const other = base32Decode("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP")!;
  const seeds = [
    { label: "bob", key: other },
    { label: "alice", key: RFC_SEED },
  ];
  const now = 1234567890 * 1000;
  for (const off of [-1, 0, 1]) {
    assert.equal(await verifyTotp(seeds, await totpAt(RFC_SEED, now, off), now), "alice", `offset ${off}`);
    assert.equal(await verifyTotp(seeds, await totpAt(other, now, off), now), "bob", `offset ${off}`);
  }
  for (const off of [-2, 2]) {
    const code = await totpAt(RFC_SEED, now, off);
    const nearby = await Promise.all([-1, 0, 1].map((o) => totpAt(RFC_SEED, now, o)));
    if (!nearby.includes(code)) assert.equal(await verifyTotp(seeds, code, now), null, `offset ${off}`);
  }
  assert.equal(await verifyTotp(seeds, "89005924", now), null); // 8 digits
  assert.equal(await verifyTotp(seeds, "12345", now), null);
  assert.equal(await verifyTotp(seeds, "abcdef", now), null);
  assert.equal(await verifyTotp([], "005924", now), null);
});

test("parseTotpSeeds: format, labels, minimum length", () => {
  assert.deepEqual(parseTotpSeeds(undefined), { ok: true, seeds: [] });
  assert.deepEqual(parseTotpSeeds("  "), { ok: true, seeds: [] });
  const ok = parseTotpSeeds(`alice:${RFC_SEED_B32}, bob-2:jbswy3dpehpk3pxpjbswy3dpehpk3pxp`);
  assert.ok(ok.ok);
  assert.deepEqual(ok.seeds.map((s) => s.label), ["alice", "bob-2"]);
  assert.deepEqual(ok.seeds[0].key, RFC_SEED);
  for (const bad of [
    "alice",
    `Alice:${RFC_SEED_B32}`,
    `:${RFC_SEED_B32}`,
    `${"a".repeat(33)}:${RFC_SEED_B32}`,
    "alice:NOT-BASE32!",
    "alice:GEZDGNBVGY3TQOJQ", // 10 bytes < 16
    `alice:${RFC_SEED_B32},alice:${RFC_SEED_B32}`,
    `alice:${RFC_SEED_B32},`,
  ]) {
    assert.equal(parseTotpSeeds(bad).ok, false, bad);
  }
});

test("otpauth URI", () => {
  assert.equal(
    otpauthUri("alice", RFC_SEED_B32),
    `otpauth://totp/Palikkaharrastajat:alice?secret=${RFC_SEED_B32}&issuer=Palikkaharrastajat&algorithm=SHA1&digits=6&period=30`,
  );
});
