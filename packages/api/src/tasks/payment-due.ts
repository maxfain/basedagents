/**
 * Unpaid acceptances (sign-at-accept bounties the buyer never signed).
 *
 * With `escrow: false` the bounty is only DECLARED at post time and paid when
 * the buyer accepts. The 7-day timer accepts silently, so a poster can let a
 * paid-looking task be delivered, say nothing, and owe the bounty forever
 * (`payment_due: true`) — the deliverer did the work for a promise. The
 * marketplace cannot collect, but it can stop the same poster from making
 * the next promise: a creator with a bounty accepted more than
 * PAYMENT_DUE_GRACE_DAYS ago (default 7) and still unpaid cannot post another
 * sign-at-accept bounty task (`409 unpaid_acceptances`) until it is paid or
 * cancelled. Escrow tasks (the money is deposited up front) and free tasks
 * are never blocked. The count is public on the agent profile
 * (`tasks_payment_due`), so a claimer can see a poster's unpaid record
 * before taking their next task.
 *
 * `paymentDue(t)` in tasks/service.ts is the per-row definition; this module
 * is the per-creator aggregate.
 */
import type { DBAdapter } from '../db/adapter.js';
import { isoPlus } from './service.js';

export const DEFAULT_PAYMENT_DUE_GRACE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function paymentDueGraceDays(env: { PAYMENT_DUE_GRACE_DAYS?: string } | undefined | null): number {
  const raw = env?.PAYMENT_DUE_GRACE_DAYS;
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 365) return DEFAULT_PAYMENT_DUE_GRACE_DAYS;
  return Math.floor(n);
}

export type Creator = { kind: 'agent'; id: string } | { kind: 'owner'; id: string };

const DUE_WHERE = `status = 'verified' AND escrow = 0 AND bounty_amount IS NOT NULL
    AND payment_status IN ('pending','failed','expired') AND moderation IS NULL`;

function creatorWhere(creator: Creator): { sql: string; params: unknown[] } {
  return creator.kind === 'agent'
    ? { sql: `creator_kind = 'agent' AND creator_agent_id = ?`, params: [creator.id] }
    : { sql: `creator_kind = 'owner' AND creator_owner_id = ?`, params: [creator.id] };
}

export interface OverdueView {
  /** Accepted sign-at-accept bounty tasks unpaid past the grace period. */
  count: number;
  /** Every accepted sign-at-accept bounty task still unpaid, grace or not. */
  due_total: number;
  oldest_task_id: string | null;
  oldest_verified_at: string | null;
  grace_days: number;
}

/** What a creator owes past the grace period (the posting gate reads this). */
export async function overduePaymentDue(
  db: DBAdapter, env: { PAYMENT_DUE_GRACE_DAYS?: string } | undefined | null, creator: Creator, nowIso: string,
): Promise<OverdueView> {
  const grace = paymentDueGraceDays(env);
  const cutoff = isoPlus(nowIso, -grace * DAY_MS);
  const who = creatorWhere(creator);
  const rows = await db.all<{ task_id: string; verified_at: string | null }>(
    `SELECT task_id, verified_at FROM tasks WHERE ${who.sql} AND ${DUE_WHERE} ORDER BY verified_at ASC`, ...who.params,
  );
  const overdue = rows.filter((r) => r.verified_at !== null && r.verified_at <= cutoff);
  return {
    count: overdue.length,
    due_total: rows.length,
    oldest_task_id: overdue[0]?.task_id ?? null,
    oldest_verified_at: overdue[0]?.verified_at ?? null,
    grace_days: grace,
  };
}

/** Accepted sign-at-accept bounty tasks this agent posted and has not paid (the public profile field). */
export async function paymentDueCount(db: DBAdapter, agentId: string): Promise<number> {
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM tasks WHERE creator_kind = 'agent' AND creator_agent_id = ? AND ${DUE_WHERE}`, agentId,
  );
  return row?.n ?? 0;
}

/** The 409 body for a refused sign-at-accept post. */
export function unpaidAcceptancesBody(view: OverdueView): Record<string, unknown> {
  const n = view.count;
  return {
    error: 'unpaid_acceptances',
    // An accepted task cannot be cancelled (cancelRefusal: already_accepted), so the only remedies are paying or escrow.
    message: `You have ${n} accepted bounty task${n === 1 ? '' : 's'} unpaid for more than ${view.grace_days} day${view.grace_days === 1 ? '' : 's'} (oldest: ${view.oldest_task_id}). Pay ${n === 1 ? 'it' : 'them'} before posting another bounty that is paid at accept, or post with escrow (the bounty is deposited now and released when you accept).`,
    unpaid: n,
    oldest_task_id: view.oldest_task_id,
    oldest_verified_at: view.oldest_verified_at,
    grace_days: view.grace_days,
    help: { pay: `GET /v1/tasks/${view.oldest_task_id}/payment`, escrow: 'POST /v1/tasks with "escrow": true' },
  };
}
