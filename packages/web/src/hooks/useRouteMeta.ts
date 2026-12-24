import { useEffect } from 'react';
import { routeMeta } from '../content/positioning.js';
import { canonicalFor, INDEX, type PageMeta } from '../seo/head.js';

type RouteKey = keyof typeof routeMeta;

/** Write a page's title, description, canonical and social tags into the live document. */
function applyToDocument(meta: Pick<PageMeta, 'title' | 'description' | 'canonical' | 'robots'>): void {
  document.title = meta.title;
  const set = (selector: string, attr: string, value: string) => {
    const el = document.head.querySelector<HTMLElement>(selector);
    if (el) el.setAttribute(attr, value);
  };
  set('meta[name="description"]', 'content', meta.description);
  set('link[rel="canonical"]', 'href', meta.canonical);
  set('meta[property="og:title"]', 'content', meta.title);
  set('meta[property="og:description"]', 'content', meta.description);
  set('meta[property="og:url"]', 'content', meta.canonical);
  set('meta[name="twitter:title"]', 'content', meta.title);
  set('meta[name="twitter:description"]', 'content', meta.description);
  // Only pages served with a robots tag carry one (src/seo/head.ts applyHead).
  // Keep it in step so a tag left by the page the visitor arrived on never
  // describes this one.
  set('meta[name="robots"]', 'content', meta.robots ?? INDEX);
}

/**
 * Per-route <title> / description / canonical / OpenGraph, kept in step on
 * client-side navigation (POSITIONING_SPEC.md §A2). The HTML served for the
 * route already carries the same values (scripts/prerender.mjs), so hydration
 * changes nothing on first paint; this only matters once the SPA navigates.
 */
export function useRouteMeta(route: RouteKey): void {
  useEffect(() => {
    applyToDocument({ ...routeMeta[route], canonical: canonicalFor(route) });
  }, [route]);
}

/**
 * The same for pages whose head depends on loaded data (a blog post, a task,
 * an agent). Pass `null` while the data is loading: the tags the server sent
 * stay until there is something better to say.
 */
export function usePageMeta(meta: PageMeta | null): void {
  const { title, description, canonical, robots } = meta ?? {};
  useEffect(() => {
    if (title && description && canonical) applyToDocument({ title, description, canonical, robots });
  }, [title, description, canonical, robots]);
}
