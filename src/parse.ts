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
 * This is a deliberate non-use of `rdf-parse`: that package pulls in
 * every RDF serialisation we don't need, complicates browser bundling,
 * and forces a `Readable.from` shim on string bodies. The dispatch
 * pattern below is the same one documented in the master-repo
 * `solid-pod-data-access` skill.
 *
 * @packageDocumentation
 */

import contentType from 'content-type';
import datasetFactory from '@rdfjs/dataset';
import { Parser as N3Parser, StreamParser as N3StreamParser } from 'n3';
import { JsonLdParser } from 'jsonld-streaming-parser';
import type { DatasetCore, Quad } from '@rdfjs/types';
import { RdfFetchError, ParseLimitError } from './errors.js';
import type { ParseRdfOptions, RemoteContextLoader } from './types.js';

/**
 * SSRF-safe default loader for remote JSON-LD `@context` URLs.
 *
 * `jsonld-streaming-parser` defaults to `jsonld-context-parser`'s
 * `FetchDocumentLoader`, which calls the global `fetch` on any remote
 * `@context` IRI found in the document — an SSRF / expansion-bomb vector
 * driven by attacker-controlled data. We replace it with a loader that
 * performs **no** network access and rejects instead, so a remote context
 * can never trigger an outbound request from `parseRdf`. Callers who need
 * remote contexts pass their own (allowlisted) loader.
 */
const SAFE_NO_REMOTE_CONTEXT_LOADER: RemoteContextLoader = {
  load(url: string): Promise<never> {
    return Promise.reject(
      new RdfFetchError(
        `Refusing to dereference remote JSON-LD @context "${url}": ` +
          'parseRdf does not fetch remote contexts by default (SSRF guard). ' +
          'Pass a `documentLoader` to allowlist trusted contexts.',
        { url },
      ),
    );
  },
};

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
 * Parse a Turtle / N-Triples / N-Quads / TriG / JSON-LD body into a
 * fresh in-memory `DatasetCore`.
 *
 * @param body - The raw response body as a string.
 * @param contentTypeHeader - The raw `Content-Type` response header
 *   value. `null` is treated as `text/turtle` (the Solid Protocol §5.2
 *   default).
 * @param options - Optional. `baseIRI` resolves relative references in
 *   the body (in practice the resource URL itself); `maxQuads` caps the
 *   number of parsed statements (counted before de-duplication) and
 *   aborts an over-cap parse with a {@link ParseLimitError};
 *   `documentLoader` controls remote JSON-LD `@context` resolution — see
 *   {@link ParseRdfOptions}. By default a remote `@context` is **never**
 *   fetched (SSRF guard).
 * @throws {@link RdfFetchError} if the media type isn't one of
 *   {@link SUPPORTED_RDF_MEDIA_TYPES}, if the Content-Type header is
 *   malformed, if `maxQuads` is invalid, or if the underlying parser
 *   throws.
 * @throws {@link ParseLimitError} (a subclass of {@link RdfFetchError})
 *   if the body would yield more than `maxQuads` parsed statements
 *   (counted before de-duplication).
 */
export async function parseRdf(
  body: string,
  contentTypeHeader: string | null,
  options: ParseRdfOptions = {},
): Promise<DatasetCore> {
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
    let quads: Quad[];
    try {
      quads = await parseN3(body, mediaType, baseIRI, maxQuads);
    } catch (cause) {
      // A cap hit is reported as-is — it's not a "malformed body" failure.
      if (cause instanceof ParseLimitError) throw cause;
      throw new RdfFetchError(
        `Failed to parse ${mediaType} body${baseIRI ? ` at ${baseIRI}` : ''}.`,
        { cause, contentType: rawHeader, ...(baseIRI !== undefined && { url: baseIRI }) },
      );
    }
    return datasetFactory.dataset(quads);
  }

  if (JSON_LD_FAMILY.has(mediaType)) {
    let quads: Quad[];
    try {
      quads = await parseJsonLd(body, baseIRI, maxQuads, options.documentLoader);
    } catch (cause) {
      if (cause instanceof ParseLimitError) throw cause;
      throw new RdfFetchError(
        `Failed to parse ${mediaType} body${baseIRI ? ` at ${baseIRI}` : ''}.`,
        { cause, contentType: rawHeader, ...(baseIRI !== undefined && { url: baseIRI }) },
      );
    }
    return datasetFactory.dataset(quads);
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

/** Internal: parse an n3-family (Turtle / N-Triples / N-Quads / TriG)
 * body and collect its quads, optionally aborting at a `maxQuads` cap.
 *
 * Uncapped, we keep the original synchronous array fast-path
 * (`Parser.parse(body)`) — no per-quad overhead and unchanged behaviour.
 *
 * Capped, we stream through n3's `StreamParser` and `destroy()` it the
 * moment the count would exceed the cap. Streaming (rather than throwing
 * from the synchronous callback form) is what lets us cleanly *stop* the
 * parse: n3's lexer runs partly in microtasks, so a throw from the
 * callback escapes as an uncaught exception instead of propagating out of
 * `parse()` — `destroy()` on the stream is the supported abort. */
function parseN3(
  body: string,
  mediaType: string,
  baseIRI: string | undefined,
  maxQuads: number | undefined,
): Promise<Quad[]> {
  // n3's parsers accept an optional `format` so they switch into
  // line-mode / quads-mode based on the media type. Passing the media
  // type keeps the parser's own dispatch in charge.
  if (maxQuads === undefined) {
    // Uncapped fast-path: synchronous array parse, original behaviour.
    const parser = new N3Parser({
      format: mediaType,
      ...(baseIRI !== undefined && { baseIRI }),
    });
    return Promise.resolve(parser.parse(body));
  }

  return new Promise<Quad[]>((resolve, reject) => {
    const parser = new N3StreamParser({
      format: mediaType,
      ...(baseIRI !== undefined && { baseIRI }),
    });
    collectCapped(parser, body, maxQuads, resolve, reject);
  });
}

/** Internal: stream a JSON-LD body through `JsonLdParser` and collect
 * the emitted quads, optionally aborting at a `maxQuads` cap. Uses
 * `parser.write(body); parser.end()` rather than piping a Node stream so
 * we don't depend on `Readable.from` shims in browsers.
 *
 * Remote `@context` resolution goes through `documentLoader`, defaulting
 * to {@link SAFE_NO_REMOTE_CONTEXT_LOADER} so a remote context can never
 * trigger an outbound network fetch.
 *
 * Note: we deliberately do NOT pass `dataFactory: N3DataFactory` —
 * recent n3 versions (≥2.x) tightened the `literal()` argument
 * validation in a way that crashes on the `null` second argument
 * jsonld-streaming-parser passes for plain literals. Letting
 * `JsonLdParser` use its own default factory (`@rdfjs/data-model`)
 * sidesteps the incompatibility; the resulting quads are still RDF/JS
 * `Quad`s which `@rdfjs/dataset` accepts. */
function parseJsonLd(
  body: string,
  baseIRI: string | undefined,
  maxQuads: number | undefined,
  documentLoader: RemoteContextLoader | undefined,
): Promise<Quad[]> {
  return new Promise<Quad[]>((resolve, reject) => {
    const parser = new JsonLdParser({
      ...(baseIRI !== undefined && { baseIRI }),
      // Cast: `RemoteContextLoader` is structurally the loader interface
      // jsonld-streaming-parser expects (`load(url): Promise<context>`),
      // declared locally so consumers don't depend on the transitive
      // `jsonld-context-parser` package.
      documentLoader: (documentLoader ??
        SAFE_NO_REMOTE_CONTEXT_LOADER) as never,
    });
    collectCapped(parser, body, maxQuads, resolve, reject);
  });
}

/**
 * Minimal shape shared by n3's `StreamParser` and `jsonld-streaming-parser`'s
 * `JsonLdParser`: a writable, destroyable event emitter that emits `data`
 * quads, an `error`, and `end`. Declared locally to drive both through one
 * capped-collection routine.
 */
interface QuadEmittingStream {
  on(event: 'data', listener: (quad: Quad) => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  destroy(): unknown;
}

/**
 * Drive a streaming parser to completion, collecting emitted quads and
 * aborting (via `destroy()`) the moment the count would exceed `maxQuads`.
 * Shared by the n3 (`StreamParser`) and JSON-LD (`JsonLdParser`) paths so
 * the cap semantics are identical on both.
 */
function collectCapped(
  parser: QuadEmittingStream,
  body: string,
  maxQuads: number | undefined,
  resolve: (quads: Quad[]) => void,
  reject: (err: unknown) => void,
): void {
  const collected: Quad[] = [];
  let settled = false;

  const fail = (err: unknown): void => {
    if (settled) return;
    settled = true;
    // Stop further emissions / pending context jobs. `destroy()` is a
    // no-op if the stream has already finished.
    parser.destroy();
    reject(err);
  };

  parser.on('data', (quad: Quad) => {
    if (settled) return;
    if (maxQuads !== undefined && collected.length >= maxQuads) {
      fail(maxQuadsError(maxQuads));
      return;
    }
    collected.push(quad);
  });
  parser.on('error', fail);
  parser.on('end', () => {
    if (settled) return;
    settled = true;
    resolve(collected);
  });
  parser.write(body);
  parser.end();
}

/** Build the typed cap-exceeded error for a given limit. */
function maxQuadsError(limit: number): ParseLimitError {
  return new ParseLimitError(
    `RDF document exceeds the configured maxQuads cap of ${limit} ` +
      'parsed statements.',
    { limit },
  );
}
