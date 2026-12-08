import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ByteStreamParser,
  FrameType,
  crc32,
  encodeFrame,
} from '../src/protocol.js';

function sampleFrame(seq, payload = new Uint8Array([1, 0, 0, 0, 0])) {
  return encodeFrame({
    type: FrameType.SAMPLE,
    instrumentId: 1,
    seq,
    tsMs: 12_000 + seq,
    payload,
  });
}

test('frame round trips with CRC and fields', () => {
  const payload = new TextEncoder().encode('gain-replay');
  const frame = encodeFrame({
    type: FrameType.CAL_CHUNK,
    instrumentId: 7,
    seq: 0x12345678,
    tsMs: 0x0102030405060708n ? Number(0x0102030405060708n) : 1,
    payload,
  });
  const parser = new ByteStreamParser();
  const received = [];
  parser.onFrame = (value) => received.push(value);
  parser.feed(frame);
  assert.equal(received.length, 1);
  assert.equal(received[0].type, FrameType.CAL_CHUNK);
  assert.equal(received[0].instrumentId, 7);
  assert.equal(received[0].seq, 0x12345678);
  assert.deepEqual(received[0].payload, payload);
  assert.equal(crc32(frame.subarray(0, frame.length - 4)), received[0].crc);
});

test('byte-by-byte feeding reassembles every frame', () => {
  const frames = Array.from({ length: 20 }, (_, index) => sampleFrame(index, new Uint8Array([index % 4, index, 0, 0, 0])));
  const stream = Buffer.concat(frames.map((frame) => Buffer.from(frame)));
  const parser = new ByteStreamParser();
  const received = [];
  parser.onFrame = (frame) => received.push(frame);

  for (const byte of stream) parser.feed(new Uint8Array([byte]));

  assert.equal(received.length, frames.length);
  assert.deepEqual(received.map((frame) => frame.seq), frames.map((_, index) => index));
  assert.equal(parser.corruptFrames, 0);
  assert.equal(parser.pendingBytes, 0);
});

test('32 KiB bursts and partial tails parse identically', () => {
  const frames = Array.from({ length: 1_500 }, (_, index) =>
    sampleFrame(index, new Uint8Array([index % 4, (index >> 0) & 255, (index >> 8) & 255, 0, 0])));
  const stream = Buffer.concat(frames.map((frame) => Buffer.from(frame)));
  assert.ok(stream.length > 32 * 1024);

  const burstParser = new ByteStreamParser();
  const burstReceived = [];
  burstParser.onFrame = (frame) => burstReceived.push(frame);
  for (let offset = 0; offset < stream.length; offset += 32 * 1024) {
    burstParser.feed(stream.subarray(offset, Math.min(offset + 32 * 1024, stream.length)));
  }

  const byteParser = new ByteStreamParser();
  const byteReceived = [];
  byteParser.onFrame = (frame) => byteReceived.push(frame);
  for (let offset = 0; offset < stream.length; offset += 1) {
    byteParser.feed(stream.subarray(offset, offset + 1));
  }

  assert.equal(burstReceived.length, frames.length);
  assert.equal(byteReceived.length, frames.length);
  assert.deepEqual(
    burstReceived.map((frame) => [frame.seq, frame.payload[0], frame.payload[1]]),
    byteReceived.map((frame) => [frame.seq, frame.payload[0], frame.payload[1]]),
  );
  assert.equal(burstParser.corruptFrames, 0);
});

test('CRC failure resynchronizes to the next valid magic', () => {
  const goodBefore = sampleFrame(1);
  const corrupted = sampleFrame(2);
  corrupted[25] ^= 0xff;
  const goodAfter = sampleFrame(3);
  const stream = Buffer.concat([
    Buffer.from(goodBefore),
    Buffer.from(corrupted),
    Buffer.from(goodAfter),
  ]);

  const parser = new ByteStreamParser();
  const received = [];
  const corruptions = [];
  parser.onFrame = (frame) => received.push(frame);
  parser.onCorrupt = (error) => corruptions.push(error);
  parser.feed(stream);

  assert.deepEqual(received.map((frame) => frame.seq), [1, 3]);
  assert.equal(parser.corruptFrames, 1);
  assert.equal(corruptions.length, 1);
});

test('parser waits for a partial magic prefix', () => {
  const parser = new ByteStreamParser();
  const received = [];
  parser.onFrame = (frame) => received.push(frame);
  parser.feed(new Uint8Array([0x47]));
  assert.equal(received.length, 0);
  parser.feed(sampleFrame(9));
  assert.equal(received.length, 1);
});
