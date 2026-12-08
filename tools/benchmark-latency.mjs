import os from 'node:os';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ReplayEngine } from '../src/replay-engine.js';
import { FrameScheduler } from '../src/render-scheduler.js';
import { concatBytes, encodeFrame, FrameType } from '../src/protocol.js';
import { encodeCalibrationFrames, encodeRangeEventPayload, encodeSamplePayload } from '../src/codec.js';
import { calibrationForGroup, GEARS, RAW_FULL_SCALE } from '../src/staircase.js';
import { summarizeLatencies } from '../src/format.js';

const TICK_MS = 10;
const SAMPLES_PER_INSTRUMENT_PER_TICK = 8;
const CYCLE_MS = 2_000;
const BURST_SIZE = 32 * 1024;
const P99_LIMIT_MS = 85;
const INSTRUMENT_IDS = [1, 2];
const A_CHUNK_OFFSETS_MS = [25, 95, 190, 330];
const B_CHUNK_OFFSETS_MS = [70, 150, 270, 450];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class BenchmarkPainter {
  constructor(engine) {
    this.engine = engine;
    this.visibleCalibrations = new Map();
    this.framePaints = 0;
    this.lastCardHtmlLength = 0;
  }

  paint(calibrations = []) {
    for (const calibration of calibrations) {
      this.visibleCalibrations.set(
        `${calibration.instrumentId}:${calibration.gear}`,
        calibration,
      );
    }
    const cards = this.engine.listInstrumentViews().map((view) => {
      const sample = view.latestSample;
      const calibration = this.visibleCalibrations.get(`${view.id}:${view.currentGear}`)
        ?? view.currentCalibration;
      return [
        '<article class="instrument-card">',
        `<h2>${view.code} ${view.name}</h2>`,
        `<div class="raw">${sample?.raw ?? ''}</div>`,
        `<div class="gear">${view.currentGear ?? ''}</div>`,
        `<div class="scale">${sample ? sample.calibrated.toFixed(3) : ''}</div>`,
        `<div class="cal-version">${calibration?.version ?? 0}</div>`,
        '</article>',
      ].join('');
    }).join('');
    this.framePaints += 1;
    this.lastCardHtmlLength = cards.length;
  }
}

export async function runSoakMode({ mode, durationMs = 600_000, now = () => performance.now() } = {}) {
  if (mode !== 'byte' && mode !== 'burst') {
    throw new Error(`unsupported benchmark mode: ${mode}`);
  }

  const startedAt = now();
  const engine = new ReplayEngine({ now });
  const painter = new BenchmarkPainter(engine);
  const latencies = [];
  const scheduler = new FrameScheduler({
    now,
    render: (calibrations) => painter.paint(calibrations),
    onCalibrationVisible: (_calibration, latency) => latencies.push(latency),
  });

  engine.addListener((event) => {
    if (event.kind === 'calibration') scheduler.noteCalibration(event);
    if (event.kind === 'sample') scheduler.noteChange();
  });

  const sequences = new Map(INSTRUMENT_IDS.map((id) => [id, 0]));
  const nextSequence = (instrumentId) => {
    const value = sequences.get(instrumentId) ?? 0;
    sequences.set(instrumentId, value + 1);
    return value;
  };

  const pendingCalChunks = [];
  let nextSwitchAt = CYCLE_MS;
  let currentGear = 0;
  let byteFeedCalls = 0;
  let burstCount = 0;
  let tailBytes = 0;
  let burstCarry = new Uint8Array(0);
  let sampleOrdinal = 0;

  const tickCount = Math.ceil(durationMs / TICK_MS);

  for (let tickIndex = 0; tickIndex < tickCount; tickIndex += 1) {
    const tickStart = tickIndex * TICK_MS;
    const parts = [];

    while (nextSwitchAt <= tickStart) {
      const switchAt = nextSwitchAt;
      const fromGear = currentGear;
      const toGear = (currentGear + 1) % GEARS.length;
      currentGear = toGear;

      for (const instrumentId of INSTRUMENT_IDS) {
        parts.push(encodeFrame({
          type: FrameType.RANGE_EVENT,
          instrumentId,
          seq: nextSequence(instrumentId),
          tsMs: switchAt,
          payload: encodeRangeEventPayload({ fromGear, toGear }),
        }));

        const calibration = calibrationForGroup(
          Math.floor(switchAt / CYCLE_MS) % 25,
          instrumentId,
          toGear,
        );
        const chunkFrames = encodeCalibrationFrames({
          instrumentId,
          declId: ((Math.floor(switchAt / CYCLE_MS) % 250) * 4) + instrumentId,
          calibration,
          chunkSize: 6,
          seqStart: nextSequence(instrumentId),
          tsMs: switchAt,
        });
        sequences.set(instrumentId, sequences.get(instrumentId) + chunkFrames.length);
        const offsets = instrumentId === 1 ? A_CHUNK_OFFSETS_MS : B_CHUNK_OFFSETS_MS;
        chunkFrames.forEach((bytes, index) => {
          pendingCalChunks.push({
            dueAt: switchAt + (offsets[index] ?? 480),
            bytes,
          });
        });
      }

      nextSwitchAt += CYCLE_MS;
    }

    for (let index = pendingCalChunks.length - 1; index >= 0; index -= 1) {
      const chunk = pendingCalChunks[index];
      if (chunk.dueAt <= tickStart) {
        parts.push(chunk.bytes);
        pendingCalChunks.splice(index, 1);
      }
    }

    for (const instrumentId of INSTRUMENT_IDS) {
      for (let step = 0; step < SAMPLES_PER_INSTRUMENT_PER_TICK; step += 1) {
        const tsMs = tickStart + Math.round(((step + 1) * TICK_MS) / SAMPLES_PER_INSTRUMENT_PER_TICK);
        const raw = Math.floor(
          ((sampleOrdinal * 174763 + instrumentId * 99991) % RAW_FULL_SCALE),
        );
        sampleOrdinal += 1;
        parts.push(encodeFrame({
          type: FrameType.SAMPLE,
          instrumentId,
          seq: nextSequence(instrumentId),
          tsMs,
          payload: encodeSamplePayload({ gear: currentGear, raw }),
        }));
      }
    }

    const tickBytes = concatBytes(parts);
    if (mode === 'byte') {
      for (let offset = 0; offset < tickBytes.length; offset += 1) {
        engine.feed(tickBytes.subarray(offset, offset + 1));
      }
      byteFeedCalls += tickBytes.length;
    } else {
      burstCarry = concatBytes([burstCarry, tickBytes]);
      while (burstCarry.length >= BURST_SIZE) {
        engine.feed(burstCarry.subarray(0, BURST_SIZE));
        burstCount += 1;
        burstCarry = burstCarry.slice(BURST_SIZE);
      }
    }

    if (tickIndex % 3000 === 0) {
      process.stdout.write(
        `[${mode}] ${Math.min(tickStart, durationMs) / 1000}s / ${durationMs / 1000}s `
        + `cal=${engine.calibrationEvents.length} p99=${summarizeLatencies(latencies).p99.toFixed(2)}ms\n`,
      );
    }

    await sleep(TICK_MS);
  }

  if (mode === 'burst' && burstCarry.length > 0) {
    engine.feed(burstCarry);
    tailBytes = burstCarry.length;
    burstCarry = new Uint8Array(0);
  }

  const drainDeadline = now() + 1_000;
  while (latencies.length < engine.calibrationEvents.length && now() < drainDeadline) {
    await sleep(20);
  }
  scheduler.flushNow();
  await sleep(20);

  const latency = summarizeLatencies(latencies);
  const stats = engine.getStats();
  const elapsedMs = now() - startedAt;
  const result = {
    mode,
    plannedDurationMs: durationMs,
    elapsedMs,
    thresholdP99Ms: P99_LIMIT_MS,
    latency,
    passed: latency.count === engine.calibrationEvents.length
      && engine.calibrationEvents.length > 0
      && latency.p99 < P99_LIMIT_MS
      && stats.corruptFrames === 0
      && stats.errors === 0,
    load: {
      bytesFed: stats.bytesFed,
      byteFeedCalls,
      burstCount,
      burstBytes: burstCount * BURST_SIZE,
      tailBytes,
      frames: stats.frames,
      samples: stats.samples,
      switches: stats.switches,
      calibrationEvents: stats.calibrations,
      pendingCalChunks: pendingCalChunks.length,
      corruptFrames: stats.corruptFrames,
      protocolErrors: stats.errors,
    },
    renderer: {
      framePaints: painter.framePaints,
      lastCardHtmlLength: painter.lastCardHtmlLength,
      visibleCalibrations: painter.visibleCalibrations.size,
    },
  };

  engine.parser.reset();
  return result;
}

function parseArgs(argv) {
  const options = { durationMs: 600_000, mode: 'all', output: null };
  for (let index = 2; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--duration-ms') options.durationMs = Number(argv[index + 1]);
    if (argument === '--mode') options.mode = argv[index + 1];
    if (argument === '--output') options.output = argv[index + 1];
    if (argument === '--help' || argument === '-h') {
      options.help = true;
    }
  }
  return options;
}

export async function main(argv = process.argv) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write([
      'Usage: node tools/benchmark-latency.mjs [--duration-ms 600000] [--mode byte|burst|all] [--output report.json]',
      '',
      'Runs the gain replay streaming soak and measures declaration-complete to scale-visible P99.',
      '',
    ].join('\n'));
    return;
  }
  if (!Number.isFinite(options.durationMs) || options.durationMs <= 0) {
    throw new Error('--duration-ms must be a positive number');
  }
  const modes = options.mode === 'all' ? ['byte', 'burst'] : [options.mode];
  const report = {
    schema: 'gain-replay/benchmark-report/v1',
    startedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      logicalCpus: os.cpus().length,
      affinity: process.env.BENCH_AFFINITY ?? null,
    },
    thresholdP99Ms: P99_LIMIT_MS,
    modes: {},
  };

  for (const mode of modes) {
    process.stdout.write(`\n=== ${mode} soak: ${options.durationMs} ms ===\n`);
    const result = await runSoakMode({ mode, durationMs: options.durationMs });
    report.modes[mode] = result;
    process.stdout.write([
      `mode=${mode}`,
      `events=${result.latency.count}`,
      `p50=${result.latency.p50.toFixed(3)}ms`,
      `p95=${result.latency.p95.toFixed(3)}ms`,
      `p99=${result.latency.p99.toFixed(3)}ms`,
      `max=${result.latency.max.toFixed(3)}ms`,
      `bytes=${result.load.bytesFed}`,
      `bursts=${result.load.burstCount}`,
      `passed=${result.passed}`,
      '',
    ].join(' '));
  }

  report.finishedAt = new Date().toISOString();
  report.passed = Object.values(report.modes).every((modeResult) => modeResult.passed);
  if (options.output) {
    writeFileSync(options.output, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    process.stdout.write(`Report written to ${options.output}\n`);
  }
  process.stdout.write(`BENCHMARK_PASS=${report.passed}\n`);
  process.exitCode = report.passed ? 0 : 1;
}

const invokedPath = fileURLToPath(import.meta.url);
if (process.argv[1] && fileURLToPath(new URL(`file://${process.argv[1]}`)) === invokedPath) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
