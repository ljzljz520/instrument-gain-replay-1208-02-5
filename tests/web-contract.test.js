import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('index.html exposes every element id that app.js binds', () => {
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  const appJs = readFileSync(join(root, 'web', 'app.js'), 'utf8');
  const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  const renderedByJs = new Set(['legacyBeatBtn', 'legacyBeatStatus']);
  const referenced = new Set(
    [...appJs.matchAll(/\$\('([^']+)'\)/g)]
      .map((match) => match[1])
      .filter((id) => !id.includes('legacy-row-')),
  );
  const missing = [...referenced].filter((id) => !htmlIds.has(id) && !renderedByJs.has(id));
  assert.deepEqual(missing, [], `ids referenced in app.js but missing from index.html: ${missing}`);
});

test('legacy migration panel mounts signed and pending lists separately', () => {
  const html = readFileSync(join(root, 'web', 'index.html'), 'utf8');
  for (const id of [
    'legacyImportBtn',
    'legacyStatus',
    'legacyReopen',
    'legacyVerify',
    'legacySignedList',
    'legacySignedCount',
    'legacyPendingList',
    'legacyPendingCount',
    'legacyDetail',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }
  const signedAt = html.indexOf('id="legacySignedList"');
  const pendingAt = html.indexOf('id="legacyPendingList"');
  assert.ok(signedAt !== -1 && pendingAt !== -1 && signedAt !== pendingAt);
});
