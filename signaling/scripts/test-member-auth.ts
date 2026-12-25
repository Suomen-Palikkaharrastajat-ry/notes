import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clearMemberAuthCache,
  extractAuthToken,
  hasPlausibleJwtShape,
  isMemberGatedRoom,
  parseMemberGatedRooms,
  verifyPocketBaseMemberToken,
} from "../src/member-auth.ts";

function makeFakeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.fakesig`;
}

test("parseMemberGatedRooms defaults to KERHOTILA and parses custom lists", () => {
  assert.deepEqual([...parseMemberGatedRooms(undefined)], ["KERHOTILA"]);
  assert.deepEqual([...parseMemberGatedRooms("kerhotila, vip1")], ["KERHOTILA", "VIP1"]);
});

test("isMemberGatedRoom activates only when POCKETBASE_URL is configured", () => {
  assert.equal(isMemberGatedRoom("KERHOTILA", undefined), false);
  assert.equal(isMemberGatedRoom("KERHOTILA", ""), false);
  assert.equal(isMemberGatedRoom("kerhotila", "https://data.palikkaharrastajat.fi"), true);
  assert.equal(isMemberGatedRoom("OTHER123", "https://data.palikkaharrastajat.fi"), false);
});

test("extractAuthToken reads Authorization header and ?authToken query param", () => {
  const fromHeader = new Request("https://worker.example/room/KERHOTILA?role=broadcaster", {
    headers: { Authorization: "Bearer header-token" },
  });
  assert.equal(extractAuthToken(fromHeader), "header-token");

  const fromQuery = new Request(
    "https://worker.example/room/KERHOTILA?role=viewer&authToken=query-token",
  );
  assert.equal(extractAuthToken(fromQuery), "query-token");

  const missing = new Request("https://worker.example/room/KERHOTILA?role=viewer");
  assert.equal(extractAuthToken(missing), "");
});

test("hasPlausibleJwtShape validates structure and exp claim", () => {
  const nowSec = 1_800_000_000;
  const valid = makeFakeJwt({ id: "u1", exp: nowSec + 3600 });
  const expired = makeFakeJwt({ id: "u1", exp: nowSec - 10 });
  assert.equal(hasPlausibleJwtShape(valid, nowSec), true);
  assert.equal(hasPlausibleJwtShape(expired, nowSec), false);
  assert.equal(hasPlausibleJwtShape("not-a-jwt", nowSec), false);
});

test("verifyPocketBaseMemberToken validates via PocketBase auth-refresh and caches results", async () => {
  clearMemberAuthCache();
  let calls = 0;
  const now = 1_800_000_000_000;
  const token = makeFakeJwt({ id: "user123", exp: Math.floor(now / 1000) + 3600 });

  const fetchFn: typeof fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), "https://data.palikkaharrastajat.fi/api/collections/users/auth-refresh");
    assert.equal((init?.headers as Record<string, string>).Authorization, token);
    return new Response(
      JSON.stringify({ token, record: { id: "user123", name: "Matti" } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const first = await verifyPocketBaseMemberToken(token, "https://data.palikkaharrastajat.fi/", {
    fetchFn,
    nowMs: () => now,
  });
  assert.deepEqual(first, { verified: true, userId: "user123", name: "Matti" });
  assert.equal(calls, 1);

  // Cached hit should not call upstream again
  const second = await verifyPocketBaseMemberToken(token, "https://data.palikkaharrastajat.fi", {
    fetchFn,
    nowMs: () => now + 5_000,
  });
  assert.deepEqual(second, { verified: true, userId: "user123", name: "Matti" });
  assert.equal(calls, 1);
});

test("verifyPocketBaseMemberToken rejects HTTP 401 and malformed tokens without calling fetch", async () => {
  clearMemberAuthCache();
  let calls = 0;
  const fetchFn: typeof fetch = async () => {
    calls++;
    return new Response("Unauthorized", { status: 401 });
  };

  const badFormat = await verifyPocketBaseMemberToken(
    "bad-token",
    "https://data.palikkaharrastajat.fi",
    { fetchFn },
  );
  assert.equal(badFormat.verified, false);
  assert.equal(calls, 0);

  const rejected = await verifyPocketBaseMemberToken(
    makeFakeJwt({ id: "u2", exp: Math.floor(Date.now() / 1000) + 3600 }),
    "https://data.palikkaharrastajat.fi",
    { fetchFn },
  );
  assert.equal(rejected.verified, false);
  assert.equal(rejected.reason, "http-401");
  assert.equal(calls, 1);
});
