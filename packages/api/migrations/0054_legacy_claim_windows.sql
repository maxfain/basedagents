-- 0054: arm the claim window on claims that predate it.
--
-- 0038 added `claim_expires_at` and the cron that returns a lapsed claim to
-- the pool, but armed the timer only on claims made AFTER it. The cron's
-- predicate is `claim_expires_at IS NOT NULL AND claim_expires_at <= now`,
-- so a task claimed before 0038 and never delivered stays `claimed` forever:
-- three such rows sat on the production board for 3–9 months (a March 2026
-- explainer video, a September dark-mode toggle, a September backlinks job).
-- 0047 grandfathered the OPEN window for every non-terminal row the same
-- way; the claim window was missed.
--
-- Every `claimed` row with no window gets now + 7 days (the free-task
-- default, CLAIM_WINDOW_DEFAULT_MS — a full week's notice regardless of the
-- bounty, like 0047 gave), in the app's toISOString() form so lexicographic
-- compares hold. The first sweep after a deploy then returns them to `open`
-- (T9: a fresh open window, the ex-claimer told, matching agents re-notified)
-- unless the claimer delivers first. Managed Agent Testing work
-- (task_claim_allowlist rows) is left alone, as in 0047: its lifecycle
-- belongs to the testing jobs.
UPDATE tasks
SET claim_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days')
WHERE status = 'claimed'
  AND claim_expires_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM task_claim_allowlist w WHERE w.task_id = tasks.task_id);
