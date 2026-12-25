// PocketBase member token verification for member-gated WebRTC rooms
// (e.g., `KERHOTILA` for Kerhotila / brick-club).
//
// When `POCKETBASE_URL` is configured on the Worker, rooms listed in
// `MEMBER_GATED_ROOMS` (default: `KERHOTILA`) enforce member authentication:
//   - `role=broadcaster` requires a valid PocketBase `users` auth token.
//   - `role=viewer` may join anonymously (`verifiedMember: false`) or with a
//     valid PocketBase token (`verifiedMember: true`), which the Room Durable
//     Object forwards to the host on `viewer_join` so moderation and host
//     handoff cannot be spoofed by untrusted peers.

export const DEFAULT_MEMBER_GATED_ROOMS: readonly string[] = ["KERHOTILA"];

const VERIFY_CACHE_TTL_MS = 60_000;
const VERIFY_TIMEOUT_MS = 4_000;
const MAX_CACHE_ENTRIES = 128;
const MAX_TOKEN_LENGTH = 4096;

export interface VerifiedMemberResult {
  verified: boolean;
  userId?: string;
  name?: string;
  reason?: string;
}

interface CacheEntry {
  result: VerifiedMemberResult;
  expiresAt: number;
}

const verificationCache = new Map<string, CacheEntry>();

export function parseMemberGatedRooms(rawVar?: string): Set<string> {
  const rooms = new Set<string>();
  if (rawVar && rawVar.trim().length > 0) {
    for (const part of rawVar.split(/[\s,]+/)) {
      const clean = part.trim().toUpperCase();
      if (clean) rooms.add(clean);
    }
    return rooms;
  }
  for (const room of DEFAULT_MEMBER_GATED_ROOMS) {
    rooms.add(room);
  }
  return rooms;
}

export function isMemberGatedRoom(
  roomId: string,
  pocketBaseUrl?: string,
  memberGatedRoomsVar?: string,
): boolean {
  if (!pocketBaseUrl || !pocketBaseUrl.trim()) return false;
  const cleanRoom = String(roomId ?? "").trim().toUpperCase();
  if (!cleanRoom) return false;
  return parseMemberGatedRooms(memberGatedRoomsVar).has(cleanRoom);
}

/**
 * Extract a PocketBase token from `Authorization: Bearer <token>` or `?authToken=<token>`.
 */
export function extractAuthToken(request: Request): string {
  const authHeader = request.headers.get("Authorization") ?? "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0 && token.length <= MAX_TOKEN_LENGTH) return token;
  }
  try {
    const url = new URL(request.url);
    const param = (url.searchParams.get("authToken") ?? "").trim();
    if (param.length > 0 && param.length <= MAX_TOKEN_LENGTH) return param;
  } catch {
    // ignore malformed URL
  }
  return "";
}

/**
 * Basic structural check for a PocketBase JWT (`header.payload.signature`) and
 * non-expired `exp` claim so malformed or expired tokens fail fast without
 * making an upstream PocketBase request.
 */
export function hasPlausibleJwtShape(token: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!token || token.length > MAX_TOKEN_LENGTH) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return false;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = atob(padded);
    const payload = JSON.parse(decoded) as Record<string, unknown>;
    if (typeof payload.exp === "number" && payload.exp <= nowSec) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function cacheKeyForToken(pbUrl: string, token: string): Promise<string> {
  const data = new TextEncoder().encode(`${pbUrl}|${token}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function clearMemberAuthCache(): void {
  verificationCache.clear();
}

/**
 * Verify a PocketBase `users` auth token against `${pocketBaseUrl}/api/collections/users/auth-refresh`.
 */
export async function verifyPocketBaseMemberToken(
  token: string,
  pocketBaseUrl: string,
  options: {
    fetchFn?: typeof fetch;
    nowMs?: () => number;
    cacheTtlMs?: number;
  } = {},
): Promise<VerifiedMemberResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const nowMs = options.nowMs ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? VERIFY_CACHE_TTL_MS;

  const baseUrl = String(pocketBaseUrl ?? "").trim().replace(/\/+$/, "");
  if (!baseUrl) return { verified: false, reason: "no-pocketbase-url" };
  if (!token) return { verified: false, reason: "missing-token" };
  if (!hasPlausibleJwtShape(token, Math.floor(nowMs() / 1000))) {
    return { verified: false, reason: "invalid-token-format" };
  }

  const key = await cacheKeyForToken(baseUrl, token);
  const now = nowMs();
  const cached = verificationCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.result;
  }
  if (cached) {
    verificationCache.delete(key);
  }

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS) : null;
  try {
    const res = await fetchFn(`${baseUrl}/api/collections/users/auth-refresh`, {
      method: "POST",
      headers: {
        Authorization: token,
        Accept: "application/json",
      },
      signal: controller?.signal,
    });
    if (!res.ok) {
      return { verified: false, reason: `http-${res.status}` };
    }
    const body = (await res.json()) as {
      record?: { id?: unknown; name?: unknown; collectionName?: unknown };
    };
    const userId = typeof body?.record?.id === "string" ? body.record.id.trim() : "";
    if (!userId) {
      return { verified: false, reason: "missing-user-id" };
    }
    const name = typeof body?.record?.name === "string" ? body.record.name.trim() : "";
    const result: VerifiedMemberResult = { verified: true, userId, name };
    if (verificationCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = verificationCache.keys().next().value;
      if (oldest !== undefined) verificationCache.delete(oldest);
    }
    verificationCache.set(key, { result, expiresAt: now + cacheTtlMs });
    return result;
  } catch {
    return { verified: false, reason: "verify-network-error" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
