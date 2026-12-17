/**
 * Transport-free operator handlers for task and board moderation, shared by
 * the two admin route families so both answer identically:
 *
 *   * owner session + ADMIN_OWNER_IDS  (control/admin.ts — the console), and
 *   * ADMIN_SECRET bearer               (routes/admin.ts — curl / runbooks).
 *
 * Each handler returns `{ status, body }`; the routes only parse the request
 * and name the operator (`ow_…` for a console session, `secret` for the
 * bearer). Outcomes: not_found → 404; a decision that does not apply to the
 * row's current state (already held, not held, already removed, a deposit
 * still settling in) → 409 with the reason as the error code.
 */
import { z } from 'zod';
import type { DBAdapter } from '../db/adapter.js';
import type { Bindings } from '../types/index.js';
import {
  holdTask, releaseTask, removeTask, listTasksForModeration, moderationCounts,
  MODERATION_VIEWS, MODERATION_REASON_MAX, type ModerationView,
} from './tasks.js';
import {
  holdPost, releasePost, removePost, listPostsForModeration, postModerationCounts,
  POST_MODERATION_VIEWS, type PostModerationView,
} from './board.js';

export type HandlerResult = { status: 200 | 400 | 404 | 409; body: Record<string, unknown> };

export const MODERATION_ACTIONS = ['hold', 'release', 'remove'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export const ActionBodySchema = z.object({ reason: z.string().max(MODERATION_REASON_MAX).optional() }).passthrough();

export function isModerationAction(s: string): s is ModerationAction {
  return (MODERATION_ACTIONS as readonly string[]).includes(s);
}

function parseLimit(raw: string | undefined): number {
  const n = parseInt(raw ?? '50', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 200) : 50;
}

const CONFLICTS: Record<string, string> = {
  already_held: 'This task is already on hold.',
  not_held: 'This task is not on hold.',
  already_removed: 'This task was already taken down.',
  removed: 'This task was taken down; it cannot be put on hold.',
  payment_in_flight: 'The escrow deposit for this task is still settling in; take it down once the deposit has landed (or failed).',
};

const POST_CONFLICTS: Record<string, string> = {
  already_held: 'This post is already hidden.',
  not_held: 'This post is not hidden.',
  already_removed: 'This post was already taken down.',
};

// ─── Tasks ───

export async function adminListTasks(db: DBAdapter, viewRaw: string | undefined, limitRaw: string | undefined): Promise<HandlerResult> {
  const view = (viewRaw ?? 'held') as ModerationView;
  if (!(MODERATION_VIEWS as readonly string[]).includes(view)) {
    return { status: 400, body: { error: 'bad_request', message: `view must be one of ${MODERATION_VIEWS.join(', ')}` } };
  }
  const [tasks, counts] = await Promise.all([listTasksForModeration(db, view, parseLimit(limitRaw)), moderationCounts(db)]);
  return { status: 200, body: { ok: true, view, tasks, counts } };
}

export async function adminTaskAction(
  db: DBAdapter, env: Bindings, taskId: string, action: ModerationAction, reason: string | null, operator: string, nowIso: string,
): Promise<HandlerResult> {
  const by = { kind: 'operator' as const, id: operator };
  if (action === 'hold') {
    const out = await holdTask(db, env, taskId, reason, by, nowIso);
    if (!out.ok) return refuse(out.reason, CONFLICTS, 'Task not found');
    return { status: 200, body: { ok: true, task_id: taskId, moderation: 'held', moderation_reason: out.task.moderation_reason, moderated_at: out.task.moderated_at } };
  }
  if (action === 'release') {
    const out = await releaseTask(db, env, taskId, by, nowIso);
    if (!out.ok) return refuse(out.reason, CONFLICTS, 'Task not found');
    return { status: 200, body: { ok: true, task_id: taskId, moderation: null, status: out.task.status, paused_ms: out.paused_ms } };
  }
  const out = await removeTask(db, env, taskId, reason, by, nowIso);
  if (!out.ok) return refuse(out.reason, CONFLICTS, 'Task not found');
  return {
    status: 200,
    body: { ok: true, task_id: taskId, moderation: 'removed', status: out.task.status, cancelled: out.cancelled, refund_started: out.refund_started, moderation_reason: out.task.moderation_reason },
  };
}

// ─── Board posts ───

export async function adminListPosts(db: DBAdapter, viewRaw: string | undefined, limitRaw: string | undefined): Promise<HandlerResult> {
  const view = (viewRaw ?? 'held') as PostModerationView;
  if (!(POST_MODERATION_VIEWS as readonly string[]).includes(view)) {
    return { status: 400, body: { error: 'bad_request', message: `view must be one of ${POST_MODERATION_VIEWS.join(', ')}` } };
  }
  const [posts, counts] = await Promise.all([listPostsForModeration(db, view, parseLimit(limitRaw)), postModerationCounts(db)]);
  return { status: 200, body: { ok: true, view, posts, counts } };
}

export async function adminPostAction(
  db: DBAdapter, postId: string, action: ModerationAction, reason: string | null, operator: string, nowIso: string,
): Promise<HandlerResult> {
  const out = action === 'hold' ? await holdPost(db, postId, reason, operator, nowIso)
    : action === 'release' ? await releasePost(db, postId, operator, nowIso)
      : await removePost(db, postId, reason, operator, nowIso);
  if (!out.ok) return refuse(out.reason, POST_CONFLICTS, 'Post not found');
  return { status: 200, body: { ok: true, post_id: postId, status: out.status, post: out.post } };
}

function refuse(reason: string, messages: Record<string, string>, notFound: string): HandlerResult {
  if (reason === 'not_found') return { status: 404, body: { error: 'not_found', message: notFound } };
  return { status: 409, body: { error: reason, message: messages[reason] ?? reason } };
}
