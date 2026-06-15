/**
 * STATIC regression guard: `parseRdf` must ALWAYS stream.
 *
 * The streaming invariant (see the always-stream note in `src/parse.ts`)
 * is easy to silently undo: someone "simplifies" the parser back to n3's
 * synchronous array form, `new Parser(...).parse(body)`, which buffers the
 * ENTIRE document into an in-memory `Quad[]` before returning — exactly the
 * performance / memory regression PR #7 set out to remove. The behavioural
 * streaming tests (test/streaming.test.ts) catch a *functional* break, but
 * a buffering parser can still pass them on small inputs. This file is the
 * complementary STRUCTURAL guard: it reads the parse source and fails the
 * build if the synchronous buffering API is reintroduced there.
 *
 * Why a source-text assertion (not a runtime spy): the regression we are
 * guarding against is a *non-streaming code path*, which only manifests as
 * memory pressure on large inputs — invisible to ordinary unit assertions.
 * Pinning the source keeps the guard cheap, deterministic, and impossible
 * to satisfy with a buffering implementation.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PARSE_SRC = fileURLToPath(new URL('../src/parse.ts', import.meta.url));
const FETCH_SRC = fileURLToPath(new URL('../src/fetch.ts', import.meta.url));

function readParseSource(): string {
  return readFileSync(PARSE_SRC, 'utf8');
}

function readFetchSource(): string {
  return readFileSync(FETCH_SRC, 'utf8');
}

/** Strip line and block comments so a `Parser.parse(` mention inside a
 * doc-comment (e.g. this guard's own rationale) doesn't trip the check —
 * we only care about executable code. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '') // block comments
    .replace(/\/\/[^\n]*/g, ''); // line comments
}

describe('parse.ts contains no synchronous buffering parser path (static guard)', () => {
  const code = stripComments(readParseSource());

  it('does not call the synchronous `new Parser(...).parse(` buffering API', () => {
    // Matches `new Parser(...).parse(` and `new N3Parser(...).parse(` (any
    // whitespace / constructor args), i.e. n3's synchronous array form that
    // buffers the whole document into a Quad[] before returning.
    const SYNC_BUFFERING_CALL =
      /new\s+\w*Parser\b[\s\S]*?\)\s*\.\s*parse\s*\(/;
    expect(
      SYNC_BUFFERING_CALL.test(code),
      'src/parse.ts must never call the synchronous `new Parser(...).parse(body)` ' +
        'array form — it buffers the entire document into memory and defeats ' +
        'streaming. Stream via StreamParser / JsonLdParser into the Store instead.',
    ).toBe(false);
  });

  it('does not import n3 `Parser` (the synchronous, non-streaming parser)', () => {
    // The streaming path needs only `StreamParser` (and `Store`) from n3.
    // Importing the synchronous `Parser` is the precursor to reintroducing
    // the buffering call, so we block the import outright. We check the n3
    // import line and require any `Parser` token on it to be `StreamParser`.
    const n3ImportLine = code
      .split('\n')
      .find((line) => line.includes("from 'n3'"));
    expect(n3ImportLine, "expected an import from 'n3' in src/parse.ts").toBeTruthy();
    // Erase the allowed `StreamParser` token, then assert no bare `Parser`
    // identifier survives on the n3 import line.
    const referencesBareSyncParser = /(?<![A-Za-z])Parser\b/.test(
      (n3ImportLine ?? '').replace(/StreamParser/g, ''),
    );
    expect(
      referencesBareSyncParser,
      "src/parse.ts must not import n3's synchronous `Parser`; use `StreamParser`.",
    ).toBe(false);
  });

  it('drives the n3 family through the streaming `StreamParser`', () => {
    // Positive assertion: the streaming parser IS present, so the guard
    // can't be satisfied by simply removing all n3 parsing.
    expect(code).toMatch(/new\s+N3StreamParser\b/);
  });
});

describe('fetch.ts streams `response.body` and never buffers the whole HTTP body (static guard)', () => {
  const code = stripComments(readFetchSource());

  // The end-to-end streaming guarantee is undone the moment the fetch layer
  // materialises the whole HTTP body before parsing: `await response.text()`
  // (or `.arrayBuffer()` / `.json()`) reads the entire body into memory
  // (peak O(body)) — exactly the buffering PR #7 set out to remove. The fetch
  // path must instead hand `response.body` (a ReadableStream) to parseRdf.
  it('does not call `response.text()` / `.arrayBuffer()` / `.json()` (it would buffer the whole body)', () => {
    const BUFFERING_BODY_READ = /\.\s*(text|arrayBuffer|json|blob|bytes)\s*\(/;
    const match = BUFFERING_BODY_READ.exec(code);
    expect(
      match,
      'src/fetch.ts must NOT read the whole HTTP body via response.text()/.arrayBuffer()/' +
        '.json()/.blob()/.bytes() — those buffer the entire body into memory and defeat ' +
        `end-to-end streaming. Pass response.body (a ReadableStream) to parseRdf instead.${
          match ? ` (found: "${match[0]}")` : ''
        }`,
    ).toBeNull();
  });

  it('streams `response.body` straight into the parser', () => {
    // Positive assertion: the fetch path forwards response.body, so the guard
    // can't be satisfied by simply not reading the body at all.
    expect(code).toMatch(/response\.body/);
    expect(code).toMatch(/parseRdf\s*\(/);
  });
});
