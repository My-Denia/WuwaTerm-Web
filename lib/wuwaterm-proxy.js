import { admitRequest } from './shared-pool.js';
import { MAX_CHOICES, MAX_V4_CHOICES, REASON_VALUES, REASON_VALUES_V5, validAlignments, validReport } from './manuscript.js';
import { revisionOf } from './review-report.js';
import {
  CAPABILITY_DICTIONARY_IDENTITY,
  CAPABILITY_KNOWLEDGE_RETRIEVAL,
  CAPABILITY_PROMPT_REFERENCES,
  CAPABILITY_SEMANTIC_REVIEW,
  CAPABILITY_TRANSLATION_CONTEXT,
  projectCapabilities,
  projectSemanticReviewResponse,
  validCapabilitiesResponse,
  validSemanticReviewRequest,
  validSemanticReviewResponse,
  validTranslationContext,
  verifySemanticReviewIdentity,
} from './semantic-review.js';
import {
  KNOWLEDGE_LIMITS,
  buildUpstreamKnowledgeQueryBody,
  projectKnowledgeQueryResponse,
  projectPromptReferences,
  validKnowledgeQueryRequest,
  validKnowledgeQueryResponse,
  validPromptReferences,
} from './knowledge-query.js';
import {
  CAPABILITY_STRUCTURE_CHECK,
  STRUCTURE_LIMITS,
  projectStructureCheckResponse,
  validStructureCheckRequest,
  validStructureCheckResponse,
} from './structure-check.js';

const MAX_UPSTREAM_BYTES = 65_536;
const MAX_SITE_REQUEST_BYTES = 32_768;
// Only /api/reviews: a dense review-v2 request (up to 128 resolutions) is larger than the 32 KiB every other endpoint allows.
const MAX_SITE_REVIEW_REQUEST_BYTES = 65_536;
// Opt-in review-v2 features a client asks for in X-WuwaTerm-Review-Features (comma-separated, any order, no repeats):
// dense-128 raises the per-request resolutions and returned findings from 32 to 128, reason-v1 lets a not_evaluated finding carry a
// reason, and ambiguous-mention-v1 (only with reason-v1, as Core requires) reports unsettled one-character names as not_evaluated
// findings with the reason `ambiguous_mention`. A request without the header, and every review-v1 request, keeps the
// 32/32/seven-key behaviour.
const REVIEW_FEATURES_HEADER = 'x-wuwaterm-review-features';
const REVIEW_FEATURE_TOKENS = Object.freeze(['dense-128', 'reason-v1', 'ambiguous-mention-v1']);
const NO_REVIEW_FEATURES = Object.freeze({ dense: false, reason: false, ambiguous: false });
/** @param {string} token @param {{dense: boolean, reason: boolean, ambiguous: boolean}} features */
const featureOn = (token, features) => (token === 'dense-128' ? features.dense : token === 'reason-v1' ? features.reason : features.ambiguous);
const EXPECTED_API_MOUNT_PATH = '/wuwaterm-api/';

const JSON_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
  'x-robots-tag': 'noindex, nofollow, noarchive',
});

const ERROR_STATUSES = Object.freeze({
  site_not_configured: 503,
  site_invalid_request: 400,
  site_request_too_large: 413,
  upstream_timeout: 504,
  upstream_unauthorized: 401,
  upstream_forbidden: 403,
  upstream_not_found: 502,
  upstream_rate_limited: 429,
  upstream_unavailable: 503,
  upstream_redirect: 502,
  upstream_invalid_content_type: 502,
  upstream_response_too_large: 502,
  upstream_invalid_json: 502,
  upstream_schema_mismatch: 502,
  upstream_network_error: 502,
  invalid_request: 400,
  payload_too_large: 413,
  input_too_long: 422,
  llm_unavailable: 503,
  llm_budget_exhausted: 503,
  dictionary_identity_unavailable: 503,
  knowledge_unavailable: 503,
  semantic_review_unavailable: 503,
  structure_check_unavailable: 503,
});

const API_ERROR_CODES = new Set([
  'unauthorized', 'forbidden', 'rate_limited', 'payload_too_large',
  'invalid_request', 'input_too_long', 'llm_unavailable',
  'llm_budget_exhausted', 'knowledge_unavailable', 'internal',
]);

function jsonResponse(status, body, extraHeaders) {
  return new Response(JSON.stringify(body), { status, headers: extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS });
}

// The features a client asked for: `{dense, reason, ambiguous}`, or null when the header holds an unknown or repeated token, an
// empty item, ambiguous-mention-v1 without reason-v1, or tokens at all on anything but a review-v2 request. A missing or blank
// header asks for none.
function parseReviewFeatures(headerValue, reviewVersion) {
  if (headerValue === null || headerValue.trim() === '') return NO_REVIEW_FEATURES;
  const tokens = headerValue.split(',').map((token) => token.trim());
  if (reviewVersion !== 'review-v2' || tokens.some((token) => !REVIEW_FEATURE_TOKENS.includes(token))
    || new Set(tokens).size !== tokens.length) return null;
  const features = { dense: tokens.includes('dense-128'), reason: tokens.includes('reason-v1'), ambiguous: tokens.includes('ambiguous-mention-v1') };
  return features.ambiguous && !features.reason ? null : features;
}
const normalizeReviewFeatures = (features) => ({
  dense: features?.dense === true, reason: features?.reason === true, ambiguous: features?.ambiguous === true,
});
// The header value for a feature set, in the fixed token order; null when it asks for nothing.
function reviewFeatureTokens(features) {
  const tokens = REVIEW_FEATURE_TOKENS.filter((token) => featureOn(token, features));
  return tokens.length ? tokens.join(',') : null;
}
// What the upstream confirmed of what was asked: its echoed tokens, minus anything not asked for or unknown, in the fixed order.
function honoredReviewFeatures(headerValue, asked) {
  if (headerValue === null) return null;
  const echoed = new Set(headerValue.split(',').map((token) => token.trim()));
  const honored = REVIEW_FEATURE_TOKENS.filter((token) => echoed.has(token) && featureOn(token, asked));
  return honored.length ? honored.join(',') : null;
}

function errorResponse(reason, requestId) {
  const body = { status: 'unavailable', reason };
  if (boundedText(requestId)) body.request_id = requestId;
  return jsonResponse(ERROR_STATUSES[reason] ?? 502, body);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !/[\uD800-\uDFFF]/u.test(value);
}

function boundedText(value, maxLength = 256) {
  return nonEmptyString(value) && value.length <= maxLength && !/[\u0000-\u001f\u007f]/u.test(value);
}

function nullableText(value) {
  return value === null || boundedText(value);
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value, keys) {
  return Object.keys(value).sort().join('\u0000') === [...keys].sort().join('\u0000');
}

function plainOutputText(value) {
  return typeof value === 'string' && value.length <= 60_000
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
}

const META_BASE_KEYS = [
  'api_version', 'llm_configured', 'request_id', 'schema_version',
  'service_version', 'source_commit', 'source_profile', 'term_count',
];
const META_VERSION_KEYS = [
  'source_changelist', 'source_game_version', 'source_resource_version',
];

function validMetaBody(value) {
  if (!plainObject(value)) return false;
  if (
    !boundedText(value.api_version, 128) ||
    !boundedText(value.service_version, 128) ||
    !Number.isInteger(value.term_count) ||
    value.term_count < 0 ||
    !boundedText(value.request_id) ||
    typeof value.llm_configured !== 'boolean' ||
    !nullableText(value.schema_version) ||
    !nullableText(value.source_profile) ||
    !nullableText(value.source_commit)
  ) return false;
  const versionCount = META_VERSION_KEYS.filter((key) => Object.hasOwn(value, key)).length;
  if (versionCount !== 0 && versionCount !== META_VERSION_KEYS.length) return false;
  if (versionCount === META_VERSION_KEYS.length && !META_VERSION_KEYS.every((key) => nullableText(value[key]))) return false;
  return exactKeys(value, versionCount === 0 ? META_BASE_KEYS : [...META_BASE_KEYS, ...META_VERSION_KEYS]);
}

const DICTIONARY_KEYS = [
  'request_id', 'revision', 'schema_version', 'source_commit', 'source_game_version', 'term_count',
];

function validDictionaryBody(value) {
  if (!plainObject(value) || !exactKeys(value, DICTIONARY_KEYS)) return false;
  return typeof value.revision === 'string'
    && /^[0-9a-f]{64}$/u.test(value.revision)
    && nullableText(value.schema_version)
    && nullableText(value.source_commit)
    && nullableText(value.source_game_version)
    && Number.isInteger(value.term_count)
    && value.term_count >= 0
    && boundedText(value.request_id);
}

function validTermMatch(value) {
  return plainObject(value)
    && boundedText(value.zh, 2_000)
    && boundedText(value.en, 2_000)
    && boundedText(value.category, 256)
    && Number.isFinite(value.score)
    && value.score >= 0
    && value.score <= 100
    && boundedText(value.reason, 256)
    && exactKeys(value, ['category', 'en', 'reason', 'score', 'zh']);
}

function validTermsBody(value) {
  return plainObject(value)
    && boundedText(value.query, 4_096)
    && Array.isArray(value.matches)
    && value.matches.length <= 5
    && value.matches.every(validTermMatch)
    && boundedText(value.request_id)
    && exactKeys(value, ['matches', 'query', 'request_id']);
}

function validTranslationBody(value, { expectPromptReferences = false } = {}) {
  if (
    !plainObject(value)
    || !['noop', 'exact', 'fuzzy', 'llm'].includes(value.kind)
    || !plainOutputText(value.text)
    || !['en', 'zh'].includes(value.direction)
    || typeof value.dictionary_miss !== 'boolean'
    || !boundedText(value.request_id)
  ) return false;
  if (!expectPromptReferences) {
    return exactKeys(value, ['dictionary_miss', 'direction', 'kind', 'request_id', 'text']);
  }
  return exactKeys(value, ['dictionary_miss', 'direction', 'kind', 'prompt_references', 'request_id', 'text'])
    && validPromptReferences(value.prompt_references);
}

function validReviewSpan(value, haystack) {
  if (value === null) return true;
  if (!plainObject(value) || !exactKeys(value, ['end', 'start', 'text'])) return false;
  if (!Number.isInteger(value.start) || !Number.isInteger(value.end) || value.start < 0 || value.end < value.start) return false;
  if (typeof value.text !== 'string' || value.text.length > 8_000) return false;
  const scalars = Array.from(haystack);
  if (value.end > scalars.length) return false;
  return scalars.slice(value.start, value.end).join('') === value.text;
}

function validReviewSource(value) {
  return plainObject(value)
    && boundedText(value.source_file, 4_096)
    && boundedText(value.source_id, 1_024)
    && exactKeys(value, ['source_file', 'source_id']);
}

function validReviewCandidate(value) {
  return plainObject(value)
    && boundedText(value.zh, 2_000)
    && boundedText(value.en, 2_000)
    && boundedText(value.category, 256)
    && Array.isArray(value.sources)
    && value.sources.length <= 8
    && value.sources.every(validReviewSource)
    && exactKeys(value, ['category', 'en', 'sources', 'zh']);
}

function validReviewFinding(value, source, target) {
  if (!plainObject(value) || !exactKeys(value, [
    'candidates', 'candidates_truncated', 'id', 'rule_id', 'source_span', 'target_span', 'verdict',
  ])) return false;
  if (!['verified_constraint', 'confirmed_conflict', 'needs_review', 'not_evaluated'].includes(value.verdict)) return false;
  if (!boundedText(value.id, 8_192) || !boundedText(value.rule_id, 256)) return false;
  if (typeof value.candidates_truncated !== 'boolean') return false;
  if (!Array.isArray(value.candidates) || value.candidates.length > 8) return false;
  if (!value.candidates.every(validReviewCandidate)) return false;
  return validReviewSpan(value.source_span, source) && validReviewSpan(value.target_span, target);
}

function validReviewBody(value, input, features = NO_REVIEW_FEATURES) {
  if (input.review_version === 'review-v2') {
    // Findings: 32 and seven keys unless the client asked for dense-128 and reason-v1 (an upstream that did not honour them returns
    // the old shape, which stays valid). `ambiguous_mention` is a valid reason only when ambiguous-mention-v1 was asked for.
    const limits = {
      items: features.dense ? MAX_V4_CHOICES : MAX_CHOICES, reason: features.reason,
      reasons: features.ambiguous ? REASON_VALUES_V5 : REASON_VALUES,
    };
    return validReport(value, input.source, input.target, limits) && value.rule_version === 'review-v2'
      && typeof value.matcher_revision === 'string' && /^[0-9a-f]{64}$/u.test(value.matcher_revision);
  }
  if (!plainObject(value) || !exactKeys(value, [
    'coverage', 'dictionary', 'findings', 'request_id', 'rule_version',
    'source_revision', 'target_revision', 'truncated',
  ])) return false;
  if (!boundedText(value.request_id) || value.rule_version !== 'review-v1') return false;
  if (!/^[0-9a-f]{64}$/u.test(value.source_revision) || !/^[0-9a-f]{64}$/u.test(value.target_revision)) return false;
  if (typeof value.truncated !== 'boolean') return false;
  if (!plainObject(value.dictionary) || !exactKeys(value.dictionary, ['schema_version', 'source_commit', 'term_count'])) return false;
  if (!nullableText(value.dictionary.schema_version) || !nullableText(value.dictionary.source_commit)) return false;
  if (!Number.isInteger(value.dictionary.term_count) || value.dictionary.term_count < 0) return false;
  if (!plainObject(value.coverage) || !exactKeys(value.coverage, ['evaluated', 'not_evaluated', 'rules'])) return false;
  if (!Number.isInteger(value.coverage.evaluated) || value.coverage.evaluated < 0) return false;
  if (!Number.isInteger(value.coverage.not_evaluated) || value.coverage.not_evaluated < 0) return false;
  if (!Array.isArray(value.coverage.rules) || !value.coverage.rules.every((rule) => boundedText(rule, 256))) return false;
  if (!Array.isArray(value.findings) || value.findings.length > 32) return false;
  return value.findings.every((finding) => validReviewFinding(finding, input.source, input.target));
}

function validReviewResolution(value) {
  if (!plainObject(value) || !boundedText(value.mention_id, 8_192)) return false;
  if (value.choice === 'official_pair') {
    return boundedText(value.zh, 2_000) && boundedText(value.en, 2_000)
      && exactKeys(value, ['choice', 'en', 'mention_id', 'zh']);
  }
  if (value.choice === 'not_a_term') {
    return exactKeys(value, ['choice', 'mention_id']);
  }
  return false;
}

function validReviewInput(value, features = NO_REVIEW_FEATURES) {
  if (!plainObject(value)) return false;
  if (value.review_version === 'review-v2') {
    const required = ['source', 'target', 'direction', 'review_version'];
    const optional = ['alignments', 'resolutions', 'resolution_context'].filter(key => Object.hasOwn(value, key));
    if (!exactKeys(value, [...required, ...optional]) || !nonEmptyString(value.source) || !nonEmptyString(value.target)
      || Array.from(value.source).length > 2000 || Array.from(value.target).length > 2000
      || !['en', 'zh'].includes(value.direction)) return false;
    if (Object.hasOwn(value, 'alignments') && (!Array.isArray(value.alignments) || !validAlignments(value.alignments, value.source, value.target))) return false;
    const resolutions = value.resolutions ?? [];
    if (Object.hasOwn(value, 'resolutions') && !Array.isArray(value.resolutions)) return false;
    if (resolutions.length > (features.dense ? MAX_V4_CHOICES : MAX_CHOICES) || new Set(resolutions.map(item => item?.mention_id)).size !== resolutions.length) return false;
    if (!resolutions.every(item => plainObject(item) && boundedText(item.mention_id, 8192)
      && (item.choice === 'not_a_term' ? exactKeys(item, ['mention_id', 'choice'])
        : item.choice === 'official_pair' && exactKeys(item, ['mention_id', 'choice', 'candidate_id'])
        && typeof item.candidate_id === 'string' && /^[0-9a-f]{64}$/u.test(item.candidate_id)))) return false;
    const context = value.resolution_context;
    if (resolutions.length || Object.hasOwn(value, 'resolution_context')) {
      if (!plainObject(context) || !exactKeys(context, ['dictionary_revision', 'matcher_revision', 'rule_version', 'source_revision'])
        || context.rule_version !== 'review-v2' || typeof context.source_revision !== 'string' || !/^[0-9a-f]{64}$/u.test(context.source_revision)
        || typeof context.dictionary_revision !== 'string' || !/^[0-9a-f]{64}$/u.test(context.dictionary_revision)
        || typeof context.matcher_revision !== 'string' || !/^[0-9a-f]{64}$/u.test(context.matcher_revision)) return false;
    }
    return true;
  }
  if (Object.hasOwn(value, 'review_version') && value.review_version !== 'review-v1') return false;
  const keys = value.resolutions === undefined
    ? ['direction', 'source', 'target']
    : ['direction', 'resolutions', 'source', 'target'];
  if (Object.hasOwn(value, 'review_version')) keys.push('review_version');
  if (!exactKeys(value, keys)) return false;
  if (!nonEmptyString(value.source) || !nonEmptyString(value.target)) return false;
  if (Array.from(value.source).length > 2000 || Array.from(value.target).length > 2000) return false;
  if (value.direction !== 'en' && value.direction !== 'zh') return false;
  if (value.resolutions === undefined) return true;
  return Array.isArray(value.resolutions) && value.resolutions.every(validReviewResolution);
}

function validErrorBody(value) {
  return plainObject(value)
    && plainObject(value.error)
    && API_ERROR_CODES.has(value.error.code)
    && boundedText(value.error.message, 2_000)
    && exactKeys(value.error, ['code', 'message'])
    && boundedText(value.request_id)
    && exactKeys(value, ['error', 'request_id']);
}

function validPinnedHostname(hostname) {
  if (!boundedText(hostname, 253) || hostname !== hostname.toLowerCase()) return false;
  if (hostname.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)) return false;
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.home.arpa')
  ) {
    return false;
  }
  return hostname.includes('.') && hostname.split('.').every(
    (label) => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/u.test(label),
  );
}

function configuredSelfhostUpstream(environment) {
  const baseValue = environment?.WUWATERM_API_BASE_URL;
  const token = environment?.WUWATERM_SITE_DEVICE_TOKEN;
  if (!boundedText(baseValue, 2_048) || baseValue !== baseValue.trim()
    || !boundedText(token, 4_096) || token !== token.trim()) return null;
  // Check the literal authority as well as the parsed URL. URL parsing accepts
  // alternate IPv4 spellings and normalizes dot segments, which we do not.
  const literal = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?$/u.exec(baseValue);
  if (!literal) return null;
  let baseUrl;
  try { baseUrl = new URL(baseValue); } catch { return null; }
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash
    || literal[2] !== baseUrl.host || baseUrl.port === '0'
    || (literal[3] || '/') !== baseUrl.pathname
    || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]*$/u.test(baseUrl.pathname)) return null;
  if (baseUrl.protocol === 'http:') {
    if (!['127.0.0.1', '[::1]'].includes(baseUrl.hostname)) return null;
  } else if (baseUrl.protocol === 'https:') {
    const host = environment?.WUWATERM_API_ALLOWED_HOST;
    if (!boundedText(host, 253) || host !== baseUrl.hostname
      || host !== host.toLowerCase() || !host.includes('.')
      || !host.split('.').every(label => /^(?!-)[a-z0-9-]{1,63}(?<!-)$/u.test(label))) return null;
  } else return null;
  if (!baseUrl.pathname.endsWith('/')) baseUrl.pathname += '/';
  return { baseValue, baseUrl, token };
}

// Exported for Node's startup validation and private admission boundary.
export function configuredUpstream(environment) {
  if (environment?.WUWATERM_RUNTIME_MODE === 'selfhost') return configuredSelfhostUpstream(environment);
  if (environment?.WUWATERM_RUNTIME_MODE !== undefined && environment.WUWATERM_RUNTIME_MODE !== 'public') return null;
  const baseValue = environment?.WUWATERM_API_BASE_URL;
  const allowedHost = environment?.WUWATERM_API_ALLOWED_HOST;
  const token = environment?.WUWATERM_SITE_DEVICE_TOKEN;
  if (!nonEmptyString(baseValue) || !nonEmptyString(allowedHost) || !nonEmptyString(token)) {
    return null;
  }
  if (!validPinnedHostname(allowedHost)) return null;
  if (
    baseValue !== `https://${allowedHost}${EXPECTED_API_MOUNT_PATH}`
    && baseValue !== `https://${allowedHost}${EXPECTED_API_MOUNT_PATH.slice(0, -1)}`
  ) return null;

  let baseUrl;
  try {
    baseUrl = new URL(baseValue);
  } catch {
    return null;
  }
  if (
    baseUrl.protocol !== 'https:' ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.port ||
    baseUrl.search ||
    baseUrl.hash ||
    baseUrl.hostname.toLowerCase() !== allowedHost
  ) {
    return null;
  }

  const normalizedPath = baseUrl.pathname.endsWith('/')
    ? baseUrl.pathname
    : `${baseUrl.pathname}/`;
  if (normalizedPath !== EXPECTED_API_MOUNT_PATH) return null;
  baseUrl.pathname = EXPECTED_API_MOUNT_PATH;

  return {
    baseValue,
    baseUrl,
    token,
  };
}

// A private Web session must not outlive revocation of its server-held device
// token. Core authenticates this probe separately from its business allowance.
export async function probeUpstreamAuthentication(environment, fetchImpl = globalThis.fetch) {
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return 'unavailable';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const upstream = await fetchImpl(new URL('v1/auth/status', configured.baseUrl), {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${configured.token}` },
      cache: 'no-store', credentials: 'omit', redirect: 'manual', signal: controller.signal,
    });
    if (upstream.status === 401 || upstream.status === 403) {
      cancelWithoutWaiting(upstream.body);
      return 'rejected';
    }
    const noStore = (upstream.headers.get('cache-control') ?? '').split(',')
      .some(directive => directive.trim().toLowerCase() === 'no-store');
    const length = upstream.headers.get('content-length');
    const empty = upstream.body === null && (length === null || length === '0')
      && !upstream.headers.has('transfer-encoding');
    if (upstream.status === 204 && empty && noStore) return 'valid';
    cancelWithoutWaiting(upstream.body);
    return 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}

function containsSensitiveValue(value, exactValues, caseInsensitiveValues = []) {
  const projectedStrings = Object.values(value).filter(
    (field) => typeof field === 'string',
  );
  const serialized = JSON.stringify(value);
  const exactMatch = exactValues.some((sensitive) => {
    if (!nonEmptyString(sensitive)) return false;
    const escapedSensitive = JSON.stringify(sensitive).slice(1, -1);
    return projectedStrings.some((field) => field.includes(sensitive))
      || serialized.includes(escapedSensitive);
  });
  if (exactMatch) return true;
  const foldedStrings = projectedStrings.map((field) => field.toLowerCase());
  const foldedSerialized = serialized.toLowerCase();
  return caseInsensitiveValues.some((sensitive) => {
    if (!nonEmptyString(sensitive)) return false;
    const folded = sensitive.toLowerCase();
    const escapedFolded = JSON.stringify(sensitive).slice(1, -1).toLowerCase();
    return foldedStrings.some((field) => field.includes(folded))
      || foldedSerialized.includes(escapedFolded);
  });
}

function strictJsonContentType(value) {
  return value.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

async function readWithAbort(reader, signal) {
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  let onAbort;
  const aborted = new Promise((_resolve, reject) => {
    onAbort = () => reject(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function cancelWithoutWaiting(cancelable) {
  if (!cancelable || typeof cancelable.cancel !== 'function') return;
  try {
    const cancellation = cancelable.cancel();
    cancellation?.catch?.(() => {});
  } catch {
    // Cancellation errors are intentionally not exposed or logged.
  }
}

function cancelUpstreamBody(upstream) {
  cancelWithoutWaiting(upstream.body);
}

function rejectUpstream(upstream, reason) {
  cancelUpstreamBody(upstream);
  return errorResponse(reason);
}

async function readBoundedBody(upstream, signal, limit = MAX_UPSTREAM_BYTES) {
  const contentLength = upstream.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > limit) {
      cancelUpstreamBody(upstream);
      return { ok: false, reason: 'upstream_response_too_large' };
    }
  }
  if (!upstream.body) return { ok: true, text: '' };

  const reader = upstream.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await readWithAbort(reader, signal);
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        cancelWithoutWaiting(reader);
        return { ok: false, reason: 'upstream_response_too_large' };
      }
      chunks.push(value);
    }
  } catch {
    cancelWithoutWaiting(reader);
    return {
      ok: false,
      reason: signal.aborted ? 'upstream_timeout' : 'upstream_network_error',
    };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // A cancelled reader may already have released its lock.
    }
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: 'upstream_invalid_json' };
  }
}

function projectedErrorReason(code, status) {
  if (code === 'unauthorized') return 'upstream_unauthorized';
  if (code === 'forbidden') return 'upstream_forbidden';
  if (code === 'rate_limited') return 'upstream_rate_limited';
  if (code === 'internal') return status === 504 ? 'upstream_timeout' : 'upstream_unavailable';
  return code;
}

function compatibleErrorStatus(code, status) {
  const allowed = {
    400: ['invalid_request'],
    401: ['unauthorized'],
    403: ['forbidden'],
    413: ['payload_too_large'],
    422: ['input_too_long'],
    429: ['rate_limited'],
    500: ['internal'],
    503: ['internal', 'llm_unavailable', 'llm_budget_exhausted', 'knowledge_unavailable'],
    504: ['internal'],
  };
  return allowed[status]?.includes(code) === true;
}

async function projectApiError(upstream, controller, configured, upstreamUrl) {
  const raw = await readBoundedBody(upstream, controller.signal);
  if (!raw.ok) return errorResponse(raw.reason);
  let body;
  try {
    body = JSON.parse(raw.text);
  } catch {
    return errorResponse('upstream_invalid_json');
  }
  if (!validErrorBody(body) || !compatibleErrorStatus(body.error.code, upstream.status)) {
    return errorResponse('upstream_schema_mismatch');
  }
  const projectedReason = projectedErrorReason(body.error.code, upstream.status);
  if (containsSensitiveValue(
    { status: 'unavailable', reason: projectedReason, request_id: body.request_id },
    [configured.token],
    [
      configured.baseValue,
      upstreamUrl.origin,
      upstreamUrl.hostname,
      configured.baseUrl.pathname === '/' ? null : configured.baseUrl.pathname,
      upstreamUrl.toString(),
    ],
  )) return errorResponse('upstream_schema_mismatch');
  return errorResponse(projectedReason, body.request_id);
}

async function proxyRequest({
  environment,
  endpoint,
  method,
  body,
  validator,
  projector,
  fetchImpl,
  timeoutMs,
  projectErrors = false,
  onAdmitted,
}) {
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return errorResponse('site_not_configured');
  const upstreamUrl = new URL(endpoint, configured.baseUrl);
  const kind = endpoint === 'v1/translations'
    ? 'translations'
    : (endpoint === 'v1/meta' || endpoint === 'v1/dictionary')
      ? 'meta'
      : 'terms';
  const admission = await admitRequest(environment, kind, body ? Array.from(body.text).length : 0);
  if (!admission.ok) return admission.response;
  onAdmitted?.();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${configured.token}`,
    };
    const init = {
      method,
      headers,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal: controller.signal,
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const upstream = await fetchImpl(upstreamUrl, init);

    if (upstream.status >= 300 && upstream.status < 400) {
      return rejectUpstream(upstream, 'upstream_redirect');
    }
    if (projectErrors && [400, 401, 403, 413, 422, 429, 500, 503, 504].includes(upstream.status)) {
      const contentType = upstream.headers.get('content-type') ?? '';
      if (!strictJsonContentType(contentType)) {
        return rejectUpstream(upstream, 'upstream_invalid_content_type');
      }
      return await projectApiError(upstream, controller, configured, upstreamUrl);
    }
    if (upstream.status === 401) return rejectUpstream(upstream, 'upstream_unauthorized');
    if (upstream.status === 403) return rejectUpstream(upstream, 'upstream_forbidden');
    if (upstream.status === 404) return rejectUpstream(upstream, 'upstream_not_found');
    if (upstream.status === 429) return rejectUpstream(upstream, 'upstream_rate_limited');
    if (upstream.status === 504) return rejectUpstream(upstream, 'upstream_timeout');
    if (upstream.status >= 500) return rejectUpstream(upstream, 'upstream_unavailable');
    if (upstream.status !== 200) return rejectUpstream(upstream, 'upstream_network_error');

    const contentType = upstream.headers.get('content-type') ?? '';
    if (!strictJsonContentType(contentType)) {
      return rejectUpstream(upstream, 'upstream_invalid_content_type');
    }
    const raw = await readBoundedBody(upstream, controller.signal);
    if (!raw.ok) return errorResponse(raw.reason);

    let upstreamBody;
    try {
      upstreamBody = JSON.parse(raw.text);
    } catch {
      return errorResponse('upstream_invalid_json');
    }
    if (!validator(upstreamBody)) return errorResponse('upstream_schema_mismatch');
    const clientBody = projector(upstreamBody);
    if (
      containsSensitiveValue(
        upstreamBody,
        [configured.token],
        [
          configured.baseValue,
          upstreamUrl.origin,
          upstreamUrl.hostname,
          configured.baseUrl.pathname === '/' ? null : configured.baseUrl.pathname,
          upstreamUrl.toString(),
        ],
      )
    ) {
      return errorResponse('upstream_schema_mismatch');
    }
    return jsonResponse(200, clientBody);
  } catch {
    return errorResponse(controller.signal.aborted ? 'upstream_timeout' : 'upstream_network_error');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{
 *   environment?: Record<string, unknown>,
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 *   forceRefresh?: boolean,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function proxyMetaRequest({
  environment,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
} = {}) {
  return proxyRequest({
    environment,
    endpoint: 'v1/meta',
    method: 'GET',
    validator: validMetaBody,
    projector: (body) => ({
      schema_version: body.schema_version,
      source_commit: body.source_commit,
      game_version: Object.hasOwn(body, 'source_game_version') ? body.source_game_version : null,
      resource_version: Object.hasOwn(body, 'source_resource_version') ? body.source_resource_version : null,
      changelist: Object.hasOwn(body, 'source_changelist') ? body.source_changelist : null,
      term_count: body.term_count,
      request_id: body.request_id,
    }),
    fetchImpl,
    timeoutMs,
  });
}

const TERMS_CACHE_TTL_MS = 60_000;
const TERMS_CACHE_LIMIT = 256;
const termsCache = new WeakMap();

function knownDictionaryRevision(environment, configured) {
  if (typeof environment !== 'object' || environment === null) return 'unverified';
  const slot = dictionaryCache.get(environment);
  if (!slot || slot.baseValue !== configured.baseValue) return 'unverified';
  return slot.entry?.status === 200 && typeof slot.entry.revision === 'string'
    ? slot.entry.revision
    : 'unverified';
}

/**
 * @param {{
 *   environment?: Record<string, unknown>,
 *   query?: string,
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function proxyTermsRequest({
  environment,
  query,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
  now = Date.now,
} = {}) {
  if (!nonEmptyString(query) || Array.from(query.trim()).length > 200 || query.length > 4096) return errorResponse('site_invalid_request');
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return errorResponse('site_not_configured');
  const normalizedQuery = query.trim();
  const revision = knownDictionaryRevision(environment, configured);
  const cacheKey = `${revision}\u0000${normalizedQuery}`;
  const cacheable = typeof environment === 'object' && environment !== null;
  let slot = cacheable ? termsCache.get(environment) : undefined;
  if (cacheable && (!slot || slot.baseValue !== configured.baseValue)) {
    slot = { baseValue: configured.baseValue, entries: new Map() };
    termsCache.set(environment, slot);
  }
  const currentTime = now();
  if (slot) {
    const cached = slot.entries.get(cacheKey);
    if (cached) {
      if (cached.expires > currentTime) {
        slot.entries.delete(cacheKey);
        slot.entries.set(cacheKey, cached);
        return new Response(cached.text, { status: 200, headers: JSON_HEADERS });
      }
      slot.entries.delete(cacheKey);
    }
  }
  const search = new URLSearchParams({ q: normalizedQuery });
  const response = await proxyRequest({
    environment,
    endpoint: `v1/terms?${search}`,
    method: 'GET',
    validator: validTermsBody,
    projector: (result) => ({
      query: result.query,
      matches: result.matches.map((match) => ({
        zh: match.zh,
        en: match.en,
        category: match.category,
        score: match.score,
        reason: match.reason,
      })),
      request_id: result.request_id,
    }),
    fetchImpl,
    timeoutMs,
    projectErrors: true,
  });
  if (slot && response.status === 200) {
    const text = await response.text();
    if (slot.entries.has(cacheKey)) {
      slot.entries.delete(cacheKey);
    } else if (slot.entries.size >= TERMS_CACHE_LIMIT) {
      const oldest = slot.entries.keys().next().value;
      if (oldest !== undefined) slot.entries.delete(oldest);
    }
    slot.entries.set(cacheKey, { text, expires: now() + TERMS_CACHE_TTL_MS });
    return new Response(text, { status: 200, headers: JSON_HEADERS });
  }
  return response;
}

/**
 * @param {{
 *   environment?: Record<string, unknown>,
 *   input?: {text: string, to?: 'en' | 'zh', context?: Record<string, unknown>, include_prompt_references?: boolean},
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function proxyTranslationRequest({
  environment,
  input,
  fetchImpl = globalThis.fetch,
  timeoutMs = 100_000,
} = {}) {
  if (!validTranslationInput(input)) return errorResponse('site_invalid_request');
  const wantsContext = input.context !== undefined;
  const wantsPromptReferences = input.include_prompt_references === true;
  /** @type {Record<string, unknown>} */
  const body = { text: input.text, ...(input.to === undefined ? {} : { to: input.to }) };
  let expectPromptReferences = false;
  if (wantsContext || wantsPromptReferences) {
    // Forward context / retrieval_mode / include_prompt_references only to a service that lists each capability.
    const found = await lookupCapabilities({ environment, fetchImpl });
    const capabilities = found.ok ? found.capabilities : [];
    if (wantsContext && capabilities.includes(CAPABILITY_TRANSLATION_CONTEXT)) {
      if (Object.hasOwn(input.context, 'retrieval_mode') && !capabilities.includes(CAPABILITY_KNOWLEDGE_RETRIEVAL)) {
        /** @type {Record<string, unknown>} */
        const strippedContext = {};
        if (Object.hasOwn(input.context, 'before')) strippedContext.before = input.context.before;
        if (Object.hasOwn(input.context, 'precedents')) strippedContext.precedents = input.context.precedents;
        body.context = strippedContext;
      } else {
        body.context = input.context;
      }
    }
    if (wantsPromptReferences && capabilities.includes(CAPABILITY_PROMPT_REFERENCES)) {
      body.include_prompt_references = true;
      expectPromptReferences = true;
    }
  }
  return proxyRequest({
    environment,
    endpoint: 'v1/translations',
    method: 'POST',
    body,
    validator: (result) => validTranslationBody(result, { expectPromptReferences }),
    projector: (result) => (expectPromptReferences
      ? {
          kind: result.kind,
          text: result.text,
          direction: result.direction,
          dictionary_miss: result.dictionary_miss,
          request_id: result.request_id,
          prompt_references: projectPromptReferences(result.prompt_references),
        }
      : {
          kind: result.kind,
          text: result.text,
          direction: result.direction,
          dictionary_miss: result.dictionary_miss,
          request_id: result.request_id,
        }),
    fetchImpl,
    timeoutMs,
    projectErrors: true,
  });
}

function validTranslationInput(value) {
  if (!plainObject(value)) return false;
  const keys = ['text'];
  if (value.to !== undefined) keys.push('to');
  if (value.context !== undefined) keys.push('context');
  if (value.include_prompt_references !== undefined) keys.push('include_prompt_references');
  if (!exactKeys(value, keys)) {
    return false;
  }
  if (value.context !== undefined && !validTranslationContext(value.context)) return false;
  if (value.include_prompt_references !== undefined && typeof value.include_prompt_references !== 'boolean') {
    return false;
  }
  return nonEmptyString(value.text)
    && Array.from(value.text).length <= 2000
    && (value.to === undefined || value.to === 'en' || value.to === 'zh');
}

/**
 * @param {{
 *   environment?: Record<string, unknown>,
 *   input?: {source: string, target: string, direction: 'en' | 'zh', resolutions?: object[]},
 *   features?: {dense?: boolean, reason?: boolean, ambiguous?: boolean},
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function proxyReviewRequest({
  environment,
  input,
  features: requested,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
} = {}) {
  const features = normalizeReviewFeatures(requested);
  // Features belong to review-v2 only, and ambiguous-mention-v1 needs reason-v1; the parser enforces the same on the header.
  if ((features.dense || features.reason || features.ambiguous) && input?.review_version !== 'review-v2') return errorResponse('site_invalid_request');
  if (features.ambiguous && !features.reason) return errorResponse('site_invalid_request');
  if (!validReviewInput(input, features)) return errorResponse('site_invalid_request');
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return errorResponse('site_not_configured');
  const admission = await admitRequest(environment, 'review', 0);
  if (!admission.ok) return admission.response;
  const upstreamUrl = new URL('v1/reviews', configured.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${configured.token}`,
      'content-type': 'application/json',
      ...(input.review_version === 'review-v2' ? { 'X-WuwaTerm-Matcher-Basis': '1' } : {}),
      ...(reviewFeatureTokens(features) ? { 'X-WuwaTerm-Review-Features': reviewFeatureTokens(features) } : {}),
    };
    const upstream = await fetchImpl(upstreamUrl, {
      method: 'POST',
      headers,
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal: controller.signal,
      body: JSON.stringify(input),
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      return rejectUpstream(upstream, 'upstream_redirect');
    }
    if ([400, 401, 403, 413, 422, 429, 500, 503, 504].includes(upstream.status)) {
      const contentType = upstream.headers.get('content-type') ?? '';
      if (!strictJsonContentType(contentType)) {
        return rejectUpstream(upstream, 'upstream_invalid_content_type');
      }
      return await projectApiError(upstream, controller, configured, upstreamUrl);
    }
    if (upstream.status === 404) return rejectUpstream(upstream, 'upstream_not_found');
    if (upstream.status !== 200) return rejectUpstream(upstream, 'upstream_network_error');
    const contentType = upstream.headers.get('content-type') ?? '';
    if (!strictJsonContentType(contentType)) {
      return rejectUpstream(upstream, 'upstream_invalid_content_type');
    }
    const raw = await readBoundedBody(upstream, controller.signal);
    if (!raw.ok) return errorResponse(raw.reason);
    let upstreamBody;
    try {
      upstreamBody = JSON.parse(raw.text);
    } catch {
      return errorResponse('upstream_invalid_json');
    }
    if (!validReviewBody(upstreamBody, input, features)) return errorResponse('upstream_schema_mismatch');
    if (input.review_version === 'review-v2' && (upstreamBody.source_revision !== await revisionOf(input.source)
      || upstreamBody.target_revision !== await revisionOf(input.target))) return errorResponse('upstream_schema_mismatch');
    if (
      containsSensitiveValue(
        upstreamBody,
        [configured.token],
        [
          configured.baseValue,
          upstreamUrl.origin,
          upstreamUrl.hostname,
          configured.baseUrl.pathname === '/' ? null : configured.baseUrl.pathname,
          upstreamUrl.toString(),
        ],
      )
    ) {
      return errorResponse('upstream_schema_mismatch');
    }
    const honored = honoredReviewFeatures(upstream.headers.get(REVIEW_FEATURES_HEADER), features);
    return jsonResponse(200, {
      request_id: upstreamBody.request_id,
      source_revision: upstreamBody.source_revision,
      target_revision: upstreamBody.target_revision,
      rule_version: upstreamBody.rule_version,
      ...(input.review_version === 'review-v2'
        ? { matcher_revision: upstreamBody.matcher_revision }
        : {}),
      dictionary: {
        schema_version: upstreamBody.dictionary.schema_version,
        source_commit: upstreamBody.dictionary.source_commit,
        term_count: upstreamBody.dictionary.term_count,
        ...(input.review_version === 'review-v2' ? { revision: upstreamBody.dictionary.revision } : {}),
      },
      coverage: {
        evaluated: upstreamBody.coverage.evaluated,
        not_evaluated: upstreamBody.coverage.not_evaluated,
        rules: upstreamBody.coverage.rules,
      },
      findings: upstreamBody.findings.map((finding) => ({
        id: finding.id,
        verdict: finding.verdict,
        rule_id: finding.rule_id,
        source_span: finding.source_span,
        target_span: finding.target_span,
        candidates: finding.candidates.map((candidate) => ({
          zh: candidate.zh,
          en: candidate.en,
          category: candidate.category,
          ...(input.review_version === 'review-v2' ? { candidate_id: candidate.candidate_id } : {}),
          sources: candidate.sources.map((source) => ({
            source_file: source.source_file,
            source_id: source.source_id,
          })),
        })),
        candidates_truncated: finding.candidates_truncated,
        ...(Object.hasOwn(finding, 'reason') ? { reason: finding.reason } : {}),
      })),
      truncated: upstreamBody.truncated,
    }, honored ? { 'X-WuwaTerm-Review-Features': honored } : undefined);
  } catch {
    return errorResponse(controller.signal.aborted ? 'upstream_timeout' : 'upstream_network_error');
  } finally {
    clearTimeout(timer);
  }
}

// ---- capabilities (GET /v1/capabilities) and semantic review ----

const CAPABILITY_TTL_MS = 300_000;
const CAPABILITY_FAILURE_TTL_MS = 30_000;
const capabilityCache = new WeakMap();
const DICTIONARY_TTL_MS = 60_000;
const DICTIONARY_FAILURE_TTL_MS = 10_000;
const dictionaryCache = new WeakMap();

function sensitiveToUpstream(body, configured, upstreamUrl) {
  return containsSensitiveValue(body, [configured.token], [
    configured.baseValue,
    upstreamUrl.origin,
    upstreamUrl.hostname,
    configured.baseUrl.pathname === '/' ? null : configured.baseUrl.pathname,
    upstreamUrl.toString(),
  ]);
}

// Not admitted through the shared pool: Core gives this probe its own window.
async function fetchCapabilities(configured, fetchImpl, timeoutMs) {
  const upstreamUrl = new URL('v1/capabilities', configured.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fail = (response) => ({ ok: false, response });
  try {
    const upstream = await fetchImpl(upstreamUrl, {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${configured.token}` },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal: controller.signal,
    });
    if (upstream.status >= 300 && upstream.status < 400) return fail(rejectUpstream(upstream, 'upstream_redirect'));
    // An older service has no such route: degrade to the old behaviour.
    if (upstream.status === 404) {
      cancelUpstreamBody(upstream);
      return { ok: true, capabilities: [], request_id: null };
    }
    if ([400, 401, 403, 413, 422, 429, 500, 503, 504].includes(upstream.status)) {
      if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
        return fail(rejectUpstream(upstream, 'upstream_invalid_content_type'));
      }
      return fail(await projectApiError(upstream, controller, configured, upstreamUrl));
    }
    if (upstream.status !== 200) return fail(rejectUpstream(upstream, 'upstream_network_error'));
    if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
      return fail(rejectUpstream(upstream, 'upstream_invalid_content_type'));
    }
    const raw = await readBoundedBody(upstream, controller.signal);
    if (!raw.ok) return fail(errorResponse(raw.reason));
    let body;
    try { body = JSON.parse(raw.text); } catch { return fail(errorResponse('upstream_invalid_json')); }
    if (!validCapabilitiesResponse(body) || sensitiveToUpstream(body, configured, upstreamUrl)) {
      return fail(errorResponse('upstream_schema_mismatch'));
    }
    return { ok: true, ...projectCapabilities(body) };
  } catch {
    return fail(errorResponse(controller.signal.aborted ? 'upstream_timeout' : 'upstream_network_error'));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cached capability lookup (300 s for success and 404, 30 s for failure).
 * Failures keep only status and body text so every caller gets a fresh Response.
 * @returns {Promise<{ok: true, capabilities: string[], request_id: string | null}
 *   | {ok: false, response: Response}>}
 */
export async function lookupCapabilities({
  environment,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
  now = Date.now,
} = {}) {
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return { ok: false, response: errorResponse('site_not_configured') };
  const cacheable = typeof environment === 'object' && environment !== null;
  let slot = cacheable ? capabilityCache.get(environment) : undefined;
  if (cacheable && !slot) { slot = { entry: null, inflight: null }; capabilityCache.set(environment, slot); }
  const replay = (entry) => entry.ok
    ? { ok: true, capabilities: [...entry.capabilities], request_id: entry.request_id }
    : { ok: false, response: new Response(entry.text, { status: entry.status, headers: JSON_HEADERS }) };
  if (slot?.entry && slot.entry.expires > now()) return replay(slot.entry);
  if (slot?.inflight) return replay(await slot.inflight);
  const run = (async () => {
    const result = await fetchCapabilities(configured, fetchImpl, timeoutMs);
    const entry = result.ok
      ? { ok: true, capabilities: result.capabilities, request_id: result.request_id, expires: now() + CAPABILITY_TTL_MS }
      : { ok: false, status: result.response.status, text: await result.response.text(), expires: now() + CAPABILITY_FAILURE_TTL_MS };
    if (slot) slot.entry = entry;
    return entry;
  })();
  if (slot) slot.inflight = run;
  try { return replay(await run); } finally { if (slot) slot.inflight = null; }
}

/**
 * @param {{environment?: Record<string, unknown>, fetchImpl?: typeof globalThis.fetch, timeoutMs?: number}} [options]
 * @returns {Promise<Response>}
 */
export async function proxyCapabilitiesRequest({
  environment,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
} = {}) {
  const found = await lookupCapabilities({ environment, fetchImpl, timeoutMs });
  if (!found.ok) return found.response;
  return jsonResponse(200, { capabilities: found.capabilities, request_id: found.request_id });
}

/**
 * Authoritative read-only dictionary identity (`GET /v1/dictionary`, capability `dictionary-identity-v1`).
 * Checks capabilities first (returning 503 `dictionary_identity_unavailable` without hitting Core 404 or charging
 * quota when absent), caches responses server-side (60 s success / 10 s upstream error) per environment/upstream so
 * clients do not hammer Core SHA-256 or burn `meta` quota, and charges `kind = 'meta'` on upstream fetch.
 * @param {{
 *   environment?: Record<string, unknown>,
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 *   now?: () => number,
 *   forceRefresh?: boolean,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function proxyDictionaryRequest({
  environment,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
  now = Date.now,
  forceRefresh = false,
} = {}) {
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return errorResponse('site_not_configured');
  const found = await lookupCapabilities({ environment, fetchImpl, timeoutMs, now });
  if (!found.ok) return found.response;
  if (!found.capabilities.includes(CAPABILITY_DICTIONARY_IDENTITY)) {
    return errorResponse('dictionary_identity_unavailable');
  }

  const cacheable = typeof environment === 'object' && environment !== null;
  let slot = cacheable ? dictionaryCache.get(environment) : undefined;
  if (cacheable && (!slot || slot.baseValue !== configured.baseValue)) {
    slot = { baseValue: configured.baseValue, entry: null, inflight: null, generation: 0 };
    dictionaryCache.set(environment, slot);
  }
  const replay = (entry) => new Response(entry.text, {
    status: entry.status,
    headers: entry.retryAfter ? { ...JSON_HEADERS, 'retry-after': entry.retryAfter } : JSON_HEADERS,
  });
  if (!forceRefresh) {
    if (slot?.entry && slot.entry.expires > now()) return replay(slot.entry);
    if (slot?.inflight) return replay(await slot.inflight);
  }

  let runGen = 0;
  const run = (async () => {
    const response = await proxyRequest({
      environment,
      endpoint: 'v1/dictionary',
      method: 'GET',
      validator: validDictionaryBody,
      projector: (body) => ({
        revision: body.revision,
        schema_version: body.schema_version,
        source_commit: body.source_commit,
        game_version: body.source_game_version,
        term_count: body.term_count,
        request_id: body.request_id,
      }),
      fetchImpl,
      timeoutMs,
      projectErrors: true,
      onAdmitted: () => {
        if (slot) runGen = ++slot.generation;
      },
    });
    const text = await response.text();
    const retryAfter = response.headers.get('retry-after');
    let parsedReason = null;
    let revision = null;
    if (response.status === 200) {
      try { revision = JSON.parse(text)?.revision ?? null; } catch { revision = null; }
    } else {
      try { parsedReason = JSON.parse(text)?.reason ?? null; } catch { parsedReason = null; }
    }
    const localPoolDenial = parsedReason === 'shared_pool_busy'
      || parsedReason === 'shared_pool_unavailable'
      || parsedReason === 'meta_pool_exhausted';
    const entry = {
      status: response.status,
      text,
      retryAfter,
      revision,
      expires: now() + (response.status === 200 ? DICTIONARY_TTL_MS : DICTIONARY_FAILURE_TTL_MS),
    };
    if (slot && !localPoolDenial && runGen > 0 && slot.generation === runGen) slot.entry = entry;
    return entry;
  })();
  if (slot && !forceRefresh) slot.inflight = run;
  try {
    return replay(await run);
  } finally {
    if (slot && slot.inflight === run) slot.inflight = null;
  }
}

/**
 * Semantic review of one paired segment. Charged as one translation whose
 * characters are the longer side; only when the service lists the capability.
 * @param {{environment?: Record<string, unknown>, input?: object, fetchImpl?: typeof globalThis.fetch, timeoutMs?: number}} [options]
 * @returns {Promise<Response>}
 */
export async function proxySemanticReviewRequest({
  environment,
  input,
  fetchImpl = globalThis.fetch,
  timeoutMs = 100_000,
} = {}) {
  if (!validSemanticReviewRequest(input)) return errorResponse('site_invalid_request');
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return errorResponse('site_not_configured');
  const found = await lookupCapabilities({ environment, fetchImpl });
  if (!found.ok) return found.response;
  if (!found.capabilities.includes(CAPABILITY_SEMANTIC_REVIEW)) return errorResponse('semantic_review_unavailable');
  const admission = await admitRequest(
    environment, 'translations', Math.max(Array.from(input.source).length, Array.from(input.target).length),
  );
  if (!admission.ok) return admission.response;
  const upstreamUrl = new URL('v1/semantic-reviews', configured.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetchImpl(upstreamUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${configured.token}`,
        'content-type': 'application/json',
      },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal: controller.signal,
      body: JSON.stringify(input),
    });
    if (upstream.status >= 300 && upstream.status < 400) return rejectUpstream(upstream, 'upstream_redirect');
    if ([400, 401, 403, 413, 422, 429, 500, 503, 504].includes(upstream.status)) {
      if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
        return rejectUpstream(upstream, 'upstream_invalid_content_type');
      }
      return await projectApiError(upstream, controller, configured, upstreamUrl);
    }
    if (upstream.status === 404) return rejectUpstream(upstream, 'upstream_not_found');
    if (upstream.status !== 200) return rejectUpstream(upstream, 'upstream_network_error');
    if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
      return rejectUpstream(upstream, 'upstream_invalid_content_type');
    }
    const raw = await readBoundedBody(upstream, controller.signal);
    if (!raw.ok) return errorResponse(raw.reason);
    let body;
    try { body = JSON.parse(raw.text); } catch { return errorResponse('upstream_invalid_json'); }
    if (!validSemanticReviewResponse(body, input.source, input.target)
      || !await verifySemanticReviewIdentity(body, input.source, input.target)
      || sensitiveToUpstream(body, configured, upstreamUrl)) {
      return errorResponse('upstream_schema_mismatch');
    }
    return jsonResponse(200, projectSemanticReviewResponse(body));
  } catch {
    return errorResponse(controller.signal.aborted ? 'upstream_timeout' : 'upstream_network_error');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Layer 1 deterministic structure checks (Core `POST /v1/structure-checks`, ADR 0022). Only when the service lists
 * `structure-check-v1`; each call counts as one review against the shared pool, as Core counts it against the device's review limit.
 * Nothing is stored and no model is called; the response is validated against the request and rebuilt from whitelists.
 * @param {{environment?: Record<string, unknown>, input?: object, fetchImpl?: typeof globalThis.fetch, timeoutMs?: number}} [options]
 * @returns {Promise<Response>}
 */
export async function proxyStructureCheckRequest({
  environment,
  input,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
} = {}) {
  if (!validStructureCheckRequest(input)) return errorResponse('site_invalid_request');
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return errorResponse('site_not_configured');
  const found = await lookupCapabilities({ environment, fetchImpl });
  if (!found.ok) return found.response;
  if (!found.capabilities.includes(CAPABILITY_STRUCTURE_CHECK)) return errorResponse('structure_check_unavailable');
  const admission = await admitRequest(environment, 'review', 0);
  if (!admission.ok) return admission.response;
  const upstreamUrl = new URL('v1/structure-checks', configured.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetchImpl(upstreamUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${configured.token}`,
        'content-type': 'application/json',
      },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal: controller.signal,
      body: JSON.stringify(input),
    });
    if (upstream.status >= 300 && upstream.status < 400) return rejectUpstream(upstream, 'upstream_redirect');
    if ([400, 401, 403, 413, 422, 429, 500, 503, 504].includes(upstream.status)) {
      if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
        return rejectUpstream(upstream, 'upstream_invalid_content_type');
      }
      return await projectApiError(upstream, controller, configured, upstreamUrl);
    }
    if (upstream.status === 404) return rejectUpstream(upstream, 'upstream_not_found');
    if (upstream.status !== 200) return rejectUpstream(upstream, 'upstream_network_error');
    if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
      return rejectUpstream(upstream, 'upstream_invalid_content_type');
    }
    const raw = await readBoundedBody(upstream, controller.signal, STRUCTURE_LIMITS.responseBytes);
    if (!raw.ok) return errorResponse(raw.reason);
    let body;
    try { body = JSON.parse(raw.text); } catch { return errorResponse('upstream_invalid_json'); }
    if (!validStructureCheckResponse(body, /** @type {any} */ (input)) || sensitiveToUpstream(body, configured, upstreamUrl)) {
      return errorResponse('upstream_schema_mismatch');
    }
    return jsonResponse(200, projectStructureCheckResponse(body));
  } catch {
    return errorResponse(controller.signal.aborted ? 'upstream_timeout' : 'upstream_network_error');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A structure-check request: JSON of at most 64 KiB (Core's own body limit), shaped as validStructureCheckRequest requires.
 * @param {Request} request
 * @returns {Promise<{ok: true, input: object} | {ok: false, response: Response}>}
 */
export async function parseStructureCheckRequest(request) {
  if (!strictJsonContentType(request.headers.get('content-type') ?? '')) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > STRUCTURE_LIMITS.requestBytes) {
      return { ok: false, response: errorResponse('site_request_too_large') };
    }
  }
  const requestBody = await readBoundedRequestBody(request, STRUCTURE_LIMITS.requestBytes);
  if (!requestBody.ok) return { ok: false, response: errorResponse(requestBody.reason) };
  let value;
  try {
    value = JSON.parse(requestBody.text);
  } catch {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  if (!validStructureCheckRequest(value)) return { ok: false, response: errorResponse('site_invalid_request') };
  return { ok: true, input: value };
}

/**
 * Read-only companion domain knowledge retrieval (`POST /v1/knowledge/query`, capability
 * `knowledge-retrieval-v1`, Core ADR 0025). Modelled after `proxyStructureCheckRequest` (never
 * `proxyRequest`): requires `knowledge-retrieval-v1` before charging quota, pins `mode: "lexical"`
 * server-side, reuses `terms` quota with 0 characters (no DB migration), validates both v0.17.0
 * and K1 shapes strictly (all-or-nothing), and projects `503 knowledge_unavailable` separately
 * from generic upstream errors when the companion KB degrades after capability caching.
 * @param {{
 *   environment?: Record<string, unknown>,
 *   input?: {query: string, top_k?: number, categories?: string[] | null},
 *   fetchImpl?: typeof globalThis.fetch,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<Response>}
 */
export async function proxyKnowledgeQueryRequest({
  environment,
  input,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8_000,
} = {}) {
  if (!validKnowledgeQueryRequest(input)) return errorResponse('site_invalid_request');
  const upstreamPayload = JSON.stringify(buildUpstreamKnowledgeQueryBody(input));
  if (new TextEncoder().encode(upstreamPayload).byteLength > KNOWLEDGE_LIMITS.requestBytes) {
    return errorResponse('site_request_too_large');
  }
  const configured = configuredUpstream(environment);
  if (!configured || typeof fetchImpl !== 'function') return errorResponse('site_not_configured');
  const found = await lookupCapabilities({ environment, fetchImpl });
  if (!found.ok) return found.response;
  if (!found.capabilities.includes(CAPABILITY_KNOWLEDGE_RETRIEVAL)) {
    return errorResponse('knowledge_unavailable');
  }
  const admission = await admitRequest(environment, 'terms', 0);
  if (!admission.ok) return admission.response;
  const upstreamUrl = new URL('v1/knowledge/query', configured.baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const upstream = await fetchImpl(upstreamUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${configured.token}`,
        'content-type': 'application/json',
      },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      signal: controller.signal,
      body: upstreamPayload,
    });
    if (upstream.status >= 300 && upstream.status < 400) return rejectUpstream(upstream, 'upstream_redirect');
    if ([400, 401, 403, 413, 422, 429, 500, 503, 504].includes(upstream.status)) {
      if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
        return rejectUpstream(upstream, 'upstream_invalid_content_type');
      }
      return await projectApiError(upstream, controller, configured, upstreamUrl);
    }
    if (upstream.status === 404) return rejectUpstream(upstream, 'upstream_not_found');
    if (upstream.status !== 200) return rejectUpstream(upstream, 'upstream_network_error');
    if (!strictJsonContentType(upstream.headers.get('content-type') ?? '')) {
      return rejectUpstream(upstream, 'upstream_invalid_content_type');
    }
    const raw = await readBoundedBody(upstream, controller.signal, KNOWLEDGE_LIMITS.responseBytes);
    if (!raw.ok) return errorResponse(raw.reason);
    let body;
    try { body = JSON.parse(raw.text); } catch { return errorResponse('upstream_invalid_json'); }
    if (!validKnowledgeQueryResponse(body, input) || sensitiveToUpstream(body, configured, upstreamUrl)) {
      return errorResponse('upstream_schema_mismatch');
    }
    return jsonResponse(200, projectKnowledgeQueryResponse(body));
  } catch {
    return errorResponse(controller.signal.aborted ? 'upstream_timeout' : 'upstream_network_error');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parse a client `POST /api/knowledge/query` request: JSON of at most 32 KiB with only `query`,
 * optional `top_k`, and optional `categories`.
 * @param {Request} request
 * @returns {Promise<{ok: true, input: {query: string, top_k?: number, categories?: string[] | null}} | {ok: false, response: Response}>}
 */
export async function parseKnowledgeQueryRequest(request) {
  if (!strictJsonContentType(request.headers.get('content-type') ?? '')) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > KNOWLEDGE_LIMITS.requestBytes) {
      return { ok: false, response: errorResponse('site_request_too_large') };
    }
  }
  const requestBody = await readBoundedRequestBody(request, KNOWLEDGE_LIMITS.requestBytes);
  if (!requestBody.ok) return { ok: false, response: errorResponse(requestBody.reason) };
  let value;
  try {
    value = JSON.parse(requestBody.text);
  } catch {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  if (!validKnowledgeQueryRequest(value)) return { ok: false, response: errorResponse('site_invalid_request') };
  return { ok: true, input: value };
}

/**
 * @param {Request} request
 * @returns {{ok: true, query: string} | {ok: false, response: Response}}
 */
export function parseTermsRequest(request) {
  let query;
  try {
    query = new URL(request.url).searchParams.get('q');
  } catch {
    query = null;
  }
  if (!nonEmptyString(query) || Array.from(query.trim()).length > 200 || query.length > 4096) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  return { ok: true, query };
}

/**
 * @param {Request} request
 * @returns {Promise<
 *   {ok: true, input: {text: string, to?: 'en' | 'zh', context?: Record<string, unknown>, include_prompt_references?: boolean}}
 *   | {ok: false, response: Response}
 * >}
 */
export async function parseTranslationRequest(request) {
  if (!strictJsonContentType(request.headers.get('content-type') ?? '')) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SITE_REQUEST_BYTES) {
      return { ok: false, response: errorResponse('site_request_too_large') };
    }
  }
  const requestBody = await readBoundedRequestBody(request);
  if (!requestBody.ok) return { ok: false, response: errorResponse(requestBody.reason) };
  let value;
  try {
    value = JSON.parse(requestBody.text);
  } catch {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  if (plainObject(value) && (value.to === null || value.context === null)) {
    value = { ...value };
    if (value.to === null) delete value.to;
    if (value.context === null) delete value.context;
  }
  if (!validTranslationInput(value)) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  return { ok: true, input: value };
}

/**
 * @param {Request} request
 * @returns {Promise<
 *   {ok: true, input: {source: string, target: string, direction: 'en' | 'zh', resolutions?: object[]}, features: {dense: boolean, reason: boolean, ambiguous: boolean}}
 *   | {ok: false, response: Response}
 * >}
 */
export async function parseReviewRequest(request) {
  if (!strictJsonContentType(request.headers.get('content-type') ?? '')) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SITE_REVIEW_REQUEST_BYTES) {
      return { ok: false, response: errorResponse('site_request_too_large') };
    }
  }
  const requestBody = await readBoundedRequestBody(request, MAX_SITE_REVIEW_REQUEST_BYTES);
  if (!requestBody.ok) return { ok: false, response: errorResponse(requestBody.reason) };
  let value;
  try {
    value = JSON.parse(requestBody.text);
  } catch {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  const features = parseReviewFeatures(request.headers.get(REVIEW_FEATURES_HEADER), plainObject(value) ? value.review_version : undefined);
  if (features === null || !validReviewInput(value, features)) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  return { ok: true, input: value, features };
}

/**
 * @param {Request} request
 * @returns {Promise<{ok: true, input: object} | {ok: false, response: Response}>}
 */
export async function parseSemanticReviewRequest(request) {
  const parsed = await parseJsonRequest(request);
  if (!parsed.ok) return parsed;
  if (!validSemanticReviewRequest(parsed.value)) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  return { ok: true, input: parsed.value };
}

async function parseJsonRequest(request) {
  if (!strictJsonContentType(request.headers.get('content-type') ?? '')) {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    const parsed = Number(contentLength);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SITE_REQUEST_BYTES) {
      return { ok: false, response: errorResponse('site_request_too_large') };
    }
  }
  const requestBody = await readBoundedRequestBody(request);
  if (!requestBody.ok) return { ok: false, response: errorResponse(requestBody.reason) };
  try {
    return { ok: true, value: JSON.parse(requestBody.text) };
  } catch {
    return { ok: false, response: errorResponse('site_invalid_request') };
  }
}

async function readBoundedRequestBody(request, limit = MAX_SITE_REQUEST_BYTES) {
  if (!request.body) return { ok: true, text: '' };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        cancelWithoutWaiting(reader);
        return { ok: false, reason: 'site_request_too_large' };
      }
      chunks.push(value);
    }
  } catch {
    cancelWithoutWaiting(reader);
    return { ok: false, reason: 'site_invalid_request' };
  } finally {
    try { reader.releaseLock(); } catch { /* already released */ }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: 'site_invalid_request' };
  }
}

/** @returns {Promise<Record<string, unknown>>} */
export async function runtimeEnvironment() {
  if (typeof process !== 'undefined' && process.env.WUWATERM_RUNTIME_MODE === 'selfhost') {
    // The Node startup hook installs a validated DB-backed environment. Never
    // fall back to the process environment when that initialization failed.
    return globalThis[Symbol.for('wuwaterm.node.environment')] ?? {};
  }
  try {
    const { env } = await import('cloudflare:workers');
    return env;
  } catch {
    return process.env;
  }
}
