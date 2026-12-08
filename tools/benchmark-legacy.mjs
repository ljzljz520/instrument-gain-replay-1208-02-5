import os from 'node:os';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReplayEngine } from '../src/replay-engine.js';
import {
  LEGACY_CERT_COUNT,
  LEGACY_PENDING_CERT_NUMBERS,
  buildLegacyArchiveBytes,
  verifyLegacyCertAgainstPaper,
} from '../src/legacy-certs.js';

export const LEGACY_REOPEN_BUDGET_MS = 3_000;

export function reopenLegacyArchive(paperCerts, options = {}) {
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  const bytes = buildLegacyArchiveBytes(paperCerts, { pageSize: options.pageSize });
  const engine = new ReplayEngine({ now });
  engine.feed(bytes);

  const reports = paperCerts.map((paper) => {
    const decoded = engine.getLegacyCert(paper.certNumber);
    return decoded
      ? verifyLegacyCertAgainstPaper(decoded, paper)
      : {
        certNumber: paper.certNumber,
        passed: false,
        missing: true,
        maxError: Number.POSITIVE_INFINITY,
        checks: [],
      };
  });
  const elapsedMs = now() - startedAt;
  const failed = reports.filter((report) => !report.passed);
  const maxError = reports.reduce((max, report) => Math.max(max, report.maxError ?? 0), 0);

  return {
    certCount: paperCerts.length,
    reassembled: engine.legacyCerts.size,
    signed: engine.listSignedLegacyCerts().length,
    pending: engine.listPendingLegacyCerts().length,
    bytesFed: bytes.length,
    elapsedMs,
    budgetMs: LEGACY_REOPEN_BUDGET_MS,
    maxError,
    failedCount: failed.length,
    failedCertNumbers: failed.map((report) => report.certNumber),
    passed: failed.length === 0
      && engine.legacyCerts.size === paperCerts.length
      && elapsedMs < LEGACY_REOPEN_BUDGET_MS,
    reports,
    stats: engine.getStats(),
  };
}

function loadFixtureCerts() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const document = JSON.parse(readFileSync(join(root, 'fixtures', 'legacy-certs.json'), 'utf8'));
  return document.certs;
}

function parseArgs(argv) {
  const options = { output: null, help: false };
  for (let index = 2; index < argv.length; index += 1) {
    if (argv[index] === '--output') options.output = argv[index + 1];
    if (argv[index] === '--help' || argv[index] === '-h') options.help = true;
  }
  return options;
}

export function main(argv = process.argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write([
      'Usage: node tools/benchmark-legacy.mjs [--output report.json]',
      '',
      'Reopens the whole box of legacy factory certificates (100 certs, paged delivery),',
      'verifies each against its paper record, and checks the 3 s four-core reopen budget.',
      '',
    ].join('\n'));
    return;
  }

  const certs = loadFixtureCerts();
  const result = reopenLegacyArchive(certs);
  const expectedPending = LEGACY_PENDING_CERT_NUMBERS.length;
  const separationOk = result.signed === LEGACY_CERT_COUNT - expectedPending
    && result.pending === expectedPending;

  const report = {
    schema: 'gain-replay/legacy-reopen-report/v1',
    startedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      logicalCpus: os.cpus().length,
      affinity: process.env.BENCH_AFFINITY ?? null,
    },
    budgetMs: LEGACY_REOPEN_BUDGET_MS,
    certCount: result.certCount,
    reassembled: result.reassembled,
    signed: result.signed,
    pending: result.pending,
    bytesFed: result.bytesFed,
    elapsedMs: result.elapsedMs,
    maxError: result.maxError,
    failedCount: result.failedCount,
    failedCertNumbers: result.failedCertNumbers,
    pendingSeparationOk: separationOk,
    passed: result.passed && separationOk,
  };

  process.stdout.write([
    `legacy reopen: certs=${result.certCount}`,
    `reassembled=${result.reassembled}`,
    `signed=${result.signed}`,
    `pending=${result.pending}`,
    `elapsed=${result.elapsedMs.toFixed(1)}ms`,
    `budget=${LEGACY_REOPEN_BUDGET_MS}ms`,
    `maxError=${result.maxError.toExponential(3)}`,
    `failed=${result.failedCount}`,
    '',
  ].join(' '));

  if (options.output) {
    writeFileSync(options.output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`Report written to ${options.output}\n`);
  }
  process.stdout.write(`BENCHMARK_PASS=${report.passed}\n`);
  process.exitCode = report.passed ? 0 : 1;
}

const invokedPath = fileURLToPath(import.meta.url);
if (process.argv[1] && fileURLToPath(new URL(`file://${process.argv[1]}`)) === invokedPath) {
  main();
}
