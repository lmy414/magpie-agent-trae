import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const WINDOWS_VERSIONS = ['3.4.18', '3.4.20', '3.4.24', '3.4.25', '3.4.28', '3.4.33', '3.4.37', '3.4.38', '3.4.42'];
const MAC_VERSIONS = ['3.4.20', '3.4.28', '3.4.32', '3.4.38'];

function regOutput(args) {
  try {
    return execFileSync('reg.exe', args, {
      encoding: 'utf8', windowsHide: true, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch { return ''; }
}

// Read only installation metadata. The sync process verifies the DLL hashes.
function* registryCandidates(query) {
  for (const hive of ['HKCU', 'HKLM']) {
    const key = `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Trae CN.exe`;
    const exe = query(['query', key, '/ve']).match(/REG_SZ\s+"?([^"\r\n]+?\.exe)"?\s*$/im)?.[1];
    if (exe && path.isAbsolute(exe)) yield path.join(path.dirname(exe), 'resources/app');
  }

  for (const hive of ['HKCU', 'HKLM']) {
    for (const base of [
      'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    ]) {
      // Search results only contain matching values. Read the matched key
      // separately for paths that need not contain the product name.
      const output = query(['query', `${hive}\\${base}`, '/s', '/f', 'TRAE CN', '/d']);
      for (const block of output.split(/\r?\n(?=HKEY_)/)) {
        const key = block.match(/^HKEY_[^\r\n]+/m)?.[0];
        if (!key || !/^[ \t]+DisplayName[ \t]+REG_\w+[ \t]+TRAE CN(?:[ \t]+\([^\r\n]+\))?[ \t]*$/im.test(block)) continue;
        const values = query(['query', key]);
        for (const [, value] of values.matchAll(/^[ \t]+(?:InstallLocation|Inno Setup: App Path)[ \t]+REG_\w+[ \t]+([^\r\n]+)$/gim)) {
          const root = value.trim().replace(/^"|"$/g, '');
          if (path.isAbsolute(root)) yield /resources[\\/]app$/i.test(root) ? root : path.join(root, 'resources/app');
        }
      }
    }
  }
}

export function isEvergreenVersion(version) {
  return typeof version === 'string' && /^3\.4\.\d+$/.test(version);
}

export function installation({ platform = process.platform, env = process.env, home = os.homedir(),
  queryRegistry = regOutput, strictBuildGuard = env.MAGPIE_TRAE_STRICT_BUILD_GUARD === '1' } = {}) {
  const manual = { mode: 'manual', platform };
  const standard = platform === 'win32' && env.LOCALAPPDATA
    ? path.resolve(env.LOCALAPPDATA, 'Programs/Trae CN/resources/app') : undefined;
  const macCandidates = [
    path.join(home, 'Applications/Trae CN.app/Contents/Resources/app'),
    '/Applications/Trae CN.app/Contents/Resources/app',
  ];
  const candidates = platform === 'darwin'
    ? macCandidates
    : [standard, env.ProgramFiles && path.join(env.ProgramFiles, 'Trae CN/resources/app')];
  function inspect(app) {
    if (!app || !path.isAbsolute(app)) return;
    try {
      const product = JSON.parse(fs.readFileSync(path.join(app, 'product.json'), 'utf8'));
      const { appVersion, applicationName } = product || {};
      if (typeof appVersion !== 'string' || !appVersion) return;
      const resolved = path.resolve(app);
      const foreignClient = applicationName !== undefined && applicationName !== 'trae-cn';
      const isStandardMac = macCandidates.some(candidate => path.relative(candidate, app) === '');
      const inWhitelist = !foreignClient && (platform === 'win32'
        ? WINDOWS_VERSIONS.includes(appVersion)
        : platform === 'darwin' && isStandardMac && MAC_VERSIONS.includes(appVersion));
      const evergreen = !foreignClient && !inWhitelist && !strictBuildGuard && isEvergreenVersion(appVersion) &&
        (platform === 'win32' || (platform === 'darwin' && isStandardMac));
      if (inWhitelist) return { platform, mode: 'native', trust: 'verified', app: resolved, version: appVersion };
      if (evergreen) return { platform, mode: 'native', trust: 'evergreen', app: resolved, version: appVersion };
      return { platform, mode: 'manual', app: resolved, version: appVersion };
    } catch { /* An installation may have been moved or removed. */ }
  }
  const override = env.TRAE_APP || (platform === 'darwin' && env.TRAE_CN_APP_ROOT);
  if (override) return inspect(override) ?? manual;
  for (const candidate of candidates) {
    const found = inspect(candidate);
    if (found) return found;
  }
  if (platform === 'win32') {
    for (const candidate of registryCandidates(queryRegistry)) {
      const found = inspect(candidate);
      if (found) return found;
    }
  }
  return manual;
}
