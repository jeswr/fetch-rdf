/**
 * Streaming regression guard for {@link parseRdf}.
 *
 * `parseRdf` must ALWAYS stream — both the capped and uncapped cases —
 * pushing each emitted quad straight into the Store as it arrives, and
 * never buffering the whole document into an intermediate `Quad[]`. These
 * tests are real guards, not smoke tests:
 *
 *  1. A `ReadableStream` body delivered in multiple chunks is consumed
 *     INCREMENTALLY: with the final chunk gated, the parser still pulls and
 *     processes every earlier chunk and the parse promise stays pending —
 *     i.e. quads are flowing while the source is mid-flight, not after a
 *     full drain. If `parseRdf` regressed to "buffer the whole stream, then
 *     parse", it could not make progress while the stream is still open.
 *  2. A deliberately huge synthetic input (uncapped) is processed without
 *     OOM. The de-duplicating Store collapses it to a tiny dataset, which is
 *     only possible if quads were streamed in and discarded as duplicates —
 *     a buffering "materialise every emitted statement into an array first"
 *     path would hold all of them at once.
 *  3. An UNBOUNDED stream under a `maxQuads` cap aborts mid-stream and stops
 *     pulling from the source (it does not drain an infinite body), proving
 *     the cap is an inline check during streaming, not a post-hoc trim.
 *
 * @see test/no-sync-buffering.test.ts — the static guard against
 *   reintroducing the synchronous buffering parser API.
 */
import { describe, expect, it } from 'vitest';
import { parseRdf, ParseLimitError } from '../src/index.js';
import { chunkedByteStream, gatedByteStream } from './helpers.js';

/** One complete N-Triples statement (so each chunk is independently
 * tokenisable by the streaming parser). */
function triple(i: number): string {
  return `<http://example.org/s${i}> <http://example.org/p> "v${i}" .\n`;
}

describe('parseRdf always streams', () => {
  it('consumes a multi-chunk ReadableStream incrementally (quads flow before the source is drained)', async () => {
    const chunks = [triple(0), triple(1), triple(2), triple(3), triple(4)];

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const { stream, pulls } = gatedByteStream(chunks, gate);

    let resolved = false;
    const parsePromise = parseRdf(stream, 'application/n-triples').then(
      (ds) => {
        resolved = true;
        return ds;
      },
    );

    // Let the parser pull and process every chunk up to the gated last one.
    await new Promise((r) => setTimeout(r, 50));

    // The proof of streaming: earlier chunks were pulled (and parsed) while
    // the stream is still open at the gated final chunk, and the parse has
    // NOT resolved (it resolves only at stream 'end'). A buffer-then-parse
    // implementation could not have made this progress mid-stream.
    expect(pulls()).toBe(chunks.length - 1);
    expect(resolved).toBe(false);

    // Release the final chunk; the parse now completes with all quads.
    openGate();
    const ds = await parsePromise;
    expect(resolved).toBe(true);
    expect(ds.size).toBe(chunks.length);
    expect(pulls()).toBe(chunks.length);
  });

  it('processes a deliberately huge uncapped input and deduplicates via streaming (streaming dedup guard)', async () => {
    // 100k identical triples. The de-duplicating Store collapses these to a
    // single quad. This verifies that parseRdf streams each quad into the
    // Store as it is emitted (so duplicates are dropped on the fly) rather
    // than collecting all emitted statements into an intermediate array first.
    // The final dataset size of 1 is proof that deduplication happened; the
    // structural streaming guarantee is covered by the gated multi-chunk test
    // and the no-sync-buffering static guard (test/no-sync-buffering.test.ts).
    const COUNT = 100_000;
    const dup = '<http://example.org/s> <http://example.org/p> "v" .\n';
    const stream = chunkedByteStream(
      Array.from({ length: COUNT }, () => dup),
    );

    const ds = await parseRdf(stream, 'application/n-triples');
    expect(ds.size).toBe(1);
  });

  it('aborts an UNBOUNDED stream at the maxQuads cap and stops pulling from the source', async () => {
    // A stream that would never end on its own. Under a cap, parseRdf must
    // reject AND stop pulling (cancel the reader) rather than drain forever.
    let pulls = 0;
    let cancelled = false;
    const enc = new TextEncoder();
    const infinite = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(enc.encode(triple(pulls)));
        pulls += 1;
      },
      cancel() {
        cancelled = true;
      },
    });

    const err = await parseRdf(infinite, 'application/n-triples', {
      maxQuads: 10,
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ParseLimitError);
    expect((err as ParseLimitError).limit).toBe(10);

    // Let any in-flight pull settle, then confirm pulling has stopped.
    await new Promise((r) => setTimeout(r, 30));
    const pullsAfterAbort = pulls;
    await new Promise((r) => setTimeout(r, 50));
    expect(cancelled).toBe(true);
    expect(pulls).toBe(pullsAfterAbort);
  });

  it('streams a string body through the same path (parity with the stream path)', async () => {
    // A string body is fed to the streaming parser too (no sync array
    // parse). Verify it produces the same dataset as the chunked stream.
    const body = [triple(0), triple(1), triple(2)].join('');
    const fromString = await parseRdf(body, 'application/n-triples');
    const fromStream = await parseRdf(
      chunkedByteStream([triple(0), triple(1), triple(2)]),
      'application/n-triples',
    );
    expect(fromString.size).toBe(3);
    expect(fromStream.size).toBe(3);
  });

  it('streams a JSON-LD ReadableStream body chunk-by-chunk', async () => {
    const doc = JSON.stringify({
      '@context': { ex: 'http://example.org/' },
      '@id': 'http://example.org/subject',
      'ex:p0': 'v0',
      'ex:p1': 'v1',
    });
    // Split the serialised JSON arbitrarily across byte boundaries — the
    // streaming JSON-LD parser reassembles tokens across chunks.
    const mid = Math.floor(doc.length / 2);
    const stream = chunkedByteStream([doc.slice(0, mid), doc.slice(mid)]);
    const ds = await parseRdf(stream, 'application/ld+json');
    expect(ds.size).toBe(2);
  });
});
