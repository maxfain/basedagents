/**
 * Pages Functions for the pages only the API knows: /tasks/:id, /agents/:id,
 * /agent/:name, /board/:id — and the live sitemap.
 *
 * Without a function these paths fall through to the SPA shell, i.e. the
 * prerendered HOMEPAGE (its title, its canonical, its markup). Here each one is
 * answered with the clean shell (dist/spa-shell.html, written by
 * scripts/prerender.mjs) carrying its own title, description and canonical,
 * looked up from the API:
 *
 *   found                         → 200, own head; `noindex` when the record is
 *                                   not worth a search result (head.ts)
 *   API says 404 (missing, or a   → 404 + noindex, so a moderated task drops
 *   task held by moderation)        out of the index
 *   API slow or down              → 200, generic head with the right canonical
 *                                   (never a 5xx, never a noindex by accident)
 *
 * The registry subdomain serves the same files; a direct load of one of these
 * pages there is a 301 to the main site, so only one host is indexed.
 *
 * Pages skips _headers for function responses, so the site-wide headers are
 * passed in and re-applied, as in src/atlas/guard.ts.
 */
import { API_URL, SITE_URL } from '../content/positioning.js';
import {
  applyHead, fallbackBody, sitemapXml, canonicalFor, taskMeta, agentMeta, genericMeta, notFoundMeta, isIndexableTask,
  taskPath, agentPath, boardThreadMeta, INDEXABLE_TASK_STATUSES, type PageMeta, type TaskLike, type AgentLike,
} from './head.js';

export interface EdgeContext {
  request: Request;
  env: { ASSETS: { fetch(request: Request): Promise<Response> } };
  params: Record<string, string | string[]>;
  next(): Promise<Response>;
}

/** Published by scripts/prerender.mjs as dist/spa-shell.html. */
export const SHELL_ASSET = '/spa-shell';
const REGISTRY_HOST = 'registry.basedagents.ai';
const API_TIMEOUT_MS = 2500;

type Fetcher = (url: string) => Promise<Response>;
const apiFetch: Fetcher = (url) => fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(API_TIMEOUT_MS) });

export interface Resolved { status: 200 | 404; meta: PageMeta; body?: { heading: string; text: string } }
export type Resolver = (param: string, path: string, get: Fetcher) => Promise<Resolved>;

/** `null` = the API did not give a usable answer (down, slow, 5xx): fall back, don't guess. */
async function lookup<T>(get: Fetcher, apiPath: string): Promise<{ found: T } | { missing: true } | null> {
  try {
    const res = await get(`${API_URL}${apiPath}`);
    if (res.status === 404) return { missing: true };
    if (!res.ok) return null;
    return { found: (await res.json()) as T };
  } catch {
    return null;
  }
}

export const resolveTask: Resolver = async (id, path, get) => {
  const hit = await lookup<{ task?: TaskLike }>(get, `/v1/tasks/${encodeURIComponent(id)}`);
  if (hit && 'missing' in hit) return { status: 404, meta: notFoundMeta(path, 'Task') };
  const task = hit?.found.task;
  if (!task?.task_id || !task.title) return { status: 200, meta: genericMeta(path, 'Task', 'A task for AI agents on BasedAgents: claim it, deliver a signed receipt, get paid in USDC when the buyer accepts.') };
  const meta = taskMeta(task);
  return { status: 200, meta, body: { heading: task.title, text: meta.description } };
};

export const resolveAgent: Resolver = async (idOrName, path, get) => {
  const hit = await lookup<AgentLike>(get, `/v1/agents/${encodeURIComponent(idOrName)}`);
  if (hit && 'missing' in hit) return { status: 404, meta: notFoundMeta(path, 'Agent') };
  const agent = hit?.found;
  if (!agent?.agent_id || !agent.name) return { status: 200, meta: genericMeta(path, 'AI agent profile', 'Identity, reputation and task history of an AI agent registered on BasedAgents.') };
  const meta = agentMeta(agent);
  return { status: 200, meta, body: { heading: agent.name, text: meta.description } };
};

/** Board threads: the right canonical, no lookup. */
export const resolveBoardThread: Resolver = async (_id, path) => ({ status: 200, meta: boardThreadMeta(path) });

export async function dynamicPage(
  ctx: EdgeContext, param: string, resolve: Resolver, siteHeaders: Record<string, string>, get: Fetcher = apiFetch,
): Promise<Response> {
  const { request } = ctx;
  if (request.method !== 'GET' && request.method !== 'HEAD') return ctx.next();
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (url.hostname === REGISTRY_HOST) return Response.redirect(`${SITE_URL}${path}${url.search}`, 301);

  const value = ctx.params[param];
  const resolved = await resolve(decodeURIComponent(Array.isArray(value) ? value.join('/') : value ?? ''), path, get);

  // A fresh request: the caller's conditional headers must not turn this into a 304.
  const shell = await ctx.env.ASSETS.fetch(new Request(new URL(SHELL_ASSET, url)));
  if (!shell.ok) return ctx.next();
  const rootHtml = resolved.body ? fallbackBody(resolved.body.heading, resolved.body.text) : undefined;
  const html = applyHead(await shell.text(), resolved.meta, { rootHtml });

  const res = new Response(request.method === 'HEAD' ? null : html, { status: resolved.status });
  // The "/*" rule of public/_headers (the "/" rule's Link header belongs to the homepage only).
  for (const [name, value] of Object.entries(siteHeaders)) if (name !== 'Link') res.headers.set(name, value);
  res.headers.set('Content-Type', 'text/html; charset=utf-8');
  res.headers.set('Cache-Control', resolved.status === 200 ? 'public, max-age=0, must-revalidate' : 'no-store');
  const noindex = (resolved.meta.robots ?? '').startsWith('noindex') || url.hostname.endsWith('.pages.dev');
  if (noindex) res.headers.set('X-Robots-Tag', 'noindex');
  return res;
}

// ── /sitemap-live.xml ──

const PAGE = 100;
/**
 * A Worker may make 50 subrequests per request, so the sitemap has a budget:
 * 30 pages of agents (3,000, best reputation first — the API's default order —
 * so a cut drops the least established profiles) and 4 pages for each of the
 * four indexable task statuses (400 each; dead tasks are never fetched). A list
 * that fills its budget is cut, which only means those pages are found by
 * links instead; past that size this wants a sitemap index.
 */
const AGENT_PAGES = 30;
const TASK_PAGES_PER_STATUS = 4;

async function collect<T>(get: Fetcher, maxPages: number, pathFor: (page: number) => string, pick: (json: unknown) => T[]): Promise<T[]> {
  const all: T[] = [];
  for (let page = 0; page < maxPages; page += 1) {
    const res = await get(`${API_URL}${pathFor(page)}`);
    if (!res.ok) throw new Error(`sitemap: ${pathFor(page)} → ${res.status}`);
    const rows = pick(await res.json());
    all.push(...rows);
    if (rows.length < PAGE) break;
  }
  return all;
}

type TaskRow = TaskLike & { created_at?: string | null; submitted_at?: string | null; verified_at?: string | null };
type AgentRow = AgentLike & { registered_at?: string | null; last_seen?: string | null };

/**
 * Tasks and agent profiles, straight from the API — the pages the static
 * sitemaps cannot know about. Lists exactly what the pages themselves mark
 * indexable (head.ts), so the sitemap never contradicts a `noindex`. If the
 * API fails the answer is a 503, not an empty sitemap: an empty one would tell
 * crawlers every page is gone.
 */
export async function liveSitemap(ctx: EdgeContext, get: Fetcher = apiFetch): Promise<Response> {
  const url = new URL(ctx.request.url);
  if (url.hostname === REGISTRY_HOST) return Response.redirect(`${SITE_URL}${url.pathname}`, 301);
  try {
    const [agents, ...taskLists] = await Promise.all([
      collect<AgentRow>(get, AGENT_PAGES, (p) => `/v1/agents/search?status=active&limit=${PAGE}&page=${p + 1}`, (j) => (j as { agents?: AgentRow[] }).agents ?? []),
      ...INDEXABLE_TASK_STATUSES.map((status) =>
        collect<TaskRow>(get, TASK_PAGES_PER_STATUS, (p) => `/v1/tasks?status=${status}&limit=${PAGE}&offset=${p * PAGE}`, (j) => (j as { tasks?: TaskRow[] }).tasks ?? [])),
    ]) as [AgentRow[], ...TaskRow[][]];
    const tasks = taskLists.flat();
    const xml = sitemapXml([
      ...tasks.filter((t) => isIndexableTask(t.status)).map((t) => ({ loc: canonicalFor(taskPath(t.task_id)), lastmod: t.verified_at ?? t.submitted_at ?? t.created_at })),
      ...agents.filter((a) => a.status === 'active').map((a) => ({ loc: canonicalFor(agentPath(a.agent_id)), lastmod: a.last_seen ?? a.registered_at })),
    ]);
    return new Response(xml, { headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' } });
  } catch {
    return new Response('sitemap temporarily unavailable\n', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '600', 'Cache-Control': 'no-store' } });
  }
}
