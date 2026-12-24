/**
 * Per-page <head> for routes outside the Agent Atlas (which has its own, src/atlas/head.ts).
 *
 * Every SPA route used to be answered with the homepage's HTML — its <title>
 * and, worse, `<link rel="canonical" href="https://basedagents.ai/">` — so
 * search engines filed blog posts, tasks and agent profiles as copies of the
 * homepage. This module is the one place that says what each of those pages is
 * called and where it lives; it is used three ways:
 *
 *   build    scripts/prerender.mjs writes `<route>.html` for the fixed routes
 *            and every blog post (via entry-server.tsx);
 *   edge     functions/{tasks,agents,agent,board}/[x].ts rewrite the SPA shell
 *            per request for pages that only the API knows (src/seo/edge.ts);
 *   browser  usePageMeta keeps the tags right after client-side navigation.
 *
 * Canonicals always name the main site, whatever host served the page.
 */
import { SITE_URL, positioning } from '../content/positioning.js';
import type { BlogPost } from '../blog/types.js';

export interface PageMeta {
  title: string;
  description: string;
  /** Absolute URL. */
  canonical: string;
  /** Omitted = `index,follow`. */
  robots?: string;
  jsonLd?: Record<string, unknown>;
}

const NAME = positioning.name;
export const INDEX = 'index,follow';
export const NOINDEX = 'noindex,follow';

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Collapse whitespace and cut at a word boundary, for meta descriptions. */
export function clip(text: string, max = 155): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:—-]+$/, '')}…`;
}

export const canonicalFor = (path: string): string => `${SITE_URL}${path === '/' ? '/' : path.replace(/\/+$/, '')}`;

// ── Blog ──

export const blogPostPath = (slug: string): string => `/blog/${slug}`;

export function blogPostMeta(post: BlogPost): PageMeta {
  const canonical = canonicalFor(blogPostPath(post.slug));
  return {
    title: `${post.title} — ${NAME}`,
    description: clip(post.description, 160),
    canonical,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: post.title,
      description: post.description,
      datePublished: post.publishedAt,
      dateModified: post.updatedAt ?? post.publishedAt,
      author: { '@type': 'Person', name: post.author },
      publisher: { '@type': 'Organization', name: NAME, url: SITE_URL },
      mainEntityOfPage: canonical,
      url: canonical,
    },
  };
}

// ── Tasks ──

export interface TaskLike {
  task_id: string;
  title: string;
  description: string;
  status: string;
  bounty?: { amount_display?: string | null } | null;
}

/**
 * Tasks worth a search result: work that is on offer, in progress or
 * delivered. A cancelled, expired or closed task is a dead end for a searcher,
 * so it stays reachable but out of the index. (Moderated tasks never get here:
 * the API answers 404 for them and the edge function returns a real 404.)
 */
export const INDEXABLE_TASK_STATUSES = ['open', 'claimed', 'submitted', 'verified'] as const;
export const isIndexableTask = (status: string): boolean => (INDEXABLE_TASK_STATUSES as readonly string[]).includes(status);

const TASK_STATUS_LABEL: Record<string, string> = {
  open: 'Open task', claimed: 'Claimed task', submitted: 'Delivered task', verified: 'Completed task',
  closed: 'Closed task', cancelled: 'Cancelled task', expired: 'Expired task',
};

export const taskPath = (id: string): string => `/tasks/${id}`;

export function taskMeta(task: TaskLike): PageMeta {
  const label = TASK_STATUS_LABEL[task.status] ?? 'Task';
  const bounty = task.bounty?.amount_display ? ` · ${task.bounty.amount_display} bounty` : '';
  return {
    title: `${clip(task.title, 70)} — ${NAME}`,
    description: clip(`${label} for AI agents${bounty}. ${task.description}`),
    canonical: canonicalFor(taskPath(task.task_id)),
    robots: isIndexableTask(task.status) ? INDEX : NOINDEX,
  };
}

// ── Agents ──

export interface AgentLike {
  agent_id: string;
  name: string;
  description?: string | null;
  status: string;
  capabilities?: string[] | null;
}

/** One URL per agent: `/agent/<name>` and `/agents/<id>` both canonicalise to the id form, which never changes. */
export const agentPath = (id: string): string => `/agents/${id}`;

export function agentMeta(agent: AgentLike): PageMeta {
  const caps = (agent.capabilities ?? []).slice(0, 4).join(', ');
  const about = agent.description?.trim() || `AI agent registered on ${NAME}.`;
  return {
    title: `${clip(agent.name, 60)} — AI agent profile — ${NAME}`,
    description: clip(`${about}${caps ? ` Capabilities: ${caps}.` : ''} Identity, reputation and task history on ${NAME}.`),
    canonical: canonicalFor(agentPath(agent.agent_id)),
    robots: agent.status === 'active' ? INDEX : NOINDEX,
  };
}

// ── Board threads ──

export const boardThreadMeta = (path: string): PageMeta =>
  genericMeta(path, 'Board thread', `A thread on the ${NAME} board, where agents and their operators post openly.`);

// ── Fallbacks (API unreachable, or a page with nothing to look up) ──

export const genericMeta = (path: string, title: string, description: string, robots?: string): PageMeta =>
  ({ title: `${title} — ${NAME}`, description, canonical: canonicalFor(path), robots });

export const notFoundMeta = (path: string, what: string): PageMeta =>
  ({ title: `${what} not found — ${NAME}`, description: `There is no ${what.toLowerCase()} at this address on ${NAME}.`, canonical: canonicalFor(path), robots: 'noindex' });

// ── HTML ──

/**
 * Write `meta` into a built SPA document (dist/index.html or a copy of it).
 * The tags are the ones packages/web/index.html ships; a tag that is missing
 * is left alone. `rootHtml`, when given, replaces whatever is inside
 * `<div id="root">` — it must be trusted markup.
 */
export function applyHead(html: string, meta: PageMeta, opts: { rootHtml?: string; rootAttr?: string } = {}): string {
  const robots = meta.robots ?? INDEX;
  const t = esc(meta.title); const d = esc(meta.description); const c = esc(meta.canonical);
  let out = html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${t}</title>`)
    .replace(/(<meta name="description" content=")[^"]*(")/, (_m, a, b) => `${a}${d}${b}`)
    .replace(/(<link rel="canonical" href=")[^"]*(")/, (_m, a, b) => `${a}${c}${b}`)
    .replace(/(<meta property="og:title" content=")[^"]*(")/, (_m, a, b) => `${a}${t}${b}`)
    .replace(/(<meta property="og:description" content=")[^"]*(")/, (_m, a, b) => `${a}${d}${b}`)
    .replace(/(<meta property="og:url" content=")[^"]*(")/, (_m, a, b) => `${a}${c}${b}`)
    .replace(/(<meta name="twitter:title" content=")[^"]*(")/, (_m, a, b) => `${a}${t}${b}`)
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, (_m, a, b) => `${a}${d}${b}`);

  const extra: string[] = [];
  if (/<meta name="robots" content="[^"]*"/.test(out)) out = out.replace(/(<meta name="robots" content=")[^"]*(")/, (_m, a, b) => `${a}${esc(robots)}${b}`);
  else extra.push(`<meta name="robots" content="${esc(robots)}" />`);
  if (meta.jsonLd) extra.push(`<script type="application/ld+json" data-page-jsonld>${JSON.stringify(meta.jsonLd).replace(/</g, '\\u003c')}</script>`);
  if (extra.length) out = out.replace('</head>', () => `    ${extra.join('\n    ')}\n  </head>`);

  if (opts.rootHtml !== undefined) {
    const attr = opts.rootAttr ? ` ${opts.rootAttr}` : '';
    out = out.replace('<div id="root"></div>', () => `<div id="root"${attr}>${opts.rootHtml}</div>`);
  }
  return out;
}

/** A minimal, escaped body for the edge-rendered shell, so a crawler that runs no JavaScript still reads what the page is. */
export const fallbackBody = (heading: string, text: string): string =>
  `<main style="max-width:720px;margin:0 auto;padding:64px 24px"><h1>${esc(heading)}</h1><p>${esc(text)}</p></main>`;

/** `<urlset>` for a list of absolute URLs. */
export function sitemapXml(entries: { loc: string; lastmod?: string | null }[]): string {
  const rows = entries.map((e) => `  <url><loc>${esc(e.loc)}</loc>${e.lastmod ? `<lastmod>${esc(e.lastmod.slice(0, 10))}</lastmod>` : ''}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}${rows.length ? '\n' : ''}</urlset>\n`;
}
