import { FrameType, encodeFrame } from './protocol.js';
import {
  encodeCalibrationFrames,
  encodeRangeEventPayload,
  encodeSamplePayload,
} from './codec.js';
import { calibrationForGroup } from './staircase.js';

function step(label, frame, waitAfterMs) {
  return { label, frame, waitAfterMs };
}

function sampleStep(instrumentId, seq, tsMs, gear, raw, label, waitAfterMs) {
  return step(label, encodeFrame({
    type: FrameType.SAMPLE,
    instrumentId,
    seq,
    tsMs,
    payload: encodeSamplePayload({ gear, raw }),
  }), waitAfterMs);
}

function rangeStep(instrumentId, seq, tsMs, fromGear, toGear, label, waitAfterMs) {
  return step(label, encodeFrame({
    type: FrameType.RANGE_EVENT,
    instrumentId,
    seq,
    tsMs,
    payload: encodeRangeEventPayload({ fromGear, toGear }),
  }), waitAfterMs);
}

export function createDelayedSwitchPlan() {
  const steps = [];
  let seqA = 1;
  let seqB = 1;

  steps.push(sampleStep(1, seqA++, 11_700, 0, 80_000, 'A 换档前阶梯点', 140));
  steps.push(sampleStep(2, seqB++, 11_700, 0, 160_000, 'B 换档前阶梯点', 140));
  steps.push(sampleStep(1, seqA++, 11_800, 0, 81_000, 'A 旧档位读数', 140));
  steps.push(sampleStep(2, seqB++, 11_800, 0, 161_000, 'B 旧档位读数', 140));
  steps.push(sampleStep(1, seqA++, 11_900, 0, 82_000, 'A 换档前最后点', 160));
  steps.push(sampleStep(2, seqB++, 11_900, 0, 162_000, 'B 换档前最后点', 160));

  steps.push(rangeStep(1, seqA++, 12_000, 0, 1, 'A 同秒换档事件', 90));
  steps.push(rangeStep(2, seqB++, 12_000, 0, 1, 'B 同秒换档事件', 90));

  steps.push(sampleStep(1, seqA++, 12_000, 1, 900_000, 'A 换档生效首点（校准未齐）', 180));
  steps.push(sampleStep(2, seqB++, 12_000, 1, 1_100_000, 'B 换档生效首点（校准未齐）', 180));
  steps.push(sampleStep(1, seqA++, 12_050, 1, 920_000, 'A 等待声明期间继续显示', 130));
  steps.push(sampleStep(2, seqB++, 12_050, 1, 1_120_000, 'B 等待声明期间继续显示', 130));

  const calA = calibrationForGroup(0, 1, 1);
  const calB = calibrationForGroup(0, 2, 1);
  const chunksA = encodeCalibrationFrames({
    instrumentId: 1,
    declId: calA.declId,
    calibration: calA,
    chunkSize: 8,
    seqStart: 100,
    tsMs: 12_100,
  });
  const chunksB = encodeCalibrationFrames({
    instrumentId: 2,
    declId: calB.declId,
    calibration: calB,
    chunkSize: 8,
    seqStart: 100,
    tsMs: 12_110,
  });

  steps.push(step('A 校准声明分片 1/3（随后暂歇）', chunksA[0], 280));
  steps.push(step('B 校准声明分片 1/3（交叉到达）', chunksB[0], 240));
  steps.push(step('A 校准声明分片 2/3（中间暂歇）', chunksA[1], 300));
  steps.push(step('B 校准声明分片 2/3（中间暂歇）', chunksB[1], 260));
  steps.push(step('A 校准声明收齐，提交新刻度', chunksA[2], 260));
  steps.push(sampleStep(1, seqA++, 12_350, 1, 1_000_000, 'A 声明后首个校准点', 180));
  steps.push(step('B 校准声明收齐，提交新刻度', chunksB[2], 280));
  steps.push(sampleStep(2, seqB++, 12_400, 1, 1_000_000, 'B 声明后首个校准点', 200));

  return {
    id: 'DELAY-SYNC',
    title: '两台仪器同秒换档 · 校准声明中途暂歇',
    baseMs: 11_700,
    minTsMs: 11_700,
    maxTsMs: 12_400,
    synchronizedSecond: 12,
    instrumentIds: [1, 2],
    steps,
  };
}
