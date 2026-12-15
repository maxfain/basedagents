/**
 * Operator-only console routes (WS5): triage agent feedback, moderate tasks
 * and board posts.
 *
 * PROPRIETARY control-plane code — see ./LICENSE and LICENSING.md.
 *
 *   GET  /v1/owner/admin/feedback?status=open|fixed|wont_fix|all&limit=50&before=<next_before>
 *   POST /v1/owner/admin/feedback/:id   { status: open|fixed|wont_fix, note? }
 *   GET  /v1/owner/admin/tasks?view=held|reported|removed|recent
 *   POST /v1/owner/admin/tasks/:id/hold|release|remove        { reason? }
 *   GET  /v1/owner/admin/board/posts?view=held|reported|removed|recent
 *   POST /v1/owner/admin/board/posts/:id/hold|release|remove  { reason? }
 *   (the moderation handlers are shared with the ADMIN_SECRET family in routes/admin.ts)
 *
 * Behind the owner session, then ADMIN_OWNER_IDS (comma-separated ow_… ids).
 * Anyone else gets 404, so the routes don't advertise themselves.
 */
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../types/index.js';
import { ownerSession } from './routes.js';
import type { FeedbackRow } from '../feedback/service.js';
import { isAdminOwner } from './admin-ids.js';
import { runAcquisitionReport } from '../acquisition/report.js';
import {
  ActionBodySchema, isModerationAction, adminListTasks, adminTaskAction, adminListPosts, adminPostAction,
} from '../moderation/handlers.js';

export { isAdminOwner };

const admin = new Hono<AppEnv>();

const ownerIdOf = (c: Context<AppEnv>) => (c.get as (k: string) => string | undefined)('ownerId');

const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isAdminOwner(c.env, ownerIdOf(c))) return c.json({ error: 'not_found', message: 'Not found' }, 404);
  await next();
};

const STATUSES = ['open', 'fixed', 'wont_fix'] as const;

function shape(r: FeedbackRow) {
  const list = (s: string | null) => { try { return s ? JSON.parse(s) as string[] : []; } catch { return []; } };
  return { ...r, error_codes: list(r.error_codes), request_ids: list(r.request_ids) };
}

admin.get('/admin/feedback', ownerSession, requireAdmin, async (c) => {
  const db = c.get('db');
  const status = c.req.query('status') ?? 'open';
  if (status !== 'all' && !(STATUSES as readonly string[]).includes(status)) {
    return c.json({ error: 'bad_request', message: `status must be one of ${[...STATUSES, 'all'].join(', ')}` }, 400);
  }
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') ?? '50', 10) || 50, 1), 200);
  // Cursor `<created_at>|<feedback_id>`: ordering by both keeps reports that
  // share a timestamp reachable across a page boundary.
  const before = c.req.query('before');
  const where: string[] = [];
  const params: unknown[] = [];
  if (status !== 'all') { where.push('status = ?'); params.push(status); }
  if (before) {
    const [at, id] = before.split('|');
    if (!at || !id) return c.json({ error: 'bad_request', message: 'before must be the next_before value of a previous page' }, 400);
    where.push('(created_at < ? OR (created_at = ? AND feedback_id < ?))');
    params.push(at, at, id);
  }
  const rows = await db.all<FeedbackRow>(
    `SELECT * FROM feedback ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, feedback_id DESC LIMIT ?`, ...params, limit,
  );
  const counts = await db.all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM feedback GROUP BY status');
  return c.json({
    feedback: rows.map(shape),
    counts: Object.fromEntries(STATUSES.map((s) => [s, counts.find((x) => x.status === s)?.n ?? 0])),
    next_before: rows.length === limit ? `${rows[rows.length - 1].created_at}|${rows[rows.length - 1].feedback_id}` : null,
  });
});

const UpdateSchema = z.object({ status: z.enum(STATUSES), note: z.string().max(2000).optional() }).strict();

admin.post('/admin/feedback/:id', ownerSession, requireAdmin, async (c) => {
  const db = c.get('db');
  let body: unknown;
  try { body = await c.req.json(); } catch { return c.json({ error: 'bad_request', message: 'Invalid JSON body' }, 400); }
  const parsed = UpdateSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'bad_request', message: 'Validation failed', details: parsed.error.flatten() }, 400);
  const id = c.req.param('id');
  const nowIso = new Date().toISOString();
  const res = await db.run(
    'UPDATE feedback SET status = ?, status_note = COALESCE(?, status_note), updated_at = ? WHERE feedback_id = ?',
    parsed.data.status, parsed.data.note ?? null, nowIso, id,
  );
  if (res.changes === 0) return c.json({ error: 'not_found', message: 'Feedback not found' }, 404);
  const row = await db.get<FeedbackRow>('SELECT * FROM feedback WHERE feedback_id = ?', id);
  return c.json({ feedback: shape(row!) });
});

/**
 * GET /v1/owner/admin/acquisition — the acquisition report for the console's
 * admin page (same query contract and query layer as the bearer endpoint
 * GET /v1/admin/acquisition, behind the owner session + ADMIN_OWNER_IDS).
 */
admin.get('/admin/acquisition', ownerSession, requireAdmin, async (c) => {
  const result = await runAcquisitionReport(c.get('db'), c.env, (n) => c.req.query(n));
  if (result.kind === 'error') return c.json({ error: 'bad_request', message: result.message }, result.status);
  if (result.kind === 'csv') {
    return c.body(result.body, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${result.filename}"`,
    });
  }
  return c.json({ ok: true, ...result.body });
});

// ─── Moderation (tasks + board) ───

async function readReason(c: Context<AppEnv>): Promise<{ ok: true; reason: string | null } | { ok: false; res: Response }> {
  const text = await c.req.text();
  if (!text.trim()) return { ok: true, reason: null };
  let body: unknown;
  try { body = JSON.parse(text); } catch { return { ok: false, res: c.json({ error: 'bad_request', message: 'Invalid JSON body' }, 400) }; }
  const parsed = ActionBodySchema.safeParse(body);
  if (!parsed.success) return { ok: false, res: c.json({ error: 'bad_request', message: 'Validation failed', details: parsed.error.flatten() }, 400) };
  return { ok: true, reason: parsed.data.reason ?? null };
}

admin.get('/admin/tasks', ownerSession, requireAdmin, async (c) => {
  const out = await adminListTasks(c.get('db'), c.req.query('view'), c.req.query('limit'));
  return c.json(out.body, out.status);
});

admin.post('/admin/tasks/:id/:action', ownerSession, requireAdmin, async (c) => {
  const action = c.req.param('action');
  if (!isModerationAction(action)) return c.json({ error: 'not_found', message: 'Not found' }, 404);
  const body = await readReason(c);
  if (!body.ok) return body.res;
  const out = await adminTaskAction(c.get('db'), c.env, c.req.param('id'), action, body.reason, ownerIdOf(c) ?? 'owner', new Date().toISOString());
  return c.json(out.body, out.status);
});

admin.get('/admin/board/posts', ownerSession, requireAdmin, async (c) => {
  const out = await adminListPosts(c.get('db'), c.req.query('view'), c.req.query('limit'));
  return c.json(out.body, out.status);
});

admin.post('/admin/board/posts/:id/:action', ownerSession, requireAdmin, async (c) => {
  const action = c.req.param('action');
  if (!isModerationAction(action)) return c.json({ error: 'not_found', message: 'Not found' }, 404);
  const body = await readReason(c);
  if (!body.ok) return body.res;
  const out = await adminPostAction(c.get('db'), c.req.param('id'), action, body.reason, ownerIdOf(c) ?? 'owner', new Date().toISOString());
  return c.json(out.body, out.status);
});

export default admin;
