// AUTHORED-BY Claude Opus 4.8
/**
 * verify-pack — proves the *published-shape* tarball is consumable under
 * `ignore-scripts=true`.
 *
 * The suite installs with `ignore-scripts=true` (supply-chain hardening), so a
 * consumer's `npm install` never runs this package's `prepare` build. The
 * package is therefore only usable if the **publisher** ships the built `dist/`
 * inside the tarball. This script asserts that end to end:
 *
 *   1. `npm pack` the package (its `prepack` builds `dist/` on the publisher).
 *   2. Inspect the tarball: every file the `exports`/`main` entrypoints point
 *      at must be present.
 *   3. Install the tarball into a throwaway project **with --ignore-scripts**
 *      and `import()` it — the real consumer experience — and assert the public
 *      API surface resolves.
 *
 * Run via `npm run verify:pack`. Exits non-zero on any failure so it gates CI.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Collect every relative file path referenced by `exports` + `main`/`types`. */
function entrypointFiles(p) {
  const files = new Set();
  const add = (v) => {
    if (typeof v === 'string' && v.startsWith('./')) files.add(v.slice(2));
  };
  add(p.main);
  add(p.types);
  const walk = (node) => {
    if (typeof node === 'string') return add(node);
    if (node && typeof node === 'object') for (const v of Object.values(node)) walk(v);
  };
  walk(p.exports ?? {});
  return [...files];
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', ...opts });
}

const work = mkdtempSync(join(tmpdir(), 'fetch-rdf-verify-'));
let ok = false;
try {
  // 1. Pack. `prepack` builds dist on the publisher even from a clean tree.
  const tarball = run('npm', ['pack', '--pack-destination', work], { cwd: root }).trim().split('\n').pop().trim();
  const tarballPath = join(work, tarball);

  // 2. The tarball must contain every entrypoint file.
  const listing = run('tar', ['tzf', tarballPath])
    .split('\n')
    .map((l) => l.replace(/^package\//, '').trim())
    .filter(Boolean);
  const required = entrypointFiles(pkg);
  if (required.length === 0) throw new Error('no entrypoint files derived from package.json (exports/main)');
  const missing = required.filter((f) => !listing.includes(f));
  if (missing.length > 0) {
    throw new Error(
      `tarball is missing entrypoint file(s): ${missing.join(', ')}\n` +
        `tarball contents:\n  ${listing.join('\n  ')}`,
    );
  }
  console.log(`tarball ${tarball} contains all ${required.length} entrypoint file(s): ${required.join(', ')}`);

  // 3. Install into a throwaway project WITH --ignore-scripts (the real consumer
  //    posture) and import the entrypoint.
  const consumer = join(work, 'consumer');
  run('mkdir', ['-p', consumer]);
  writeFileSync(
    join(consumer, 'package.json'),
    JSON.stringify({ name: 'consumer', private: true, type: 'module', version: '0.0.0' }, null, 2),
  );
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', tarballPath], {
    cwd: consumer,
  });

  // Resolve + import through Node's real ESM resolver, *inside* the consumer
  // package context, so the package's `exports` map is honoured exactly as a
  // downstream app would see it.
  const expected = ['parseRdf', 'fetchRdf', 'RdfFetchError', 'extractMediaType', 'SUPPORTED_RDF_MEDIA_TYPES'];
  const probe = join(consumer, 'probe.mjs');
  writeFileSync(
    probe,
    `import * as mod from ${JSON.stringify(pkg.name)};\n` +
      `const expected = ${JSON.stringify(expected)};\n` +
      `const missing = expected.filter((n) => !(n in mod));\n` +
      `if (missing.length) { console.error('missing exports: ' + missing.join(', ')); process.exit(2); }\n` +
      `console.log('exports-ok');\n`,
  );
  const out = run(process.execPath, [probe], { cwd: consumer }).trim();
  if (!out.split('\n').includes('exports-ok')) {
    throw new Error(`consumer import did not resolve the public API (got: ${out})`);
  }
  console.log(`consumer install (--ignore-scripts) imported ${pkg.name} and resolved its public API`);
  ok = true;
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (!ok) process.exit(1);
console.log('verify:pack PASS — published-shape tarball is consumable under ignore-scripts=true');
