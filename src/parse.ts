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
 * ## Always-stream invariant
 *
 * `parseRdf` **never** buffers the whole document into an intermediate
 * quad array. Both the n3 family (Turtle / N-Triples / N-Quads / TriG via
 * n3's {@link N3StreamParser}) and JSON-LD (via `jsonld-streaming-parser`'s
 * {@link JsonLdParser}) are driven through their *streaming* parsers, and
 * each emitted quad is pushed straight into an n3 {@link N3Store} as it
 * arrives. `maxQuads` is just an optional inline check during that stream
 * (unset ⇒ no cap ⇒ unbounded, but **still streamed**). A `ReadableStream`
 * body is pumped chunk-by-chunk into the parser, so peak memory is bounded
 * by the parser's own lexer window plus the growing Store — never by a
 * second full copy of the parsed quads.
 *
 * The synchronous `new N3Parser(...).parse(body)` array form is
 * deliberately **not** used anywhere in this file: it buffers the entire
 * document into an in-memory `Quad[]` before returning, defeating
 * streaming. A static guard (`test/no-sync-buffering.test.ts`) fails the
 * build if that buffering API is reintroduced here.
 *
 * @packageDocumentation
 */

import contentType from 'content-type';
import { Store as N3Store, StreamParser as N3StreamParser } from 'n3';
import type { Store } from 'n3';
import { JsonLdParser } from 'jsonld-streaming-parser';
import type { Quad } from '@rdfjs/types';
import { RdfFetchError, ParseLimitError } from './errors.js';
import type { ParseRdfOptions, RemoteContextLoader } from './types.js';

/** A non-negative-integer guard for {@link ParseRdfOptions.maxQuads}. */
function validateMaxQuads(maxQuads: number | undefined): void {
  if (
    maxQuads !== undefined &&
    (!Number.isInteger(maxQuads) || maxQuads < 0)
  ) {
    throw new RdfFetchError(
      `Invalid maxQuads: ${maxQuads}. Must be a non-negative integer.`,
    );
  }
}

/** Media types this dispatch helper recognises. Anything else triggers
 * an {@link RdfFetchError} rather than a silent best-effort parse. */
export const SUPPORTED_RDF_MEDIA_TYPES = [
  'text/turtle',
  'application/n-triples',
  'application/n-quads',
  'application/trig',
  'application/ld+json',
] as const;

/** The set of media types routed to the n3 parser. */
const N3_FAMILY = new Set<string>([
  'text/turtle',
  'application/n-triples',
  'application/n-quads',
  'application/trig',
]);

/** The set of media types routed to the JSON-LD streaming parser. */
const JSON_LD_FAMILY = new Set<string>([
  'application/ld+json',
]);

/**
 * A request/response body `parseRdf` can stream from: either an
 * already-materialised `string`, or a WHATWG `ReadableStream` of bytes
 * (e.g. `Response.body`). A string is fed into the streaming parser
 * incrementally (never re-parsed in one buffering call); a byte stream is
 * pumped chunk-by-chunk so the document is never fully buffered by us.
 */
export type RdfBody = string | ReadableStream<Uint8Array>;

/**
 * Parse a Turtle / N-Triples / N-Quads / TriG / JSON-LD body into a
 * fresh in-memory N3 {@link Store}.
 *
 * The body is **always streamed** through the relevant streaming parser
 * (n3 {@link N3StreamParser} or `jsonld-streaming-parser`'s
 * {@link JsonLdParser}), quad-by-quad, into a fresh n3 `Store`. There is
 * no synchronous "parse the whole document into an array first" fast-path
 * — see the always-stream invariant in the module docs.
 *
 * @param body - The raw response body, as either a `string` or a
 *   `ReadableStream<Uint8Array>` (e.g. `Response.body`). Both go through
 *   the streaming parser; a byte stream is pumped chunk-by-chunk.
 * @param contentTypeHeader - The raw `Content-Type` response header
 *   value. `null` is treated as `text/turtle` (the Solid Protocol §5.2
 *   default).
 * @param options - Optional. `baseIRI` resolves relative references in
 *   the body (in practice the resource URL itself); `maxQuads` caps the
 *   number of parsed statements (counted before de-duplication) and
 *   aborts an over-cap parse with a {@link ParseLimitError};
 *   `documentLoader` controls remote JSON-LD `@context` resolution — see
 *   {@link ParseRdfOptions}. **⚠️ By default a remote `@context` IS
 *   dereferenced over the network** (upstream `jsonld-streaming-parser`
 *   behaviour) — an SSRF / DoS / data-exfiltration risk on untrusted input.
 *   Pass an opt-in safe `documentLoader` (no-remote-fetch or allowlist) for
 *   untrusted data.
 * @throws {@link RdfFetchError} if the media type isn't one of
 *   {@link SUPPORTED_RDF_MEDIA_TYPES}, if the Content-Type header is
 *   malformed, if `maxQuads` is invalid, or if the underlying parser
 *   throws.
 * @throws {@link ParseLimitError} (a subclass of {@link RdfFetchError})
 *   if the body would yield more than `maxQuads` parsed statements
 *   (counted before de-duplication).
 */
export async function parseRdf(
  body: RdfBody,
  contentTypeHeader: string | null,
  options: ParseRdfOptions = {},
): Promise<Store> {
  const rawHeader = contentTypeHeader ?? 'text/turtle';
  let mediaType: string;
  try {
    mediaType = contentType.parse(rawHeader).type;
  } catch (cause) {
    throw new RdfFetchError(
      `Invalid Content-Type header: "${rawHeader}".`,
      { cause, contentType: rawHeader },
    );
  }

  const baseIRI = options.baseIRI;
  const maxQuads = options.maxQuads;
  validateMaxQuads(maxQuads);

  if (N3_FAMILY.has(mediaType)) {
    return streamN3(body, mediaType, baseIRI, maxQuads, rawHeader);
  }

  if (JSON_LD_FAMILY.has(mediaType)) {
    return streamJsonLd(
      body,
      baseIRI,
      maxQuads,
      options.documentLoader,
      rawHeader,
    );
  }

  throw new RdfFetchError(
    `Unsupported RDF media type: "${mediaType}". Supported: ${SUPPORTED_RDF_MEDIA_TYPES.join(', ')}.`,
    { contentType: rawHeader, ...(baseIRI !== undefined && { url: baseIRI }) },
  );
}

/**
 * Parse a media-type header string and return its `type` (no
 * parameters) lowercased. Returns `null` if the header is missing or
 * malformed — useful for `Accept-Patch` probing.
 */
export function extractMediaType(headerValue: string | null): string | null {
  if (!headerValue) return null;
  try {
    return contentType.parse(headerValue).type;
  } catch {
    return null;
  }
}

/** Internal: stream an n3-family (Turtle / N-Triples / N-Quads / TriG)
 * body through n3's {@link N3StreamParser} into a fresh `Store`,
 * optionally aborting at a `maxQuads` cap.
 *
 * Streaming (rather than the synchronous array parse) is mandatory here:
 * it is what keeps peak memory bounded by the lexer window + the Store —
 * never a second full `Quad[]` copy — and it is also what lets us cleanly
 * *stop* on a cap hit. n3's lexer runs partly in microtasks, so a throw
 * from the synchronous callback form escapes as an uncaught exception
 * instead of propagating out of `parse()`; `destroy()` on the stream is
 * the supported abort. */
async function streamN3(
  body: RdfBody,
  mediaType: string,
  baseIRI: string | undefined,
  maxQuads: number | undefined,
  rawHeader: string,
): Promise<Store> {
  // n3's parsers accept an optional `format` so they switch into
  // line-mode / quads-mode based on the media type. Passing the media
  // type keeps the parser's own dispatch in charge.
  const parser = new N3StreamParser({
    format: mediaType,
    ...(baseIRI !== undefined && { baseIRI }),
  });
  try {
    return await streamIntoStore(parser, body, maxQuads);
  } catch (cause) {
    // A cap hit is reported as-is — it's not a "malformed body" failure.
    if (cause instanceof ParseLimitError) throw cause;
    throw new RdfFetchError(
      `Failed to parse ${mediaType} body${baseIRI ? ` at ${baseIRI}` : ''}.`,
      { cause, contentType: rawHeader, ...(baseIRI !== undefined && { url: baseIRI }) },
    );
  }
}

/** Internal: stream a JSON-LD body through `JsonLdParser` into a fresh
 * `Store`, optionally aborting at a `maxQuads` cap.
 *
 * Remote `@context` resolution follows `JsonLdParser`'s **upstream default**
 * unless the caller supplies a `documentLoader`: when `documentLoader` is
 * `undefined` we do not set the option, so the parser uses its built-in
 * `FetchDocumentLoader` and dereferences remote `@context` IRIs over the
 * network. Callers parsing untrusted input pass an opt-in safe loader
 * (no-remote-fetch or allowlist) to neutralise that SSRF / DoS vector — see
 * {@link ParseRdfOptions.documentLoader}.
 *
 * Note: we deliberately do NOT pass `dataFactory: N3DataFactory` —
 * recent n3 versions (≥2.x) tightened the `literal()` argument
 * validation in a way that crashes on the `null` second argument
 * jsonld-streaming-parser passes for plain literals. Letting
 * `JsonLdParser` use its own default factory (`@rdfjs/data-model`)
 * sidesteps the incompatibility; the resulting quads are still RDF/JS
 * `Quad`s which the n3 `Store` accepts. */
async function streamJsonLd(
  body: RdfBody,
  baseIRI: string | undefined,
  maxQuads: number | undefined,
  documentLoader: RemoteContextLoader | undefined,
  rawHeader: string,
): Promise<Store> {
  // `RemoteContextLoader` is declared to match `jsonld-context-parser`'s
  // `IDocumentLoader` (`load(url): Promise<JsonLdContextDocument>`), so no
  // cast is needed. Only set `documentLoader` when the caller supplied one;
  // otherwise let `JsonLdParser` use its native (remote-fetching) default.
  const parser = new JsonLdParser({
    ...(baseIRI !== undefined && { baseIRI }),
    ...(documentLoader !== undefined && { documentLoader }),
  });
  try {
    return await streamIntoStore(parser, body, maxQuads);
  } catch (cause) {
    if (cause instanceof ParseLimitError) throw cause;
    throw new RdfFetchError(
      `Failed to parse application/ld+json body${baseIRI ? ` at ${baseIRI}` : ''}.`,
      { cause, contentType: rawHeader, ...(baseIRI !== undefined && { url: baseIRI }) },
    );
  }
}

/**
 * Minimal shape shared by n3's `StreamParser` and `jsonld-streaming-parser`'s
 * `JsonLdParser`: a writable, destroyable event emitter that emits `data`
 * quads, an `error`, and `end`. Declared locally to drive both through one
 * streaming-collection routine. `write` accepts a `string` chunk or a
 * `Uint8Array` chunk — both parsers are Node `Transform` streams.
 */
interface QuadEmittingStream {
  on(event: 'data', listener: (quad: Quad) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  /** Register a one-shot `'drain'` listener (Node `Writable` backpressure
   * signal: emitted once after a `write()` returned `false` and the internal
   * buffer has drained below its high-water mark). */
  once(event: 'drain', listener: () => void): unknown;
  /** Node `Writable.write`: returns `false` when the internal buffer is over
   * its high-water mark, i.e. the caller should pause until `'drain'`. */
  write(chunk: string | Uint8Array): boolean;
  end(): unknown;
  destroy(): unknown;
}

/**
 * Drive a streaming parser to completion, pushing each emitted quad
 * **straight into a fresh n3 `Store`** as it arrives — never collecting
 * into an intermediate `Quad[]` — and aborting (via `destroy()`) the
 * moment the count would exceed `maxQuads`. Shared by the n3
 * (`StreamParser`) and JSON-LD (`JsonLdParser`) paths so the streaming +
 * cap semantics are identical on both.
 *
 * The returned promise resolves with the `Store` only after the parser
 * emits `end`; an `error` (or a cap hit) rejects it. A `ReadableStream`
 * body is pumped chunk-by-chunk so the document is never fully buffered by
 * us; a `string` body is written to the parser in one `write` (the parser
 * still tokenises it incrementally — we never re-buffer the quads).
 *
 * The cap counts **statements the parser emits** (pre-deduplication),
 * which is why we track `emitted` separately from `store.size` (the Store
 * de-duplicates): the cap bounds parse *work*, not the final dataset size.
 */
function streamIntoStore(
  parser: QuadEmittingStream,
  body: RdfBody,
  maxQuads: number | undefined,
): Promise<Store> {
  return new Promise<Store>((resolve, reject) => {
    const store = new N3Store();
    let emitted = 0;
    let settled = false;
    // Set when pumping a ReadableStream: cancels the source reader so a
    // settled parse (cap hit / error / end) stops pulling immediately, even
    // if the pump is parked waiting on the parser's `'drain'` (which a
    // `destroy()` would otherwise never fire).
    let cancelSource: (() => void) | undefined;

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      // Stop further emissions / pending context jobs / source pumping.
      // `destroy()` is a no-op if the stream has already finished.
      parser.destroy();
      cancelSource?.();
      reject(err);
    };

    parser.on('data', (quad: Quad) => {
      if (settled) return;
      // Count BEFORE inserting so the cap bounds emitted statements
      // (parse work), independent of the Store's de-duplication.
      if (maxQuads !== undefined && emitted >= maxQuads) {
        fail(maxQuadsError(maxQuads));
        return;
      }
      emitted += 1;
      store.add(quad);
    });
    parser.on('error', fail);
    parser.on('end', () => {
      if (settled) return;
      settled = true;
      cancelSource?.();
      resolve(store);
    });

    // Feed the parser. A byte stream is pumped chunk-by-chunk; a string is
    // handed over in one `write` (still tokenised incrementally by the
    // parser). Either way nothing here re-buffers the parsed quads.
    if (typeof body === 'string') {
      parser.write(body);
      parser.end();
      return;
    }
    cancelSource = pumpReadableStream(body, parser, () => settled, fail);
  });
}

/**
 * Pump a WHATWG `ReadableStream<Uint8Array>` into a `write`/`end`-style
 * parser one chunk at a time, so the source is never fully buffered before
 * parsing starts.
 *
 * **Honours parser backpressure**: a chunk is only pulled from the source
 * after the previous `parser.write()` accepted it. When `write()` returns
 * `false` (the parser's internal buffer is over its high-water mark), we
 * pause pulling and resume on the parser's `'drain'` event — so the source
 * is read no faster than the parser consumes it, keeping peak memory bounded
 * by the parser's buffer (not by the body size) and letting a `maxQuads` cap
 * abort before the whole source has been drained into the parser.
 *
 * Returns a `cancel` callback the caller invokes the moment the parse settles
 * (cap hit / error / end), so the source reader is released immediately —
 * even if the pump is parked waiting on the parser's `'drain'` (which a
 * `destroy()`-ed parser never fires).
 */
function pumpReadableStream(
  source: ReadableStream<Uint8Array>,
  parser: QuadEmittingStream,
  isSettled: () => boolean,
  fail: (err: unknown) => void,
): () => void {
  const reader = source.getReader();
  let cancelled = false;
  const cancel = (): void => {
    if (cancelled) return;
    cancelled = true;
    reader.cancel().catch(() => {});
  };
  const pump = (): void => {
    if (cancelled) return;
    reader.read().then(
      ({ done, value }) => {
        if (isSettled()) {
          // The parse already finished/aborted; stop pulling from source.
          cancel();
          return;
        }
        if (done) {
          parser.end();
          return;
        }
        if (value !== undefined) {
          const acceptedMore = parser.write(value);
          // `write()` can synchronously emit `'data'`, which (under a
          // `maxQuads` cap) can settle the parse mid-write. Re-check before
          // parking: a `destroy()`-ed parser never fires `'drain'`, so we
          // must NOT park on it once settled — cancel the reader directly
          // instead. (`isSettled()` is read fresh, so this holds regardless
          // of whether the local `cancel`/`cancelSource` wiring is in place.)
          if (isSettled()) {
            cancel();
            return;
          }
          if (!acceptedMore) {
            // Parser buffer is full — pause pulling until it drains, so we
            // don't read the whole source into the parser's buffer ahead of
            // parsing. If the parse settles while parked, `cancelSource()`
            // (invoked by streamIntoStore on settle) releases the reader, and
            // the `cancelled` guard short-circuits a late `'drain'`.
            parser.once('drain', pump);
            return;
          }
        }
        pump();
      },
      (err) => {
        fail(err);
        cancel();
      },
    );
  };
  pump();
  return cancel;
}

/** Build the typed cap-exceeded error for a given limit. */
function maxQuadsError(limit: number): ParseLimitError {
  return new ParseLimitError(
    `RDF document exceeds the configured maxQuads cap of ${limit} ` +
      'parsed statements.',
    { limit },
  );
}
