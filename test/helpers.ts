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
