import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectTraeCli, findTraeCliBinary, escapeTomlString, renderManagedModels, mergeManagedModels,
  syncTraeCliModels, syncTraeCli, startTraeCliSync, magpieLibraryPath, selectLibraryMcp, renderManagedMcp,
  mergeManagedMcp, MANAGED_MODEL_START, MANAGED_MODEL_END, MANAGED_MCP_START, MANAGED_MCP_END } from '../trae-cli.mjs';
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

test('magpieLibraryPath honours an absolute XDG_CONFIG_HOME and falls back to home', () => {
  assert.equal(magpieLibraryPath({ env: {}, home: '/home/u' }), path.join('/home/u', '.config', 'magpie', 'library.json'));
  assert.equal(magpieLibraryPath({ env: { XDG_CONFIG_HOME: '/xdg' }, home: '/home/u' }),
    path.join('/xdg', 'magpie', 'library.json'));
  assert.equal(magpieLibraryPath({ env: { XDG_CONFIG_HOME: 'relative' }, home: '/home/u' }),
    path.join('/home/u', '.config', 'magpie', 'library.json'));
});

test('selectLibraryMcp keeps trae entries and skips paused, foreign and invalid names', () => {
  const library = { mcp: [
    { name: 'local', transport: 'stdio', command: 'a', agents: ['trae-local'] },
    { name: 'cli', transport: 'http', url: 'https://x', agents: ['trae-cli'] },
    { name: 'paused', transport: 'stdio', command: 'a', agents: ['trae-local'], paused: ['trae-local'] },
    { name: 'foreign', transport: 'stdio', command: 'a', agents: ['claude'] },
    { name: 'bad name', transport: 'stdio', command: 'a', agents: ['trae-local'] },
    { name: '', transport: 'stdio', command: 'a', agents: ['trae-local'] },
  ] };
  assert.deepEqual(selectLibraryMcp(library).map(entry => entry.name), ['local', 'cli']);
  assert.deepEqual(selectLibraryMcp({}), []);
});

test('syncTraeCli renders stdio and http MCP servers and skips SSE', t => {
  const f = setup(t);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [
    { name: 'fs', transport: 'stdio', command: 'npx', args: ['-y', 'server'],
      env: { API_KEY: 'k"1', 'BAD KEY': 'x' }, agents: ['trae-local'] },
    { name: 'remote', transport: 'http', url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer x' }, agents: ['trae-cli'] },
    { name: 'sse-one', transport: 'sse', url: 'https://example.com/sse', agents: ['trae-local'] },
    { name: 'paused-one', transport: 'stdio', command: 'x', agents: ['trae-local'], paused: ['trae-local'] },
    { name: 'other', transport: 'stdio', command: 'x', agents: ['claude'] },
  ] }));
  const result = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(result.state, 'synced');
  assert.equal(result.models, 2);
  assert.equal(result.mcp, 2);
  const content = fs.readFileSync(f.config, 'utf8');
  assert.ok(content.includes(MANAGED_MCP_START));
  assert.ok(content.includes(MANAGED_MCP_END));
  assert.match(content, /\[mcp_servers\.fs\]/);
  assert.match(content, /command = "npx"/);
  assert.match(content, /args = \["-y", "server"\]/);
  assert.match(content, /\[mcp_servers\.fs\.env\]/);
  assert.match(content, /API_KEY = "k\\"1"/);
  assert.match(content, /"BAD KEY" = "x"/);
  assert.match(content, /\[mcp_servers\.remote\]/);
  assert.match(content, /url = "https:\/\/example\.com\/mcp"/);
  assert.match(content, /\[mcp_servers\.remote\.http_headers\]/);
  assert.match(content, /Authorization = "Bearer x"/);
  assert.ok(!content.includes('sse-one'));
  assert.ok(!content.includes('paused-one'));
  assert.ok(!content.includes('other'));
  const status = JSON.parse(fs.readFileSync(f.paths.status, 'utf8'));
  assert.equal(status.mcp, 2);
});

test('syncTraeCli keeps user MCP entries, skips same-name servers and clears only its block on disconnect', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const user = '[mcp_servers.fs]\ncommand = "user-owned"\n';
  fs.writeFileSync(f.config, user);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [
    { name: 'fs', transport: 'stdio', command: 'magpie-fs', agents: ['trae-local'] },
    { name: 'remote', transport: 'http', url: 'https://example.com/mcp', agents: ['trae-local'] },
  ] }));
  const first = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(first.mcp, 1);
  const content = fs.readFileSync(f.config, 'utf8');
  assert.ok(content.startsWith(user));
  assert.ok(!content.includes('magpie-fs'));
  assert.match(content, /\[mcp_servers\.remote\]/);

  f.writeConnection({ version: 2, gatewayKey: '', models });
  const disconnected = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(disconnected.state, 'disconnected');
  assert.equal(disconnected.mcp, 0);
  assert.equal(fs.readFileSync(f.config, 'utf8'), user);
});

test('syncTraeCliModels leaves the MCP block untouched', t => {
  const f = setup(t);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [
    { name: 'fs', transport: 'stdio', command: 'npx', agents: ['trae-local'] },
  ] }));
  syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  const withMcp = fs.readFileSync(f.config, 'utf8');
  const result = syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  assert.equal(result.mcp, undefined);
  assert.equal(fs.readFileSync(f.config, 'utf8'), withMcp);
});

test('mergeManagedMcp rejects incomplete markers and renderManagedMcp returns empty for no servers', () => {
  assert.equal(renderManagedMcp([]), '');
  assert.equal(renderManagedMcp([{ name: 'fs', transport: 'sse', url: 'https://x' }]), '');
  assert.throws(() => mergeManagedMcp(`${MANAGED_MCP_START}\n[mcp_servers.fs]\n`, ''), /trae_cli_block_malformed/);
  assert.throws(() => mergeManagedMcp(`${MANAGED_MCP_END}\n`, ''), /trae_cli_block_malformed/);
});

test('syncTraeCli reports an invalid library as a failure without writing', t => {
  const f = setup(t);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, '{invalid');
  assert.throws(() => syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library }),
    /trae_cli_library_invalid/);
  assert.equal(fs.existsSync(f.config), false);
});

test('an inline mcp_servers table refuses the write and leaves the file alone', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const user = 'mcp_servers = { fs = { command = "user-owned" } }\n';
  fs.writeFileSync(f.config, user);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [
    { name: 'fs', transport: 'stdio', command: 'magpie-fs', agents: ['trae-local'] },
    { name: 'remote', transport: 'http', url: 'https://example.com/mcp', agents: ['trae-local'] },
  ] }));
  assert.throws(() => syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library }),
    /trae_cli_mcp_namespace_closed/);
  assert.equal(fs.readFileSync(f.config, 'utf8'), user);
  assert.equal(fs.existsSync(f.paths.status), false);
});

test('an inline mcp_servers table does not stop a sync that writes no MCP entry', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const user = 'mcp_servers = { fs = { command = "user-owned" } }\n';
  fs.writeFileSync(f.config, user);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [{ name: 'other', transport: 'stdio', command: 'x', agents: ['claude'] }] }));
  const result = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(result.state, 'synced');
  assert.equal(result.mcp, 0);
  const content = fs.readFileSync(f.config, 'utf8');
  assert.ok(content.startsWith(user));
  assert.ok(content.includes(MANAGED_MODEL_START));
  assert.ok(!content.includes('mcp_servers.'));
});

test('a server the user defined with a dotted key keeps its name', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const user = 'mcp_servers.fs.command = "user-owned"\n';
  fs.writeFileSync(f.config, user);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [
    { name: 'fs', transport: 'stdio', command: 'magpie-fs', agents: ['trae-local'] },
    { name: 'remote', transport: 'http', url: 'https://example.com/mcp', agents: ['trae-local'] },
  ] }));
  const result = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(result.mcp, 1);
  const content = fs.readFileSync(f.config, 'utf8');
  assert.ok(content.startsWith(user));
  assert.ok(!content.includes('magpie-fs'));
  assert.equal((content.match(/\[mcp_servers\.fs\]/g) || []).length, 0);
  assert.match(content, /\[mcp_servers\.remote\]/);
  const second = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(second.changed, false);
  assert.equal(fs.readFileSync(f.config, 'utf8'), content);
});

test('two library entries with one name are written once', t => {
  const f = setup(t);
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [
    { name: 'dup', transport: 'stdio', command: 'first', agents: ['trae-local'] },
    { name: 'dup', transport: 'http', url: 'https://second', agents: ['trae-local'] },
  ] }));
  const result = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(result.mcp, 1);
  const content = fs.readFileSync(f.config, 'utf8');
  assert.equal((content.match(/\[mcp_servers\.dup\]/g) || []).length, 1);
  assert.match(content, /command = "first"/);
  assert.ok(!content.includes('https://second'));
  const second = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(second.changed, false);
});

test('a duplicated managed block is refused before anything is written', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const block = renderManagedModels([models[0]]);
  const doubled = `${block}\n${block}`;
  fs.writeFileSync(f.config, doubled);
  assert.throws(() => syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status }),
    /trae_cli_block_malformed/);
  assert.equal(fs.readFileSync(f.config, 'utf8'), doubled);
});

test('a models definition this plugin cannot extend refuses the write', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  for (const user of ['[models]\nx = 1\n', 'models = { a = 1 }\n', '[models.open_ai]\nbase_url = "u"\n']) {
    fs.writeFileSync(f.config, user);
    assert.throws(() => syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status }),
      /trae_cli_models_namespace_closed/, user);
    assert.equal(fs.readFileSync(f.config, 'utf8'), user);
  }
  // An array of tables is the one shape this plugin can extend.
  const compatible = '[[models]]\nname = "user-owned"\n';
  fs.writeFileSync(f.config, compatible);
  const result = syncTraeCliModels({ config: f.config, control: f.paths.control, status: f.paths.status });
  assert.equal(result.state, 'synced');
  assert.ok(fs.readFileSync(f.config, 'utf8').startsWith(compatible));
});

test('disconnect still clears the managed blocks of a closed namespace', t => {
  const f = setup(t);
  fs.mkdirSync(path.dirname(f.config), { recursive: true });
  const user = 'mcp_servers = { fs = { command = "user-owned" } }\n';
  const library = path.join(f.root, 'library.json');
  fs.writeFileSync(library, JSON.stringify({ mcp: [{ name: 'remote', transport: 'http', url: 'https://x', agents: ['trae-local'] }] }));
  // A managed block written before the user closed the namespace by hand.
  fs.writeFileSync(f.config, `${user}${MANAGED_MODEL_START}\n[[models]]\nname = "old"\n${MANAGED_MODEL_END}\n`
    + `${MANAGED_MCP_START}\n[mcp_servers.remote]\nurl = "https://x"\n${MANAGED_MCP_END}\n`);
  f.writeConnection({ version: 2, gatewayKey: '', models });
  const result = syncTraeCli({ config: f.config, control: f.paths.control, status: f.paths.status, library });
  assert.equal(result.state, 'disconnected');
  assert.equal(result.mcp, 0);
  assert.equal(fs.readFileSync(f.config, 'utf8'), user);
});
