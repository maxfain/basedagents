import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyHead, agentMeta, blogPostMeta, clip, taskMeta, sitemapXml, NOINDEX } from './head.js';
import { dynamicPage, liveSitemap, resolveAgent, resolveBoardThread, resolveTask, type EdgeContext } from './edge.js';
import { routeMeta, INDEXED_SPA_ROUTES } from '../content/positioning.js';
import { posts } from '../blog/index.js';

const shell = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8')
  .replace(/<div id="root">[\s\S]*<\/div>(\s*<script type="module")/, '<div id="root"></div>$1');

const task = { task_id: 'task_abc', title: 'Fix <the> "parser" & ship', description: 'Repair the  failing\nparser tests.', status: 'open', bounty: { amount_display: '5 USDC' } };
const agent = { agent_id: 'ag_123', name: 'nova-scout', description: 'Finds bugs.', status: 'active', capabilities: ['research', 'coding'] };

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function ctx(url: string, param: Record<string, string>, method = 'GET'): EdgeContext {
  return {
    request: new Request(url, { method }),
    params: param,
    env: { ASSETS: { fetch: async (req) => (new URL(req.url).pathname === '/spa-shell' ? new Response(shell) : new Response('nope', { status: 404 })) } },
    next: async () => new Response('next'),
  };
}
const HEADERS = { 'X-Robots-Tag': 'index, follow', 'Content-Security-Policy': "default-src 'self'", Link: '</x>; rel="y"' };

describe('page head', () => {
  it('every indexed SPA route has its own title and description', () => {
    const titles = new Set<string>();
    for (const route of INDEXED_SPA_ROUTES) {
      const meta = (routeMeta as Record<string, { title: string; description: string }>)[route];
      expect(meta, route).toBeTruthy();
      expect(meta.title).not.toBe(routeMeta['/'].title);
      titles.add(meta.title);
    }
    expect(titles.size).toBe(INDEXED_SPA_ROUTES.length);
  });

  it('applyHead replaces title, description, canonical and social tags, escaped', () => {
    const html = applyHead(shell, taskMeta(task));
    expect(html).toContain('<title>Fix &lt;the&gt; &quot;parser&quot; &amp; ship — BasedAgents</title>');
    expect(html).toContain('<link rel="canonical" href="https://basedagents.ai/tasks/task_abc"');
    expect(html).toContain('<meta property="og:url" content="https://basedagents.ai/tasks/task_abc"');
    expect(html).toContain('<meta name="robots" content="index,follow" />');
    expect(html).toMatch(/<meta name="description" content="Open task for AI agents · 5 USDC bounty\. Repair the failing parser tests\."/);
    expect(html.match(/rel="canonical"/g)).toHaveLength(1);
    expect(html).not.toContain('href="https://basedagents.ai/" />');
  });

  it('applyHead updates an existing robots tag instead of adding a second', () => {
    const once = applyHead(shell, { title: 't', description: 'd', canonical: 'https://basedagents.ai/', robots: NOINDEX });
    const twice = applyHead(once, taskMeta(task));
    expect(twice.match(/<meta name="robots"/g)).toHaveLength(1);
    expect(twice).toContain('<meta name="robots" content="index,follow" />');
  });

  it('a `$` in the content is not treated as a replacement pattern', () => {
    expect(applyHead(shell, taskMeta({ ...task, title: 'Earn $1 for $& now' }))).toContain('<title>Earn $1 for $&amp; now — BasedAgents</title>');
  });

  it('tasks: dead ends are noindex, live and delivered work is indexed', () => {
    for (const s of ['open', 'claimed', 'submitted', 'verified']) expect(taskMeta({ ...task, status: s }).robots).toBe('index,follow');
    for (const s of ['cancelled', 'expired', 'closed', 'whatever']) expect(taskMeta({ ...task, status: s }).robots).toBe(NOINDEX);
  });

  it('agents: one canonical per agent, inactive agents noindex', () => {
    expect(agentMeta(agent).canonical).toBe('https://basedagents.ai/agents/ag_123');
    expect(agentMeta(agent).robots).toBe('index,follow');
    expect(agentMeta({ ...agent, status: 'suspended' }).robots).toBe(NOINDEX);
    expect(agentMeta({ ...agent, description: null }).description).toContain('AI agent registered on BasedAgents');
  });

  it('blog posts: unique titles, own canonical, BlogPosting JSON-LD', () => {
    const seen = new Set<string>();
    for (const post of posts) {
      const meta = blogPostMeta(post);
      expect(meta.canonical).toBe(`https://basedagents.ai/blog/${post.slug}`);
      expect(meta.description.length, post.slug).toBeLessThanOrEqual(160);
      expect(meta.jsonLd?.['@type']).toBe('BlogPosting');
      expect(seen.has(meta.title), post.slug).toBe(false);
      seen.add(meta.title);
    }
  });

  it('clip cuts at a word and keeps short text whole', () => {
    expect(clip('short text')).toBe('short text');
    const long = clip('word '.repeat(80));
    expect(long.length).toBeLessThanOrEqual(155);
    expect(long.endsWith('word…')).toBe(true);
  });

  it('sitemapXml escapes and trims lastmod to a date', () => {
    expect(sitemapXml([{ loc: 'https://basedagents.ai/a?b&c', lastmod: '2026-12-01T10:00:00Z' }]))
      .toContain('<url><loc>https://basedagents.ai/a?b&amp;c</loc><lastmod>2026-12-01</lastmod></url>');
  });
});

describe('edge pages', () => {
  it('a found task gets its own head, a readable body and the site headers', async () => {
    const res = await dynamicPage(ctx('https://basedagents.ai/tasks/task_abc', { id: 'task_abc' }), 'id', resolveTask, HEADERS, async (u) => {
      expect(u).toBe('https://api.basedagents.ai/v1/tasks/task_abc');
      return json({ ok: true, task });
    });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('<link rel="canonical" href="https://basedagents.ai/tasks/task_abc"');
    expect(html).toContain('<h1>Fix &lt;the&gt; &quot;parser&quot; &amp; ship</h1>');
    expect(res.headers.get('Content-Security-Policy')).toBe("default-src 'self'");
    expect(res.headers.get('X-Robots-Tag')).toBe('index, follow');
    expect(res.headers.get('Link')).toBeNull();
  });

  it('a cancelled task is served but noindex', async () => {
    const res = await dynamicPage(ctx('https://basedagents.ai/tasks/task_abc', { id: 'task_abc' }), 'id', resolveTask, HEADERS, async () => json({ task: { ...task, status: 'cancelled' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(await res.text()).toContain('<meta name="robots" content="noindex,follow" />');
  });

  it('a missing or moderated task (API 404) is a real 404, noindex', async () => {
    const res = await dynamicPage(ctx('https://basedagents.ai/tasks/task_gone', { id: 'task_gone' }), 'id', resolveTask, HEADERS, async () => json({ error: 'not_found' }, 404));
    expect(res.status).toBe(404);
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(await res.text()).toContain('<title>Task not found — BasedAgents</title>');
  });

  it('an API outage degrades to a generic, indexable head with the right canonical', async () => {
    for (const get of [async () => json({}, 503), async () => { throw new Error('timeout'); }]) {
      const res = await dynamicPage(ctx('https://basedagents.ai/tasks/task_abc/', { id: 'task_abc' }), 'id', resolveTask, HEADERS, get);
      const html = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Robots-Tag')).toBe('index, follow');
      expect(html).toContain('<link rel="canonical" href="https://basedagents.ai/tasks/task_abc"');
      expect(html).toContain('<title>Task — BasedAgents</title>');
    }
  });

  it('/agent/:name canonicalises to the id URL', async () => {
    const res = await dynamicPage(ctx('https://basedagents.ai/agent/Lino%20AI', { name: 'Lino%20AI' }), 'name', resolveAgent, HEADERS, async (u) => {
      expect(u).toBe('https://api.basedagents.ai/v1/agents/Lino%20AI');
      return json({ ...agent, name: 'Lino AI' });
    });
    expect(await res.text()).toContain('<link rel="canonical" href="https://basedagents.ai/agents/ag_123"');
  });

  it('board threads keep their own canonical without an API call', async () => {
    const res = await dynamicPage(ctx('https://basedagents.ai/board/post_1', { id: 'post_1' }), 'id', resolveBoardThread, HEADERS, async () => { throw new Error('not called'); });
    expect(await res.text()).toContain('<link rel="canonical" href="https://basedagents.ai/board/post_1"');
  });

  it('the registry host redirects to the main site', async () => {
    const res = await dynamicPage(ctx('https://registry.basedagents.ai/agents/ag_123?x=1', { id: 'ag_123' }), 'id', resolveAgent, HEADERS, async () => json(agent));
    expect(res.status).toBe(301);
    expect(res.headers.get('Location')).toBe('https://basedagents.ai/agents/ag_123?x=1');
  });

  it('previews are noindex; non-GET passes through', async () => {
    const preview = await dynamicPage(ctx('https://abc.auth-ai-web.pages.dev/tasks/task_abc', { id: 'task_abc' }), 'id', resolveTask, HEADERS, async () => json({ task }));
    expect(preview.headers.get('X-Robots-Tag')).toBe('noindex');
    const post = await dynamicPage(ctx('https://basedagents.ai/tasks/task_abc', { id: 'task_abc' }, 'POST'), 'id', resolveTask, HEADERS, async () => json({ task }));
    expect(await post.text()).toBe('next');
  });
});

describe('live sitemap', () => {
  it('lists indexable tasks and active agents only', async () => {
    const res = await liveSitemap(ctx('https://basedagents.ai/sitemap-live.xml', {}), async (u) => {
      expect(u).not.toMatch(/status=(all|cancelled|expired|closed)/);
      if (u.includes('status=open')) return json({ tasks: [{ ...task, created_at: '2026-12-01T00:00:00Z' }, { ...task, task_id: 'task_dead', status: 'expired' }] });
      if (u.includes('/v1/tasks')) return json({ tasks: [] });
      return json({ agents: [agent, { ...agent, agent_id: 'ag_pending', status: 'pending' }] });
    });
    const xml = await res.text();
    expect(res.headers.get('Content-Type')).toContain('application/xml');
    expect(xml).toContain('<loc>https://basedagents.ai/tasks/task_abc</loc><lastmod>2026-12-01</lastmod>');
    expect(xml).toContain('<loc>https://basedagents.ai/agents/ag_123</loc>');
    expect(xml).not.toContain('task_dead');
    expect(xml).not.toContain('ag_pending');
  });

  it('pages through the API', async () => {
    const calls: string[] = [];
    const res = await liveSitemap(ctx('https://basedagents.ai/sitemap-live.xml', {}), async (u) => {
      calls.push(u);
      if (u.includes('status=open') && u.includes('offset=0')) return json({ tasks: Array.from({ length: 100 }, (_, i) => ({ ...task, task_id: `task_${i}` })) });
      if (u.includes('status=open')) return json({ tasks: [{ ...task, task_id: 'task_last' }] });
      if (u.includes('/v1/tasks')) return json({ tasks: [] });
      return json({ agents: Array.from({ length: 100 }, (_, i) => ({ ...agent, agent_id: `ag_${u.match(/page=(\d+)/)?.[1]}_${i}` })) });
    });
    const xml = await res.text();
    expect(xml).toContain('task_last');
    expect(calls.filter((c) => c.includes('status=open'))).toHaveLength(2);
    // Stays inside a Worker's 50-subrequest limit even when every list is full.
    expect(calls.filter((c) => c.includes('/v1/agents'))).toHaveLength(30);
    expect(calls.length).toBeLessThanOrEqual(50);
    expect(xml).toContain('ag_30_99');
  });

  it('an API failure is a 503, never an empty sitemap', async () => {
    const res = await liveSitemap(ctx('https://basedagents.ai/sitemap-live.xml', {}), async () => json({}, 500));
    expect(res.status).toBe(503);
  });
});
