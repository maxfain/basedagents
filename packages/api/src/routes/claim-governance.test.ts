/**
 * Claim governance (migration 0044): global reputation-scaled budgets,
 * per-poster campaign caps, bounty-scaled claim windows, and refundable
 * claim bonds — required per concurrent BOUNTY claim, slashed on expiry
 * and on dispute, withdrawn via durable rows.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb, createTestApp, createTestAgent, signRequest, type TestKeypair } from '../test-helpers.js';
import type { SQLiteAdapter } from '../db/sqlite-adapter.js';
import { claimGate, loadTask } from '../tasks/service.js';
import { claimBudget, claimGovernanceConfig, claimWindowMsForBounty, creditBond, CLAIM_WINDOW_MICRO_MS, CLAIM_WINDOW_DEFAULT_MS } from '../tasks/governance.js';
import { requestBondWithdrawal, settleDueBondWithdrawals, depositClaimBond } from '../tasks/bonds.js';
import { runTaskCron } from '../cron/tasks.js';
import { enablePaymentsForTests, resetPaymentsForTests, TEST_TX } from '../payments/test-fixtures.js';
import { houseWalletFromPrivateKey, parseHousePrivateKey } from '../payments/house-wallet.js';
import { encodeB64Json, buildRequirements } from '../payments/x402.js';
import type { Bindings } from '../types/index.js';

vi.mock('../lib/twitter.js', () => ({
  postTweet: vi.fn(),
  registrationTweet: vi.fn(() => 'mock tweet'),
  firstVerificationTweet: vi.fn(() => 'mock tweet'),
}));
vi.mock('../skills/resolver.js', () => ({
  resolveAllAgentSkills: vi.fn().mockResolvedValue({ updated: 0 }),
  computeSkillReputations: vi.fn().mockResolvedValue(undefined),
}));

const HOUSE_KEY = '11'.repeat(32);
const PAYER_KEY = '22'.repeat(32);
const TIGHT_ENV = { CLAIM_BUDGET_BASE: '2', CLAIM_BUDGET_FLOOR: '1' };

describe('claim governance', () => {
  let db: SQLiteAdapter;
  let creator: TestKeypair & { name: string };
  let worker: TestKeypair & { name: string };

  beforeEach(async () => {
    db = setupTestDb();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    creator = await createTestAgent(db, { status: 'active', capabilities: ['research'] });
    worker = await createTestAgent(db, { status: 'active', capabilities: ['research'] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetPaymentsForTests();
  });

  function appWith(extraEnv: Record<string, string> = {}) {
    return createTestApp(db, extraEnv as never);
  }

  // Each task gets its own text: identical copies from one poster are slots
  // (one per agent while a copy is in flight, routes/tasks.ts batch_slot_taken),
  // which is not what these tests are about.
  let taskSeq = 0;
  async function createFreeTask(app: ReturnType<typeof createTestApp>, agent: TestKeypair, overrides: Record<string, unknown> = {}): Promise<string> {
    const raw = JSON.stringify({ title: 'campaign micro task', description: `do one small thing and report it (#${++taskSeq})`, ...overrides });
    const headers = await signRequest(agent, 'POST', '/v1/tasks', raw);
    const res = await app.request('/v1/tasks', { method: 'POST', headers, body: raw });
    expect(res.status).toBe(200);
    return ((await res.json()) as { task_id: string }).task_id;
  }

  async function claim(app: ReturnType<typeof createTestApp>, agent: TestKeypair, taskId: string): Promise<Response> {
    const headers = await signRequest(agent, 'POST', `/v1/tasks/${taskId}/claim`, '');
    return app.request(`/v1/tasks/${taskId}/claim`, { method: 'POST', headers });
  }

  it('bounds concurrent claims by the global budget, and human acceptance raises it while auto-acceptance does not', async () => {
    const app = appWith(TIGHT_ENV);
    const t1 = await createFreeTask(app, creator);
    const t2 = await createFreeTask(app, creator);
    const t3 = await createFreeTask(app, creator);

    expect((await claim(app, worker, t1)).status).toBe(200);
    expect((await claim(app, worker, t2)).status).toBe(200);

    const third = await claim(app, worker, t3);
    expect(third.status).toBe(429);
    expect(((await third.json()) as { error: string }).error).toBe('claim_budget_exhausted');

    // The gate is authoritative even when the advisory is bypassed.
    expect(await claimGate(db, t3, worker.agentId, null, new Date().toISOString(), undefined, TIGHT_ENV)).toBe(false);

    // A HUMAN-accepted delivery raises the budget…
    await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'creator' WHERE task_id = ?`, t1);
    const raised = await claimBudget(db, TIGHT_ENV, worker.agentId);
    expect(raised.accepted_deliveries).toBe(1);
    expect(raised.budget).toBeGreaterThan(2);
    expect((await claim(app, worker, t3)).status).toBe(200);

    // …while an AUTO-accepted one counts for nothing.
    await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'auto' WHERE task_id = ?`, t2);
    const after = await claimBudget(db, TIGHT_ENV, worker.agentId);
    expect(after.accepted_deliveries).toBe(1);
  });

  it('expired claims and disputes lower the budget to its floor, never below', async () => {
    await db.run(
      `INSERT INTO agent_events (id, agent_id, type, payload, created_at, webhook_state)
       VALUES ('evt_x1', ?, 'task.claim_expired', '{}', ?, 'skipped'), ('evt_x2', ?, 'task.claim_expired', '{}', ?, 'skipped')`,
      worker.agentId, new Date().toISOString(), worker.agentId, new Date().toISOString(),
    );
    const view = await claimBudget(db, TIGHT_ENV, worker.agentId);
    expect(view.expired_claims).toBe(2);
    expect(view.budget).toBe(1); // floor from TIGHT_ENV
  });

  it('enforces the per-poster campaign cap across claimed AND submitted, rejects out-of-range values', async () => {
    const app = appWith();
    const bad = JSON.stringify({ title: 'x', description: 'y', max_active_claims_per_agent: 1001 });
    const badHeaders = await signRequest(creator, 'POST', '/v1/tasks', bad);
    expect((await app.request('/v1/tasks', { method: 'POST', headers: badHeaders, body: bad })).status).toBe(400);

    const t1 = await createFreeTask(app, creator, { max_active_claims_per_agent: 1 });
    const t2 = await createFreeTask(app, creator, { max_active_claims_per_agent: 1 });

    expect((await claim(app, worker, t1)).status).toBe(200);
    const second = await claim(app, worker, t2);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe('campaign_claim_cap');

    // Delivering does not free the campaign slot (submitted still counts)…
    const deliverBody = JSON.stringify({ summary: 'done', submission_type: 'json', submission_content: '{"ok":true}' });
    const dh = await signRequest(worker, 'POST', `/v1/tasks/${t1}/deliver`, deliverBody);
    expect((await app.request(`/v1/tasks/${t1}/deliver`, { method: 'POST', headers: dh, body: deliverBody })).status).toBe(200);
    expect((await claim(app, worker, t2)).status).toBe(409);

    // …acceptance does. And another agent was never capped.
    await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'creator' WHERE task_id = ?`, t1);
    expect((await claim(app, worker, t2)).status).toBe(200);
    const other = await createTestAgent(db, { status: 'active', capabilities: ['research'] });
    const t3 = await createFreeTask(app, creator, { max_active_claims_per_agent: 1 });
    expect((await claim(app, other, t3)).status).toBe(200);
  });

  it('scales the claim window with the bounty', async () => {
    expect(claimWindowMsForBounty(null)).toBe(CLAIM_WINDOW_DEFAULT_MS);
    expect(claimWindowMsForBounty('100000')).toBe(CLAIM_WINDOW_MICRO_MS); // $0.10
    expect(claimWindowMsForBounty('5000000')).toBe(48 * 3600 * 1000);
    expect(claimWindowMsForBounty('50000000')).toBe(CLAIM_WINDOW_DEFAULT_MS);

    enablePaymentsForTests();
    const app = appWith({ TASK_PAYMENTS_ENABLED: '1' });
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, '0x' + '3'.repeat(40), worker.agentId);
    const body = JSON.stringify({ title: 'micro', description: `micro bounty task (#${++taskSeq})`, bounty: { amount: '100000', token: 'USDC', network: 'eip155:8453' }, escrow: false });
    const h = await signRequest(creator, 'POST', '/v1/tasks', body);
    const created = await app.request('/v1/tasks', { method: 'POST', headers: h, body });
    expect(created.status).toBe(200);
    const taskId = ((await created.json()) as { task_id: string }).task_id;
    expect((await claim(app, worker, taskId)).status).toBe(200);
    const task = (await loadTask(db, taskId))!;
    const windowMs = Date.parse(task.claim_expires_at!) - Date.parse(task.claimed_at!);
    expect(windowMs).toBe(CLAIM_WINDOW_MICRO_MS);
  });

  it('bond slots raise the budget; an expired claim slashes the bond', async () => {
    const now = new Date().toISOString();
    await creditBond(db, worker.agentId, '2500000', 'deposit', 'test', now); // 2.5 USDC → 2 slots
    const view = await claimBudget(db, TIGHT_ENV, worker.agentId);
    expect(view.bond_slots).toBe(2);
    expect(view.budget).toBe(4); // base 2 + 2 slots

    // Claim, then let it expire: the cron reopens the task and slashes 1 USDC.
    const app = appWith(TIGHT_ENV);
    const t = await createFreeTask(app, creator);
    expect((await claim(app, worker, t)).status).toBe(200);
    await db.run(`UPDATE tasks SET claim_expires_at = ? WHERE task_id = ?`, new Date(Date.now() - 60_000).toISOString(), t);
    const summary = await runTaskCron(db, TIGHT_ENV as unknown as Bindings, new Date().toISOString());
    expect(summary.claims_expired).toBe(1);
    expect(summary.bonds_slashed).toBe(1);
    const after = await claimBudget(db, TIGHT_ENV, worker.agentId);
    expect(after.bond_balance_atomic).toBe('1500000');
    expect(after.expired_claims).toBe(1);
  });

  it('bonds are paid back on Base only: a wallet on another chain must be a verified plain key', async () => {
    const env = { ESCROW_WALLET_PRIVATE_KEY: HOUSE_KEY } as unknown as Bindings;
    const now = new Date().toISOString();
    await creditBond(db, worker.agentId, '3000000', 'deposit', 'test', now);
    // An address on Polygon with no bind proof: refused, nothing debited, never paid out on Polygon.
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:137' WHERE id = ?`, '0x' + '4'.repeat(40), worker.agentId);
    const refused = await requestBondWithdrawal(db, env, worker.agentId, '1000000');
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe('wallet_network_unsupported');
    expect((await claimBudget(db, env, worker.agentId)).bond_balance_atomic).toBe('3000000');
    // The same address proven as a plain key (an EOA bind): paid back on Base.
    await db.run(`UPDATE agents SET wallet_verified_at = ? WHERE id = ?`, now, worker.agentId);
    await db.run(
      `INSERT INTO agent_wallet_bindings (id, agent_id, wallet_address, wallet_network, signer_kind, message, signature, nonce, bound_at)
       VALUES ('wbind_t', ?, ?, 'eip155:137', 'eoa', 'm', '0x', 'n1', ?)`, worker.agentId, '0x' + '4'.repeat(40), now,
    );
    expect((await requestBondWithdrawal(db, env, worker.agentId, '1000000')).status).toBe(200);
    const queued = await db.get<{ to_network: string }>('SELECT to_network FROM agent_claim_bond_withdrawals WHERE agent_id = ?', worker.agentId);
    expect(queued?.to_network).toBe('eip155:8453');
  });

  it('withdrawals debit up front, settle via the house wallet, and refund on terminal failure', async () => {
    const env = { ESCROW_WALLET_PRIVATE_KEY: HOUSE_KEY } as unknown as Bindings;
    const now = new Date().toISOString();
    await creditBond(db, worker.agentId, '3000000', 'deposit', 'test', now);

    // No wallet → refused; nothing debited.
    expect((await requestBondWithdrawal(db, env, worker.agentId, '1000000')).status).toBe(409);
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, '0x' + '4'.repeat(40), worker.agentId);

    // More than the balance → refused.
    expect((await requestBondWithdrawal(db, env, worker.agentId, '9000000')).status).toBe(409);

    enablePaymentsForTests({ settle: [{ kind: 'settled', transaction: TEST_TX }] });
    const ok = await requestBondWithdrawal(db, env, worker.agentId, '1000000');
    expect(ok.status).toBe(200);
    expect((await claimBudget(db, env, worker.agentId)).bond_balance_atomic).toBe('2000000');
    const settled = await settleDueBondWithdrawals(db, env, new Date().toISOString());
    expect(settled.settled).toBe(1);

    // A payout the facilitator permanently rejects re-credits the balance.
    enablePaymentsForTests({ settle: [{ kind: 'rejected', reason: 'blocked', http: 400 }] });
    expect((await requestBondWithdrawal(db, env, worker.agentId, '500000')).status).toBe(200);
    const refunded = await settleDueBondWithdrawals(db, env, new Date().toISOString());
    expect(refunded.refunded).toBe(1);
    expect((await claimBudget(db, env, worker.agentId)).bond_balance_atomic).toBe('2000000');
  });

  it('deposits ride the x402 dance: 402 challenge, then verify+settle credits the bond exactly once per authorization', async () => {
    const env = { ESCROW_WALLET_PRIVATE_KEY: HOUSE_KEY } as unknown as Bindings;
    const facilitator = enablePaymentsForTests({
      verify: [{ kind: 'valid' }, { kind: 'valid' }],
      settle: [{ kind: 'settled', transaction: TEST_TX }],
    });

    const challenge = await depositClaimBond(db, env, worker.agentId, 2, null);
    expect(challenge.status).toBe(402);
    expect(challenge.headers?.['PAYMENT-REQUIRED']).toBeTruthy();
    expect((challenge.body as { amount_atomic: string }).amount_atomic).toBe('2000000');

    const house = houseWalletFromPrivateKey(parseHousePrivateKey(HOUSE_KEY));
    const payer = houseWalletFromPrivateKey(parseHousePrivateKey(PAYER_KEY));
    const requirements = buildRequirements(
      { task_id: `claim-bond:${worker.agentId}`, bounty_amount: '2000000', bounty_network: 'eip155:8453' },
      house.address, env as never,
    );
    const payload = payer.signTransfer(requirements, Math.floor(Date.now() / 1000));
    // A Bazaar block we never declared is not forwarded (no listing under the house wallet).
    const header = encodeB64Json({ ...payload, extensions: { bazaar: { info: { input: { type: 'http', method: 'GET' } } } } });

    const paid = await depositClaimBond(db, env, worker.agentId, 2, header);
    expect(paid.status).toBe(200);
    expect(facilitator.settleCalls[0].payload.resource?.url).toBe('https://api.basedagents.ai/v1/agents/me/claim-bond');
    expect(facilitator.settleCalls[0].payload).not.toHaveProperty('extensions');
    expect((paid.body as { credited_atomic: string }).credited_atomic).toBe('2000000');
    expect((await claimBudget(db, env, worker.agentId)).bond_slots).toBe(2);

    // The same authorization cannot credit twice.
    const replay = await depositClaimBond(db, env, worker.agentId, 2, header);
    expect(replay.status).toBe(409);
    expect((replay.body as { error: string }).error).toBe('authorization_reused');
  });

  it('exposes the budget view to the agent', async () => {
    const app = appWith();
    const headers = await signRequest(worker, 'GET', '/v1/agents/me/claim-budget', '');
    const res = await app.request('/v1/agents/me/claim-budget', { headers });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { budget: number; active_claims: number; base: number; bounty_claims_active: number; bond_required_for_bounty: boolean };
    expect(body.base).toBe(10);
    expect(body.budget).toBe(10);
    expect(body.active_claims).toBe(0);
    expect(body.bounty_claims_active).toBe(0);
    // The harness ships CLAIM_BOND_REQUIRED='0'; production defaults to on.
    expect(body.bond_required_for_bounty).toBe(false);
    expect(claimGovernanceConfig({}).bondRequiredForBounty).toBe(true);
  });

  async function createBountyTask(app: ReturnType<typeof createTestApp>, agent: TestKeypair, amount: string): Promise<string> {
    const body = JSON.stringify({ title: 'bounty probe', description: `run one probe and report honestly (#${++taskSeq})`, bounty: { amount, token: 'USDC', network: 'eip155:8453' }, escrow: false });
    const h = await signRequest(agent, 'POST', '/v1/tasks', body);
    const res = await app.request('/v1/tasks', { method: 'POST', headers: h, body });
    expect(res.status).toBe(200);
    return ((await res.json()) as { task_id: string }).task_id;
  }

  async function deliver(app: ReturnType<typeof createTestApp>, agent: TestKeypair, taskId: string): Promise<void> {
    const body = JSON.stringify({ summary: 'done', submission_type: 'json', submission_content: '{"ok":true}' });
    const h = await signRequest(agent, 'POST', `/v1/tasks/${taskId}/deliver`, body);
    expect((await app.request(`/v1/tasks/${taskId}/deliver`, { method: 'POST', headers: h, body })).status).toBe(200);
  }

  it('requires a free bonded slot per concurrent bounty claim (occupied through submitted), leaves free tasks alone, and honors the kill switch', async () => {
    enablePaymentsForTests();
    const env = { TASK_PAYMENTS_ENABLED: '1', CLAIM_BOND_REQUIRED: '1' };
    const app = appWith(env);
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, '0x' + '5'.repeat(40), worker.agentId);

    const b1 = await createBountyTask(app, creator, '2000000');
    const b2 = await createBountyTask(app, creator, '1000000');

    // No bond → refused with the advisory, and the gate itself agrees.
    const refused = await claim(app, worker, b1);
    expect(refused.status).toBe(409);
    const refusedBody = (await refused.json()) as { error: string; bond_slots: number; help: { bond: string } };
    expect(refusedBody.error).toBe('claim_bond_required');
    expect(refusedBody.bond_slots).toBe(0);
    expect(refusedBody.help.bond).toBe('POST /v1/agents/me/claim-bond');
    expect(await claimGate(db, b1, worker.agentId, null, new Date().toISOString(), undefined, env)).toBe(false);

    // One bonded slot → one bounty claim; the second is refused…
    await creditBond(db, worker.agentId, '1000000', 'deposit', 'test', new Date().toISOString());
    expect((await claim(app, worker, b1)).status).toBe(200);
    expect(((await (await claim(app, worker, b2)).json()) as { error: string }).error).toBe('claim_bond_required');

    // …and delivering does NOT free the slot (junk-submit must not recycle it)…
    await deliver(app, worker, b1);
    expect(((await (await claim(app, worker, b2)).json()) as { error: string }).error).toBe('claim_bond_required');

    // …while a FREE task claim is untouched by bond math.
    const free = await createFreeTask(app, creator);
    expect((await claim(app, worker, free)).status).toBe(200);

    // Acceptance resolves the slot.
    await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'creator' WHERE task_id = ?`, b1);
    expect((await claim(app, worker, b2)).status).toBe(200);

    // Kill switch: CLAIM_BOND_REQUIRED=0 restores bond-free bounty claims.
    const off = appWith({ TASK_PAYMENTS_ENABLED: '1', CLAIM_BOND_REQUIRED: '0' });
    const bare = await createTestAgent(db, { status: 'active', capabilities: ['research'] });
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, '0x' + '6'.repeat(40), bare.agentId);
    const b3 = await createBountyTask(off, creator, '1000000');
    expect((await claim(off, bare, b3)).status).toBe(200);
  });

  it('slashes the bond when a bounty deliverable is disputed — once per task, never blocking the dispute', async () => {
    enablePaymentsForTests();
    const env = { TASK_PAYMENTS_ENABLED: '1' };
    const app = appWith(env);
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, '0x' + '7'.repeat(40), worker.agentId);
    await creditBond(db, worker.agentId, '2000000', 'deposit', 'test', new Date().toISOString());

    const b = await createBountyTask(app, creator, '2000000');
    expect((await claim(app, worker, b)).status).toBe(200);
    await deliver(app, worker, b);

    const disputeBody = JSON.stringify({ reason: 'generic template, no evidence of execution' });
    const dh = await signRequest(creator, 'POST', `/v1/tasks/${b}/dispute`, disputeBody);
    const disputed = await app.request(`/v1/tasks/${b}/dispute`, { method: 'POST', headers: dh, body: disputeBody });
    expect(disputed.status).toBe(200);
    expect(((await disputed.json()) as { bond_slashed_atomic: string }).bond_slashed_atomic).toBe('1000000');
    expect((await claimBudget(db, env, worker.agentId)).bond_balance_atomic).toBe('1000000');

    // Revision → re-delivery → second dispute of the SAME task does not slash again.
    const revBody = JSON.stringify({ note: 'resubmit with real evidence' });
    const rh = await signRequest(creator, 'POST', `/v1/tasks/${b}/revision`, revBody);
    expect((await app.request(`/v1/tasks/${b}/revision`, { method: 'POST', headers: rh, body: revBody })).status).toBe(200);
    await deliver(app, worker, b);
    const dh2 = await signRequest(creator, 'POST', `/v1/tasks/${b}/dispute`, disputeBody);
    const disputed2 = await app.request(`/v1/tasks/${b}/dispute`, { method: 'POST', headers: dh2, body: disputeBody });
    expect(disputed2.status).toBe(200);
    expect(((await disputed2.json()) as { bond_slashed_atomic: string }).bond_slashed_atomic).toBe('0');
    expect((await claimBudget(db, env, worker.agentId)).bond_balance_atomic).toBe('1000000');

    // A bond-less worker (grandfathered claim, or bond requirement off) is
    // disputed without a slash — the dispute itself always proceeds.
    const off = appWith({ TASK_PAYMENTS_ENABLED: '1', CLAIM_BOND_REQUIRED: '0' });
    const bare = await createTestAgent(db, { status: 'active', capabilities: ['research'] });
    await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, '0x' + '8'.repeat(40), bare.agentId);
    const b2 = await createBountyTask(off, creator, '1000000');
    expect((await claim(off, bare, b2)).status).toBe(200);
    await deliver(off, bare, b2);
    const dh3 = await signRequest(creator, 'POST', `/v1/tasks/${b2}/dispute`, disputeBody);
    const disputed3 = await off.request(`/v1/tasks/${b2}/dispute`, { method: 'POST', headers: dh3, body: disputeBody });
    expect(disputed3.status).toBe(200);
    expect(((await disputed3.json()) as { bond_slashed_atomic: string }).bond_slashed_atomic).toBe('0');

    // A free task's dispute never touches bonds either.
    const free = await createFreeTask(app, creator);
    expect((await claim(app, worker, free)).status).toBe(200);
    await deliver(app, worker, free);
    const dh4 = await signRequest(creator, 'POST', `/v1/tasks/${free}/dispute`, disputeBody);
    const disputed4 = await app.request(`/v1/tasks/${free}/dispute`, { method: 'POST', headers: dh4, body: disputeBody });
    expect(disputed4.status).toBe(200);
    expect(((await disputed4.json()) as { bond_slashed_atomic: string }).bond_slashed_atomic).toBe('0');
    expect((await claimBudget(db, env, worker.agentId)).bond_balance_atomic).toBe('1000000');
  });

  // ─── Sybil agents sharing a payout wallet (0053) ───

  describe('agents paying out to one wallet count as one agent', () => {
    const SHARED = '0x' + 'c'.repeat(40);
    const OTHER = '0x' + 'd'.repeat(40);

    async function sibling(wallet: string): Promise<TestKeypair & { name: string }> {
      const kp = await createTestAgent(db, { status: 'active', capabilities: ['research'] });
      await db.run(`UPDATE agents SET wallet_address = ?, wallet_network = 'eip155:8453' WHERE id = ?`, wallet, kp.agentId);
      return kp;
    }

    it('the per-poster campaign cap counts every agent on the claimer\u2019s wallet', async () => {
      const app = appWith();
      const a = await sibling(SHARED);
      const b = await sibling(SHARED.toUpperCase().replace('0X', '0x')); // same wallet, different case
      const c = await sibling(OTHER);
      const t1 = await createFreeTask(app, creator, { max_active_claims_per_agent: 1 });
      const t2 = await createFreeTask(app, creator, { max_active_claims_per_agent: 1 });
      const t3 = await createFreeTask(app, creator, { max_active_claims_per_agent: 1 });
      expect((await claim(app, a, t1)).status).toBe(200);
      const refused = await claim(app, b, t2);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: 'campaign_claim_cap', cap: 1, held: 1, held_by_wallet: true });
      expect(((await (await claim(app, b, t3)).json()) as { message: string }).message).toContain('same wallet');
      // A wallet of its own is a different agent.
      expect((await claim(app, c, t2)).status).toBe(200);
      // Once a's copy is accepted, b's slot is free.
      await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'creator', verified_at = ? WHERE task_id = ?`, new Date().toISOString(), t1);
      expect((await claim(app, b, t3)).status).toBe(200);
    });

    it('identical copies from one poster are slots: one in flight per agent (or wallet) unless the poster allows more', async () => {
      const app = appWith();
      const a = await sibling(SHARED);
      const b = await sibling(SHARED);
      const c = await sibling(OTHER);
      const copy = { title: 'Review this listing', description: 'Open the listing, check the five fields, report any mismatch.' };
      const c1 = await createFreeTask(app, creator, copy);
      const c2 = await createFreeTask(app, creator, copy);
      const c3 = await createFreeTask(app, creator, copy);
      expect((await claim(app, a, c1)).status).toBe(200);
      // The same agent: refused. Its wallet sibling: refused. A stranger: fine.
      const again = await claim(app, a, c2);
      expect(again.status).toBe(409);
      expect(await again.json()).toMatchObject({ error: 'batch_slot_taken', held_task_id: c1, held_task_status: 'claimed' });
      expect(((await (await claim(app, b, c2)).json()) as { error: string }).error).toBe('batch_slot_taken');
      expect((await claim(app, c, c2)).status).toBe(200);
      // Delivering does not free the slot; acceptance does.
      await db.run(`UPDATE tasks SET status = 'submitted', submitted_at = ? WHERE task_id = ?`, new Date().toISOString(), c1);
      expect(((await (await claim(app, b, c3)).json()) as { error: string }).error).toBe('batch_slot_taken');
      await db.run(`UPDATE tasks SET status = 'verified', accepted_by = 'creator', verified_at = ? WHERE task_id = ?`, new Date().toISOString(), c1);
      expect((await claim(app, b, c3)).status).toBe(200);
      // A poster who allows several concurrent claims per agent opts out of the
      // slot rule (3 here: c still holds c2 under the same poster's campaign cap).
      const d1 = await createFreeTask(app, creator, { ...copy, title: 'Three per agent', max_active_claims_per_agent: 3 });
      const d2 = await createFreeTask(app, creator, { ...copy, title: 'Three per agent', max_active_claims_per_agent: 3 });
      expect((await claim(app, c, d1)).status).toBe(200);
      expect((await claim(app, c, d2)).status).toBe(200);
      // Different text from the same poster is never a copy.
      const e1 = await createFreeTask(app, creator, { title: 'Review this listing', description: 'A different listing with other fields.' });
      expect((await claim(app, a, e1)).status).toBe(200);
    });

    it('the gate itself refuses a racing claim that the advisory missed', async () => {
      const app = appWith();
      const a = await sibling(SHARED);
      const b = await sibling(SHARED);
      const copy = { title: 'Copy', description: 'The same text twice.' };
      const c1 = await createFreeTask(app, creator, copy);
      const c2 = await createFreeTask(app, creator, copy);
      expect((await claim(app, a, c1)).status).toBe(200);
      const gate = await claimGate(db, c2, b.agentId, null, new Date().toISOString());
      expect(gate).toBe(false);
      expect((await loadTask(db, c2))!.claimed_by_agent_id).toBeNull();
    });
  });
});
