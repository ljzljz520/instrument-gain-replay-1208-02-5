import { ByteStreamParser, FrameType, concatBytes } from './protocol.js';
import {
  Calibration,
  decodeCalChunkPayload,
  decodeCalibrationDeclaration,
} from './calibration.js';
import { decodeRangeEventPayload, decodeSamplePayload } from './codec.js';
import { decodeLegacyCertRecord } from './legacy-certs.js';
import { GEARS, RAW_FULL_SCALE, INSTRUMENTS } from './staircase.js';

export class ReplayEngine {
  constructor(options = {}) {
    this.now = options.now ?? (() => (globalThis.performance?.now?.() ?? Date.now()));
    this.listeners = new Set();
    this.instruments = new Map();
    this.calibrations = new Map();
    this.assemblers = new Map();
    this.legacyCerts = new Map();
    this.legacyAssemblers = new Map();
    this.legacyEvents = [];
    this.switches = [];
    this.rangeEvents = [];
    this.calibrationEvents = [];
    this.errors = [];
    this.parser = new ByteStreamParser({
      onFrame: (frame) => this.#handleFrame(frame),
      onCorrupt: (error) => this.#recordError(error),
    });
    for (const instrument of INSTRUMENTS) this.registerInstrument(instrument);
  }

  addListener(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) listener(event);
  }

  registerInstrument(meta) {
    const id = Number(meta.id);
    if (this.instruments.has(id)) return this.instruments.get(id);
    const state = {
      id,
      meta: {
        id,
        code: meta.code ?? `INS-${id}`,
        name: meta.name ?? `仪器 ${id}`,
        description: meta.description ?? '',
        color: meta.color ?? '#7dd3fc',
      },
      samples: [],
      switches: [],
      rangeEvents: [],
      lastGear: null,
      latestSample: null,
      latestCalibration: null,
    };
    this.instruments.set(id, state);
    return state;
  }

  feed(bytes) {
    this.parser.feed(bytes);
  }

  reset() {
    this.instruments.clear();
    this.calibrations.clear();
    this.assemblers.clear();
    this.legacyCerts.clear();
    this.legacyAssemblers.clear();
    this.legacyEvents = [];
    this.switches = [];
    this.rangeEvents = [];
    this.calibrationEvents = [];
    this.errors = [];
    this.parser.reset();
    for (const instrument of INSTRUMENTS) this.registerInstrument(instrument);
  }

  calibrationKey(instrumentId, gear) {
    return `${instrumentId}:${gear}`;
  }

  getCalibration(instrumentId, gear) {
    const key = this.calibrationKey(instrumentId, gear);
    let calibration = this.calibrations.get(key);
    if (!calibration) {
      const gearDefinition = GEARS[gear] ?? { id: gear, fullScale: gear * 10 || 1 };
      calibration = new Calibration({
        instrumentId,
        gear,
        gain: gearDefinition.fullScale / RAW_FULL_SCALE,
        offset: 0,
        version: 0,
        source: 'nominal',
      });
      this.calibrations.set(key, calibration);
    }
    return calibration;
  }

  #instrument(instrumentId) {
    return this.instruments.get(instrumentId) ?? this.registerInstrument({ id: instrumentId });
  }

  #recordError(error) {
    const record = { at: this.now(), ...error };
    this.errors.push(record);
    this.emit({ kind: 'protocol-error', error: record });
  }

  #handleFrame(frame) {
    if (frame.type === FrameType.LEGACY_CERT_CHUNK) {
      this.#handleLegacyChunk(frame);
      return;
    }
    const state = this.#instrument(frame.instrumentId);
    switch (frame.type) {
      case 1:
        this.#handleSample(state, frame);
        break;
      case 2:
        this.#handleRangeEvent(state, frame);
        break;
      case 3:
        this.#handleCalChunk(state, frame);
        break;
      case 4:
        this.emit({ kind: 'heartbeat', instrumentId: frame.instrumentId, tsMs: frame.tsMs });
        break;
      default:
        this.#recordError({ reason: `unknown frame type ${frame.type}`, offset: frame.seq });
    }
  }

  #handleSample(state, frame) {
    const decoded = decodeSamplePayload(frame.payload);
    const calibration = this.getCalibration(state.id, decoded.gear);
    const calibrated = calibration.calibrate(decoded.raw);
    const sampleIndex = state.samples.length;
    const sample = {
      id: `${state.id}-${frame.seq}-${sampleIndex}`,
      instrumentId: state.id,
      seq: frame.seq,
      tsMs: frame.tsMs,
      gear: decoded.gear,
      raw: decoded.raw,
      calibrated,
      scaleSource: calibration.source,
      calibrationVersion: calibration.version,
      calibrationDeclId: calibration.declId,
      receivedAt: this.now(),
      sampleIndex,
      switchId: null,
    };
    state.samples.push(sample);
    state.latestSample = sample;

    if (state.lastGear !== null && decoded.gear !== state.lastGear) {
      const switchPoint = {
        id: `switch-${this.switches.length + 1}`,
        instrumentId: state.id,
        sampleId: sample.id,
        sampleIndex,
        seq: frame.seq,
        tsMs: frame.tsMs,
        second: Math.floor(frame.tsMs / 1000),
        fromGear: state.lastGear,
        toGear: decoded.gear,
        raw: decoded.raw,
        calibrated,
        scaleSource: calibration.source,
        detectedAt: this.now(),
      };
      sample.switchId = switchPoint.id;
      state.switches.push(switchPoint);
      this.switches.push(switchPoint);
      this.emit({ kind: 'switch', switch: switchPoint, sample });
    }

    state.lastGear = decoded.gear;
    this.emit({ kind: 'sample', sample });
  }

  #handleRangeEvent(state, frame) {
    const event = {
      instrumentId: state.id,
      seq: frame.seq,
      tsMs: frame.tsMs,
      ...decodeRangeEventPayload(frame.payload),
      receivedAt: this.now(),
    };
    state.rangeEvents.push(event);
    this.rangeEvents.push(event);
    this.emit({ kind: 'range-event', event });
  }

  #handleCalChunk(state, frame) {
    const chunk = decodeCalChunkPayload(frame.payload);
    if (chunk.chunkIndex >= chunk.chunkCount) {
      this.#recordError({
        reason: 'calibration chunk index out of range',
        instrumentId: state.id,
        declId: chunk.declId,
      });
      return;
    }
    const key = `${state.id}:${chunk.declId}`;
    let assembly = this.assemblers.get(key);
    if (!assembly) {
      assembly = {
        instrumentId: state.id,
        declId: chunk.declId,
        gear: chunk.gear,
        chunkCount: chunk.chunkCount,
        chunks: new Map(),
        received: 0,
        startedAt: this.now(),
      };
      this.assemblers.set(key, assembly);
    }
    if (assembly.chunkCount !== chunk.chunkCount || assembly.gear !== chunk.gear) {
      this.#recordError({ reason: 'inconsistent calibration chunk header', key });
      this.assemblers.delete(key);
      return;
    }
    if (!assembly.chunks.has(chunk.chunkIndex)) {
      assembly.chunks.set(chunk.chunkIndex, chunk.data);
      assembly.received += 1;
    }

    if (assembly.received < assembly.chunkCount) return;

    const ordered = [];
    for (let index = 0; index < assembly.chunkCount; index += 1) {
      const part = assembly.chunks.get(index);
      if (!part) {
        this.#recordError({ reason: 'calibration assembly missing chunk', key, index });
        return;
      }
      ordered.push(part);
    }

    let declaration;
    try {
      declaration = decodeCalibrationDeclaration(concatBytes(ordered));
    } catch (error) {
      this.assemblers.delete(key);
      this.#recordError({ reason: error.message, key });
      return;
    }
    if (declaration.gear !== assembly.gear) {
      this.assemblers.delete(key);
      this.#recordError({ reason: 'calibration gear mismatch', key });
      return;
    }

    const completedAt = this.now();
    const keyCalibration = this.calibrationKey(state.id, declaration.gear);
    const previous = this.calibrations.get(keyCalibration);
    const calibration = new Calibration({
      instrumentId: state.id,
      gear: declaration.gear,
      gain: declaration.gain,
      offset: declaration.offset,
      version: (previous?.version ?? 0) + 1,
      source: 'declared',
      declId: chunk.declId,
      committedAt: completedAt,
    });
    this.calibrations.set(keyCalibration, calibration);
    state.latestCalibration = calibration;
    this.assemblers.delete(key);

    const event = {
      kind: 'calibration',
      instrumentId: state.id,
      code: state.meta.code,
      declId: chunk.declId,
      gear: declaration.gear,
      gain: declaration.gain,
      offset: declaration.offset,
      version: calibration.version,
      chunkCount: assembly.chunkCount,
      frameTsMs: frame.tsMs,
      assemblyStartedAt: assembly.startedAt,
      completedAt,
      committedAt: completedAt,
    };
    this.calibrationEvents.push(event);
    this.emit(event);
  }

  #handleLegacyChunk(frame) {
    let chunk;
    try {
      chunk = decodeCalChunkPayload(frame.payload);
    } catch (error) {
      this.#recordError({ reason: error.message, offset: frame.seq });
      return;
    }
    if (chunk.chunkIndex >= chunk.chunkCount) {
      this.#recordError({
        reason: 'legacy cert page index out of range',
        declId: chunk.declId,
      });
      return;
    }
    const key = `legacy:${chunk.declId}`;
    let assembly = this.legacyAssemblers.get(key);
    if (!assembly) {
      assembly = {
        declId: chunk.declId,
        gear: chunk.gear,
        chunkCount: chunk.chunkCount,
        chunks: new Map(),
        received: 0,
        startedAt: this.now(),
      };
      this.legacyAssemblers.set(key, assembly);
    }
    if (assembly.chunkCount !== chunk.chunkCount || assembly.gear !== chunk.gear) {
      this.#recordError({ reason: 'inconsistent legacy cert page header', key });
      this.legacyAssemblers.delete(key);
      return;
    }
    if (!assembly.chunks.has(chunk.chunkIndex)) {
      assembly.chunks.set(chunk.chunkIndex, chunk.data);
      assembly.received += 1;
    }

    if (assembly.received < assembly.chunkCount) return;

    const ordered = [];
    for (let index = 0; index < assembly.chunkCount; index += 1) {
      const part = assembly.chunks.get(index);
      if (!part) {
        this.#recordError({ reason: 'legacy cert assembly missing page', key, index });
        return;
      }
      ordered.push(part);
    }

    let record;
    const archiveBytes = concatBytes(ordered);
    try {
      record = decodeLegacyCertRecord(archiveBytes);
    } catch (error) {
      this.legacyAssemblers.delete(key);
      this.#recordError({ reason: error.message, key });
      return;
    }
    if (record.gearByte !== assembly.gear) {
      this.legacyAssemblers.delete(key);
      this.#recordError({ reason: 'legacy cert gear mismatch', key });
      return;
    }

    const completedAt = this.now();
    const cert = {
      ...record,
      source: 'legacy-archive',
      declId: chunk.declId,
      pageCount: assembly.chunkCount,
      archiveBytes,
      receivedAt: completedAt,
    };
    this.legacyCerts.set(record.certNumber, cert);
    this.legacyAssemblers.delete(key);

    const event = {
      kind: 'legacy-cert',
      cert,
      declId: chunk.declId,
      certNumber: record.certNumber,
      machineNumber: record.machineNumber,
      gear: record.gear,
      pageCount: assembly.chunkCount,
      frameTsMs: frame.tsMs,
      completedAt,
    };
    this.legacyEvents.push(event);
    this.emit(event);
  }

  getLegacyCert(certNumber) {
    return this.legacyCerts.get(Number(certNumber)) ?? null;
  }

  listLegacyCerts() {
    return [...this.legacyCerts.values()].sort((a, b) => a.certNumber - b.certNumber);
  }

  listSignedLegacyCerts() {
    return this.listLegacyCerts().filter((cert) => cert.gear !== null);
  }

  listPendingLegacyCerts() {
    return this.listLegacyCerts().filter((cert) => cert.gear === null);
  }

  getInstrumentView(id) {
    const state = this.instruments.get(Number(id));
    if (!state) return null;
    const currentCalibration = state.latestSample
      ? this.calibrations.get(this.calibrationKey(state.id, state.lastGear))
      : null;
    return {
      ...state.meta,
      sampleCount: state.samples.length,
      latestSample: state.latestSample,
      currentGear: state.lastGear,
      currentCalibration: currentCalibration?.toJSON() ?? null,
      switchCount: state.switches.length,
      switches: state.switches,
    };
  }

  listInstrumentViews() {
    return [...this.instruments.values()].map((state) => this.getInstrumentView(state.id));
  }

  findSynchronizedSwitch(preferEarliest = true) {
    const bySecond = new Map();
    for (const switchPoint of this.switches) {
      let group = bySecond.get(switchPoint.second);
      if (!group) {
        group = { second: switchPoint.second, points: [] };
        bySecond.set(switchPoint.second, group);
      }
      group.points.push(switchPoint);
    }
    const synchronized = [...bySecond.values()]
      .map((group) => ({
        ...group,
        instrumentIds: [...new Set(group.points.map((point) => point.instrumentId))],
        earliestTsMs: Math.min(...group.points.map((point) => point.tsMs)),
        latestTsMs: Math.max(...group.points.map((point) => point.tsMs)),
      }))
      .filter((group) => group.instrumentIds.length >= 2)
      .sort((a, b) => (preferEarliest ? a.second - b.second : b.second - a.second));
    return synchronized[0] ?? null;
  }

  buildTimelineRows() {
    const rowsByTs = new Map();
    for (const state of this.instruments.values()) {
      for (const sample of state.samples) {
        let row = rowsByTs.get(sample.tsMs);
        if (!row) {
          row = { tsMs: sample.tsMs, samples: {}, switches: [] };
          rowsByTs.set(sample.tsMs, row);
        }
        row.samples[sample.instrumentId] = sample;
        if (sample.switchId) {
          const switchPoint = state.switches.find((item) => item.id === sample.switchId);
          if (switchPoint) row.switches.push(switchPoint);
        }
      }
    }
    return [...rowsByTs.values()].sort((a, b) => a.tsMs - b.tsMs);
  }

  getStats() {
    return {
      frames: this.parser.frames,
      bytesFed: this.parser.bytesFed,
      pendingBytes: this.parser.pendingBytes,
      samples: [...this.instruments.values()].reduce((sum, state) => sum + state.samples.length, 0),
      switches: this.switches.length,
      calibrations: this.calibrationEvents.length,
      legacyCerts: this.legacyCerts.size,
      corruptFrames: this.parser.corruptFrames,
      errors: this.errors.length,
    };
  }
}
