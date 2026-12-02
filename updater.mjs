import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { syncPaths } from './state-paths.mjs';

const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

export const PACKAGE_NAME = 'magpie-agent-trae';
export const REPO = 'lmy414/magpie-agent-trae';
export const GITHUB_LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
export const RELEASES_URL = `https://github.com/${REPO}/releases`;

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(text)) return null;
  return text.split('.').map(Number);
}

export function isNewerVersion(latest, current) {
  const next = parseVersion(latest), installed = parseVersion(current);
  if (!next || !installed) return false;
  for (let index = 0; index < 3; index++) {
    if (next[index] !== installed[index]) return next[index] > installed[index];
  }
  return false;
}

function readRawStatus(statusFile) {
  try {
    const value = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

export function readUpdateStatus(statusFile) {
  const value = readRawStatus(statusFile);
  if (!value || typeof value.available !== 'boolean') return null;
  return {
    ...(typeof value.current === 'string' ? { current: value.current } : {}),
    ...(typeof value.latest === 'string' ? { latest: value.latest } : {}),
    available: value.available,
    ...(value.source === 'github' ? { source: 'github' } : {}),
    ...(typeof value.url === 'string' && /^https:\/\//.test(value.url) ? { url: value.url } : {}),
    ...(typeof value.checkedAt === 'string' ? { checkedAt: value.checkedAt } : {}),
  };
}

function writeStatus(statusFile, value) {
  fs.mkdirSync(path.dirname(statusFile), { recursive: true, mode: 0o700 });
  const temporary = `${statusFile}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, statusFile);
  } finally { fs.rmSync(temporary, { force: true }); }
}

async function fetchJson(fetchImpl, url, options, timeoutMs) {
  return fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
}

/**
 * checkForUpdates queries GitHub Releases with ETag caching. It writes only
 * public release metadata. Offline or rate-limited failures leave the previous
 * status file untouched.
 */
export async function checkForUpdates({ currentVersion = VERSION, statusFile = syncPaths().updateStatus,
  fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const previous = readRawStatus(statusFile);
  let latest, url, etag, failure;
  try {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': `${PACKAGE_NAME}/${currentVersion}` };
    if (typeof previous?.etag === 'string' && previous.etag) headers['if-none-match'] = previous.etag;
    const response = await fetchJson(fetchImpl, GITHUB_LATEST_URL, { headers }, timeoutMs);
    if (response.status === 304 && typeof previous?.latest === 'string' && previous.latest) {
      latest = previous.latest;
      url = typeof previous.url === 'string' && /^https:\/\//.test(previous.url) ? previous.url : RELEASES_URL;
      etag = previous.etag;
    } else if (response.status === 200) {
      const data = await response.json();
      const tag = typeof data?.tag_name === 'string' ? data.tag_name.replace(/^v/, '') : '';
      if (!data?.draft && !data?.prerelease && /^\d+\.\d+\.\d+$/.test(tag)) {
        latest = tag;
        url = typeof data.html_url === 'string' && /^https:\/\//.test(data.html_url) ? data.html_url : RELEASES_URL;
        etag = response.headers.get('etag') || undefined;
      }
    }
  } catch (error) { failure = error; }
  if (!latest) return { current: currentVersion, available: false, error: failure?.message || 'update_check_failed' };
  const status = {
    current: currentVersion,
    latest,
    available: Boolean(latest && isNewerVersion(latest, currentVersion)),
    source: 'github',
    url,
    checkedAt: new Date().toISOString(),
    ...(etag ? { etag } : {}),
  };
  writeStatus(statusFile, status);
  return status;
}

/**
 * startUpdateChecker is notify-only. It never installs anything; upgrades are
 * delegated to the Magpie CLI by runManualUpdate.
 */
export function startUpdateChecker({ statusFile = syncPaths().updateStatus,
  enabled = process.env.MAGPIE_TRAE_NO_UPDATE_CHECK !== '1', initialDelayMs = 30000,
  intervalMs = 6 * 60 * 60 * 1000, fetchImpl = fetch, onUpdate } = {}) {
  if (!enabled) return { checkNow: async () => null, stop: () => {} };
  let stopped = false, running = false, announced = null;
  const check = async () => {
    if (stopped || running) return null;
    running = true;
    try {
      const status = await checkForUpdates({ statusFile, fetchImpl });
      if (status?.available && status.latest && status.latest !== announced) {
        announced = status.latest;
        console.log(`Magpie Trae plugin update available: v${status.current} -> v${status.latest} (GitHub Release). ` +
          'Run "magpie-trae update" to upgrade.');
        try { onUpdate?.(status); } catch { /* Observers are optional. */ }
      }
      return status;
    } catch { return null; }
    finally { running = false; }
  };
  const initial = setTimeout(() => { void check(); }, initialDelayMs);
  const recurring = setInterval(() => { void check(); }, intervalMs);
  initial.unref?.(); recurring.unref?.();
  return { checkNow: check, stop: () => { stopped = true; clearTimeout(initial); clearInterval(recurring); } };
}

export function findMagpieBin({ platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
  if (env.MAGPIE_BIN) return env.MAGPIE_BIN;
  if (platform === 'win32' && env.LOCALAPPDATA) {
    const candidate = path.join(env.LOCALAPPDATA, 'Programs/Magpie/Magpie.exe');
    if (existsSync(candidate)) return candidate;
  }
  return 'magpie';
}

/**
 * runManualUpdate checks GitHub Releases and delegates installation of the
 * latest release tag to the Magpie CLI. The plugin never writes to
 * node_modules itself; a failed CLI call is reported, not retried.
 */
export async function runManualUpdate({ checkOnly = false, currentVersion = VERSION,
  statusFile = syncPaths().updateStatus, fetchImpl = fetch, execFileSyncImpl = execFileSync,
  magpieBin = findMagpieBin() } = {}) {
  const check = await checkForUpdates({ currentVersion, statusFile, fetchImpl });
  if (checkOnly || !check.available || check.error) {
    return { action: checkOnly ? 'checked' : check.error ? 'error' : 'up_to_date', ...check };
  }
  const spec = `github:${REPO}#v${check.latest}`;
  try {
    execFileSyncImpl(magpieBin, ['plugin', 'add', spec], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    return { action: 'updated', spec, magpieBin, ...check };
  } catch (error) {
    return { action: 'failed', spec, error: error.message, hint: `magpie plugin add "${spec}"`, ...check };
  }
}
