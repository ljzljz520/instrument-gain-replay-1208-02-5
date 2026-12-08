import { FrameType, concatBytes, encodeFrame } from './protocol.js';
import { encodeCalChunk, linearCalibrationFromAnchors } from './calibration.js';
import { splitBytes } from './codec.js';
import { GEARS, RAW_FULL_SCALE, mulberry32 } from './staircase.js';

export const LEGACY_MAGIC = Object.freeze([0x4c, 0x47, 0x43, 0x31]);
export const LEGACY_RECORD_VERSION = 1;
export const LEGACY_POINT_COUNT = 9;
export const LEGACY_GEAR_UNKNOWN = 0xff;
export const LEGACY_RECORD_SIZE = 166;
export const LEGACY_PAGE_SIZE = 12;
export const LEGACY_CERT_COUNT = 100;
export const LEGACY_MACHINE_POOL = 70;
export const LEGACY_PENDING_CERT_NUMBERS = Object.freeze([6, 20, 34, 48, 62, 77, 91]);
export const PAPER_GRIDS = Object.freeze({ gain: 1e-12, offset: 1e-6, standard: 1e-4 });

const HEADER = Object.freeze({
  magic: 0,
  version: 4,
  gear: 5,
  flags: 6,
  pointCount: 7,
  certNumber: 8,
  machineNumber: 12,
  reserved: 14,
  issuedAtMs: 16,
  gain: 24,
  offset: 32,
  points: 40,
});
const POINT_STRIDE = 12;
const CADENCE_OFFSET = 148;

const LEGACY_STEP_FRACTIONS = Object.freeze([0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1]);

function decimalsForGrid(grid) {
  return Math.max(0, Math.round(-Math.log10(grid)));
}

export function quantizeToGrid(value, grid) {
  return Number(value.toFixed(decimalsForGrid(grid)));
}

export function formatOnGrid(value, grid) {
  return value.toFixed(decimalsForGrid(grid));
}

export function legacyCertId(certNumber) {
  return `LC-${String(certNumber).padStart(4, '0')}`;
}

export function legacyMachineCode(machineNumber) {
  return `M-${String(machineNumber).padStart(3, '0')}`;
}

export function generateLegacyCerts(count = LEGACY_CERT_COUNT) {
  const certs = [];
  const gearsByMachine = new Map();
  const baseMs = Date.UTC(2015, 0, 1);
  for (let index = 0; index < count; index += 1) {
    const certNumber = index + 1;
    const machineNumber = (index % LEGACY_MACHINE_POOL) + 1;
    const random = mulberry32(
      0x51ed270b ^ Math.imul(certNumber, 7919) ^ Math.imul(machineNumber, 104729),
    );
    const usedGears = gearsByMachine.get(machineNumber) ?? new Set();
    let trueGear = Math.floor(random() * GEARS.length);
    while (usedGears.has(trueGear)) trueGear = (trueGear + 1) % GEARS.length;
    usedGears.add(trueGear);
    gearsByMachine.set(machineNumber, usedGears);

    const gearDefinition = GEARS[trueGear];
    const relativeDeviation = (random() * 2 - 1) * 0.002;
    const standardZero = (random() * 2 - 1) * 0.05;
    const standardFull = gearDefinition.fullScale * (1 + relativeDeviation);
    const anchors = linearCalibrationFromAnchors({
      rawZero: 0,
      standardZero,
      rawFull: RAW_FULL_SCALE,
      standardFull,
    });
    const gain = quantizeToGrid(anchors.gain, PAPER_GRIDS.gain);
    const offset = quantizeToGrid(anchors.offset, PAPER_GRIDS.offset);

    const intervalMs = 100 + random() * 24;
    const measured = LEGACY_STEP_FRACTIONS.map((fraction, step) => {
      const standard = standardZero + (standardFull - standardZero) * fraction;
      const raw = Math.max(
        0,
        Math.min(RAW_FULL_SCALE, Math.round((standard - offset) / gain)),
      );
      return {
        step,
        raw,
        standard: formatOnGrid(standard, PAPER_GRIDS.standard),
        cadenceMs: Math.round(step * intervalMs + (step === 0 ? 0 : random() * 14)),
      };
    });

    const issuedAtMs = baseMs
      + certNumber * 37 * 86_400_000
      + Math.floor(random() * 8) * 3_600_000;
    const pending = LEGACY_PENDING_CERT_NUMBERS.includes(certNumber);
    certs.push({
      certNumber,
      certId: legacyCertId(certNumber),
      machineNumber,
      machineCode: legacyMachineCode(machineNumber),
      gear: pending ? null : trueGear,
      issuedAtMs,
      issuedAt: new Date(issuedAtMs).toISOString(),
      gain: formatOnGrid(gain, PAPER_GRIDS.gain),
      offset: formatOnGrid(offset, PAPER_GRIDS.offset),
      measured,
    });
  }
  return certs;
}

export function buildLegacyFixtureDocument(certs = generateLegacyCerts()) {
  return {
    schema: 'gain-replay/legacy-certs/v1',
    count: certs.length,
    pointCount: LEGACY_POINT_COUNT,
    recordBytes: LEGACY_RECORD_SIZE,
    pageSize: LEGACY_PAGE_SIZE,
    grids: PAPER_GRIDS,
    pendingCertNumbers: certs.filter((cert) => cert.gear === null).map((cert) => cert.certNumber),
    certs,
  };
}

export function encodeLegacyCertRecord(cert) {
  if (!Array.isArray(cert.measured) || cert.measured.length !== LEGACY_POINT_COUNT) {
    throw new Error(
      `legacy cert ${cert.certId ?? cert.certNumber} must carry ${LEGACY_POINT_COUNT} measured points`,
    );
  }
  const out = new Uint8Array(LEGACY_RECORD_SIZE);
  const view = new DataView(out.buffer);
  out.set(LEGACY_MAGIC, HEADER.magic);
  view.setUint8(HEADER.version, LEGACY_RECORD_VERSION);
  view.setUint8(HEADER.gear, cert.gear ?? LEGACY_GEAR_UNKNOWN);
  view.setUint8(HEADER.flags, 0);
  view.setUint8(HEADER.pointCount, cert.measured.length);
  view.setUint32(HEADER.certNumber, cert.certNumber >>> 0, true);
  view.setUint16(HEADER.machineNumber, cert.machineNumber & 0xffff, true);
  view.setUint16(HEADER.reserved, 0, true);
  view.setBigUint64(HEADER.issuedAtMs, BigInt(cert.issuedAtMs), true);
  view.setFloat64(HEADER.gain, Number(cert.gain), true);
  view.setFloat64(HEADER.offset, Number(cert.offset), true);
  cert.measured.forEach((point, index) => {
    const base = HEADER.points + index * POINT_STRIDE;
    view.setUint32(base, point.raw >>> 0, true);
    view.setFloat64(base + 4, Number(point.standard), true);
    view.setUint16(CADENCE_OFFSET + index * 2, point.cadenceMs & 0xffff, true);
  });
  return out;
}

export function decodeLegacyCertRecord(bytes) {
  if (bytes.length < LEGACY_RECORD_SIZE) throw new Error('legacy cert record is truncated');
  for (let index = 0; index < LEGACY_MAGIC.length; index += 1) {
    if (bytes[index] !== LEGACY_MAGIC[index]) throw new Error('bad legacy cert magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(HEADER.version);
  if (version !== LEGACY_RECORD_VERSION) {
    throw new Error(`unsupported legacy cert version ${version}`);
  }
  const pointCount = view.getUint8(HEADER.pointCount);
  if (pointCount !== LEGACY_POINT_COUNT) {
    throw new Error(`unexpected legacy cert point count ${pointCount}`);
  }
  const certNumber = view.getUint32(HEADER.certNumber, true);
  const machineNumber = view.getUint16(HEADER.machineNumber, true);
  const gearByte = view.getUint8(HEADER.gear);
  const measured = [];
  for (let index = 0; index < pointCount; index += 1) {
    const base = HEADER.points + index * POINT_STRIDE;
    measured.push({
      step: index,
      raw: view.getUint32(base, true),
      standard: view.getFloat64(base + 4, true),
      cadenceMs: view.getUint16(CADENCE_OFFSET + index * 2, true),
    });
  }
  return {
    certNumber,
    certId: legacyCertId(certNumber),
    machineNumber,
    machineCode: legacyMachineCode(machineNumber),
    gearByte,
    gear: gearByte === LEGACY_GEAR_UNKNOWN ? null : gearByte,
    issuedAtMs: Number(view.getBigUint64(HEADER.issuedAtMs, true)),
    gain: view.getFloat64(HEADER.gain, true),
    offset: view.getFloat64(HEADER.offset, true),
    measured,
  };
}

export function encodeLegacyCertFrames(cert, options = {}) {
  const pageSize = Math.max(1, options.pageSize ?? LEGACY_PAGE_SIZE);
  const pages = splitBytes(encodeLegacyCertRecord(cert), pageSize);
  const gearByte = cert.gear ?? LEGACY_GEAR_UNKNOWN;
  return pages.map((data, index) => encodeFrame({
    type: FrameType.LEGACY_CERT_CHUNK,
    instrumentId: 0,
    seq: (options.seqStart ?? 0) + index,
    tsMs: options.tsMs ?? 0,
    payload: encodeCalChunk({
      declId: cert.certNumber,
      gear: gearByte,
      chunkIndex: index,
      chunkCount: pages.length,
      data,
    }),
  }));
}

export function buildLegacyArchiveBytes(certs, options = {}) {
  const pageSize = Math.max(1, options.pageSize ?? LEGACY_PAGE_SIZE);
  const pagesByCert = certs.map((cert) => ({
    cert,
    pages: splitBytes(encodeLegacyCertRecord(cert), pageSize),
  }));
  const maxPages = Math.max(...pagesByCert.map((entry) => entry.pages.length));
  const frames = [];
  let seq = 0;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    for (const entry of pagesByCert) {
      if (pageIndex >= entry.pages.length) continue;
      seq += 1;
      frames.push(encodeFrame({
        type: FrameType.LEGACY_CERT_CHUNK,
        instrumentId: 0,
        seq,
        tsMs: options.tsMs ?? 0,
        payload: encodeCalChunk({
          declId: entry.cert.certNumber,
          gear: entry.cert.gear ?? LEGACY_GEAR_UNKNOWN,
          chunkIndex: pageIndex,
          chunkCount: entry.pages.length,
          data: entry.pages[pageIndex],
        }),
      }));
    }
  }
  return concatBytes(frames);
}

export function verifyLegacyCertAgainstPaper(decoded, paper, grids = PAPER_GRIDS) {
  const checks = [];
  const pushGridCheck = (field, paperValue, decodedValue, grid) => {
    const error = Number.isFinite(decodedValue)
      ? Math.abs(decodedValue - Number(paperValue))
      : Number.POSITIVE_INFINITY;
    checks.push({
      field,
      paper: String(paperValue),
      decoded: decodedValue,
      error,
      grid,
      withinGrid: error <= grid + Number.EPSILON,
    });
  };
  const pushExactCheck = (field, paperValue, decodedValue) => {
    checks.push({
      field,
      paper: String(paperValue),
      decoded: decodedValue,
      error: decodedValue === paperValue ? 0 : Number.POSITIVE_INFINITY,
      grid: 0,
      withinGrid: decodedValue === paperValue,
    });
  };

  pushExactCheck('certNumber', paper.certNumber, decoded.certNumber);
  pushExactCheck('machineNumber', paper.machineNumber, decoded.machineNumber);
  pushExactCheck('gear', paper.gear ?? null, decoded.gear ?? null);
  pushExactCheck('issuedAtMs', paper.issuedAtMs, decoded.issuedAtMs);
  pushGridCheck('gain', paper.gain, decoded.gain, grids.gain);
  pushGridCheck('offset', paper.offset, decoded.offset, grids.offset);
  paper.measured.forEach((point, index) => {
    const decodedPoint = decoded.measured[index];
    pushExactCheck(`raw[${index}]`, point.raw, decodedPoint?.raw);
    pushGridCheck(`standard[${index}]`, point.standard, decodedPoint?.standard, grids.standard);
    pushExactCheck(`cadenceMs[${index}]`, point.cadenceMs, decodedPoint?.cadenceMs);
  });

  const maxError = checks.reduce(
    (max, check) => (check.grid > 0 ? Math.max(max, check.error) : max),
    0,
  );
  const maxGridRatio = checks.reduce(
    (max, check) => (check.grid > 0 ? Math.max(max, check.error / check.grid) : max),
    0,
  );
  return {
    certNumber: paper.certNumber,
    certId: paper.certId ?? legacyCertId(paper.certNumber),
    passed: checks.every((check) => check.withinGrid),
    maxError,
    maxGridRatio,
    checks,
  };
}
