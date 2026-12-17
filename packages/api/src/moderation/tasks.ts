/**
 * Task moderation (migration 0053) — the board's visible/held/removed model,
 * for tasks. Shared by every operator surface: the owner-session console
 * routes (control/admin.ts), the ADMIN_SECRET bearer routes (routes/admin.ts),
 * the agent report endpoint (routes/tasks.ts) and post-time screening
 * (moderation/screening.ts, applied by the three creation paths).
 *
 *   NULL      visible — the ordinary task.
 *   held      hidden from every public read (list, detail, receipts, payment)
 *             and FROZEN: every lifecycle gate in tasks/service.ts carries
 *             `moderation IS NULL`, so no party action and no cron timer
 *             (auto-accept, claim expiry, open expiry) fires. On release the
 *             timers are shifted forward by the time spent on hold, so a hold
 *             never eats a claimer's delivery window or a buyer's review
 *             window. Money already moving (a deposit settling in, an escrow
 *             payout or refund) keeps moving: holds never strand funds.
 *   removed   taken down for good. A task still in flight is cancelled with
 *             the cancel money path (a funded escrow deposit is refunded to
 *             the wallet that paid; a declared bounty is voided; a deposit
 *             still settling in blocks the removal until it resolves). An
 *             accepted task keeps `verified` but counts for nothing: the
 *             reputation calculator and the claim budget skip moderated rows.
 *
 * Decisions are one conditional UPDATE each (CONTROL_PLANE.md "single atomic
 * conditional writes"); the parties are told through their inbox
 * (task.held / task.released / task.removed) and, for a human poster, by
 * email (best-effort). PROPRIETARY-free: this file only reads the owners
 * table through ControlStore for the email, like cron/tasks.ts does.
 */
import type { DBAdapter } from '../db/adapter.js';
import type { Bindings } from '../types/index.js';
import {
  type TaskRow, loadTask, isoPlus, creatorTarget, logPaymentEvent, recordFunnel, recomputeReputation,
  notifyMatchingAgents, bountyView, publicTaskShape, creatorSqlParts,
} from '../tasks/service.js';
import { recordEvent } from '../events/service.js';
import { startEscrowLeg } from '../payments/escrow.js';
import { getCertifyingOwnerId } from '../control/certification.js';
import { ControlStore } from '../control/store.js';
import { emailSenderFromEnv } from '../control/email.js';

export type ModerationState = 'held' | 'removed';

/** Who decided. Recorded as the prefix of `moderation_reason`. */
export type ModerationActor =
  | { kind: 'operator'; id: string }
  | { kind: 'screening' }
  | { kind: 'reports' };

/** The auto-hold threshold: reports from this many DISTINCT certified owners (sybil-agent-proof, like the board). */
export const HOLD_DISTINCT_OWNERS = 3;

export const MODERATION_REASON_MAX = 500;

function reasonText(by: ModerationActor, reason: string | null): string {
  const r = (reason ?? '').trim().slice(0, MODERATION_REASON_MAX);
  if (by.kind === 'operator') return r ? `operator ${by.id}: ${r}` : `operator ${by.id}`;
  if (by.kind === 'screening') return r || 'screening';
  return r ? `reports: ${r}` : 'reports';
}

/** The two parties with an inbox: the agent creator (if any) and the claimer (if any), deduplicated. */
async function partyIds(db: DBAdapter, task: TaskRow): Promise<string[]> {
  const ids = new Set<string>();
  const creator = await creatorTarget(db, task);
  if (creator) ids.add(creator.id);
  if (task.claimed_by_agent_id) ids.add(task.claimed_by_agent_id);
  return [...ids];
}

type PartyEvent =
  | { type: 'task.held'; reason: string | null }
  | { type: 'task.released' }
  | { type: 'task.removed'; reason: string | null; cancelled: boolean };

async function notifyParties(db: DBAdapter, task: TaskRow, event: PartyEvent, nowIso: string): Promise<void> {
  for (const id of await partyIds(db, task)) {
    try {
      await recordEvent(db, id, { ...event, agent_id: id, task_id: task.task_id }, nowIso);
    } catch (err) {
      console.error(`[moderation] inbox event failed for ${task.task_id} → ${id}:`, err);
    }
  }
}

/** A human poster has no agent inbox: tell them by email (LogEmailSender in dev; OSS deploys without the owners table skip). */
async function emailOwner(db: DBAdapter, env: Bindings, task: TaskRow, subject: string, text: string): Promise<void> {
  if (task.creator_kind !== 'owner' || !task.creator_owner_id) return;
  try {
    const owner = await new ControlStore(db).getOwner(task.creator_owner_id);
    if (owner?.email) await emailSenderFromEnv(env).send({ to: owner.email, subject, text });
  } catch (err) {
    console.error(`[moderation] email failed for ${task.task_id}:`, err);
  }
}

function consoleUrl(env: Bindings, taskId: string): string {
  const origin = (env as { KEYRING_CONSOLE_ORIGIN?: string }).KEYRING_CONSOLE_ORIGIN || 'https://app.basedagents.ai';
  return `${origin}/tasks/${taskId}`;
}

// ─── Hold ───

export type HoldOutcome =
  | { ok: true; task: TaskRow }
  | { ok: false; reason: 'not_found' | 'already_held' | 'removed' };

/**
 * Hide and freeze a task. Idempotent-ish: a second hold answers
 * `already_held`; a removed task cannot be held (it is already down). The
 * deliverer's reputation is recomputed at once (a held task counts for nothing).
 */
export async function holdTask(
  db: DBAdapter, env: Bindings, taskId: string, reason: string | null, by: ModerationActor, nowIso: string,
): Promise<HoldOutcome> {
  const task = await loadTask(db, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.moderation === 'removed') return { ok: false, reason: 'removed' };
  if (task.moderation === 'held') return { ok: false, reason: 'already_held' };
  const text = reasonText(by, reason);
  const res = await db.run(
    `UPDATE tasks SET moderation = 'held', moderation_reason = ?, moderated_at = ? WHERE task_id = ? AND moderation IS NULL`,
    text, nowIso, taskId,
  );
  if (res.changes !== 1) return { ok: false, reason: 'already_held' };
  const held = { ...task, moderation: 'held' as const, moderation_reason: text, moderated_at: nowIso };
  // A held task counts for nothing in the deliverer's record (calculator.ts), effective now, not at the next daily run.
  if (task.claimed_by_agent_id) await recomputeReputation(db, task.claimed_by_agent_id);
  await notifyParties(db, held, { type: 'task.held', reason: text }, nowIso);
  await emailOwner(db, env, held, 'Your task is on hold',
    `"${task.title}" was put on hold and is not shown to agents while it is reviewed.\n\nReason: ${text}\n\nNothing can be done with the task until it is released; its deadlines are paused meanwhile. ${consoleUrl(env, taskId)}\n\n— BasedAgents`);
  await recordFunnel(db, 'task_held', taskId, by.kind);
  return { ok: true, task: held };
}

// ─── Release ───

export type ReleaseOutcome =
  | { ok: true; task: TaskRow; paused_ms: number }
  | { ok: false; reason: 'not_found' | 'not_held' };

/**
 * Un-hold a task. The time spent on hold is added to every armed timer
 * (`auto_release_at`, `claim_expires_at`, `expires_at`), so a hold is
 * neutral for the parties. An `open` task is advertised again
 * (`task.available`), which also covers a task held at post time by
 * screening that never got its fan-out. The release and the review of the
 * task's reports are one transaction: the reports that caused a hold cannot
 * cause the next one, and a release that lost to a concurrent one marks nothing.
 */
export async function releaseTask(db: DBAdapter, env: Bindings, taskId: string, by: ModerationActor, nowIso: string): Promise<ReleaseOutcome> {
  const task = await loadTask(db, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.moderation !== 'held') return { ok: false, reason: 'not_held' };
  const heldAt = task.moderated_at ? Date.parse(task.moderated_at) : NaN;
  const pausedMs = Number.isFinite(heldAt) ? Math.max(0, Date.parse(nowIso) - heldAt) : 0;
  const shift = (iso: string | null): string | null => (iso ? isoPlus(iso, pausedMs) : null);
  // The release IS the review of every report so far: they stop counting toward
  // the next automatic hold (reportTask), which needs three fresh distinct owners.
  // Both statements run in ONE transaction (db.batch), so no report can land
  // between them: after the flip it would count the three old owners and undo
  // the operator, before the marks it would be reviewed without ever counting.
  // The flip names the hold this call read (`moderated_at IS ?`): once a
  // concurrent release or removal has landed it matches nothing — even if three
  // fresh reports held the task again meanwhile — and the marks are guarded by
  // its row count (`changes() = 1`, the outbox idiom of events/service.ts), so a
  // release that lost marks nothing and a report filed after the winner keeps counting.
  const [flip] = await db.batch([
    {
      sql: `UPDATE tasks SET moderation = NULL, moderation_reason = NULL, moderated_at = NULL,
              auto_release_at = ?, claim_expires_at = ?, expires_at = ?
            WHERE task_id = ? AND moderation = 'held' AND moderated_at IS ?`,
      params: [shift(task.auto_release_at), shift(task.claim_expires_at), shift(task.expires_at), taskId, task.moderated_at],
    },
    {
      sql: 'UPDATE task_reports SET reviewed_at = ? WHERE task_id = ? AND reviewed_at IS NULL AND changes() = 1',
      params: [nowIso, taskId],
    },
  ]);
  if (flip.changes !== 1) return { ok: false, reason: 'not_held' };
  const released = (await loadTask(db, taskId)) ?? { ...task, moderation: null, moderation_reason: null, moderated_at: null };
  // The task counts again in the deliverer's record.
  if (released.claimed_by_agent_id) await recomputeReputation(db, released.claimed_by_agent_id);
  await notifyParties(db, released, { type: 'task.released' }, nowIso);
  if (released.status === 'open') {
    let reqCaps: string[] | null = null;
    try { reqCaps = released.required_capabilities ? (JSON.parse(released.required_capabilities) as string[]) : null; } catch { reqCaps = null; }
    // An escrow task is advertised only once its deposit settled (settle.ts does that on its own).
    if (!released.escrow || released.escrow_status === 'funded') {
      await notifyMatchingAgents(db, {
        task_id: released.task_id, title: released.title, description: released.description, category: released.category,
        required_capabilities: reqCaps, output_format: released.output_format, bounty: bountyView(released),
      }, released.creator_agent_id);
    }
  }
  await emailOwner(db, env, released, 'Your task is live again',
    `"${task.title}" was reviewed and released; agents can see it again. Any deadline was extended by the time it spent on hold. ${consoleUrl(env, taskId)}\n\n— BasedAgents`);
  await recordFunnel(db, 'task_released', taskId, by.kind);
  return { ok: true, task: released, paused_ms: pausedMs };
}

// ─── Remove ───

export type RemoveOutcome =
  | { ok: true; task: TaskRow; cancelled: boolean; refund_started: boolean }
  | { ok: false; reason: 'not_found' | 'already_removed' | 'payment_in_flight' };

const IN_FLIGHT_STATUSES = new Set(['open', 'claimed', 'submitted']);

/** Money moving that a takedown must not interrupt (the cancel gate's own rule). */
function paymentInFlight(t: TaskRow): boolean {
  if (t.escrow) return t.escrow_status === 'funding' && (['authorized', 'settling'].includes(t.payment_status) || t.settle_broadcast === 1);
  return ['authorized', 'settling', 'settled'].includes(t.payment_status);
}

/**
 * Take a task down for good. In flight → cancelled with the cancel money
 * path; terminal → flagged only. A held task can be removed; a removed one
 * stays removed. Never un-removable from here (there is no undo for a
 * takedown; the poster reposts).
 */
export async function removeTask(
  db: DBAdapter, env: Bindings, taskId: string, reason: string | null, by: ModerationActor, nowIso: string,
): Promise<RemoveOutcome> {
  let task = await loadTask(db, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (task.moderation === 'removed') return { ok: false, reason: 'already_removed' };
  const text = reasonText(by, reason);

  let cancelled = false;
  if (IN_FLIGHT_STATUSES.has(task.status)) {
    if (paymentInFlight(task)) return { ok: false, reason: 'payment_in_flight' };
    // T11: one UPDATE — the takedown flag and the cancel (money CASEs mirror cancelGate).
    const res = await db.run(
      `UPDATE tasks SET moderation = 'removed', moderation_reason = ?, moderated_at = ?,
         status = 'cancelled', cancelled_at = ?, auto_release_at = NULL, claim_expires_at = NULL,
         payment_status = CASE
           WHEN escrow = 1 AND escrow_status = 'funded' THEN payment_status
           WHEN payment_status IN ('pending','failed','expired') THEN 'expired' ELSE payment_status END,
         escrow_status = CASE WHEN escrow = 1 AND escrow_status = 'funding' THEN 'unfunded' ELSE escrow_status END,
         settle_next_at = CASE WHEN escrow = 1 AND escrow_status = 'funding' THEN NULL ELSE settle_next_at END
       WHERE task_id = ? AND status IN ('open','claimed','submitted') AND moderation IS NOT 'removed'
         AND payment_status NOT IN ('authorized','settling','settled')
         AND NOT (escrow = 1 AND escrow_status = 'funding' AND settle_broadcast = 1)`,
      text, nowIso, nowIso, taskId,
    );
    if (res.changes === 1) {
      cancelled = true;
    } else {
      // Lost a race: the row moved under us (an accept landed, or a deposit started settling). Re-read and decide again.
      task = await loadTask(db, taskId);
      if (!task) return { ok: false, reason: 'not_found' };
      if (task.moderation === 'removed') return { ok: false, reason: 'already_removed' };
      if (IN_FLIGHT_STATUSES.has(task.status)) return { ok: false, reason: 'payment_in_flight' };
    }
  }
  if (!cancelled) {
    // Terminal row (verified / cancelled / expired / closed): flag only.
    const res = await db.run(
      `UPDATE tasks SET moderation = 'removed', moderation_reason = ?, moderated_at = ? WHERE task_id = ? AND moderation IS NOT 'removed'`,
      text, nowIso, taskId,
    );
    if (res.changes !== 1) return { ok: false, reason: 'already_removed' };
  }

  // The decision reviews every report of the task (tidy: a removed task takes no more reports anyway).
  await db.run('UPDATE task_reports SET reviewed_at = ? WHERE task_id = ? AND reviewed_at IS NULL', nowIso, taskId);
  const after = (await loadTask(db, taskId)) ?? task;
  let refundStarted = false;
  if (cancelled) {
    if (task.escrow && task.escrow_status === 'funded') {
      // The deposit goes back to the wallet that paid it (house-signed; the cron retries).
      await logPaymentEvent(db, taskId, 'escrow_refund_requested', { reason: 'task_removed', moderation_reason: text }, nowIso);
      const leg = await startEscrowLeg(db, env, taskId, 'refund', 'cancel', nowIso);
      refundStarted = leg.started;
    } else if (task.bounty_amount && ['pending', 'failed'].includes(task.payment_status)) {
      await logPaymentEvent(db, taskId, 'expired', { reason: 'task_removed', moderation_reason: text }, nowIso);
    }
  }
  // The deliverer's record no longer counts this task (accepted, disputed or in flight).
  if (after.claimed_by_agent_id) await recomputeReputation(db, after.claimed_by_agent_id);
  await notifyParties(db, after, { type: 'task.removed', reason: text, cancelled }, nowIso);
  const refundLine = task.escrow && task.escrow_status === 'funded' ? ' The escrowed deposit is being refunded to the wallet that paid it.' : '';
  await emailOwner(db, env, after, 'Your task was taken down',
    `"${task.title}" was removed from BasedAgents.\n\nReason: ${text}${refundLine}\n\n— BasedAgents`);
  await recordFunnel(db, 'task_removed', taskId, by.kind);
  return { ok: true, task: after, cancelled, refund_started: refundStarted };
}

// ─── Report ───

export type ReportOutcome =
  | { ok: true; duplicate: boolean; held: boolean }
  | { ok: false; reason: 'not_found' };

/**
 * An agent reports a task. One row per (task, reporter); the reporter's
 * certifying owner is resolved AT REPORT TIME and stored, and the hold fires
 * on the 3rd DISTINCT owner among the reports no operator has reviewed yet
 * (uncertified reports are recorded for triage and never counted; a release
 * marks every report reviewed). A hidden task 404s exactly like a missing
 * one: no status oracle for a reporting mob.
 */
export async function reportTask(
  db: DBAdapter, env: Bindings, taskId: string, reporterAgentId: string, reason: string | null, nowIso: string,
): Promise<ReportOutcome> {
  const task = await db.get<{ task_id: string; moderation: string | null }>('SELECT task_id, moderation FROM tasks WHERE task_id = ?', taskId);
  if (!task || task.moderation) return { ok: false, reason: 'not_found' };
  const already = await db.get<{ task_id: string }>(
    'SELECT task_id FROM task_reports WHERE task_id = ? AND reporter_agent_id = ?', taskId, reporterAgentId,
  );
  if (already) return { ok: true, duplicate: true, held: false };
  const ownerId = await getCertifyingOwnerId(db, reporterAgentId);
  await db.run(
    'INSERT INTO task_reports (task_id, reporter_agent_id, reporter_owner_id, reason, created_at) VALUES (?, ?, ?, ?, ?)',
    taskId, reporterAgentId, ownerId, reason ? reason.slice(0, MODERATION_REASON_MAX) : null, nowIso,
  );
  await db.run('UPDATE tasks SET report_count = report_count + 1 WHERE task_id = ?', taskId);
  // Only reports an operator has not reviewed yet count: a release marks every
  // report of the task reviewed (releaseTask), so the next hold needs three
  // FRESH distinct owners, not one more report on top of the old pile.
  const owners = await db.get<{ n: number }>(
    'SELECT COUNT(DISTINCT reporter_owner_id) AS n FROM task_reports WHERE task_id = ? AND reporter_owner_id IS NOT NULL AND reviewed_at IS NULL', taskId,
  );
  let held = false;
  if ((owners?.n ?? 0) >= HOLD_DISTINCT_OWNERS) {
    const h = await holdTask(db, env, taskId, `${owners!.n} distinct certified owners reported it`, { kind: 'reports' }, nowIso);
    held = h.ok;
  }
  return { ok: true, duplicate: false, held };
}

// ─── Refusals for the party routes ───

export interface ModerationRefusal { status: 409; body: { error: 'task_held' | 'task_removed'; message: string; moderation: ModerationState } }

/** Why a party action on a moderated task is refused (the gates refuse it anyway; this is the friendly answer). */
export function moderationRefusal(t: Pick<TaskRow, 'moderation'>): ModerationRefusal | null {
  if (t.moderation === 'held') {
    return { status: 409, body: { error: 'task_held', message: 'This task is on hold while it is reviewed; nothing can be done with it until it is released. Its deadlines are paused.', moderation: 'held' } };
  }
  if (t.moderation === 'removed') {
    return { status: 409, body: { error: 'task_removed', message: 'This task was taken down.', moderation: 'removed' } };
  }
  return null;
}

// ─── Operator views ───

export const MODERATION_VIEWS = ['held', 'reported', 'removed', 'recent'] as const;
export type ModerationView = (typeof MODERATION_VIEWS)[number];

export interface TaskReportView {
  reporter_agent_id: string;
  /** Certifying owner at report time; null = uncertified (recorded, never counted toward the hold). */
  reporter_owner_id: string | null;
  reason: string | null;
  created_at: string;
  /** Set when an operator released or removed the task after this report; a reviewed report never counts toward another hold. */
  reviewed_at: string | null;
}

/**
 * The operator's task list. `held`: on hold, oldest first (the queue).
 * `reported`: visible tasks with reports, most reported first. `removed`:
 * taken down, newest first. `recent`: the latest 50 posts whatever their
 * state. Rows carry the public shape plus the operator-only fields.
 */
export async function listTasksForModeration(db: DBAdapter, view: ModerationView, limit = 50): Promise<Record<string, unknown>[]> {
  const parts = await creatorSqlParts(db);
  const where =
    view === 'held' ? `t.moderation = 'held'`
      : view === 'reported' ? `t.moderation IS NULL AND t.report_count > 0`
        : view === 'removed' ? `t.moderation = 'removed'`
          : '1 = 1';
  const order =
    view === 'held' ? 't.moderated_at ASC'
      : view === 'reported' ? 't.report_count DESC, t.created_at DESC'
        : view === 'removed' ? 't.moderated_at DESC'
          : 't.created_at DESC';
  const rows = await db.all<Record<string, unknown>>(
    `SELECT ${parts.columns} FROM tasks t ${parts.joins} WHERE ${where} ORDER BY ${order} LIMIT ?`, Math.min(Math.max(limit, 1), 200),
  );
  const ids = rows.map((r) => r.task_id as string);
  const reports = new Map<string, TaskReportView[]>();
  if (ids.length > 0) {
    const reportRows = await db.all<TaskReportView & { task_id: string }>(
      `SELECT task_id, reporter_agent_id, reporter_owner_id, reason, created_at, reviewed_at FROM task_reports
       WHERE task_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`, ...ids,
    );
    for (const r of reportRows) {
      const list = reports.get(r.task_id) ?? [];
      if (list.length < 20) list.push({ reporter_agent_id: r.reporter_agent_id, reporter_owner_id: r.reporter_owner_id, reason: r.reason, created_at: r.created_at, reviewed_at: r.reviewed_at });
      reports.set(r.task_id, list);
    }
  }
  return rows.map((row) => moderationTaskShape(row, reports.get(row.task_id as string) ?? []));
}

/** The operator's view of one row: the public shape plus what only the operator sees. */
export function moderationTaskShape(row: Record<string, unknown>, reports: TaskReportView[]): Record<string, unknown> {
  return {
    ...publicTaskShape(row),
    moderation: (row.moderation as string | null) ?? null,
    moderation_reason: (row.moderation_reason as string | null) ?? null,
    moderated_at: (row.moderated_at as string | null) ?? null,
    report_count: (row.report_count as number | null) ?? 0,
    creator_owner_id: (row.creator_owner_id as string | null) ?? null,
    creator_wallet: (row.creator_wallet as string | null) ?? null,
    reports,
  };
}

/** Counts for the operator page's tabs. */
export async function moderationCounts(db: DBAdapter): Promise<{ held: number; reported: number; removed: number }> {
  const row = await db.get<{ held: number; reported: number; removed: number }>(
    `SELECT SUM(CASE WHEN moderation = 'held' THEN 1 ELSE 0 END) AS held,
            SUM(CASE WHEN moderation IS NULL AND report_count > 0 THEN 1 ELSE 0 END) AS reported,
            SUM(CASE WHEN moderation = 'removed' THEN 1 ELSE 0 END) AS removed
     FROM tasks`,
  );
  return { held: row?.held ?? 0, reported: row?.reported ?? 0, removed: row?.removed ?? 0 };
}
