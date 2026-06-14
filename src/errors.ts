/**
 * Typed error class for everything `@jeswr/fetch-rdf` throws.
 *
 * Carries optional context — HTTP status, final URL, and the response
 * `Content-Type` we attempted to parse — so callers can distinguish
 * "transport failed" from "server returned 404" from "we can't parse this
 * media type" without string-matching the message.
 *
 * @packageDocumentation
 */

/** Optional context fields attached to an {@link RdfFetchError}. */
export interface RdfFetchErrorOptions {
  /** The original error or value that caused this one. */
  cause?: unknown;
  /** HTTP status code, if the error originated from an HTTP response. */
  status?: number;
  /** The final URL the request resolved to (after redirects). */
  url?: string;
  /** The raw `Content-Type` header value of the response, if known. */
  contentType?: string;
}

/**
 * Single error type for fetch + parse failures.
 *
 * The deliberate decision is one error class with discriminator fields,
 * rather than a hierarchy. Solid clients almost always branch on
 * `status` or "did parsing fail", and a flat shape keeps the public
 * surface small. If callers need finer granularity later we can add
 * subclasses without breaking the existing import.
 */
export class RdfFetchError extends Error {
  /** The original cause, if any (e.g. a network error or parser exception). */
  override cause?: unknown;
  /** HTTP status code from a non-2xx response, if applicable. */
  status?: number;
  /** The final request URL (after redirects), if known. */
  url?: string;
  /** Raw `Content-Type` header from the response, if known. */
  contentType?: string;

  constructor(message: string, options: RdfFetchErrorOptions = {}) {
    super(message);
    this.name = 'RdfFetchError';
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.status !== undefined) this.status = options.status;
    if (options.url !== undefined) this.url = options.url;
    if (options.contentType !== undefined) this.contentType = options.contentType;
  }
}

/** Optional context fields attached to a {@link ParseLimitError}. */
export interface ParseLimitErrorOptions extends RdfFetchErrorOptions {
  /** The configured `maxQuads` cap that was exceeded. */
  limit?: number;
}

/**
 * Thrown when a parse exceeds the caller-supplied `maxQuads` cap (see
 * {@link ParseRdfOptions.maxQuads}). The parse is aborted as soon as the
 * count *would* exceed `limit`, so it bounds memory/CPU on hostile or
 * accidentally-huge documents (an expansion-bomb / OOM guard).
 *
 * Subclasses {@link RdfFetchError}, so existing `instanceof RdfFetchError`
 * handlers still catch it; callers wanting to single out a cap hit can
 * branch on `instanceof ParseLimitError` (or check the `limit` field).
 */
export class ParseLimitError extends RdfFetchError {
  /** The configured `maxQuads` cap that was exceeded, if known. */
  limit?: number;

  constructor(message: string, options: ParseLimitErrorOptions = {}) {
    super(message, options);
    this.name = 'ParseLimitError';
    if (options.limit !== undefined) this.limit = options.limit;
  }
}
