import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isNewerVersion, checkForUpdates, readUpdateStatus, startUpdateChecker, findMagpieBin,
  runManualUpdate, REPO } from '../updater.mjs';

const CURRENT_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const quiet = () => {
  const log = console.log, error = console.error;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  console.error = (...args) => lines.push(args.join(' '));
  return { lines, restore: () => { console.log = log; console.error = error; } };
};

function tmp(t, prefix = 'trae-updater-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

const release = (tag = 'v0.5.0', extra = {}) => json({
  tag_name: tag,
  html_url: `https://github.com/${REPO}/releases/tag/${tag}`,
  draft: false,
  prerelease: false,
  ...extra,
}, { headers: { etag: '"fixture-etag"' } });

test('isNewerVersion compares strict releases and rejects prereleases or junk', () => {
  for (const [latest, current, expected] of [
    ['0.4.3', '0.4.2', true], ['v1.0.0', '0.99.99', true], ['1.0.1', '1.0.0', true],
    ['0.4.2', '0.4.2', false], ['0.4.1', '0.4.2', false], ['1.0.0', '1.0.1', false],
    ['2.0.0-beta.1', '1.0.0', false], ['1.0', '0.9.0', false], ['latest', '0.4.2', false],
    [undefined, '0.4.2', false], ['1.0.0', null, false],
  ]) assert.equal(isNewerVersion(latest, current), expected, `${latest} vs ${current}`);
});

test('checkForUpdates queries GitHub Releases, writes private status and reuses ETag on 304', async t => {
  const root = tmp(t), statusFile = path.join(root, 'update-status.json');
  const requests = [];
  let mode = 'publish';
  const fetchImpl = async (url, options) => {
    requests.push({ url, headers: options.headers });
    if (mode === 'draft') return release('v9.9.9', { draft: true });
    if (mode === 'prerelease') return release('v9.9.9', { prerelease: true });
    if (mode === 'not-modified') {
      assert.equal(options.headers['if-none-match'], '"fixture-etag"');
      return new Response(null, { status: 304 });
    }
    return release('v0.5.0');
  };
  for (const state of ['draft', 'prerelease']) {
    mode = state;
    const result = await checkForUpdates({ currentVersion: '0.4.2', statusFile, fetchImpl });
    assert.equal(result.available, false);
    assert.match(requests.at(-1).url, /api\.github\.com\/repos\/lmy414\/magpie-agent-trae\/releases\/latest/);
    assert.match(requests.at(-1).headers['user-agent'], /^magpie-agent-trae\/0\.4\.2$/);
  }
  mode = 'publish';
  const published = await checkForUpdates({ currentVersion: '0.4.2', statusFile, fetchImpl });
  assert.deepEqual({ ...published, checkedAt: undefined }, {
    current: '0.4.2', latest: '0.5.0', available: true, source: 'github',
    url: `https://github.com/${REPO}/releases/tag/v0.5.0`, etag: '"fixture-etag"', checkedAt: undefined,
  });
  const stored = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
  assert.equal(stored.latest, '0.5.0'); assert.equal(stored.available, true);
  assert.deepEqual(fs.readdirSync(root), ['update-status.json']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(statusFile).mode & 0o777, 0o600);
  assert.deepEqual(readUpdateStatus(statusFile), {
    current: '0.4.2', latest: '0.5.0', available: true, source: 'github',
    url: `https://github.com/${REPO}/releases/tag/v0.5.0`, checkedAt: stored.checkedAt,
  });

  mode = 'not-modified';
  const cached = await checkForUpdates({ currentVersion: '0.4.2', statusFile, fetchImpl });
  assert.equal(cached.latest, '0.5.0'); assert.equal(cached.available, true); assert.equal(cached.etag, '"fixture-etag"');
});

test('offline or rate-limited checks preserve the previous status file', async t => {
  const root = tmp(t), statusFile = path.join(root, 'update-status.json');
  const previous = JSON.stringify({ current: '0.4.2', latest: '0.4.2', available: false, source: 'github',
    url: `https://github.com/${REPO}/releases/tag/v0.4.2`, checkedAt: '2026-01-01T00:00:00.000Z' });
  fs.writeFileSync(statusFile, previous);
  const failing = async () => { throw new Error('network down'); };
  const result = await checkForUpdates({ currentVersion: '0.4.2', statusFile, fetchImpl: failing, timeoutMs: 50 });
  assert.equal(result.available, false); assert.equal(result.error, 'network down');
  assert.equal(fs.readFileSync(statusFile, 'utf8'), previous);
  const rateLimited = await checkForUpdates({ currentVersion: '0.4.2', statusFile,
    fetchImpl: async () => new Response('rate limited', { status: 403 }), timeoutMs: 50 });
  assert.equal(rateLimited.available, false); assert.equal(rateLimited.error, 'update_check_failed');
  assert.equal(fs.readFileSync(statusFile, 'utf8'), previous);
});

test('readUpdateStatus ignores missing, invalid or unsafe files without throwing', t => {
  const root = tmp(t), statusFile = path.join(root, 'update-status.json');
  assert.equal(readUpdateStatus(statusFile), null);
  for (const raw of ['{bad', '[]', '{"available":"yes"}']) {
    fs.writeFileSync(statusFile, raw);
    assert.equal(readUpdateStatus(statusFile), null);
  }
  fs.writeFileSync(statusFile, JSON.stringify({ current: '0.4.2', latest: '0.5.0', available: true,
    source: 'other', url: 'javascript:alert(1)', etag: '"secret"', extra: 'drop' }));
  assert.deepEqual(readUpdateStatus(statusFile), { current: '0.4.2', latest: '0.5.0', available: true });
});

test('the notify-only checker logs once per new latest and never installs', async t => {
  const root = tmp(t), statusFile = path.join(root, 'update-status.json');
  const seen = [];
  const cap = quiet();
  t.after(cap.restore);
  let calls = 0;
  const checker = startUpdateChecker({
    statusFile, enabled: true, initialDelayMs: 5, intervalMs: 60000,
    fetchImpl: async () => { calls++; return release('v0.5.0'); },
    onUpdate: status => seen.push(status.latest),
  });
  t.after(() => checker.stop());
  for (let i = 0; i < 40 && calls === 0; i++) await delay(5);
  await checker.checkNow();
  assert.ok(calls >= 2);
  assert.deepEqual(seen, ['0.5.0']);
  const messages = cap.lines.filter(line => line.includes('Magpie Trae plugin update available'));
  assert.equal(messages.length, 1);
  assert.ok(messages[0].includes(`v${CURRENT_VERSION} -> v0.5.0 (GitHub Release)`), messages[0]);
  assert.match(messages[0], /magpie-trae update/);
});

test('the checker can be disabled with no timers and a no-op check', async () => {
  const checker = startUpdateChecker({ enabled: false, initialDelayMs: 1, intervalMs: 1 });
  assert.equal(await checker.checkNow(), null);
  checker.stop();
});

test('findMagpieBin prefers MAGPIE_BIN then the Windows Magpie install then PATH', () => {
  assert.equal(findMagpieBin({ platform: 'win32', env: { MAGPIE_BIN: 'D:/bin/Magpie.exe' } }), 'D:/bin/Magpie.exe');
  assert.equal(findMagpieBin({ platform: 'win32', env: { LOCALAPPDATA: 'C:/Users/fixture/AppData/Local' },
    existsSync: () => true }), path.join('C:/Users/fixture/AppData/Local', 'Programs/Magpie/Magpie.exe'));
  assert.equal(findMagpieBin({ platform: 'win32', env: { LOCALAPPDATA: 'C:/Users/fixture/AppData/Local' },
    existsSync: () => false }), 'magpie');
  assert.equal(findMagpieBin({ platform: 'darwin', env: {}, existsSync: () => true }), 'magpie');
});

function updateFixture(t) {
  const root = tmp(t), statusFile = path.join(root, 'update-status.json');
  const invoke = [];
  return { root, statusFile, invoke, fetchImpl: async () => release('v0.5.0'),
    execFileSyncImpl: (bin, args, options) => { invoke.push({ bin, args, options }); return ''; } };
}

test('runManualUpdate --check reports the check without installing', async t => {
  const f = updateFixture(t);
  const result = await runManualUpdate({ checkOnly: true, currentVersion: '0.4.2', statusFile: f.statusFile,
    fetchImpl: f.fetchImpl, execFileSyncImpl: f.execFileSyncImpl });
  assert.equal(result.action, 'checked'); assert.equal(result.latest, '0.5.0'); assert.equal(f.invoke.length, 0);
});

test('runManualUpdate reports up_to_date without touching the Magpie CLI', async t => {
  const f = updateFixture(t);
  const result = await runManualUpdate({ currentVersion: '0.5.0', statusFile: f.statusFile,
    fetchImpl: f.fetchImpl, execFileSyncImpl: f.execFileSyncImpl });
  assert.equal(result.action, 'up_to_date'); assert.equal(result.available, false); assert.equal(f.invoke.length, 0);
});

test('runManualUpdate reports check errors without failing the process', async t => {
  const f = updateFixture(t);
  const result = await runManualUpdate({ currentVersion: '0.4.2', statusFile: f.statusFile,
    fetchImpl: async () => { throw new Error('offline'); }, execFileSyncImpl: f.execFileSyncImpl });
  assert.equal(result.action, 'error'); assert.equal(result.error, 'offline'); assert.equal(f.invoke.length, 0);
});

test('runManualUpdate delegates GitHub Release tag installs to magpie plugin add', async t => {
  const f = updateFixture(t);
  const updated = await runManualUpdate({ currentVersion: '0.4.2', statusFile: f.statusFile,
    fetchImpl: f.fetchImpl, execFileSyncImpl: f.execFileSyncImpl, magpieBin: 'magpie' });
  assert.equal(updated.action, 'updated');
  assert.equal(updated.spec, `github:${REPO}#v0.5.0`);
  assert.equal(updated.magpieBin, 'magpie');
  assert.deepEqual(f.invoke[0].args, ['plugin', 'add', `github:${REPO}#v0.5.0`]);
  assert.equal(f.invoke[0].options.windowsHide, true);
  assert.equal(f.invoke[0].options.timeout, 120000);
  assert.equal(f.invoke[0].options.encoding, 'utf8');
});

test('runManualUpdate reports a missing Magpie CLI instead of crashing', async t => {
  const f = updateFixture(t);
  const result = await runManualUpdate({ currentVersion: '0.4.2', statusFile: f.statusFile, fetchImpl: f.fetchImpl,
    magpieBin: 'C:/missing/Magpie.exe', execFileSyncImpl: () => { const error = new Error('spawnSync ENOENT'); error.code = 'ENOENT'; throw error; } });
  assert.equal(result.action, 'failed');
  assert.equal(result.spec, `github:${REPO}#v0.5.0`);
  assert.equal(result.error, 'spawnSync ENOENT');
  assert.equal(result.hint, `magpie plugin add "github:${REPO}#v0.5.0"`);
  assert.equal(result.latest, '0.5.0');
});
