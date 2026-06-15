import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchRdf,
  ParseLimitError,
  RdfFetchError,
  type RemoteContextLoader,
} from '../src/index.js';
import {
  JSON_LD_REMOTE_CONTEXT_SAMPLE,
  JSON_LD_SAMPLE,
  REMOTE_CONTEXT_URL,
  TURTLE_SAMPLE,
  gatedByteStream,
  makeNTriples,
  makeResponse,
  makeStreamingResponse,
} from './helpers.js';

const DEFAULT_ACCEPT = 'text/turtle, application/ld+json;q=0.9';

describe('fetchRdf', () => {
  it('GETs the URL with the canonical Accept header and parses Turtle', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse(TURTLE_SAMPLE, {
        contentType: 'text/turtle',
        etag: '"abc123"',
        url: 'http://example.org/resource',
      }),
    );

    const result = await fetchRdf('http://example.org/resource', {
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers).get('accept')).toBe(DEFAULT_ACCEPT);

    expect(result.dataset.size).toBe(5);
    expect(result.headers.get('etag')).toBe('"abc123"');
    expect(result.headers.get('content-type')).toBe('text/turtle');
  });

  it('parses JSON-LD when the server returns it', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse(JSON_LD_SAMPLE, {
        contentType: 'application/ld+json',
        url: 'http://example.org/resource',
      }),
    );

    const result = await fetchRdf('http://example.org/resource', {
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(result.dataset.size).toBe(3);
    expect(result.headers.get('content-type')).toBe('application/ld+json');
    expect(result.headers.get('etag')).toBeNull();
  });

  it('exposes the raw Content-Type on headers (parameters preserved)', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse(TURTLE_SAMPLE, {
        contentType: 'text/turtle; charset=utf-8',
        url: 'http://example.org/resource',
      }),
    );

    const result = await fetchRdf('http://example.org/resource', {
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(result.headers.get('content-type')).toBe('text/turtle; charset=utf-8');
    expect(result.dataset.size).toBe(5);
  });

  it('overrides any caller-supplied accept in `headers`', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse(TURTLE_SAMPLE, { contentType: 'text/turtle' }),
    );

    await fetchRdf('http://example.org/resource', {
      fetch: fetchMock as unknown as typeof fetch,
      headers: { accept: 'text/html' },
    });

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers).get('accept')).toBe(DEFAULT_ACCEPT);
  });

  it('wraps a network error in RdfFetchError', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('connection refused');
    });

    await expect(
      fetchRdf('http://example.org/resource', {
        fetch: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: 'RdfFetchError',
      url: 'http://example.org/resource',
    });
  });

  it('throws RdfFetchError with status on a 404', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse('not found', {
        status: 404,
        contentType: 'text/plain',
        url: 'http://example.org/missing',
      }),
    );

    const err = await fetchRdf('http://example.org/missing', {
      fetch: fetchMock as unknown as typeof fetch,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RdfFetchError);
    expect(err).toMatchObject({
      status: 404,
      url: 'http://example.org/missing',
      contentType: 'text/plain',
    });
  });

  it('throws RdfFetchError with status on a 500', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse('boom', { status: 500, url: 'http://example.org/r' }),
    );

    const err = await fetchRdf('http://example.org/r', {
      fetch: fetchMock as unknown as typeof fetch,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(RdfFetchError);
    expect((err as RdfFetchError).status).toBe(500);
  });

  it('treats a missing Content-Type header as Turtle', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse(TURTLE_SAMPLE, {
        omitContentType: true,
        url: 'http://example.org/r',
      }),
    );

    const result = await fetchRdf('http://example.org/r', {
      fetch: fetchMock as unknown as typeof fetch,
    });

    expect(result.dataset.size).toBe(5);
    expect(result.headers.get('content-type')).toBeNull();
  });

  it('throws RdfFetchError on an unsupported response Content-Type', async () => {
    const fetchMock = vi.fn(async () =>
      makeResponse('<html/>', {
        contentType: 'text/html',
        url: 'http://example.org/r',
      }),
    );

    await expect(
      fetchRdf('http://example.org/r', {
        fetch: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(RdfFetchError);
  });

  describe('streams response.body (no whole-body buffering)', () => {
    function triple(i: number): string {
      return `<http://example.org/s${i}> <http://example.org/p> "v${i}" .\n`;
    }

    it('returns an empty dataset when response.body is null (e.g. 204), without buffering', async () => {
      // A successful body-less response (per the Fetch standard a 204/205 has
      // no body) has `response.body === null`. The fetch layer must treat that
      // as a valid empty RDF resource — parse `''` into an empty Store — NOT
      // fall back to response.text() and NOT throw. (An empty string is not a
      // buffered network body, so the no-whole-body-buffering guarantee holds.)
      const bodyless = makeResponse('', { url: 'http://example.org/empty' });
      Object.defineProperty(bodyless, 'body', {
        value: null,
        configurable: true,
      });
      // Reading the whole body would throw via this stub, proving we never do.
      Object.defineProperty(bodyless, 'text', {
        value: () => {
          throw new Error('fetchRdf must not buffer the body for a null-body response');
        },
        configurable: true,
      });

      const result = await fetchRdf('http://example.org/empty', {
        fetch: (async () => bodyless) as unknown as typeof fetch,
      });

      expect(result.dataset.size).toBe(0);
      expect(result.headers).toBeInstanceOf(Headers);
    });

    it('consumes a multi-chunk response.body INCREMENTALLY (parses before the body is drained)', async () => {
      const chunks = [triple(0), triple(1), triple(2), triple(3), triple(4)];

      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      const { stream, pulls } = gatedByteStream(chunks, gate);

      const streamingResponse = makeStreamingResponse(stream, {
        contentType: 'application/n-triples',
        url: 'http://example.org/streamed',
      });
      // The mock's text()/json()/arrayBuffer() all throw — so if fetchRdf
      // tried to buffer the whole body, this test would reject, not stream.
      const fetchMock = vi.fn(async () => streamingResponse);

      let resolved = false;
      const resultPromise = fetchRdf('http://example.org/streamed', {
        fetch: fetchMock as unknown as typeof fetch,
      }).then((r) => {
        resolved = true;
        return r;
      });

      // Let the parser pull and process every chunk up to the gated last one.
      await new Promise((r) => setTimeout(r, 50));

      // Proof of end-to-end streaming: earlier chunks were pulled (and
      // parsed) while the body is still open at the gated final chunk, and
      // the fetch has NOT resolved. A buffer-then-parse fetch layer could not
      // have made this mid-stream progress — and would have thrown via the
      // stubbed text()/json()/arrayBuffer().
      expect(pulls()).toBe(chunks.length - 1);
      expect(resolved).toBe(false);

      // Release the final chunk; the fetch now completes with all quads.
      openGate();
      const result = await resultPromise;
      expect(resolved).toBe(true);
      expect(result.dataset.size).toBe(chunks.length);
      expect(pulls()).toBe(chunks.length);
    });
  });

  describe('forwards parse-side safety options', () => {
    it('enforces maxQuads on the fetched body (over-cap rejects)', async () => {
      const fetchMock = vi.fn(async () =>
        makeResponse(makeNTriples(10), {
          contentType: 'application/n-triples',
          url: 'http://example.org/big',
        }),
      );

      const err = await fetchRdf('http://example.org/big', {
        fetch: fetchMock as unknown as typeof fetch,
        maxQuads: 5,
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ParseLimitError);
      expect((err as ParseLimitError).limit).toBe(5);
    });

    it('leaves an under-cap fetched body unaffected', async () => {
      const fetchMock = vi.fn(async () =>
        makeResponse(TURTLE_SAMPLE, {
          contentType: 'text/turtle',
          url: 'http://example.org/r',
        }),
      );

      const result = await fetchRdf('http://example.org/r', {
        fetch: fetchMock as unknown as typeof fetch,
        maxQuads: 100,
      });
      expect(result.dataset.size).toBe(5);
    });

    it('routes a fetched JSON-LD remote @context through a supplied documentLoader', async () => {
      const fetchMock = vi.fn(async () =>
        makeResponse(JSON_LD_REMOTE_CONTEXT_SAMPLE, {
          contentType: 'application/ld+json',
          url: 'http://example.org/jsonld',
        }),
      );
      // Reference the mock directly (no casting through the interface type)
      // so the assertion reads cleanly.
      const load = vi.fn(async () => ({
        '@context': { name: 'http://xmlns.com/foaf/0.1/name' },
      }));
      const loader: RemoteContextLoader = { load };

      const result = await fetchRdf('http://example.org/jsonld', {
        fetch: fetchMock as unknown as typeof fetch,
        documentLoader: loader,
      });

      expect(load).toHaveBeenCalledWith(REMOTE_CONTEXT_URL);
      expect(result.dataset.size).toBe(1);
    });
  });

  describe('fetched JSON-LD remote @context follows the documentLoader policy', () => {
    let originalFetch: typeof globalThis.fetch;
    let globalFetchSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      originalFetch = globalThis.fetch;
      // Stub the global fetch the parser's NATIVE FetchDocumentLoader calls.
      // Returns a canned context for the reserved TEST-NET URL so the
      // default-loader path can complete WITHOUT a real network request
      // (CI safety). The resource itself is fetched via the injected mock.
      globalFetchSpy = vi.fn(async (url: string) => {
        if (url === REMOTE_CONTEXT_URL) {
          return new Response(
            JSON.stringify({
              '@context': { name: 'http://xmlns.com/foaf/0.1/name' },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/ld+json' },
            },
          );
        }
        throw new Error(`unexpected global fetch in test: ${url}`);
      });
      globalThis.fetch = globalFetchSpy as unknown as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('DEFAULT: dereferences a fetched JSON-LD remote @context via the native loader', async () => {
      // No documentLoader ⇒ upstream jsonld default ⇒ the remote @context is
      // dereferenced via the (stubbed) global fetch. Proof: the global fetch
      // is called with the remote-context URL and the document parses.
      const fetchMock = vi.fn(async () =>
        makeResponse(JSON_LD_REMOTE_CONTEXT_SAMPLE, {
          contentType: 'application/ld+json',
          url: 'http://example.org/jsonld',
        }),
      );

      const result = await fetchRdf('http://example.org/jsonld', {
        fetch: fetchMock as unknown as typeof fetch,
      });

      expect(globalFetchSpy).toHaveBeenCalledWith(
        REMOTE_CONTEXT_URL,
        expect.anything(),
      );
      expect(result.dataset.size).toBe(1);
    });

    it('OPT-IN safe loader: refuses a fetched remote @context (no network dereference)', async () => {
      const fetchMock = vi.fn(async () =>
        makeResponse(JSON_LD_REMOTE_CONTEXT_SAMPLE, {
          contentType: 'application/ld+json',
          url: 'http://example.org/jsonld',
        }),
      );
      const load = vi.fn(async (url: string) => {
        throw new Error(`refusing remote @context: ${url}`);
      });
      const loader: RemoteContextLoader = { load };

      const err = await fetchRdf('http://example.org/jsonld', {
        fetch: fetchMock as unknown as typeof fetch,
        documentLoader: loader,
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(RdfFetchError);
      expect(load).toHaveBeenCalledWith(REMOTE_CONTEXT_URL);
      expect(globalFetchSpy).not.toHaveBeenCalled();
    });
  });
});
