#!/usr/bin/env node
// survey — compute-only pre-determination: parse, walk, classify, measure.
//   node cli.js <file...>          human report
//   node cli.js --json <file...>   machine report
//   node cli.js --reconstruct <file...>  prove the file can be rebuilt byte for byte
//   node cli.js --card <file...>   a CODS card per file: what was inspected, what the
//                                  survey established, what is unresolved, and the state
//                                  it was made from
//   node cli.js --verify-card <card.json>  re-hash each card's source and say whether the
//                                  card still describes it
//   node cli.js <dir...>           survey a directory into bundle.json + manifest.json
//                                  (--out <dir> chooses where; default ./survey-bundle)

import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { VERSION } from './src/survey.js';
import { surveyAny } from './src/ingest.js';
import { scanPages } from './src/ocr-gate.js';
import { reconstruct } from './src/reconstruct.js';
import { buildBundle, reasonFor } from './src/bundle.js';

const taxonomy = JSON.parse(readFileSync(new URL('./src/taxonomy.json', import.meta.url), 'utf8'));
const grammar = JSON.parse(readFileSync(new URL('./src/grammar.json', import.meta.url), 'utf8'));

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const plain = args.includes('--plain');
const checkRebuild = args.includes('--reconstruct');
const wantCard = args.includes('--card');
let verifyCard = null;

// Declared before the argument checks below, because --verify-card runs from there and a
// const declared further down the module would still be in its dead zone.
const sha256 = (value) => createHash('sha256').update(Buffer.from(value)).digest('hex');

// `--out` is the one flag that owns the argument after it, so it is taken out before the
// rest are read as paths.
let outDir = 'survey-bundle';
let outGiven = false;
const files = [];
for (let i = 0; i < args.length; i += 1) {
  // `--out=dir` would otherwise be skipped as an unknown flag and the run would quietly
  // write to the default directory instead of the one asked for.
  if (args[i].startsWith('--out=')) {
    console.error('usage: --out takes a separate directory argument, e.g. --out survey-bundle');
    process.exit(2);
  }
  if (args[i] === '--out') {
    outGiven = true;
    outDir = args[i + 1];
    i += 1;
    if (!outDir || outDir.startsWith('--')) {
      console.error('usage: --out needs a directory');
      process.exit(2);
    }
    continue;
  }
  // Same rule as --out: a value that looks like a flag is a mistake, not a filename.
  if (args[i].startsWith('--verify-card=')) {
    console.error('usage: --verify-card takes a separate file argument, e.g. --verify-card card.json');
    process.exit(2);
  }
  if (args[i] === '--verify-card') {
    verifyCard = args[i + 1];
    i += 1;
    if (!verifyCard || verifyCard.startsWith('--')) {
      console.error('usage: --verify-card needs a json file');
      process.exit(2);
    }
    continue;
  }
  if (args[i].startsWith('--')) continue;
  files.push(args[i]);
}

// Verification reads a card, so it takes no survey arguments: mixing the two would leave
// it unclear which one the run was about.
if (verifyCard) {
  if (wantCard) {
    console.error('--card writes cards; --verify-card reads one — pick one');
    process.exit(2);
  }
  if (files.length) {
    console.error('--verify-card reads a card; name no files beside it');
    process.exit(2);
  }
  reportVerdicts(verifyCards(verifyCard));
}

if (!files.length) {
  console.error('usage: node cli.js [--json|--plain|--reconstruct|--card] [--out <dir>] <file|dir...>');
  process.exit(2);
}

const num = (n) => n.toLocaleString('en-US');
const size = (bytes) => (bytes >= 1024 * 1024
  ? `${(bytes / 1024 / 1024).toFixed(1)} MiB`
  : `${(bytes / 1024).toFixed(1)} KiB`);

// A directory argument means bundle mode: every path is walked and surveyed into one
// artifact, instead of printing a report per file. Files named beside it are taken as given.
const isDirectory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

if (files.some(isDirectory)) {
  // A bundle already records a rebuild verdict for every file, so the flag cannot add
  // anything here. Rejecting it is better than accepting it and doing nothing.
  if (checkRebuild) {
    console.error('--reconstruct applies to file arguments; a directory run already records a rebuild for every file in manifest.json');
    process.exit(2);
  }
  // A bundle already is a collection of per-file records; a card per file would be a
  // second, differently shaped list of the same thing.
  if (wantCard) {
    console.error('--card applies to file arguments; a directory run writes a manifest that already records every file');
    process.exit(2);
  }

  const result = await buildBundle(files, { outDir, taxonomy, grammar, plain });

  // Nothing reached the disk, so there is no bundle to describe: one named line, exit 1.
  if (result.failure) {
    console.error(`survey FAILED: ${result.failure.path} — ${result.failure.error}`);
    process.exit(1);
  }

  if (asJson) process.stdout.write(`${JSON.stringify(result.manifest, null, 2)}\n`);
  else printBundle(result);

  exitWithGate({ files: result.manifest.files, failed: result.manifest.failed });
}

// File mode writes nothing, so the flag is refused rather than accepted and ignored.
if (outGiven) {
  console.error('--out only applies when a directory is surveyed; file mode writes no bundle');
  process.exit(2);
}

// The programmatic entry point. Same engine the page uses, so an agent and a person
// get the same report from the same bytes.
const reports = [];
const unreadable = [];
const cards = [];
for (const file of files) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    // Named, not a stack trace; the other files named on the command line are still
    // surveyed, because one typo should not hide them.
    unreadable.push({ path: file, error: reasonFor(error) });
    // A file that could not be read is still work that happened, and its card says so
    // instead of dropping it: what was blocked is part of what a card reports.
    if (wantCard) cards.push(blockedCard(file, reasonFor(error)));
    continue;
  }

  const report = await surveyAny(bytes, { name: file, taxonomy, grammar });
  if (plain) delete report.tree;

  if (checkRebuild) {
    const built = reconstruct(report);
    if (!built.supported) {
      report.rebuild = { supported: false, reason: built.reason };
    } else {
      report.rebuild = {
        supported: true,
        exact: sha256(built.bytes) === sha256(bytes),
        charset: built.encoding.charset,
        bom: built.encoding.bom,
        lossy: built.lossy,
        bytes: built.bytes.length,
        sha256: sha256(built.bytes),
      };
    }
  }

  if (wantCard) cards.push(cardOf(report, bytes));
  reports.push(report);
}

// The same three failures are visible in both modes — file mode works from reports,
// bundle mode from manifest entries — so both are reduced to one shape here.
const reportedFiles = reports.map((r) => ({
  path: r.path,
  roundTrip: Boolean(r.selftest?.pass),
  rebuild: r.rebuild,
}));

// A card run prints cards and nothing else: the human report is a different question.
if (wantCard) {
  process.stdout.write(JSON.stringify({ version: VERSION, cards }, null, 2) + '\n');
  process.exit(gateCode({ files: reportedFiles, failed: unreadable }));
}

if (asJson) {
  process.stdout.write(JSON.stringify({ version: VERSION, reports }, null, 2) + '\n');
  process.exit(gateCode({ files: reportedFiles, failed: unreadable }));
}

const bar = (pct) => {
  const filled = Math.round((pct / 100) * 24);
  return '[' + '#'.repeat(filled) + '-'.repeat(24 - filled) + ']';
};

for (const r of reports) {
  console.log('');
  console.log(`${r.path}   ${r.language}   ${num(r.bytes)} B   ${num(r.ranges)} ranges`);

  if (r.looks) {
    console.log(`  looks like ${r.looks}: no grammar claimed, surveyed as text`);
  }

  if (r.parseError) {
    console.log(`  PARSE FAILED  ${r.parseError.message}`);
    if (r.parseError.line != null) {
      console.log(`  at line ${r.parseError.line}:${r.parseError.column}  (offset ${r.parseError.pos})`);
    }
    if (r.parseError.excerpt) console.log(`  > ${r.parseError.excerpt}`);
    console.log(`  tokens seen before the failure: ${num(r.tokens ?? 0)}`);
  }

  if (r.pdf) {
    const gate = scanPages(r);
    console.log(`  pdf: ${r.pdf.pageCount} page(s) · ${num(r.pdf.fileBytes)} B file · ${num(r.pdf.extractedChars)} chars extracted`);
    console.log(`  ocr: ${gate.status}${gate.ocr.length ? ` · page(s) ${gate.ocr.join(', ')} — empty ${gate.empty.join(', ') || 'none'}, weak ${gate.weak.join(', ') || 'none'}` : ''}${gate.review.length ? ` · review page(s) ${gate.review.join(', ')} (OCR confidence below ${gate.minOcrConfidence})` : ''}`);
    if (r.pdf.columns?.multiColumnPages?.length) {
      console.log(`  columns: ${r.pdf.columns.columns} on page(s) ${r.pdf.columns.multiColumnPages.join(', ')} — measured from text positions, so plain extraction interleaves them`);
    }
  }
  if (r.doc) {
    const d = r.doc;
    console.log(`  doc: ${d.paragraphs} paragraph(s) · ${d.pieces} piece(s)${d.pieceTable ? ' via the piece table' : ' (Word 6/95 layout)'} · ${num(d.extractedChars)} chars extracted`);
  }
  if (r.rtf) {
    console.log(`  rtf: ${r.rtf.paragraphs} paragraph(s) · codepage ${r.rtf.codepage} · ${num(r.rtf.controlWords)} control word(s) read as markup`);
  }
  if (r.eml) {
    const e = r.eml;
    console.log(`  eml: ${e.partCount} part(s) · ${e.attachments.length} attachment(s) · subject ${JSON.stringify(e.subject)}${e.htmlOnly ? ' · html only' : ''}`);
    for (const attachment of e.attachments) {
      console.log(`    attachment ${attachment.name}  ${attachment.format ?? '?'}  ${num(attachment.bytes)} B${attachment.pass === false ? '  ROUND-TRIP FAIL' : ''}`);
    }
  }
  if (r.xls) {
    const x = r.xls;
    console.log(`  xls: ${x.sheetCount} sheet(s) · ${num(x.rows)} row(s) · sheets ${x.sheets.map((s) => `${s.name}[${num(s.rows)}]`).join(', ')}`);
  }
  if (r.docx) {
    const d = r.docx;
    console.log(`  docx: ${d.kept} of ${d.paragraphs} paragraph(s) · ${d.headings} heading(s) · ${d.lists} list item(s) · ${d.tables} table(s) · ${num(d.extractedChars)} chars extracted`);
  }
  if (r.xlsx) {
    const x = r.xlsx;
    console.log(`  xlsx: ${x.sheetCount} sheet(s) · ${num(x.rows)} row(s) · sheets ${x.sheets.map((s) => `${s.name}[${num(s.rows)}]`).join(', ')}`);
  }
  if (r.pptx) {
    const p = r.pptx;
    console.log(`  pptx: ${p.slideCount} slide(s) · ${num(p.paragraphs)} paragraph(s) · first ${JSON.stringify(p.titles[0] ?? null)}`);
  }
  if (r.csv && !r.xlsx && !r.xls) {
    const c = r.csv;
    console.log(`  csv: ${c.rows} row(s) · ${c.delimiterName} separated · ${c.columns.length} column(s)${c.headerDetected ? ' (header)' : ''}${c.ragged.length ? ` · ragged ${c.ragged.length}` : ''}`);
  }

  const c = r.coverage;
  console.log(`  coverage ${String(c.pct).padStart(5)}%  ${bar(c.pct)}  claimed ${num(c.claimed)}  unclaimed ${num(c.unclaimed)}  trivia ${num(c.trivia)}`);
  console.log(`  round-trip ${r.selftest.pass ? 'PASS' : 'FAIL'}  h=${r.selftest.inputHash}${r.selftest.vacuous ? '  (vacuous: no ranges)' : ''}  drift ${r.selftest.drift}`);

  if (r.rebuild) {
    if (!r.rebuild.supported) {
      console.log(`  rebuild n/a — ${r.rebuild.reason}`);
    } else {
      console.log(`  rebuild ${r.rebuild.exact ? 'EXACT' : 'DIFFERS'}  ${r.rebuild.charset}${r.rebuild.bom ? ' + BOM' : ''}  ${num(r.rebuild.bytes)} B  sha ${r.rebuild.sha256.slice(0, 16)}${r.rebuild.lossy ? '  (lossy: substitutions)' : ''}`);
    }
  }

  const kinds = Object.entries(r.kinds).sort((a, b) => b[1] - a[1]);
  if (kinds.length) {
    console.log('  kinds: ' + kinds.map(([k, n]) => `${k}×${n}`).join('  '));
  }

  // Pass 2, collapsed: consecutive nodes of the same depth and kind become one line, so
  // eight hundred rows do not print eight hundred times.
  if (r.tree) {
    console.log(`  tree: ${r.tree.unit} unit · depth ${r.tree.maxDepth} · ${num(r.tree.edges)} edge(s) · ${r.tree.roots} root(s)`);
    for (const group of r.tree.summary.slice(0, 12)) {
      console.log(`    ${'  '.repeat(group.depth)}${group.kind ?? 'unclaimed'} ×${num(group.count)}${group.count > 1 ? ` (${group.from}–${group.to})` : ''}`);
    }
    if (r.tree.summary.length > 12) console.log(`    … ${r.tree.summary.length - 12} more group(s)`);
  }

  if (r.unresolved?.length) {
    console.log(`  unresolved edges (${r.unresolved.length}): ` +
      r.unresolved.slice(0, 8).map((u) => `${u.name}×${u.count}`).join('  '));
  }

  if (r.unknownTags?.length) {
    console.log(`  unknown tags (${r.unknownTags.length}): ${r.unknownTags.join(', ')}`);
  }

  if (r.units?.length) {
    console.log(`  units — pass 2: ${r.unitCount} unit(s), ${r.edgeCount} edge(s)`);
    for (const u of r.units.slice(0, 10)) {
      const label = String(u.name ?? `@${u.start}`).slice(0, 26).padEnd(26);
      const reads = u.reads.length ? u.reads.slice(0, 4).join(',') : '—';
      console.log(`    ${label} ${String(u.role).padEnd(9)} out ${u.fanOut}  in ${u.fanIn}  reads ${reads}`);
    }
  }

  if (r.truncated?.length) {
    console.log(`  TRUNCATED (${r.truncated.length}): a quote never closed, so the following bytes sit inside that tag`);
    for (const t of r.truncated.slice(0, 3)) {
      console.log(`    ${String(t.start).padStart(6)}..${String(t.end).padStart(6)}  ${t.type} <${t.name}>  ${t.unclaimedReason}`);
    }
  }

  if (r.anonymous?.length) {
    console.log(`  unclaimed ranges (${r.anonymousCount}):`);
    for (const a of r.anonymous.slice(0, 5)) {
      console.log(`    ${String(a.start).padStart(6)}..${String(a.end).padStart(6)}  ${a.type.padEnd(12)} ${a.head.slice(0, 58)}`);
      if (a.reason) console.log(`      why: ${a.reason}`);
    }
  }

  for (const child of r.children ?? []) {
    const cc = child.report.coverage;
    console.log(`  └ ${child.host} @${num(child.base)}  ${child.report.language}  coverage ${cc.pct}%  ranges ${num(child.report.ranges)}  round-trip ${child.report.selftest.pass ? 'PASS' : 'FAIL'}`);
    if (child.report.unresolved?.length) {
      console.log(`      unresolved: ${child.report.unresolved.slice(0, 6).map((u) => u.name).join(', ')}`);
    }
    if (child.report.parseError) {
      console.log(`      PARSE FAILED: ${child.report.parseError.message}`);
    }
  }
}

if (reports.length) console.log('');
exitWithGate({ files: reportedFiles, failed: unreadable });

// The gate is narrow on purpose: it fails only when the extractor's own ranges stop
// round-tripping, when a rebuildable file does not come back byte for byte, or when a
// named path could not be read. Findings in the surveyed files (a truncated tag, a script
// that will not parse) are reported but do not block a static deploy.
//
// One implementation for both modes: a report and a manifest entry describe the same three
// failures, so they are counted, worded and turned into an exit code in one place.
function gateCode({ files, failed = [] }) {
  const broken = files.some((file) => !file.roundTrip);
  const mismatched = files.some((file) => file.rebuild?.supported && !file.rebuild.exact);
  return broken || mismatched || failed.length ? 1 : 0;
}

function exitWithGate({ files, failed = [] }) {
  const broken = files.filter((file) => !file.roundTrip).map((file) => file.path);
  const mismatched = files
    .filter((file) => file.rebuild?.supported && !file.rebuild.exact)
    .map((file) => file.path);

  if (broken.length) {
    console.error(`gate FAILED: ${broken.join(', ')} did not round-trip`);
  } else if (files.length) {
    // Saying "PASS: 0 file(s)" when every named file was unreadable would be a false
    // comfort; the failure line is the whole story then.
    console.error(`gate PASS: ${files.length} file(s) round-tripped`);
  }

  if (mismatched.length) {
    console.error(`rebuild FAILED: ${mismatched.join(', ')} did not come back byte for byte`);
  }

  if (failed.length) {
    console.error(`survey FAILED: ${failed.map((f) => `${f.path} — ${f.error}`).join(', ')}`);
  }

  process.exit(gateCode({ files, failed }));
}

// --- cards (CODS) ------------------------------------------------------------------
// A card is not a summary of the report; it is the state of the work in a form another
// participant can check. It names the exact bytes it was made from (state.t0), so a
// later verification can say the card is stale instead of trusting its prose.
//
// Two fields belong to authority, not evidence: decision and ledger. This tool never
// writes them. JUSTICE decides, TRUTH records the decision in the ledger, and the card
// only points at it. A tool that filled them in would be acquiring decision authority
// through its reporting position.
function cardOf(report, bytes) {
  return {
    card: 'cods/1',
    source: { path: report.path, bytes: bytes.length },
    state: { t0: sha256(bytes), engine: VERSION },
    established: {
      language: report.language,
      bytes: report.bytes,
      ranges: report.ranges,
      units: report.unitCount ?? null,
      roundTrip: Boolean(report.selftest?.pass),
      rebuild: report.rebuild ?? null,
    },
    unresolved: unresolvedOf(report),
    evidence: {
      coverage: report.coverage?.pct ?? null,
      claimed: report.coverage?.claimed ?? null,
      unclaimed: report.coverage?.unclaimed ?? null,
      trivia: report.coverage?.trivia ?? null,
      inputHash: report.selftest?.inputHash ?? null,
      drift: report.selftest?.drift ?? null,
    },
    decision: null,
    ledger: null,
  };
}

// What the run could not settle, in the words a reader needs. A card with an empty
// unresolved list is claiming the work is finished, so nothing that failed is omitted.
function unresolvedOf(report) {
  const open = [];
  if (report.parseError) {
    const at = report.parseError.line != null ? ` at line ${report.parseError.line}` : '';
    open.push(`parse failed: ${report.parseError.message}${at}`);
  }
  if (report.rebuild && !report.rebuild.supported) open.push(`rebuild refused: ${report.rebuild.reason}`);
  if (report.rebuild?.supported && !report.rebuild.exact) open.push('rebuild differs from the original bytes');
  if (report.selftest && !report.selftest.pass) open.push(`round-trip failed: drift ${report.selftest.drift}`);
  if (report.coverage?.unclaimed > 0) open.push(`${report.coverage.unclaimed} byte(s) claimed by no range`);
  if (report.pdf) {
    const gate = scanPages(report);
    if (gate.ocr.length) open.push(`needs-ocr: page(s) ${gate.ocr.join(', ')} have no text layer`);
    if (gate.review.length) open.push(`review: page(s) ${gate.review.join(', ')} are under the OCR confidence floor`);
  }
  return open;
}

function blockedCard(file, reason) {
  return {
    card: 'cods/1',
    source: { path: file, bytes: null },
    state: null,
    established: null,
    unresolved: [`unreadable: ${reason}`],
    evidence: null,
    decision: null,
    ledger: null,
  };
}

function cardsIn(parsed) {
  if (Array.isArray(parsed?.cards)) return parsed.cards;
  if (parsed?.card) return [parsed];
  return null;
}

// A card written here and passed to another folder still names the file the same way, so
// the card's own folder is tried first and the working directory second. Whichever found
// it is not reported: the verdict is about the bytes, not about path resolution.
function locateSource(pathOnCard, fromDir) {
  const candidates = [path.resolve(fromDir, pathOnCard), path.resolve(pathOnCard)];
  return candidates.find((candidate) => {
    try {
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  }) ?? null;
}

// current   — the source still hashes to the state the card names, read by this engine
// stale     — the source moved: the card describes a state that is no longer on disk
// engine-moved — same bytes, different engine, so the reading may differ though the file did not
// missing | unreadable — nothing to check, said plainly rather than guessed
function verifyCards(cardPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(cardPath, 'utf8'));
  } catch (error) {
    return [{ name: cardPath, verdict: 'unreadable', detail: reasonFor(error) }];
  }

  const cards = cardsIn(parsed);
  if (!cards) return [{ name: cardPath, verdict: 'unreadable', detail: 'no card and no cards[] in this file' }];

  const fromDir = path.dirname(path.resolve(cardPath));
  const verdicts = [];

  for (const card of cards) {
    const named = card?.source?.path;
    const name = named ?? '(card names no source)';
    if (!named) {
      verdicts.push({ name, verdict: 'unreadable', detail: 'nothing to re-hash' });
      continue;
    }

    const found = locateSource(named, fromDir);
    if (!found) {
      verdicts.push({ name, verdict: 'missing', detail: 'the source it names is not on disk' });
      continue;
    }

    const t0 = card?.state?.t0;
    if (!t0) {
      verdicts.push({ name, verdict: 'unreadable', detail: 'the card names no state.t0, so there is nothing to compare' });
      continue;
    }

    let now;
    try {
      now = sha256(readFileSync(found));
    } catch (error) {
      verdicts.push({ name, verdict: 'unreadable', detail: reasonFor(error) });
      continue;
    }

    if (now !== t0) {
      verdicts.push({ name, verdict: 'stale', detail: `t0 ${t0.slice(0, 16)} is not t1 ${now.slice(0, 16)}` });
      continue;
    }

    const was = card?.state?.engine;
    if (was !== VERSION) {
      verdicts.push({ name, verdict: 'engine-moved', detail: `${was ?? 'unknown'} → ${VERSION}: the bytes are the same, the reading may not be` });
      continue;
    }

    verdicts.push({ name, verdict: 'current', detail: card?.ledger ? `ledger ${card.ledger}` : 'no ledger entry' });
  }

  return verdicts;
}

function reportVerdicts(verdicts) {
  for (const entry of verdicts) console.log(`${entry.verdict.padEnd(12)} ${entry.name}  ${entry.detail}`);
  const bad = verdicts.filter((entry) => entry.verdict !== 'current');
  console.log('');
  console.log(`${verdicts.length - bad.length}/${verdicts.length} card(s) current`);
  process.exit(bad.length ? 1 : 0);
}

function printBundle({ manifest, bundlePath, manifestPath, bundleSha }) {
  const t = manifest.totals;
  const languages = Object.keys(t.languages).length;

  console.log('');
  console.log(`bundle  ${num(t.files)} file(s) · ${size(t.bytes)} · ${languages} language(s) · ${num(t.skipped)} skipped`);

  for (const [language, count] of Object.entries(t.languages)) {
    console.log(`  ${String(language).padEnd(10)} ${String(num(count)).padStart(5)} file(s)`);
  }

  console.log(`  round-trip  ${num(t.files - t.roundTripFailed)} pass · ${num(t.roundTripFailed)} FAIL`);
  console.log(`  rebuild     ${num(t.rebuildExact)} exact · ${num(t.rebuildLossy)} lossy · ${num(t.rebuildRefused)} refused${t.rebuildMismatched ? ` · ${num(t.rebuildMismatched)} DIFFER` : ''}`);
  console.log(`  wrote ${bundlePath}  ${size(manifest.bundle.bytes)}  sha ${bundleSha.slice(0, 16)}`);
  console.log(`        ${manifestPath}`);

  for (const failure of manifest.failed.slice(0, 8)) {
    console.log(`  FAILED  ${failure.path} — ${failure.error}`);
  }

  if (manifest.skipped.length) {
    const shown = manifest.skipped.slice(0, 8).map((entry) => `${entry.path} (${entry.reason})`);
    const rest = manifest.skipped.length - shown.length;
    console.log(`  skipped ${shown.join(', ')}${rest > 0 ? ` … ${rest} more` : ''}`);
  }
}
