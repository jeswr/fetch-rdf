/**
 * RDF parsing dispatch — body in, dataset out.
 *
 * Mirrors the {@link https://solidproject.org/TR/protocol Solid Protocol v0.11.0 §5.2}
 * "RDF documents are served as `text/turtle` or `application/ld+json`"
 * guarantee: Solid only uses Turtle and JSON-LD in the wild, so we
 * dispatch on the response `Content-Type` and call the relevant native
 * parser directly. N-Triples and N-Quads are routed through n3 too,
 * since the n3 parser handles them natively.
 *
 * Both n3's `StreamParser` and `jsonld-streaming-parser` are Node
 * `Transform` streams, so we feed body chunks in as they arrive and
 * push each emitted quad straight into an `N3.Store`. The full body
 * is never materialised as a single string and the quads are never
 * collected into an intermediate array — important for large
 * resources.
 *
 * @packageDocumentation
 */
import { Store } from 'n3';
import type { ParseRdfOptions } from './types.js';
/** Media types this dispatch helper recognises. Anything else triggers
 * an {@link RdfFetchError} rather than a silent best-effort parse. */
export declare const SUPPORTED_RDF_MEDIA_TYPES: readonly ["text/turtle", "application/n-triples", "application/n-quads", "application/trig", "application/ld+json"];
/** A body we can stream-parse: either a raw string (already in memory)
 * or a web `ReadableStream` of UTF-8 bytes (typically `Response.body`). */
export type RdfBody = string | ReadableStream<Uint8Array>;
/**
 * Parse a Turtle / N-Triples / N-Quads / TriG / JSON-LD body into a
 * fresh in-memory N3 {@link Store}.
 *
 * The body is consumed incrementally: each chunk is written straight
 * into the relevant streaming parser, and each emitted quad is added
 * straight to the store. No intermediate array of quads, no buffered
 * string copy of the body.
 *
 * @param body - Either the body as a string (when already in memory)
 *   or a web `ReadableStream<Uint8Array>` (typically `Response.body`).
 * @param contentTypeHeader - The raw `Content-Type` response header
 *   value. `null` is treated as `text/turtle` (the Solid Protocol §5.2
 *   default).
 * @param options - Optional. `baseIRI` is used to resolve relative
 *   references in the body — in practice the resource URL itself.
 * @throws {@link RdfFetchError} if the media type isn't one of
 *   {@link SUPPORTED_RDF_MEDIA_TYPES}, if the Content-Type header is
 *   malformed, or if the underlying parser throws.
 */
export declare function parseRdf(body: RdfBody, contentTypeHeader: string | null, options?: ParseRdfOptions): Promise<Store>;
/**
 * Parse a media-type header string and return its `type` (no
 * parameters) lowercased. Returns `null` if the header is missing or
 * malformed — useful for `Accept-Patch` probing.
 */
export declare function extractMediaType(headerValue: string | null): string | null;
//# sourceMappingURL=parse.d.ts.map