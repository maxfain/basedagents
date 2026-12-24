// /sitemap-live.xml — indexable tasks and agent profiles, read from the API (src/seo/edge.ts).
import { liveSitemap, type EdgeContext } from '../src/seo/edge';

export const onRequest = (ctx: EdgeContext): Promise<Response> => liveSitemap(ctx);
