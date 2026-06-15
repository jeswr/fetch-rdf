/**
 * Tests for the two safety features added to {@link parseRdf}:
 *
 *  1. `maxQuads` — aborts an over-cap parse (both n3 and JSON-LD paths)
 *     with a typed {@link ParseLimitError}; under-cap parses unaffected.
 *  2. JSON-LD remote `@context` `documentLoader` — by DEFAULT the parser
 *     follows upstream `jsonld-streaming-parser` (it would dereference a
 *     remote `@context`), so the opt-in safe `documentLoader` is what
 *     neutralises that SSRF vector. These tests prove: (a) the default
 *     loader is the native one — a remote `@context` is routed to the
 *     parser's own loader, not refused by us — and (b) an opt-in
 *     no-remote-fetch / allowlist loader is honoured and refuses the
 *     network. CI must NEVER actually reach a remote context, so the
 *     remote-context sample uses a reserved TEST-NET host and the global
 *     `fetch` is stubbed to fail loudly if anything tries to use it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseRdf,
  ParseLimitError,
  RdfFetchError,
  type RemoteContextLoader,
} from '../src/index.js';
import {
  JSON_LD_REMOTE_CONTEXT_SAMPLE,
  JSON_LD_SAMPLE,
  REMOTE_CONTEXT_URL,
  TURTLE_SAMPLE,
  makeJsonLd,
  makeNTriples,
} from './helpers.js';

describe('parseRdf maxQuads cap', () => {
  describe('n3 path', () => {
    it('rejects an over-cap N-Triples body with ParseLimitError', async () => {
      const body = makeNTriples(10);
      const err = await parseRdf(body, 'application/n-triples', {
        maxQuads: 5,
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ParseLimitError);
      // ParseLimitError is a subclass of RdfFetchError, so existing
      // handlers still catch it.
      expect(err).toBeInstanceOf(RdfFetchError);
      expect((err as ParseLimitError).limit).toBe(5);
    });

    it('rejects an over-cap Turtle body with ParseLimitError', async () => {
      // TURTLE_SAMPLE has 5 quads.
      const err = await parseRdf(TURTLE_SAMPLE, 'text/turtle', {
        baseIRI: 'http://example.org/',
        maxQuads: 3,
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ParseLimitError);
      expect((err as ParseLimitError).limit).toBe(3);
    });

    it('admits an exactly-at-cap N-Triples body', async () => {
      const body = makeNTriples(5);
      const ds = await parseRdf(body, 'application/n-triples', {
        maxQuads: 5,
      });
      expect(ds.size).toBe(5);
    });

    it('admits an under-cap Turtle body unchanged', async () => {
      const ds = await parseRdf(TURTLE_SAMPLE, 'text/turtle', {
        baseIRI: 'http://example.org/',
        maxQuads: 100,
      });
      expect(ds.size).toBe(5);
    });

    it('rejects any non-empty body when maxQuads is 0', async () => {
      await expect(
        parseRdf(makeNTriples(1), 'application/n-triples', { maxQuads: 0 }),
      ).rejects.toBeInstanceOf(ParseLimitError);
    });

    it('accepts an empty body when maxQuads is 0', async () => {
      const ds = await parseRdf('', 'application/n-triples', { maxQuads: 0 });
      expect(ds.size).toBe(0);
    });

    it('leaves unbounded behaviour intact when maxQuads is unset', async () => {
      const ds = await parseRdf(makeNTriples(50), 'application/n-triples');
      expect(ds.size).toBe(50);
    });

    it('counts emitted statements, not the de-duplicated dataset size', async () => {
      // Five identical triples collapse to a 1-quad dataset, but the cap
      // is on parsed statements (the work bound), so a cap of 3 must still
      // reject — this pins the documented pre-dedup semantics.
      const dupTriple =
        '<http://example.org/s> <http://example.org/p> "v" .\n';
      const body = dupTriple.repeat(5);
      await expect(
        parseRdf(body, 'application/n-triples', { maxQuads: 3 }),
      ).rejects.toBeInstanceOf(ParseLimitError);

      // With no cap, the same body still de-duplicates to one quad.
      const ds = await parseRdf(body, 'application/n-triples');
      expect(ds.size).toBe(1);
    });

    it('still surfaces a genuine parse failure as RdfFetchError (not a cap)', async () => {
      const err = await parseRdf('this is { not valid turtle', 'text/turtle', {
        maxQuads: 100,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RdfFetchError);
      expect(err).not.toBeInstanceOf(ParseLimitError);
    });
  });

  describe('JSON-LD path', () => {
    it('rejects an over-cap JSON-LD body with ParseLimitError', async () => {
      const body = makeJsonLd(10);
      const err = await parseRdf(body, 'application/ld+json', {
        maxQuads: 4,
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ParseLimitError);
      expect(err).toBeInstanceOf(RdfFetchError);
      expect((err as ParseLimitError).limit).toBe(4);
    });

    it('admits an at-cap JSON-LD body', async () => {
      const body = makeJsonLd(6);
      const ds = await parseRdf(body, 'application/ld+json', { maxQuads: 6 });
      expect(ds.size).toBe(6);
    });

    it('admits an under-cap JSON-LD body unchanged', async () => {
      const ds = await parseRdf(JSON_LD_SAMPLE, 'application/ld+json', {
        baseIRI: 'http://example.org/',
        maxQuads: 100,
      });
      expect(ds.size).toBe(3);
    });

    it('leaves unbounded behaviour intact when maxQuads is unset', async () => {
      const ds = await parseRdf(makeJsonLd(30), 'application/ld+json');
      expect(ds.size).toBe(30);
    });
  });

  describe('maxQuads validation', () => {
    it('rejects a negative maxQuads', async () => {
      await expect(
        parseRdf(TURTLE_SAMPLE, 'text/turtle', { maxQuads: -1 }),
      ).rejects.toBeInstanceOf(RdfFetchError);
    });

    it('rejects a non-integer maxQuads', async () => {
      await expect(
        parseRdf(TURTLE_SAMPLE, 'text/turtle', { maxQuads: 2.5 }),
      ).rejects.toBeInstanceOf(RdfFetchError);
    });
  });
});

describe('parseRdf JSON-LD remote @context documentLoader', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    // A stub for the global fetch the parser's NATIVE FetchDocumentLoader
    // calls. It must NOT hit the real network (CI safety): it returns a
    // canned JSON-LD context document for the reserved TEST-NET context URL,
    // so we can prove the default loader is the native (fetching) one
    // *without* any real request leaving the box.
    fetchSpy = vi.fn(async (url: string) => {
      if (url === REMOTE_CONTEXT_URL) {
        return new Response(
          JSON.stringify({
            '@context': { name: 'http://xmlns.com/foaf/0.1/name' },
          }),
          { status: 200, headers: { 'content-type': 'application/ld+json' } },
        );
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('DEFAULT: dereferences a remote @context via the native (fetching) loader', async () => {
    // No documentLoader passed ⇒ parseRdf must not touch the parser's
    // documentLoader option ⇒ the parser uses its built-in
    // FetchDocumentLoader, which calls the (stubbed) global fetch. The proof
    // the default is native: the global fetch IS called with the remote
    // context URL, and the document then parses successfully.
    const ds = await parseRdf(
      JSON_LD_REMOTE_CONTEXT_SAMPLE,
      'application/ld+json',
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      REMOTE_CONTEXT_URL,
      expect.anything(),
    );
    expect(ds.size).toBe(1);
  });

  it('OPT-IN safe loader: refuses a remote @context (no network fetch)', async () => {
    // A no-remote-fetch loader rejects every remote URL. Reference the mock
    // directly (no casting through the interface) so the assertion is clean.
    const load = vi.fn(async (url: string) => {
      throw new Error(`refusing remote @context: ${url}`);
    });
    const loader: RemoteContextLoader = { load };

    const err = await parseRdf(
      JSON_LD_REMOTE_CONTEXT_SAMPLE,
      'application/ld+json',
      { documentLoader: loader },
    ).catch((e: unknown) => e);

    // The document is unparseable without its (refused) context ⇒ rejects,
    // and crucially the native global fetch was never used.
    expect(err).toBeInstanceOf(RdfFetchError);
    expect(load).toHaveBeenCalledWith(REMOTE_CONTEXT_URL);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('OPT-IN allowlist loader: routes remote @context resolution through it instead of fetch', async () => {
    const load = vi.fn(async (url: string) => {
      expect(url).toBe(REMOTE_CONTEXT_URL);
      // Return a real (wrapped) context document so the body parses.
      return { '@context': { name: 'http://xmlns.com/foaf/0.1/name' } };
    });
    const loader: RemoteContextLoader = { load };

    const ds = await parseRdf(
      JSON_LD_REMOTE_CONTEXT_SAMPLE,
      'application/ld+json',
      { documentLoader: loader },
    );

    expect(load).toHaveBeenCalledWith(REMOTE_CONTEXT_URL);
    // The opt-in loader replaces the native one ⇒ no global fetch.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(ds.size).toBe(1);
  });

  it('parses an inline-@context JSON-LD body without any fetch', async () => {
    const ds = await parseRdf(JSON_LD_SAMPLE, 'application/ld+json', {
      baseIRI: 'http://example.org/',
    });
    expect(ds.size).toBe(3);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
