// Unit tests of src/brick-payload.ts: hand-built vectors (via the test-only
// encoder that mirrors Studio.HashPayload.encode) plus the shared fixtures of
// brick-play docs/plans/competition-mode.md §4.3.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_PLACEMENTS,
  base64ToBytes,
  bricksOf,
  bytesToBase64,
  decodeBase64Payload,
  decodePayload,
  ensureDat,
  isDecodeError,
  kitKey,
  normaliseName,
  sameRotation,
  summarize,
  validateBuild,
  type CompetitionKind,
  type Decoded,
  type DecodeError,
} from "../src/brick-payload.ts";
import { validateCreate } from "../src/competition-logic.ts";
import { encodePayload, type EncDoc, type EncPlacement } from "./payload-encoder.ts";

const here = dirname(fileURLToPath(import.meta.url));

function dec(doc: EncDoc): Decoded {
  const d = decodePayload(encodePayload(doc));
  if (isDecodeError(d)) throw new Error(`unexpected decode error: ${d.message}`);
  return d;
}

function errOf(bytes: number[] | Uint8Array): DecodeError {
  const d = decodePayload(Uint8Array.from(bytes));
  assert.ok(isDecodeError(d), "expected a decode error");
  return d as DecodeError;
}

function verdict(starter: EncDoc, build: EncDoc, kind: CompetitionKind): string {
  const r = validateBuild(dec(starter), dec(build), kind);
  return r.ok ? "ok" : r.reason;
}

// ── Base64 ────────────────────────────────────────────────────────────────────

test("base64: round trip of every length 0..300 and all byte values", () => {
  for (let n = 0; n <= 300; n++) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
    const b64 = bytesToBase64(bytes);
    assert.equal(b64, Buffer.from(bytes).toString("base64"));
    assert.deepEqual(base64ToBytes(b64), bytes);
  }
});

test("base64: strict standard alphabet with padding", () => {
  for (const bad of ["abc", "ab=c", "QkYB AAAA", "QkYB\n", "QkY-", "QkY_", "Q===", "QkYBAA", "====", "QkYBAA=="+"="]) {
    assert.equal(base64ToBytes(bad), null, JSON.stringify(bad));
  }
  assert.deepEqual(base64ToBytes(""), new Uint8Array(0));
});

// ── Exact bytes (independent of the encoder) ───────────────────────────────────

test("decode: hand-written bytes of the empty free board", () => {
  const d = decodePayload(Uint8Array.from([0x42, 0x46, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]));
  assert.ok(!isDecodeError(d));
  assert.deepEqual(d, {
    mode: "free",
    parts: [],
    colors: [],
    main: { glued: [], loose: [] },
    kit: null,
    submodels: [],
  });
  assert.deepEqual(
    encodePayload({ mode: "free" }),
    Uint8Array.from([0x42, 0x46, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]),
  );
});

test("decode: hand-written bytes with varint deltas, ensureDat and colours", () => {
  // free; parts ["3001"]; colours [4, 0x0100]; 2 loose placements:
  //   3001 c4 orth 0 at (20,-24,0): zz 40, 47, 0
  //   3001 c256 orth 5 at (120,-24,-1): deltas (100, 0, -1) → zz 200 (0xC8 0x01), 0, 1
  const bytes = [
    0x42, 0x46, 0x01, 0x00,
    0x01, 0x04, 0x33, 0x30, 0x30, 0x31,
    0x02, 0x04, 0x00, 0x00, 0x01,
    0x02, 0x00,
    0x00, 0x00, 0x00, 0x28, 0x2f, 0x00,
    0x00, 0x01, 0x05, 0xc8, 0x01, 0x00, 0x01,
  ];
  const d = decodePayload(Uint8Array.from(bytes));
  assert.ok(!isDecodeError(d));
  assert.deepEqual(d.parts, ["3001.dat"]);
  assert.deepEqual(d.colors, [4, 256]);
  assert.deepEqual(d.main.loose, [
    { part: "3001.dat", color: 4, rot: { mode: 0, base: 0 }, x: 20, y: -24, z: 0 },
    { part: "3001.dat", color: 256, rot: { mode: 0, base: 5 }, x: 120, y: -24, z: -1 },
  ]);
  assert.deepEqual(
    encodePayload({
      mode: "free",
      loose: [
        { part: "3001.dat", color: 4, x: 20, y: -24, z: 0 },
        { part: "3001.dat", color: 256, rot: { mode: 0, base: 5 }, x: 120, y: -24, z: -1 },
      ],
    }),
    Uint8Array.from(bytes),
  );
});

test("decode: yaw and quaternion rotations, deltas reset per list", () => {
  const d = dec({
    mode: "puzzle",
    kit: [{ part: "3001.dat", color: 4, count: 1 }],
    glued: [
      { part: "3001.dat", color: 1, rot: { mode: 1, base: 3, yaw: 4500 }, x: 10, y: 20, z: 30 },
      { part: "3001.dat", color: 1, rot: { mode: 2, base: 0, q: [-32767, 5, 12000] }, x: -10, y: 0, z: 0 },
    ],
    loose: [{ part: "3001.dat", color: 4, x: 5, y: 5, z: 5 }],
  });
  assert.deepEqual(d.main.glued.map((p) => p.rot), [
    { mode: 1, base: 3, yaw: 4500 },
    { mode: 2, base: 0, q: [-32767, 5, 12000] },
  ]);
  assert.deepEqual([d.main.loose[0].x, d.main.loose[0].y, d.main.loose[0].z], [5, 5, 5]);
  assert.deepEqual(d.kit, [{ part: "3001.dat", color: 4, count: 1 }]);
});

test("decode: names keep .ldr/.mpd, append .dat otherwise (any case)", () => {
  assert.equal(ensureDat("3001"), "3001.dat");
  assert.equal(ensureDat("3001.DAT"), "3001.DAT");
  assert.equal(ensureDat("wall.ldr"), "wall.ldr");
  assert.equal(ensureDat("Car.MPD"), "Car.MPD");
  assert.equal(normaliseName(" Parts\\S\\Stud.DAT "), "s/stud.dat");
  assert.equal(normaliseName("p/48/x.dat"), "48/x.dat");
  assert.equal(kitKey("3001.DAT", 4), "3001.dat:4");
});

// ── Strictness ─────────────────────────────────────────────────────────────────

test("decode: malformed inputs", () => {
  const good = Array.from(encodePayload({ mode: "free", loose: [{ part: "3001.dat", color: 4, x: 0, y: 0, z: 0 }] }));
  assert.equal(errOf([]).error, "malformed");
  assert.equal(errOf([0x42, 0x47, 1, 0, 0, 0, 0, 0]).error, "malformed"); // bad magic
  assert.equal(errOf([0x42, 0x46, 2, 0, 0, 0, 0, 0]).error, "malformed"); // bad version
  assert.equal(errOf([0x42, 0x46, 1, 0x10, 0, 0, 0, 0]).error, "malformed"); // reserved flag
  assert.equal(errOf([0x42, 0x46, 1, 0x02, 0, 0, 0, 0, 0]).error, "malformed"); // kit flag, free mode
  for (let cut = 1; cut < good.length; cut++) {
    assert.equal(errOf(good.slice(0, cut)).error, "malformed", `truncated at ${cut}`);
  }
  assert.equal(errOf([...good, 0]).error, "malformed"); // trailing byte
  const loose = good.length - 6; // first byte of the placement record
  const withPart = [...good];
  withPart[loose] = 1; // part index 1 of a 1-entry dictionary
  assert.equal(errOf(withPart).error, "malformed");
  const withColour = [...good];
  withColour[loose + 1] = 9;
  assert.equal(errOf(withColour).error, "malformed");
  const orth24 = [...good];
  orth24[loose + 2] = 24;
  assert.equal(errOf(orth24).error, "malformed");
  const mode3 = [...good];
  mode3[loose + 2] = 0xc0;
  assert.equal(errOf(mode3).error, "malformed");
  // 6-byte varint for x
  const longVarint = [...good.slice(0, loose + 3), 0x80, 0x80, 0x80, 0x80, 0x80, 0x00, 0, 0];
  assert.equal(errOf(longVarint).error, "malformed");
  // A 5-byte varint is fine; a coordinate beyond 2^24 is not.
  const ok5 = [...good.slice(0, loose + 3), 0x80, 0x80, 0x80, 0x80, 0x00, 0, 0];
  assert.ok(!isDecodeError(decodePayload(Uint8Array.from(ok5))));
  const far = encodePayload({ mode: "free", loose: [{ part: "3001.dat", color: 4, x: (1 << 24) + 1, y: 0, z: 0 }] });
  assert.equal(errOf(far).error, "malformed");
  const edge = encodePayload({ mode: "free", loose: [{ part: "3001.dat", color: 4, x: -(1 << 24), y: 0, z: 0 }] });
  assert.ok(!isDecodeError(decodePayload(edge)));
  // Invalid UTF-8 in a part name.
  assert.equal(errOf([0x42, 0x46, 1, 0, 1, 1, 0xff, 0, 0, 0]).error, "malformed");
});

test("decode: placement cap counts every list", () => {
  const p = (i: number): EncPlacement => ({ part: "3001.dat", color: 4, x: i, y: 0, z: 0 });
  const at = (n: number) => Array.from({ length: n }, (_, i) => p(i));
  assert.ok(!isDecodeError(decodePayload(encodePayload({ mode: "free", loose: at(MAX_PLACEMENTS) }))));
  assert.equal(errOf(encodePayload({ mode: "free", loose: at(MAX_PLACEMENTS + 1) })).error, "too_many_parts");
  const split = encodePayload({
    mode: "free",
    glued: at(1000),
    loose: at(1000),
    submodels: [{ name: "sub.ldr", glued: at(500), loose: at(501) }],
  });
  assert.equal(errOf(split).error, "too_many_parts");
  // A huge declared count with few bytes is malformed or too_many_parts, never a long loop.
  assert.ok(isDecodeError(decodePayload(Uint8Array.from([0x42, 0x46, 1, 0, 0, 0, 0xff, 0xff]))));
});

// ── Validation (§4.2) ─────────────────────────────────────────────────────────

const KIT = [
  { part: "3001.dat", color: 4, count: 2 },
  { part: "3003.dat", color: 1, count: 3 },
  { part: "3024.dat", color: 15, count: 1 },
];
const GLUED: EncPlacement[] = [
  { part: "3811.dat", color: 2, x: 0, y: 0, z: 0 },
  { part: "3001.dat", color: 14, rot: { mode: 0, base: 9 }, x: -20, y: -8, z: 30 },
  { part: "3001.dat", color: 14, rot: { mode: 2, base: 0, q: [0, 8481, 0] }, x: 40, y: -8, z: 30 },
];
const SET: EncDoc = { mode: "puzzle", kit: KIT, glued: GLUED };
const brick = (part: string, color: number, i = 0): EncPlacement => ({ part, color, x: i * 20, y: -32, z: 0 });

test("validate: free kind accepts anything well-formed and counts bricks", () => {
  const build: EncDoc = { mode: "puzzle", kit: [], glued: GLUED, loose: [brick("9999.dat", 3)] };
  const r = validateBuild(dec({ mode: "free" }), dec(build), "free");
  assert.deepEqual(r, { ok: true, bricks: 4 });
});

test("validate: set kind rules", () => {
  assert.equal(verdict(SET, SET, "set"), "ok");
  assert.equal(verdict(SET, { ...SET, loose: [brick("3001.dat", 4)] }, "set"), "ok");
  const exactly: EncDoc = {
    ...SET,
    loose: [brick("3001.dat", 4, 0), brick("3001.dat", 4, 1), brick("3003.dat", 1, 2), brick("3003.dat", 1, 3), brick("3003.dat", 1, 4), brick("3024.dat", 15, 5)],
  };
  assert.deepEqual(validateBuild(dec(SET), dec(exactly), "set"), { ok: true, bricks: 9 });
  const over = validateBuild(dec(SET), dec({ ...SET, loose: [0, 1, 2].map((i) => brick("3001.DAT", 4, i)) }), "set");
  assert.deepEqual(over, { ok: false, reason: "kit_exceeded", detail: { part: "3001.dat", color: 4, allowed: 2, used: 3 } });
  assert.equal(verdict(SET, { ...SET, loose: [brick("3005.dat", 4)] }, "set"), "not_in_kit");
  assert.equal(verdict(SET, { ...SET, loose: [brick("3001.dat", 1)] }, "set"), "not_in_kit");
  // Glued placements never draw from the kit — but adding one changes the glued base.
  assert.equal(verdict(SET, { ...SET, glued: [...GLUED, brick("3001.dat", 4)] }, "set"), "glued_changed");
  assert.equal(verdict(SET, { ...SET, glued: [GLUED[0], { ...GLUED[1], x: 0 }, GLUED[2]] }, "set"), "glued_changed");
  assert.equal(verdict(SET, { ...SET, glued: [GLUED[0], GLUED[2]] }, "set"), "glued_changed");
  assert.equal(verdict(SET, { ...SET, glued: [GLUED[0], { ...GLUED[1], color: 4 }, GLUED[2]] }, "set"), "glued_changed");
  assert.equal(verdict(SET, { ...SET, glued: [GLUED[0], { ...GLUED[1], rot: { mode: 0, base: 8 } }, GLUED[2]] }, "set"), "glued_changed");
  // Glued order does not matter (multiset).
  assert.equal(verdict(SET, { ...SET, glued: [GLUED[2], GLUED[0], GLUED[1]] }, "set"), "ok");
  assert.equal(verdict(SET, { ...SET, kit: [{ ...KIT[0], count: 3 }, KIT[1], KIT[2]] }, "set"), "kit_changed");
  assert.equal(verdict(SET, { ...SET, kit: [KIT[0], KIT[1]] }, "set"), "kit_changed");
  assert.equal(verdict(SET, { ...SET, kit: [...KIT, { part: "3005.dat", color: 4, count: 1 }] }, "set"), "kit_changed");
  // The kit is a multiset: split entries summing to the same counts are equal.
  assert.equal(verdict(SET, { ...SET, kit: [{ ...KIT[0], count: 1 }, { ...KIT[0], count: 1 }, KIT[1], KIT[2]] }, "set"), "ok");
  assert.equal(verdict(SET, { mode: "free", glued: GLUED }, "set"), "mode_changed");
  assert.equal(verdict(SET, { mode: "puzzle", glued: GLUED }, "set"), "mode_changed");
});

test("validate: quaternion tolerance ±2, mode and base exact", () => {
  const q = (dx: number): EncDoc => ({ ...SET, glued: [GLUED[0], GLUED[1], { ...GLUED[2], rot: { mode: 2, base: 0, q: [dx, 8481 - dx, 0] } }] });
  assert.equal(verdict(SET, q(2), "set"), "ok");
  assert.equal(verdict(SET, q(3), "set"), "glued_changed");
  assert.ok(sameRotation({ mode: 1, base: 3, yaw: 100 }, { mode: 1, base: 3, yaw: 102 }));
  assert.ok(!sameRotation({ mode: 1, base: 3, yaw: 100 }, { mode: 1, base: 4, yaw: 100 }));
  assert.ok(!sameRotation({ mode: 1, base: 0, yaw: 0 }, { mode: 0, base: 0 }));
});

test("validate: partial set — starter loose parts count against the kit", () => {
  const partial: EncDoc = { ...SET, loose: [brick("3001.dat", 4, 0), brick("3003.dat", 1, 1)] };
  assert.equal(verdict(partial, partial, "set"), "ok");
  assert.equal(verdict(partial, SET, "set"), "ok"); // loose parts may go
  assert.equal(verdict(partial, { ...SET, loose: [0, 1, 2].map((i) => brick("3001.dat", 4, i)) }, "set"), "kit_exceeded");
});

test("validate: fixed model (empty kit) admits no loose parts", () => {
  const fixed: EncDoc = { mode: "puzzle", kit: [], glued: GLUED };
  assert.equal(verdict(fixed, fixed, "set"), "ok");
  assert.equal(verdict(fixed, { ...fixed, loose: [brick("3001.dat", 4)] }, "set"), "not_in_kit");
});

test("validate: submodels", () => {
  const wall = { name: "wall.ldr", glued: [brick("3001.dat", 1, 0), brick("3001.dat", 1, 1)] };
  const ref: EncPlacement = { part: "wall.ldr", color: 16, x: 0, y: -8, z: 0 };
  const starter: EncDoc = { mode: "puzzle", kit: [KIT[0]], glued: [GLUED[0], ref], submodels: [wall] };
  assert.equal(bricksOf(dec(starter)), 3);
  assert.equal(verdict(starter, starter, "set"), "ok");
  // Loose kit parts inside a submodel count against the kit.
  assert.equal(verdict(starter, { ...starter, submodels: [{ ...wall, loose: [brick("3001.dat", 4)] }] }, "set"), "ok");
  assert.equal(
    verdict(starter, { ...starter, submodels: [{ ...wall, loose: [0, 1, 2].map((i) => brick("3001.dat", 4, i)) }] }, "set"),
    "kit_exceeded",
  );
  assert.equal(verdict(starter, { ...starter, loose: [{ ...ref, x: 100 }] }, "set"), "submodels_changed");
  assert.equal(verdict(starter, { ...starter, glued: [GLUED[0]], loose: [ref] }, "set"), "submodels_changed");
  assert.equal(verdict(starter, { ...starter, submodels: [{ ...wall, name: "Wall2.ldr" }] }, "set"), "submodels_changed");
  assert.equal(verdict(starter, { ...starter, submodels: [wall, { name: "x.ldr" }] }, "set"), "submodels_changed");
  assert.equal(verdict(starter, { ...starter, submodels: [] }, "set"), "submodels_changed");
  assert.equal(verdict(starter, { ...starter, submodels: [{ ...wall, glued: [wall.glued[0]] }] }, "set"), "glued_changed");
  // Case-insensitive name match.
  assert.equal(verdict(starter, { ...starter, submodels: [{ ...wall, name: "WALL.LDR" }] }, "set"), "ok");
});

// ── Shared fixtures (§4.3) ─────────────────────────────────────────────────────

interface FixturePayload {
  name: string;
  b64: string;
  raw: boolean;
  error?: "malformed" | "too_many_parts";
  decoded: ReturnType<typeof summarize> | null;
}
interface FixtureCase {
  name: string;
  kind: CompetitionKind;
  starter: string;
  build: string;
  expect: string;
}

const localFixture = join(here, "fixtures", "competition-payloads.json");
const canonicalFixture = join(here, "..", "..", "..", "brick-play", "tests", "fixtures", "competition-payloads.json");

test("fixtures: local copy is byte-identical to brick-play's", { skip: !existsSync(canonicalFixture) || !existsSync(localFixture) }, () => {
  assert.ok(readFileSync(localFixture).equals(readFileSync(canonicalFixture)), "scripts/fixtures copy is stale: re-copy it");
});

const fixture = existsSync(localFixture)
  ? (JSON.parse(readFileSync(localFixture, "utf8")) as { version: number; payloads: FixturePayload[]; cases: FixtureCase[] })
  : null;

test("fixtures: every payload decodes to its summary", { skip: !fixture }, () => {
  assert.equal(fixture!.version, 1);
  for (const p of fixture!.payloads) {
    const d = decodeBase64Payload(p.b64);
    if (p.decoded === null) {
      assert.ok(isDecodeError(d), `${p.name}: expected ${p.error}`);
      assert.equal((d as DecodeError).error, p.error, p.name);
    } else {
      assert.ok(!isDecodeError(d), `${p.name}: ${isDecodeError(d) ? d.message : ""}`);
      assert.deepEqual(summarize(d as Decoded), p.decoded, p.name);
    }
  }
});

test("fixtures: the TS test encoder reproduces every Elm-built payload", { skip: !fixture }, () => {
  for (const p of fixture!.payloads) {
    if (p.raw || p.decoded === null) continue;
    const d = decodeBase64Payload(p.b64) as Decoded;
    const strip = (ps: Decoded["main"]["loose"]) => ps.map(({ part, color, rot, x, y, z }) => ({ part, color, rot, x, y, z }));
    const bytes = encodePayload({
      mode: d.mode,
      kit: d.kit,
      glued: strip(d.main.glued),
      loose: strip(d.main.loose),
      submodels: d.submodels.map((s) => ({ name: s.name, glued: strip(s.glued), loose: strip(s.loose) })),
    });
    assert.equal(bytesToBase64(bytes), p.b64, p.name);
  }
});

test("fixtures: every case gives the expected verdict", { skip: !fixture }, () => {
  const byName = new Map(fixture!.payloads.map((p) => [p.name, p]));
  assert.ok(fixture!.cases.length > 0);
  for (const c of fixture!.cases) {
    const starter = decodeBase64Payload(byName.get(c.starter)!.b64);
    assert.ok(!isDecodeError(starter), `${c.name}: starter decodes`);
    const build = decodeBase64Payload(byName.get(c.build)!.b64);
    const got = isDecodeError(build)
      ? build.error
      : (() => {
          const r = validateBuild(starter as Decoded, build, c.kind);
          return r.ok ? "ok" : r.reason;
        })();
    assert.equal(got, c.expect, c.name);
  }
});

interface FixtureStarter {
  name: string;
  payload: string;
  expect: "ok" | "bad_starter";
}

function createVerdict(b64: string, now: number) {
  return validateCreate(
    { roomId: "FIXTURE1", hostKey: "k".repeat(32), settings: { maxParticipants: 5, startAt: now, buildMinutes: 5 }, starter: b64 },
    now,
  );
}

test("fixtures: every listed starter is accepted or refused by create as expected", { skip: !fixture }, () => {
  const starters = (fixture as unknown as { starters?: FixtureStarter[] }).starters;
  assert.ok(Array.isArray(starters) && starters.length > 0, "fixture has a starters list");
  const byName = new Map(fixture!.payloads.map((p) => [p.name, p]));
  const now = Date.now();
  for (const st of starters!) {
    const payload = byName.get(st.payload);
    assert.ok(payload, `${st.name}: payload ${st.payload} exists`);
    const r = createVerdict(payload!.b64, now);
    assert.equal(r.ok ? "ok" : r.code, st.expect, `${st.name}: ${r.ok ? "" : r.error}`);
  }
});

test("fixtures: create derives each case's kind from its starter", { skip: !fixture }, () => {
  const byName = new Map(fixture!.payloads.map((p) => [p.name, p]));
  const starters = new Map(((fixture as unknown as { starters?: FixtureStarter[] }).starters ?? []).map((s) => [s.payload, s.expect]));
  const now = Date.now();
  for (const c of fixture!.cases) {
    const r = createVerdict(byName.get(c.starter)!.b64, now);
    if (starters.get(c.starter) === "bad_starter") {
      assert.equal(r.ok ? "ok" : r.code, "bad_starter", c.name);
      continue;
    }
    assert.ok(r.ok, `${c.name}: ${r.ok ? "" : r.error}`);
    assert.equal(r.value.kind, c.kind, c.name);
  }
});
