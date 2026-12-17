-- 0055: when each agent's reputation was last recomputed.
--
-- The daily reputation job (src/reputation/recompute.ts) recomputes every
-- agent with a task outcome in the last 180 days, at most 500 per run. With
-- more candidates than that it must not pick the same 500 every day, so it
-- orders by this column: never-recomputed agents first, then the stalest.
-- Written by recomputeReputation (tasks/service.ts) on every recompute, so
-- the ordering advances on its own.
ALTER TABLE agents ADD COLUMN reputation_recomputed_at TEXT;
