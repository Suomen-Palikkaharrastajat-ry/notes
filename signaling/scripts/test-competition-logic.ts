// Unit tests of src/competition-logic.ts (pure CompetitionRoom decisions).

import test from "node:test";
import assert from "node:assert/strict";

import { bytesToBase64 } from "../src/brick-payload.ts";
import {
  AttemptLedger,
  GRACE_MS,
  MAX_FRAME,
  MAX_MODEL_B64,
  MAX_THUMB,
  PURGE_AFTER_MS,
  PURGE_UNUSED_AFTER_MS,
  applyHostCommand,
  applyStageSet,
  checkThrottle,
  constantTimeEqual,
  decideJoin,
  decideQuota,
  defaultStage,
  limiterKey,
  nameVisible,
  newBudget,
  nextAlarm,
  normaliseRoomId,
  parseClientMessage,
  parseLimit,
  parseStoredStage,
  phaseAt,
  pickAnon,
  purgeAtFor,
  sanitizeName,
  sha256Hex,
  spendMessage,
  stageAfterKick,
  updatesClosed,
  utcDayStart,
  validateCreate,
  type SeatSummary,
  type Settings,
  type SocketBudget,
  type Stage,
} from "../src/competition-logic.ts";
import { encodePayload } from "./payload-encoder.ts";

const NOW = 1_766_152_800_000;
const KEY = "abcdefghijklmnopqrstuvwxyz012345";
const FREE = bytesToBase64(encodePayload({ mode: "free" }));
const SET = bytesToBase64(
  encodePayload({
    mode: "puzzle",
    kit: [{ part: "3001.dat", color: 4, count: 2 }],
    glued: [{ part: "3811.dat", color: 2, x: 0, y: 0, z: 0 }],
  }),
);

function body(over: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  return {
    roomId: "K7P2X4Q",
    hostKey: KEY,
    settings: { maxParticipants: 20, startAt: NOW, buildMinutes: 15, ...settings },
    starter: FREE,
    ...over,
  };
}

function code(r: ReturnType<typeof validateCreate>): string {
  return r.ok ? "ok" : r.code;
}

test("validateCreate: accepts and normalises", () => {
  const r = validateCreate(body({ roomId: "k7p2x4q" }), NOW);
  assert.ok(r.ok);
  assert.equal(r.value.roomId, "K7P2X4Q");
  assert.equal(r.value.kind, "free");
  assert.deepEqual(r.value.settings, {
    maxParticipants: 20,
    startAt: NOW,
    endAt: NOW + 15 * 60000,
    buildMinutes: 15,
    namesShown: true,
  });
  const set = validateCreate(body({ starter: SET }), NOW);
  assert.ok(set.ok);
  assert.equal(set.value.kind, "set");
});

test("validateCreate: bounds", () => {
  assert.equal(code(validateCreate(body({}, { maxParticipants: 0 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({}, { maxParticipants: 51 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({}, { maxParticipants: 50 }), NOW)), "ok");
  assert.equal(code(validateCreate(body({}, { maxParticipants: 2.5 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({}, { buildMinutes: 0 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({}, { buildMinutes: 121 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({}, { buildMinutes: 120 }), NOW)), "ok");
  assert.equal(code(validateCreate(body({}, { startAt: NOW - 15 * 60_000 }), NOW)), "ok");
  assert.equal(code(validateCreate(body({}, { startAt: NOW - 15 * 60_000 - 1 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({}, { startAt: NOW + 7 * 86400_000 }), NOW)), "ok");
  assert.equal(code(validateCreate(body({}, { startAt: NOW + 7 * 86400_000 + 1 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({}, { startAt: "soon" }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({ settings: null }), NOW)), "bad_request");
  assert.equal(code(validateCreate(null, NOW)), "bad_request");
  assert.equal(code(validateCreate([], NOW)), "bad_request");
});

test("validateCreate: a past startAt (slow host clock) is clamped to now (CR-6)", () => {
  const r = validateCreate(body({}, { startAt: NOW - 10 * 60_000, buildMinutes: 15 }), NOW);
  assert.ok(r.ok);
  assert.equal(r.value.settings.startAt, NOW);
  assert.equal(r.value.settings.endAt, NOW + 15 * 60_000);
  const future = validateCreate(body({}, { startAt: NOW + 5000 }), NOW);
  assert.ok(future.ok);
  assert.equal(future.value.settings.startAt, NOW + 5000);
});

test("validateCreate: ids and keys", () => {
  for (const roomId of ["abc", "A".repeat(17), "bad-id!", "CREATE", "create", 1234]) {
    assert.equal(code(validateCreate(body({ roomId }), NOW)), "bad_request", String(roomId));
  }
  for (const hostKey of ["short", "x".repeat(65), "has space in it 1234567890", "+/+/+/+/+/+/+/+/+/+/+/+/", null]) {
    assert.equal(code(validateCreate(body({ hostKey }), NOW)), "bad_request", String(hostKey));
  }
  assert.equal(code(validateCreate(body({ hostKey: "A_-".repeat(8) }), NOW)), "ok");
});

test("validateCreate: starters", () => {
  assert.equal(code(validateCreate(body({ starter: "not base64!" }), NOW)), "bad_starter");
  assert.equal(code(validateCreate(body({ starter: "QkZY" }), NOW)), "bad_starter");
  assert.equal(code(validateCreate(body({ starter: 7 }), NOW)), "bad_request");
  assert.equal(code(validateCreate(body({ starter: "A".repeat(MAX_MODEL_B64 + 4) }), NOW)), "bad_request");
  const puzzleNoKit = bytesToBase64(encodePayload({ mode: "puzzle", glued: [{ part: "3811.dat", color: 2, x: 0, y: 0, z: 0 }] }));
  assert.equal(code(validateCreate(body({ starter: puzzleNoKit }), NOW)), "bad_starter");
  const overOwnKit = bytesToBase64(
    encodePayload({
      mode: "puzzle",
      kit: [{ part: "3001.dat", color: 4, count: 1 }],
      loose: [0, 1].map((i) => ({ part: "3001.dat", color: 4, x: i * 20, y: 0, z: 0 })),
    }),
  );
  assert.equal(code(validateCreate(body({ starter: overOwnKit }), NOW)), "bad_starter");
  const gluedYaw = bytesToBase64(
    encodePayload({ mode: "puzzle", kit: [], glued: [{ part: "3001.dat", color: 4, rot: { mode: 1, base: 0, yaw: 4500 }, x: 0, y: 0, z: 0 }] }),
  );
  assert.equal(code(validateCreate(body({ starter: gluedYaw }), NOW)), "bad_starter");
  // CR-7: an empty kit (fixed model) or a 0 count can never be played.
  const emptyKit = bytesToBase64(encodePayload({ mode: "puzzle", kit: [], glued: [{ part: "3811.dat", color: 2, x: 0, y: 0, z: 0 }] }));
  assert.equal(code(validateCreate(body({ starter: emptyKit }), NOW)), "bad_starter");
  const zero = Array.from(encodePayload({ mode: "puzzle", kit: [{ part: "3001.dat", color: 4, count: 1 }] }));
  zero[zero.length - 1] = 0; // the test encoder clamps like Elm; patch the count byte
  assert.equal(code(validateCreate(body({ starter: bytesToBase64(Uint8Array.from(zero)) }), NOW)), "bad_starter");
  // Free starters may contain anything well-formed, yaw included.
  const freeYaw = bytesToBase64(
    encodePayload({ mode: "free", glued: [{ part: "3001.dat", color: 4, rot: { mode: 1, base: 0, yaw: 4500 }, x: 0, y: 0, z: 0 }] }),
  );
  assert.equal(code(validateCreate(body({ starter: freeYaw }), NOW)), "ok");
});

test("normaliseRoomId", () => {
  assert.equal(normaliseRoomId("abcd"), "ABCD");
  assert.equal(normaliseRoomId("Create"), null);
  assert.equal(normaliseRoomId("abc"), null);
});

test("sanitizeName", () => {
  assert.equal(sanitizeName("  Matti  "), "Matti");
  assert.equal(sanitizeName("Ma\u0000tt\u0007i\n"), "Matti");
  assert.equal(sanitizeName("a​b"), "ab");
  assert.equal(sanitizeName(""), null);
  assert.equal(sanitizeName(" \t\n "), null);
  assert.equal(sanitizeName(42), null);
  assert.equal(sanitizeName(undefined), null);
  assert.equal(sanitizeName("x".repeat(30)), "x".repeat(24));
  assert.equal(sanitizeName("😀".repeat(30)), "😀".repeat(24)); // code points, no split surrogates
  assert.equal(sanitizeName("Äiti ja Öljy"), "Äiti ja Öljy");
});

test("phaseAt / updatesClosed", () => {
  const s = { startAt: 1000, endAt: 2000 };
  assert.equal(phaseAt(s, 999), "waiting");
  assert.equal(phaseAt(s, 1000), "building");
  assert.equal(phaseAt(s, 2000), "building");
  assert.equal(phaseAt(s, 2001), "ended");
  assert.equal(updatesClosed(s, 2000 + GRACE_MS), false);
  assert.equal(updatesClosed(s, 2001 + GRACE_MS), true);
});

test("checkThrottle", () => {
  assert.deepEqual(checkThrottle(null, 5000, 2000), { ok: true });
  assert.deepEqual(checkThrottle(undefined, 5000, 2000), { ok: true });
  assert.deepEqual(checkThrottle(3000, 5000, 2000), { ok: true });
  assert.deepEqual(checkThrottle(3500, 5000, 2000), { ok: false, retryInMs: 500 });
  assert.deepEqual(checkThrottle(5000, 5000, 10000), { ok: false, retryInMs: 10000 });
});

test("nextAlarm", () => {
  assert.equal(nextAlarm({ now: 0, flushAt: null, endAt: 100, purgeAt: 10_000 }), 100 + GRACE_MS);
  assert.equal(nextAlarm({ now: 0, flushAt: 50, endAt: 100, purgeAt: 10_000 }), 50);
  assert.equal(nextAlarm({ now: 200 + GRACE_MS, flushAt: null, endAt: 200, purgeAt: 10_000 }), 10_000);
  assert.equal(nextAlarm({ now: 200 + GRACE_MS, flushAt: 9000, endAt: 200, purgeAt: 10_000 }), 9000);
  assert.equal(nextAlarm({ now: 0, flushAt: 20_000, endAt: 100_000, purgeAt: 10_000 }), 10_000);
});

test("purgeAtFor: 2 h without seats, 7 d with", () => {
  assert.equal(purgeAtFor(1000, 0), 1000 + PURGE_UNUSED_AFTER_MS);
  assert.equal(purgeAtFor(1000, 3), 1000 + PURGE_AFTER_MS);
});

test("parseClientMessage", () => {
  const ok = (raw: string) => {
    const r = parseClientMessage(raw);
    assert.ok(r.ok, raw.slice(0, 80));
    return r.msg;
  };
  const err = (raw: string | ArrayBuffer) => {
    const r = parseClientMessage(raw);
    assert.ok(!r.ok && !r.ignore, String(raw).slice(0, 80));
    return r.code;
  };
  assert.deepEqual(parseClientMessage(new ArrayBuffer(4)), { ok: false, ignore: true });
  assert.deepEqual(parseClientMessage("ping"), { ok: false, ignore: true });
  assert.equal(err("{"), "bad_request");
  assert.equal(err("[]"), "bad_request");
  assert.equal(err('{"type":"dance"}'), "bad_request");
  assert.equal(err(JSON.stringify({ type: "spectate", pad: "x".repeat(MAX_FRAME) })), "too_large");
  assert.equal(err(JSON.stringify({ type: "spectate", pad: "ä".repeat(MAX_FRAME / 2 + 1) })), "too_large");
  assert.deepEqual(ok(JSON.stringify({ type: "join", token: KEY, name: "Matti" })), { type: "join", token: KEY, name: "Matti" });
  assert.deepEqual(ok(JSON.stringify({ type: "join", token: KEY })), { type: "join", token: KEY, name: undefined });
  assert.equal(err(JSON.stringify({ type: "join", token: "short" })), "bad_request");
  assert.equal(err(JSON.stringify({ type: "join", token: KEY, name: 5 })), "bad_request");
  assert.deepEqual(ok('{"type":"spectate"}'), { type: "spectate" });
  assert.deepEqual(ok(JSON.stringify({ type: "host_auth", hostKey: KEY })), { type: "host_auth", hostKey: KEY });
  assert.equal(err('{"type":"host_auth"}'), "bad_request");
  const m = ok(JSON.stringify({ type: "model", b: FREE }));
  assert.equal(m.type, "model");
  assert.equal(err(JSON.stringify({ type: "model", b: "QkY" })), "bad_request"); // bad base64
  assert.equal(err(JSON.stringify({ type: "model", b: "QkY-AAAA" })), "bad_request"); // url-safe alphabet
  assert.equal(err(JSON.stringify({ type: "model", b: "A".repeat(MAX_MODEL_B64 + 4) })), "too_large");
  assert.equal(err(JSON.stringify({ type: "model" })), "bad_request");
  assert.deepEqual(ok(JSON.stringify({ type: "thumb", t: "data:image/webp;base64,AAAA" })), { type: "thumb", t: "data:image/webp;base64,AAAA" });
  assert.equal(ok(JSON.stringify({ type: "thumb", t: "data:image/jpeg;base64,AA==" })).type, "thumb");
  assert.equal(err(JSON.stringify({ type: "thumb", t: "data:image/png;base64,AAAA" })), "bad_request");
  assert.equal(err(JSON.stringify({ type: "thumb", t: "javascript:alert(1)" })), "bad_request");
  assert.equal(err(JSON.stringify({ type: "thumb", t: "data:image/webp;base64," + "A".repeat(MAX_THUMB) })), "too_large");
  assert.deepEqual(ok('{"type":"rename","name":"X"}'), { type: "rename", name: "X" });
  assert.deepEqual(ok('{"type":"kick","seat":3}'), { type: "kick", seat: 3 });
  assert.equal(err('{"type":"kick","seat":0}'), "bad_request");
  assert.equal(err('{"type":"kick","seat":"3"}'), "bad_request");
  assert.deepEqual(ok('{"type":"start_now"}'), { type: "start_now" });
  assert.deepEqual(ok('{"type":"end_now"}'), { type: "end_now" });
});

test("parseClientMessage: model/thumb seq and frame refs", () => {
  const r = parseClientMessage(JSON.stringify({ type: "model", b: FREE, seq: 7 }));
  assert.ok(r.ok && r.msg.type === "model" && r.msg.seq === 7);
  const t = parseClientMessage(JSON.stringify({ type: "thumb", t: "data:image/webp;base64,AAAA", seq: 0 }));
  assert.ok(t.ok && t.msg.type === "thumb" && t.msg.seq === 0);
  // Absent or invalid seq: no seq (older clients keep working).
  for (const seq of [undefined, -1, 1.5, "3", 2 ** 53]) {
    const m = parseClientMessage(JSON.stringify({ type: "model", b: FREE, seq }));
    assert.ok(m.ok && m.msg.type === "model" && m.msg.seq === undefined, String(seq));
  }
  const refOf = (raw: string) => {
    const e = parseClientMessage(raw);
    assert.ok(!e.ok && !e.ignore);
    return { code: e.code, ref: e.ref };
  };
  assert.deepEqual(refOf(JSON.stringify({ type: "model", b: "QkY", seq: 4 })), { code: "bad_request", ref: { frame: "model", seq: 4 } });
  assert.deepEqual(refOf(JSON.stringify({ type: "model", b: "A".repeat(MAX_MODEL_B64 + 4), seq: 5 })), {
    code: "too_large",
    ref: { frame: "model", seq: 5 },
  });
  assert.deepEqual(refOf(JSON.stringify({ type: "thumb", t: "x" })), { code: "bad_request", ref: { frame: "thumb" } });
  // Too large to parse: frame and seq are still found by a cheap scan.
  assert.deepEqual(refOf(JSON.stringify({ type: "model", seq: 6, b: "A".repeat(MAX_FRAME) })), {
    code: "too_large",
    ref: { frame: "model", seq: 6 },
  });
  assert.deepEqual(refOf(JSON.stringify({ type: "model", b: "A".repeat(MAX_FRAME), seq: 8 })), {
    code: "too_large",
    ref: { frame: "model", seq: 8 },
  });
  assert.deepEqual(refOf(JSON.stringify({ type: "spectate", pad: "x".repeat(MAX_FRAME) })), { code: "too_large", ref: undefined });
  // A quoted "type":"model" inside another frame's string is escaped, so it isn't matched.
  assert.deepEqual(refOf(JSON.stringify({ type: "rename", name: '"type":"model"' + "x".repeat(MAX_FRAME) })), {
    code: "too_large",
    ref: undefined,
  });
});

const SETTINGS: Settings = { maxParticipants: 2, startAt: 1000, endAt: 2000, buildMinutes: 1, namesShown: true };
const seat = (n: number, hash: string, kicked = false): SeatSummary => ({ seat: n, tokenHash: hash, name: `p${n}`, kicked });

test("decideJoin", () => {
  const seats = [seat(1, "a"), seat(2, "b")];
  const j = (args: Partial<Parameters<typeof decideJoin>[0]>) =>
    decideJoin({ seats, tokenHash: "z", name: "New", settings: SETTINGS, now: 1500, ...args });
  assert.deepEqual(j({ tokenHash: "b" }), { action: "resume", seat: 2 });
  assert.deepEqual(j({ tokenHash: "b", now: 99_999 }), { action: "resume", seat: 2 }); // after end
  assert.deepEqual(j({}), { action: "error", code: "full", fatal: false });
  assert.deepEqual(j({ now: 2001 }), { action: "error", code: "ended", fatal: false });
  assert.deepEqual(j({ name: " " }), { action: "error", code: "name_required", fatal: false });
  assert.deepEqual(j({ name: undefined }), { action: "error", code: "name_required", fatal: false });
  // Kicked seats free capacity but keep their numbers; their tokens can't return.
  const withKick = [seat(1, "a", true), seat(2, "b")];
  assert.deepEqual(j({ seats: withKick }), { action: "create", seat: 3, name: "New" });
  assert.deepEqual(j({ seats: withKick, tokenHash: "a" }), { action: "error", code: "kicked", fatal: true });
  assert.deepEqual(j({ seats: [], now: 0 }), { action: "create", seat: 1, name: "New" }); // before start is fine
});

test("applyHostCommand", () => {
  const notOk = (code: string) => (r: ReturnType<typeof applyHostCommand>) => !r.ok && r.code === code;
  assert.deepEqual(applyHostCommand("start_now", SETTINGS, 500), {
    ok: true,
    settings: { ...SETTINGS, startAt: 500, endAt: 500 + 60000 },
  });
  assert.ok(notOk("invalid_state")(applyHostCommand("start_now", SETTINGS, 1500)));
  assert.deepEqual(applyHostCommand("end_now", SETTINGS, 1500), { ok: true, settings: { ...SETTINGS, endAt: 1500 } });
  assert.ok(notOk("invalid_state")(applyHostCommand("end_now", SETTINGS, 500)));
  assert.ok(notOk("invalid_state")(applyHostCommand("end_now", SETTINGS, 2500)));
});

test("applyHostCommand extend", () => {
  const notOk = (code: string) => (r: ReturnType<typeof applyHostCommand>) => !r.ok && r.code === code;
  // Building: endAt and buildMinutes grow, startAt stays.
  assert.deepEqual(applyHostCommand("extend", SETTINGS, 1500, 5), {
    ok: true,
    settings: { ...SETTINGS, endAt: SETTINGS.endAt + 300000, buildMinutes: SETTINGS.buildMinutes + 5 },
  });
  // Exactly at endAt is still building.
  assert.ok(applyHostCommand("extend", SETTINGS, SETTINGS.endAt, 1).ok);
  // Waiting / ended → invalid_state (no reopening after the end).
  assert.ok(notOk("invalid_state")(applyHostCommand("extend", SETTINGS, 500, 5)));
  assert.ok(notOk("invalid_state")(applyHostCommand("extend", SETTINGS, SETTINGS.endAt + 1, 5)));
  // The 120-minute cap.
  const long = (m: number): Settings => ({ ...SETTINGS, startAt: 0, endAt: m * 60000, buildMinutes: m });
  assert.ok(notOk("limit_reached")(applyHostCommand("extend", long(116), 1000, 5)));
  const ok = applyHostCommand("extend", long(115), 1000, 5);
  assert.ok(ok.ok && ok.settings.buildMinutes === 120 && ok.settings.endAt === 120 * 60000);
  assert.ok(notOk("limit_reached")(applyHostCommand("extend", long(120), 1000, 1)));
  // Ended beats the cap.
  assert.ok(notOk("invalid_state")(applyHostCommand("extend", long(120), 120 * 60000 + 1, 1)));
});

test("parseClientMessage extend", () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: "extend", minutes: 5 })), {
    ok: true,
    msg: { type: "extend", minutes: 5 },
  });
  assert.ok(parseClientMessage(JSON.stringify({ type: "extend", minutes: 1 })).ok);
  assert.ok(parseClientMessage(JSON.stringify({ type: "extend", minutes: 10 })).ok);
  for (const minutes of [0, 11, -5, 2.5, "5", null, undefined]) {
    const r = parseClientMessage(JSON.stringify({ type: "extend", minutes }));
    assert.ok(!r.ok && !r.ignore && r.code === "bad_request", `minutes ${JSON.stringify(minutes)} → bad_request`);
  }
});

test("constantTimeEqual / sha256Hex", async () => {
  assert.ok(constantTimeEqual("abc", "abc"));
  assert.ok(!constantTimeEqual("abc", "abd"));
  assert.ok(!constantTimeEqual("abc", "abcd"));
  assert.ok(constantTimeEqual("", ""));
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("spendMessage: burst 10/s", () => {
  let b: SocketBudget | undefined;
  const msg = { pending: false, auth: false };
  for (let i = 0; i < 10; i++) {
    const r = spendMessage(b, 0, msg);
    assert.ok(r.ok, `message ${i}`);
    b = r.budget;
  }
  assert.equal(spendMessage(b, 0, msg).ok, false);
  assert.equal(spendMessage(b, 100, msg).ok, true); // 0.1 s refills one token
});

test("spendMessage: sustained 60 per 10 s", () => {
  let b: SocketBudget | undefined;
  const msg = { pending: false, auth: false };
  let sent = 0;
  // 8 messages per second for 20 s: under the burst rate, over the sustained one.
  for (let t = 0; t < 20_000; t += 125) {
    const r = spendMessage(b, t, msg);
    b = r.budget;
    if (!r.ok) break;
    sent++;
  }
  assert.ok(sent > 60 && sent < 200, `limited after ${sent}`);
  // A steady 5/s never trips.
  b = undefined;
  for (let t = 0; t < 60_000; t += 200) {
    const r = spendMessage(b, t, msg);
    assert.ok(r.ok, `steady at ${t}`);
    b = r.budget;
  }
});

test("spendMessage: pending and auth attempt caps", () => {
  let b = newBudget(0);
  for (let i = 1; i <= 3; i++) {
    const r = spendMessage(b, i * 1000, { pending: true, auth: false });
    assert.ok(r.ok);
    b = r.budget;
  }
  assert.equal(spendMessage(b, 9000, { pending: true, auth: false }).ok, false);
  assert.equal(spendMessage(b, 9000, { pending: false, auth: false }).ok, true);

  b = newBudget(0);
  for (let i = 1; i <= 5; i++) {
    const r = spendMessage(b, i * 1000, { pending: false, auth: true });
    assert.ok(r.ok);
    b = r.budget;
  }
  assert.equal(spendMessage(b, 9000, { pending: false, auth: true }).ok, false);
});

test("quota helpers", () => {
  assert.equal(utcDayStart(Date.UTC(2026, 11, 19, 23, 59)), Date.UTC(2026, 11, 19));
  assert.deepEqual(decideQuota({ createsToday: 29, active: 9, dailyLimit: 30, maxActive: 10 }), { ok: true });
  assert.equal(decideQuota({ createsToday: 30, active: 0, dailyLimit: 30, maxActive: 10 }).ok, false);
  const r = decideQuota({ createsToday: 0, active: 10, dailyLimit: 30, maxActive: 10 });
  assert.ok(!r.ok && r.code === "quota_exceeded");
  assert.equal(parseLimit(undefined, 30), 30);
  assert.equal(parseLimit("", 30), 30);
  assert.equal(parseLimit("5", 30), 5);
  assert.equal(parseLimit("0", 30), 30);
  assert.equal(parseLimit("x", 30), 30);
});

test("limiterKey: IPv4 as is, IPv6 by /64 (CR-5)", () => {
  assert.equal(limiterKey("203.0.113.7"), "203.0.113.7");
  assert.equal(limiterKey(null), "unknown");
  assert.equal(limiterKey(""), "unknown");
  assert.equal(limiterKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("2001:DB8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("2001:db8:0001:0002::99"), "2001:db8:1:2::/64");
  assert.notEqual(limiterKey("2001:db8:1:3::1"), limiterKey("2001:db8:1:2::1"));
  assert.equal(limiterKey("::1"), "0:0:0:0::/64");
  assert.equal(limiterKey("2001:db8::"), "2001:db8:0:0::/64");
  assert.equal(limiterKey("fe80::1%eth0"), "fe80:0:0:0::/64");
  assert.equal(limiterKey("::ffff:198.51.100.4"), "198.51.100.4");
  assert.equal(limiterKey("2001:db8:1:2:3:4:192.0.2.1"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("not:an:ip::x::y"), "not:an:ip::x::y"); // unparsable → as is
});

test("AttemptLedger: atomic pre-charge, refund, rolling window (CR-1)", () => {
  const l = new AttemptLedger(5, 3600_000);
  const results = Array.from({ length: 8 }, () => l.attempt("ip", 1000));
  assert.equal(results.filter((r) => r.ok).length, 5, "a burst at one instant is capped at 5");
  assert.ok(l.blocked("ip", 1000));
  assert.ok(!l.blocked("other", 1000));
  assert.equal(l.globalCount(1000), 5);
  // A refund (correct code) frees one slot.
  const ok = results[0];
  assert.ok(ok.ok);
  l.refund("ip", ok.at);
  assert.ok(!l.blocked("ip", 1000));
  assert.ok(l.attempt("ip", 2000).ok);
  assert.ok(!l.attempt("ip", 2000).ok);
  // The window rolls: entries older than an hour expire.
  assert.ok(l.blocked("ip", 3600_999));
  assert.ok(!l.blocked("ip", 3601_001));
  assert.equal(l.globalCount(3602_001), 0);
});

// ── Phase 2 stage 2: names toggle, stage, anon ───────────────────────────────

test("validateCreate: settings.namesShown (absent → shown, explicit false → hidden)", () => {
  const absent = validateCreate(body(), NOW);
  assert.ok(absent.ok && absent.value.settings.namesShown === true);
  const hidden = validateCreate(body({}, { namesShown: false }), NOW);
  assert.ok(hidden.ok && hidden.value.settings.namesShown === false);
  const shown = validateCreate(body({}, { namesShown: true }), NOW);
  assert.ok(shown.ok && shown.value.settings.namesShown === true);
  for (const bad of ["no", 0, null, 1]) {
    assert.equal(code(validateCreate(body({}, { namesShown: bad }), NOW)), "bad_request", `namesShown ${bad}`);
  }
});

test("applyHostCommand keeps namesShown", () => {
  const s: Settings = { ...SETTINGS, namesShown: false };
  const r = applyHostCommand("extend", s, 1500, 5);
  assert.ok(r.ok && r.settings.namesShown === false);
});

test("parseClientMessage: names_set and stage_set", () => {
  const p = (o: unknown) => parseClientMessage(JSON.stringify(o));
  const bad = (o: unknown) => {
    const r = p(o);
    return !r.ok && !r.ignore ? r.code : "ok";
  };
  assert.deepEqual(p({ type: "names_set", shown: true }), { ok: true, msg: { type: "names_set", shown: true } });
  assert.deepEqual(p({ type: "names_set", shown: false }), { ok: true, msg: { type: "names_set", shown: false } });
  assert.equal(bad({ type: "names_set" }), "bad_request");
  assert.equal(bad({ type: "names_set", shown: "yes" }), "bad_request");

  assert.deepEqual(p({ type: "stage_set", view: "spotlight" }), {
    ok: true,
    msg: { type: "stage_set", patch: { view: "spotlight" } },
  });
  assert.deepEqual(p({ type: "stage_set", view: "grid", spotlightSeat: null, intervalMs: 8000 }), {
    ok: true,
    msg: { type: "stage_set", patch: { view: "grid", spotlightSeat: null, intervalMs: 8000 } },
  });
  assert.deepEqual(p({ type: "stage_set", spotlightSeat: 3 }), {
    ok: true,
    msg: { type: "stage_set", patch: { spotlightSeat: 3 } },
  });
  for (const o of [
    { type: "stage_set" },
    { type: "stage_set", view: "vote" },
    { type: "stage_set", view: "reveal" },
    { type: "stage_set", spotlightSeat: 0 },
    { type: "stage_set", spotlightSeat: 1.5 },
    { type: "stage_set", spotlightSeat: "1" },
    { type: "stage_set", intervalMs: 10000 },
    { type: "stage_set", intervalMs: "8000" },
  ]) {
    assert.equal(bad(o), "bad_request", JSON.stringify(o));
  }
});

test("applyStageSet: view, pin, interval, since reset, unknown/kicked seat", () => {
  const seats = [
    { seat: 1, kicked: false },
    { seat: 2, kicked: true },
  ];
  const s0 = defaultStage(100);
  assert.deepEqual(s0, { v: 0, view: "grid", spotlight: { seat: null, since: 100, intervalMs: 15000 } });

  const view = applyStageSet(s0, { view: "spotlight" }, { now: 500, seats });
  assert.ok(view.ok);
  assert.deepEqual(view.stage, { v: 1, view: "spotlight", spotlight: { seat: null, since: 100, intervalMs: 15000 } });

  const pin = applyStageSet(view.stage, { spotlightSeat: 1 }, { now: 600, seats });
  assert.ok(pin.ok);
  assert.deepEqual(pin.stage, { v: 2, view: "spotlight", spotlight: { seat: 1, since: 600, intervalMs: 15000 } });

  const auto = applyStageSet(pin.stage, { spotlightSeat: null, intervalMs: 30000 }, { now: 700, seats });
  assert.ok(auto.ok);
  assert.deepEqual(auto.stage.spotlight, { seat: null, since: 700, intervalMs: 30000 });
  assert.equal(auto.stage.v, 3);

  for (const seat of [2, 9]) {
    const r = applyStageSet(s0, { spotlightSeat: seat }, { now: 800, seats });
    assert.ok(!r.ok && r.code === "bad_request", `seat ${seat}`);
  }
  // Immutability: the input stage is untouched.
  assert.deepEqual(s0, defaultStage(100));
});

test("stageAfterKick: unpins only the pinned seat", () => {
  const pinned: Stage = { v: 4, view: "spotlight", spotlight: { seat: 2, since: 10, intervalMs: 8000 } };
  assert.equal(stageAfterKick(pinned, 3, 99), null);
  assert.deepEqual(stageAfterKick(pinned, 2, 99), {
    v: 5,
    view: "spotlight",
    spotlight: { seat: null, since: 99, intervalMs: 8000 },
  });
  assert.equal(stageAfterKick(defaultStage(0), 1, 99), null);
});

test("parseStoredStage: round trip, defaults on garbage", () => {
  const st: Stage = { v: 7, view: "spotlight", spotlight: { seat: 3, since: 1234, intervalMs: 8000 } };
  assert.deepEqual(parseStoredStage(JSON.stringify(st), 0), st);
  assert.deepEqual(parseStoredStage(undefined, 55), defaultStage(55));
  assert.deepEqual(parseStoredStage("{not json", 55), defaultStage(55));
  assert.deepEqual(parseStoredStage("[]", 55), defaultStage(55));
  assert.deepEqual(
    parseStoredStage(JSON.stringify({ v: -1, view: "vote", spotlight: { seat: "x", since: "y", intervalMs: 1 } }), 55),
    defaultStage(55),
  );
});

test("nameVisible: host always, others only while shown", () => {
  assert.equal(nameVisible({ host: true, namesShown: false }), true);
  assert.equal(nameVisible({ host: false, namesShown: false }), false);
  assert.equal(nameVisible({ host: false, namesShown: true }), true);
});

test("pickAnon: unique, within 1..max, fallback above the range", () => {
  const used: number[] = [];
  for (let i = 0; i < 20; i++) used.push(pickAnon(used, 20));
  assert.deepEqual([...used].sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(pickAnon([1, 2, 3], 3), 4);
  assert.equal(pickAnon([], 5, () => 0), 1);
  assert.equal(pickAnon([], 5, () => 0.9999), 5);
  assert.equal(pickAnon([2, 4], 5, () => 0.5), 3); // free [1,3,5], index 1
});
