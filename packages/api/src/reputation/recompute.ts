/**
 * Daily reputation recompute (cron, claimed once per day via job_runs).
 *
 * `agents.reputation_score` is written only when something happens to the
 * agent: an accept, a cancel after a dispute, a verification, a profile
 * read of /reputation. The task term decays with time and, since 0053,
 * an auto-accepted delivery stops counting once the buyer never pays and a
 * moderated task stops counting at all — none of which fires a recompute.
 * So once a day every agent with a task outcome in the last
 * RECOMPUTE_WINDOW_DAYS is recomputed — an outcome being an acceptance, a
 * cancel after a dispute or a moderation decision, whichever happened
 * recently (an old acceptance on a task held today still qualifies) —
 * bounded by RECOMPUTE_MAX_AGENTS per run. With more candidates than that,
 * the run takes the never-recomputed and the stalest first
 * (`agents.reputation_recomputed_at`, 0055, written by every recompute), so
 * the rest follow on later days instead of the same agents every day. The
 * same job_runs claim/retry pattern as acquisition retention
 * (acquisition/capture.ts).
 */
import type { DBAdapter } from '../db/adapter.js';
import { recomputeReputation } from '../tasks/service.js';

export const RECOMPUTE_WINDOW_DAYS = 180;
export const RECOMPUTE_MAX_AGENTS = 500;
const MAX_ATTEMPTS = 3;
const STALE_RUNNING_MS = 15 * 60_000;
const JOB = 'reputation_recompute';

/**
 * Recompute every agent with a delivery outcome inside the window, the
 * never-recomputed and stalest first, at most `limit` of them. Returns how
 * many were recomputed.
 */
export async function recomputeRecentDeliverers(db: DBAdapter, nowIso: string, limit = RECOMPUTE_MAX_AGENTS): Promise<number> {
  const cutoff = new Date(Date.parse(nowIso) - RECOMPUTE_WINDOW_DAYS * 86_400_000).toISOString();
  // Each timestamp is tested on its own: COALESCE would let an old verified_at
  // hide a fresh moderated_at and skip exactly the agent whose task was just held.
  const rows = await db.all<{ agent_id: string }>(
    `SELECT t.claimed_by_agent_id AS agent_id
       FROM tasks t JOIN agents a ON a.id = t.claimed_by_agent_id
      WHERE t.claimed_by_agent_id IS NOT NULL
        AND (t.status = 'verified' OR (t.status = 'cancelled' AND t.disputed_at IS NOT NULL) OR t.moderation IS NOT NULL)
        AND (t.verified_at >= ? OR t.cancelled_at >= ? OR t.moderated_at >= ?)
      GROUP BY t.claimed_by_agent_id
      ORDER BY (a.reputation_recomputed_at IS NOT NULL), a.reputation_recomputed_at ASC, t.claimed_by_agent_id ASC
      LIMIT ?`,
    cutoff, cutoff, cutoff, limit,
  );
  let n = 0;
  for (const { agent_id } of rows) {
    try {
      await recomputeReputation(db, agent_id);
      n++;
    } catch (err) {
      console.error(`[reputation] recompute failed for ${agent_id}:`, err);
    }
  }
  return n;
}

/** Cron entry: claim today, recompute, record. */
export async function runReputationRecompute(db: DBAdapter, now: Date): Promise<string> {
  const nowIso = now.toISOString();
  const day = nowIso.slice(0, 10);
  const claimed = await db.run(
    `INSERT OR IGNORE INTO job_runs (job, run_key, status, attempts, ran_at) VALUES (?, ?, 'running', 1, ?)`,
    JOB, day, nowIso,
  );
  if (claimed.changes === 0) {
    const row = await db.get<{ status: string; attempts: number; ran_at: string }>(
      `SELECT status, attempts, ran_at FROM job_runs WHERE job = ? AND run_key = ?`, JOB, day,
    );
    if (!row || row.status === 'done') return 'already_ran';
    if (row.attempts >= MAX_ATTEMPTS) return 'gave_up';
    const staleRunning = row.status === 'running' && Date.parse(row.ran_at) <= now.getTime() - STALE_RUNNING_MS;
    if (row.status !== 'failed' && !staleRunning) return 'in_progress';
    const retry = await db.run(
      `UPDATE job_runs SET status = 'running', attempts = attempts + 1, ran_at = ?
       WHERE job = ? AND run_key = ? AND status = ? AND attempts = ?`,
      nowIso, JOB, day, row.status, row.attempts,
    );
    if (retry.changes === 0) return 'in_progress';
  }
  try {
    const n = await recomputeRecentDeliverers(db, nowIso);
    await db.run(`UPDATE job_runs SET status = 'done', ran_at = ? WHERE job = ? AND run_key = ?`, nowIso, JOB, day);
    return `recomputed agents=${n}`;
  } catch (err) {
    await db.run(`UPDATE job_runs SET status = 'failed', ran_at = ? WHERE job = ? AND run_key = ?`, nowIso, JOB, day).catch(() => undefined);
    throw err;
  }
}
