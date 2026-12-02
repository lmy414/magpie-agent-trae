import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('..', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

function run(t, args, env = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statusFile = path.join(root, '.config/magpie-trae/update-status.json');
  fs.mkdirSync(path.dirname(statusFile), { recursive: true });
  fs.writeFileSync(statusFile, JSON.stringify({ current: VERSION, latest: VERSION, available: false, source: 'github',
    url: `https://github.com/lmy414/magpie-agent-trae/releases/tag/v${VERSION}`, checkedAt: '2026-01-01T00:00:00.000Z' }));
  return exec(process.execPath, [path.join(repo, 'cli.mjs'), ...args], {
    cwd: repo, windowsHide: true, timeout: 30000,
    env: { ...process.env, HOME: root, USERPROFILE: root, MAGPIE_TRAE_NO_UPDATE_CHECK: '1', ...env },
  }).then(result => ({ ...result, root }), error => ({ error, stderr: error.stderr, stdout: error.stdout, root }));
}

test('the CLI exposes update in its usage string', async t => {
  const { stdout, stderr, error } = await run(t, ['unknown-command']);
  assert.ok(error, 'non-zero exit for an unknown command');
  assert.match(String(stderr), /magpie-trae status\|models\|setup\|update\|serve\|restore-client/);
  assert.equal(String(stdout).trim(), '');
});

test('update --check prints one JSON object and keeps the exit code consistent', async t => {
  const { stdout, error } = await run(t, ['update', '--check']);
  const result = JSON.parse(stdout);
  assert.ok(['checked', 'error'].includes(result.action), result.action);
  assert.equal(result.current, VERSION);
  if (result.action === 'error') assert.ok(error, 'an error action sets a non-zero exit code');
  else assert.equal(error, undefined);
});

test('update rejects unknown flags without running a check', async t => {
  const { stderr, error } = await run(t, ['update', '--source=ftp']);
  assert.ok(error);
  assert.match(String(stderr), /Usage: magpie-trae update \[--check\]/);
});

test('setup reports the trust channel and the update commands', async t => {
  const { stdout, error } = await run(t, ['setup']);
  assert.equal(error, undefined);
  assert.match(stdout, /默认模式 manual|默认模式 native/);
  assert.match(stdout, /magpie-trae update/);
  assert.match(stdout, /sk-magpie-trae-local-/);
});

test('an unusable Magpie CLI never turns a check into an unhandled crash', async t => {
  const { stdout, error } = await run(t, ['update', '--check'], {
    MAGPIE_BIN: process.platform === 'win32' ? 'C:/missing/Magpie.exe' : '/missing/magpie',
  });
  const result = JSON.parse(stdout);
  assert.ok(['checked', 'error'].includes(result.action));
  assert.doesNotMatch(String(stdout), /UnhandledPromiseRejection|ERR_UNHANDLED/);
  if (result.action === 'error') assert.ok(error);
});
