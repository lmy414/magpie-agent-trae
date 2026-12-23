import fs from 'node:fs';
import path from 'node:path';
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { LOCAL_TOKEN } from './bridge.mjs';
import { isEvergreenVersion } from './installation.mjs';
import { resolveTraeLayout } from './trae-paths.mjs';

const SOURCE_MARKER = Buffer.from('apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs');
const HARNESS_MARKER = Buffer.from('key too shortrandom too short');
// Windows 3.4.33 initializes a 16-byte GCM block on the stack. The x64
// instructions zero its last six bytes and store the ten AAD bytes in
// two immediates (8 + 2). Match the instruction shape, with variable stack slots.
const AAD_STACK_INITIALIZER = new RegExp(
  String.raw`\x66\xc7\x44\x24(?<zeroWord>.)\x00\x00\xc7\x44\x24(?<zeroDword>.)\x00\x00\x00\x00` +
  String.raw`\x48\xb8(?<first>[0-9]{8})\x48\x89\x44\x24(?<block>.)\x66\xc7\x44\x24(?<lastWord>.)(?<last>[0-9]{2})` +
  String.raw`\x48\x8d\x54\x24\k<block>\x41\xb8\x01\x00\x00\x00`, 'gs');
// The Intel macOS build uses the same block layout with frame-relative stores.
const DARWIN_X64_AAD_STACK_INITIALIZER = new RegExp(
  String.raw`\x66\xc7\x45(?<zeroWord>.)\x00\x00\xc7\x45(?<zeroDword>.)\x00\x00\x00\x00` +
  String.raw`\x48\xb8(?<first>[0-9]{8})\x48\x89\x45(?<block>.)\x66\xc7\x45(?<lastWord>.)(?<last>[0-9]{2})` +
  String.raw`\x48\x8d\x75\k<block>\xba\x01\x00\x00\x00`, 'gs');
// The macOS dylibs carry no backslash path, so the panic text of the same
// source file locates the material instead. Each marker sits beside the same
// 94-character hex run (64 hex key + 10-digit AAD + 20 hex salt).
const DARWIN_HARNESS_MARKER = Buffer.from('random too short');
const DARWIN_HARNESS_ONLY_MARKER = Buffer.from('key too short');
const DARWIN_LEGACY_MARKER = Buffer.from('ciphertext too short');
// The distance between the harness marker and the material is not stable: Trae
// 3.4.28 inserts 206 bytes of unrelated literals there, where earlier builds
// had 8. The legacy dylib still keeps the run immediately before its marker, so
// its 94 bytes anchor the search; the harness copy only has to occur once
// inside this window past the marker.
const DARWIN_HARNESS_WINDOW = 4096;
const DARWIN_HARNESS_ONLY_MATERIAL = /[0-9a-f]{64}[0-9]{10}[0-9a-f]{20}/g;
// 3.4.38 arm64 places one extra hexadecimal byte before the shared 94-byte
// run. Keep that exception version-scoped so earlier harness-only builds keep
// the material that their existing cached credentials were derived from.
const DARWIN_SHIFTED_MATERIAL_VERSIONS = new Set(['3.4.38']);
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
  '3.4.33': {
    harness: 'f3e109c2ac1236454c61aa994667cba8fbd6367982938acec7efb24c5e75c703',
    legacy: null,
  },
  '3.4.37': {
    harness: 'a55f5f381563ca8696d047f7f0334716aeab2e623b325c2646e73bc17c7cff65',
    legacy: null,
  },
  '3.4.38': {
    harness: 'bc6d4f8eaf8f84d7ddd20d151ce56aa7c696657396108381184d79727d82ab97',
    legacy: null,
  },
  '3.4.42': {
    harness: '3d1937bcb707c77db3f6a0940f7da0fedd3eeedf24303905f9ea1b8ee6dbd33d',
    legacy: null,
  },
  '3.4.20-darwin': {
    harness: '5fb006899278fc9541f1df966762372b413d5b799dab55cdb0dd89e535bfdb37',
    legacy: 'e819bda4c750dd4d42127ba853e8a2902f18159a876ce67daaab8c8834abbb67',
  },
  '3.4.28-darwin': {
    harness: '5e8ee7ccac4d1eed73d5169fb1c645054b21c3fd2fc97c74e0d87ce3ad596295',
    legacy: '9741c8d1291abd8d141dd349969bdc40f2935e2fab2dcafc539b90d85310d035',
  },
  '3.4.32-darwin': {
    harness: 'cde5d8235a9e06cac7701fc3237b20c05c7c47ab52d53a63dc90642541554b34',
    legacy: null,
  },
  '3.4.38-darwin': {
    harness: 'fcbc325566aef1fc4c7783699075d5a14757c078782372e1bb9b2031863fb412',
    intelHarness: '8b889c69a326fadffd65eddb644608943d78085b6f3f2ce7f0b8f8282846f378',
    legacy: null,
  },
};
let cachedProfile;

// Vendor codec constants stay in the installed client. Scan with bounded memory;
// neither the package nor the credential cache contains its AES key.
function inspect(file, marker, { before, inlineAAD }) {
  const fd = fs.openSync(file, 'r'), hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  const keep = marker.length + before;
  let tail = Buffer.alloc(0), prefix, aad;
  try {
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count); hash.update(current);
      const window = Buffer.concat([tail, current]);
      let at = -1;
      while ((at = window.indexOf(marker, at + 1)) >= 0) {
        if (at + marker.length <= tail.length) continue;
        if (prefix || at < before) throw new Error('trae_credential_profile_unknown');
        prefix = Buffer.from(window.subarray(at - before, at));
      }
      if (inlineAAD) {
        for (const match of window.toString('latin1').matchAll(inlineAAD)) {
          if (match.index + match[0].length <= tail.length) continue;
          const { zeroWord, zeroDword, first, block, lastWord, last } = match.groups;
          const slot = block.charCodeAt(0);
          if (zeroWord.charCodeAt(0) !== slot + 14 || zeroDword.charCodeAt(0) !== slot + 10 ||
              lastWord.charCodeAt(0) !== slot + 8) continue;
          if (aad) throw new Error('trae_credential_profile_unknown');
          aad = first + last;
        }
      }
      tail = Buffer.from(window.subarray(-keep));
    }
  } finally { fs.closeSync(fd); }
  if (!prefix || (inlineAAD && !aad)) throw new Error('trae_credential_profile_unknown');
  return { prefix, aad, digest: hash.digest('hex') };
}

/**
 * 判断指定版本是否允许凭据材料右移一个字节。
 */
function allowsShiftedDarwinMaterial(version) {
  return DARWIN_SHIFTED_MATERIAL_VERSIONS.has(version);
}

/**
 * 输出 macOS harness-only 解析阶段的关键诊断信息。
 */
function logDarwinHarnessOnlyText(version, region, match) {
  const suffix = region.slice(match.index);
  const shifted = allowsShiftedDarwinMaterial(version) &&
    /^[a-f0-9]{65}[0-9]{10}[a-f0-9]{20}$/.test(suffix);
  console.log(`Trae credential: ${version} harness-only material at ${match.index}, shifted=${shifted}`);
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

// Inspect the installed Mach-O. Bun and Trae can run under different
// architectures on a Mac with Rosetta.
function isIntelMachO(file) {
  const header = Buffer.alloc(8);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
  return header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === 0x01000007;
}

/**
 * inspectDarwinHarnessOnly hashes a harness dylib and locates the single
 * 94-character credential run between the two panic markers. Trae CN 3.4.32
 * no longer ships the legacy macOS dylib, but its harness still carries the
 * complete run; matching both markers keeps nearby string tables from being
 * mistaken for the credential material. Only 3.4.38 may shift the run by one
 * byte, because earlier builds derive credentials from the unshifted run.
 */
function inspectDarwinHarnessOnly(file, version) {
  const fd = fs.openSync(file, 'r'), hash = createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024), hits = new Map();
  const keep = DARWIN_HARNESS_ONLY_MARKER.length + DARWIN_HARNESS_WINDOW + 128;
  let tail = Buffer.alloc(0), seen = 0;
  try {
    let count;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      const current = chunk.subarray(0, count); hash.update(current);
      const window = Buffer.concat([tail, current]), windowStart = seen - tail.length;
      seen += count;
      let at = -1;
      while ((at = window.indexOf(DARWIN_HARNESS_MARKER, at + 1)) >= 0) {
        const start = at + DARWIN_HARNESS_MARKER.length;
        if (start > seen) continue;
        const end = window.indexOf(DARWIN_HARNESS_ONLY_MARKER, start);
        if (end < 0 || end - start > DARWIN_HARNESS_WINDOW) continue;
        const region = window.toString('latin1', start, end);
        const pattern = new RegExp(`(?=(${DARWIN_HARNESS_ONLY_MATERIAL.source}))`, 'g');
        const matches = [...region.matchAll(pattern)];
        const allowsShift = allowsShiftedDarwinMaterial(version);
        for (let index = 0; index < matches.length; index++) {
          const match = matches[index];
          // A hexadecimal byte immediately before a digit-ending key can make
          // the 94-byte pattern match at both offsets. For non-shifted builds,
          // the left match is only an overlap prefix, so keep the later run.
          const overlapsPrevious = matches[index - 1]?.index === match.index - 1;
          const overlapsNext = matches[index + 1]?.index === match.index + 1;
          const candidateEnd = match.index + match[1].length;
          const candidateIsBounded = candidateEnd === region.length || !/[a-f0-9]/.test(region[candidateEnd]);
          if (!allowsShift && overlapsNext) continue;
          if (!allowsShift && overlapsPrevious && !candidateIsBounded) {
            throw new Error('trae_credential_profile_unknown');
          }
          // In 3.4.38 arm64 the previous literal ends in a hex digit. The
          // first 94 bytes also satisfy the regex, but end one byte early.
          const suffix = region.slice(match.index);
          logDarwinHarnessOnlyText(version, region, match);
          const shifted = allowsShift &&
            /^[a-f0-9]{65}[0-9]{10}[a-f0-9]{20}$/.test(suffix);
          const absolute = windowStart + start + match.index + Number(shifted);
          hits.set(absolute, shifted ? suffix.slice(1) : match[1]);
        }
      }
      tail = Buffer.from(window.subarray(-keep));
    }
  } finally { fs.closeSync(fd); }
  if (hits.size !== 1) throw new Error('trae_credential_profile_unknown');
  return { prefix: Buffer.from(hits.values().next().value), digest: hash.digest('hex') };
}

/**
 * Derive the AES-256-GCM key and AAD from the common material layout:
 * [64 hex key][10-digit AAD][20 hex salt], and the key's first 8 bytes are
 * XORed with the salt's first 8 bytes to give the key actually in use.
 */
function deriveMaterial(text) {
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
 * - Verified: shipped builds checked against the SHA-256 of their credential
 *   libraries.
 * - Evergreen: other `3.4.x` builds with the strict guard off. Structural
 *   checks select a candidate for catalog verification.
 *
 * Windows reads the AAD from the legacy DLL when present, or from the
 * instruction operands in harness.dll. macOS reads the legacy dylib when
 * present, or the two-marker run in the harness dylib on newer builds.
 * The in-process cache keys on file metadata; the optional disk cache holds
 * build fingerprints only.
 */
export function readNativeCredentialProfile({ local = process.env.LOCALAPPDATA, platform, home, roaming,
  app: appOverride, strict = process.env.MAGPIE_TRAE_STRICT_BUILD_GUARD === '1', cacheFile } = {}) {
  const layout = resolveTraeLayout({ platform, home, roaming, local, app: appOverride });
  const product = JSON.parse(fs.readFileSync(layout.product, 'utf8'));
  const version = product?.appVersion;
  const darwin = layout.platform === 'darwin';
  const key = darwin ? `${version}-darwin` : version;
  const build = Object.hasOwn(VERIFIED_BUILDS, key) ? VERIFIED_BUILDS[key] : null;
  if ((product?.applicationName !== undefined && product.applicationName !== 'trae-cn') ||
      (!build && (strict || !isEvergreenVersion(version)))) {
    throw new Error('trae_credential_version_unsupported');
  }
  const harnessStat = fs.statSync(layout.harness, { throwIfNoEntry: false });
  const legacyStat = fs.statSync(layout.legacy, { throwIfNoEntry: false });
  if (!harnessStat?.isFile() || (legacyStat && !legacyStat.isFile())) {
    throw new Error('trae_credential_layout_unsupported');
  }
  if (build && Boolean(legacyStat) !== (build.legacy !== null)) {
    throw new Error('trae_credential_build_unsupported');
  }
  const identity = JSON.stringify([key, strict, cacheFile, layout.harness, harnessStat.size, harnessStat.mtimeMs,
    layout.legacy, legacyStat?.size, legacyStat?.mtimeMs]);
  if (cachedProfile?.identity === identity) return cachedProfile;
  console.log(`Trae credential: resolving ${layout.platform} ${version} profile (${harnessStat.size} bytes)`);
  const intel = darwin && !legacyStat && (!build || build.intelHarness) && isIntelMachO(layout.harness);
  const legacy = legacyStat
    ? inspect(layout.legacy, darwin ? DARWIN_LEGACY_MARKER : SOURCE_MARKER, { before: 94 })
    : null;
  let harness;
  if (!darwin) {
    harness = inspect(layout.harness, HARNESS_MARKER, { before: 84, inlineAAD: !legacy && AAD_STACK_INITIALIZER });
  } else if (legacy) {
    harness = inspectDarwinHarness(layout.harness, DARWIN_HARNESS_MARKER, legacy.prefix);
  } else if (intel) {
    harness = inspect(layout.harness, DARWIN_HARNESS_ONLY_MARKER, { before: 84, inlineAAD: DARWIN_X64_AAD_STACK_INITIALIZER });
  } else {
    harness = inspectDarwinHarnessOnly(layout.harness, version);
  }
  const digests = { harness: harness.digest, legacy: legacy?.digest ?? null };
  console.log(`Trae credential: parsed ${layout.platform} ${version} harness ${harness.digest.slice(0, 12)}`);
  if (build && (digests.harness !== (intel ? build.intelHarness : build.harness) || digests.legacy !== build.legacy)) {
    throw new Error('trae_credential_build_unsupported');
  }
  const harnessText = harness.prefix.toString('latin1');
  const material = harness.aad
    ? harnessText.slice(0, 64) + harness.aad + harnessText.slice(64)
    : (legacy ?? harness).prefix.toString('latin1');
  if (legacy && !darwin && material.slice(0, 64) + material.slice(74) !== harnessText) {
    throw new Error('trae_credential_profile_unknown');
  }
  const credential = deriveMaterial(material);
  if (!credentialRoundTrips(credential)) throw new Error('trae_credential_self_check_failed');

  let verified = false, trust;
  if (build) {
    verified = true; trust = 'verified';
  } else if (cachedBuildMatches(cacheFile, {
    platform: layout.platform, version, ...digests,
  })) {
    verified = true; trust = 'cached';
  } else {
    trust = 'evergreen';
  }

  console.log(`Trae credential: ${layout.platform} profile ${version} ${trust} (${harness.digest.slice(0, 12)})`);
  cachedProfile = { identity, id: `trae-cn-${key}:${harness.digest}`, ...credential, verified, trust, version,
    platform: layout.platform, digests };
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
      !/^[a-f0-9]{64}$/.test(digests?.harness || '') ||
      (!((platform === 'win32' || platform === 'darwin') && digests.legacy === null) &&
        !/^[a-f0-9]{64}$/.test(digests.legacy || ''))) return null;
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
 * provisional on a dual-library build when allowed. An unverified
 * harness-only build requires an independent catalog credential.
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
  if (!allowEmpty || profile?.digests?.legacy === null) throw new Error('trae_credential_empty_catalog_unverified');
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

/**
 * localCredential returns the encrypted local bridge token for the active
 * credential profile. A cached value is reused only when it decrypts back to
 * LOCAL_TOKEN; otherwise it is regenerated with the current profile because a
 * parser correction may select different material while keeping the same
 * harness digest and profile id.
 */
export function localCredential(file, { profile = readNativeCredentialProfile() } = {}) {
  let stored;
  try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('trae_credential_cache_unreadable'); }
  if (stored?.version === 1 && stored.profile === profile.id) {
    try {
      if (decodeCredential(stored.ak, profile) === LOCAL_TOKEN) {
        console.log(`Trae credential: reusing cached bridge token for ${profile.id}`);
        return stored.ak;
      }
      console.log(`Trae credential: cached bridge token mismatch for ${profile.id}; regenerating`);
    } catch {
      console.log(`Trae credential: cached bridge token invalid for ${profile.id}; regenerating`);
    }
  } else if (stored) {
    console.log(`Trae credential: cached profile differs for ${profile.id}; regenerating`);
  }
  const ak = encodeCredential(LOCAL_TOKEN, profile);
  if (decodeCredential(ak, profile) !== LOCAL_TOKEN) throw new Error('trae_credential_self_check_failed');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, profile: profile.id, ak }, null, 2), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  console.log(`Trae credential: wrote bridge token for ${profile.id}`);
  return ak;
}
