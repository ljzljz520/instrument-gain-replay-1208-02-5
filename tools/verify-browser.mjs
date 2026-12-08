import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { LEGACY_CERT_COUNT, LEGACY_PENDING_CERT_NUMBERS } from '../src/legacy-certs.js';

const EXPECTED_SIGNED = LEGACY_CERT_COUNT - LEGACY_PENDING_CERT_NUMBERS.length;
const EXPECTED_PENDING = LEGACY_PENDING_CERT_NUMBERS.length;

const require = createRequire(import.meta.url);
const playwrightPath = process.env.PLAYWRIGHT_PATH ?? '/tmp/gain-ui-check/node_modules/playwright';
const { chromium } = require(playwrightPath);

const baseUrl = process.env.BASE_URL ?? 'http://127.0.0.1:4173';
const screenshotPath = process.env.SCREENSHOT_PATH ?? '/tmp/gain-replay-ui.png';
const resultPath = process.env.RESULT_PATH ?? '/tmp/gain-replay-browser-result.json';

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});
const page = await browser.newPage({ viewport: { width: 1680, height: 1280 } });
const consoleErrors = [];
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text());
});
page.on('pageerror', (error) => consoleErrors.push(error.stack ?? error.message));

const readState = () => page.evaluate(() => ({
  status: document.getElementById('streamStatus')?.textContent ?? '',
  summary: document.getElementById('accuracySummary')?.textContent ?? '',
  rowCount: document.querySelectorAll('#rowsBody tr[data-ts]').length,
  accuracyChips: document.querySelectorAll('.accuracy-chip').length,
  failedChips: document.querySelectorAll('.accuracy-chip.failed').length,
  switchChips: document.querySelectorAll('#switchList .switch-chip').length,
  synchronizedChips: document.querySelectorAll('#switchList .switch-chip.synchronized').length,
  timelineMarkers: document.querySelectorAll('.switch-marker').length,
  calLogEntries: document.querySelectorAll('#calLog .log-entry').length,
  cardA: {
    raw: document.getElementById('raw-value-1')?.textContent ?? '',
    gearBadge: document.getElementById('gear-badge-1')?.textContent ?? '',
    gearText: document.getElementById('gear-text-1')?.textContent ?? '',
    scale: document.getElementById('scale-value-1')?.textContent ?? '',
    source: document.getElementById('scale-source-1')?.textContent ?? '',
    version: document.getElementById('cal-version-1')?.textContent ?? '',
    status: document.getElementById('card-status-1')?.textContent ?? '',
  },
  cardB: {
    raw: document.getElementById('raw-value-2')?.textContent ?? '',
    gearBadge: document.getElementById('gear-badge-2')?.textContent ?? '',
    gearText: document.getElementById('gear-text-2')?.textContent ?? '',
    scale: document.getElementById('scale-value-2')?.textContent ?? '',
    source: document.getElementById('scale-source-2')?.textContent ?? '',
    version: document.getElementById('cal-version-2')?.textContent ?? '',
    status: document.getElementById('card-status-2')?.textContent ?? '',
  },
  clock: document.getElementById('cursorClock')?.textContent ?? '',
  playButton: document.getElementById('playPauseBtn')?.textContent ?? '',
  latencyPill: document.getElementById('latencyPill')?.textContent ?? '',
  latency: {
    p50: document.getElementById('lat-p50')?.textContent ?? '',
    p95: document.getElementById('lat-p95')?.textContent ?? '',
    p99: document.getElementById('lat-p99')?.textContent ?? '',
    max: document.getElementById('lat-max')?.textContent ?? '',
  },
  stats: document.getElementById('frameStats')?.textContent ?? '',
  soakClass: document.getElementById('soakReport')?.className ?? '',
  soakText: document.getElementById('soakReport')?.textContent ?? '',
}));

let result;
try {
  await page.goto(`${baseUrl}/`, { waitUntil: 'networkidle', timeout: 30_000 });
  await page.waitForFunction(
    () => document.getElementById('accuracySummary')?.textContent.includes('25/25'),
    null,
    { timeout: 20_000 },
  );
  await page.waitForFunction(
    () => document.querySelectorAll('#rowsBody tr[data-ts]').length === 36,
    null,
    { timeout: 10_000 },
  );
  await page.waitForFunction(
    () => document.getElementById('gear-badge-1')?.textContent === 'G3'
      && document.getElementById('gear-badge-2')?.textContent === 'G3',
    null,
    { timeout: 12_000 },
  );
  await page.waitForTimeout(500);
  await page.waitForFunction(
    () => document.getElementById('soakReport')?.classList.contains('pass') === true,
    null,
    { timeout: 10_000 },
  );
  const groupState = await readState();

  await page.click('#locateSwitchBtn');
  await page.waitForTimeout(350);
  const locatedState = await readState();
  const activeSwitchChip = await page.evaluate(() =>
    document.querySelector('#switchList .switch-chip.active')?.textContent?.trim() ?? '');

  await page.locator('#timelineMarkers .switch-marker').nth(1).click();
  await page.waitForTimeout(250);
  const markerState = await readState();

  await page.click('#liveDemoBtn');
  await page.waitForFunction(
    () => document.getElementById('streamStatus')?.textContent.includes('演示完成'),
    null,
    { timeout: 20_000 },
  );
  await page.waitForTimeout(500);
  const demoState = await readState();

  await page.click('#legacyImportBtn');
  await page.waitForFunction(
    () => document.getElementById('legacyStatus')?.textContent.includes('已导入'),
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    (expected) => document.querySelectorAll('#legacySignedList .legacy-cert').length === expected.signed
      && document.querySelectorAll('#legacyPendingList .legacy-cert').length === expected.pending,
    { signed: EXPECTED_SIGNED, pending: EXPECTED_PENDING },
    { timeout: 10_000 },
  );
  const legacyState = await page.evaluate(() => ({
    signed: [...document.querySelectorAll('#legacySignedList .legacy-cert')].map((el) => el.dataset.cert),
    pending: [...document.querySelectorAll('#legacyPendingList .legacy-cert')].map((el) => el.dataset.cert),
    reopen: document.getElementById('legacyReopen')?.textContent ?? '',
    verify: document.getElementById('legacyVerify')?.textContent ?? '',
    status: document.getElementById('legacyStatus')?.textContent ?? '',
  }));

  await page.locator('#legacySignedList .legacy-cert').first().click();
  await page.waitForTimeout(250);
  const legacyDetailText = await page.evaluate(() =>
    document.getElementById('legacyDetail')?.textContent ?? '');

  await page.click('#legacyBeatBtn');
  await page.waitForFunction(
    () => document.getElementById('legacyBeatStatus')?.textContent.includes('回听完成'),
    null,
    { timeout: 10_000 },
  );
  const legacyBeatText = await page.evaluate(() =>
    document.getElementById('legacyBeatStatus')?.textContent ?? '');

  const reopenMs = Number(/([\d.]+)\s*ms/.exec(legacyState.reopen)?.[1] ?? Number.NaN);

  await page.screenshot({ path: screenshotPath, fullPage: true });

  const checks = {
    noConsoleErrors: consoleErrors.length === 0,
    accuracy25Passed: groupState.summary.includes('25/25') && groupState.failedChips === 0,
    groupRows36: groupState.rowCount === 36,
    groupSwitchChips3: groupState.switchChips === 3,
    groupTimelineMarkers3: groupState.timelineMarkers === 3,
    cardsShowFinalGear: groupState.cardA.gearBadge === 'G3' && groupState.cardB.gearBadge === 'G3',
    cardsHaveScales: Number.isFinite(Number(groupState.cardA.scale)) && Number.isFinite(Number(groupState.cardB.scale)),
    locateClockFirstSwitch: locatedState.clock === '00:01.000',
    locateActiveChip: activeSwitchChip.includes('两台同秒'),
    soakReportPassedInPage: groupState.soakClass.includes('pass')
      && groupState.soakText.includes('28.71')
      && groupState.soakText.includes('62.92'),
    timelineMarkerClickExactSecondSwitch: markerState.clock === '00:02.000',
    demoCompleted: demoState.status.includes('演示完成'),
    demoRows7: demoState.rowCount === 7,
    demoSynchronizedChip: demoState.synchronizedChips === 1,
    demoCalLogs2: demoState.calLogEntries === 2,
    demoLatencyVisible: demoState.latency.p99 !== '—',
    legacyImported: legacyState.status.includes('已导入')
      && legacyState.signed.length === EXPECTED_SIGNED
      && legacyState.pending.length === EXPECTED_PENDING,
    legacyPendingDisjoint: !legacyState.pending.some((id) => legacyState.signed.includes(id)),
    legacyVerifyAllPass: legacyState.verify.includes(`${LEGACY_CERT_COUNT}/${LEGACY_CERT_COUNT}`),
    legacyReopenUnder3s: Number.isFinite(reopenMs) && reopenMs < 3000,
    legacyDetailShowsArchive: legacyDetailText.includes('签发档位')
      && legacyDetailText.includes('LC-')
      && legacyDetailText.includes('页送达'),
    legacyBeatCompleted: legacyBeatText.includes('回听完成'),
  };

  result = {
    ok: Object.values(checks).every(Boolean),
    checks,
    consoleErrors,
    groupState,
    locatedState: { clock: locatedState.clock, latencyPill: locatedState.latencyPill },
    markerState: { clock: markerState.clock },
    activeSwitchChip,
    demoState,
    legacyState: { ...legacyState, reopenMs },
    legacyBeatText,
    screenshotPath,
  };
} catch (error) {
  result = {
    ok: false,
    fatal: error.stack ?? error.message,
    consoleErrors,
    state: await readState().catch(() => null),
    screenshotPath,
  };
  await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
} finally {
  writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  await browser.close();
}

console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
