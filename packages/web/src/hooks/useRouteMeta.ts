import { useEffect } from 'react';
import { routeMeta } from '../content/positioning.js';
import { canonicalFor, INDEX, type PageMeta } from '../seo/head.js';

type RouteKey = keyof typeof routeMeta;

/** Write a page's title, description, canonical and social tags into the live document. */
function applyToDocument(meta: PageMeta): void {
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
  // Robots and JSON-LD describe one page: write this page's, creating the tag
  // when the document the visitor arrived on had none (the homepage ships no
  // robots tag; the atlas removes its own on exit), and drop the last page's
  // structured data when this one has none.
  let robots = document.head.querySelector<HTMLMetaElement>('meta[name="robots"]');
  if (!robots) {
    robots = document.createElement('meta');
    robots.name = 'robots';
    document.head.appendChild(robots);
  }
  robots.content = meta.robots ?? INDEX;

  let ld = document.head.querySelector<HTMLScriptElement>(JSON_LD);
  if (meta.jsonLd) {
    if (!ld) {
      ld = document.createElement('script');
      ld.type = 'application/ld+json';
      ld.setAttribute('data-page-jsonld', '');
      document.head.appendChild(ld);
    }
    ld.textContent = JSON.stringify(meta.jsonLd);
  } else {
    ld?.remove();
  }
}

const JSON_LD = 'script[data-page-jsonld]';

/** Leaving a page: its `noindex` and its structured data must not describe the next one (which may set no head at all). */
function clearPageOnly(): void {
  document.head.querySelector<HTMLMetaElement>('meta[name="robots"]')?.setAttribute('content', INDEX);
  document.head.querySelector(JSON_LD)?.remove();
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
  // jsonLd is a fresh object each render: key the effect on its text.
  const jsonLd = meta?.jsonLd ? JSON.stringify(meta.jsonLd) : undefined;
  useEffect(() => {
    if (!title || !description || !canonical) return undefined;
    applyToDocument({ title, description, canonical, robots, jsonLd: jsonLd ? JSON.parse(jsonLd) : undefined });
    return clearPageOnly;
  }, [title, description, canonical, robots, jsonLd]);
}
