/**
 * fetchRdf — GET an RDF resource and parse the body in one call.
 *
 * Wraps the caller's `fetch` (default `globalThis.fetch`), forces a
 * Solid-appropriate `Accept` header, and streams the response body
 * straight into the parser so large responses don't have to be
 * buffered into a single string.
 *
 * @packageDocumentation
 */
import type { FetchRdfOptions, FetchedRdf } from './types.js';
/**
 * Fetch an RDF resource and parse it.
 *
 * @param url - The resource URL.
 * @param options - Optional. See {@link FetchRdfOptions}.
 * @returns A {@link FetchedRdf} containing the parsed dataset and the
 *   response headers. ETag, Content-Type, Link, etc. all live on
 *   `headers` rather than as separate fields, so the surface stays
 *   tight.
 * @throws {@link RdfFetchError} on transport failure, a non-2xx
 *   response, or parse failure. The error's `status`, `url`, and
 *   `contentType` fields are populated where known so callers can
 *   branch without string-matching the message.
 */
export declare function fetchRdf(url: string, options?: FetchRdfOptions): Promise<FetchedRdf>;
//# sourceMappingURL=fetch.d.ts.map