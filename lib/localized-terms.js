// @ts-check
// localized-terms-v1 wire rules (Core ADR 0027, GET /v1/terms/localized).
// Pure and browser-safe: the BFF validates with it and the quick lookup UI reuses it.
// Lengths are counted in Unicode scalars (Array.from), matching Core.

export const CAPABILITY_LOCALIZED_TERMS = 'localized-terms-v1';

/** Supported explicit query languages for GET /v1/terms/localized. */
export const LOCALIZED_SOURCE_LANGS = Object.freeze(/** @type {const} */ (['zh', 'en', 'ja', 'ko']));

export const LOCALIZED_TERM_LIMITS = Object.freeze({
  query: 200,
  queryRawChars: 4_096,
  minLimit: 1,
  maxLimit: 5,
  defaultLimit: 5,
});

const MATCH_KEYS = Object.freeze(['category', 'en', 'ja', 'ko', 'zh']);
const RESPONSE_KEYS = Object.freeze(['matches', 'query', 'request_id', 'source_lang']);

/** Property-name sets of the wire schemas, keyed by Core's OpenAPI schema name (checked by the contract test). */
export const LOCALIZED_TERMS_WIRE_KEYS = Object.freeze({
  LocalizedTermsResponseBody: RESPONSE_KEYS,
  LocalizedTermMatchBody: MATCH_KEYS,
});

const ISOLATED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

/** @param {unknown} value @returns {value is Record<string, any>} */
function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @param {readonly string[]} keys @returns {value is Record<string, any>} */
function exactKeys(value, keys) {
  return plainObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** @param {unknown} value @param {number} [maxLength] @returns {value is string} */
function boundedText(value, maxLength = 256) {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.length <= maxLength
    && !ISOLATED_SURROGATE.test(value)
    && !CONTROL_CHARS.test(value);
}

/** @param {unknown} value @returns {value is 'zh' | 'en' | 'ja' | 'ko'} */
export function isLocalizedSourceLang(value) {
  return typeof value === 'string' && /** @type {readonly string[]} */ (LOCALIZED_SOURCE_LANGS).includes(value);
}

/** @param {unknown} value @returns {value is string} */
export function validLocalizedTermQuery(value) {
  return typeof value === 'string'
    && value.trim().length > 0
    && !ISOLATED_SURROGATE.test(value)
    && value.length <= LOCALIZED_TERM_LIMITS.queryRawChars
    && Array.from(value.trim()).length <= LOCALIZED_TERM_LIMITS.query;
}

/** @param {unknown} value @returns {boolean} */
export function validLocalizedTermLimit(value) {
  return Number.isInteger(value)
    && /** @type {number} */ (value) >= LOCALIZED_TERM_LIMITS.minLimit
    && /** @type {number} */ (value) <= LOCALIZED_TERM_LIMITS.maxLimit;
}

/** @param {unknown} value @returns {boolean} */
export function validLocalizedTermMatch(value) {
  return exactKeys(value, MATCH_KEYS)
    && boundedText(value.zh, 2_000)
    && boundedText(value.en, 2_000)
    && (value.ja === null || boundedText(value.ja, 2_000))
    && (value.ko === null || boundedText(value.ko, 2_000))
    && boundedText(value.category, 256);
}

/**
 * @param {unknown} value
 * @param {{ query?: string, sourceLang?: 'zh' | 'en' | 'ja' | 'ko', limit?: number }} [expected]
 * @returns {boolean}
 */
export function validLocalizedTermsBody(value, expected) {
  if (!exactKeys(value, RESPONSE_KEYS)) return false;
  if (
    !boundedText(value.query, LOCALIZED_TERM_LIMITS.queryRawChars)
    || !validLocalizedTermQuery(value.query)
    || value.query !== value.query.trim()
  ) return false;
  if (expected?.query !== undefined && value.query !== expected.query) return false;
  if (!isLocalizedSourceLang(value.source_lang)) return false;
  if (expected?.sourceLang !== undefined && value.source_lang !== expected.sourceLang) return false;
  const ceiling = expected?.limit !== undefined && validLocalizedTermLimit(expected.limit)
    ? expected.limit
    : LOCALIZED_TERM_LIMITS.maxLimit;
  const matchedLang = value.source_lang;
  return Array.isArray(value.matches)
    && value.matches.length <= ceiling
    && value.matches.every(match => validLocalizedTermMatch(match) && typeof match[matchedLang] === 'string')
    && boundedText(value.request_id, 256);
}

/**
 * @param {{
 *   query: string,
 *   source_lang: 'zh' | 'en' | 'ja' | 'ko',
 *   matches: Array<{ zh: string, en: string, ja: string | null, ko: string | null, category: string }>,
 *   request_id: string,
 * }} body
 */
export function projectLocalizedTermsBody(body) {
  return {
    query: body.query,
    source_lang: body.source_lang,
    matches: body.matches.map((match) => ({
      zh: match.zh,
      en: match.en,
      ja: match.ja,
      ko: match.ko,
      category: match.category,
    })),
    request_id: body.request_id,
  };
}
