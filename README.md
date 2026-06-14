# @jeswr/fetch-rdf

Canonical fetch + parse helpers for Solid RDF resources.

Two functions, one error class. `parseRdf` dispatches a body — a `string`
or a `ReadableStream<Uint8Array>` (e.g. `Response.body`) — on its
`Content-Type`; `fetchRdf` orchestrates an HTTP GET + parse and returns a
parsed dataset alongside the strong-validator `ETag` and the raw
`Response`.

`parseRdf` **always streams**: both the n3 family (Turtle / N-Triples /
N-Quads / TriG) and JSON-LD are driven through their streaming parsers,
and each quad is pushed straight into the result dataset as it is emitted
— never buffered into an intermediate array first. A `ReadableStream` body
is pumped chunk-by-chunk; the optional `maxQuads` cap is an inline check
during that stream (see below).

This package is the single home for these helpers in Jesse Wright's
Solid workspace. Other packages (`@jeswr/solid-patch`,
`@jeswr/solid-reactive-fetch`, future apps) consume it instead of
re-implementing the same dispatch.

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
const { dataset, etag, contentType, response, url } = await fetchRdf(
  'https://alice.example/profile/card',
  { fetch: authFetch }, // optional; defaults to globalThis.fetch
);

// Pure parse — when you already have a body in hand.
const ds = await parseRdf(turtleBody, 'text/turtle', {
  baseIRI: 'https://alice.example/profile/card',
});
```

### Safety options for `parseRdf`

`parseRdf` accepts two safety knobs (in addition to `baseIRI`), both
**off / safe by default** and backward compatible:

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

  // Loader for remote JSON-LD `@context` URLs. See below.
  // documentLoader: myAllowlistLoader,
});
```

Both `maxQuads` and `documentLoader` are also settable on `fetchRdf`
(via `FetchRdfOptions`), so the cap and the remote-`@context` policy apply
on the fetch path too.

`ParseLimitError` subclasses `RdfFetchError`, so existing
`instanceof RdfFetchError` handlers still catch a cap hit; branch on
`instanceof ParseLimitError` (or its `limit` field) to single it out.

#### Remote JSON-LD `@context` is never fetched by default (SSRF guard)

`jsonld-streaming-parser` would otherwise dereference any remote
`@context` IRI in a JSON-LD document over the network (via its built-in
`FetchDocumentLoader`) — an SSRF / expansion-bomb vector driven by
attacker-controlled data. `parseRdf` defaults to a loader that performs
**no** network access and rejects on any remote-context lookup, so a
remote `@context` can never trigger an outbound request from this library.

For explicit control (e.g. an allowlist of trusted, cached/bundled
contexts) pass your own `documentLoader`:

```ts
const ds = await parseRdf(jsonLdBody, 'application/ld+json', {
  documentLoader: {
    async load(url) {
      if (url !== 'https://example.org/trusted-context.jsonld') {
        throw new Error(`Untrusted context: ${url}`);
      }
      return { '@context': { /* … bundled context … */ } };
    },
  },
});
```

This default flows through `fetchRdf` too — fetching and parsing a Solid
resource never dereferences a remote `@context`.

### Default `Accept`

`fetchRdf` defaults to:

```
text/turtle, application/ld+json;q=0.9
```

Solid Protocol §5.2 only requires servers to support these two RDF
media types, and Turtle is the dominant choice in the wild. Override
with `accept` if you need something else.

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
