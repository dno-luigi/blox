// POST /api/survey — the programmatic door.
//
// Same engine as the page and the CLI: the only difference is where the bytes come from.
// Anything that is not /api/* is handed straight to the static assets, so a visitor
// reading the page costs no Worker invocation.
//
//   curl --data-binary @file.pdf \
//     'https://<host>/api/survey?name=file.pdf' | jq .report.pdf
//
// Four rules hold across every route here:
//   * an error always carries a stable `code` as well as a message, so a client branches
//     on the code and shows the message;
//   * a report can be trimmed on the wire (`?limit=`, `?units=0`) without being re-read;
//   * coverage can be made a hard gate (`?min_coverage=`) instead of a number a caller
//     has to remember to check;
//   * selection is the same token language everywhere: kind, group, `#index`, `#from-to`.

import { VERSION } from '../src/survey.js';
import { surveyAny, ACCEPTS } from '../src/ingest.js';
import { processKey, readAnswer, ocrAnswer, answerKey, isJob, ANSWER_SUFFIX } from './pipeline.js';
import { scanPages, MIN_PAGE_CHARS, MIN_OCR_CONFIDENCE } from '../src/ocr-gate.js';
import { reconstruct } from '../src/reconstruct.js';
import { buildPlan, parseSelection, trimReport, textSummary, diffReports, extractUnits } from '../src/plan.js';
import taxonomy from '../src/taxonomy.json';
import { RateLimiter } from './limiter.js';

export { RateLimiter };
import grammar from '../src/grammar.json';

const MAX_BYTES = 10 * 1024 * 1024;
// A scanned 20-page PDF is easily 15 MiB, and the async door writes it to R2 rather than
// parsing it in the request. The sync door stays small on purpose: it holds the bytes in
// memory for the whole parse.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000_000;
const MAX_UNITS = 1000;
const INBOX_PREFIX = 'by-hash/';

// Which routes spend money: a survey, an extract, a queue write, an OCR merge, a diff.
const WRITE_PATHS = new Set(['/api/survey', '/api/extract', '/api/upload', '/api/ocr-result', '/api/diff', '/api/reconstruct']);
const RATE = { write: 60, read: 240, windowMs: 60_000 };

// Every route this Worker answers, described once. The health document hands back this
// map, and a 404 hands back its paths, so a route cannot be served without being
// advertised: the two lists used to be written separately and had drifted.
const ROUTE_DOCS = {
  'POST /api/survey': 'bytes in, report out, parsed in the request',
  'POST /api/extract': 'bytes in, selected units with their text out',
  'GET /api/extract?key=': 'the stored answer instead of the bytes, so OCR text reaches extraction',
  'POST /api/upload': `bytes in (up to ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MiB), 202 queued; consumer parses via R2 + Queue`,
  'GET /api/result?key=': 'the stored answer for a queued key',
  'GET /api/jobs?prefix=': 'what is in the inbox and how far each job got',
  'POST /api/diff': 'two surveys in (key or text), structural changes out',
  'GET /api/file?key=': 'the original bytes for a key, so a browser can OCR them',
  'POST /api/ocr-result?key=': 'pages read in a browser, merged into the stored answer',
  'POST /api/reconstruct?name=': 'survey bytes, rebuild the file, return it with both hashes',
  'GET /api/reconstruct?key=': 'same for a queued file, compared against the stored original',
};

const ROUTE_PATHS = [
  '/api/health',
  ...new Set(Object.keys(ROUTE_DOCS).map((entry) => entry.slice(entry.indexOf(' ') + 1).split('?')[0])),
];

// Reconstruction is the one feature with an off switch, because it is the one that parses
// the file a second time and hands bytes back. RECONSTRUCT=0 removes the route without
// touching anything else: /api/file still serves the stored original.
const reconstructEnabled = (env) => !new Set(['0', 'off', 'false', 'no']).has(String(env.RECONSTRUCT ?? '').toLowerCase());

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

// `code` is the contract; `error` is for the human reading the terminal.
function fail(code, error, status = 400, extra = {}) {
  return json({ ok: false, code, error, ...extra }, status);
}

// Optional gate. With no SURVEY_TOKEN set the API behaves exactly as before, so nothing
// breaks; set the secret and every route that reads or writes the bucket requires
// `Authorization: Bearer <token>`.
function denied(request, env) {
  if (!env.SURVEY_TOKEN) return null;
  const given = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const want = env.SURVEY_TOKEN;
  if (given.length !== want.length) return fail('E_UNAUTHORIZED', 'unauthorized', 401);

  let diff = 0;
  for (let i = 0; i < want.length; i += 1) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0 ? null : fail('E_UNAUTHORIZED', 'unauthorized', 401);
}

// Counted per address, per class of request. Two budgets, because reading a result is
// cheap and writing an inbox object is not. If the binding is missing the API behaves as
// it did before: a limiter that fails must not take the service down with it.
async function rateLimited(request, env, kind) {
  if (!env.LIMITER) return null;

  const configured = Number(kind === 'write' ? env.RATE_WRITE_LIMIT : env.RATE_READ_LIMIT);
  const limit = Number.isFinite(configured) && configured > 0 ? configured : RATE[kind];
  const ip = request.headers.get('cf-connecting-ip') || 'local';

  try {
    const stub = env.LIMITER.get(env.LIMITER.idFromName(ip));
    const response = await stub.fetch('https://limiter/check', {
      method: 'POST',
      body: JSON.stringify({ key: kind, limit, windowMs: RATE.windowMs }),
    });
    if (!response.ok) return null;

    const state = await response.json();
    if (state.allowed) return null;

    return new Response(JSON.stringify({
      ok: false,
      code: 'E_RATE',
      error: `${kind} limit reached: ${limit} per ${RATE.windowMs / 1000}s`,
      retryAfter: state.retryAfter,
      limit,
    }, null, 2), {
      status: 429,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'retry-after': String(state.retryAfter),
        'cache-control': 'no-store',
        ...CORS,
      },
    });
  } catch {
    return null;
  }
}

function safeName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'upload';
}

function intParam(url, name, fallback, min, max) {
  const raw = url.searchParams.get(name);
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function wantsText(request) {
  const accept = request.headers.get('accept') ?? '';
  return /text\/plain/i.test(accept) && !/text\/html/i.test(accept);
}

async function sha256Hex(data) {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readBody(request, limit) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > limit) return { error: fail('E_TOO_LARGE', `body too large: ${declared} B, limit ${limit} B`, 413) };

  let data;
  try {
    data = await request.arrayBuffer();
  } catch (e) {
    return { error: fail('E_BODY', `could not read body: ${e.message}`, 400) };
  }

  if (!data.byteLength) return { error: fail('E_EMPTY', 'empty body: send the file bytes', 400) };
  if (data.byteLength > limit) return { error: fail('E_TOO_LARGE', `body too large: ${data.byteLength} B, limit ${limit} B`, 413) };
  return { data };
}

// Coverage as a gate rather than a number to remember to read. Returns the refusal, or
// nothing when the file meets the floor.
function belowFloor(report, url, payload) {
  const floor = Number(url.searchParams.get('min_coverage') ?? NaN);
  if (!Number.isFinite(floor)) return null;
  if (report.coverage.pct >= floor) return null;
  return json({
    ...payload,
    ok: false,
    code: 'E_COVERAGE',
    error: `coverage ${report.coverage.pct}% is below the ${floor}% floor`,
    minCoverage: floor,
  }, 422);
}

async function sideOf(env, value, fallbackName) {
  if (value == null) throw new Error('each side is required');
  if (typeof value === 'string') {
    return surveyAny(new TextEncoder().encode(value), { name: fallbackName, taxonomy, grammar });
  }
  if (value.key) {
    const answer = await readAnswer(env, value.key);
    if (!answer?.report) throw new Error(`no finished survey for key: ${value.key}`);
    return answer.report;
  }
  if (typeof value.text === 'string') {
    return surveyAny(new TextEncoder().encode(value.text), { name: value.name || fallbackName, taxonomy, grammar });
  }
  throw new Error('each side is a { key } or a { text, name }');
}

export default {
  // Queue consumer: extraction happens here, off the request path, with retries.
  async queue(batch, env) {
    for (const message of batch.messages) {
      const key = message.body?.object?.key ?? message.body?.key;
      if (!isJob(key)) {
        message.ack();
        continue;
      }
      try {
        await processKey(env, key);
        message.ack();
      } catch {
        // A retry is right here: the failure was transient (R2 read, parse blow-up on a
        // truncated file) and the answer object records the last error either way.
        message.retry();
      }
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    // Health is never counted: a monitor should not be able to lock itself out, and it
    // costs nothing.
    if (url.pathname === '/api/health') {
      return json({
        ok: true,
        service: 'survey',
        version: VERSION,
        build: env.BUILD_SHA || null,
        accepts: ACCEPTS,
        maxBytes: MAX_BYTES,
        auth: Boolean(env.SURVEY_TOKEN),
        selection: {
          tokens: ['kind', 'group', '#index', '#from-to', 'all', 'none'],
          negate: 'prefix a token with - to exclude it',
          where: '?select= on /api/survey and /api/extract, or in the page',
        },
        limits: { units: MAX_UNITS, textChars: MAX_TEXT_CHARS, diffBytes: MAX_DIFF_BYTES, uploadBytes: MAX_UPLOAD_BYTES },
        rate: { writePerMinute: Number(env.RATE_WRITE_LIMIT) || RATE.write, readPerMinute: Number(env.RATE_READ_LIMIT) || RATE.read, scope: 'per address, fixed window' },
        features: {
          reconstruct: reconstructEnabled(env),
          note: 'RECONSTRUCT=0 turns /api/reconstruct off; nothing else changes',
        },
        ocr: {
          minPageChars: MIN_PAGE_CHARS,
          minOcrConfidence: MIN_OCR_CONFIDENCE,
          statuses: ['done', 'needs-ocr', 'review'],
          note: 'review means OCR read the page but its mean confidence was below the floor',
          // The way out of needs-ocr for a caller with no browser: the answer names the
          // pages, /api/file hands back the original to rasterise, and the text comes back
          // here. Nothing about that path needs our page or a human.
          handoff: 'needs-ocr → GET /api/file?key= → POST /api/ocr-result?key= { pages: [{ page, text, confidence }] }',
        },
        routes: ROUTE_DOCS,
      });
    }

    const limited = await rateLimited(request, env, WRITE_PATHS.has(url.pathname) ? 'write' : 'read');
    if (limited) return limited;

    // Async door: store, enqueue, return immediately. The key is the content hash, so
    // sending the same bytes twice costs one parse, not two.
    if (url.pathname === '/api/upload') {
      if (request.method !== 'POST') return fail('E_METHOD', 'POST the file bytes as the request body', 405);
      const blocked = denied(request, env);
      if (blocked) return blocked;

      const body = await readBody(request, MAX_UPLOAD_BYTES);
      if (body.error) return body.error;

      const name = safeName(url.searchParams.get('name') || request.headers.get('x-filename') || 'upload');
      const sha = await sha256Hex(body.data);
      const key = `${INBOX_PREFIX}${sha}`;
      const poll = `/api/result?key=${encodeURIComponent(key)}`;

      // A finished answer is the cache. The same bytes under a different filename are the
      // same survey, so this returns the existing one instead of paying for it again.
      let existing = null;
      try {
        existing = await readAnswer(env, key);
      } catch {
        // An unreadable answer is not a reason to refuse the upload.
      }
      if (existing?.ok) {
        return json({ ok: true, key, name, sha256: sha, status: 'answered', cached: true, poll }, 200);
      }

      const head = await env.BUCKET.head(key);
      if (!head) {
        await env.BUCKET.put(key, body.data, {
          httpMetadata: { contentType: 'application/octet-stream' },
          customMetadata: { name, sha256: sha, uploadedAt: new Date().toISOString() },
        });
      }

      await env.JOBS.send({ key, name, source: 'api' });
      return json({ ok: true, key, name, sha256: sha, status: 'queued', poll }, 202);
    }

    // Read back what the consumer produced.
    if (url.pathname === '/api/result') {
      const blocked = denied(request, env);
      if (blocked) return blocked;

      const key = url.searchParams.get('key');
      if (!key) return fail('E_KEY', 'pass ?key= exactly as returned by /api/upload', 400);
      if (key.endsWith(ANSWER_SUFFIX)) return fail('E_KEY', 'that is an answer key; pass the input key instead', 400);

      const answer = await readAnswer(env, key);
      if (answer) {
        // The stored text is what extraction reads; polling a key should not download it.
        const { text: storedText, ...rest } = answer;
        return json({ ...rest, textChars: typeof storedText === 'string' ? storedText.length : 0 });
      }

      const source = await env.BUCKET.head(key);
      if (!source) return fail('E_NOT_FOUND', `no such job: ${key}`, 404);

      return json({ ok: true, key, status: 'queued', note: 'the consumer has not written a result yet' }, 202);
    }

    // The bytes behind a key. There is exactly one reason to hand them back: rasterising a
    // scanned page needs a canvas, a Worker has none, and OCR is done in the tab.
    if (url.pathname === '/api/file') {
      const blocked = denied(request, env);
      if (blocked) return blocked;
      if (request.method !== 'GET') return fail('E_METHOD', 'GET /api/file?key=', 405);

      const key = url.searchParams.get('key');
      if (!key) return fail('E_KEY', 'pass ?key= as returned by /api/upload', 400);

      const object = await env.BUCKET.get(key);
      if (!object) return fail('E_NOT_FOUND', `no such key: ${key}`, 404);

      const name = object.customMetadata?.name || key.split('/').pop() || 'file';
      return new Response(object.body, {
        headers: {
          'content-type': object.httpMetadata?.contentType || 'application/octet-stream',
          'content-disposition': `attachment; filename="${safeName(name)}"`,
          'cache-control': 'no-store',
          ...CORS,
        },
      });
    }

    // OCR read in the browser, merged into the stored answer here. The report keeps its
    // shape and the gate runs again, so the answer stops saying needs-ocr.
    if (url.pathname === '/api/ocr-result') {
      const blocked = denied(request, env);
      if (blocked) return blocked;
      if (request.method !== 'POST') return fail('E_METHOD', 'POST { pages: [{ page, text }] }', 405);

      const key = url.searchParams.get('key');
      if (!key) return fail('E_KEY', 'pass ?key= the input key whose answer should be updated', 400);

      const body = await readBody(request, MAX_DIFF_BYTES);
      if (body.error) return body.error;

      let parsed;
      try {
        parsed = JSON.parse(new TextDecoder().decode(body.data));
      } catch (e) {
        return fail('E_BODY', `body is not JSON: ${e.message}`, 400);
      }

      const list = Array.isArray(parsed) ? parsed : parsed.pages;
      const texts = new Map();
      for (const entry of Array.isArray(list) ? list : []) {
        const page = Number(entry?.page);
        const value = typeof entry?.text === 'string' ? entry.text : '';
        if (!Number.isInteger(page) || page < 1 || !value.trim()) continue;
        const confidence = Number(entry?.confidence);
        texts.set(page, { text: value, confidence: Number.isFinite(confidence) ? confidence : null });
      }
      if (!texts.size) return fail('E_OCR', 'no usable pages: send { page, text } with text', 400);

      try {
        const answer = await ocrAnswer(env, key, texts, parsed.engine || null);
        return json({
          ok: true,
          key,
          status: answer.status,
          emptyPages: answer.emptyPages,
          weakPages: answer.weakPages,
          ocrPages: answer.ocrPages,
          reviewPages: answer.reviewPages,
          ocrConfidence: answer.report.pdf?.ocrConfidence ?? null,
          coverage: answer.report.coverage,
          ocrSource: answer.report.pdf?.ocrSource ?? null,
          result: `/api/result?key=${encodeURIComponent(key)}`,
        });
      } catch (e) {
        return fail('E_OCR', String((e && e.message) || e), 400);
      }
    }

    // Rebuild the file from its own survey and hand the bytes back. The two hashes travel
    // with the body so the caller checks rather than trusts: `x-match: true` is a
    // comparison, not a claim, and a container gets a refusal instead of an impostor.
    if (url.pathname === '/api/reconstruct') {
      if (!reconstructEnabled(env)) {
        return fail('E_DISABLED', 'reconstruction is switched off on this deployment (RECONSTRUCT=0)', 404);
      }

      const blocked = denied(request, env);
      if (blocked) return blocked;

      const key = url.searchParams.get('key');
      if (!key && request.method !== 'POST') {
        return fail('E_METHOD', 'POST the bytes as the body, or GET ?key= for a queued file', 405);
      }

      let report;
      let name;
      let original = null;

      if (key) {
        const answer = await readAnswer(env, key);
        if (!answer?.report) return fail('E_KEY', `no finished survey for key: ${key}`, 404, { key });
        // The answer carries the text beside the report, because a report keeps its text
        // out of JSON on purpose. Put it back before rebuilding.
        report = { ...answer.report, ...(typeof answer.text === 'string' ? { text: answer.text } : {}) };
        name = answer.name || report.path || key;
        const object = await env.BUCKET.get(key);
        if (object) original = new Uint8Array(await object.arrayBuffer());
      } else {
        const body = await readBody(request, MAX_BYTES);
        if (body.error) return body.error;
        original = body.data;
        name = safeName(url.searchParams.get('name') || request.headers.get('x-filename') || 'upload');

        try {
          report = await surveyAny(original, { name, taxonomy, grammar });
        } catch (e) {
          return fail('E_PARSE', String((e && e.message) || e), 500, { path: name });
        }
      }

      const rebuilt = reconstruct(report);
      if (!rebuilt.supported) {
        return fail('E_REBUILD', rebuilt.reason, 422, {
          language: report.language,
          name,
          hint: key
            ? `the original bytes are untouched at /api/file?key=${encodeURIComponent(key)}`
            : 'containers are archived in R2, not rebuilt from their text',
        });
      }

      const originalSha = original ? await sha256Hex(original) : null;
      const rebuiltSha = await sha256Hex(rebuilt.bytes);

      return new Response(rebuilt.bytes, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="rebuilt-${name.replace(/[^\w.\-]+/g, '_')}"`,
          'cache-control': 'no-store',
          'x-original-sha256': originalSha ?? '',
          'x-rebuilt-sha256': rebuiltSha,
          'x-match': originalSha ? String(originalSha === rebuiltSha) : 'unchecked',
          'x-charset': rebuilt.encoding.charset,
          'x-bom': String(rebuilt.encoding.bom),
          'x-lossy': String(rebuilt.lossy),
          'x-coverage-exact': String(rebuilt.coverageExact),
          'access-control-expose-headers': 'x-original-sha256, x-rebuilt-sha256, x-match, x-charset, x-bom, x-lossy, x-coverage-exact',
          ...CORS,
        },
      });
    }

    // What is in the inbox, without keeping every key on the calling side. One list call
    // returns inputs and answers together; the answer's metadata says how it ended.
    if (url.pathname === '/api/jobs') {
      const blocked = denied(request, env);
      if (blocked) return blocked;
      if (request.method !== 'GET') return fail('E_METHOD', 'GET /api/jobs', 405);

      const prefix = url.searchParams.get('prefix') || INBOX_PREFIX;
      const limit = intParam(url, 'limit', 25, 1, 100);
      const cursor = url.searchParams.get('cursor') || undefined;

      const listed = await env.BUCKET.list({ prefix, limit: limit * 2, cursor, include: ['customMetadata'] });
      const inputs = listed.objects.filter((object) => !object.key.endsWith(ANSWER_SUFFIX)).slice(0, limit);

      const jobs = await Promise.all(inputs.map(async (object) => {
        const answer = await env.BUCKET.head(answerKey(object.key));
        const meta = answer?.customMetadata ?? {};
        return {
          key: object.key,
          name: meta.name || object.customMetadata?.name || object.key.split('/').pop(),
          bytes: object.size,
          uploaded: object.uploaded ? new Date(object.uploaded).toISOString() : null,
          status: meta.status || (answer ? 'answered' : 'queued'),
          ms: meta.ms ? Number(meta.ms) : null,
          error: meta.error || null,
          sha256: object.customMetadata?.sha256 || null,
          result: `/api/result?key=${encodeURIComponent(object.key)}`,
        };
      }));

      return json({
        ok: true,
        prefix,
        cursor: listed.truncated ? listed.cursor : null,
        truncated: Boolean(listed.truncated),
        jobs,
      });
    }

    // Two surveys, compared by unit content. Each side is a finished key or pasted text,
    // so this works on two queued files, two pastes, or one of each.
    if (url.pathname === '/api/diff') {
      const blocked = denied(request, env);
      if (blocked) return blocked;
      if (request.method !== 'POST') return fail('E_METHOD', 'POST { a, b } — a key or { text, name } on each side', 405);

      const keyA = url.searchParams.get('keyA');
      const keyB = url.searchParams.get('keyB');

      let a = keyA ? { key: keyA } : null;
      let b = keyB ? { key: keyB } : null;

      if (!a || !b) {
        const body = await readBody(request, MAX_DIFF_BYTES);
        if (body.error) return body.error;
        let parsed;
        try {
          parsed = JSON.parse(new TextDecoder().decode(body.data));
        } catch (e) {
          return fail('E_BODY', `body is not JSON: ${e.message}`, 400);
        }
        a = a ?? parsed.a;
        b = b ?? parsed.b;
      }

      try {
        const left = await sideOf(env, a, 'a.txt');
        const right = await sideOf(env, b, 'b.txt');
        return json({ ok: true, diff: diffReports(left, right) });
      } catch (e) {
        return fail('E_DIFF', String((e && e.message) || e), 400);
      }
    }

    const guarded = denied(request, env);
    if (guarded) return guarded;

    const routes = ['/api/survey', '/api/extract'];
    if (!routes.includes(url.pathname)) {
      return fail('E_ROUTE', `no route ${url.pathname}`, 404, { paths: ROUTE_PATHS });
    }
    // Two ways in: the bytes themselves, or a key whose answer already exists. The
    // second is how OCR reaches extraction — the merged text lives in the stored answer,
    // not in the uploaded bytes, and ?key= is the only door that sees it.
    const storedKey = url.pathname === '/api/extract' ? url.searchParams.get('key') : null;
    let report;
    let name;
    let storedText = null;

    if (storedKey) {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return fail('E_METHOD', 'GET /api/extract?key= — or POST with the bytes as the body', 405);
      }
      const answer = await readAnswer(env, storedKey);
      if (!answer?.report) return fail('E_KEY', `no finished survey for key: ${storedKey}`, 404, { key: storedKey });
      report = answer.report;
      name = report.path || storedKey;
      storedText = typeof answer.text === 'string' ? answer.text : null;
    } else {
      if (request.method !== 'POST') return fail('E_METHOD', 'POST the file bytes as the request body', 405);

      const body = await readBody(request, MAX_BYTES);
      if (body.error) return body.error;

      name = url.searchParams.get('name') || (request.headers.get('x-filename') ?? '') || 'upload';

      try {
        report = await surveyAny(body.data, { name, taxonomy, grammar });
      } catch (e) {
        return fail('E_PARSE', String((e && e.message) || e), 500, { path: name });
      }
    }

    // Same gate as the queue consumer, so a file surveyed through this door reports the
    // same status, the same pages, and the same OCR decision as one sent through R2.
    const gate = scanPages(report);
    // No ?limit means no trimming: the engine's own 1,000-unit cap still applies.
    const limit = url.searchParams.has('limit') ? intParam(url, 'limit', MAX_UNITS, 0, MAX_UNITS) : null;
    const units = url.searchParams.get('units') !== '0';

    if (url.pathname === '/api/survey') {
      const payload = {
        ok: true,
        status: gate.status,
        emptyPages: gate.empty,
        weakPages: gate.weak,
        ocrPages: gate.ocr,
        reviewPages: gate.review,
        report: trimReport(report, { limit, units }),
      };

      const refused = belowFloor(report, url, payload);
      if (refused) return refused;
      if (wantsText(request)) return text(textSummary(payload));
      return json(payload);
    }

    // /api/extract: the plan and the text of every selected unit, in one answer. This is
    // the seam the next step reads — ranges alone still leave the caller slicing strings.
    const spec = parseSelection(url.searchParams.get('select') || url.searchParams.get('include') || '');
    const extracted = extractUnits(report, {
      spec,
      taxonomy,
      text: storedText,
      maxChars: MAX_TEXT_CHARS,
      limit: Math.min(limit || MAX_UNITS, MAX_UNITS),
    });

    const payload = {
      ok: true,
      status: gate.status,
      ocrPages: gate.ocr,
      // `review` pages were read by OCR, but under the confidence floor: the text is
      // answerable and not trustworthy. Extraction says so rather than quietly handing it over.
      reviewPages: gate.review,
      ocrConfidence: report.pdf?.ocrConfidence ?? null,
      source: storedKey ? 'answer' : 'bytes',
      ...(storedKey ? { key: storedKey } : {}),
      format: report.language,
      name,
      selectable: { kinds: Object.keys(report.kinds ?? {}), groups: [...new Set(buildPlan(report, null, { taxonomy }).kinds.map((kind) => kind.group).filter(Boolean))] },
      textAvailable: extracted.textAvailable,
      ...(url.searchParams.get('text') === '0' ? { plan: extracted.plan, units: extracted.plan.units, chars: 0, truncated: false } : extracted),
    };

    if (extracted.plan.selection.unknown.length) {
      return fail(
        'E_SELECT',
        `unknown kind or group: ${extracted.plan.selection.unknown.join(', ')}`,
        400,
        { selectable: payload.selectable },
      );
    }

    const refused = belowFloor(report, url, payload);
    if (refused) return refused;
    if (wantsText(request)) return text(textSummary(payload) + `selected: ${extracted.plan.selected.units} unit(s), ${extracted.plan.selected.bytes} B · sha ${extracted.plan.sha}\n`);
    return json(payload);
  },
};
