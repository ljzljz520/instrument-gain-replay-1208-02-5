import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCURACY_TOLERANCE,
  GEARS,
  GROUP_COUNT,
  generateStaircaseGroups,
} from '../src/staircase.js';
import { evaluateAllStaircaseGroups, evaluateStaircaseGroup } from '../src/accuracy.js';
import { ReplayEngine } from '../src/replay-engine.js';
import { buildStaircaseBytes } from '../src/staircase.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('fixture document contains exactly 25 labeled staircase groups', () => {
  const document = JSON.parse(readFileSync(join(root, 'fixtures', 'staircases.json'), 'utf8'));
  assert.equal(document.count, GROUP_COUNT);
  assert.equal(document.groups.length, 25);
  assert.equal(document.tolerance, 0.01);
  assert.equal(document.gearCount, GEARS.length);
  for (const group of document.groups) {
    assert.match(group.id, /^ST-\d{2}$/);
    assert.equal(group.channels.length, 2);
    for (const channel of group.channels) {
      assert.equal(channel.blocks.length, GEARS.length);
      for (const block of channel.blocks) {
        assert.ok(block.points.length >= 5);
        for (const point of block.points) {
          assert.ok(Number.isFinite(point.raw));
          assert.ok(Number.isFinite(point.standard));
          assert.ok(point.raw >= 0 && point.raw <= document.rawFullScale);
        }
      }
    }
  }
});

test('all 25 groups satisfy 0.01 unit error before and after every shift', () => {
  const groups = generateStaircaseGroups(25);
  const report = evaluateAllStaircaseGroups(groups);
  assert.equal(report.groupCount, 25);
  assert.equal(report.passedGroupCount, 25, `failing groups: ${report.results.filter((r) => !r.passed).map((r) => r.groupId)}`);
  assert.ok(report.maxError <= ACCURACY_TOLERANCE, `max error ${report.maxError}`);
  assert.equal(report.boundaryFailures.length, 0);

  for (const result of report.results) {
    assert.ok(result.maxError <= 0.01);
    for (const check of result.boundaryChecks) {
      assert.ok(check.before.error <= 0.01, `${result.groupId} ${check.instrumentCode} before`);
      assert.ok(check.after.error <= 0.01, `${result.groupId} ${check.instrumentCode} after`);
    }
  }
  console.log(`25-group maximum calibrated error: ${report.maxError.toExponential(3)} units`);
});

test('byte-by-byte and 32 KiB burst ingestion produce the same calibrated samples', () => {
  const group = generateStaircaseGroups(1)[0];
  const bytes = buildStaircaseBytes(group, { calChunkSize: 7 });

  const byteEngine = new ReplayEngine();
  for (let offset = 0; offset < bytes.length; offset += 1) {
    byteEngine.feed(bytes.subarray(offset, offset + 1));
  }

  const burstEngine = new ReplayEngine();
  for (let offset = 0; offset < bytes.length; offset += 32 * 1024) {
    burstEngine.feed(bytes.subarray(offset, Math.min(offset + 32 * 1024, bytes.length)));
  }

  assert.equal(byteEngine.switches.length, burstEngine.switches.length);
  assert.equal(byteEngine.calibrationEvents.length, burstEngine.calibrationEvents.length);
  for (const instrument of group.instruments) {
    const byteSamples = byteEngine.instruments.get(instrument.id).samples;
    const burstSamples = burstEngine.instruments.get(instrument.id).samples;
    assert.equal(byteSamples.length, burstSamples.length);
    byteSamples.forEach((sample, index) => {
      assert.equal(sample.raw, burstSamples[index].raw);
      assert.equal(sample.gear, burstSamples[index].gear);
      assert.ok(Math.abs(sample.calibrated - burstSamples[index].calibrated) < 1e-12);
    });
  }

  const result = evaluateStaircaseGroup(group);
  assert.ok(result.passed);
});
