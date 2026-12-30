import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkWslAccess, diagnose, parseDistros, parseProbe, parseWslConfig, probeScript } from '../wsl.mjs';

const health = (body = { name: 'magpie-trae', version: '0.4.8', connected: true }) => async () => ({
  ok: true, status: 200, json: async () => body,
});

function wslExec(responses) {
  const calls = [];
  const impl = async (file, args, options) => {
    calls.push({ file, args, options });
    const key = args[0] === '-l' ? 'list' : args[3];
    const response = responses[key];
    if (!response) throw new Error(`unexpected wsl call: ${args.join(' ')}`);
    if (response instanceof Error) throw response;
    return { stdout: response, stderr: '' };
  };
  return { impl, calls };
}

const probeOutput = (overrides = {}) => {
  const values = { tool: 'curl', has_bash: '1', direct_status: '200', direct_bridge: '1',
    proxied_status: '200', proxied_bridge: '1', http_proxy: '', https_proxy: '', no_proxy: '', ...overrides };
  return Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n');
};

function home(t, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-wsl-test-'));
  if (config !== undefined) fs.writeFileSync(path.join(root, '.wslconfig'), config);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('the wslconfig reader keeps only the [wsl2] networking settings', () => {
  assert.deepEqual(parseWslConfig('[wsl2]\nnetworkingMode=mirrored\nlocalhostForwarding=true\n'),
    { networkingMode: 'mirrored', localhostForwarding: true });
  assert.deepEqual(parseWslConfig('# comment\n[wsl2]\nnetworkingMode = NAT # inline\nlocalhostForwarding=false\n[experimental]\nautoMemoryReclaim=disabled\n'),
    { networkingMode: 'nat', localhostForwarding: false });
  assert.deepEqual(parseWslConfig('[experimental]\nnetworkingMode=mirrored\n'), { networkingMode: null, localhostForwarding: null });
  assert.deepEqual(parseWslConfig(undefined), { networkingMode: null, localhostForwarding: null });
});

test('the distribution list tolerates UTF-16 output and header lines', () => {
  assert.deepEqual(parseDistros('\0U\0b\0u\0n\0t\0u\0\r\0\n\0d\0o\0c\0k\0e\0r\0\r\0\n'), ['Ubuntu', 'docker']);
  assert.deepEqual(parseDistros('  NAME   STATE   VERSION\r\n'), []);
  assert.deepEqual(parseDistros('My Distro\r\n'), ['My Distro']);
  assert.deepEqual(parseDistros('Windows Subsystem for Linux is not installed.\r\n'), []);
});

test('the probe script only accepts a port and never interpolates anything else', () => {
  const script = probeScript(3498);
  assert.match(script, /^P=3498$/m);
  assert.match(script, /U="http:\/\/127\.0\.0\.1:\$P\/health"/);
  assert.match(script, /--noproxy '\*'/);
  assert.match(script, /http_proxy=/);
  for (const bad of [0, 70000, '3498', null, undefined, 1.5, NaN]) assert.throws(() => probeScript(bad), /invalid_bridge_port/);
  assert.ok(!/3498;|3498 &&|3498\|/.test(script));
});

test('the probe output is parsed, and proxy credentials never reach the report', () => {
  const probe = parseProbe(probeOutput({ proxied_status: '502', proxied_bridge: '0',
    http_proxy: 'http://user:secret@127.0.0.1:7890', no_proxy: '192.168.*,127.*' }));
  assert.equal(probe.tool, 'curl');
  assert.deepEqual(probe.direct, { status: 200, bridge: true });
  assert.deepEqual(probe.proxied, { status: 502, bridge: false, skipped: false });
  assert.equal(probe.proxy.http, 'http://127.0.0.1:7890');
  assert.ok(!JSON.stringify(probe).includes('secret'));
  assert.equal(probe.proxy.noProxy, '192.168.*,127.*');

  const skipped = parseProbe(probeOutput({ tool: 'bash', proxied_status: 'skipped', direct_status: '000', direct_bridge: '0' }));
  assert.equal(skipped.proxied.skipped, true);
  assert.equal(skipped.proxied.status, null);
  assert.equal(skipped.direct.status, 0);
  assert.deepEqual(parseProbe('noise\n=broken\nkey=value\n'), { tool: 'none', hasBash: false,
    direct: { status: null, bridge: false }, proxied: { status: null, bridge: false, skipped: false },
    proxy: { http: '', https: '', noProxy: '' } });
});

test('every reachable and unreachable situation maps to one diagnosis', () => {
  const bridge = { ok: true }, down = { ok: false };
  const wsl = { available: true, networkingMode: 'mirrored' }, nat = { available: true, networkingMode: null };
  const direct = { direct: { status: 200, bridge: true }, proxied: { status: 200, bridge: true, skipped: false }, tool: 'curl' };
  const proxied = { direct: { status: 200, bridge: true }, proxied: { status: 502, bridge: false, skipped: false }, tool: 'curl' };
  const blocked = { direct: { status: 0, bridge: false }, proxied: { status: 0, bridge: false, skipped: false }, tool: 'curl' };
  assert.equal(diagnose({ bridge: down, wsl, probe: direct }), 'bridge_down');
  assert.equal(diagnose({ bridge, wsl: { available: false }, probe: null }), 'wsl_unavailable');
  assert.equal(diagnose({ bridge, wsl, probe: null }), 'probe_failed');
  assert.equal(diagnose({ bridge, wsl, probe: { ...direct, tool: 'none' } }), 'probe_unavailable');
  assert.equal(diagnose({ bridge, wsl, probe: direct }), 'loopback_ok');
  assert.equal(diagnose({ bridge, wsl, probe: { ...direct, proxied: { status: null, bridge: false, skipped: true } } }), 'loopback_ok');
  assert.equal(diagnose({ bridge, wsl, probe: proxied }), 'proxy_intercepts_loopback');
  assert.equal(diagnose({ bridge, wsl, probe: blocked }), 'loopback_blocked');
  assert.equal(diagnose({ bridge, wsl: nat, probe: blocked }), 'nat_loopback_unreachable');
  // A 200 that is not the bridge is never read as reachable.
  assert.equal(diagnose({ bridge, wsl, probe: { ...blocked, direct: { status: 200, bridge: false } } }), 'loopback_blocked');
});

test('a mirrored distribution that reaches the bridge directly is reported as usable', async t => {
  const root = home(t, '[wsl2]\nnetworkingMode=mirrored\n');
  const { impl, calls } = wslExec({ list: 'Ubuntu\r\n', sh: probeOutput() });
  const report = await checkWslAccess({ platform: 'win32', port: 3498, home: root, fetchImpl: health(), execFileImpl: impl });
  assert.equal(report.diagnosis, 'loopback_ok');
  assert.equal(report.ok, true);
  assert.equal(report.bridge.version, '0.4.8');
  assert.equal(report.wsl.networkingMode, 'mirrored');
  assert.equal(report.wsl.distro, 'Ubuntu');
  assert.deepEqual(calls.map(call => call.file), ['wsl.exe', 'wsl.exe']);
  assert.deepEqual(calls[0].args, ['-l', '-q']);
  assert.deepEqual(calls[1].args.slice(0, 4), ['-d', 'Ubuntu', '-e', 'sh']);
  assert.equal(calls[1].args[4], '-c');
  assert.match(calls[1].args[5], /^P=3498$/m);
  assert.equal(calls[1].options.windowsHide, true);
  // The check reads only; it leaves the home directory untouched.
  assert.deepEqual(fs.readdirSync(root), ['.wslconfig']);
  assert.match(report.guidance, /127\.0\.0\.1/);
  assert.match(report.guidanceEn, /127\.0\.0\.1/);
});

test('a proxy that takes loopback traffic is separated from a network that cannot reach it', async t => {
  const proxied = home(t, '[wsl2]\nnetworkingMode=mirrored\n');
  const proxy = wslExec({ list: 'Ubuntu\r\n', sh: probeOutput({ proxied_status: '502', proxied_bridge: '0', http_proxy: 'http://127.0.0.1:7890' }) });
  const viaProxy = await checkWslAccess({ platform: 'win32', port: 3498, home: proxied, fetchImpl: health(), execFileImpl: proxy.impl });
  assert.equal(viaProxy.diagnosis, 'proxy_intercepts_loopback');
  assert.equal(viaProxy.ok, false);
  assert.match(viaProxy.guidance, /no_proxy/);
  assert.equal(viaProxy.probe.proxy.http, 'http://127.0.0.1:7890');

  const natHome = home(t, '[wsl2]\nlocalhostForwarding=true\n');
  const nat = wslExec({ list: 'Ubuntu\r\n', sh: probeOutput({ direct_status: '000', direct_bridge: '0', proxied_status: '000', proxied_bridge: '0' }) });
  const unreachable = await checkWslAccess({ platform: 'win32', port: 3498, home: natHome, fetchImpl: health(), execFileImpl: nat.impl });
  assert.equal(unreachable.diagnosis, 'nat_loopback_unreachable');
  assert.match(unreachable.guidance, /mirrored/);
  assert.match(unreachable.guidanceEn, /mirrored/);

  const mirroredHome = home(t, '[wsl2]\nnetworkingMode=mirrored\n');
  const mirrored = wslExec({ list: 'Ubuntu\r\n', sh: probeOutput({ direct_status: '000', direct_bridge: '0', proxied_status: '000', proxied_bridge: '0' }) });
  const blocked = await checkWslAccess({ platform: 'win32', port: 3498, home: mirroredHome, fetchImpl: health(), execFileImpl: mirrored.impl });
  assert.equal(blocked.diagnosis, 'loopback_blocked');
});

test('a distribution without curl or wget falls back to bash once', async t => {
  const root = home(t);
  const { impl, calls } = wslExec({ list: 'Ubuntu\r\n',
    sh: probeOutput({ tool: 'none', direct_status: '000', direct_bridge: '0', proxied_status: 'skipped', proxied_bridge: '0' }),
    bash: probeOutput({ tool: 'bash', direct_status: '200', direct_bridge: '1', proxied_status: 'skipped', proxied_bridge: '0' }) });
  const report = await checkWslAccess({ platform: 'win32', port: 3498, home: root, fetchImpl: health(), execFileImpl: impl });
  assert.equal(report.probe.tool, 'bash');
  assert.equal(report.diagnosis, 'loopback_ok');
  assert.deepEqual(calls.map(call => call.args[3]), [undefined, 'sh', 'bash']);
});

test('a stopped bridge, a missing distribution and a failed probe are reported without guessing', async t => {
  const root = home(t);
  const down = wslExec({ list: 'Ubuntu\r\n', sh: probeOutput() });
  const bridgeDown = await checkWslAccess({ platform: 'win32', port: 3498, home: root,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, execFileImpl: down.impl });
  assert.equal(bridgeDown.diagnosis, 'bridge_down');
  assert.equal(bridgeDown.bridge.state, 'unreachable');

  const foreign = wslExec({ list: 'Ubuntu\r\n', sh: probeOutput() });
  const notBridge = await checkWslAccess({ platform: 'win32', port: 3498, home: root,
    fetchImpl: health({ name: 'something-else' }), execFileImpl: foreign.impl });
  assert.equal(notBridge.diagnosis, 'bridge_down');
  assert.equal(notBridge.bridge.state, 'not_trae_bridge');

  const empty = wslExec({ list: '' });
  const noDistro = await checkWslAccess({ platform: 'win32', port: 3498, home: root, fetchImpl: health(), execFileImpl: empty.impl });
  assert.equal(noDistro.diagnosis, 'wsl_unavailable');
  assert.deepEqual(empty.calls.length, 1);

  const broken = wslExec({ list: 'Ubuntu\r\n', sh: new Error('distribution failed to start') });
  const probeFailed = await checkWslAccess({ platform: 'win32', port: 3498, home: root, fetchImpl: health(), execFileImpl: broken.impl });
  assert.equal(probeFailed.diagnosis, 'probe_failed');

  const missingWsl = wslExec({ list: new Error('wsl.exe not found') });
  const noWsl = await checkWslAccess({ platform: 'win32', port: 3498, home: root, fetchImpl: health(), execFileImpl: missingWsl.impl });
  assert.equal(noWsl.diagnosis, 'wsl_unavailable');
});

test('the check never runs WSL on a platform that has none', async t => {
  const root = home(t);
  let called = false;
  const report = await checkWslAccess({ port: 3498, platform: 'darwin', home: root, fetchImpl: health(),
    execFileImpl: async () => { called = true; throw new Error('unexpected'); } });
  assert.equal(called, false);
  assert.equal(report.diagnosis, 'wsl_unavailable');
  assert.equal(report.probe, null);
  await assert.rejects(() => checkWslAccess({ platform: 'win32', port: 0, home: root, fetchImpl: health(), execFileImpl: async () => ({ stdout: '' }) }),
    /invalid_bridge_port/);
});
