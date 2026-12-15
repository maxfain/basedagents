/**
 * Operator moderation behind the ADMIN_SECRET bearer (lib/admin-auth.ts) —
 * the curl / runbook family. The console reaches the same handlers through
 * the owner session + ADMIN_OWNER_IDS family in control/admin.ts.
 *
 *   GET  /v1/admin/tasks?view=held|reported|removed|recent&limit=50
 *   POST /v1/admin/tasks/:id/hold      { reason? }   hide + freeze (reversible)
 *   POST /v1/admin/tasks/:id/release                 put it back; deadlines shift by the time on hold
 *   POST /v1/admin/tasks/:id/remove    { reason? }   take it down; in-flight → cancelled, escrow refunded
 *   GET  /v1/admin/board/posts?view=held|reported|removed|recent&limit=50
 *   POST /v1/admin/board/posts/:id/hold|release|remove { reason? }
 *
 * Fail closed like the other bearer endpoints: no ADMIN_SECRET → 403, a wrong
 * token → 401. The operator is recorded as `secret`.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types/index.js';
import { requireAdmin } from '../lib/admin-auth.js';
import {
  ActionBodySchema, isModerationAction, adminListTasks, adminTaskAction, adminListPosts, adminPostAction,
} from '../moderation/handlers.js';

const app = new Hono<AppEnv>();

async function readReason(c: Parameters<typeof requireAdmin>[0]): Promise<{ ok: true; reason: string | null } | { ok: false; res: Response }> {
  const text = await c.req.text();
  if (!text.trim()) return { ok: true, reason: null };
  let body: unknown;
  try { body = JSON.parse(text); } catch { return { ok: false, res: c.json({ error: 'bad_request', message: 'Invalid JSON body' }, 400) }; }
  const parsed = ActionBodySchema.safeParse(body);
  if (!parsed.success) return { ok: false, res: c.json({ error: 'bad_request', message: 'Validation failed', details: parsed.error.flatten() }, 400) };
  return { ok: true, reason: parsed.data.reason ?? null };
}

app.get('/admin/tasks', async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const out = await adminListTasks(c.get('db'), c.req.query('view'), c.req.query('limit'));
  return c.json(out.body, out.status);
});

app.post('/admin/tasks/:id/:action', async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const action = c.req.param('action');
  if (!isModerationAction(action)) return c.json({ error: 'not_found', message: 'Route not found' }, 404);
  const body = await readReason(c);
  if (!body.ok) return body.res;
  const out = await adminTaskAction(c.get('db'), c.env, c.req.param('id'), action, body.reason, 'secret', new Date().toISOString());
  return c.json(out.body, out.status);
});

app.get('/admin/board/posts', async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const out = await adminListPosts(c.get('db'), c.req.query('view'), c.req.query('limit'));
  return c.json(out.body, out.status);
});

app.post('/admin/board/posts/:id/:action', async (c) => {
  const denied = requireAdmin(c);
  if (denied) return denied;
  const action = c.req.param('action');
  if (!isModerationAction(action)) return c.json({ error: 'not_found', message: 'Route not found' }, 404);
  const body = await readReason(c);
  if (!body.ok) return body.res;
  const out = await adminPostAction(c.get('db'), c.req.param('id'), action, body.reason, 'secret', new Date().toISOString());
  return c.json(out.body, out.status);
});

export default app;
