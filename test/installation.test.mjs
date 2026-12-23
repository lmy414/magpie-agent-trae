import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installation, isEvergreenVersion } from '../installation.mjs';
import { resolveTraeLayout } from '../trae-paths.mjs';

function fixture(t, prefix = 'trae-layout-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const setVersion = (directory, product) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'product.json'), JSON.stringify(product));
  };
  return { root, setVersion };
}

test('selects the verified channel for whitelisted Windows versions at any absolute path', t => {
  const { root, setVersion } = fixture(t);
  const app = path.join(root, 'Programs/Trae CN/resources/app');
  const win = { platform: 'win32', env: { LOCALAPPDATA: root }, queryRegistry: () => '' };
  for (const version of ['3.4.18', '3.4.20', '3.4.24', '3.4.25', '3.4.28', '3.4.33', '3.4.37', '3.4.38', '3.4.42']) {
    setVersion(app, { appVersion: version });
    assert.deepEqual(installation(win), { platform: 'win32', mode: 'native', trust: 'verified', app, version });
  }
  setVersion(app, { appVersion: '3.4.20' });
  const alternate = { ...win, env: {}, queryRegistry: args => {
    assert.equal(args[2], '/ve');
    return `    (Default)    REG_SZ    ${path.resolve(app, '../..', 'Trae CN.exe')}`;
  } };
  assert.deepEqual(installation(alternate), { platform: 'win32', mode: 'native', trust: 'verified', app, version: '3.4.20' });
  assert.equal(installation({ ...alternate, env: { TRAE_APP: path.join(root, 'missing') } }).app, undefined);
  assert.deepEqual(installation({ ...alternate, env: { TRAE_APP: app } }),
    { platform: 'win32', mode: 'native', trust: 'verified', app, version: '3.4.20' });
  assert.deepEqual(installation({ ...alternate, platform: 'linux', env: { TRAE_APP: app } }),
    { platform: 'linux', mode: 'manual', app, version: '3.4.20' });
});

test('Windows admits any 3.4.x build on the evergreen channel unless the strict guard is on', t => {
  const { root, setVersion } = fixture(t);
  const app = path.join(root, 'Programs/Trae CN/resources/app');
  const win = { platform: 'win32', env: { LOCALAPPDATA: root }, queryRegistry: () => '' };
  for (const version of ['3.4.26', '3.4.27', '3.4.29', '3.4.34', '3.4.100']) {
    setVersion(app, { appVersion: version });
    assert.deepEqual(installation(win), { platform: 'win32', mode: 'native', trust: 'evergreen', app, version });
    assert.deepEqual(installation({ ...win, strictBuildGuard: true }),
      { platform: 'win32', mode: 'manual', app, version });
  }
  for (const version of ['3.4.26', '3.4.29']) {
    const guarded = { ...win, env: { ...win.env, MAGPIE_TRAE_STRICT_BUILD_GUARD: '1' } };
    setVersion(app, { appVersion: version });
    assert.deepEqual(installation(guarded), { platform: 'win32', mode: 'manual', app, version });
  }
  for (const version of ['4.0.0', '3.5.0', '3.4', '3.4.x', '3.4.26-beta.1']) {
    setVersion(app, { appVersion: version });
    assert.deepEqual(installation(win), { platform: 'win32', mode: 'manual', app, version });
  }
  setVersion(app, { appVersion: '3.4.26' });
  assert.deepEqual(installation({ ...win, strictBuildGuard: false }),
    { platform: 'win32', mode: 'native', trust: 'evergreen', app, version: '3.4.26' });
});

test('a non trae-cn product or a missing version never reaches the native channel', t => {
  const { root, setVersion } = fixture(t);
  const app = path.join(root, 'Programs/Trae CN/resources/app');
  const win = { platform: 'win32', env: { LOCALAPPDATA: root }, queryRegistry: () => '' };
  setVersion(app, { appVersion: '3.4.26', applicationName: 'code-oss' });
  assert.deepEqual(installation(win), { platform: 'win32', mode: 'manual', app, version: '3.4.26' });
  setVersion(app, { appVersion: '3.4.33', applicationName: 'trae' });
  assert.deepEqual(installation(win), { platform: 'win32', mode: 'manual', app, version: '3.4.33' });
  setVersion(app, { appVersion: '3.4.26', applicationName: 'trae-cn' });
  assert.deepEqual(installation(win), { platform: 'win32', mode: 'native', trust: 'evergreen', app, version: '3.4.26' });
  for (const product of [{}, { appVersion: '' }, { appVersion: 3.426 }, { appVersion: null }]) {
    setVersion(app, product);
    assert.equal(installation(win).app, undefined);
  }
});

test('finds a Windows install registered outside the standard path', t => {
  const { root, setVersion } = fixture(t, 'trae-custom-');
  const location = path.join(root, 'Apps', 'Editor');
  const custom = path.join(location, 'resources/app');
  const branch = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
  const key = `HKEY_CURRENT_USER\\${branch}\\test-installer`;
  const win = { platform: 'win32', env: { LOCALAPPDATA: path.join(root, 'empty') } };
  const discover = valueName => installation({ ...win, queryRegistry(args) {
    if (args[2] === '/ve') return '';
    if (args[2] === '/s') {
      assert.deepEqual(args, ['query', `HKCU\\${branch}`, '/s', '/f', 'TRAE CN', '/d']);
      return `\r\n${key}\r\n    DisplayName    REG_SZ    TRAE CN (User)\r\n\r\nEnd of search: 1 match(es) found.\r\n`;
    }
    assert.deepEqual(args, ['query', key]);
    return `\r\n${key}\r\n    ${valueName}    REG_SZ    ${location}${path.sep}\r\n`;
  } });
  setVersion(custom, { appVersion: '3.4.25' });
  assert.deepEqual(discover('InstallLocation'), { platform: 'win32', mode: 'native', trust: 'verified', app: custom, version: '3.4.25' });
  assert.deepEqual(discover('Inno Setup: App Path'), { platform: 'win32', mode: 'native', trust: 'verified', app: custom, version: '3.4.25' });
  setVersion(custom, { appVersion: '3.4.28' });
  assert.deepEqual(discover('InstallLocation'), { platform: 'win32', mode: 'native', trust: 'verified', app: custom, version: '3.4.28' });
  assert.deepEqual(discover('Inno Setup: App Path'), { platform: 'win32', mode: 'native', trust: 'verified', app: custom, version: '3.4.28' });
  setVersion(custom, { appVersion: '3.4.29' });
  assert.deepEqual(discover('InstallLocation'), { platform: 'win32', mode: 'native', trust: 'evergreen', app: custom, version: '3.4.29' });
  setVersion(custom, { appVersion: '3.4.33', applicationName: 'trae-cn' });
  assert.deepEqual(discover('InstallLocation'), { platform: 'win32', mode: 'native', trust: 'verified', app: custom, version: '3.4.33' });
  setVersion(custom, { appVersion: '4.1.0' });
  assert.deepEqual(discover('InstallLocation'), { platform: 'win32', mode: 'manual', app: custom, version: '4.1.0' });
});

test('macOS requires a standard install for both the verified and evergreen channels', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-mac-layout-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const mac = { platform: 'darwin', env: {}, home };
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const setVersion = (directory, version) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'product.json'), JSON.stringify({ appVersion: version, applicationName: 'trae-cn' }));
  };
  setVersion(app, '3.4.20');
  const native = { platform: 'darwin', mode: 'native', trust: 'verified', app, version: '3.4.20' };
  assert.deepEqual(installation(mac), native);
  assert.deepEqual(installation({ ...mac, env: { TRAE_APP: app } }), native);

  for (const name of ['TRAE_APP', 'TRAE_CN_APP_ROOT']) {
    const value = process.env[name];
    delete process.env[name];
    t.after(() => { if (value !== undefined) process.env[name] = value; });
  }
  const layout = resolveTraeLayout({ platform: 'darwin', home });
  assert.equal(layout.app, app);
  assert.equal(layout.deviceType, 'mac');
  assert.equal(layout.sessionFile, path.join(home, 'Library/Application Support/Trae CN/User/globalStorage/storage.json'));
  assert.equal(layout.harness, path.join(app, 'modules/ai-agent/libharness.dylib'));
  assert.equal(layout.legacy, path.join(app, 'modules/ai-agent/libai_agent.dylib'));

  for (const version of ['3.4.28', '3.4.32', '3.4.38']) {
    setVersion(app, version);
    const expected = { platform: 'darwin', mode: 'native', trust: 'verified', app, version };
    assert.deepEqual(installation({ ...mac, strictBuildGuard: true }), expected);
    assert.deepEqual(installation(mac), expected);
  }
  for (const version of ['3.4.24', '3.4.25', '3.4.33']) {
    setVersion(app, version);
    assert.deepEqual(installation(mac), { platform: 'darwin', mode: 'native', trust: 'evergreen', app, version });
    assert.deepEqual(installation({ ...mac, strictBuildGuard: true }), { platform: 'darwin', mode: 'manual', app, version });
  }
  setVersion(app, '4.0.0');
  assert.deepEqual(installation(mac), { platform: 'darwin', mode: 'manual', app, version: '4.0.0' });

  const moved = path.join(home, 'Moved/Trae CN.app/Contents/Resources/app');
  for (const version of ['3.4.20', '3.4.26', '3.4.32']) {
    setVersion(moved, version);
    assert.deepEqual(installation({ ...mac, env: { TRAE_APP: moved } }), { platform: 'darwin', mode: 'manual', app: moved, version });
  }
});

test('an explicit Windows app path can be used without a standard local directory', t => {
  const { root } = fixture(t);
  const app = path.join(root, 'Custom Trae CN/resources/app');
  const layout = resolveTraeLayout({ platform: 'win32', app, home: root });
  assert.equal(layout.app, app);
  assert.equal(layout.harness, path.join(app, 'modules/ai-agent/harness.dll'));
  assert.equal(layout.legacy, path.join(app, 'modules/ai-agent/ai_agent.dll'));
  assert.throws(() => resolveTraeLayout({ platform: 'win32', home: root }), /trae_installation_unavailable/);
});

test('isEvergreenVersion accepts exactly the 3.4 patch series', () => {
  for (const version of ['3.4.0', '3.4.26', '3.4.280']) assert.equal(isEvergreenVersion(version), true);
  for (const version of ['3.4', '3.5.1', '3.4.26-darwin', '3.4.26.1', 'v3.4.26', '', null, undefined]) {
    assert.equal(isEvergreenVersion(version), false, String(version));
  }
});

test('an explicit strictBuildGuard option overrides the environment default', t => {
  const { root, setVersion } = fixture(t, 'trae-strict-option-');
  const app = path.join(root, 'Programs/Trae CN/resources/app');
  setVersion(app, { appVersion: '3.4.26', applicationName: 'trae-cn' });
  const guardedEnv = { LOCALAPPDATA: root, MAGPIE_TRAE_STRICT_BUILD_GUARD: '1' };
  const openEnv = { LOCALAPPDATA: root };
  // Environment turns strict on; an explicit false still opens the evergreen channel.
  assert.deepEqual(installation({ platform: 'win32', env: guardedEnv, queryRegistry: () => '', strictBuildGuard: false }),
    { platform: 'win32', mode: 'native', trust: 'evergreen', app, version: '3.4.26' });
  assert.deepEqual(installation({ platform: 'win32', env: guardedEnv, queryRegistry: () => '' }),
    { platform: 'win32', mode: 'manual', app, version: '3.4.26' });
  // An explicit true keeps it closed even without the environment variable.
  assert.deepEqual(installation({ platform: 'win32', env: openEnv, queryRegistry: () => '', strictBuildGuard: true }),
    { platform: 'win32', mode: 'manual', app, version: '3.4.26' });
  assert.deepEqual(installation({ platform: 'win32', env: openEnv, queryRegistry: () => '' }),
    { platform: 'win32', mode: 'native', trust: 'evergreen', app, version: '3.4.26' });
  // The environment never re-admits a whitelisted build as evergreen.
  setVersion(app, { appVersion: '3.4.28', applicationName: 'trae-cn' });
  assert.deepEqual(installation({ platform: 'win32', env: guardedEnv, queryRegistry: () => '' }),
    { platform: 'win32', mode: 'native', trust: 'verified', app, version: '3.4.28' });
});
