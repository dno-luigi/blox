// The API, exercised where it actually runs.
//
// The fixture corpus proves the engine; this proves the door in front of it. It boots the
// Worker under workerd with local R2, queue and Durable Object bindings, then makes the
// requests a caller makes. Written as a plain script for the same reason as
// check-fixtures.mjs: no framework, one command, a count at the end.
//
// What it is for: the route list on a 404 drifted from the routes the Worker served for as
// long as nobody asked. A status, a header or an advertised path changing is a change to
// the contract, and this is the thing that notices before a deploy does.
//
//   npm run check:api
//
// Needs ./public (built here if missing) and a wrangler that can run workerd locally.
// Nothing here talks to a deployed Worker or to Cloudflare.

import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/survey.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = (name) => readFile(path.join(root, 'blox-survey/fixtures', name));

const WRANGLER = ['--yes', 'wrangler@4.169.1'];
// A build id the suite can look for, so "health reports the deploy" is a checked fact
// rather than a field that happens to be null in a local run.
const DEV_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
// A fresh state directory per run. Local R2 and the queue persist between runs otherwise,
// and a cached answer would let the async path pass without the consumer ever running.
const stateDir = path.join(os.tmpdir(), `blox-api-${process.pid}-${Date.now()}`);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// --- reporting ---------------------------------------------------------------------
// Every assertion records a sentence; a failure prints what was expected and what came
// back, and the process exits non-zero at the end. No early exit: one run should list
// everything that is wrong, not the first thing.
const results = [];
const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail });
const eq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
const bytesEqual = (a, b) => a.length === b.length && Buffer.compare(a, b) === 0;

// --- the server --------------------------------------------------------------------
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startWorker(log) {
  if (!existsSync(path.join(root, 'public', 'index.html'))) {
    const built = spawnSync(process.execPath, ['scripts/build-public.mjs'], { cwd: root, encoding: 'utf8' });
    if (built.status !== 0) throw new Error(`build-public failed: ${built.stderr || built.stdout}`);
  }

  const port = await freePort();
  const child = spawn(
    'npx',
    [...WRANGLER, 'dev', '--config', 'wrangler.jsonc', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', stateDir, '--var', `BUILD_SHA:${DEV_SHA}`],
    { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } },
  );
  child.stdout.on('data', (chunk) => log.push(String(chunk)));
  child.stderr.on('data', (chunk) => log.push(String(chunk)));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited (${child.exitCode}):\n${log.join('')}`);
    try {
      if ((await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) })).ok) return { base, child };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`wrangler dev did not answer /api/health in 90s:\n${log.join('')}`);
}

function stopWorker(child) {
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
  }
}

// --- HTTP helpers ------------------------------------------------------------------
async function send(base, route, init = {}) {
  const res = await fetch(base + route, { ...init, signal: AbortSignal.timeout(60_000) });
  const buf = Buffer.from(await res.arrayBuffer());
  let body = null;
  try {
    body = JSON.parse(buf.toString('utf8'));
  } catch {
    body = null;
  }
  return { status: res.status, headers: res.headers, buf, body };
}

const postBytes = (base, route, bytes) => send(base, route, { method: 'POST', body: bytes });

async function waitForAnswer(base, key, tries = 100) {
  for (let i = 0; i < tries; i += 1) {
    const res = await send(base, `/api/result?key=${encodeURIComponent(key)}`);
    if (res.status === 200) return res;
    await new Promise((r) => setTimeout(r, 300));
  }
  return send(base, `/api/result?key=${encodeURIComponent(key)}`);
}

// --- the suite ---------------------------------------------------------------------
const log = [];
let child = null;

try {
  const started = await startWorker(log);
  const { base } = started;
  child = started.child;

  const [bom, latin1, scan, pdf] = await Promise.all([fixture('bom.csv'), fixture('latin1.txt'), fixture('scan.pdf'), fixture('twocol.pdf')]);

  // 1. What the deployment says about itself.
  const health = await send(base, '/api/health');
  eq('/api/health answers 200', health.status, 200);
  eq('/api/health reports the build id it was deployed with', health.body?.build, DEV_SHA);
  eq('/api/health reports the engine version', health.body?.version, VERSION);
  eq('/api/health says reconstruction is on by default', health.body?.features?.reconstruct, true);
  check('/api/health documents the needs-ocr handoff', typeof health.body?.ocr?.handoff === 'string', String(health.body?.ocr?.handoff));

  // 2. The 404 and the health document agree, in both directions. This is the check that
  //    would have caught the drift: /api/reconstruct, /api/file and /api/ocr-result were
  //    served but unlisted.
  const advertised = ['/api/health', ...Object.keys(health.body?.routes ?? {}).map((k) => k.slice(k.indexOf(' ') + 1).split('?')[0])];
  const miss = await send(base, '/api/nope');
  eq('an unknown route answers 404', miss.status, 404);
  eq('an unknown route carries E_ROUTE', miss.body?.code, 'E_ROUTE');
  const listed = new Set(miss.body?.paths ?? []);
  const advertisedSet = new Set(advertised);
  const unlisted = [...advertisedSet].filter((p) => !listed.has(p));
  const invented = [...listed].filter((p) => !advertisedSet.has(p));
  check('the 404 lists every advertised route', unlisted.length === 0, `missing: ${unlisted.join(', ') || 'none'}`);
  check('the 404 lists nothing unadvertised', invented.length === 0, `extra: ${invented.join(', ') || 'none'}`);
  check('the 404 lists /api/reconstruct', listed.has('/api/reconstruct'), [...listed].join(' '));

  // 3. Method and parameter guards.
  eq('GET /api/upload is refused', (await send(base, '/api/upload')).status, 405);
  eq('GET /api/ocr-result is refused', (await send(base, '/api/ocr-result')).status, 405);
  eq('POST /api/file is refused', (await send(base, '/api/file?key=x', { method: 'POST' })).status, 405);
  eq('GET /api/reconstruct without a key is refused', (await send(base, '/api/reconstruct')).status, 405);
  const noKey = await send(base, '/api/result');
  eq('/api/result without a key is 400', noKey.status, 400);
  eq('/api/result without a key carries E_KEY', noKey.body?.code, 'E_KEY');
  const unknown = await send(base, '/api/result?key=by-hash/nothing');
  eq('an unknown key is 404', unknown.status, 404);
  eq('an unknown key carries E_NOT_FOUND', unknown.body?.code, 'E_NOT_FOUND');

  // 4. The sync door: the bytes in, the report out.
  const survey = await postBytes(base, '/api/survey?name=bom.csv', bom);
  eq('POST /api/survey answers 200', survey.status, 200);
  eq('/api/survey names the language it read', survey.body?.report?.language, 'csv');
  const trimmed = await postBytes(base, '/api/survey?name=bom.csv&units=0', bom);
  eq('?units=0 still answers 200', trimmed.status, 200);
  check('?units=0 trims the units from the wire', !trimmed.body?.report?.units?.length, `${trimmed.body?.report?.units?.length ?? 0} units`);

  const extracted = await postBytes(base, '/api/extract?name=bom.csv&select=%231', bom);
  eq('POST /api/extract answers 200', extracted.status, 200);
  eq('/api/extract honours a #index selection', extracted.body?.units?.length, 1);

  // 5. Rebuilding bytes. The corpus already proves every encoding round-trips; here the
  //    point is the HTTP contract around it — headers a caller can check, bytes on the body.
  const rebuiltBom = await postBytes(base, '/api/reconstruct?name=bom.csv', bom);
  eq('POST /api/reconstruct answers 200', rebuiltBom.status, 200);
  eq('reconstruct reports a match', rebuiltBom.headers.get('x-match'), 'true');
  eq('reconstruct names the charset', rebuiltBom.headers.get('x-charset'), 'utf-8');
  eq('reconstruct names the BOM', rebuiltBom.headers.get('x-bom'), 'true');
  check('reconstruct returns the original bytes', bytesEqual(rebuiltBom.buf, bom), `${rebuiltBom.buf.length} B vs ${bom.length} B`);

  const rebuiltLatin = await postBytes(base, '/api/reconstruct?name=latin1.txt', latin1);
  eq('a non-UTF-8 charset is rebuilt as itself', rebuiltLatin.headers.get('x-charset'), 'windows-1252');
  check('windows-1252 bytes survive the round trip', bytesEqual(rebuiltLatin.buf, latin1), `${rebuiltLatin.buf.length} B`);

  const refused = await postBytes(base, '/api/reconstruct?name=twocol.pdf', pdf);
  eq('a container is refused, not faked', refused.status, 422);
  eq('the refusal carries E_REBUILD', refused.body?.code, 'E_REBUILD');

  // 6. The async door, end to end: upload, queue, consumer, answer, bytes.
  const upload = await postBytes(base, '/api/upload?name=latin1.txt', latin1);
  eq('POST /api/upload queues new bytes with 202', upload.status, 202);
  const key = upload.body?.key;
  eq('the upload key is the content hash', key, `by-hash/${sha256(latin1)}`);

  const answer = await waitForAnswer(base, key);
  eq('the consumer writes an answer', answer.status, 200);
  eq('the answer says the job is done', answer.body?.status, 'done');
  eq('the answer names the language', answer.body?.report?.language, 'text');

  const fromBucket = await send(base, `/api/file?key=${encodeURIComponent(key)}`);
  eq('/api/file answers 200', fromBucket.status, 200);
  check('/api/file returns the bytes that were uploaded', bytesEqual(fromBucket.buf, latin1), `${fromBucket.buf.length} B`);

  const rebuiltFromKey = await send(base, `/api/reconstruct?key=${encodeURIComponent(key)}`);
  eq('GET /api/reconstruct?key= answers 200', rebuiltFromKey.status, 200);
  eq('the stored original is what ?key= compares against', rebuiltFromKey.headers.get('x-match'), 'true');
  check('?key= reconstruction is byte-identical', bytesEqual(rebuiltFromKey.buf, latin1), `${rebuiltFromKey.buf.length} B`);

  const jobs = await send(base, '/api/jobs');
  eq('/api/jobs answers 200', jobs.status, 200);
  check('/api/jobs shows the uploaded key', (jobs.body?.jobs ?? []).some((job) => job.key === key), `${(jobs.body?.jobs ?? []).length} jobs`);

  // 7. The OCR handoff, without a browser: a scan lands as needs-ocr, the answer names the
  //    pages, any client can fetch the original and post text back, and the answer closes.
  const scanUpload = await postBytes(base, '/api/upload?name=scan.pdf', scan);
  const scanKey = scanUpload.body?.key;
  const scanAnswer = await waitForAnswer(base, scanKey);
  eq('a scan with no text layer answers 200', scanAnswer.status, 200);
  eq('a scan with no text layer says needs-ocr', scanAnswer.body?.status, 'needs-ocr');
  check('the answer names the pages OCR should read', (scanAnswer.body?.ocrPages ?? []).length > 0, JSON.stringify(scanAnswer.body?.ocrPages));

  const ocrPost = await send(base, `/api/ocr-result?key=${encodeURIComponent(scanKey)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pages: [{ page: 1, text: 'Invoice 4471 total 120.00 due 2026-02-01', confidence: 96 }], engine: 'check-api' }),
  });
  eq('POST /api/ocr-result answers 200', ocrPost.status, 200);
  check('the answer stops saying needs-ocr', ocrPost.body?.status !== 'needs-ocr', `status ${ocrPost.body?.status}`);
  eq('the engine that read the pages is recorded', ocrPost.body?.ocrSource, 'check-api');

  const afterOcr = await waitForAnswer(base, scanKey);
  check('the merged text is stored on the answer', afterOcr.body?.textChars > 0, `${afterOcr.body?.textChars} chars`);

  const ocrOnText = await send(base, `/api/ocr-result?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pages: [{ page: 1, text: 'not a pdf' }] }),
  });
  eq('OCR into a non-PDF answer is refused', ocrOnText.status, 400);
  eq('that refusal carries E_OCR', ocrOnText.body?.code, 'E_OCR');
} catch (error) {
  check('the API suite ran to completion', false, String((error && error.message) || error));
} finally {
  if (child) stopWorker(child);
  rmSync(stateDir, { recursive: true, force: true });
}

// --- the verdict -------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
for (const failure of failed) console.log(`FAIL  ${failure.name}\n      ${failure.detail}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('\n--- wrangler log (tail) ---');
  console.log(log.join('').split('\n').slice(-25).join('\n'));
  process.exit(1);
}
