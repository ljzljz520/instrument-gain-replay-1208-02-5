import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSoakMode } from '../tools/benchmark-latency.mjs';

test('short byte-by-byte soak keeps declaration-to-visible P99 below 85 ms', { timeout: 20_000 }, async () => {
  const result = await runSoakMode({ mode: 'byte', durationMs: 4_000 });
  assert.ok(result.load.calibrationEvents >= 2, `expected calibration events, got ${result.load.calibrationEvents}`);
  assert.equal(result.load.corruptFrames, 0);
  assert.equal(result.load.protocolErrors, 0);
  assert.equal(result.latency.count, result.load.calibrationEvents);
  assert.ok(
    result.latency.p99 < 85,
    `byte mode P99 ${result.latency.p99} ms exceeded 85 ms`,
  );
  assert.equal(result.passed, true);
});

test('short 32 KiB burst soak keeps declaration-to-visible P99 below 85 ms', { timeout: 20_000 }, async () => {
  const result = await runSoakMode({ mode: 'burst', durationMs: 4_000 });
  assert.ok(result.load.calibrationEvents >= 2);
  assert.ok(result.load.burstCount >= 1, 'expected at least one full 32 KiB burst');
  assert.equal(result.load.corruptFrames, 0);
  assert.equal(result.load.protocolErrors, 0);
  assert.ok(
    result.latency.p99 < 85,
    `burst mode P99 ${result.latency.p99} ms exceeded 85 ms`,
  );
  assert.equal(result.passed, true);
});
