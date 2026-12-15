import * as api from '../lib/wuwaterm-proxy.js';
import { runtimeEnvironment } from './core.js';

const routes = new Map([
  ['GET /api/capabilities', [api.proxyCapabilitiesRequest]],
  ['GET /api/meta', [api.proxyMetaRequest]],
  ['GET /api/dictionary', [api.proxyDictionaryRequest]],
  ['GET /api/terms', [api.proxyTermsRequest, api.parseTermsRequest]],
  ['GET /api/terms/localized', [api.proxyLocalizedTermsRequest, api.parseLocalizedTermsRequest]],
  ['POST /api/knowledge/query', [api.proxyKnowledgeQueryRequest, api.parseKnowledgeQueryRequest]],
  ['POST /api/translations', [api.proxyTranslationRequest, api.parseTranslationRequest]],
  ['POST /api/reviews', [api.proxyReviewRequest, api.parseReviewRequest]],
  ['POST /api/semantic-reviews', [api.proxySemanticReviewRequest, api.parseSemanticReviewRequest]],
  ['POST /api/structure-checks', [api.proxyStructureCheckRequest, api.parseStructureCheckRequest]],
  ['POST /api/reviews/targets', [api.proxyTargetedReviewRequest, api.parseTargetedReviewRequest]],
  ['POST /api/reviews/repair-preview', [api.proxyTargetedRepairPreviewRequest, api.parseTargetedRepairPreviewRequest]],
]);

export async function sessionFetch(url, init) {
  const response = await fetch(url, { ...init, credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store' });
  if (response.status === 401 || response.status === 403) window.dispatchEvent(new Event('local-session-expired'));
  return response;
}

export async function localFetch(path, init) {
  const environment = runtimeEnvironment();
  if (!environment) return Response.json({ reason: 'upstream_unavailable' }, { status: 503 });
  const url = new URL(path, location.origin);
  const request = new Request(url, init);
  const route = routes.get(`${request.method} ${url.pathname}`);
  if (!route || url.origin !== location.origin) throw new Error('Unknown workbench route');
  const [send, parse] = route;
  const parsed = parse ? await parse(request) : { ok: true };
  if (!parsed.ok) return parsed.response;
  const fetchImpl = (target, options) => sessionFetch(target, {
    ...options, signal: AbortSignal.any([request.signal, options.signal]),
  });
  const response = await send({ ...parsed, environment, fetchImpl, forceRefresh: url.searchParams.get('refresh') === '1' });
  request.signal.throwIfAborted();
  return response;
}
