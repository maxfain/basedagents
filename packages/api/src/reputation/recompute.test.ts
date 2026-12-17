/**
 * The daily reputation recompute (reputation/recompute.ts): claimed once per
 * day through job_runs, recomputes every agent with a recent delivery
 * outcome, and brings a stale score down when the calculator's view changed
 * (an unpaid auto-acceptance now counts for nothing).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { setupTestDb, createTestAgent } from '../test-helpers.js';
import type { SQLiteAdapter } from '../db/sqlite-adapter.js';
import { runReputationRecompute, recomputeRecentDeliverers, RECOMPUTE_WINDOW_DAYS } from './recompute.js';
import { computeReputation } from './calculator.js';

describe('runReputationRecompute', () => {
  let db: SQLiteAdapter;
  const NOW = new Date('2026-12-15T12:00:00.000Z');

  beforeEach(() => {
    db = setupTestDb();
  });

  async function seedDelivered(agentId: string, creatorId: string, patch: Record<string, unknown>): Promise<void> {
    const id = `task_${Math.random().toString(36).slice(2, 12)}`;
    const row: Record<string, unknown> = {
      task_id: id, creator_agent_id: creatorId, creator_kind: 'agent', claimed_by_agent_id: agentId, title: 'T', description: 'D',
      output_format: 'json', status: 'verified', created_at: NOW.toISOString(), verified_at: NOW.toISOString(), payment_status: 'none', ...patch,
    };
    const cols = Object.keys(row);
    await db.run(`INSERT INTO tasks (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map((k) => row[k]));
  }
  const score = async (id: string) => (await db.get<{ reputation_score: number }>('SELECT reputation_score FROM agents WHERE id = ?', id))!.reputation_score;

  it('recomputes recent deliverers once a day, bringing a stale score in line with the calculator', async () => {
    const buyer = await createTestAgent(db, { reputationScore: 0 });
    const farmed = await createTestAgent(db, { reputationScore: 0.42 }); // a score earned from auto-accepted, never-paid deliveries
    const honest = await createTestAgent(db, { reputationScore: 0 });
    const idle = await createTestAgent(db, { reputationScore: 0.77 }); // no task outcome: untouched
    await seedDelivered(farmed.agentId, buyer.agentId, { accepted_by: 'auto', payment_status: 'pending', bounty_amount: '250000' });
    await seedDelivered(farmed.agentId, buyer.agentId, { accepted_by: 'auto', payment_status: 'pending', bounty_amount: '250000' });
    await seedDelivered(honest.agentId, buyer.agentId, { accepted_by: 'creator' });

    expect(await runReputationRecompute(db, NOW)).toBe('recomputed agents=2');
    expect(await score(farmed.agentId)).toBe(0);
    expect(await score(honest.agentId)).toBeCloseTo((await computeReputation(honest.agentId, db)).final_score, 6);
    expect(await score(honest.agentId)).toBeGreaterThan(0);
    expect(await score(idle.agentId)).toBe(0.77);

    // Same day: already claimed.
    expect(await runReputationRecompute(db, new Date(NOW.getTime() + 3_600_000))).toBe('already_ran');
    const run = await db.get<{ status: string; attempts: number }>(`SELECT status, attempts FROM job_runs WHERE job = 'reputation_recompute' AND run_key = '2026-12-15'`);
    expect(run).toEqual({ status: 'done', attempts: 1 });
    // Next day: runs again.
    expect(await runReputationRecompute(db, new Date('2026-12-16T12:00:00.000Z'))).toBe('recomputed agents=2');
  });

  it('only agents with an outcome inside the window are recomputed; moderated tasks count as an outcome', async () => {
    const buyer = await createTestAgent(db, { reputationScore: 0 });
    const old = await createTestAgent(db, { reputationScore: 0.5 });
    const flagged = await createTestAgent(db, { reputationScore: 0.5 });
    const ancient = new Date(NOW.getTime() - (RECOMPUTE_WINDOW_DAYS + 1) * 86_400_000).toISOString();
    await seedDelivered(old.agentId, buyer.agentId, { accepted_by: 'creator', verified_at: ancient, created_at: ancient });
    await seedDelivered(flagged.agentId, buyer.agentId, { accepted_by: 'creator', moderation: 'removed', moderated_at: NOW.toISOString() });
    expect(await recomputeRecentDeliverers(db, NOW.toISOString())).toBe(1);
    expect(await score(old.agentId)).toBe(0.5);
    expect(await score(flagged.agentId)).toBe(0);
  });

  it('a task held today counts as an outcome even when its acceptance is older than the window', async () => {
    const buyer = await createTestAgent(db, { reputationScore: 0 });
    const agent = await createTestAgent(db, { reputationScore: 0.5 });
    const ancient = new Date(NOW.getTime() - (RECOMPUTE_WINDOW_DAYS + 30) * 86_400_000).toISOString();
    // COALESCE(verified_at, …) would pick the old acceptance and skip this agent.
    await seedDelivered(agent.agentId, buyer.agentId, { accepted_by: 'creator', verified_at: ancient, created_at: ancient, moderation: 'held', moderated_at: NOW.toISOString() });
    expect(await recomputeRecentDeliverers(db, NOW.toISOString())).toBe(1);
    expect(await score(agent.agentId)).toBe(0);
  });

  it('with more candidates than the per-run cap, the never-recomputed and stalest agents go first', async () => {
    const buyer = await createTestAgent(db, { reputationScore: 0 });
    const fresh = await createTestAgent(db, { reputationScore: 0.3 });
    const stale = await createTestAgent(db, { reputationScore: 0.3 });
    const never = await createTestAgent(db, { reputationScore: 0.3 });
    for (const a of [fresh, stale, never]) await seedDelivered(a.agentId, buyer.agentId, { accepted_by: 'auto', payment_status: 'pending', bounty_amount: '250000' });
    await db.run('UPDATE agents SET reputation_recomputed_at = ? WHERE id = ?', new Date(NOW.getTime() - 60_000).toISOString(), fresh.agentId);
    await db.run('UPDATE agents SET reputation_recomputed_at = ? WHERE id = ?', new Date(NOW.getTime() - 86_400_000).toISOString(), stale.agentId);
    const stamp = async (id: string) => (await db.get<{ reputation_recomputed_at: string | null }>('SELECT reputation_recomputed_at FROM agents WHERE id = ?', id))!.reputation_recomputed_at;

    expect(await recomputeRecentDeliverers(db, NOW.toISOString(), 1)).toBe(1);
    expect(await score(never.agentId)).toBe(0);
    expect(await stamp(never.agentId)).not.toBeNull();
    expect(await score(stale.agentId)).toBe(0.3); // not reached yet

    expect(await recomputeRecentDeliverers(db, NOW.toISOString(), 1)).toBe(1);
    expect(await score(stale.agentId)).toBe(0);
    expect(await score(fresh.agentId)).toBe(0.3); // the most recently recomputed waits for the next run

    expect(await recomputeRecentDeliverers(db, NOW.toISOString(), 1)).toBe(1);
    expect(await score(fresh.agentId)).toBe(0);
  });

  it('a failed or stale run is retried, up to three attempts', async () => {
    const day = '2026-12-15';
    await db.run(`INSERT INTO job_runs (job, run_key, status, attempts, ran_at) VALUES ('reputation_recompute', ?, 'failed', 1, ?)`, day, NOW.toISOString());
    expect(await runReputationRecompute(db, NOW)).toBe('recomputed agents=0');
    expect((await db.get<{ attempts: number; status: string }>(`SELECT attempts, status FROM job_runs WHERE job = 'reputation_recompute' AND run_key = ?`, day))).toEqual({ attempts: 2, status: 'done' });

    await db.run(`UPDATE job_runs SET status = 'running', attempts = 3, ran_at = ? WHERE job = 'reputation_recompute' AND run_key = ?`, new Date(NOW.getTime() - 3_600_000).toISOString(), day);
    expect(await runReputationRecompute(db, NOW)).toBe('gave_up');
    await db.run(`UPDATE job_runs SET status = 'running', attempts = 1, ran_at = ? WHERE job = 'reputation_recompute' AND run_key = ?`, NOW.toISOString(), day);
    expect(await runReputationRecompute(db, new Date(NOW.getTime() + 60_000))).toBe('in_progress');
  });
});
