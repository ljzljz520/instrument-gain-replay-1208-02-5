import { FrameType, encodeFrame } from './protocol.js';
import { encodeCalChunk, encodeCalibrationDeclaration } from './calibration.js';

export function encodeSamplePayload(sample) {
  const payload = new Uint8Array(5);
  const view = new DataView(payload.buffer);
  view.setUint8(0, sample.gear);
  view.setUint32(1, sample.raw >>> 0, true);
  return payload;
}

export function decodeSamplePayload(payload) {
  if (payload.length < 5) throw new Error('sample payload is truncated');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    gear: view.getUint8(0),
    raw: view.getUint32(1, true),
  };
}

export function encodeRangeEventPayload(event) {
  const payload = new Uint8Array(2);
  const view = new DataView(payload.buffer);
  view.setUint8(0, event.fromGear);
  view.setUint8(1, event.toGear);
  return payload;
}

export function decodeRangeEventPayload(payload) {
  if (payload.length < 2) throw new Error('range event payload is truncated');
  return { fromGear: payload[0], toGear: payload[1] };
}

export function splitBytes(bytes, chunkSize) {
  const size = Math.max(1, Math.floor(chunkSize));
  if (bytes.length <= size) return [bytes];
  const parts = [];
  for (let offset = 0; offset < bytes.length; offset += size) {
    parts.push(bytes.slice(offset, Math.min(offset + size, bytes.length)));
  }
  return parts;
}

export function encodeCalibrationFrames({
  instrumentId,
  declId,
  calibration,
  chunkSize = 12,
  seqStart = 0,
  tsMs = 0,
}) {
  const declaration = encodeCalibrationDeclaration(calibration);
  const chunks = splitBytes(declaration, chunkSize);
  return chunks.map((data, index) => encodeFrame({
    type: FrameType.CAL_CHUNK,
    instrumentId,
    seq: seqStart + index,
    tsMs,
    payload: encodeCalChunk({
      declId,
      gear: calibration.gear,
      chunkIndex: index,
      chunkCount: chunks.length,
      data,
    }),
  }));
}
