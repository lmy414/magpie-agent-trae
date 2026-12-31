import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectTraeCli, findTraeCliBinary, escapeTomlString, renderManagedModels, mergeManagedModels,
  syncTraeCliModels, startTraeCliSync, MANAGED_MODEL_START, MANAGED_MODEL_END } from '../trae-cli.mjs';
import { createBridge } from '../bridge.mjs';
import { syncPaths } from '../state-paths.mjs';

const models = [
  { id: 'fixture/one', name: 'One', context: 128000, output: 16000, images: true, efforts: ['default', 'low', 'high'] },
  { id: 'fixture/two', name: 'Two', context: 64000, output: 8000, images: false, efforts: [] },
];

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-cli-sync-'));
  const paths = syncPaths(root);
  fs.mkdirSync(path.dirname(paths.control), { recursive: true });
  const config = path.join(root, '.trae', 'traecli.toml');
  const writeConnection = (value) => fs.writeFileSync(paths.control,
    JSON.stringify(value === undefined ? { version: 2, gatewayKey: 'fixture-key', models } : value));
  writeConnection();
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, paths, config, writeConnection };
}

test('detectTraeCli finds only a present CLI or TRAE_HOME override', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-cli-detect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { PATH: '' };
  assert.equal(detectTraeCli({ env, home: root, platform: 'linux' }), null);
  fs.mkdirSync(path.join(root, '.local', 'bin'), { recursive: true });
  const binary = path.join(root, '.local', 'bin', 'traecli');
  fs.writeFileSync(binary, '#!/bin/sh\n');
  assert.equal(findTraeCliBinary({ env, home: root, platform: 'linux' }), binary);
  const detected = detectTraeCli({ env, home: root, platform: 'linux' });
  assert.equal(detected.config, path.join(root, '.trae', 'traecli.toml'));
  assert.equal(detected.binary, binary);
  const override = path.join(root, 'custom-home');
  const explicit = detectTraeCli({ env: { ...env, TRAE_HOME: override }, home: root, platform: 'linux' });
  assert.equal(explicit.config, path.join(override, 'traecli.toml'));
});

test('first sync writes all models and repeats are idempotent', t => {
  const f = setup(t);
  const first = syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  assert.equal(first.state, 'synced');
  assert.equal(first.models, 2);
  assert.equal(first.changed, true);
  const content = fs.readFileSync(f.config, 'utf8');
  assert.ok(content.startsWith(MANAGED_MODEL_START));
  assert.ok(content.endsWith(`${MANAGED_MODEL_END}\n`));
  assert.match(content, /name = "One · Magpie"/);
  assert.match(content, /model = "fixture\/one"/);
  assert.match(content, /context_window = 128000/);
  assert.match(content, /default_reasoning_effort = "high"/);
  assert.match(content, /reasoning_effort_options = \["low", "high"\]/);
  assert.ok(!content.includes('"default"'));
  assert.match(content, /supported_mime_types = \["image\/\*"\]/);
  assert.match(content, /base_url = "http:\/\/127\.0\.0\.1:3498\/v1"/);
  assert.equal((content.match(/\[\[models\]\]/g) || []).length, 2);
  assert.equal((content.match(/\[models\.open_ai\]/g) || []).length, 2);
  const status = JSON.parse(fs.readFileSync(f.paths.status, 'utf8'));
  assert.equal(status.state, 'synced');
  assert.equal(status.models, 2);
  assert.equal(status.code, undefined);

  const mtime = fs.statSync(f.config).mtimeMs;
  const second = syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  assert.equal(second.changed, false);
  assert.equal(fs.statSync(f.config).mtimeMs, mtime);
  assert.equal(fs.readFileSync(f.config, 'utf8'), content);
});

test('model changes replace only the managed block and keep user configuration', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const user = '[[models]]\nname = "user-owned"\nmodel = "user/model"\n\n'
    + '[projects."/tmp/fixture"]\ntrust_level = "trusted"\n\n[hooks.state]\n';
  fs.writeFileSync(f.config, user);
  syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  const afterFirst = fs.readFileSync(f.config, 'utf8');
  assert.ok(afterFirst.startsWith(user));
  assert.ok(afterFirst.includes(MANAGED_MODEL_START));

  f.writeConnection({ version: 2, gatewayKey: 'fixture-key', models: [models[1], { ...models[0], name: 'Renamed' }] });
  syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  const afterUpdate = fs.readFileSync(f.config, 'utf8');
  assert.ok(afterUpdate.startsWith(user));
  assert.match(afterUpdate, /name = "Renamed · Magpie"/);
  assert.ok(afterUpdate.indexOf('fixture/two') < afterUpdate.indexOf('Renamed'));
  assert.equal((afterUpdate.match(/\[\[models\]\]/g) || []).length, 3);

  f.writeConnection({ version: 2, gatewayKey: 'fixture-key', models: [models[0]] });
  syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  const afterRemoval = fs.readFileSync(f.config, 'utf8');
  assert.ok(afterRemoval.startsWith(user));
  assert.ok(!afterRemoval.includes('fixture/two'));
  assert.match(afterRemoval, /fixture\/one/);
});

test('disconnect removes only the managed block and reports disconnected', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const user = '[[models]]\nname = "user-owned"\n';
  fs.writeFileSync(f.config, user);
  syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  f.writeConnection({ version: 2, gatewayKey: '', models });
  const result = syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  assert.equal(result.state, 'disconnected');
  assert.equal(result.models, 0);
  assert.equal(fs.readFileSync(f.config, 'utf8'), user);
  const status = JSON.parse(fs.readFileSync(f.paths.status, 'utf8'));
  assert.equal(status.state, 'disconnected');
  assert.equal(status.models, 0);

  fs.rmSync(f.paths.control);
  const missing = syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  assert.equal(missing.state, 'disconnected');
  assert.equal(fs.readFileSync(f.config, 'utf8'), user);
});

test('TOML strings escape quotes, backslashes and control characters', () => {
  assert.equal(escapeTomlString('a"b\\c'), 'a\\"b\\\\c');
  assert.equal(escapeTomlString('line\nbreak\t'), 'line\\nbreak\\t');
  assert.equal(escapeTomlString('\u0001'), '\\u0001');
  const block = renderManagedModels([{ id: 'id\"quoted', name: 'Name "x"', efforts: ['hi"gh'] }]);
  assert.match(block, /name = "Name \\"x\\" · Magpie"/);
  assert.match(block, /model = "id\\"quoted"/);
  assert.match(block, /reasoning_effort_options = \["hi\\"gh"\]/);
});

test('mergeManagedModels rejects incomplete markers before writing', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const broken = `${MANAGED_MODEL_START}\n[[models]]\nname = "broken"\n`;
  fs.writeFileSync(f.config, broken);
  assert.throws(() => syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status }),
    /trae_cli_block_malformed/);
  assert.equal(fs.readFileSync(f.config, 'utf8'), broken);
  assert.throws(() => mergeManagedModels(`${MANAGED_MODEL_END}\n`, ''), /trae_cli_block_malformed/);
});

test('startTraeCliSync publishes failure status and retries on the next tick', async t => {
  const f = setup(t);
  fs.writeFileSync(f.paths.control, '{invalid');
  const sync = startTraeCliSync({ paths: f.paths, config: f.config, interval: 20 });
  await sync.ready;
  const failed = JSON.parse(fs.readFileSync(f.paths.status, 'utf8'));
  assert.equal(failed.state, 'pending');
  assert.equal(failed.code, 'trae_cli_connection_invalid');
  assert.equal(fs.existsSync(f.config), false);

  f.writeConnection();
  let synced;
  for (let i = 0; i < 50; i++) {
    synced = JSON.parse(fs.readFileSync(f.paths.status, 'utf8'));
    if (synced.state === 'synced') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await sync.stop();
  assert.equal(synced.state, 'synced');
  assert.equal(synced.models, 2);
  assert.match(fs.readFileSync(f.config, 'utf8'), /fixture\/one/);
});

test('startTraeCliSync skips publishing while the bridge is not listening', async t => {
  const f = setup(t);
  const sync = startTraeCliSync({ paths: f.paths, config: f.config, interval: 1000, bridgeListening: () => false });
  await sync.stop();
  assert.equal(fs.existsSync(f.config), false);
  assert.equal(fs.existsSync(f.paths.status), false);
});

test('health reports the CLI sync status when cliSync is enabled', async t => {
  const f = setup(t);
  fs.writeFileSync(f.paths.control, JSON.stringify({ version: 2, baseURL: 'http://127.0.0.1:3425/v1',
    gatewayKey: 'fixture-key', models }));
  syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  const bridge = createBridge({ file: f.paths.control, port: 0, nativeSync: false, cliSync: true });
  const address = await bridge.listen();
  t.after(() => bridge.close());
  const health = await (await fetch(`http://127.0.0.1:${address.port}/health`)).json();
  assert.equal(health.sync.state, 'synced');
  assert.equal(health.sync.models, 2);
});
