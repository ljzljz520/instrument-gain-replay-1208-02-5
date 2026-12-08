import { ReplayEngine } from '/src/replay-engine.js';
import { FrameScheduler } from '/src/render-scheduler.js';
import { GEARS, buildStaircaseBytes } from '/src/staircase.js';
import { evaluateAllStaircaseGroups } from '/src/accuracy.js';
import {
  LEGACY_RECORD_SIZE,
  buildLegacyArchiveBytes,
  verifyLegacyCertAgainstPaper,
} from '/src/legacy-certs.js';
import {
  formatRaw,
  formatScale,
  formatStreamTime,
  summarizeLatencies,
} from '/src/format.js';
import { createDelayedSwitchPlan } from '/src/demo-scenario.js';

const SPECIAL_DEMO = '__delay__';
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

let fixture = null;
let engine = null;
let currentGroup = null;
let currentPlan = null;
let mode = 'group';

let cursorTs = 0;
let minTs = 0;
let maxTs = 1;
let baseTs = 0;
let rowTimes = [];
let activeRowIndex = -1;

let playing = false;
let rafId = 0;
let lastFrameTime = 0;
let speed = 1;

let latencySamples = [];
let demoRunId = 0;
let flashTimer = 0;

let legacyEngine = null;
let legacyPaper = null;
let legacyReports = new Map();
let legacySelected = null;
let cadenceTimers = [];
let cadenceAudio = null;

const scheduler = new FrameScheduler({
  render: () => {
    updateCards();
    updatePlayheadPosition();
  },
  onCalibrationVisible: (_event, latency) => {
    latencySamples.push(latency);
    renderLatencyStats();
    updateLatencyPill();
  },
});

async function init() {
  bindStaticControls();
  const response = await fetch('/fixtures/staircases.json', { cache: 'no-store' });
  if (!response.ok) throw new Error(`无法加载阶梯夹具：HTTP ${response.status}`);
  fixture = await response.json();

  populateScenarioSelect();
  renderAccuracyChips();
  loadGroup(0, { autoplay: true });
  validateAccuracyInBrowser();
  loadSoakReport();
}

async function loadSoakReport() {
  const element = $('soakReport');
  try {
    const response = await fetch('/fixtures/benchmark-report.json', { cache: 'no-store' });
    if (!response.ok) return;
    const report = await response.json();
    const modeLabels = { byte: '逐字节', burst: '32KiB 突发' };
    const lines = Object.values(report.modes ?? {}).map((modeResult) => {
      const label = modeLabels[modeResult.mode] ?? modeResult.mode;
      const verdict = modeResult.passed ? 'PASS' : 'FAIL';
      return `${label}：P99 ${modeResult.latency.p99.toFixed(2)} ms · ${modeResult.load.calibrationEvents} 次声明 · ${verdict}`;
    });
    element.className = `soak-report ${report.passed ? 'pass' : 'fail'}`;
    element.innerHTML = `<strong>双核绑核 · 每种模式 10 分钟</strong><br>${lines.join('<br>')}<br>验收线：P99 &lt; 85 ms · ${report.passed ? '全部通过' : '存在未通过项'}`;
  } catch {
    // The report is an optional artifact until tools/benchmark-latency.mjs writes it.
  }
}

function bindStaticControls() {
  $('groupSelect').addEventListener('change', (event) => {
    const value = event.target.value;
    if (value === SPECIAL_DEMO) runDelayedDemo();
    else loadGroup(Number(value), { autoplay: true });
  });

  $('playPauseBtn').addEventListener('click', togglePlayback);
  $('stepBackBtn').addEventListener('click', () => stepRow(-1));
  $('stepForwardBtn').addEventListener('click', () => stepRow(1));
  $('speedSelect').addEventListener('change', (event) => {
    speed = Number(event.target.value);
  });
  $('locateSwitchBtn').addEventListener('click', locateSynchronizedSwitch);
  $('liveDemoBtn').addEventListener('click', () => {
    $('groupSelect').value = SPECIAL_DEMO;
    runDelayedDemo();
  });
  $('reloadBtn').addEventListener('click', () => {
    if (mode === 'demo') runDelayedDemo();
    else loadGroup(Number($('groupSelect').value) || 0, { autoplay: true });
  });

  document.querySelectorAll('[data-locate-instrument]').forEach((button) => {
    button.addEventListener('click', () => locateInstrumentSwitch(Number(button.dataset.locateInstrument)));
  });

  $('switchList').addEventListener('click', (event) => {
    const button = event.target.closest('[data-ts]');
    if (!button) return;
    seekTo(Number(button.dataset.ts), { flash: true });
  });

  $('timelineMarkers').addEventListener('click', (event) => {
    const marker = event.target.closest('.switch-marker');
    if (!marker) return;
    seekTo(Number(marker.dataset.ts), { flash: true });
  });

  $('rowsBody').addEventListener('click', (event) => {
    const button = event.target.closest('.switch-jump[data-ts]');
    if (!button) return;
    seekTo(Number(button.dataset.ts), { flash: true });
  });

  $('legacyImportBtn').addEventListener('click', () => {
    importLegacyCerts().catch((error) => {
      setLegacyStatus(`导入失败：${error.message}`, 'idle');
      $('legacyImportBtn').disabled = false;
    });
  });
  const legacyListClick = (event) => {
    const button = event.target.closest('.legacy-cert[data-cert]');
    if (!button) return;
    selectLegacyCert(Number(button.dataset.cert));
  };
  $('legacySignedList').addEventListener('click', legacyListClick);
  $('legacyPendingList').addEventListener('click', legacyListClick);

  const timeline = $('timeline');
  let dragging = false;
  const seekFromPointer = (event) => {
    const rect = timeline.getBoundingClientRect();
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    seekTo(minTs + ratio * (maxTs - minTs), { scrollRow: true });
  };
  timeline.addEventListener('pointerdown', (event) => {
    dragging = true;
    timeline.setPointerCapture?.(event.pointerId);
    seekFromPointer(event);
  });
  timeline.addEventListener('pointermove', (event) => {
    if (dragging) seekFromPointer(event);
  });
  const stopDragging = () => { dragging = false; };
  timeline.addEventListener('pointerup', stopDragging);
  timeline.addEventListener('pointercancel', stopDragging);
  timeline.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { event.preventDefault(); stepRow(-1); }
    if (event.key === 'ArrowRight') { event.preventDefault(); stepRow(1); }
    if (event.key === 'Home') { event.preventDefault(); seekTo(minTs); }
    if (event.key === 'End') { event.preventDefault(); seekTo(maxTs); }
  });
}

function populateScenarioSelect() {
  const select = $('groupSelect');
  const special = document.createElement('option');
  special.value = SPECIAL_DEMO;
  special.textContent = '延迟声明演示 · A/B 同秒换档';
  select.appendChild(special);

  fixture.groups.forEach((group, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = `${group.id} · ${group.channels.length} 仪器 × ${group.gears.length} 档 × 9 级阶梯`;
    select.appendChild(option);
  });
  select.value = '0';
}

function renderAccuracyChips() {
  const container = $('accuracyGroups');
  container.innerHTML = fixture.groups.map((group, index) =>
    `<button class="accuracy-chip" type="button" data-index="${index}" title="${group.id}">${String(index + 1).padStart(2, '0')}</button>`
  ).join('');
  container.addEventListener('click', (event) => {
    const chip = event.target.closest('.accuracy-chip');
    if (!chip) return;
    const index = Number(chip.dataset.index);
    $('groupSelect').value = String(index);
    loadGroup(index, { autoplay: true });
  });
}

function validateAccuracyInBrowser() {
  setTimeout(() => {
    try {
      const report = evaluateAllStaircaseGroups(fixture.groups);
      const summary = $('accuracySummary');
      summary.textContent = `${report.passedGroupCount}/${report.groupCount} 组通过 · 最大误差 ${report.maxError.toFixed(4)} 单位（限 0.01）`;
      summary.style.color = report.passed ? 'var(--ok)' : 'var(--bad)';
      document.querySelectorAll('.accuracy-chip').forEach((chip, index) => {
        const result = report.results[index];
        chip.title = `${result.groupId}: max error ${result.maxError.toExponential(3)} units`;
        if (!result.passed) chip.classList.add('failed');
      });
    } catch (error) {
      $('accuracySummary').textContent = `校验失败：${error.message}`;
      $('accuracySummary').style.color = 'var(--bad)';
    }
  }, 80);
}

function attachEngineListeners(nextEngine) {
  nextEngine.addListener((event) => {
    if (event.kind === 'calibration') {
      appendCalibrationLog(event);
      updateStats();
      if (mode === 'demo') scheduler.noteCalibration(event);
      else scheduler.noteChange();
    } else if (event.kind === 'sample') {
      scheduler.noteChange();
    }
  });
}

function resetLatencyPanel() {
  latencySamples = [];
  renderLatencyStats();
  updateLatencyPill();
}

function loadGroup(index, options = {}) {
  const runId = ++demoRunId;
  cancelPlayback();
  scheduler.flushNow();
  resetLatencyPanel();

  mode = 'group';
  currentGroup = fixture.groups[index];
  currentPlan = null;
  $('groupSelect').value = String(index);
  $('calLog').innerHTML = '<div class="log-empty">正在载入阶梯流，校准分片将按协议重组…</div>';
  $('calCount').textContent = '0';

  engine = new ReplayEngine();
  attachEngineListeners(engine);
  const bytes = buildStaircaseBytes(currentGroup, { calChunkSize: 12 });
  engine.feed(bytes);

  const rows = engine.buildTimelineRows();
  baseTs = currentGroup.baseMs;
  minTs = currentGroup.baseMs;
  maxTs = rows.length ? rows[rows.length - 1].tsMs : currentGroup.baseMs;
  cursorTs = minTs;
  rowTimes = rows.map((row) => row.tsMs);
  activeRowIndex = -1;

  buildTimeline(rows);
  buildSwitchList();
  buildTable(rows);
  document.querySelectorAll('.accuracy-chip').forEach((chip, chipIndex) => {
    chip.classList.toggle('active', chipIndex === index);
  });
  updatePlaybackView({ scrollRow: true });
  updateStats();
  setStatus(`已载入 ${currentGroup.id} · ${rows.length} 个 A/B 对齐时刻`, 'idle');

  if (options.autoplay) setPlaying(true);
  return runId;
}

async function runDelayedDemo() {
  const runId = ++demoRunId;
  cancelPlayback();
  scheduler.flushNow();
  resetLatencyPanel();

  mode = 'demo';
  currentGroup = null;
  currentPlan = createDelayedSwitchPlan();
  $('groupSelect').value = SPECIAL_DEMO;
  $('calLog').innerHTML = '<div class="log-empty">等待 A/B 校准声明分片…</div>';
  $('calCount').textContent = '0';

  engine = new ReplayEngine();
  attachEngineListeners(engine);

  baseTs = currentPlan.baseMs;
  minTs = currentPlan.minTsMs;
  maxTs = currentPlan.maxTsMs;
  cursorTs = minTs;
  rowTimes = [];
  activeRowIndex = -1;
  buildTimeline([]);
  buildSwitchList();
  buildTable([]);
  document.querySelectorAll('.accuracy-chip').forEach((chip) => chip.classList.remove('active'));
  updatePlaybackView({ scrollRow: false });
  updateStats();
  setStatus('延迟声明演示进行中…', 'demo');

  for (let index = 0; index < currentPlan.steps.length; index += 1) {
    if (runId !== demoRunId) return;
    const step = currentPlan.steps[index];
    engine.feed(step.frame);

    const rows = engine.buildTimelineRows();
    rowTimes = rows.map((row) => row.tsMs);
    if (rows.length > 0) cursorTs = rows[rows.length - 1].tsMs;

    buildTimeline(rows);
    buildSwitchList();
    buildTable(rows);
    updatePlaybackView({ scrollRow: false });
    updateStats();
    setStatus(`演示 ${index + 1}/${currentPlan.steps.length}：${step.label}`, 'demo');
    await sleep(step.waitAfterMs);
  }

  if (runId !== demoRunId) return;
  await sleep(140);
  scheduler.flushNow();
  renderLatencyStats();
  updateLatencyPill();
  setStatus('演示完成：同秒换档首点已标记；声明收齐后的刻度已可见', 'running');
  const sync = engine.findSynchronizedSwitch();
  if (sync) flashSwitchAt(sync.earliestTsMs);
}

function sampleAtCursor(instrumentId) {
  if (!engine) return null;
  const state = engine.instruments.get(instrumentId);
  if (!state) return null;
  let current = null;
  for (const sample of state.samples) {
    if (sample.tsMs <= cursorTs) current = sample;
    else break;
  }
  return current;
}

function updateCards() {
  if (!engine) return;
  for (const instrumentId of [1, 2]) {
    const sample = sampleAtCursor(instrumentId);
    const card = $(`card-${instrumentId}`);
    if (!sample) {
      $(`raw-value-${instrumentId}`).textContent = '—';
      $(`gear-badge-${instrumentId}`).textContent = 'G—';
      $(`gear-text-${instrumentId}`).textContent = '—';
      $(`scale-value-${instrumentId}`).textContent = '—';
      $(`scale-unit-${instrumentId}`).textContent = '';
      $(`scale-source-${instrumentId}`).textContent = '等待数据';
      $(`cal-version-${instrumentId}`).textContent = 'v0';
      $(`card-status-${instrumentId}`).textContent = '等待回放';
      $(`card-status-${instrumentId}`).className = 'card-status';
      card.classList.remove('switch-active');
      continue;
    }

    const gear = GEARS[sample.gear] ?? { code: `G${sample.gear}`, label: `档位 ${sample.gear}`, unit: '' };
    $(`raw-value-${instrumentId}`).textContent = formatRaw(sample.raw);
    $(`gear-badge-${instrumentId}`).textContent = gear.code ?? `G${sample.gear}`;
    $(`gear-text-${instrumentId}`).textContent = gear.label ?? `档位 ${sample.gear}`;
    $(`scale-value-${instrumentId}`).textContent = formatScale(sample.calibrated);
    $(`scale-unit-${instrumentId}`).textContent = gear.unit ?? '';
    $(`cal-version-${instrumentId}`).textContent = `v${sample.calibrationVersion}`;

    const source = $(`scale-source-${instrumentId}`);
    const status = $(`card-status-${instrumentId}`);
    if (sample.scaleSource === 'declared') {
      source.textContent = `校准声明 v${sample.calibrationVersion}`;
      status.textContent = sample.switchId
        ? `换档生效首点 · ${formatStreamTime(sample.tsMs, baseTs)}`
        : '已应用收齐的校准声明';
      status.className = 'card-status hot';
      card.classList.toggle('switch-active', Boolean(sample.switchId));
    } else {
      source.textContent = '原刻度/标称（声明未收全）';
      status.textContent = sample.switchId
        ? `换档生效首点 · ${formatStreamTime(sample.tsMs, baseTs)}`
        : '已显示点保留当前刻度';
      status.className = 'card-status pending';
      card.classList.toggle('switch-active', Boolean(sample.switchId));
    }
  }
}

function timelinePercent(tsMs) {
  const span = maxTs - minTs;
  if (span <= 0) return 0;
  return clamp(((tsMs - minTs) / span) * 100, 0, 100);
}

function buildTimeline(rows) {
  const ticks = $('timelineTicks');
  const markers = $('timelineMarkers');
  ticks.innerHTML = '';
  markers.innerHTML = '';

  const addTick = (tsMs, label) => {
    const left = timelinePercent(tsMs);
    const band = document.createElement('div');
    band.className = 'tick-band';
    band.style.left = `${left}%`;
    ticks.appendChild(band);
    const text = document.createElement('span');
    text.className = 'tick-label';
    text.style.left = `${left}%`;
    text.textContent = label;
    ticks.appendChild(text);
  };

  if (currentGroup) {
    currentGroup.gears.forEach((gear, index) => {
      addTick(currentGroup.baseMs + index * 1000, `${gear.code} 起点`);
    });
  } else {
    addTick(minTs, formatStreamTime(minTs, baseTs));
    addTick(12_000, '12.000s 同秒换档');
    addTick(maxTs, formatStreamTime(maxTs, baseTs));
  }

  const grouped = new Map();
  for (const switchPoint of engine?.switches ?? []) {
    if (!grouped.has(switchPoint.tsMs)) grouped.set(switchPoint.tsMs, []);
    grouped.get(switchPoint.tsMs).push(switchPoint);
  }

  for (const [tsMs, points] of grouped) {
    const marker = document.createElement('button');
    marker.type = 'button';
    marker.className = 'switch-marker';
    marker.dataset.ts = String(tsMs);
    marker.style.left = `${timelinePercent(tsMs)}%`;
    const description = points
      .map((point) => `仪器${point.instrumentId} ${GEARS[point.fromGear]?.code ?? point.fromGear}→${GEARS[point.toGear]?.code ?? point.toGear}`)
      .join('；');
    marker.title = `${formatStreamTime(tsMs, baseTs)} · ${description}`;
    marker.setAttribute('aria-label', marker.title);
    markers.appendChild(marker);
  }
  updatePlayheadPosition();
  updateMarkerActive();
}

function updatePlayheadPosition() {
  $('playhead').style.left = `${timelinePercent(cursorTs)}%`;
  $('timeline').setAttribute('aria-valuenow', String(Math.round(timelinePercent(cursorTs))));
  $('cursorClock').textContent = formatStreamTime(cursorTs, baseTs);
}

function updateMarkerActive() {
  document.querySelectorAll('.switch-marker').forEach((marker) => {
    marker.classList.toggle('active', cursorTs >= Number(marker.dataset.ts) - 1);
  });
}

function buildSwitchList() {
  const list = $('switchList');
  const grouped = new Map();
  for (const switchPoint of engine?.switches ?? []) {
    if (!grouped.has(switchPoint.tsMs)) grouped.set(switchPoint.tsMs, []);
    grouped.get(switchPoint.tsMs).push(switchPoint);
  }
  if (grouped.size === 0) {
    list.innerHTML = '<span class="muted">暂无换档生效首点；载入阶梯流或运行演示后在此定位。</span>';
    return;
  }
  list.innerHTML = [...grouped.entries()]
    .sort(([a], [b]) => a - b)
    .map(([tsMs, points]) => {
      const instrumentIds = [...new Set(points.map((point) => point.instrumentId))].sort();
      const synchronized = instrumentIds.length >= 2;
      const detail = points
        .map((point) => `仪器${point.instrumentId} ${GEARS[point.fromGear]?.code ?? point.fromGear}→${GEARS[point.toGear]?.code ?? point.toGear}`)
        .join('；');
      return `<button class="switch-chip ${synchronized ? 'synchronized' : ''}" type="button" data-ts="${tsMs}">
        <span class="pair-dot" aria-hidden="true"></span>
        <span>${formatStreamTime(tsMs, baseTs)} · ${detail}${synchronized ? ' · 两台同秒' : ''}</span>
      </button>`;
    }).join('');
}

function buildTable(rows) {
  const body = $('rowsBody');
  if (rows.length === 0) {
    body.innerHTML = '<tr><td colspan="8" class="muted" style="text-align:center;padding:28px">等待数据帧…</td></tr>';
    $('rowCount').textContent = '0 个对齐时刻';
    activeRowIndex = -1;
    return;
  }

  body.innerHTML = rows.map((row) => {
    const a = row.samples[1];
    const b = row.samples[2];
    const switchCell = row.switches.length
      ? row.switches.map((switchPoint) => `
        <button class="switch-jump" type="button" data-ts="${row.tsMs}" data-instrument="${switchPoint.instrumentId}">
          ${GEARS[switchPoint.fromGear]?.code ?? switchPoint.fromGear}→${GEARS[switchPoint.toGear]?.code ?? switchPoint.toGear} 首点
        </button>`).join('<br>')
      : '<span class="muted">—</span>';

    const scaleCell = (sample, className) => sample
      ? `<td class="${className}">${formatScale(sample.calibrated)}${sample.scaleSource === 'nominal' ? '<div class="pending-tag">原刻度</div>' : ''}</td>`
      : '<td>—</td>';
    const gearCell = (sample, modifier) => sample
      ? `<td><span class="gear-pill ${modifier}">${GEARS[sample.gear]?.code ?? `G${sample.gear}`}</span></td>`
      : '<td>—</td>';
    const rawCell = (sample, className) => `<td class="${className}">${sample ? formatRaw(sample.raw) : '—'}</td>`;

    return `<tr data-ts="${row.tsMs}">
      <td>${formatStreamTime(row.tsMs, baseTs)}</td>
      ${rawCell(a, 'raw-a')}
      ${gearCell(a, '')}
      ${scaleCell(a, 'scale-a')}
      ${rawCell(b, 'raw-b')}
      ${gearCell(b, 'b')}
      ${scaleCell(b, 'scale-b')}
      <td>${switchCell}</td>
    </tr>`;
  }).join('');

  $('rowCount').textContent = `${rows.length} 个对齐时刻 · A/B 同时间戳并列`;
  activeRowIndex = -1;
  updateActiveRow({ force: true, scroll: false });
}

function updateActiveRow(options = {}) {
  const rows = [...$('rowsBody').querySelectorAll('tr[data-ts]')];
  if (rows.length === 0) return;
  let index = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (Number(rows[i].dataset.ts) <= cursorTs + 0.001) index = i;
    else break;
  }
  if (index === activeRowIndex && !options.force) return;
  activeRowIndex = index;
  rows.forEach((row, rowIndex) => {
    row.classList.toggle('active', rowIndex === index);
    row.classList.toggle('future', rowIndex > index);
  });
  if (index >= 0 && options.scroll) {
    rows[index].scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
}

function updatePlaybackView(options = {}) {
  updateCards();
  updatePlayheadPosition();
  updateMarkerActive();
  updateActiveRow({ force: options.force ?? false, scroll: Boolean(options.scrollRow && playing) });
}

function setPlaying(value) {
  playing = value;
  $('playPauseBtn').textContent = playing ? '暂停' : '播放';
  cancelAnimationFrame(rafId);
  if (playing) {
    lastFrameTime = performance.now();
    rafId = requestAnimationFrame(frameLoop);
  }
}

function cancelPlayback() {
  playing = false;
  $('playPauseBtn').textContent = '播放';
  cancelAnimationFrame(rafId);
}

function togglePlayback() {
  if (playing) {
    setPlaying(false);
    return;
  }
  if (cursorTs >= maxTs - 0.001) cursorTs = minTs;
  setPlaying(true);
}

function frameLoop(now) {
  if (!playing) return;
  const delta = Math.min(100, now - lastFrameTime);
  lastFrameTime = now;
  cursorTs = Math.min(maxTs, cursorTs + delta * speed);
  updatePlaybackView({ scrollRow: true });
  if (cursorTs >= maxTs) {
    setPlaying(false);
    return;
  }
  rafId = requestAnimationFrame(frameLoop);
}

function stepRow(direction) {
  cancelPlayback();
  if (rowTimes.length === 0) return;
  let currentIndex = -1;
  rowTimes.forEach((ts, index) => {
    if (ts <= cursorTs + 0.001) currentIndex = index;
  });
  const target = direction > 0
    ? Math.min(rowTimes.length - 1, currentIndex + 1)
    : Math.max(0, currentIndex - 1);
  cursorTs = rowTimes[target];
  updatePlaybackView({ force: true, scrollRow: true });
}

function seekTo(tsMs, options = {}) {
  cancelPlayback();
  cursorTs = clamp(tsMs, minTs, maxTs);
  updatePlaybackView({ force: true, scrollRow: true });
  if (options.flash) flashSwitchAt(cursorTs);
}

function locateSynchronizedSwitch() {
  if (!engine) return;
  const synchronized = engine.findSynchronizedSwitch();
  if (!synchronized) {
    setStatus('当前流中没有两台仪器同秒换档点', 'idle');
    return;
  }
  seekTo(synchronized.earliestTsMs, { flash: true });
  setStatus(
    `已定位第 ${synchronized.second} 秒同秒换档：A/B 换档生效首点 @ ${formatStreamTime(synchronized.earliestTsMs, baseTs)}`,
    'running',
  );
}

function locateInstrumentSwitch(instrumentId) {
  if (!engine) return;
  const first = engine.switches.find((point) => point.instrumentId === instrumentId);
  if (!first) {
    setStatus(`仪器 ${instrumentId} 尚未检测到换档首点`, 'idle');
    return;
  }
  seekTo(first.tsMs, { flash: true });
  setStatus(`已定位仪器 ${instrumentId} 换档生效第一个点 @ ${formatStreamTime(first.tsMs, baseTs)}`, 'running');
}

function flashSwitchAt(tsMs) {
  document.querySelectorAll('.instrument-card').forEach((card) => {
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
  });
  document.querySelectorAll(`[data-ts="${tsMs}"]`).forEach((element) => {
    element.classList.add('active');
  });
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    document.querySelectorAll('.instrument-card.flash').forEach((card) => card.classList.remove('flash'));
  }, 950);
}

function appendCalibrationLog(event) {
  const log = $('calLog');
  log.querySelector('.log-empty')?.remove();
  $('calCount').textContent = String(engine.calibrationEvents.length);
  const gear = GEARS[event.gear];
  const entry = document.createElement('div');
  entry.className = 'log-entry committed';
  entry.innerHTML = `
    <strong>
      <span>仪器 ${event.instrumentId} · ${gear?.label ?? `档位 ${event.gear}`}</span>
      <span>v${event.version}</span>
    </strong>
    <div class="meta">声明 #${event.declId} · ${event.chunkCount} 个分片收齐 · 刻度提交</div>
    <div class="meta">时间 ${formatStreamTime(event.frameTsMs ?? event.completedAt, baseTs)} · gain=${event.gain.toExponential(4)} · offset=${event.offset.toFixed(4)}</div>
  `;
  log.prepend(entry);
  while (log.children.length > 30) log.lastElementChild?.remove();
}

function renderLatencyStats() {
  const stats = summarizeLatencies(latencySamples);
  $('lat-p50').textContent = latencySamples.length ? `${stats.p50.toFixed(2)} ms` : '—';
  $('lat-p95').textContent = latencySamples.length ? `${stats.p95.toFixed(2)} ms` : '—';
  $('lat-p99').textContent = latencySamples.length ? `${stats.p99.toFixed(2)} ms` : '—';
  $('lat-max').textContent = latencySamples.length ? `${stats.max.toFixed(2)} ms` : '—';
}

function updateLatencyPill() {
  const pill = $('latencyPill');
  if (latencySamples.length === 0) {
    pill.textContent = '刻度可见 P99 —';
    pill.className = 'pill latency-unknown';
    return;
  }
  const p99 = summarizeLatencies(latencySamples).p99;
  pill.textContent = `刻度可见 P99 ${p99.toFixed(1)} ms`;
  pill.className = `pill ${p99 < 85 ? 'latency-good' : 'latency-bad'}`;
}

function updateStats() {
  if (!engine) return;
  const stats = engine.getStats();
  $('frameStats').textContent = `帧 ${stats.frames} · 样本 ${stats.samples} · 换档 ${stats.switches} · 校准 ${stats.calibrations}`;
}

function setStatus(text, kind = 'idle') {
  const element = $('streamStatus');
  element.textContent = text;
  element.className = `pill status-${kind}`;
}

function setLegacyStatus(text, kind = 'idle') {
  const element = $('legacyStatus');
  element.textContent = text;
  element.className = `pill status-${kind}`;
}

async function importLegacyCerts() {
  const button = $('legacyImportBtn');
  button.disabled = true;
  stopCadencePlayback();
  setLegacyStatus('迁读中：校准字段分页送达…', 'demo');
  try {
    if (!legacyPaper) {
      const response = await fetch('/fixtures/legacy-certs.json', { cache: 'no-store' });
      if (!response.ok) throw new Error(`无法加载旧证夹具：HTTP ${response.status}`);
      const fixtureDocument = await response.json();
      legacyPaper = fixtureDocument.certs;
    }
    await sleep(30);

    legacyEngine = new ReplayEngine();
    const startedAt = performance.now();
    const bytes = buildLegacyArchiveBytes(legacyPaper, { pageSize: 12 });
    legacyEngine.feed(bytes);
    const elapsedMs = performance.now() - startedAt;

    legacyReports = new Map(legacyPaper.map((paper) => {
      const decoded = legacyEngine.getLegacyCert(paper.certNumber);
      const report = decoded
        ? verifyLegacyCertAgainstPaper(decoded, paper)
        : { certNumber: paper.certNumber, passed: false, missing: true, maxError: Number.POSITIVE_INFINITY };
      return [paper.certNumber, report];
    }));

    renderLegacyLists();
    renderLegacySummary(elapsedMs);
    const firstSigned = legacyEngine.listSignedLegacyCerts()[0];
    if (firstSigned) selectLegacyCert(firstSigned.certNumber);
    setLegacyStatus(`已导入 ${legacyEngine.legacyCerts.size} 张 · 整箱复开 ${elapsedMs.toFixed(0)} ms`, 'running');
  } finally {
    button.disabled = false;
  }
}

function renderLegacyLists() {
  const signed = legacyEngine.listSignedLegacyCerts();
  const pending = legacyEngine.listPendingLegacyCerts();
  $('legacySignedCount').textContent = String(signed.length);
  $('legacyPendingCount').textContent = String(pending.length);
  $('legacySignedList').innerHTML = signed.map((cert) => legacyCertButtonHtml(cert)).join('');
  $('legacyPendingList').innerHTML = pending.map((cert) => legacyCertButtonHtml(cert, true)).join('');
}

function legacyCertButtonHtml(cert, pending = false) {
  const report = legacyReports.get(cert.certNumber);
  const mark = pending ? '待核' : (report?.passed ? '✓' : '✗');
  const markClass = pending ? 'verify-pending' : (report?.passed ? 'verify-ok' : 'verify-bad');
  const gearText = cert.gear === null ? '档位待核' : (GEARS[cert.gear]?.code ?? `G${cert.gear}`);
  return `<button type="button" class="legacy-cert ${pending ? 'pending' : ''}" data-cert="${cert.certNumber}">
    <span>${cert.certId} · ${cert.machineCode}</span>
    <span class="cert-gear">${gearText}</span>
    <span class="${markClass}">${mark}</span>
  </button>`;
}

function renderLegacySummary(elapsedMs) {
  const reports = [...legacyReports.values()];
  const passed = reports.filter((report) => report.passed).length;
  const maxError = reports.reduce((max, report) => Math.max(max, report.maxError ?? 0), 0);
  const reopenOk = elapsedMs < 3000;
  $('legacyReopen').innerHTML = `整箱复开 <strong class="${reopenOk ? 'ok' : 'bad'}">${elapsedMs.toFixed(1)} ms</strong> · 四核预算 &lt; 3000 ms`;
  const verifyOk = passed === reports.length;
  $('legacyVerify').innerHTML = `逐张核对 <strong class="${verifyOk ? 'ok' : 'bad'}">${passed}/${reports.length} 通过</strong> · 最大误差 ${maxError.toExponential(2)} · 限末位一格`;
}

function selectLegacyCert(certNumber) {
  stopCadencePlayback();
  legacySelected = certNumber;
  document.querySelectorAll('.legacy-cert[data-cert]').forEach((element) => {
    element.classList.toggle('active', Number(element.dataset.cert) === certNumber);
  });
  renderLegacyDetail(certNumber);
}

function formatIssuedAt(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
}

function hexDump(bytes) {
  return [...bytes].map((byte, index) =>
    `${byte.toString(16).padStart(2, '0')}${(index + 1) % 16 === 0 ? '\n' : ' '}`).join('');
}

function renderLegacyDetail(certNumber) {
  const detail = $('legacyDetail');
  const paper = legacyPaper?.find((cert) => cert.certNumber === certNumber);
  const decoded = legacyEngine?.getLegacyCert(certNumber);
  if (!paper || !decoded) {
    detail.innerHTML = '<span class="muted">未找到该证书的档案。</span>';
    return;
  }
  const report = legacyReports.get(certNumber);
  const gearText = paper.gear === null
    ? '档位不明 · 待核'
    : `${GEARS[paper.gear]?.code ?? `G${paper.gear}`} · ${GEARS[paper.gear]?.label ?? ''}`;
  const verifyText = report?.passed
    ? `通过 · 最大误差 ${report.maxError.toExponential(2)}（≤ 末位一格）`
    : '未通过';
  detail.innerHTML = `
    <dl class="legacy-fields">
      <div><dt>证号</dt><dd>${paper.certId}</dd></div>
      <div><dt>机号</dt><dd>${paper.machineCode}</dd></div>
      <div><dt>签发时间</dt><dd>${formatIssuedAt(paper.issuedAtMs)}</dd></div>
      <div><dt>签发档位</dt><dd>${gearText}</dd></div>
      <div><dt>gain（纸证）</dt><dd>${paper.gain}</dd></div>
      <div><dt>offset（纸证）</dt><dd>${paper.offset}</dd></div>
      <div><dt>原档</dt><dd>${LEGACY_RECORD_SIZE} B · ${decoded.pageCount} 页送达</dd></div>
      <div><dt>逐张核对</dt><dd class="${report?.passed ? 'verify-ok' : 'verify-bad'}">${verifyText}</dd></div>
    </dl>
    <div class="table-wrap legacy-measured-wrap">
      <table class="legacy-measured">
        <thead><tr><th>级</th><th>原始读数</th><th>实测值</th><th>节拍 ms</th></tr></thead>
        <tbody>
          ${paper.measured.map((point, index) => `
            <tr id="legacy-row-${index}">
              <td>${point.step + 1}</td>
              <td>${formatRaw(point.raw)}</td>
              <td>${point.standard}</td>
              <td>${point.cadenceMs}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>
    <details class="legacy-hex">
      <summary>签发原档 hex（${LEGACY_RECORD_SIZE} B，分页重组后留存）</summary>
      <pre>${hexDump(decoded.archiveBytes)}</pre>
    </details>
    <div class="legacy-beat-bar">
      <button id="legacyBeatBtn" class="btn tiny accent" type="button">回听检定节拍</button>
      <span id="legacyBeatStatus" class="muted">待回听 · 9 拍按签发时节律回放</span>
    </div>
  `;
  $('legacyBeatBtn').addEventListener('click', () => playLegacyCadence(certNumber));
}

function playLegacyCadence(certNumber) {
  stopCadencePlayback();
  const paper = legacyPaper?.find((cert) => cert.certNumber === certNumber);
  if (!paper) return;
  const status = $('legacyBeatStatus');
  if (!status) return;

  let audio = null;
  try {
    const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
    if (AudioContextClass) {
      audio = new AudioContextClass();
      audio.resume?.();
      cadenceAudio = audio;
    }
  } catch {
    audio = null;
  }

  const points = paper.measured;
  status.textContent = `回听检定节拍中… 0/${points.length} 拍`;
  points.forEach((point, index) => {
    cadenceTimers.push(setTimeout(() => {
      beatTick(audio, index);
      highlightLegacyRow(index);
      status.textContent = `回听检定节拍中… ${index + 1}/${points.length} 拍`;
    }, point.cadenceMs));
  });
  const lastOffset = points[points.length - 1].cadenceMs;
  cadenceTimers.push(setTimeout(() => {
    status.textContent = `回听完成 · ${points.length} 拍`;
    clearLegacyRowHighlight();
  }, lastOffset + 260));
}

function beatTick(audio, index) {
  if (!audio) return;
  try {
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    const at = audio.currentTime;
    oscillator.type = 'sine';
    oscillator.frequency.value = 660 + index * 55;
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.22, at + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.start(at);
    oscillator.stop(at + 0.18);
  } catch {
    // 无声设备上仅保留可视节拍
  }
}

function highlightLegacyRow(index) {
  clearLegacyRowHighlight();
  $('legacy-row-' + index)?.classList.add('beat-active');
}

function clearLegacyRowHighlight() {
  document.querySelectorAll('.legacy-measured tbody tr.beat-active')
    .forEach((row) => row.classList.remove('beat-active'));
}

function stopCadencePlayback() {
  cadenceTimers.forEach((timer) => clearTimeout(timer));
  cadenceTimers = [];
  if (cadenceAudio) {
    cadenceAudio.close?.().catch(() => {});
    cadenceAudio = null;
  }
  clearLegacyRowHighlight();
  const status = $('legacyBeatStatus');
  if (status && status.textContent.includes('回听检定节拍中')) {
    status.textContent = '待回听 · 9 拍按签发时节律回放';
  }
}

init().catch((error) => {
  console.error(error);
  setStatus(`初始化失败：${error.message}`, 'idle');
  $('accuracySummary').textContent = '页面初始化失败，请确认通过 npm start / HTTP 服务访问。';
});
