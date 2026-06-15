# @jeswr/fetch-rdf

Canonical fetch + parse helpers for Solid RDF resources.

Two functions, one error class. `parseRdf` dispatches a body — a `string`
or a `ReadableStream<Uint8Array>` (e.g. `Response.body`) — on its
`Content-Type`, streaming chunks straight into an `N3.Store`. `fetchRdf`
orchestrates an HTTP GET + parse and returns the dataset alongside the
response headers (ETag, Content-Type, Link, … all live on `headers`).

`parseRdf` **always streams**: both the n3 family (Turtle / N-Triples /
N-Quads / TriG) and JSON-LD are driven through their streaming parsers,
and each quad is pushed straight into the result dataset as it is emitted
— never buffered into an intermediate array first. A `ReadableStream` body
is pumped chunk-by-chunk; the optional `maxQuads` cap is an inline check
during that stream (see below).

This package is the single home for these helpers in Jesse Wright's
Solid workspace.

## Install

```sh
npm install @jeswr/fetch-rdf
```

Sub-packages in this workspace pull it via a file dep; other repos via
a git dep:

```jsonc
// file dep (sub-repos in this workspace)
"@jeswr/fetch-rdf": "file:../fetch-rdf"

// git dep (everything else, until we publish)
"@jeswr/fetch-rdf": "github:jeswr/fetch-rdf#main"
```

## Usage

```ts
import { parseRdf, fetchRdf, RdfFetchError } from '@jeswr/fetch-rdf';

// Fetch + parse — the common case.
const { dataset, headers } = await fetchRdf(
  'https://alice.example/profile/card',
  { fetch: authFetch }, // optional; defaults to globalThis.fetch
);
const etag = headers.get('etag');
const contentType = headers.get('content-type');

// Pure parse — when you already have a body in hand.
const ds = await parseRdf(turtleBody, 'text/turtle', {
  baseIRI: 'https://alice.example/profile/card',
});
```

## ⚠️ Security: untrusted JSON-LD dereferences remote `@context` by default

**By default this library follows upstream `jsonld-streaming-parser`
behaviour: a remote `@context` IRI in a JSON-LD document IS dereferenced
over the network** (via the parser's built-in `FetchDocumentLoader`). This
is convenient for trusted data but is a **serious risk on untrusted input**:

- **SSRF** — an attacker-controlled document can point `@context` at an
  internal/metadata URL (e.g. `http://169.254.169.254/…`) and make your
  process fetch it.
- **DoS / expansion bomb** — a context can chain to huge or slow remote
  documents, or to many of them.
- **Data exfiltration** — the outbound request itself (and any cookies/IP
  it reveals) leaks to an attacker-chosen endpoint.

**For untrusted data you MUST pass an opt-in safe `documentLoader`** — and
should also set `maxQuads` as a companion bound. A no-remote-fetch loader
that refuses every remote URL:

```ts
import { parseRdf, fetchRdf, type RemoteContextLoader } from '@jeswr/fetch-rdf';

// Refuse ALL remote @context dereferencing (safest for untrusted input).
const noRemoteContexts: RemoteContextLoader = {
  async load(url) {
    throw new Error(`Refusing to dereference remote @context: ${url}`);
  },
};

const ds = await parseRdf(untrustedBody, 'application/ld+json', {
  documentLoader: noRemoteContexts,
  maxQuads: 100_000, // companion bound: cap parse work
});

// Same on the fetch path:
const { dataset } = await fetchRdf(untrustedUrl, {
  documentLoader: noRemoteContexts,
  maxQuads: 100_000,
});
```

Or an **allowlist** that returns only bundled/cached trusted contexts:

```ts
const allowlistLoader: RemoteContextLoader = {
  async load(url) {
    if (url !== 'https://example.org/trusted-context.jsonld') {
      throw new Error(`Untrusted context: ${url}`);
    }
    return { '@context': { /* … bundled context object … */ } };
  },
};
```

`documentLoader` only affects the JSON-LD path (Turtle / N-Triples /
N-Quads / TriG never fetch anything). It is settable on both `parseRdf`
(via `ParseRdfOptions`) and `fetchRdf` (via `FetchRdfOptions`).

### Safety options for `parseRdf`

`parseRdf` accepts two safety knobs (in addition to `baseIRI`):

- **`maxQuads`** — **off (unbounded) by default**, backward compatible.
- **`documentLoader`** — **unset by default**, which means remote
  `@context` dereferencing is **ON** (upstream jsonld behaviour). See the
  **Security** section above; pass an opt-in safe loader for untrusted data.

```ts
import { parseRdf, ParseLimitError } from '@jeswr/fetch-rdf';

const ds = await parseRdf(body, contentType, {
  // Cap the number of statements the parser may emit. The parse is
  // aborted (the parser stream is destroyed) and rejects with a
  // `ParseLimitError` the moment the emitted-quad count would exceed the
  // cap — an OOM / expansion-bomb guard. The count is measured before
  // the result dataset de-duplicates, so it bounds parse cost, not just the
  // final dataset size. Applies to both the n3 and JSON-LD paths.
  // Unset = unbounded (the prior behaviour).
  maxQuads: 100_000,

  // Opt-in loader for remote JSON-LD `@context` URLs. UNSET ⇒ upstream
  // default ⇒ remote contexts ARE fetched. See the Security section.
  // documentLoader: noRemoteContexts,
});
```

Both `maxQuads` and `documentLoader` are also settable on `fetchRdf`
(via `FetchRdfOptions`), so the cap and the remote-`@context` policy apply
on the fetch path too.

`ParseLimitError` subclasses `RdfFetchError`, so existing
`instanceof RdfFetchError` handlers still catch a cap hit; branch on
`instanceof ParseLimitError` (or its `limit` field) to single it out.

The returned `dataset` is an [`N3.Store`](https://github.com/rdfjs/N3.js#storing),
which implements `RDF.DatasetCore`/`RDF.Dataset`/`RDF.Store`.

### `Accept`

`fetchRdf` always sends:

```
text/turtle, application/ld+json;q=0.9
```

Solid Protocol §5.2 only requires servers to support these two RDF
media types, and they are the only formats we know how to parse — so
the header is fixed rather than tunable.

### Errors

Everything throws `RdfFetchError`. The error carries discriminator
fields so callers can branch without string-matching the message:

```ts
try {
  await fetchRdf(url);
} catch (err) {
  if (err instanceof RdfFetchError) {
    if (err.status === 404) { /* … */ }
    if (err.status === 401) { /* … */ }
    if (!err.status) { /* network or parse failure */ }
  }
}
```

## Supported media types

| Media type                | Parser                       |
| ------------------------- | ---------------------------- |
| `text/turtle`             | `n3`                         |
| `application/n-triples`   | `n3`                         |
| `application/n-quads`     | `n3`                         |
| `application/trig`        | `n3`                         |
| `application/ld+json`     | `jsonld-streaming-parser`    |

Anything else throws. We deliberately do not pull in `rdf-parse`: it
ships every RDF serialisation we don't need for Solid and complicates
browser bundling. If your use case genuinely needs RDF/XML, parse it
yourself before handing the dataset to your code.

## Why not `rdf-parse`?

- Solid only uses Turtle and JSON-LD in practice (Solid Protocol §5.2).
- `rdf-parse` requires a `Readable` source — a friction point in the
  browser. Here `parseRdf` takes either a `string` or a WHATWG
  `ReadableStream<Uint8Array>` and streams both via the parsers' own
  streaming interfaces, no Node `Readable` shim required.
- Bundle-size and tree-shake behaviour are markedly better here.

## License

MIT — Jesse Wright.
