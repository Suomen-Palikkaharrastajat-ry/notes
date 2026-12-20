// Global singleton (`idFromName("global")`) guarding competition creation
// (brick-play docs/plans/competition-mode.md §13–§14): at most N creations per
// UTC day and M active competitions (created, not yet past endAt), plus the
// per-IP failed-TOTP lockout. Called over DO RPC by the Worker and by
// CompetitionRoom (when start_now/end_now/extend move endAt). The lockout lives in
// memory only (no SQLite writes a spray could burn; lost on eviction): each
// `totpAttempt` checks and pre-charges in one synchronous call — DO RPC calls
// run one at a time — and a correct code is refunded with `totpRefund`.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./index.ts";
import {
  AttemptLedger,
  TOTP_GLOBAL_WARN,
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

  /** start_now / end_now / extend moved the competition's end. */
  setEnd(roomId: string, endAt: number): void {
    this.ctx.storage.sql.exec("UPDATE creates SET end_at = ? WHERE room_id = ?", endAt, roomId);
  }

  /** Whether this IP has ≥ TOTP_MAX_FAILURES failed codes in the last hour. */
  private readonly totp = new AttemptLedger();
  private lastWarnAt = 0;

  /** Read-only: whether this key is locked out (used when no code was sent). */
  totpBlocked(key: string, now: number): boolean {
    return this.totp.blocked(key, now);
  }

  /** Check and pre-charge one TOTP attempt for `key` (an IP or IPv6 /64). */
  totpAttempt(key: string, now: number): { ok: true; at: number } | { ok: false } {
    const result = this.totp.attempt(key, now);
    const global = this.totp.globalCount(now);
    if (global > TOTP_GLOBAL_WARN && now - this.lastWarnAt > 10 * 60 * 1000) {
      this.lastWarnAt = now;
      console.warn(`competition TOTP: ${global} failed codes in the last hour (all IPs)`);
    }
    return result;
  }

  /** The code was correct: return the pre-charged attempt. */
  totpRefund(key: string, at: number): void {
    this.totp.refund(key, at);
  }
}
