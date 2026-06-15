/**
 * Public type definitions for `@jeswr/fetch-rdf`.
 *
 * @packageDocumentation
 */

import type { DatasetCore } from '@rdfjs/types';

/**
 * A JSON-LD `@context` document, as resolved by a {@link RemoteContextLoader}.
 *
 * Structurally compatible with `jsonld-context-parser`'s `IJsonLdContext`
 * (the value its `IDocumentLoader.load()` resolves to): a plain object
 * mapping term/keyword keys to context definitions, with the well-known
 * JSON-LD keywords typed. Declared locally so consumers of `@jeswr/fetch-rdf`
 * don't have to depend on that transitive package. The open index signature
 * keeps it assignable to the upstream type without re-stating every term.
 */
export interface JsonLdContextDocument {
  '@base'?: string | null;
  '@vocab'?: string | null;
  '@language'?: string;
  '@version'?: number;
  // Term/keyword definitions are open-ended in JSON-LD; mirror the upstream
  // `IJsonLdContext` index signature (`[id: string]: any`) verbatim so this
  // stays structurally assignable to `jsonld-context-parser`'s type without
  // re-stating every term shape.
  [term: string]: any;
}

/**
 * Loader for remote JSON-LD `@context` documents.
 *
 * Structurally compatible with `jsonld-context-parser`'s `IDocumentLoader`
 * (the type {@link JsonLdParser} accepts), declared locally so consumers
 * of `@jeswr/fetch-rdf` don't have to depend on that transitive package.
 * `load()` resolves to a {@link JsonLdContextDocument} (the same shape
 * upstream's `load()` returns), so passing one to `parseRdf` needs no cast.
 *
 * @see ParseRdfOptions.documentLoader
 */
export interface RemoteContextLoader {
  /**
   * Resolve the JSON-LD context at `url` to a context object. Performing
   * the lookup is the side effect a loader controls (e.g. a network fetch);
   * a *safe* loader rejects instead of dereferencing a remote URL.
   */
  load(url: string): Promise<JsonLdContextDocument>;
}

/** Options for {@link parseRdf}. */
export interface ParseRdfOptions {
  /**
   * Base IRI for resolving relative references in the body. In practice
   * this is the resource URL itself. Optional — the underlying parsers
   * accept `undefined` (no relative-IRI resolution).
   */
  baseIRI?: string;
  /**
   * Maximum number of quads the parser may emit. When set, the parse is
   * aborted — the parser stream is destroyed and the promise rejects with
   * a {@link ParseLimitError} — as soon as the emitted-quad count *would*
   * exceed `maxQuads`. Bounds memory/CPU on hostile or accidentally-huge
   * documents (an OOM / expansion-bomb guard). Applies to both the n3 and
   * the JSON-LD path.
   *
   * The cap is on **statements parsed from the body** (what the parser
   * streams out), measured *before* the result dataset de-duplicates. A
   * body with many duplicate statements is therefore bounded by its raw
   * statement count, not by the (possibly smaller) final dataset size —
   * which is the right semantics for a work/memory guard: it bounds the
   * cost of parsing, not just the result.
   *
   * Unset (the default) means **no cap** — the prior unbounded behaviour,
   * so this is backward compatible. `0` rejects any non-empty document.
   * Must be a non-negative integer when provided.
   */
  maxQuads?: number;
  /**
   * Loader for remote JSON-LD `@context` URLs.
   *
   * **Default: upstream `jsonld-streaming-parser` behaviour — remote
   * `@context` dereferencing is ON.** When unset, `parseRdf` does not touch
   * the parser's `documentLoader`, so the parser uses its built-in
   * `FetchDocumentLoader`, which **dereferences any remote `@context` IRI in
   * the document over the network** (via the global `fetch`).
   *
   * **⚠️ SECURITY:** with the default loader, parsing JSON-LD from an
   * untrusted source is an **SSRF / DoS / data-exfiltration risk** — an
   * attacker-supplied document can point `@context` at an internal URL or an
   * expansion-bomb endpoint, and the parser will fetch it. For untrusted
   * input you **MUST** pass an opt-in safe loader here — either a
   * no-remote-fetch loader that rejects every remote URL, or an allowlist
   * loader that returns only bundled/cached trusted contexts — ideally paired
   * with {@link ParseRdfOptions.maxQuads} as a companion bound. Example
   * no-remote-fetch loader:
   *
   * ```ts
   * const noRemoteContexts: RemoteContextLoader = {
   *   async load(url) {
   *     throw new Error(`Refusing to dereference remote @context: ${url}`);
   *   },
   * };
   * await parseRdf(body, 'application/ld+json', {
   *   documentLoader: noRemoteContexts,
   *   maxQuads: 100_000,
   * });
   * ```
   *
   * Only affects the JSON-LD path; ignored for Turtle / N-Triples /
   * N-Quads / TriG.
   */
  documentLoader?: RemoteContextLoader;
}

/**
 * Options for {@link fetchRdf}.
 *
 * Extends {@link ParseRdfOptions} (minus `baseIRI`, which `fetchRdf`
 * always derives from the final resolved URL) so the parse-side safety
 * controls — `maxQuads` and `documentLoader` — are settable on the fetch
 * path too.
 *
 * **⚠️ SECURITY:** like `parseRdf`, `fetchRdf` follows the upstream JSON-LD
 * default — a remote `@context` in a fetched document **is dereferenced over
 * the network** unless you pass an opt-in safe {@link ParseRdfOptions.documentLoader}.
 * For untrusted resources, pass a no-remote-fetch / allowlist loader (and
 * `maxQuads`) — see {@link ParseRdfOptions.documentLoader}.
 */
export interface FetchRdfOptions extends Omit<ParseRdfOptions, 'baseIRI'> {
  /**
   * The fetch implementation to use. Defaults to `globalThis.fetch` so
   * unauthenticated callers Just Work. Pass an authenticated fetch
   * (e.g. from `@uvdsl/solid-oidc-client-browser`) for protected
   * resources.
   */
  fetch?: typeof fetch;
  /**
   * The `Accept` header value to send. Defaults to
   * `"text/turtle, application/ld+json;q=0.9"` — Turtle preferred,
   * JSON-LD fallback, mirroring real-world Solid server content
   * negotiation (Solid Protocol §5.2 only mandates these two).
   */
  accept?: string;
  /**
   * Additional request headers to merge in. `Accept` is set via
   * {@link FetchRdfOptions.accept}; any `accept` here is overridden.
   */
  headers?: HeadersInit;
  /**
   * Request signal for cancellation.
   */
  signal?: AbortSignal;
}

/** Result of a successful {@link fetchRdf} call. */
export interface FetchedRdf {
  /** Parsed RDF as an in-memory dataset. */
  dataset: DatasetCore;
  /**
   * Strong validator from the response, if the server provided one.
   * Useful for `If-Match` / `If-None-Match` on subsequent writes.
   */
  etag: string | null;
  /**
   * The media type extracted from the response `Content-Type` header
   * (parameters stripped, lowercased). `null` only if the response had
   * no Content-Type (in which case parsing assumed `text/turtle`).
   */
  contentType: string | null;
  /** The raw `Response` for callers that want to read further headers. */
  response: Response;
  /** The final URL the request resolved to (after redirects). */
  url: string;
}
