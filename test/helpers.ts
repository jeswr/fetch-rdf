/**
 * Shared fixtures for the fetch-rdf test suite.
 */

export const TURTLE_SAMPLE = `
@prefix foaf: <http://xmlns.com/foaf/0.1/> .
@prefix : <http://example.org/> .

:alice a foaf:Person ;
  foaf:name "Alice" ;
  foaf:knows :bob .

:bob a foaf:Person ;
  foaf:name "Bob" .
`;

export const N_TRIPLES_SAMPLE = `<http://example.org/alice> <http://xmlns.com/foaf/0.1/name> "Alice" .
<http://example.org/alice> <http://xmlns.com/foaf/0.1/knows> <http://example.org/bob> .
<http://example.org/bob> <http://xmlns.com/foaf/0.1/name> "Bob" .
`;

export const N_QUADS_SAMPLE = `<http://example.org/alice> <http://xmlns.com/foaf/0.1/name> "Alice" <http://example.org/g1> .
<http://example.org/alice> <http://xmlns.com/foaf/0.1/knows> <http://example.org/bob> <http://example.org/g1> .
`;

export const JSON_LD_SAMPLE = JSON.stringify({
  '@context': {
    foaf: 'http://xmlns.com/foaf/0.1/',
    name: 'foaf:name',
    knows: { '@id': 'foaf:knows', '@type': '@id' },
  },
  '@id': 'http://example.org/alice',
  '@type': 'foaf:Person',
  name: 'Alice',
  knows: 'http://example.org/bob',
});

/**
 * A JSON-LD document whose `@context` is a *remote URL string*. Parsing
 * it forces the parser to resolve the remote context — the SSRF vector
 * `parseRdf`'s safe-by-default `documentLoader` must neutralise. The host
 * is a reserved TEST-NET address (RFC 5737) so an accidental fetch is
 * unambiguous and won't hit a real service.
 */
export const REMOTE_CONTEXT_URL = 'http://192.0.2.1/context.jsonld';
export const JSON_LD_REMOTE_CONTEXT_SAMPLE = JSON.stringify({
  '@context': REMOTE_CONTEXT_URL,
  '@id': 'http://example.org/alice',
  'http://xmlns.com/foaf/0.1/name': 'Alice',
});

/** Build an N-Triples body with `n` distinct triples (one quad each). */
export function makeNTriples(n: number): string {
  let out = '';
  for (let i = 0; i < n; i += 1) {
    out += `<http://example.org/s${i}> <http://example.org/p> "v${i}" .\n`;
  }
  return out;
}

/** Build a JSON-LD body that yields `n` quads (one property each). */
export function makeJsonLd(n: number): string {
  const node: Record<string, unknown> = {
    '@context': { ex: 'http://example.org/' },
    '@id': 'http://example.org/subject',
  };
  for (let i = 0; i < n; i += 1) {
    node[`ex:p${i}`] = `v${i}`;
  }
  return JSON.stringify(node);
}

/**
 * Build a `ReadableStream<Uint8Array>` that yields `chunks` one at a time.
 * Each chunk is released only when the consumer pulls it (default
 * ReadableStream backpressure), so the stream is a faithful model of a
 * network body delivered incrementally — letting a test observe the parser
 * consuming chunks before the source is fully drained.
 */
export function chunkedByteStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(enc.encode(chunks[i]!));
        i += 1;
      } else {
        controller.close();
      }
    },
  });
}

/**
 * A `ReadableStream<Uint8Array>` whose final chunk is withheld behind a
 * `gate` promise. The consumer can pull and process every earlier chunk,
 * but the stream stays open (not drained) until the test resolves the gate
 * — so a test can assert quads have already landed while the source is
 * still mid-flight. Also records how many chunks have been pulled.
 */
export function gatedByteStream(
  chunks: string[],
  gate: Promise<void>,
): { stream: ReadableStream<Uint8Array>; pulls: () => number } {
  const enc = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      // Withhold the LAST chunk until the gate opens.
      if (i === chunks.length - 1) await gate;
      controller.enqueue(enc.encode(chunks[i]!));
      i += 1;
      if (i === chunks.length) controller.close();
    },
  });
  return { stream, pulls: () => i };
}

/**
 * Build a mock `Response` whose `body` is a caller-supplied
 * `ReadableStream<Uint8Array>` — for proving `fetchRdf` streams the body
 * chunk-by-chunk instead of buffering it. `text()`/`json()`/`arrayBuffer()`
 * are stubbed to throw, so any accidental whole-body read by the fetch layer
 * fails loudly rather than silently buffering.
 */
export function makeStreamingResponse(
  stream: ReadableStream<Uint8Array>,
  init: { contentType?: string; etag?: string; url?: string } = {},
): Response {
  const headers = new Headers();
  headers.set('content-type', init.contentType ?? 'text/turtle');
  if (init.etag !== undefined) headers.set('etag', init.etag);
  const failBuffering = (): never => {
    throw new Error(
      'fetchRdf must not buffer the whole body (text/json/arrayBuffer called)',
    );
  };
  const res = {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers,
    body: stream,
    url: init.url ?? '',
    text: failBuffering,
    json: failBuffering,
    arrayBuffer: failBuffering,
    blob: failBuffering,
  };
  return res as unknown as Response;
}

/** Build a `Response`-shaped object suitable for handing to a mock fetch.
 *
 * Note: the WHATWG `Response` constructor *adds* a default
 * `content-type: text/plain;charset=UTF-8` header when given a string
 * body. To model "server returned no Content-Type", pass
 * `omitContentType: true` and we'll delete the header after construction. */
export function makeResponse(
  body: string,
  init: {
    status?: number;
    contentType?: string;
    omitContentType?: boolean;
    etag?: string;
    url?: string;
  } = {},
): Response {
  const status = init.status ?? 200;
  const headers = new Headers();
  if (init.contentType !== undefined) headers.set('content-type', init.contentType);
  if (init.etag !== undefined) headers.set('etag', init.etag);
  // The web `Response` constructor doesn't expose `url` — undici/Node/whatwg
  // all derive it from the request. We use `Object.defineProperty` so the
  // mock looks like a real fetched Response.
  const res = new Response(body, { status, headers });
  if (init.contentType === undefined && init.omitContentType !== true) {
    // Mirror the real fetch behaviour: most servers send a Content-Type.
    // If the caller didn't pin one, default to text/turtle so RDF tests
    // are well-defined; explicit `omitContentType: true` opts out.
    res.headers.set('content-type', 'text/turtle');
  }
  if (init.omitContentType === true) {
    res.headers.delete('content-type');
  }
  if (init.url !== undefined) {
    Object.defineProperty(res, 'url', { value: init.url, configurable: true });
  }
  return res;
}
