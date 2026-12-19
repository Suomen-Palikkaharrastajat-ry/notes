// Global singleton (`idFromName("global")`) guarding competition creation
// (brick-play docs/plans/competition-mode.md §13–§14): at most N creations per
// UTC day and M active competitions (created, not yet past endAt), plus the
// exact per-IP failed-TOTP lockout. Called over DO RPC by the Worker and by
// CompetitionRoom (when start_now/end_now move endAt). IPs are stored only as
// SHA-256 hashes and expire after an hour.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index.ts";
import {
  TOTP_FAILURE_WINDOW_MS,
  TOTP_GLOBAL_WARN,
  TOTP_MAX_FAILURES,
  decideQuota,
  utcDayStart,
} from "./competition-logic.ts";

/** `fresh: false` → the id already holds a reservation (the create will 409); don't release it. */
export type ReserveResult = { ok: true; fresh: boolean } | { ok: false; code: "quota_exceeded"; error: string };

export class CompetitionQuota extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS creates (
        room_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        end_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS totp_failures (ip_hash TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS totp_failures_ip ON totp_failures (ip_hash, at);
    `);
  }

  private count(query: string, ...args: (string | number)[]): number {
    const row = this.ctx.storage.sql.exec<{ n: number }>(query, ...args).toArray()[0];
    return row ? Number(row.n) : 0;
  }

  /** Reserve a creation slot for `roomId` (released again if the create fails). */
  reserve(roomId: string, endAt: number, now: number, dailyLimit: number, maxActive: number): ReserveResult {
    const day = utcDayStart(now);
    // Forget rows that no longer count for either limit.
    this.ctx.storage.sql.exec("DELETE FROM creates WHERE created_at < ? AND end_at <= ?", day, now);
    if (this.count("SELECT COUNT(*) AS n FROM creates WHERE room_id = ?", roomId) > 0) {
      return { ok: true, fresh: false };
    }
    const decision = decideQuota({
      createsToday: this.count("SELECT COUNT(*) AS n FROM creates WHERE created_at >= ?", day),
      active: this.count("SELECT COUNT(*) AS n FROM creates WHERE end_at > ?", now),
      dailyLimit,
      maxActive,
    });
    if (!decision.ok) return decision;
    this.ctx.storage.sql.exec(
      "INSERT INTO creates (room_id, created_at, end_at) VALUES (?, ?, ?)",
      roomId,
      now,
      endAt,
    );
    return { ok: true, fresh: true };
  }

  release(roomId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM creates WHERE room_id = ?", roomId);
  }

  /** start_now / end_now moved the competition's end. */
  setEnd(roomId: string, endAt: number): void {
    this.ctx.storage.sql.exec("UPDATE creates SET end_at = ? WHERE room_id = ?", endAt, roomId);
  }

  /** Whether this IP has ≥ TOTP_MAX_FAILURES failed codes in the last hour. */
  totpBlocked(ipHash: string, now: number): boolean {
    this.ctx.storage.sql.exec("DELETE FROM totp_failures WHERE at <= ?", now - TOTP_FAILURE_WINDOW_MS);
    return (
      this.count(
        "SELECT COUNT(*) AS n FROM totp_failures WHERE ip_hash = ? AND at > ?",
        ipHash,
        now - TOTP_FAILURE_WINDOW_MS,
      ) >= TOTP_MAX_FAILURES
    );
  }

  totpFailed(ipHash: string, now: number): void {
    this.ctx.storage.sql.exec("INSERT INTO totp_failures (ip_hash, at) VALUES (?, ?)", ipHash, now);
    const global = this.count(
      "SELECT COUNT(*) AS n FROM totp_failures WHERE at > ?",
      now - TOTP_FAILURE_WINDOW_MS,
    );
    if (global > TOTP_GLOBAL_WARN) {
      console.warn(`competition TOTP: ${global} failed codes in the last hour (all IPs)`);
    }
  }
}
