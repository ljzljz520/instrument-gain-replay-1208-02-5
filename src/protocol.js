export const MAGIC = Object.freeze([0x47, 0x52]);
export const PROTOCOL_VERSION = 1;
export const HEADER_SIZE = 20;
export const CRC_SIZE = 4;
export const MAX_PAYLOAD_LENGTH = 0xffff;
export const MAX_FRAME_LENGTH = HEADER_SIZE + MAX_PAYLOAD_LENGTH + CRC_SIZE;

export const FrameType = Object.freeze({
  SAMPLE: 1,
  RANGE_EVENT: 2,
  CAL_CHUNK: 3,
  HEARTBEAT: 4,
  LEGACY_CERT_CHUNK: 5,
});

export const Flag = Object.freeze({
  NONE: 0,
  RELIABLE: 1 << 0,
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let crc = 0xffffffff;
  for (let i = start; i < end; i += 1) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function concatBytes(parts) {
  const list = parts.map((part) => (part instanceof Uint8Array ? part : new Uint8Array(part)));
  const length = list.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of list) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function writeHeader(view, frame) {
  view.setUint8(0, MAGIC[0]);
  view.setUint8(1, MAGIC[1]);
  view.setUint8(2, PROTOCOL_VERSION);
  view.setUint8(3, frame.type);
  view.setUint8(4, frame.flags ?? Flag.NONE);
  view.setUint8(5, frame.instrumentId ?? 0);
  view.setUint32(6, frame.seq >>> 0, true);
  view.setBigUint64(10, BigInt(frame.tsMs ?? 0), true);
  view.setUint16(18, frame.payload?.length ?? 0, true);
}

export function encodeFrame(frame) {
  const payload = frame.payload instanceof Uint8Array
    ? frame.payload
    : new Uint8Array(frame.payload ?? []);
  if (payload.length > MAX_PAYLOAD_LENGTH) {
    throw new Error(`payload too large: ${payload.length}`);
  }
  const out = new Uint8Array(HEADER_SIZE + payload.length + CRC_SIZE);
  const view = new DataView(out.buffer);
  writeHeader(view, { ...frame, payload });
  out.set(payload, HEADER_SIZE);
  const checksum = crc32(out, 0, out.length - CRC_SIZE);
  view.setUint32(out.length - CRC_SIZE, checksum, true);
  return out;
}

export function decodeFrame(bytes) {
  if (bytes.length < HEADER_SIZE + CRC_SIZE) {
    throw new Error('frame is too short');
  }
  if (bytes[0] !== MAGIC[0] || bytes[1] !== MAGIC[1]) {
    throw new Error('bad magic');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(2);
  if (version !== PROTOCOL_VERSION) {
    throw new Error(`unsupported protocol version: ${version}`);
  }
  const payloadLength = view.getUint16(18, true);
  const frameLength = HEADER_SIZE + payloadLength + CRC_SIZE;
  if (bytes.length < frameLength) {
    throw new Error('truncated frame');
  }
  const expectedCrc = view.getUint32(frameLength - CRC_SIZE, true);
  const actualCrc = crc32(bytes, 0, frameLength - CRC_SIZE);
  if (expectedCrc !== actualCrc) {
    throw new Error('CRC mismatch');
  }
  const tsMs = Number(view.getBigUint64(10, true));
  return {
    version,
    type: view.getUint8(3),
    flags: view.getUint8(4),
    instrumentId: view.getUint8(5),
    seq: view.getUint32(6, true),
    tsMs,
    payload: bytes.slice(HEADER_SIZE, HEADER_SIZE + payloadLength),
    crc: expectedCrc,
    frameLength,
  };
}

function findMagic(buffer, from, end) {
  for (let i = from; i < end - 1; i += 1) {
    if (buffer[i] === MAGIC[0] && buffer[i + 1] === MAGIC[1]) return i;
  }
  return -1;
}

export class ByteStreamParser {
  constructor(options = {}) {
    this.onFrame = options.onFrame ?? (() => {});
    this.onCorrupt = options.onCorrupt ?? (() => {});
    this.initialCapacity = options.initialCapacity ?? 4096;
    this.capacity = this.initialCapacity;
    this.buffer = new Uint8Array(this.capacity);
    this.start = 0;
    this.end = 0;
    this.frames = 0;
    this.corruptFrames = 0;
    this.bytesFed = 0;
  }

  get pendingBytes() {
    return this.end - this.start;
  }

  feed(chunk) {
    const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    this.bytesFed += data.length;
    this.#append(data);
    this.#parse();
  }

  #append(data) {
    if (this.end + data.length > this.capacity) {
      const pending = this.end - this.start;
      if (pending + data.length <= this.capacity) {
        this.buffer.copyWithin(0, this.start, this.end);
      } else {
        const nextCapacity = Math.max(this.capacity * 2, pending + data.length, HEADER_SIZE);
        const next = new Uint8Array(nextCapacity);
        next.set(this.buffer.subarray(this.start, this.end), 0);
        this.buffer = next;
        this.capacity = nextCapacity;
      }
      this.start = 0;
      this.end = pending;
    }
    this.buffer.set(data, this.end);
    this.end += data.length;
  }

  #compact() {
    if (this.start === 0) return;
    const pending = this.end - this.start;
    this.buffer.copyWithin(0, this.start, this.end);
    this.start = 0;
    this.end = pending;
  }

  #parse() {
    while (this.end - this.start >= HEADER_SIZE) {
      const base = this.start;
      if (this.buffer[base] !== MAGIC[0] || this.buffer[base + 1] !== MAGIC[1]) {
        const magicAt = findMagic(this.buffer, base + 1, this.end);
        if (magicAt === -1) {
          this.start = Math.max(base, this.end - 1);
          break;
        }
        this.start = magicAt;
        continue;
      }

      const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
      const payloadLength = view.getUint16(base + 18, true);
      const frameLength = HEADER_SIZE + payloadLength + CRC_SIZE;
      if (frameLength > MAX_FRAME_LENGTH) {
        this.corruptFrames += 1;
        this.onCorrupt({ reason: 'frame too large', offset: base });
        this.start = base + 1;
        continue;
      }
      if (this.end - base < frameLength) break;

      let frame;
      try {
        frame = decodeFrame(this.buffer.subarray(base, base + frameLength));
      } catch (error) {
        this.corruptFrames += 1;
        this.onCorrupt({ reason: error.message, offset: base });
        const nextMagic = findMagic(this.buffer, base + 1, base + frameLength);
        this.start = nextMagic === -1 ? base + 1 : nextMagic;
        continue;
      }

      this.start = base + frameLength;
      this.frames += 1;
      this.onFrame(frame);
    }
    this.#compact();
  }

  reset() {
    this.start = 0;
    this.end = 0;
    this.frames = 0;
    this.corruptFrames = 0;
    this.bytesFed = 0;
  }
}
