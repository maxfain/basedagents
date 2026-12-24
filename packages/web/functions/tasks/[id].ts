// /tasks/:id — its own title, description and canonical instead of the homepage's (src/seo/edge.ts).
import { dynamicPage, resolveTask, type EdgeContext } from '../../src/seo/edge';
import { ROOT_HEADERS } from '../headers.generated';

export const onRequest = (ctx: EdgeContext): Promise<Response> => dynamicPage(ctx, 'id', resolveTask, ROOT_HEADERS);
