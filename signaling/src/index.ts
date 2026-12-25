// Worker entry: route room WebSockets to per-room Durable Objects, and serve
// ICE configuration (STUN, plus Cloudflare TURN when configured by secrets).

import type { Room } from "./room.ts";
import type { CollabRoom } from "./collab-room.ts";
import type { CompetitionRoom } from "./competition-room.ts";
import type { CompetitionQuota } from "./competition-quota.ts";
import {
  DEFAULT_DAILY_CREATES,
  DEFAULT_MAX_ACTIVE,
  INTERNAL_CREATE_HEADER,
  MAX_CREATE_BODY,
  limiterKey,
  normaliseRoomId,
  parseLimit,
  validateCreate,
} from "./competition-logic.ts";
import { parseTotpSeeds, verifyTotp } from "./totp.ts";
import {
  DEFAULT_ALLOWED_ORIGINS,
  getAllowedOrigins as getOrigins,
  isAllowedOrigin as checkOrigin,
  corsHeaders,
} from "./cors.ts";
import {
  extractAuthToken,
  isMemberGatedRoom,
  verifyPocketBaseMemberToken,
} from "./member-auth.ts";

export { Room } from "./room.ts";
export { CollabRoom } from "./collab-room.ts";
export { CompetitionRoom } from "./competition-room.ts";
export { CompetitionQuota } from "./competition-quota.ts";
export { DEFAULT_ALLOWED_ORIGINS, corsHeaders };

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  COLLAB_ROOMS: DurableObjectNamespace<CollabRoom>;
  COMPETITIONS: DurableObjectNamespace<CompetitionRoom>;
  COMPETITION_QUOTA: DurableObjectNamespace<CompetitionQuota>;
  // Per-IP edge limits (Workers Rate Limiting); skipped when absent.
  COMPETITION_CREATE_LIMITER?: RateLimit;
  COMPETITION_WS_LIMITER?: RateLimit;
  // Global create caps (only without TOTP seeds); defaults 30 / 10.
  COMPETITION_DAILY_CREATES?: string;
  COMPETITION_MAX_ACTIVE?: string;
  // Organizer gate: comma-separated `label:BASE32SEED` (secret). Unset → open.
  COMPETITION_TOTP_SEEDS?: string;
  COLLAB_ENABLED?: string;
  // Optional Cloudflare Realtime TURN credentials (set via `wrangler secret`).
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
  // Optional comma- or whitespace-separated list of additional allowed origins.
  ALLOWED_ORIGINS?: string;
  // Test override of how long a broadcaster may go without its keep-alive
  // before a `takeover=1` broadcaster may replace it (ms; default 25000).
  BROADCASTER_STALE_MS?: string;
  // Optional PocketBase URL (e.g. `https://data.palikkaharrastajat.fi`) to
  // enforce server-verified member auth on `MEMBER_GATED_ROOMS` (default `KERHOTILA`).
  POCKETBASE_URL?: string;
  MEMBER_GATED_ROOMS?: string;
}

// Minimal ICE-server shape (the DOM RTCIceServer type is unavailable in the
// Workers runtime); the browser consumes it as an RTCIceServer.
interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_STUN_SERVERS: IceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

export function getAllowedOrigins(env: Env): Set<string> {
  return getOrigins(env.ALLOWED_ORIGINS);
}

export function isAllowedOrigin(origin: string | null, env: Env): boolean {
  return checkOrigin(origin, env.ALLOWED_ORIGINS);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (!isAllowedOrigin(origin, env)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin),
      });
    }

    const url = new URL(request.url);

    if (url.pathname === "/turn-credentials") {
      if (!isAllowedOrigin(origin, env)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      if (request.method !== "GET") {
        const headers: Record<string, string> = {
          Allow: "GET, OPTIONS",
          Vary: "Origin",
        };
        if (origin) {
          headers["Access-Control-Allow-Origin"] = origin;
        }
        return new Response("Method not allowed", {
          status: 405,
          headers,
        });
      }
      return turnCredentials(env, origin);
    }

    // Collab room creation: POST /collab/create
    if (url.pathname === "/collab/create") {
      if (!isAllowedOrigin(origin, env)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      if (env.COLLAB_ENABLED === "false") {
        return jsonErrorResponse(
          "Collaboration service is currently disabled (COLLAB_ENABLED=false)",
          503,
          origin,
        );
      }
      if (request.method !== "POST") {
        const headers: Record<string, string> = {
          Allow: "POST, OPTIONS",
          Vary: "Origin",
        };
        if (origin) {
          headers["Access-Control-Allow-Origin"] = origin;
        }
        return new Response("Method not allowed", { status: 405, headers });
      }

      let payload: unknown;
      try {
        payload = await request.json();
      } catch {
        return jsonErrorResponse("Invalid JSON body", 400, origin);
      }

      if (!isRecord(payload)) {
        return jsonErrorResponse("Body must be an object", 400, origin);
      }

      const { roomId, token, initialMarkdown } = payload;
      if (
        typeof roomId !== "string" ||
        !/^[A-Za-z0-9]{4,16}$/.test(roomId) ||
        roomId.toUpperCase() === "CREATE"
      ) {
        return jsonErrorResponse(
          "roomId must be alphanumeric (4-16 characters)",
          400,
          origin,
        );
      }
      if (typeof token !== "string" || token.length < 16) {
        return jsonErrorResponse(
          "token must be a string with at least 16 characters",
          400,
          origin,
        );
      }
      if (initialMarkdown !== undefined && typeof initialMarkdown !== "string") {
        return jsonErrorResponse("initialMarkdown must be a string", 400, origin);
      }
      const initialText = typeof initialMarkdown === "string" ? initialMarkdown : "";
      if (new TextEncoder().encode(initialText).byteLength > 512 * 1024) {
        return jsonErrorResponse("initialMarkdown exceeds 512 KB limit", 400, origin);
      }

      const id = env.COLLAB_ROOMS.idFromName(roomId.toUpperCase());
      const doRequest = new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: JSON.stringify({
          roomId,
          token,
          initialMarkdown: initialText,
        }),
      });
      const response = await env.COLLAB_ROOMS.get(id).fetch(doRequest);
      return ensureCors(response, origin);
    }

    // Collab WebSocket upgrade: GET /collab/:roomId
    const collabMatch = url.pathname.match(/^\/collab\/([A-Za-z0-9]{4,16})$/);
    if (collabMatch) {
      if (!isAllowedOrigin(origin, env)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      if (env.COLLAB_ENABLED === "false") {
        return jsonErrorResponse(
          "Collaboration service is currently disabled (COLLAB_ENABLED=false)",
          503,
          origin,
        );
      }
      const id = env.COLLAB_ROOMS.idFromName(collabMatch[1].toUpperCase());
      return env.COLLAB_ROOMS.get(id).fetch(request);
    }

    // Competition creation: POST /competition/create (before the WS route).
    if (url.pathname === "/competition/create") {
      if (!isAllowedOrigin(origin, env)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      if (request.method !== "POST") {
        const headers: Record<string, string> = {
          Allow: "POST, OPTIONS",
          Vary: "Origin",
        };
        if (origin) {
          headers["Access-Control-Allow-Origin"] = origin;
        }
        return new Response("Method not allowed", { status: 405, headers });
      }
      return createCompetition(request, env, origin);
    }

    // Competition WebSocket: GET /competition/:roomId
    const competition = url.pathname.match(/^\/competition\/([A-Za-z0-9]{4,16})$/);
    if (competition) {
      if (!isAllowedOrigin(origin, env)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      const roomId = normaliseRoomId(competition[1]);
      if (!roomId) {
        return new Response("Not found", { status: 404 });
      }
      // Only WebSocket upgrades go to the room from here. Creation goes
      // through POST /competition/create (TOTP, quotas, limits); forwarding
      // any other method would let a POST create a room past those gates.
      if (request.method !== "GET") {
        const headers: Record<string, string> = { Allow: "GET", Vary: "Origin" };
        if (origin) headers["Access-Control-Allow-Origin"] = origin;
        return new Response("Method not allowed", { status: 405, headers });
      }
      if (
        env.COMPETITION_WS_LIMITER &&
        !(await env.COMPETITION_WS_LIMITER.limit({ key: clientIp(request) })).success
      ) {
        return competitionError("Too many connections", "rate_limited", 429, origin);
      }
      const id = env.COMPETITIONS.idFromName(roomId);
      return env.COMPETITIONS.get(id).fetch(request);
    }

    const room = url.pathname.match(/^\/room\/([A-Za-z0-9]{4,12})$/);
    if (room) {
      if (!isAllowedOrigin(origin, env)) {
        return new Response("Forbidden origin", { status: 403 });
      }
      const roomId = room[1].toUpperCase();
      const id = env.ROOMS.idFromName(roomId);
      if (isMemberGatedRoom(roomId, env.POCKETBASE_URL, env.MEMBER_GATED_ROOMS)) {
        const role = url.searchParams.get("role") === "broadcaster" ? "broadcaster" : "viewer";
        const token = extractAuthToken(request);
        const verification = token
          ? await verifyPocketBaseMemberToken(token, env.POCKETBASE_URL!)
          : { verified: false, reason: "missing-token" };
        if (role === "broadcaster" && !verification.verified) {
          return jsonErrorResponse(
            "Member authentication required to host this room",
            403,
            origin,
          );
        }
        const headers = new Headers(request.headers);
        headers.set("X-Club-Member-Gated", "1");
        headers.set("X-Club-Verified-Member", verification.verified ? "1" : "0");
        if (verification.verified && verification.userId) {
          headers.set("X-Club-Member-Id", verification.userId);
        } else {
          headers.delete("X-Club-Member-Id");
        }
        return env.ROOMS.get(id).fetch(new Request(request, { headers }));
      }
      return env.ROOMS.get(id).fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};

function competitionError(
  error: string,
  code: string,
  status: number,
  origin: string | null,
): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Vary: "Origin",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return new Response(JSON.stringify({ error, code }), { status, headers });
}

/** Per-IP limiter key: the client IP, IPv6 truncated to its /64. */
function clientIp(request: Request): string {
  return limiterKey(request.headers.get("CF-Connecting-IP"));
}

async function createCompetition(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const seeds = parseTotpSeeds(env.COMPETITION_TOTP_SEEDS);
  if (!seeds.ok) {
    console.error(`COMPETITION_TOTP_SEEDS is malformed: ${seeds.error}`);
    return competitionError("Server misconfigured", "server_misconfigured", 500, origin);
  }
  const gated = seeds.seeds.length > 0;
  const ip = clientIp(request);

  // Per-IP create limit, with or without TOTP (§17 Q2); the global quota
  // below applies only without TOTP (§15).
  if (
    env.COMPETITION_CREATE_LIMITER &&
    !(await env.COMPETITION_CREATE_LIMITER.limit({ key: ip })).success
  ) {
    return competitionError("Too many requests", "rate_limited", 429, origin);
  }

  const declared = Number(request.headers.get("Content-Length") ?? "0");
  if (declared > MAX_CREATE_BODY) {
    return competitionError("Body exceeds 48 KB", "bad_request", 400, origin);
  }
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_CREATE_BODY) {
    return competitionError("Body exceeds 48 KB", "bad_request", 400, origin);
  }
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return competitionError("Invalid JSON body", "bad_request", 400, origin);
  }
  const now = Date.now();
  const result = validateCreate(body, now);
  if (!result.ok) {
    return competitionError(result.error, result.code, 400, origin);
  }
  const v = result.value;
  const quota = env.COMPETITION_QUOTA.get(env.COMPETITION_QUOTA.idFromName("global"));

  let createdBy: string | null = null;
  let reservedFresh = false;
  if (gated) {
    const totp = (body as Record<string, unknown>).totp;
    if (totp === undefined || totp === null || totp === "") {
      if (await quota.totpBlocked(ip, now)) {
        return competitionError("Too many failed codes, try again later", "rate_limited", 429, origin);
      }
      return competitionError("Verification code required", "totp_required", 403, origin);
    }
    // One synchronous check-and-charge (CR-1): parallel requests from one IP
    // can't all pass; a correct code is refunded below.
    const attempt = await quota.totpAttempt(ip, now);
    if (!attempt.ok) {
      return competitionError("Too many failed codes, try again later", "rate_limited", 429, origin);
    }
    createdBy = typeof totp === "string" ? await verifyTotp(seeds.seeds, totp, now) : null;
    if (createdBy === null) {
      return competitionError("Invalid verification code", "totp_invalid", 403, origin);
    }
    await quota.totpRefund(ip, attempt.at);
  } else {
    const reserved = await quota.reserve(
      v.roomId,
      v.settings.endAt,
      now,
      parseLimit(env.COMPETITION_DAILY_CREATES, DEFAULT_DAILY_CREATES),
      parseLimit(env.COMPETITION_MAX_ACTIVE, DEFAULT_MAX_ACTIVE),
    );
    if (!reserved.ok) {
      return competitionError(reserved.error, reserved.code, 429, origin);
    }
    reservedFresh = reserved.fresh;
  }

  const headers = new Headers({ "Content-Type": "application/json", [INTERNAL_CREATE_HEADER]: "1" });
  if (origin) headers.set("Origin", origin);
  const doRequest = new Request(request.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      roomId: v.roomId,
      hostKey: v.hostKey,
      settings: {
        maxParticipants: v.settings.maxParticipants,
        startAt: v.settings.startAt,
        buildMinutes: v.settings.buildMinutes,
        namesShown: v.settings.namesShown,
      },
      starter: v.starter,
      createdBy,
    }),
  });
  const id = env.COMPETITIONS.idFromName(v.roomId);
  const response = await env.COMPETITIONS.get(id).fetch(doRequest);
  if (reservedFresh && response.status !== 201) {
    await quota.release(v.roomId);
  }
  return ensureCors(response, origin);
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function jsonErrorResponse(
  error: string,
  status: number,
  origin: string | null,
): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Vary: "Origin",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return new Response(JSON.stringify({ error }), { status, headers });
}

function ensureCors(response: Response, origin: string | null): Response {
  if (origin && !response.headers.has("Access-Control-Allow-Origin")) {
    const headers = new Headers(response.headers);
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
  return response;
}

function isBlockedPort(url: string): boolean {
  // Browsers block port 53 for security reasons (DNS port), which causes WebRTC allocation timeouts.
  return /:53(?:\?|$)/.test(url);
}

function filterBlockedPorts(server: IceServer): IceServer | null {
  if (Array.isArray(server.urls)) {
    const urls = server.urls.filter((u) => !isBlockedPort(u));
    if (urls.length === 0) return null;
    return { ...server, urls };
  } else if (typeof server.urls === "string") {
    if (isBlockedPort(server.urls)) return null;
    return server;
  }
  return server;
}

async function turnCredentials(
  env: Env,
  origin: string | null,
): Promise<Response> {
  const iceServers: IceServer[] = [...DEFAULT_STUN_SERVERS];
  let turnSuccess = false;
  let turnStatus = "missing-secrets";

  if (!env.TURN_KEY_ID && !env.TURN_API_TOKEN) {
    turnStatus = "missing-secrets";
  } else if (!env.TURN_KEY_ID) {
    turnStatus = "missing-key-id";
  } else if (!env.TURN_API_TOKEN) {
    turnStatus = "missing-api-token";
  } else {
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.TURN_API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ ttl: 86400 }),
        },
      );
      if (res.ok) {
        const data = (await res.json()) as { iceServers?: IceServer[] };
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          const filtered: IceServer[] = [];
          for (const s of data.iceServers) {
            const cleaned = filterBlockedPorts(s);
            if (cleaned) filtered.push(cleaned);
          }
          if (filtered.length > 0) {
            iceServers.push(...filtered);
            turnSuccess = true;
            turnStatus = "success";
          } else {
            turnStatus = "cf-all-ports-filtered";
            console.warn("Cloudflare TURN response: all returned servers had blocked ports");
          }
        } else {
          turnStatus = "cf-empty-credentials";
          console.warn("Cloudflare TURN response did not contain an iceServers array or was empty", data);
        }
      } else {
        turnStatus = `cf-error-${res.status}`;
        const errorText = await res.text().catch(() => "");
        console.error(
          `Cloudflare TURN credential request failed (${res.status} ${res.statusText}):`,
          errorText,
        );
      }
    } catch (error) {
      turnStatus = "cf-fetch-error";
      console.error("Cloudflare TURN credential request threw an error:", error);
    }
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": turnSuccess ? "public, max-age=3600" : "no-store",
    "X-Turn-Status": turnStatus,
    Vary: "Origin",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return new Response(JSON.stringify({ iceServers }), {
    headers,
  });
}
