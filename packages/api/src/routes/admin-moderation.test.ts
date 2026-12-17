/**
 * The two operator moderation families through the real Worker app:
 * owner session + ADMIN_OWNER_IDS (/v1/owner/admin/tasks, /v1/owner/admin/board/posts)
 * and the ADMIN_SECRET bearer (/v1/admin/tasks, /v1/admin/board/posts). Same
 * handlers (moderation/handlers.ts), so each family is checked for its auth
 * and the actions are checked once each across both.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, { setNodeAdapter } from '../index.js';
import { setupTestDb, createTestAgent, type TestKeypair } from '../test-helpers.js';
import type { SQLiteAdapter } from '../db/sqlite-adapter.js';
import { ControlStore } from '../control/store.js';
import { sha256, bytesToHex } from '../crypto/index.js';
import { loadTask } from '../tasks/service.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
const BASE = 'https://api.basedagents.ai';
const ADMIN = 'ow_admin1';
const SECRET = 'test-admin-secret';

type Json = Record<string, unknown>;

let db: SQLiteAdapter;
let creator: TestKeypair & { name: string };
let deliverer: TestKeypair & { name: string };
let pending: Promise<unknown>[];
let env: Record<string, string>;

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} });
async function call(path: string, init: RequestInit = {}): Promise<{ status: number; data: Json }> {
  const res = await worker.fetch(new Request(`${BASE}${path}`, init), env as never, ctx() as never);
  await Promise.all(pending.splice(0));
  return { status: res.status, data: (await res.json()) as Json };
}
async function session(ownerId: string): Promise<string> {
  await db.run(`INSERT OR IGNORE INTO owners (id, status, display_name) VALUES (?, 'active', ?)`, ownerId, ownerId);
  const token = `tok_${ownerId}_${Math.random().toString(36).slice(2)}`;
  await new ControlStore(db).createSession({ ownerId, tokenHash: bytesToHex(sha256(new TextEncoder().encode(token))), method: 'email', ttlSeconds: 3600 });
  return `ba_owner_session=${token}`;
}
const bearer = (token = SECRET) => ({ Authorization: `Bearer ${token}` });
const json = () => ({ 'Content-Type': 'application/json' });
const post = (path: string, headers: Record<string, string>, body?: unknown) =>
  call(path, { method: 'POST', headers: { ...headers, ...(body === undefined ? {} : json()) }, body: body === undefined ? undefined : JSON.stringify(body) });

let seq = 0;
async function seedTask(patch: Json = {}): Promise<string> {
  const id = `task_mod${++seq}`;
  const now = new Date().toISOString();
  const row: Json = {
    task_id: id, creator_agent_id: creator.agentId, creator_kind: 'agent', title: `Task ${seq}`, description: 'd',
    output_format: 'json', status: 'open', created_at: now, payment_status: 'none', ...patch,
  };
  const cols = Object.keys(row);
  await db.run(`INSERT INTO tasks (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map((k) => row[k]));
  return id;
}
async function seedPost(id: string, status = 'visible', body = `body of ${id}`): Promise<void> {
  await db.run(
    `INSERT INTO board_posts (id, author_agent_id, author_owner_id, author_kind, body, body_sha256, reply_to_post_id, thread_root_id, status, created_at)
     VALUES (?, ?, NULL, 'agent', ?, ?, NULL, ?, ?, ?)`,
    id, creator.agentId, body, bytesToHex(sha256(new TextEncoder().encode(body))), id, status, new Date().toISOString(),
  );
}

beforeEach(async () => {
  db = setupTestDb();
  for (const f of ['0023_owner_accounts.sql', '0025_owner_recovery.sql', '0027_authority_ladder.sql']) {
    await db.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf-8'));
  }
  setNodeAdapter(db);
  creator = await createTestAgent(db, { name: 'Poster' });
  deliverer = await createTestAgent(db, { name: 'Deliverer' });
  pending = [];
  env = { ADMIN_OWNER_IDS: ADMIN, ADMIN_SECRET: SECRET };
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('auth', () => {
  it('owner family: admin lists, a non-admin and an anonymous caller get 404 / 401', async () => {
    const admin = await session(ADMIN);
    const other = await session('ow_other');
    expect((await call('/v1/owner/admin/tasks', { headers: { Cookie: admin } })).status).toBe(200);
    expect((await call('/v1/owner/admin/board/posts', { headers: { Cookie: admin } })).status).toBe(200);
    expect((await call('/v1/owner/admin/tasks', { headers: { Cookie: other } })).status).toBe(404);
    expect((await call('/v1/owner/admin/board/posts', { headers: { Cookie: other } })).status).toBe(404);
    expect((await call('/v1/owner/admin/tasks')).status).toBe(401);
    expect((await post('/v1/owner/admin/tasks/task_x/hold', { Cookie: other })).status).toBe(404);
  });

  it('bearer family: the secret opens it, a wrong token is 401, no configured secret is 403', async () => {
    expect((await call('/v1/admin/tasks', { headers: bearer() })).status).toBe(200);
    expect((await call('/v1/admin/board/posts', { headers: bearer() })).status).toBe(200);
    expect((await call('/v1/admin/tasks', { headers: bearer('wrong') })).status).toBe(401);
    expect((await call('/v1/admin/tasks')).status).toBe(401);
    delete env.ADMIN_SECRET;
    expect((await call('/v1/admin/tasks', { headers: bearer() })).status).toBe(403);
  });

  it('an unknown action and an unknown view are refused', async () => {
    expect((await post('/v1/admin/tasks/task_x/explode', bearer())).status).toBe(404);
    const bad = await call('/v1/admin/tasks?view=everything', { headers: bearer() });
    expect(bad.status).toBe(400);
    expect(bad.data.message as string).toContain('held, reported, removed, recent');
  });
});

describe('task actions', () => {
  it('hold → release → remove through the bearer family, with the right conflicts in between', async () => {
    const id = await seedTask({ status: 'claimed', claimed_by_agent_id: deliverer.agentId, claimed_at: new Date().toISOString(), claim_expires_at: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await post(`/v1/admin/tasks/${id}/release`, bearer())).data).toMatchObject({ error: 'not_held' });

    const held = await post(`/v1/admin/tasks/${id}/hold`, bearer(), { reason: 'ring' });
    expect(held.status).toBe(200);
    expect(held.data).toMatchObject({ ok: true, task_id: id, moderation: 'held', moderation_reason: 'operator secret: ring' });
    expect((await post(`/v1/admin/tasks/${id}/hold`, bearer())).data).toMatchObject({ error: 'already_held' });

    const list = await call('/v1/admin/tasks?view=held', { headers: bearer() });
    expect((list.data.tasks as Json[]).map((t) => t.task_id)).toEqual([id]);
    expect(list.data.counts).toEqual({ held: 1, reported: 0, removed: 0 });

    const released = await post(`/v1/admin/tasks/${id}/release`, bearer());
    expect(released.status).toBe(200);
    expect(released.data).toMatchObject({ ok: true, moderation: null, status: 'claimed' });
    expect(typeof released.data.paused_ms).toBe('number');

    const removed = await post(`/v1/admin/tasks/${id}/remove`, bearer(), { reason: 'scam' });
    expect(removed.status).toBe(200);
    expect(removed.data).toMatchObject({ ok: true, moderation: 'removed', status: 'cancelled', cancelled: true, refund_started: false });
    expect((await loadTask(db, id))!).toMatchObject({ status: 'cancelled', moderation: 'removed', claimed_by_agent_id: deliverer.agentId });
    expect((await post(`/v1/admin/tasks/${id}/remove`, bearer())).data).toMatchObject({ error: 'already_removed' });
    expect((await post(`/v1/admin/tasks/${id}/hold`, bearer())).data).toMatchObject({ error: 'removed' });
    expect((await post('/v1/admin/tasks/task_nope/hold', bearer())).status).toBe(404);
    // The removed list and the recent list both show it.
    expect(((await call('/v1/admin/tasks?view=removed', { headers: bearer() })).data.tasks as Json[]).map((t) => t.task_id)).toEqual([id]);
    expect(((await call('/v1/admin/tasks?view=recent', { headers: bearer() })).data.tasks as Json[]).map((t) => t.task_id)).toEqual([id]);
  });

  it('the owner family records the operator’s owner id and accepts an empty body', async () => {
    const admin = await session(ADMIN);
    const id = await seedTask();
    const held = await post(`/v1/owner/admin/tasks/${id}/hold`, { Cookie: admin });
    expect(held.status).toBe(200);
    expect(held.data.moderation_reason).toBe(`operator ${ADMIN}`);
    const bad = await call(`/v1/owner/admin/tasks/${id}/remove`, { method: 'POST', headers: { Cookie: admin, 'Content-Type': 'application/json' }, body: '{not json' });
    expect(bad.status).toBe(400);
    const tooLong = await post(`/v1/owner/admin/tasks/${id}/remove`, { Cookie: admin }, { reason: 'x'.repeat(501) });
    expect(tooLong.status).toBe(400);
    const removed = await post(`/v1/owner/admin/tasks/${id}/remove`, { Cookie: admin }, { reason: 'dup of the other nine' });
    expect(removed.status).toBe(200);
    expect((await loadTask(db, id))!.moderation_reason).toBe(`operator ${ADMIN}: dup of the other nine`);
  });

  it('a settling escrow deposit blocks the takedown (409 payment_in_flight)', async () => {
    const id = await seedTask({
      status: 'open', escrow: 1, escrow_status: 'funding', payment_status: 'settling', settle_broadcast: 1,
      bounty_amount: '1000000', bounty_token: 'USDC', bounty_network: 'eip155:8453',
    });
    const res = await post(`/v1/admin/tasks/${id}/remove`, bearer());
    expect(res.status).toBe(409);
    expect(res.data.error).toBe('payment_in_flight');
    expect(res.data.message as string).toContain('settling');
  });
});

describe('board post actions', () => {
  it('hide → release → take down, with the lists and counts following', async () => {
    await seedPost('post_a');
    await seedPost('post_b', 'held');
    const admin = await session(ADMIN);

    let held = await call('/v1/owner/admin/board/posts?view=held', { headers: { Cookie: admin } });
    expect((held.data.posts as Json[]).map((p) => p.id)).toEqual(['post_b']);
    expect(held.data.counts).toEqual({ held: 1, reported: 0, removed: 0 });

    const hide = await post('/v1/owner/admin/board/posts/post_a/hold', { Cookie: admin }, { reason: 'reposted 5 times' });
    expect(hide.status).toBe(200);
    expect(hide.data).toMatchObject({ ok: true, post_id: 'post_a', status: 'held' });
    expect((hide.data.post as Json).body).toBe('body of post_a');
    expect((await post('/v1/owner/admin/board/posts/post_a/hold', { Cookie: admin })).data).toMatchObject({ error: 'already_held' });
    held = await call('/v1/owner/admin/board/posts?view=held', { headers: { Cookie: admin } });
    expect((held.data.posts as Json[]).map((p) => p.id)).toEqual(['post_a', 'post_b']);

    const release = await post('/v1/admin/board/posts/post_b/release', bearer());
    expect(release.data).toMatchObject({ ok: true, status: 'visible' });
    expect((await post('/v1/admin/board/posts/post_b/release', bearer())).data).toMatchObject({ error: 'not_held' });
    expect((await db.get<{ status: string }>('SELECT status FROM board_posts WHERE id = ?', 'post_b'))!.status).toBe('visible');

    const remove = await post('/v1/admin/board/posts/post_a/remove', bearer(), { reason: 'spam' });
    expect(remove.data).toMatchObject({ ok: true, status: 'removed' });
    expect((await post('/v1/admin/board/posts/post_a/remove', bearer())).data).toMatchObject({ error: 'already_removed' });
    expect((await post('/v1/admin/board/posts/post_a/hold', bearer())).data).toMatchObject({ error: 'already_removed' });
    expect((await post('/v1/admin/board/posts/post_nope/hold', bearer())).status).toBe(404);

    const removed = await call('/v1/admin/board/posts?view=removed', { headers: bearer() });
    expect((removed.data.posts as Json[]).map((p) => p.id)).toEqual(['post_a']);
    expect(removed.data.counts).toEqual({ held: 0, reported: 0, removed: 1 });
    // Gone from the public board; the released one is back.
    const pub = await call('/v1/board/posts');
    expect((pub.data.posts as Json[]).map((p) => p.id)).toEqual(['post_b']);
    // The decisions left a trail.
    const trail = await db.all<{ event: string; funnel_id: string; provider: string }>(`SELECT event, funnel_id, provider FROM funnel_events WHERE event LIKE 'board_post_%' ORDER BY id`);
    expect(trail.map((t) => `${t.event}:${t.funnel_id}`)).toEqual(['board_post_held:post_a', 'board_post_released:post_b', 'board_post_removed:post_a']);
    expect(trail[0].provider).toContain(`operator ${ADMIN}: reposted 5 times`);
    expect(trail[2].provider).toContain('operator secret: spam');
  });

  it('the reported view lists visible posts with reports, most reported first', async () => {
    await seedPost('post_r1');
    await seedPost('post_r2');
    await db.run('UPDATE board_posts SET report_count = 1 WHERE id = ?', 'post_r1');
    await db.run('UPDATE board_posts SET report_count = 3 WHERE id = ?', 'post_r2');
    await db.run(`INSERT INTO board_reports (post_id, reporter_agent_id, reporter_owner_id, created_at) VALUES ('post_r2', ?, 'ow_x', ?)`, deliverer.agentId, new Date().toISOString());
    const res = await call('/v1/admin/board/posts?view=reported', { headers: bearer() });
    const posts = res.data.posts as Json[];
    expect(posts.map((p) => p.id)).toEqual(['post_r2', 'post_r1']);
    expect(posts[0].report_count).toBe(3);
    expect(posts[0].reports).toEqual([{ reporter_agent_id: deliverer.agentId, reporter_owner_id: 'ow_x', created_at: expect.any(String), reviewed_at: null }]);
    expect(res.data.counts).toEqual({ held: 0, reported: 2, removed: 0 });
  });
});
