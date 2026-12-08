import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ReplayEngine } from '../src/replay-engine.js';
import { encodeFrame, FrameType } from '../src/protocol.js';
import {
  encodeCalibrationFrames,
  encodeRangeEventPayload,
  encodeSamplePayload,
} from '../src/codec.js';
import { buildStaircaseBytes, generateStaircaseGroups } from '../src/staircase.js';

function sampleFrame(instrumentId, seq, tsMs, gear, raw) {
  return encodeFrame({
    type: FrameType.SAMPLE,
    instrumentId,
    seq,
    tsMs,
    payload: encodeSamplePayload({ gear, raw }),
  });
}

function rangeFrame(instrumentId, seq, tsMs, fromGear, toGear) {
  return encodeFrame({
    type: FrameType.RANGE_EVENT,
    instrumentId,
    seq,
    tsMs,
    payload: encodeRangeEventPayload({ fromGear, toGear }),
  });
}

function feedFrames(engine, frames) {
  for (const frame of frames) engine.feed(frame);
}

test('detects the first sample carrying the new gear for two synchronized instruments', () => {
  const group = generateStaircaseGroups(24)[0];
  const engine = new ReplayEngine();
  engine.feed(buildStaircaseBytes(group));

  const synchronized = engine.findSynchronizedSwitch();
  assert.ok(synchronized, 'expected a same-second two-instrument switch');
  assert.equal(synchronized.second, group.transitions[0].effectiveSecond);
  assert.deepEqual(synchronized.instrumentIds.sort(), [1, 2]);

  const points = [...synchronized.points].sort((a, b) => a.instrumentId - b.instrumentId);
  assert.equal(points.length, 2);
  for (const point of points) {
    assert.equal(point.tsMs, group.transitions[0].effectiveAtMs);
    assert.equal(point.fromGear, 0);
    assert.equal(point.toGear, 1);
    assert.equal(point.sampleIndex, 9);
    assert.equal(point.raw, group.channels[point.instrumentId - 1].blocks[1].points[0].raw);
  }

  const rows = engine.buildTimelineRows();
  const switchRow = rows.find((row) => row.tsMs === group.transitions[0].effectiveAtMs);
  assert.ok(switchRow);
  assert.equal(switchRow.switches.length, 2);
  assert.ok(switchRow.samples[1].switchId);
  assert.ok(switchRow.samples[2].switchId);
});

test('partial calibration declarations do not change already displayed scales', () => {
  const engine = new ReplayEngine();
  const initialFrames = [
    sampleFrame(1, 1, 11_800, 0, 100_000),
    sampleFrame(2, 1, 11_800, 0, 200_000),
    sampleFrame(1, 2, 11_900, 0, 101_000),
    sampleFrame(2, 2, 11_900, 0, 201_000),
    rangeFrame(1, 3, 12_000, 0, 1),
    rangeFrame(2, 3, 12_000, 0, 1),
    sampleFrame(1, 4, 12_000, 1, 1_000_000),
    sampleFrame(2, 4, 12_000, 1, 1_200_000),
  ];
  feedFrames(engine, initialFrames);

  const stateA = engine.instruments.get(1);
  const stateB = engine.instruments.get(2);
  const firstNewA = stateA.samples.find((sample) => sample.gear === 1);
  const firstNewB = stateB.samples.find((sample) => sample.gear === 1);
  const oldA = stateA.samples[0];
  const oldB = stateB.samples[0];
  const frozenNewA = firstNewA.calibrated;
  const frozenNewB = firstNewB.calibrated;
  const frozenOldA = oldA.calibrated;
  const frozenOldB = oldB.calibrated;

  assert.ok(engine.findSynchronizedSwitch());
  assert.equal(engine.calibrationEvents.length, 0);

  const calA = { instrumentId: 1, gear: 1, declId: 9001, gain: 0.00006, offset: 0.5 };
  const calB = { instrumentId: 2, gear: 1, declId: 9002, gain: 0.00007, offset: -0.25 };
  const chunksA = encodeCalibrationFrames({
    instrumentId: 1, declId: 9001, calibration: calA, chunkSize: 8, seqStart: 100, tsMs: 12_100,
  });
  const chunksB = encodeCalibrationFrames({
    instrumentId: 2, declId: 9002, calibration: calB, chunkSize: 8, seqStart: 100, tsMs: 12_110,
  });
  assert.equal(chunksA.length, 3);
  assert.equal(chunksB.length, 3);

  feedFrames(engine, [chunksA[0], chunksB[0], chunksA[1], chunksB[1]]);
  assert.equal(engine.calibrationEvents.length, 0);
  assert.equal(engine.getCalibration(1, 1).source, 'nominal');
  assert.equal(engine.getCalibration(2, 1).source, 'nominal');
  assert.equal(firstNewA.calibrated, frozenNewA);
  assert.equal(firstNewB.calibrated, frozenNewB);
  assert.equal(oldA.calibrated, frozenOldA);
  assert.equal(oldB.calibrated, frozenOldB);

  feedFrames(engine, [chunksA[2]]);
  assert.equal(engine.calibrationEvents.length, 1);
  assert.equal(engine.calibrationEvents[0].instrumentId, 1);
  assert.equal(engine.getCalibration(1, 1).gain, 0.00006);
  assert.equal(engine.getCalibration(1, 1).offset, 0.5);
  assert.equal(firstNewA.calibrated, frozenNewA);
  assert.equal(firstNewB.calibrated, frozenNewB);

  feedFrames(engine, [sampleFrame(1, 200, 12_300, 1, 1_000_000)]);
  const committedA = stateA.latestSample;
  assert.ok(Math.abs(committedA.calibrated - 60.5) < 1e-9);
  assert.equal(committedA.scaleSource, 'declared');

  feedFrames(engine, [chunksB[2]]);
  assert.equal(engine.calibrationEvents.length, 2);
  assert.equal(engine.getCalibration(2, 1).gain, 0.00007);
  assert.equal(firstNewB.calibrated, frozenNewB);

  feedFrames(engine, [sampleFrame(2, 200, 12_400, 1, 1_000_000)]);
  const committedB = stateB.latestSample;
  assert.ok(Math.abs(committedB.calibrated - 69.75) < 1e-9);
  assert.equal(committedB.scaleSource, 'declared');
});

test('calibration chunks can arrive out of order and duplicate chunks are ignored', () => {
  const engine = new ReplayEngine();
  const calibration = { instrumentId: 1, gear: 2, declId: 77, gain: 0.001, offset: 0 };
  const chunks = encodeCalibrationFrames({
    instrumentId: 1, declId: 77, calibration, chunkSize: 5, seqStart: 1, tsMs: 1,
  });
  assert.ok(chunks.length > 2);
  engine.feed(chunks[chunks.length - 1]);
  engine.feed(chunks[0]);
  engine.feed(chunks[0]);
  assert.equal(engine.calibrationEvents.length, 0);
  for (let index = 1; index < chunks.length - 1; index += 1) engine.feed(chunks[index]);
  assert.equal(engine.calibrationEvents.length, 1);
  assert.equal(engine.calibrationEvents[0].gear, 2);
  assert.equal(engine.getCalibration(1, 2).gain, 0.001);
});
