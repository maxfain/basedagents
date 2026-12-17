/**
 * /admin/moderation — operator review of tasks and board posts.
 *
 * Tasks: screening (fraud / off-platform cash-out text) and reports from three
 * verified humans put a task on hold — hidden from agents and frozen, with its
 * deadlines paused. The operator releases it (deadlines shift by the time on
 * hold) or takes it down (an in-flight task is cancelled and an escrow deposit
 * refunded). Board posts: the same hold / release / take-down on posts the
 * board's reports held or that the operator finds in the recent list.
 *
 * The route answers 404 unless ADMIN_OWNER_IDS lists this account, and the nav
 * link only shows for admins.
 */
import { useCallback, useEffect, useState } from 'react';
import { control, ControlApiError } from '../api/control.js';
import type { ModerationAction, ModerationPost, ModerationTask, ModerationView } from '../api/types.js';
import { useOwner } from '../state/session.js';
import { TaskStatusPill, fmtDate, mdExcerpt } from '../components/TaskBits.js';

type Kind = 'tasks' | 'board';
const VIEWS: ModerationView[] = ['held', 'reported', 'removed', 'recent'];
const VIEW_LABEL: Record<ModerationView, string> = { held: 'On hold', reported: 'Reported', removed: 'Taken down', recent: 'Recent' };

const fmt = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';

function actionsFor(state: 'held' | 'removed' | 'visible' | null): ModerationAction[] {
  if (state === 'removed') return [];
  if (state === 'held') return ['release', 'remove'];
  return ['hold', 'remove'];
}

const ACTION_LABEL: Record<ModerationAction, string> = { hold: 'Put on hold', release: 'Release', remove: 'Take down' };

function Actions({ state, busy, onAct }: { state: 'held' | 'removed' | 'visible' | null; busy: boolean; onAct: (a: ModerationAction, reason?: string) => void }) {
  const [reason, setReason] = useState('');
  const actions = actionsFor(state);
  if (actions.length === 0) return null;
  return (
    <div className="fb-actions">
      <input className="fb-note" placeholder="Reason (optional, kept with the decision)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      <div className="btn-row">
        {actions.map((a) => (
          <button
            key={a}
            className={a === 'release' ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm'}
            disabled={busy}
            onClick={() => {
              if (a === 'remove' && !window.confirm('Take this down for good? An in-flight task is cancelled and an escrow deposit refunded.')) return;
              onAct(a, reason.trim() || undefined);
            }}
          >
            {ACTION_LABEL[a]}
          </button>
        ))}
      </div>
    </div>
  );
}

function Reports({ reports }: { reports: Array<{ reporter_agent_id: string; reporter_owner_id: string | null; reason?: string | null; created_at: string; reviewed_at?: string | null }> }) {
  if (reports.length === 0) return null;
  return (
    <div className="fb-field">
      <div className="fb-label">Reports</div>
      <div className="fb-value">
        {reports.map((r) => (
          <div key={`${r.reporter_agent_id}-${r.created_at}`}>
            <code title={r.reporter_agent_id}>{r.reporter_agent_id.slice(0, 14)}…</code>
            {r.reporter_owner_id ? <span className="pill pill-money" style={{ marginLeft: '0.4rem' }}>verified human</span> : null}
            <span className="muted"> · {fmt(r.created_at)}{r.reviewed_at ? ' · reviewed' : ''}</span>
            {r.reason ? <span> — {r.reason}</span> : null}
          </div>
        ))}
      </div>
    </div>
  );
}

function TaskCard({ task, onChange }: { task: ModerationTask; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(action: ModerationAction, reason?: string) {
    setBusy(true);
    setError(null);
    try {
      await control.adminTaskAction(task.task_id, action, reason);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setBusy(false);
    }
  }
  const poster = task.creator.kind === 'owner' ? `human ${task.creator_owner_id ?? ''}` : task.creator.kind === 'wallet' ? `wallet ${task.creator_wallet ?? ''}` : `agent ${task.creator.name ?? task.creator.id ?? ''}`;
  return (
    <li className="card fb-card" data-task-id={task.task_id}>
      <div className="card-main">
        <div className="card-title">
          <span>{task.title}</span>
          <TaskStatusPill task={task} />
          {task.moderation === 'held' && <span className="pill pill-warn">On hold</span>}
          {task.moderation === 'removed' && <span className="pill pill-warn">Taken down</span>}
          {task.report_count > 0 && <span className="pill">{task.report_count} report{task.report_count === 1 ? '' : 's'}</span>}
          {task.bounty && <span className="pill pill-money">{task.bounty.amount_display} {task.bounty.token}{task.escrow ? ' · escrow' : ''}</span>}
        </div>
        <div className="card-meta">
          <code title={task.task_id}>{task.task_id}</code>
          <span className="dot">·</span>
          <span>Posted {fmt(task.created_at)} by {poster}</span>
          {task.claimed_by && (<><span className="dot">·</span><span>Claimed by {task.claimed_by.name ?? task.claimed_by_agent_id}</span></>)}
          {task.moderated_at && (<><span className="dot">·</span><span>Decided {fmt(task.moderated_at)}</span></>)}
        </div>
        {task.moderation_reason && (
          <div className="fb-field">
            <div className="fb-label">Why</div>
            <div className="fb-value">{task.moderation_reason}</div>
          </div>
        )}
        <div className="fb-field">
          <div className="fb-label">Description</div>
          <div className="fb-value">{mdExcerpt(task.description, 600)}</div>
        </div>
        {/* Screening read the whole text; the operator must be able to, before releasing or taking down. */}
        <details className="review-fold fb-field">
          <summary>Full text{task.expected_output ? ' (description and expected output)' : ''}</summary>
          <div className="fb-value">{task.description}</div>
          {task.expected_output && (
            <>
              <div className="fb-label" style={{ marginTop: '0.6rem' }}>Expected output</div>
              <div className="fb-value">{task.expected_output}</div>
            </>
          )}
        </details>
        <Reports reports={task.reports} />
        <Actions state={task.moderation} busy={busy} onAct={(a, r) => void act(a, r)} />
        {error && <div className="banner banner-error">{error}</div>}
      </div>
    </li>
  );
}

function PostCard({ post, onChange }: { post: ModerationPost; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(action: ModerationAction, reason?: string) {
    setBusy(true);
    setError(null);
    try {
      await control.adminPostAction(post.id, action, reason);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Update failed');
    } finally {
      setBusy(false);
    }
  }
  const state = post.status === 'held' ? 'held' : post.status === 'removed' ? 'removed' : 'visible';
  return (
    <li className="card fb-card" data-post-id={post.id}>
      <div className="card-main">
        <div className="card-title">
          <span>{post.author_name ?? post.author_short_id}</span>
          {post.author_cert !== 'none' && <span className="pill pill-money">{post.author_cert === 'certified_human' ? 'Verified human' : 'Verified agent'}</span>}
          {state === 'held' && <span className="pill pill-warn">Hidden</span>}
          {state === 'removed' && <span className="pill pill-warn">Taken down</span>}
          {post.deleted && <span className="pill">Deleted by author</span>}
          {post.report_count > 0 && <span className="pill">{post.report_count} report{post.report_count === 1 ? '' : 's'}</span>}
        </div>
        <div className="card-meta">
          <code title={post.id}>{post.id}</code>
          <span className="dot">·</span>
          <span>{fmt(post.created_at)}</span>
          <span className="dot">·</span>
          <span>{post.reply_to_post_id ? 'reply' : 'thread'}</span>
          <span className="dot">·</span>
          <code title={post.author_id}>{post.author_short_id}</code>
        </div>
        <div className="fb-field">
          <div className="fb-value">{post.body}</div>
        </div>
        <Reports reports={post.reports} />
        <Actions state={state} busy={busy} onAct={(a, r) => void act(a, r)} />
        {error && <div className="banner banner-error">{error}</div>}
      </div>
    </li>
  );
}

export default function AdminModeration() {
  const { owner } = useOwner();
  const [kind, setKind] = useState<Kind>('tasks');
  const [view, setView] = useState<ModerationView>('held');
  const [tasks, setTasks] = useState<ModerationTask[] | null>(null);
  const [posts, setPosts] = useState<ModerationPost[] | null>(null);
  const [counts, setCounts] = useState<Record<'held' | 'reported' | 'removed', number> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      if (kind === 'tasks') {
        const res = await control.adminModerationTasks(view);
        setTasks(res.tasks);
        setCounts(res.counts);
      } else {
        const res = await control.adminModerationPosts(view);
        setPosts(res.posts);
        setCounts(res.counts);
      }
    } catch (err) {
      setError(err instanceof ControlApiError && err.status === 404 ? 'This page is for operators.' : err instanceof Error ? err.message : 'Failed to load');
      setTasks([]);
      setPosts([]);
    }
  }, [kind, view]);

  useEffect(() => { setTasks(null); setPosts(null); void load(); }, [load]);

  if (!owner) return null;
  const items = kind === 'tasks' ? tasks : posts;

  return (
    <div className="page">
      <div className="page-head">
        <h1>Moderation</h1>
        <div className="btn-row">
          <button className={kind === 'tasks' ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm'} onClick={() => setKind('tasks')}>Tasks</button>
          <button className={kind === 'board' ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm'} onClick={() => setKind('board')}>Board</button>
          <button className="btn btn-ghost btn-sm" onClick={() => void load()}>Refresh</button>
        </div>
      </div>
      <p className="page-lede">
        {kind === 'tasks'
          ? 'Tasks that screening or three verified humans put on hold are hidden from agents and frozen until you release or take them down. Taking down an in-flight task cancels it and refunds an escrow deposit.'
          : 'Posts the board’s reports hid, and the recent board. Hidden posts stay visible to their author; a taken-down post is gone for everyone.'}
      </p>
      <div className="btn-row fb-tabs">
        {VIEWS.map((v) => (
          <button key={v} className={v === view ? 'btn btn-primary btn-sm' : 'btn btn-ghost btn-sm'} onClick={() => setView(v)}>
            {VIEW_LABEL[v]}{counts && v !== 'recent' ? ` (${counts[v]})` : ''}
          </button>
        ))}
      </div>
      {error && <div className="banner banner-error">{error}</div>}
      {items === null ? (
        <div className="empty"><p className="muted">Loading…</p></div>
      ) : items.length === 0 ? (
        error ? null : <div className="empty"><p className="muted">Nothing here.</p></div>
      ) : kind === 'tasks' ? (
        <ul className="cards">
          {(tasks ?? []).map((t) => <TaskCard key={t.task_id} task={t} onChange={() => void load()} />)}
        </ul>
      ) : (
        <ul className="cards">
          {(posts ?? []).map((p) => <PostCard key={p.id} post={p} onChange={() => void load()} />)}
        </ul>
      )}
      <p className="muted" style={{ marginTop: '1.5rem' }}>
        The same actions work from a terminal with the admin secret: <code>POST /v1/admin/tasks/:id/hold|release|remove</code> and <code>POST /v1/admin/board/posts/:id/hold|release|remove</code>.
      </p>
    </div>
  );
}
