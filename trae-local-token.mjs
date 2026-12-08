import fs from 'node:fs';
import path from 'node:path';
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { LOCAL_TOKEN } from './bridge.mjs';
import { resolveTraeLayout } from './trae-paths.mjs';

const SOURCE_MARKER = Buffer.from('apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs');
const HARNESS_MARKER = Buffer.from('key too shortrandom too short');
// The macOS dylibs carry no backslash path, so the panic text of the same
// source file locates the material instead. Each marker sits beside the same
// 94-character hex run (64 hex key + 10-digit AAD + 20 hex salt).
const DARWIN_HARNESS_MARKER = Buffer.from('random too short');
const DARWIN_LEGACY_MARKER = Buffer.from('ciphertext too short');
// The distance between the harness marker and the material is not stable: Trae
// 3.4.28 inserts 206 bytes of unrelated literals there, where earlier builds
// had 8. The legacy dylib still keeps the run immediately before its marker, so
// its 94 bytes anchor the search; the harness copy only has to occur once
// inside this window past the marker.
const DARWIN_HARNESS_WINDOW = 4096;
const EVERGREEN_VERSION = /^3\.4\.\d+$/;
const VERIFIED_BUILDS = {
  '3.4.18': {
    harness: '11b4c76ac34c31a93a5bf4992444e4c406cfd293dcefd89a73d11801841dcb48',
    legacy: '62f6a4e43c778a8114d0b77073d8425c9bd855ffeb815ba1946d0357c133448d',
  },
  '3.4.20': {
    harness: 'b6ba131bd7aa2286313be04fbdc3ba02ede98496c88e227d5f627c806569044d',
    legacy: '522dade20f33bf10c77fdadef7e1fff90755c461b4eb52c5ebbfee000f485677',
  },
  '3.4.24': {
    harness: '1d5897c2d6ca88c9a7968f49d91af73b41b38812f4f2fd7f31e7d1d64a1b58ce',
    legacy: '72c7c2f463bf0bd76550b0e2cfe61e63de90959a5ab740b99d97d1dfe8b6d24c',
  },
  '3.4.25': {
    harness: 'a9e4a782ecea6491dc3c5bbf4e039dc8de41bc72d8633fa07b8c1cacec5a6860',
    legacy: '403facd565f94bcba2db505e6527dbfb243f02fc524fcf3cb1d1b232d00245a8',
  },
  '3.4.28': {
    harness: '3710e49f792acf130f3ea2fa87a2b9c922c9bd722965fa771e0661a849f3fadd',
    legacy: 'bda58986bba58af565e347633ec6b1af3e492d2c89bb817588ad7671fffbabad',
  },
  '3.4.20-darwin': {
    harness: '5fb006899278fc9541f1df966762372b413d5b799dab55cdb0dd89e535bfdb37',
    legacy: 'e819bda4c750dd4d42127ba853e8a2902f18159a876ce67daaab8c8834abbb67',
  },
  '3.4.28-darwin': {
    harness: '5e8ee7ccac4d1eed73d5169fb1c645054b21c3fd2fc97c74e0d87ce3ad596295',
    legacy: '9741c8d1291abd8d141dd349969bdc40f2935e2fab2dcafc539b90d85310d035',
  },
};
let cachedProfile;

// Vendor codec constants stay in the installed client. Scan with bounded memory;
// neither the package nor the credential cache contains its AES key.
// before reads the material ahead of the marker (Windows); skip is how many
// bytes past the marker to start (macOS), with length the run to take. Either
// way the candidate must occur exactly once.
function inspect(file, marker, { before = 0, skip = 0, length } = {}) {
  const fd = fs.openSync(file, 'r'), hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024), candidates = [];
  const span = length || before;
  let tail = Buffer.alloc(0), total = 0;
  try {
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count); hash.update(current);
      const window = Buffer.concat([tail, current]);
      let at = -1;
      while ((at = window.indexOf(marker, at + 1)) >= 0) {
        if (before) {
          if (at >= before) candidates.push(Buffer.from(window.subarray(at - before, at)));
        } else {
          const start = at + marker.length + skip;
          // The material has to sit whole in this window; a hit split across
          // chunks is rescanned by the next window, which carries the tail.
          if (start + span <= window.length) candidates.push(Buffer.from(window.subarray(start, start + span)));
        }
      }
      total += count;
      tail = Buffer.from(window.subarray(-(marker.length + skip + span + 64)));
    }
  } finally { fs.closeSync(fd); }
  if (candidates.length !== 1) throw new Error('trae_credential_profile_unknown');
  return { prefix: candidates[0], digest: hash.digest('hex') };
}

/**
 * inspectDarwinHarness hashes a macOS harness dylib and locates the copy of the
 * credential material that follows its panic marker. The material read from the
 * legacy dylib is the needle, so a run shifted by neighbouring bytes cannot be
 * mistaken for it. Exactly one occurrence may fall inside the window; hits are
 * tracked by absolute offset because each window re-reads the previous tail.
 */
function inspectDarwinHarness(file, marker, material) {
  const fd = fs.openSync(file, 'r'), hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024), hits = new Set();
  const keep = marker.length + DARWIN_HARNESS_WINDOW + material.length + 64;
  let tail = Buffer.alloc(0), seen = 0;
  try {
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count); hash.update(current);
      const window = Buffer.concat([tail, current]), windowStart = seen - tail.length;
      let at = -1;
      while ((at = window.indexOf(marker, at + 1)) >= 0) {
        const start = at + marker.length;
        let hit = start - 1;
        while ((hit = window.indexOf(material, hit + 1)) >= 0) {
          if (hit - start > DARWIN_HARNESS_WINDOW) break;
          hits.add(windowStart + hit);
        }
      }
      seen += count;
      tail = Buffer.from(window.subarray(-keep));
    }
  } finally { fs.closeSync(fd); }
  if (hits.size !== 1) throw new Error('trae_credential_profile_unknown');
  return { prefix: Buffer.from(material), digest: hash.digest('hex') };
}

/**
 * deriveDarwinMaterial turns the 94-character run found in the dylibs into the
 * AES-256-GCM key and AAD the client uses. The layout matches Windows:
 * [64 hex key][10-digit AAD][20 hex salt], and the key's first 8 bytes are
 * XORed with the salt's first 8 bytes to give the key actually in use.
 */
function deriveDarwinMaterial(material) {
  const text = material.toString('ascii');
  if (!/^[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}$/.test(text)) throw new Error('trae_credential_profile_unknown');
  const key = Buffer.from(text.slice(0, 64), 'hex'), salt = Buffer.from(text.slice(74, 94), 'hex');
  for (let i = 0; i < 8; i++) key[i] ^= salt[i];
  salt.fill(0);
  return { key, aad: Buffer.from(text.slice(64, 74)) };
}

function verifiedBuildsFile(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value?.version === 1 && value.builds && typeof value.builds === 'object' && !Array.isArray(value.builds) ? value : null;
  } catch { return null; }
}

function buildCacheKey(platform, version) {
  return `${platform}:${version}`;
}

function cachedBuildMatches(file, { platform, version, harness, legacy }) {
  if (!file) return false;
  const entry = verifiedBuildsFile(file)?.builds?.[buildCacheKey(platform, version)];
  return !!entry && entry.version === version && entry.platform === platform &&
    entry.harness === harness && entry.legacy === legacy;
}

function credentialRoundTrips(profile) {
  try {
    for (const value of [LOCAL_TOKEN, '']) {
      if (decodeCredential(encodeCredential(value, profile), profile) !== value) return false;
    }
    return true;
  } catch { return false; }
}

/**
 * readNativeCredentialProfile reads the material Trae's native encryption uses
 * and resolves the build through one of two channels:
 *
 * - Verified: an explicit list of released builds, checked by the SHA-256 of
 *   both native libraries.
 * - Evergreen: any `3.4.x` build when the strict guard is off. The same
 *   structural checks run over both libraries; the profile is only trusted
 *   after an existing `ak` in the account catalog decrypts with it.
 *
 * Windows locates the material by the DLL path marker plus an 84/94-character
 * prefix; macOS by the panic text in the dylib plus the 94 characters after
 * it. The result is cached by file size and mtime, so a Trae upgrade drops it
 * and it is read again. The optional cache file stores only build hashes,
 * never key material.
 */
export function readNativeCredentialProfile({ local = process.env.LOCALAPPDATA, platform, home, roaming,
  app: appOverride, strict = process.env.MAGPIE_TRAE_STRICT_BUILD_GUARD === '1', cacheFile } = {}) {
  const layout = resolveTraeLayout({ platform, home, roaming, local, app: appOverride });
  const product = JSON.parse(fs.readFileSync(layout.product, 'utf8'));
  const version = product.appVersion;
  const key = layout.platform === 'darwin' ? `${version}-darwin` : version;
  const build = Object.hasOwn(VERIFIED_BUILDS, key) ? VERIFIED_BUILDS[key] : null;
  if (!build &&
      (strict || typeof version !== 'string' || !EVERGREEN_VERSION.test(version) ||
       (product.applicationName !== undefined && product.applicationName !== 'trae-cn'))) {
    throw new Error('trae_credential_version_unsupported');
  }
  const files = [layout.harness, layout.legacy];
  const identity = [key, strict ? 'strict' : 'dual', cacheFile || '',
    ...files.map(file => { const s = fs.statSync(file); return `${file}:${s.size}:${s.mtimeMs}`; })].join('|');
  if (cachedProfile?.identity === identity) return cachedProfile;
  const legacy = layout.platform === 'darwin'
    ? inspect(files[1], DARWIN_LEGACY_MARKER, { before: 94 })
    : inspect(files[1], SOURCE_MARKER, { before: 94 });
  const harness = layout.platform === 'darwin'
    ? inspectDarwinHarness(files[0], DARWIN_HARNESS_MARKER, legacy.prefix)
    : inspect(files[0], HARNESS_MARKER, { before: 84 });
  if (build && (harness.digest !== build.harness || legacy.digest !== build.legacy)) {
    throw new Error('trae_credential_build_unsupported');
  }
  let keyBytes, aad;
  if (layout.platform === 'darwin') {
    // Both dylibs embed the same run on macOS; the harness copy is located by
    // that run, so a byte-shifted candidate never reaches the derivation.
    ({ key: keyBytes, aad } = deriveDarwinMaterial(legacy.prefix));
  } else {
    const a = legacy.prefix.toString('ascii'), h = harness.prefix.toString('ascii');
    if (!/^[0-9a-f]{84}$/.test(h) || !/^[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}$/.test(a) ||
        a.slice(0, 64) !== h.slice(0, 64) || a.slice(74) !== h.slice(64)) throw new Error('trae_credential_profile_unknown');
    keyBytes = Buffer.from(h.slice(0, 64), 'hex');
    const salt = Buffer.from(h.slice(64), 'hex');
    for (let i = 0; i < 8; i++) keyBytes[i] ^= salt[i];
    salt.fill(0);
    aad = Buffer.from(a.slice(64, 74));
  }
  if (!credentialRoundTrips({ key: keyBytes, aad })) throw new Error('trae_credential_self_check_failed');

  let verified = false, trust;
  if (build) {
    verified = true; trust = 'verified';
  } else if (cachedBuildMatches(cacheFile, {
    platform: layout.platform, version, harness: harness.digest, legacy: legacy.digest,
  })) {
    verified = true; trust = 'cached';
  } else {
    trust = 'evergreen';
  }

  if (trust === 'verified' && layout.platform === 'darwin') {
    console.log(`Trae credential: darwin profile ${version} verified (${harness.digest.slice(0, 12)})`);
  } else if (build) {
    console.log(`Trae credential: ${layout.platform} profile ${version} verified (${harness.digest.slice(0, 12)})`);
  } else {
    console.log(`Trae credential: ${layout.platform} profile ${version} ${trust} (${harness.digest.slice(0, 12)})`);
  }
  cachedProfile = { identity, id: `trae-cn-${key}:${harness.digest}`, key: keyBytes, aad, verified, trust, version,
    platform: layout.platform, digests: { harness: harness.digest, legacy: legacy.digest } };
  return cachedProfile;
}

/**
 * recordVerifiedBuild remembers that a build's pairing with an account was
 * proven by decrypting an existing `ak`. Only the public build fingerprints
 * are written; the cache never contains a key, salt, AAD, or token.
 */
export function recordVerifiedBuild(cacheFile, profile) {
  if (!cacheFile || !profile) return null;
  const { version, platform, digests } = profile;
  if (typeof version !== 'string' || typeof platform !== 'string' ||
      !/^[a-f0-9]{64}$/.test(digests?.harness || '') || !/^[a-f0-9]{64}$/.test(digests?.legacy || '')) return null;
  const current = verifiedBuildsFile(cacheFile);
  const builds = current ? { ...current.builds } : {};
  const entry = { version, platform, harness: digests.harness, legacy: digests.legacy, verifiedAt: new Date().toISOString() };
  builds[buildCacheKey(platform, version)] = entry;
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
  const temporary = `${cacheFile}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, builds }, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, cacheFile);
  } finally { fs.rmSync(temporary, { force: true }); }
  return entry;
}

/**
 * verifyCredentialProfileAgainstCatalog proves an evergreen profile without
 * writing anything: one existing `ak` must decrypt with the derived key. That
 * is the account's own encoding check; the plaintext may be a user upstream
 * key. A verified profile passes directly. An empty catalog is either
 * provisional (allowed) or a hard failure; a non-empty catalog with no
 * decryptable `ak` is always a hard failure so no model is written under a
 * wrong key.
 */
export function verifyCredentialProfileAgainstCatalog(profile, entries,
  { allowEmpty = process.env.MAGPIE_TRAE_REQUIRE_EXISTING_AK !== '1', cacheFile } = {}) {
  if (profile?.verified) return { ok: true, trust: profile.trust };
  const akEntries = (Array.isArray(entries) ? entries : []).filter(entry => typeof entry?.ak === 'string' && entry.ak.length > 0);
  if (akEntries.length) {
    let matched = 0;
    for (const entry of akEntries) {
      // A successful authenticated decryption proves the derived key is the
      // one this account uses; the plaintext may be a user-provided upstream
      // key rather than our local token.
      try { decodeCredential(entry.ak, profile); matched++; } catch { /* Another key or malformed value. */ }
    }
    if (!matched) throw new Error('trae_credential_key_unverified');
    profile.verified = true;
    profile.trust = 'cryptographically_verified';
    if (cacheFile) recordVerifiedBuild(cacheFile, profile);
    return { ok: true, trust: 'cryptographically_verified', matched };
  }
  if (!allowEmpty) throw new Error('trae_credential_empty_catalog_unverified');
  return { ok: true, trust: 'empty_catalog_provisional', provisional: true };
}

export function encodeCredential(value, profile, nonce = randomBytes(12)) {
  if (typeof value !== 'string' || nonce.length !== 12) throw new Error('trae_credential_input_invalid');
  const cipher = createCipheriv('aes-256-gcm', profile.key, nonce);
  cipher.setAAD(profile.aad);
  return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function decodeCredential(value, profile) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new Error('trae_credential_invalid');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length < 28 || bytes.toString('base64') !== value) throw new Error('trae_credential_invalid');
  try {
    const decipher = createDecipheriv('aes-256-gcm', profile.key, bytes.subarray(0, 12));
    decipher.setAAD(profile.aad); decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
  } catch { throw new Error('trae_credential_invalid'); }
}

export function localCredential(file, { profile = readNativeCredentialProfile() } = {}) {
  let stored;
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('trae_credential_cache_unreadable'); }
  if (stored?.version === 1 && stored.profile === profile.id && decodeCredential(stored.ak, profile) === LOCAL_TOKEN) return stored.ak;
  const ak = encodeCredential(LOCAL_TOKEN, profile);
  if (decodeCredential(ak, profile) !== LOCAL_TOKEN) throw new Error('trae_credential_self_check_failed');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, profile: profile.id, ak }, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return ak;
}
