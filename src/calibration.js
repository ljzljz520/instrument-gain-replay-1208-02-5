export const CALIBRATION_MAGIC = Object.freeze([0x43, 0x41, 0x4c, 0x31]);
export const CALIBRATION_DECLARATION_SIZE = 24;
export const CAL_CHUNK_HEADER_SIZE = 9;
export const CAL_MODEL_LINEAR = 1;

export function encodeCalibrationDeclaration(declaration) {
  const out = new Uint8Array(CALIBRATION_DECLARATION_SIZE);
  const view = new DataView(out.buffer);
  out.set(CALIBRATION_MAGIC, 0);
  view.setUint8(4, 1);
  view.setUint8(5, declaration.gear);
  view.setUint8(6, CAL_MODEL_LINEAR);
  view.setUint8(7, declaration.flags ?? 0);
  view.setFloat64(8, declaration.gain, true);
  view.setFloat64(16, declaration.offset, true);
  return out;
}

export function decodeCalibrationDeclaration(bytes) {
  if (bytes.length < CALIBRATION_DECLARATION_SIZE) {
    throw new Error('calibration declaration is truncated');
  }
  for (let i = 0; i < CALIBRATION_MAGIC.length; i += 1) {
    if (bytes[i] !== CALIBRATION_MAGIC[i]) throw new Error('bad calibration magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(4);
  if (version !== 1) throw new Error(`unsupported calibration version ${version}`);
  const model = view.getUint8(6);
  if (model !== CAL_MODEL_LINEAR) throw new Error(`unsupported calibration model ${model}`);
  const gain = view.getFloat64(8, true);
  const offset = view.getFloat64(16, true);
  if (!Number.isFinite(gain) || !Number.isFinite(offset) || gain === 0) {
    throw new Error('invalid calibration coefficients');
  }
  return { gear: view.getUint8(5), gain, offset, model };
}

export function encodeCalChunk(chunk) {
  const data = chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data ?? []);
  const payload = new Uint8Array(CAL_CHUNK_HEADER_SIZE + data.length);
  const view = new DataView(payload.buffer);
  view.setUint16(0, chunk.declId >>> 0, true);
  view.setUint8(2, chunk.gear, true);
  view.setUint16(3, chunk.chunkIndex >>> 0, true);
  view.setUint16(5, chunk.chunkCount >>> 0, true);
  view.setUint16(7, data.length >>> 0, true);
  payload.set(data, CAL_CHUNK_HEADER_SIZE);
  return payload;
}

export function decodeCalChunkPayload(payload) {
  if (payload.length < CAL_CHUNK_HEADER_SIZE) throw new Error('calibration chunk header is truncated');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const dataLength = view.getUint16(7, true);
  if (payload.length < CAL_CHUNK_HEADER_SIZE + dataLength) {
    throw new Error('calibration chunk data is truncated');
  }
  return {
    declId: view.getUint16(0, true),
    gear: view.getUint8(2),
    chunkIndex: view.getUint16(3, true),
    chunkCount: view.getUint16(5, true),
    data: payload.slice(CAL_CHUNK_HEADER_SIZE, CAL_CHUNK_HEADER_SIZE + dataLength),
  };
}

export function linearCalibrationFromAnchors(anchors) {
  const { rawZero, standardZero, rawFull, standardFull } = anchors;
  const rawSpan = rawFull - rawZero;
  if (rawSpan === 0) throw new Error('raw calibration span must be non-zero');
  const gain = (standardFull - standardZero) / rawSpan;
  const offset = standardZero - gain * rawZero;
  return { gain, offset };
}

export class Calibration {
  constructor(options) {
    this.instrumentId = options.instrumentId;
    this.gear = options.gear;
    this.gain = options.gain;
    this.offset = options.offset;
    this.version = options.version ?? 0;
    this.source = options.source ?? 'declared';
    this.declId = options.declId ?? null;
    this.committedAt = options.committedAt ?? 0;
  }

  calibrate(raw) {
    return this.offset + this.gain * raw;
  }

  toJSON() {
    return {
      instrumentId: this.instrumentId,
      gear: this.gear,
      gain: this.gain,
      offset: this.offset,
      version: this.version,
      source: this.source,
      declId: this.declId,
      committedAt: this.committedAt,
    };
  }
}

export function nominalCalibration(gear) {
  return new Calibration({
    gear: gear.id,
    gain: gear.fullScale / gear.rawFull,
    offset: 0,
    version: 0,
    source: 'nominal',
  });
}
