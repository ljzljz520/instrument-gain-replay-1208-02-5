import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReplayEngine } from '../src/replay-engine.js';
import { FrameType, encodeFrame } from '../src/protocol.js';
import { encodeSamplePayload } from '../src/codec.js';
import {
  LEGACY_CERT_COUNT,
  LEGACY_PENDING_CERT_NUMBERS,
  LEGACY_RECORD_SIZE,
  PAPER_GRIDS,
  buildLegacyArchiveBytes,
  decodeLegacyCertRecord,
  encodeLegacyCertRecord,
  generateLegacyCerts,
  verifyLegacyCertAgainstPaper,
} from '../src/legacy-certs.js';
import { LEGACY_REOPEN_BUDGET_MS, reopenLegacyArchive } from '../tools/benchmark-legacy.mjs';

const SIGNED_COUNT = LEGACY_CERT_COUNT - LEGACY_PENDING_CERT_NUMBERS.length;

test('generator produces 100 certs with same-number reissues and a separate pending set', () => {
  const certs = generateLegacyCerts();
  assert.equal(certs.length, LEGACY_CERT_COUNT);

  const pending = certs.filter((cert) => cert.gear === null).map((cert) => cert.certNumber);
  assert.deepEqual(pending, [...LEGACY_PENDING_CERT_NUMBERS]);

  const byMachine = new Map();
  for (const cert of certs) {
    const list = byMachine.get(cert.machineNumber) ?? [];
    list.push(cert);
    byMachine.set(cert.machineNumber, list);
  }
  const reissued = [...byMachine.values()].filter((list) => list.length >= 2);
  assert.ok(reissued.length >= 30, 'expected many machine numbers with old and new issuances');
  for (const list of reissued) {
    const signedGears = list.filter((cert) => cert.gear !== null).map((cert) => cert.gear);
    assert.equal(
      new Set(signedGears).size,
      signedGears.length,
      `machine ${list[0].machineNumber} reissues must keep distinct issuance gears`,
    );
    const issuedOrder = list.map((cert) => cert.issuedAtMs);
    assert.deepEqual([...issuedOrder].sort((a, b) => a - b), issuedOrder);
  }

  assert.equal(byMachine.get(1).length, 2, 'machine 1 has an old and a new paper cert');
  assert.equal(byMachine.get(2).length, 2, 'machine 2 has an old and a new paper cert');
});

test('single cert record round trips, including unknown-gear pending certs', () => {
  const certs = generateLegacyCerts();
  const signed = certs[0];
  const pending = certs.find((cert) => cert.gear === null);
  assert.ok(pending, 'expected a pending cert');

  for (const paper of [signed, pending]) {
    const record = encodeLegacyCertRecord(paper);
    assert.equal(record.length, LEGACY_RECORD_SIZE);
    const decoded = decodeLegacyCertRecord(record);
    assert.equal(decoded.certNumber, paper.certNumber);
    assert.equal(decoded.machineNumber, paper.machineNumber);
    assert.equal(decoded.gear, paper.gear);
    assert.equal(decoded.issuedAtMs, paper.issuedAtMs);
    assert.equal(decoded.measured.length, paper.measured.length);
    const report = verifyLegacyCertAgainstPaper(decoded, paper);
    assert.ok(report.passed, `${paper.certId} failed: ${JSON.stringify(report.checks.filter((c) => !c.withinGrid))}`);
    assert.ok(report.maxError <= PAPER_GRIDS.gain);
  }
  assert.equal(decodeLegacyCertRecord(encodeLegacyCertRecord(pending)).gearByte, 0xff);
});

test('100 certs arrive split across pages and verify against paper within one last-digit grid', () => {
  const certs = generateLegacyCerts();
  const engine = new ReplayEngine();
  engine.feed(buildLegacyArchiveBytes(certs));

  assert.equal(engine.legacyCerts.size, LEGACY_CERT_COUNT);
  assert.equal(engine.legacyEvents.length, LEGACY_CERT_COUNT);
  assert.equal(engine.errors.length, 0);

  let maxError = 0;
  for (const paper of certs) {
    const decoded = engine.getLegacyCert(paper.certNumber);
    assert.ok(decoded, `missing cert ${paper.certId}`);
    assert.ok(decoded.pageCount > 1, 'calibration fields must arrive split across pages');
    assert.equal(decoded.archiveBytes.length, LEGACY_RECORD_SIZE);
    const report = verifyLegacyCertAgainstPaper(decoded, paper);
    assert.ok(
      report.passed,
      `cert ${paper.certId} mismatch: ${JSON.stringify(report.checks.filter((c) => !c.withinGrid).slice(0, 3))}`,
    );
    maxError = Math.max(maxError, report.maxError);
  }
  assert.ok(maxError <= PAPER_GRIDS.gain, `max error ${maxError} exceeds one last-digit grid`);
  console.log(`100-cert paper check max error: ${maxError.toExponential(3)} (grid ${PAPER_GRIDS.gain})`);
});

test('same machine number reads by each issuance gear and stays isolated from live instruments', () => {
  const certs = generateLegacyCerts();
  const engine = new ReplayEngine();
  engine.feed(buildLegacyArchiveBytes(certs));

  const machineOne = certs.filter((cert) => cert.machineNumber === 1);
  assert.equal(machineOne.length, 2);
  assert.notEqual(machineOne[0].gear, machineOne[1].gear);
  for (const paper of machineOne) {
    const decoded = engine.getLegacyCert(paper.certNumber);
    assert.equal(decoded.machineNumber, 1);
    assert.equal(decoded.gear, paper.gear, `${paper.certId} must read by its own issuance gear`);
  }

  engine.feed(encodeFrame({
    type: FrameType.SAMPLE,
    instrumentId: 1,
    seq: 1,
    tsMs: 1_000,
    payload: encodeSamplePayload({ gear: 0, raw: 500_000 }),
  }));

  assert.equal(engine.instruments.size, 2, 'legacy archive must not register phantom instruments');
  const view = engine.getInstrumentView(1);
  assert.equal(view.sampleCount, 1);
  assert.equal(view.currentGear, 0);
  for (const paper of machineOne) {
    const decoded = engine.getLegacyCert(paper.certNumber);
    assert.equal(decoded.gear, paper.gear, 'live traffic must not rewrite legacy issuance gear');
  }
});

test('pending certs never enter the signed list', () => {
  const certs = generateLegacyCerts();
  const engine = new ReplayEngine();
  engine.feed(buildLegacyArchiveBytes(certs));

  const signed = engine.listSignedLegacyCerts();
  const pending = engine.listPendingLegacyCerts();
  assert.equal(signed.length, SIGNED_COUNT);
  assert.equal(pending.length, LEGACY_PENDING_CERT_NUMBERS.length);
  assert.ok(signed.every((cert) => cert.gear !== null));
  assert.ok(pending.every((cert) => cert.gear === null));

  const signedNumbers = new Set(signed.map((cert) => cert.certNumber));
  for (const cert of pending) {
    assert.ok(!signedNumbers.has(cert.certNumber), `pending cert ${cert.certId} leaked into signed list`);
  }
  assert.deepEqual(
    pending.map((cert) => cert.certNumber),
    [...LEGACY_PENDING_CERT_NUMBERS].sort((a, b) => a - b),
  );
});

test('byte-by-byte and whole-box feeds reassemble identical archives', () => {
  const certs = generateLegacyCerts();
  const bytes = buildLegacyArchiveBytes(certs);

  const byteEngine = new ReplayEngine();
  for (let offset = 0; offset < bytes.length; offset += 1) {
    byteEngine.feed(bytes.subarray(offset, offset + 1));
  }
  const burstEngine = new ReplayEngine();
  burstEngine.feed(bytes);

  assert.equal(byteEngine.legacyCerts.size, LEGACY_CERT_COUNT);
  assert.equal(burstEngine.legacyCerts.size, LEGACY_CERT_COUNT);
  for (const paper of certs) {
    const bytewise = byteEngine.getLegacyCert(paper.certNumber);
    const burst = burstEngine.getLegacyCert(paper.certNumber);
    assert.equal(bytewise.gear, burst.gear);
    assert.equal(bytewise.gain, burst.gain);
    assert.equal(bytewise.offset, burst.offset);
    assert.deepEqual(bytewise.measured, burst.measured);
    assert.deepEqual(bytewise.archiveBytes, burst.archiveBytes);
  }
});

test('a corrupted page drops the cert instead of letting it into the signed list', () => {
  const certs = generateLegacyCerts();
  const bytes = buildLegacyArchiveBytes(certs);
  bytes[40] ^= 0xff;

  const engine = new ReplayEngine();
  engine.feed(bytes);
  assert.ok(engine.parser.corruptFrames >= 1);
  assert.ok(engine.legacyCerts.size < LEGACY_CERT_COUNT);

  const dropped = certs.filter((paper) => !engine.getLegacyCert(paper.certNumber));
  assert.ok(dropped.length >= 1, 'expected the damaged cert to be dropped');
  for (const cert of engine.listSignedLegacyCerts()) {
    const paper = certs.find((item) => item.certNumber === cert.certNumber);
    assert.ok(
      verifyLegacyCertAgainstPaper(cert, paper).passed,
      `signed cert ${cert.certId} must still match its paper record`,
    );
  }
  for (const cert of dropped) {
    assert.ok(!engine.listSignedLegacyCerts().some((item) => item.certNumber === cert.certNumber));
  }
});

test('whole-box reopen of 100 certs stays under the 3 s four-core budget', () => {
  const certs = generateLegacyCerts();
  const result = reopenLegacyArchive(certs);
  assert.equal(result.reassembled, LEGACY_CERT_COUNT);
  assert.equal(result.signed, SIGNED_COUNT);
  assert.equal(result.pending, LEGACY_PENDING_CERT_NUMBERS.length);
  assert.equal(result.failedCount, 0);
  assert.ok(
    result.elapsedMs < LEGACY_REOPEN_BUDGET_MS,
    `reopen took ${result.elapsedMs} ms, budget ${LEGACY_REOPEN_BUDGET_MS} ms`,
  );
  assert.ok(result.passed);
  console.log(`whole-box reopen: ${result.elapsedMs.toFixed(1)} ms (budget ${LEGACY_REOPEN_BUDGET_MS} ms)`);
});
