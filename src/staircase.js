import { FrameType, concatBytes, encodeFrame } from './protocol.js';
import {
  encodeCalChunk,
  encodeCalibrationDeclaration,
  linearCalibrationFromAnchors,
} from './calibration.js';
import {
  encodeRangeEventPayload,
  encodeSamplePayload,
  splitBytes,
} from './codec.js';

export const RAW_FULL_SCALE = 2_000_000;
export const GROUP_COUNT = 25;
export const ACCURACY_TOLERANCE = 0.01;

export const GEARS = Object.freeze([
  { id: 0, code: 'G0', label: '×1 档', unit: 'V', fullScale: 10 },
  { id: 1, code: 'G1', label: '×10 档', unit: 'V', fullScale: 100 },
  { id: 2, code: 'G2', label: '×100 档', unit: 'V', fullScale: 1000 },
  { id: 3, code: 'G3', label: '×1000 档', unit: 'V', fullScale: 10000 },
]);

export const INSTRUMENTS = Object.freeze([
  { id: 1, code: 'A', name: '仪器 A', description: '同步换档 · 左侧', color: '#38bdf8' },
  { id: 2, code: 'B', name: '仪器 B', description: '同步换档 · 右侧', color: '#f59e0b' },
]);

const STEP_FRACTIONS = Object.freeze([0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1]);

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function random() {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shapeFraction(fraction, profile) {
  switch (profile % 4) {
    case 1:
      return Math.pow(fraction, 1.35);
    case 2:
      return 1 - Math.pow(1 - fraction, 1.35);
    case 3:
      return fraction * fraction * (3 - 2 * fraction);
    default:
      return fraction;
  }
}

export function declIdForGroup(groupIndex, instrumentId, gear) {
  return ((groupIndex + 1) * 256) + (instrumentId * 16) + gear;
}

export function calibrationForGroup(groupIndex, instrumentId, gear) {
  const gearDefinition = GEARS[gear];
  const random = mulberry32(
    0x9e3779b9
      ^ Math.imul(groupIndex + 1, 1000003)
      ^ Math.imul(instrumentId, 97)
      ^ Math.imul(gear + 1, 131),
  );
  const relativeDeviation = (random() * 2 - 1) * 0.0015;
  const standardZero = (random() * 2 - 1) * 0.02;
  const standardFull = gearDefinition.fullScale * (1 + relativeDeviation);
  const coefficients = linearCalibrationFromAnchors({
    rawZero: 0,
    standardZero,
    rawFull: RAW_FULL_SCALE,
    standardFull,
  });
  return {
    instrumentId,
    gear,
    declId: declIdForGroup(groupIndex, instrumentId, gear),
    rawZero: 0,
    standardZero,
    rawFull: RAW_FULL_SCALE,
    standardFull,
    gain: coefficients.gain,
    offset: coefficients.offset,
  };
}

export function generateStaircaseGroups(count = GROUP_COUNT) {
  return Array.from({ length: count }, (_, index) => {
    const baseMs = 12_000 + index * 10_000;
    const profile = index % 4;
    const channels = INSTRUMENTS.map((instrument) => {
      const calibrations = GEARS.map((gear) => calibrationForGroup(index, instrument.id, gear.id));
      const blocks = GEARS.map((gear, gearIndex) => {
        const calibration = calibrations[gearIndex];
        const blockStartMs = baseMs + gearIndex * 1000;
        const points = STEP_FRACTIONS.map((fraction, stepIndex) => {
          const shaped = shapeFraction(fraction, profile);
          const standard = calibration.standardZero
            + (calibration.standardFull - calibration.standardZero) * shaped;
          const raw = Math.max(
            0,
            Math.min(
              RAW_FULL_SCALE,
              Math.round((standard - calibration.offset) / calibration.gain),
            ),
          );
          return {
            step: stepIndex,
            tsMs: blockStartMs + stepIndex * 110,
            raw,
            standard,
          };
        });
        return { gear: gear.id, startMs: blockStartMs, points };
      });
      return {
        instrumentId: instrument.id,
        code: instrument.code,
        calibrations,
        blocks,
      };
    });

    const transitions = GEARS.slice(0, -1).map((gear, gearIndex) => {
      const rangeEventMs = baseMs + gearIndex * 1000 + 950;
      const effectiveAtMs = baseMs + (gearIndex + 1) * 1000;
      return {
        fromGear: gear.id,
        toGear: GEARS[gearIndex + 1].id,
        rangeEventMs,
        effectiveAtMs,
        effectiveSecond: Math.floor(effectiveAtMs / 1000),
        instrumentIds: INSTRUMENTS.map((instrument) => instrument.id),
      };
    });

    return {
      schema: 'gain-replay/staircase-v1',
      id: `ST-${String(index + 1).padStart(2, '0')}`,
      index,
      profile,
      baseMs,
      synchronizedSecond: Math.floor((baseMs + 950) / 1000),
      tolerance: ACCURACY_TOLERANCE,
      gears: GEARS,
      instruments: INSTRUMENTS,
      channels,
      transitions,
    };
  });
}

export function buildStaircaseFrames(group, options = {}) {
  const chunkSize = options.calChunkSize ?? 12;
  const frames = [];
  const sequences = new Map(group.instruments.map((instrument) => [instrument.id, 0]));
  const nextSequence = (instrumentId) => {
    const value = sequences.get(instrumentId) ?? 0;
    sequences.set(instrumentId, value + 1);
    return value;
  };
  const addFrame = (frame) => frames.push(frame);

  const calibrationChunks = group.channels.map((channel) => {
    return GEARS.map((gear) => {
      const calibration = channel.calibrations.find((item) => item.gear === gear.id);
      const declaration = encodeCalibrationDeclaration(calibration);
      const chunks = splitBytes(declaration, chunkSize);
      return { channel, calibration, declId: calibration.declId, chunks };
    });
  });

  for (let gearIndex = 0; gearIndex < group.gears.length; gearIndex += 1) {
    const gear = group.gears[gearIndex];
    const blockStartMs = group.baseMs + gearIndex * 1000;

    if (gearIndex > 0) {
      const eventMs = blockStartMs - 50;
      for (const instrument of group.instruments) {
        addFrame(encodeFrame({
          type: FrameType.RANGE_EVENT,
          instrumentId: instrument.id,
          seq: nextSequence(instrument.id),
          tsMs: eventMs,
          payload: encodeRangeEventPayload({ fromGear: gear.id - 1, toGear: gear.id }),
        }));
      }
    }

    const calibrationAtMs = blockStartMs - 40;
    const currentCalibrations = calibrationChunks.map((byGear) => byGear[gearIndex]);
    const maxChunks = Math.max(...currentCalibrations.map((item) => item.chunks.length));
    for (let chunkIndex = 0; chunkIndex < maxChunks; chunkIndex += 1) {
      currentCalibrations.forEach((item, channelIndex) => {
        if (chunkIndex >= item.chunks.length) return;
        addFrame(encodeFrame({
          type: FrameType.CAL_CHUNK,
          instrumentId: item.channel.instrumentId,
          seq: nextSequence(item.channel.instrumentId),
          tsMs: calibrationAtMs + chunkIndex * 2 + channelIndex,
          payload: encodeCalChunk({
            declId: item.declId,
            gear: gear.id,
            chunkIndex,
            chunkCount: item.chunks.length,
            data: item.chunks[chunkIndex],
          }),
        }));
      });
    }

    const pointCount = group.channels[0].blocks[gearIndex].points.length;
    for (let pointIndex = 0; pointIndex < pointCount; pointIndex += 1) {
      for (const channel of group.channels) {
        const point = channel.blocks[gearIndex].points[pointIndex];
        addFrame(encodeFrame({
          type: FrameType.SAMPLE,
          instrumentId: channel.instrumentId,
          seq: nextSequence(channel.instrumentId),
          tsMs: point.tsMs,
          payload: encodeSamplePayload({ gear: gear.id, raw: point.raw }),
        }));
      }
    }
  }

  return frames;
}

export function buildStaircaseBytes(group, options = {}) {
  return concatBytes(buildStaircaseFrames(group, options));
}

export function buildFixtureDocument(groups = generateStaircaseGroups()) {
  return {
    schema: 'gain-replay/staircase-fixture/v1',
    count: groups.length,
    tolerance: ACCURACY_TOLERANCE,
    rawFullScale: RAW_FULL_SCALE,
    gearCount: GEARS.length,
    instrumentCount: INSTRUMENTS.length,
    groups,
  };
}
