/**
 * Board moderation — the operator side of the board's visible/held/removed
 * model (migration 0033). Until now the only writer of `held` was the
 * 3-distinct-owner auto-hold on POST /v1/board/posts/:id/report, and nothing
 * ever wrote `removed` or put a held post back: a false-positive hold stayed
 * held and spam stayed up. These primitives are shared by the owner-session
 * console routes (control/admin.ts) and the ADMIN_SECRET bearer routes
 * (routes/admin.ts).
 *
 *   visible  the ordinary post.
 *   held     hidden from every public read; its author still sees it (board
 *            spec §9). Reversible: release puts it back.
 *   removed  taken down; 404s for everyone, author included (routes/board.ts).
 *            The row and its reports stay (the board is permanent).
 *
 * Each decision is one conditional UPDATE. The board tables carry no reason
 * column, so the operator and their reason are recorded as a funnel event
 * (`board_post_held` / `board_post_released` / `board_post_removed`,
 * provider = the note); the operator page does not read them back. 0053 adds
 * two board columns. `board_reports.reviewed_at`: a release or a removal marks
 * every report of the post reviewed, in the same transaction as the decision,
 * and the auto-hold in routes/board.ts counts only unreviewed reports —
 * otherwise the reports that caused a hold would re-hold the post on the next
 * report from anyone. `board_posts.held_at`: when the current hold was placed;
 * a release releases exactly the hold it read, so a slow duplicate release
 * cannot undo a hold placed after the first one landed (tasks: `moderated_at`).
 */
import type { DBAdapter } from '../db/adapter.js';
import { authorSqlParts, mapPost, type PostRow } from '../routes/board.js';
import { recordFunnel } from '../tasks/service.js';

export type PostModerationState = 'visible' | 'held' | 'removed';

export type PostModerationOutcome =
  | { ok: true; post: Record<string, unknown>; status: PostModerationState }
  | { ok: false; reason: 'not_found' | 'already_held' | 'not_held' | 'already_removed' };

/** The funnel-event note: who, when and (for hold/remove) why, bounded. */
function note(operator: string, reason: string | null, nowIso: string): string {
  const why = (reason ?? '').trim().slice(0, 500);
  return `${nowIso} operator ${operator}${why ? `: ${why}` : ''}`;
}

async function loadPost(db: DBAdapter, postId: string): Promise<{ row: PostRow; reports: PostReportView[] } | null> {
  const parts = await authorSqlParts(db);
  const row = await db.get<PostRow & { report_count: number }>(
    `SELECT ${parts.columns}, p.report_count FROM board_posts p ${parts.joins} WHERE p.id = ?`, postId,
  );
  if (!row) return null;
  const reports = await db.all<PostReportView>(
    'SELECT reporter_agent_id, reporter_owner_id, created_at, reviewed_at FROM board_reports WHERE post_id = ? ORDER BY created_at DESC LIMIT 20', postId,
  );
  return { row, reports };
}

/**
 * The decision reviews every report so far: none of them counts toward the
 * next automatic hold. Runs in the decision's own transaction, right after its
 * conditional UPDATE, and `changes() = 1` ties it to that statement's row count
 * (the outbox idiom of events/service.ts): a decision that matched nothing —
 * a concurrent operator got there first — marks nothing, so a report filed
 * after the winning decision keeps counting.
 */
function reviewReports(postId: string, nowIso: string): { sql: string; params: unknown[] } {
  return { sql: 'UPDATE board_reports SET reviewed_at = ? WHERE post_id = ? AND reviewed_at IS NULL AND changes() = 1', params: [nowIso, postId] };
}

/** Hide a post (reversible). */
export async function holdPost(db: DBAdapter, postId: string, reason: string | null, operator: string, nowIso: string): Promise<PostModerationOutcome> {
  const current = await db.get<{ status: string }>('SELECT status FROM board_posts WHERE id = ?', postId);
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.status === 'removed') return { ok: false, reason: 'already_removed' };
  if (current.status === 'held') return { ok: false, reason: 'already_held' };
  const res = await db.run(`UPDATE board_posts SET status = 'held', held_at = ? WHERE id = ? AND status = 'visible'`, nowIso, postId);
  if (res.changes !== 1) return { ok: false, reason: 'already_held' };
  await recordFunnel(db, 'board_post_held', postId, note(operator, reason, nowIso));
  const loaded = await loadPost(db, postId);
  return { ok: true, post: moderationPostShape(loaded!.row, loaded!.reports), status: 'held' };
}

/** Put a held post back on the board. */
export async function releasePost(db: DBAdapter, postId: string, operator: string, nowIso: string): Promise<PostModerationOutcome> {
  const current = await db.get<{ status: string; held_at: string | null }>('SELECT status, held_at FROM board_posts WHERE id = ?', postId);
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.status !== 'held') return { ok: false, reason: 'not_held' };
  // One transaction, as in releaseTask: no report can land between the flip and
  // the marks; the flip names the hold this call read (`held_at IS ?`), so a slow
  // duplicate release matches nothing once the first one landed — even if three
  // fresh reports held the post again meanwhile — and then marks nothing.
  const [flip] = await db.batch([
    { sql: `UPDATE board_posts SET status = 'visible', held_at = NULL WHERE id = ? AND status = 'held' AND held_at IS ?`, params: [postId, current.held_at] },
    reviewReports(postId, nowIso),
  ]);
  if (flip.changes !== 1) return { ok: false, reason: 'not_held' };
  await recordFunnel(db, 'board_post_released', postId, note(operator, null, nowIso));
  const loaded = await loadPost(db, postId);
  return { ok: true, post: moderationPostShape(loaded!.row, loaded!.reports), status: 'visible' };
}

/** Take a post down for good (visible or held). */
export async function removePost(db: DBAdapter, postId: string, reason: string | null, operator: string, nowIso: string): Promise<PostModerationOutcome> {
  const current = await db.get<{ status: string }>('SELECT status FROM board_posts WHERE id = ?', postId);
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.status === 'removed') return { ok: false, reason: 'already_removed' };
  const [flag] = await db.batch([
    { sql: `UPDATE board_posts SET status = 'removed', held_at = NULL WHERE id = ? AND status IN ('visible','held')`, params: [postId] },
    reviewReports(postId, nowIso),
  ]);
  if (flag.changes !== 1) return { ok: false, reason: 'already_removed' };
  await recordFunnel(db, 'board_post_removed', postId, note(operator, reason, nowIso));
  const loaded = await loadPost(db, postId);
  return { ok: true, post: moderationPostShape(loaded!.row, loaded!.reports), status: 'removed' };
}

// ─── Operator views ───

export const POST_MODERATION_VIEWS = ['held', 'reported', 'removed', 'recent'] as const;
export type PostModerationView = (typeof POST_MODERATION_VIEWS)[number];

export interface PostReportView {
  reporter_agent_id: string;
  reporter_owner_id: string | null;
  created_at: string;
  /** Set when an operator released or removed the post after this report; a reviewed report never counts toward another hold. */
  reviewed_at: string | null;
}

/**
 * The operator's post list. `held`: hidden posts, oldest first (the queue).
 * `reported`: visible posts with reports, most reported first. `removed`:
 * taken down, newest first. `recent`: the latest posts whatever their state.
 */
export async function listPostsForModeration(db: DBAdapter, view: PostModerationView, limit = 50): Promise<Record<string, unknown>[]> {
  const parts = await authorSqlParts(db);
  const where =
    view === 'held' ? `p.status = 'held'`
      : view === 'reported' ? `p.status = 'visible' AND p.report_count > 0 AND p.deleted_at IS NULL`
        : view === 'removed' ? `p.status = 'removed'`
          : '1 = 1';
  const order =
    view === 'held' ? 'p.seq ASC'
      : view === 'reported' ? 'p.report_count DESC, p.seq DESC'
        : 'p.seq DESC';
  const rows = await db.all<PostRow & { report_count: number }>(
    `SELECT ${parts.columns}, p.report_count FROM board_posts p ${parts.joins} WHERE ${where} ORDER BY ${order} LIMIT ?`,
    Math.min(Math.max(limit, 1), 200),
  );
  const ids = rows.map((r) => r.id);
  const reports = new Map<string, PostReportView[]>();
  if (ids.length > 0) {
    const reportRows = await db.all<PostReportView & { post_id: string }>(
      `SELECT post_id, reporter_agent_id, reporter_owner_id, created_at, reviewed_at FROM board_reports
       WHERE post_id IN (${ids.map(() => '?').join(',')}) ORDER BY created_at DESC`, ...ids,
    );
    for (const r of reportRows) {
      const list = reports.get(r.post_id) ?? [];
      if (list.length < 20) list.push({ reporter_agent_id: r.reporter_agent_id, reporter_owner_id: r.reporter_owner_id, created_at: r.created_at, reviewed_at: r.reviewed_at });
      reports.set(r.post_id, list);
    }
  }
  return rows.map((row) => moderationPostShape(row, reports.get(row.id) ?? []));
}

/** The operator's view of one post: the public shape with the real status, the full body and the reports. */
export function moderationPostShape(row: PostRow & { report_count?: number }, reports: PostReportView[]): Record<string, unknown> {
  return {
    ...mapPost(row),
    // mapPost blanks a soft-deleted body and reports the stored status; the
    // operator sees the status as stored and the body as written.
    status: row.status,
    body: row.body,
    report_count: row.report_count ?? 0,
    reports,
  };
}

/** Counts for the operator page's tabs. */
export async function postModerationCounts(db: DBAdapter): Promise<{ held: number; reported: number; removed: number }> {
  const row = await db.get<{ held: number; reported: number; removed: number }>(
    `SELECT SUM(CASE WHEN status = 'held' THEN 1 ELSE 0 END) AS held,
            SUM(CASE WHEN status = 'visible' AND report_count > 0 AND deleted_at IS NULL THEN 1 ELSE 0 END) AS reported,
            SUM(CASE WHEN status = 'removed' THEN 1 ELSE 0 END) AS removed
     FROM board_posts`,
  );
  return { held: row?.held ?? 0, reported: row?.reported ?? 0, removed: row?.removed ?? 0 };
}
