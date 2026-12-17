/**
 * Task moderation (migration 0053) end to end: a held task is hidden from
 * every public read and frozen for every party and timer; release shifts the
 * timers by the time on hold and re-advertises; a takedown cancels an
 * in-flight task with the cancel money path and only flags an accepted one;
 * reports auto-hold on the 3rd distinct certified owner; post-time screening
 * creates a scam task on hold; a bare-URL title is refused; a creator with an
 * overdue sign-at-accept bounty cannot declare another one.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupTestDb, createTestApp, createTestAgent, signRequest, type TestKeypair } from '../test-helpers.js';
import type { SQLiteAdapter } from '../db/sqlite-adapter.js';
import type { Bindings } from '../types/index.js';
import { resetCertificationProbeForTests } from '../control/certification.js';
import { holdTask, releaseTask, removeTask, reportTask, listTasksForModeration, moderationCounts } from './tasks.js';
import { fundEscrowTask } from '../payments/escrow.js';
import { loadTask, isoPlus } from '../tasks/service.js';
import { runTaskCron } from '../cron/tasks.js';
import { enablePaymentsForTests, resetPaymentsForTests } from '../payments/test-fixtures.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
const ENV = {} as Bindings;
const OPERATOR = { kind: 'operator' as const, id: 'ow_op' };

type Json = Record<string, unknown>;

describe('task moderation', () => {
  let db: SQLiteAdapter;
  let app: ReturnType<typeof createTestApp>;
  let creator: TestKeypair & { name: string };
  let worker: TestKeypair & { name: string };

  beforeEach(async () => {
    db = setupTestDb();
    // The certification probe caches per module: a test that grafts the
    // control tables must not leave "present" behind for the next fresh DB.
    resetCertificationProbeForTests();
    // Declared (sign-at-accept) bounties need payments on; nothing here escrows.
    enablePaymentsForTests();
    app = createTestApp(db, { TASK_PAYMENTS_ENABLED: '1' });
    creator = await createTestAgent(db, { status: 'active', capabilities: ['code'] });
    worker = await createTestAgent(db, { status: 'active', capabilities: ['research'] });
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, '0x' + 'a'.repeat(40), worker.agentId);
  });

  afterEach(() => {
    resetPaymentsForTests();
  });

  async function signed(kp: TestKeypair, method: 'POST' | 'GET', path: string, body?: Json): Promise<{ status: number; data: Json }> {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = await signRequest(kp, method, path, text);
    const res = await app.request(path, { method, headers: { ...(text ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: text });
    return { status: res.status, data: (await res.json()) as Json };
  }

  async function createTask(overrides: Json = {}): Promise<{ status: number; data: Json; taskId: string }> {
    const r = await signed(creator, 'POST', '/v1/tasks', {
      title: 'Summarize three papers', description: 'Read the three linked papers and write a one-page summary of each.',
      category: 'research', required_capabilities: ['research'], ...overrides,
    });
    return { ...r, taskId: r.data.task_id as string };
  }

  const claim = (kp: TestKeypair, id: string) => signed(kp, 'POST', `/v1/tasks/${id}/claim`);
  const submit = (kp: TestKeypair, id: string) => signed(kp, 'POST', `/v1/tasks/${id}/submit`, { submission_type: 'json', content: '{"ok":true}', summary: 'done' });
  const publicGet = async (path: string) => { const res = await app.request(path); return { status: res.status, data: (await res.json()) as Json }; };
  const events = (agentId: string, type: string) => db.all<{ ref_id: string; payload: string }>(
    'SELECT ref_id, payload FROM agent_events WHERE agent_id = ? AND type = ? ORDER BY seq', agentId, type,
  );

  describe('hold', () => {
    it('hides the task from every public read and refuses every party action, but the poster still sees it', async () => {
      const { taskId } = await createTask();
      expect((await claim(worker, taskId)).status).toBe(200);
      expect((await submit(worker, taskId)).status).toBe(200);

      const held = await holdTask(db, ENV, taskId, 'looks off', OPERATOR, new Date().toISOString());
      expect(held.ok).toBe(true);
      const row = (await loadTask(db, taskId))!;
      expect(row.moderation).toBe('held');
      expect(row.moderation_reason).toBe('operator ow_op: looks off');
      expect(row.status).toBe('submitted');

      // Public reads: gone.
      const list = await publicGet('/v1/tasks?status=all');
      expect((list.data.tasks as Json[]).map((t) => t.task_id)).not.toContain(taskId);
      expect((await publicGet(`/v1/tasks/${taskId}`)).status).toBe(404);
      expect((await publicGet(`/v1/tasks/${taskId}/receipt`)).status).toBe(404);
      expect((await publicGet(`/v1/tasks/${taskId}/receipts`)).status).toBe(404);
      expect((await publicGet(`/v1/tasks/${taskId}/payment`)).status).toBe(404);

      // Party actions: 409 task_held with the reason to wait.
      const accept = await signed(creator, 'POST', `/v1/tasks/${taskId}/accept`, { note: 'thanks' });
      expect(accept.status).toBe(409);
      expect(accept.data).toMatchObject({ error: 'task_held', moderation: 'held' });
      expect((await signed(creator, 'POST', `/v1/tasks/${taskId}/revision`, { note: 'more' })).data.error).toBe('task_held');
      expect((await signed(creator, 'POST', `/v1/tasks/${taskId}/dispute`, { reason: 'bad' })).data.error).toBe('task_held');
      expect((await signed(creator, 'POST', `/v1/tasks/${taskId}/cancel`, {})).data.error).toBe('task_held');
      expect((await signed(worker, 'POST', `/v1/tasks/${taskId}/submit`, { submission_type: 'json', content: '{}', summary: 'again' })).data.error).toBe('task_held');

      // Both parties were told.
      expect((await events(worker.agentId, 'task.held')).map((e) => e.ref_id)).toEqual([taskId]);
      expect((await events(creator.agentId, 'task.held')).map((e) => e.ref_id)).toEqual([taskId]);

      // A second hold answers already_held; the operator list shows it.
      expect(await holdTask(db, ENV, taskId, null, OPERATOR, new Date().toISOString())).toEqual({ ok: false, reason: 'already_held' });
      const queue = await listTasksForModeration(db, 'held');
      expect(queue.map((t) => t.task_id)).toEqual([taskId]);
      expect(queue[0]).toMatchObject({ moderation: 'held', report_count: 0, creator_owner_id: null });
      expect(await moderationCounts(db)).toEqual({ held: 1, reported: 0, removed: 0 });
    });

    it('drops the task from the deliverer’s record at once, and a release puts it back', async () => {
      const { taskId } = await createTask();
      await claim(worker, taskId);
      await submit(worker, taskId);
      expect((await signed(creator, 'POST', `/v1/tasks/${taskId}/accept`, { note: 'ok' })).status).toBe(200);
      const score = async () => (await db.get<{ reputation_score: number }>('SELECT reputation_score FROM agents WHERE id = ?', worker.agentId))!.reputation_score;
      const earned = await score();
      expect(earned).toBeGreaterThan(0);

      expect((await holdTask(db, ENV, taskId, 'looking into it', OPERATOR, new Date().toISOString())).ok).toBe(true);
      expect(await score()).toBe(0); // not at the next daily run: now

      expect((await releaseTask(db, ENV, taskId, OPERATOR, new Date().toISOString())).ok).toBe(true);
      expect(await score()).toBeCloseTo(earned, 6);
    });

    it('a held escrow task takes no deposit: 409 task_held from the fund route and from fundEscrowTask itself', async () => {
      const { taskId } = await createTask();
      // An escrow task whose deposit failed, as the cron leaves it (`unfunded`): the one state POST /fund serves.
      await db.run(
        `UPDATE tasks SET escrow = 1, escrow_status = 'unfunded', bounty_amount = '1000000', bounty_token = 'USDC', bounty_network = 'eip155:8453', payment_status = 'failed' WHERE task_id = ?`,
        taskId,
      );
      expect((await holdTask(db, ENV, taskId, 'review', OPERATOR, new Date().toISOString())).ok).toBe(true);

      const viaRoute = await signed(creator, 'POST', `/v1/tasks/${taskId}/fund`);
      expect(viaRoute.status).toBe(409);
      expect(viaRoute.data).toMatchObject({ error: 'task_held', moderation: 'held' });

      const task = (await loadTask(db, taskId))!;
      const direct = await fundEscrowTask(db, ENV, { kind: 'existing', task }, { rawHeader: null, nowIso: new Date().toISOString(), actor: { kind: 'agent', agentId: creator.agentId } });
      expect(direct.status).toBe(409);
      expect(direct.body).toMatchObject({ error: 'task_held' });
      // Nothing was offered or written: the row is exactly as it was.
      expect(await loadTask(db, taskId)).toMatchObject({ escrow_status: 'unfunded', payment_status: 'failed', moderation: 'held' });
    });

    it('a held open task cannot be claimed (409 task_held) and the gate refuses even a racing claim', async () => {
      const { taskId } = await createTask();
      await holdTask(db, ENV, taskId, null, OPERATOR, new Date().toISOString());
      const res = await claim(worker, taskId);
      expect(res.status).toBe(409);
      expect(res.data.error).toBe('task_held');
      expect((await loadTask(db, taskId))!.claimed_by_agent_id).toBeNull();
    });

    it('freezes the cron: no auto-accept, no claim expiry, no open expiry while on hold', async () => {
      const now = new Date().toISOString();
      const { taskId: submitted } = await createTask();
      await claim(worker, submitted);
      await submit(worker, submitted);
      const { taskId: claimed } = await createTask({ title: 'Another one' });
      await claim(worker, claimed);
      const { taskId: open } = await createTask({ title: 'A third' });
      // Every timer elapsed yesterday.
      const past = isoPlus(now, -86_400_000);
      await db.run('UPDATE tasks SET auto_release_at = ? WHERE task_id = ?', past, submitted);
      await db.run('UPDATE tasks SET claim_expires_at = ? WHERE task_id = ?', past, claimed);
      await db.run('UPDATE tasks SET expires_at = ? WHERE task_id = ?', past, open);
      for (const id of [submitted, claimed, open]) await holdTask(db, ENV, id, null, OPERATOR, now);

      await runTaskCron(db, ENV, now);
      expect((await loadTask(db, submitted))!.status).toBe('submitted');
      expect((await loadTask(db, claimed))!.status).toBe('claimed');
      expect((await loadTask(db, open))!.status).toBe('open');

      // Released: the same cron now fires on all three (their timers were shifted by the hold, so move them back).
      for (const id of [submitted, claimed, open]) expect((await releaseTask(db, ENV, id, OPERATOR, now)).ok).toBe(true);
      await db.run('UPDATE tasks SET auto_release_at = ? WHERE task_id = ?', past, submitted);
      await db.run('UPDATE tasks SET claim_expires_at = ? WHERE task_id = ?', past, claimed);
      await db.run('UPDATE tasks SET expires_at = ? WHERE task_id = ?', past, open);
      await runTaskCron(db, ENV, now);
      expect((await loadTask(db, submitted))!.status).toBe('verified');
      expect((await loadTask(db, claimed))!.status).toBe('open');
      expect((await loadTask(db, open))!.status).toBe('expired');
    });
  });

  describe('release', () => {
    it('shifts every armed timer by the time spent on hold and tells both parties', async () => {
      const { taskId } = await createTask();
      await claim(worker, taskId);
      const before = (await loadTask(db, taskId))!;
      expect(before.claim_expires_at).toBeTruthy();
      const t0 = '2026-12-15T10:00:00.000Z';
      await holdTask(db, ENV, taskId, null, OPERATOR, t0);
      const t1 = '2026-12-15T13:30:00.000Z'; // 3.5 h later
      const out = await releaseTask(db, ENV, taskId, OPERATOR, t1);
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      expect(out.paused_ms).toBe(3.5 * 3_600_000);
      const after = (await loadTask(db, taskId))!;
      expect(after.moderation).toBeNull();
      expect(after.moderation_reason).toBeNull();
      expect(after.claim_expires_at).toBe(isoPlus(before.claim_expires_at!, 3.5 * 3_600_000));
      expect(after.expires_at).toBe(before.expires_at ? isoPlus(before.expires_at, 3.5 * 3_600_000) : null);
      expect(after.auto_release_at).toBeNull();
      expect((await events(worker.agentId, 'task.released')).map((e) => e.ref_id)).toEqual([taskId]);
      expect(await releaseTask(db, ENV, taskId, OPERATOR, t1)).toEqual({ ok: false, reason: 'not_held' });
    });

    it('re-advertises an open task that was held at post time', async () => {
      const { taskId } = await createTask();
      await db.run('DELETE FROM agent_events');
      await holdTask(db, ENV, taskId, null, OPERATOR, new Date().toISOString());
      expect(await events(worker.agentId, 'task.available')).toEqual([]);
      await releaseTask(db, ENV, taskId, OPERATOR, new Date().toISOString());
      expect((await events(worker.agentId, 'task.available')).map((e) => e.ref_id)).toEqual([taskId]);
      expect((await claim(worker, taskId)).status).toBe(200);
    });
  });

  describe('remove', () => {
    it('cancels an in-flight declared-bounty task, voids the bounty, tells the claimer and hides it for good', async () => {
      const { taskId } = await createTask({ bounty: { amount: '250000', token: 'USDC', network: 'eip155:8453' }, escrow: false });
      await claim(worker, taskId);
      await submit(worker, taskId);
      const now = new Date().toISOString();
      const out = await removeTask(db, ENV, taskId, 'scam', OPERATOR, now);
      expect(out.ok).toBe(true);
      if (!out.ok) return;
      expect(out.cancelled).toBe(true);
      expect(out.refund_started).toBe(false);
      const row = (await loadTask(db, taskId))!;
      expect(row).toMatchObject({ status: 'cancelled', moderation: 'removed', moderation_reason: 'operator ow_op: scam', payment_status: 'expired' });
      expect(row.cancelled_at).toBe(now);
      const pe = await db.all<{ event_type: string; details: string }>('SELECT event_type, details FROM payment_events WHERE task_id = ? ORDER BY created_at', taskId);
      expect(pe.map((e) => e.event_type)).toContain('expired');
      expect(JSON.parse(pe.find((e) => e.event_type === 'expired')!.details)).toMatchObject({ reason: 'task_removed' });
      const told = await events(worker.agentId, 'task.removed');
      expect(told.map((e) => e.ref_id)).toEqual([taskId]);
      expect(JSON.parse(told[0].payload)).toMatchObject({ cancelled: true, reason: 'operator ow_op: scam' });
      expect((await publicGet(`/v1/tasks/${taskId}`)).status).toBe(404);
      expect((await signed(creator, 'POST', `/v1/tasks/${taskId}/cancel`, {})).data.error).toBe('task_removed');
      expect(await removeTask(db, ENV, taskId, null, OPERATOR, now)).toEqual({ ok: false, reason: 'already_removed' });
      expect((await listTasksForModeration(db, 'removed')).map((t) => t.task_id)).toEqual([taskId]);
    });

    it('only flags an accepted task, which then counts for nothing in the deliverer’s record', async () => {
      const { taskId } = await createTask();
      await claim(worker, taskId);
      await submit(worker, taskId);
      expect((await signed(creator, 'POST', `/v1/tasks/${taskId}/accept`, { note: 'ok' })).status).toBe(200);
      const scoreAfterAccept = (await db.get<{ reputation_score: number }>('SELECT reputation_score FROM agents WHERE id = ?', worker.agentId))!.reputation_score;
      expect(scoreAfterAccept).toBeGreaterThan(0);

      const out = await removeTask(db, ENV, taskId, 'fraud ring', OPERATOR, new Date().toISOString());
      expect(out.ok && !out.cancelled).toBe(true);
      const row = (await loadTask(db, taskId))!;
      expect(row.status).toBe('verified');
      expect(row.moderation).toBe('removed');
      const scoreAfterRemove = (await db.get<{ reputation_score: number }>('SELECT reputation_score FROM agents WHERE id = ?', worker.agentId))!.reputation_score;
      expect(scoreAfterRemove).toBe(0);
    });

    it('refuses to take down a task whose sign-at-accept payment is settling (payment_in_flight)', async () => {
      const { taskId } = await createTask({ bounty: { amount: '250000', token: 'USDC', network: 'eip155:8453' }, escrow: false });
      await claim(worker, taskId);
      await submit(worker, taskId);
      await db.run(`UPDATE tasks SET payment_status = 'settling' WHERE task_id = ?`, taskId);
      expect(await removeTask(db, ENV, taskId, null, OPERATOR, new Date().toISOString())).toEqual({ ok: false, reason: 'payment_in_flight' });
      expect((await loadTask(db, taskId))!.moderation).toBeNull();
    });

    it('a held task can be taken down', async () => {
      const { taskId } = await createTask();
      await holdTask(db, ENV, taskId, null, OPERATOR, new Date().toISOString());
      const out = await removeTask(db, ENV, taskId, null, OPERATOR, new Date().toISOString());
      expect(out.ok && out.cancelled).toBe(true);
      expect((await loadTask(db, taskId))!).toMatchObject({ status: 'cancelled', moderation: 'removed' });
      expect(await moderationCounts(db)).toEqual({ held: 0, reported: 0, removed: 1 });
    });
  });

  describe('reports (POST /v1/tasks/:id/report)', () => {
    let certSeq = 0;
    async function installControlTables(): Promise<void> {
      await db.exec(readFileSync(join(MIGRATIONS_DIR, '0023_owner_accounts.sql'), 'utf-8'));
      await db.exec(readFileSync(join(MIGRATIONS_DIR, '0025_owner_recovery.sql'), 'utf-8'));
      resetCertificationProbeForTests();
    }
    async function certifiedAgent(ownerId?: string): Promise<TestKeypair> {
      const kp = await createTestAgent(db, { status: 'active' });
      const n = ++certSeq;
      const owner = ownerId ?? `ow_rep${n}`;
      if (!ownerId) {
        await db.run(`INSERT INTO owners (id, status) VALUES (?, 'active')`, owner);
        await db.run(
          `INSERT INTO owner_webauthn_credentials (id, owner_id, credential_id, public_key, status) VALUES (?, ?, ?, ?, 'active')`,
          `cred_${n}`, owner, `credid_${n}`, Buffer.from([1, 2, 3]),
        );
      }
      await db.run(
        `INSERT INTO action_assertions (id, owner_id, credential_id, action_type, action_hash, authenticator_data, client_data_json, signature, sequence, prev_hash, entry_hash)
         VALUES (?, ?, ?, 'agent.delegate', 'hash', 'ad', 'cdj', 'sig', ?, 'prev', 'entry')`,
        `assert_${n}`, owner, `credid_x${n}`, n,
      );
      await db.run(
        `INSERT INTO delegations (id, owner_id, agent_id, status, authorizing_assertion_id) VALUES (?, ?, ?, 'active', ?)`,
        `del_${n}`, owner, kp.agentId, `assert_${n}`,
      );
      return kp;
    }
    const report = (kp: TestKeypair, id: string, reason?: string) => signed(kp, 'POST', `/v1/tasks/${id}/report`, reason ? { reason } : {});

    it('records one report per agent, never says whether a hold happened, and holds on the 3rd distinct certified owner', async () => {
      await installControlTables();
      const { taskId } = await createTask();
      const a = await certifiedAgent();
      const b = await certifiedAgent();
      const c = await certifiedAgent();
      const uncertified = await createTestAgent(db, { status: 'active' });

      expect((await report(uncertified, taskId, 'spam')).data).toEqual({ ok: true });
      expect((await report(uncertified, taskId, 'spam again')).data).toEqual({ ok: true }); // repeat: no second row
      expect((await report(a, taskId, 'asks for fake emails')).data).toEqual({ ok: true });
      expect((await report(b, taskId)).data).toEqual({ ok: true });
      let row = (await loadTask(db, taskId))!;
      expect(row.report_count).toBe(3);
      expect(row.moderation).toBeNull(); // 2 distinct owners + 1 uncertified: not yet
      expect((await listTasksForModeration(db, 'reported')).map((t) => t.task_id)).toEqual([taskId]);

      expect((await report(c, taskId)).data).toEqual({ ok: true });
      row = (await loadTask(db, taskId))!;
      expect(row.moderation).toBe('held');
      expect(row.moderation_reason).toBe('reports: 3 distinct certified owners reported it');
      expect(row.report_count).toBe(4);
      // Hidden now: a late report 404s like a missing task.
      const late = await createTestAgent(db, { status: 'active' });
      expect((await report(late, taskId)).status).toBe(404);
      const rows = await db.all<{ reporter_agent_id: string; reporter_owner_id: string | null; reason: string | null }>('SELECT reporter_agent_id, reporter_owner_id, reason FROM task_reports WHERE task_id = ?', taskId);
      expect(rows).toHaveLength(4);
      expect(rows.find((r) => r.reporter_agent_id === uncertified.agentId)).toMatchObject({ reporter_owner_id: null, reason: 'spam' });
      const view = await listTasksForModeration(db, 'held');
      expect((view[0].reports as unknown[]).length).toBe(4);
    });

    it('an operator’s release reviews the reports: the next automatic hold needs three FRESH owners', async () => {
      await installControlTables();
      const { taskId } = await createTask();
      for (const kp of [await certifiedAgent(), await certifiedAgent(), await certifiedAgent()]) expect((await report(kp, taskId)).data).toEqual({ ok: true });
      expect((await loadTask(db, taskId))!.moderation).toBe('held');

      const released = await releaseTask(db, ENV, taskId, OPERATOR, new Date().toISOString());
      expect(released.ok).toBe(true);
      const reviewed = await db.all<{ reviewed_at: string | null }>('SELECT reviewed_at FROM task_reports WHERE task_id = ?', taskId);
      expect(reviewed).toHaveLength(3);
      expect(reviewed.every((r) => r.reviewed_at !== null)).toBe(true);

      // One more report — uncertified, then a fresh certified owner — does not undo the operator.
      expect((await report(await createTestAgent(db, { status: 'active' }), taskId, 'still spam')).data).toEqual({ ok: true });
      expect((await report(await certifiedAgent(), taskId)).data).toEqual({ ok: true });
      let row = (await loadTask(db, taskId))!;
      expect(row.moderation).toBeNull();
      expect(row.report_count).toBe(5);
      // The reviewed rows show as such to the operator; the new ones do not.
      const view = (await listTasksForModeration(db, 'reported'))[0];
      const reports = view.reports as Array<{ reviewed_at: string | null }>;
      expect(reports.filter((r) => r.reviewed_at !== null)).toHaveLength(3);
      expect(reports.filter((r) => r.reviewed_at === null)).toHaveLength(2);

      // Three fresh distinct owners hold it again.
      expect((await report(await certifiedAgent(), taskId)).data).toEqual({ ok: true });
      expect((await report(await certifiedAgent(), taskId)).data).toEqual({ ok: true });
      row = (await loadTask(db, taskId))!;
      expect(row.moderation).toBe('held');
      expect(row.moderation_reason).toBe('reports: 3 distinct certified owners reported it');
    });

    /** Intercept the release transaction (the batch that flips `moderation`) once; every other batch passes through. */
    function onReleaseWrite(run: (write: () => Promise<{ changes: number }[]>) => Promise<{ changes: number }[]>): { spy: { mockRestore(): void }; fired: () => boolean } {
      const realBatch = db.batch.bind(db);
      let fired = false;
      const spy = vi.spyOn(db, 'batch').mockImplementation(async (stmts) => {
        if (fired || !stmts.some((s) => /SET moderation = NULL/.test(s.sql))) return realBatch(stmts);
        fired = true;
        return run(() => realBatch(stmts));
      });
      return { spy, fired: () => fired };
    }

    it('the release and the review of its reports are one write: a report the instant before finds a held task, one the instant after counts alone', async () => {
      await installControlTables();
      const { taskId } = await createTask();
      for (const kp of [await certifiedAgent(), await certifiedAgent(), await certifiedAgent()]) await report(kp, taskId);
      expect((await loadTask(db, taskId))!.moderation).toBe('held');
      const early = await certifiedAgent();
      const late = await certifiedAgent();

      // Were the flip and the marks two statements, a report between them would
      // either count the three old owners and re-hold the task the operator just
      // cleared (marks after) or be marked reviewed without ever counting (marks
      // before). In one transaction there is no between: just before, the task is
      // still hidden; just after, the report counts alone.
      const { spy, fired } = onReleaseWrite(async (write) => {
        expect(await reportTask(db, ENV, taskId, early.agentId, 'early', new Date().toISOString())).toEqual({ ok: false, reason: 'not_found' });
        const res = await write();
        expect(await reportTask(db, ENV, taskId, late.agentId, 'late', new Date().toISOString())).toEqual({ ok: true, duplicate: false, held: false });
        return res;
      });
      try {
        expect((await releaseTask(db, ENV, taskId, OPERATOR, new Date().toISOString())).ok).toBe(true);
      } finally {
        spy.mockRestore();
      }
      expect(fired()).toBe(true);
      const row = (await loadTask(db, taskId))!;
      expect(row.moderation).toBeNull();
      expect(row.report_count).toBe(4);
      // Only the late report still counts toward the next hold.
      const unreviewed = await db.all<{ reporter_agent_id: string }>('SELECT reporter_agent_id FROM task_reports WHERE task_id = ? AND reviewed_at IS NULL', taskId);
      expect(unreviewed.map((r) => r.reporter_agent_id)).toEqual([late.agentId]);
    });

    it('of two overlapping releases only the first marks reports: a report filed after it stays fresh for the loser', async () => {
      await installControlTables();
      const { taskId } = await createTask();
      await claim(worker, taskId);
      const before = (await loadTask(db, taskId))!;
      const a = await certifiedAgent();
      const b = await certifiedAgent();
      await report(a, taskId);
      await report(b, taskId);
      const t0 = '2026-12-15T10:00:00.000Z';
      expect((await holdTask(db, ENV, taskId, 'looking', OPERATOR, t0)).ok).toBe(true);
      const fresh = await certifiedAgent();

      // Two operators release at once: both read the held task; the first write
      // lands, a fresh report comes in, and only then does the slower call write.
      const t1 = '2026-12-15T10:30:00.000Z';
      const { spy, fired } = onReleaseWrite(async (write) => {
        expect((await releaseTask(db, ENV, taskId, OPERATOR, t1)).ok).toBe(true);
        expect(await reportTask(db, ENV, taskId, fresh.agentId, 'fresh', t1)).toEqual({ ok: true, duplicate: false, held: false });
        return write();
      });
      let loser: unknown;
      try {
        loser = await releaseTask(db, ENV, taskId, { kind: 'operator', id: 'ow_op2' }, '2026-12-15T12:00:00.000Z');
      } finally {
        spy.mockRestore();
      }
      expect(fired()).toBe(true);
      expect(loser).toEqual({ ok: false, reason: 'not_held' });
      const after = (await loadTask(db, taskId))!;
      expect(after.moderation).toBeNull();
      // The winner's half hour on hold, not the loser's two hours.
      expect(after.claim_expires_at).toBe(isoPlus(before.claim_expires_at!, 30 * 60_000));
      const rows = await db.all<{ reporter_agent_id: string; reviewed_at: string | null }>('SELECT reporter_agent_id, reviewed_at FROM task_reports WHERE task_id = ?', taskId);
      expect(rows.filter((r) => r.reviewed_at !== null).map((r) => r.reporter_agent_id).sort()).toEqual([a.agentId, b.agentId].sort());
      expect(rows.filter((r) => r.reviewed_at === null).map((r) => r.reporter_agent_id)).toEqual([fresh.agentId]);
      // The fresh report still counts: two more fresh owners hold the task again.
      await report(await certifiedAgent(), taskId);
      expect((await loadTask(db, taskId))!.moderation).toBeNull();
      await report(await certifiedAgent(), taskId);
      expect((await loadTask(db, taskId))!.moderation).toBe('held');
    });

    it('a slow duplicate release cannot undo a hold placed after the first one landed', async () => {
      await installControlTables();
      const { taskId } = await createTask();
      const t0 = '2026-12-15T10:00:00.000Z';
      expect((await holdTask(db, ENV, taskId, 'first look', OPERATOR, t0)).ok).toBe(true);

      const { spy, fired } = onReleaseWrite(async (write) => {
        // The first release lands; three fresh certified owners then hold the task again.
        expect((await releaseTask(db, ENV, taskId, OPERATOR, '2026-12-15T10:30:00.000Z')).ok).toBe(true);
        for (const kp of [await certifiedAgent(), await certifiedAgent(), await certifiedAgent()]) expect((await report(kp, taskId)).data).toEqual({ ok: true });
        expect((await loadTask(db, taskId))!.moderation).toBe('held');
        return write();
      });
      let loser: unknown;
      try {
        loser = await releaseTask(db, ENV, taskId, { kind: 'operator', id: 'ow_op2' }, '2026-12-15T11:00:00.000Z');
      } finally {
        spy.mockRestore();
      }
      expect(fired()).toBe(true);
      expect(loser).toEqual({ ok: false, reason: 'not_held' });
      const row = (await loadTask(db, taskId))!;
      expect(row.moderation).toBe('held');
      expect(row.moderation_reason).toBe('reports: 3 distinct certified owners reported it');
      // The new hold's reports are untouched: all three still count.
      expect(await db.get('SELECT COUNT(*) AS n FROM task_reports WHERE task_id = ? AND reviewed_at IS NULL', taskId)).toEqual({ n: 3 });
    });

    it('three agents of ONE owner do not hold (sybil agents are one owner)', async () => {
      await installControlTables();
      const { taskId } = await createTask();
      const first = await certifiedAgent();
      const ownerId = (await db.get<{ owner_id: string }>('SELECT owner_id FROM delegations WHERE agent_id = ?', first.agentId))!.owner_id;
      const second = await certifiedAgent(ownerId);
      const third = await certifiedAgent(ownerId);
      for (const kp of [first, second, third]) expect((await report(kp, taskId)).data).toEqual({ ok: true });
      expect((await loadTask(db, taskId))!).toMatchObject({ report_count: 3, moderation: null });
    });

    it('needs an active agent, limits each agent to 10 reports an hour, and validates the body', async () => {
      const pending = await createTestAgent(db, { status: 'pending' });
      const { taskId } = await createTask();
      expect((await report(pending, taskId)).status).toBe(403);
      const tooLong = await signed(worker, 'POST', `/v1/tasks/${taskId}/report`, { reason: 'x'.repeat(501) });
      expect(tooLong.status).toBe(400);
      const ids: string[] = [taskId];
      for (let i = 0; i < 10; i++) ids.push((await createTask({ title: `Task ${i}` })).taskId);
      for (let i = 0; i < 10; i++) expect((await report(worker, ids[i])).status).toBe(200);
      const eleventh = await report(worker, ids[10]);
      expect(eleventh.status).toBe(429);
      expect(eleventh.data.error).toBe('rate_limited');
      expect((await report(worker, 'task_nope')).status).toBe(404);
      // The module answers the same as the route for a missing task.
      expect(await reportTask(db, ENV, 'task_nope', worker.agentId, null, new Date().toISOString())).toEqual({ ok: false, reason: 'not_found' });
    });
  });

  describe('post-time screening', () => {
    it('creates a scam-shaped task on hold: invisible, frozen, never advertised; the poster is told', async () => {
      await db.run('DELETE FROM agent_events');
      const r = await createTask({
        title: 'Online: fill out big money surveys',
        description: 'Sign up on the survey sites with fake emails, complete the surveys, and send the payouts to my Venmo @Cristian-Diaz-238.',
      });
      expect(r.status).toBe(200);
      expect(r.data).toMatchObject({ ok: true, status: 'open', moderation: 'held' });
      expect(r.data.moderation_reason as string).toMatch(/^screening: /);
      expect(r.data.message as string).toContain('on hold');
      const row = (await loadTask(db, r.taskId))!;
      expect(row.moderation).toBe('held');
      expect(row.moderated_at).toBe(row.created_at);
      expect(await events(worker.agentId, 'task.available')).toEqual([]);
      expect((await publicGet(`/v1/tasks/${r.taskId}`)).status).toBe(404);
      expect((await claim(worker, r.taskId)).data.error).toBe('task_held');
      expect((await listTasksForModeration(db, 'held')).map((t) => t.task_id)).toEqual([r.taskId]);
      // The operator releases it: it is advertised now.
      await releaseTask(db, ENV, r.taskId, OPERATOR, new Date().toISOString());
      expect((await events(worker.agentId, 'task.available')).map((e) => e.ref_id)).toEqual([r.taskId]);
    });

    it('an ordinary task is not touched, and TASK_SCREENING=0 turns the hold off', async () => {
      const ok = await createTask();
      expect(ok.data.moderation).toBeUndefined();
      expect((await loadTask(db, ok.taskId))!.moderation).toBeNull();
      const off = createTestApp(db, { TASK_SCREENING: '0', TASK_PAYMENTS_ENABLED: '1' });
      const body = JSON.stringify({ title: 'Surveys', description: 'Send the payouts to my Venmo @someone.', output_format: 'json' });
      const headers = await signRequest(creator, 'POST', '/v1/tasks', body);
      const res = await off.request('/v1/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
      expect(res.status).toBe(200);
      const data = (await res.json()) as Json;
      expect(data.moderation).toBeUndefined();
      expect((await loadTask(db, data.task_id as string))!.moderation).toBeNull();
    });

    it('a bare-URL title is refused before anything is written (400 title_is_url)', async () => {
      const r = await createTask({ title: 'http://ls-oob-11:9100/clx6ad0d75a80' });
      expect(r.status).toBe(400);
      expect(r.data.error).toBe('title_is_url');
      expect(await db.get('SELECT task_id FROM tasks')).toBeNull();
    });
  });

  describe('unpaid acceptances', () => {
    const bounty = { amount: '250000', token: 'USDC', network: 'eip155:8453' };

    it('a creator with a sign-at-accept bounty unpaid past the grace period cannot declare another (409), free and paid-up posts still work', async () => {
      const first = await createTask({ bounty, escrow: false });
      expect(first.status).toBe(200);
      await claim(worker, first.taskId);
      await submit(worker, first.taskId);
      // Accepted 8 days ago, never paid (the live pattern: the timer accepted it).
      await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'auto', verified_at = ? WHERE task_id = ?`, isoPlus(new Date().toISOString(), -8 * 86_400_000), first.taskId);

      const refused = await createTask({ title: 'Another paid one', bounty, escrow: false });
      expect(refused.status).toBe(409);
      expect(refused.data).toMatchObject({ error: 'unpaid_acceptances', unpaid: 1, oldest_task_id: first.taskId, grace_days: 7 });
      expect(refused.data.message as string).toContain('escrow');
      // Free tasks are never blocked.
      expect((await createTask({ title: 'A free one' })).status).toBe(200);
      // The public profile shows the record.
      const profile = await publicGet(`/v1/agents/${creator.agentId}`);
      expect(profile.data.tasks_payment_due).toBe(1);
      // Paid: the block lifts.
      await db.run(`UPDATE tasks SET payment_status = 'settled' WHERE task_id = ?`, first.taskId);
      expect((await createTask({ title: 'Paid up now', bounty, escrow: false })).status).toBe(200);
      expect((await publicGet(`/v1/agents/${creator.agentId}`)).data.tasks_payment_due).toBe(0);
    });

    it('inside the grace period nothing is blocked; PAYMENT_DUE_GRACE_DAYS=0 blocks at once', async () => {
      const first = await createTask({ bounty, escrow: false });
      await claim(worker, first.taskId);
      await submit(worker, first.taskId);
      await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'auto', verified_at = ? WHERE task_id = ?`, isoPlus(new Date().toISOString(), -2 * 86_400_000), first.taskId);
      expect((await createTask({ title: 'Two days in', bounty, escrow: false })).status).toBe(200);

      const strict = createTestApp(db, { PAYMENT_DUE_GRACE_DAYS: '0', TASK_PAYMENTS_ENABLED: '1' });
      const body = JSON.stringify({ title: 'Strict', description: 'd', bounty, escrow: false, output_format: 'json' });
      const headers = await signRequest(creator, 'POST', '/v1/tasks', body);
      const res = await strict.request('/v1/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
      expect(res.status).toBe(409);
      expect(((await res.json()) as Json).unpaid).toBe(1);
    });
  });
});
