import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { encodeCredential, decodeCredential, localCredential, readNativeCredentialProfile,
  recordVerifiedBuild, verifyCredentialProfileAgainstCatalog } from '../trae-local-token.mjs';
import { LOCAL_TOKEN } from '../bridge.mjs';

// Synthetic profile; no vendor codec material or account credentials in tests.
const profile = { id: 'synthetic-v1', key: Buffer.alloc(32, 0x61), aad: Buffer.from('fixture-auth-data') };

function tmp(t, prefix = 'trae-credential-test-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('credential envelope uses a 12-byte nonce and authenticated payload, with fresh nonces', () => {
  const a = encodeCredential(LOCAL_TOKEN, profile), b = encodeCredential(LOCAL_TOKEN, profile);
  assert.notEqual(a, b);
  assert.equal(Buffer.from(a, 'base64').length, 12 + Buffer.byteLength(LOCAL_TOKEN) + 16);
  assert.equal(decodeCredential(a, profile), LOCAL_TOKEN);
  for (const index of [0, 15, Buffer.from(a, 'base64').length - 1]) {
    const tampered = Buffer.from(a, 'base64'); tampered[index] ^= 1;
    assert.throws(() => decodeCredential(tampered.toString('base64'), profile), /trae_credential_invalid/);
  }
  assert.throws(() => decodeCredential(a, { ...profile, aad: Buffer.alloc(0) }), /trae_credential_invalid/);
  assert.throws(() => decodeCredential(a, { ...profile, key: Buffer.alloc(32) }), /trae_credential_invalid/);
});

test('malformed or plaintext credentials are rejected', () => {
  for (const value of ['', LOCAL_TOKEN, '!!!!', Buffer.alloc(28).toString('base64')]) {
    assert.throws(() => decodeCredential(value, profile), /trae_credential_invalid/);
  }
  assert.throws(() => encodeCredential(null, profile), /trae_credential_input_invalid/);
  assert.throws(() => encodeCredential('fixture', profile, Buffer.alloc(16)), /trae_credential_input_invalid/);
});

test('the unused empty SK still has an authenticated 28-byte native envelope', () => {
  const encoded = encodeCredential('', profile);
  assert.equal(encoded.length, 40);
  assert.equal(Buffer.from(encoded, 'base64').length, 28);
  assert.equal(decodeCredential(encoded, profile), '');
  const tampered = Buffer.from(encoded, 'base64'); tampered[27] ^= 1;
  assert.throws(() => decodeCredential(tampered.toString('base64'), profile), /trae_credential_invalid/);
});

test('credential cache stays stable across syncs and regenerates for a profile change', t => {
  const file = path.join(tmp(t), 'credential.json');
  const a = localCredential(file, { profile });
  assert.equal(localCredential(file, { profile }), a);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['ak', 'profile', 'version']);
  assert.equal(decodeCredential(saved.ak, profile), LOCAL_TOKEN);
  const next = { ...profile, id: 'synthetic-v2', aad: Buffer.from('next-auth-data') };
  const b = localCredential(file, { profile: next });
  assert.notEqual(b, a); assert.equal(decodeCredential(b, next), LOCAL_TOKEN);
  fs.writeFileSync(file, '{bad');
  assert.throws(() => localCredential(file, { profile }), /trae_credential_cache_unreadable/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad');
});

test('credential cache regenerates when the same profile selects invalid cached material', t => {
  const file = path.join(tmp(t), 'credential.json');
  const staleProfile = {
    ...profile,
    key: Buffer.alloc(32, 0x62),
    aad: Buffer.from('stale-auth-data'),
  };
  const stale = encodeCredential(LOCAL_TOKEN, staleProfile);
  fs.writeFileSync(file, JSON.stringify({ version: 1, profile: profile.id, ak: stale }));

  const repaired = localCredential(file, { profile });
  assert.notEqual(repaired, stale);
  assert.equal(decodeCredential(repaired, profile), LOCAL_TOKEN);
  assert.equal(decodeCredential(JSON.parse(fs.readFileSync(file, 'utf8')).ak, profile), LOCAL_TOKEN);

  const wrongPlaintext = encodeCredential('not-the-local-token', profile);
  fs.writeFileSync(file, JSON.stringify({ version: 1, profile: profile.id, ak: wrongPlaintext }));
  const replaced = localCredential(file, { profile });
  assert.notEqual(replaced, wrongPlaintext);
  assert.equal(decodeCredential(replaced, profile), LOCAL_TOKEN);
});

// A native-library fixture lays out the exact marker and hex run the scanner
// expects, but none of these bytes are a real client build.
const keyHex = seed => seed.repeat(64).slice(0, 64).replace(/[^0-9a-f]/g, '0');
const MATERIAL = {
  key: keyHex('a'),
  salt: 'fedcba9876543210abcd',
  aad: '0123456789',
};
const windowsHarnessMaterial = () => Buffer.from(MATERIAL.key + MATERIAL.salt + 'key too shortrandom too short');

function windowsAadInstructions(aad = MATERIAL.aad, slot = 0x20) {
  // mov word and dword zero, movabs and store, mov word, lea and block count.
  return Buffer.concat([
    Buffer.from([0x66, 0xc7, 0x44, 0x24, slot + 14, 0, 0, 0xc7, 0x44, 0x24, slot + 10, 0, 0, 0, 0, 0x48, 0xb8]),
    Buffer.from(aad.slice(0, 8)),
    Buffer.from([0x48, 0x89, 0x44, 0x24, slot, 0x66, 0xc7, 0x44, 0x24, slot + 8]),
    Buffer.from(aad.slice(8)),
    Buffer.from([0x48, 0x8d, 0x54, 0x24, slot, 0x41, 0xb8, 0x01, 0, 0, 0]),
  ]);
}

function windowsLibraries(root, { harnessOnly = false } = {}) {
  const app = path.join(root, 'Programs/Trae CN/resources/app');
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  const data = harnessOnly ? Buffer.concat([windowsAadInstructions(), windowsHarnessMaterial()]) : windowsHarnessMaterial();
  fs.writeFileSync(path.join(modules, 'harness.dll'), data);
  if (!harnessOnly) {
    fs.writeFileSync(path.join(modules, 'ai_agent.dll'),
      `${MATERIAL.key}${MATERIAL.aad}${MATERIAL.salt}apps\\icube_server_rs\\crates\\llm-client\\src\\crypto\\crypto.rs`);
  }
  const digest = filename => createHash('sha256').update(fs.readFileSync(path.join(modules, filename))).digest('hex');
  return { app, modules, harness: digest('harness.dll'), legacy: harnessOnly ? null : digest('ai_agent.dll') };
}
function writeProduct(app, product) {
  fs.writeFileSync(path.join(app, 'product.json'), JSON.stringify(product));
}

/**
 * 创建 macOS harness-only 测试目录，返回应用目录、模块目录和库文件路径。
 */
function darwinHarnessOnlyApp(t, version) {
  const home = tmp(t, 'trae-darwin-harness-only-');
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  writeProduct(app, { appVersion: version, applicationName: 'trae-cn' });
  return { home, app, modules, file: path.join(modules, 'libharness.dylib') };
}

/**
 * 根据材料、AAD 和版本生成 harness-only 测试库内容。
 */
function darwinHarnessOnlyBytes(key, aad, salt, version) {
  const leading = version === '3.4.38' ? 'a' : '';
  return Buffer.from(`random too shortprefix${leading}${key}${aad}${salt}key too short`);
}

/**
 * 从测试材料派生 AES 密钥和 AAD；可选择覆盖密钥十六进制文本。
 */
const derivedKey = (hex = MATERIAL.key) => {
  const key = Buffer.from(hex, 'hex'), salt = Buffer.from(MATERIAL.salt, 'hex');
  for (let i = 0; i < 8; i++) key[i] ^= salt[i];
  return { key, aad: Buffer.from(MATERIAL.aad) };
};

test('released builds pin the hashes of their credential libraries', () => {
  const source = fs.readFileSync(new URL('../trae-local-token.mjs', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('const VERIFIED_BUILDS'), source.indexOf('let cachedProfile'));
  for (const version of ['3.4.18', '3.4.20', '3.4.24', '3.4.25', '3.4.28', '3.4.20-darwin', '3.4.28-darwin']) {
    assert.match(block, new RegExp(`'${version.replaceAll('.', '\\.')}':\\s*\\{\\s*harness: '[a-f0-9]{64}',\\s*legacy: '[a-f0-9]{64}'`));
  }
  for (const version of ['3.4.33', '3.4.37', '3.4.38', '3.4.42', '3.4.32-darwin']) {
    assert.match(block, new RegExp(`'${version.replaceAll('.', '\\.')}':\\s*\\{\\s*harness: '[a-f0-9]{64}',\\s*legacy: null`));
  }
});

test('a verified build still rejects tampered libraries', t => {
  const local = tmp(t, 'trae-unverified-build-');
  const { app, modules } = windowsLibraries(local);
  for (const version of ['3.4.18', '3.4.20', '3.4.24', '3.4.25', '3.4.28']) {
    writeProduct(app, { appVersion: version, applicationName: 'trae-cn' });
    assert.throws(() => readNativeCredentialProfile({ local }), /trae_credential_build_unsupported/, version);
  }
  // Changing even one byte of either library also fails the verified channel.
  fs.appendFileSync(path.join(modules, 'ai_agent.dll'), 'x');
  writeProduct(app, { appVersion: '3.4.28', applicationName: 'trae-cn' });
  assert.throws(() => readNativeCredentialProfile({ local }), /trae_credential_build_unsupported/);
});

test('evergreen 3.4.x reads both libraries and derives the same key the client uses', t => {
  const local = tmp(t, 'trae-evergreen-');
  const { app } = windowsLibraries(local);
  writeProduct(app, { appVersion: '3.4.26', applicationName: 'trae-cn' });
  const profile = readNativeCredentialProfile({ local });
  assert.equal(profile.verified, false); assert.equal(profile.trust, 'evergreen');
  assert.equal(profile.version, '3.4.26'); assert.equal(profile.platform, 'win32');
  assert.match(profile.id, /^trae-cn-3\.4\.26:[a-f0-9]{64}$/);
  assert.match(profile.digests.harness, /^[a-f0-9]{64}$/);
  const expected = derivedKey();
  assert.deepEqual(profile.key, expected.key); assert.deepEqual(profile.aad, expected.aad);
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, profile), profile), LOCAL_TOKEN);
  assert.equal(decodeCredential(encodeCredential('', profile), profile), '');
});

test('strict mode and non-trae-cn products refuse before reading codec material', t => {
  const local = tmp(t, 'trae-unknown-version-');
  const { app } = windowsLibraries(local);
  for (const [product, strict] of [
    [{ appVersion: '3.4.26', applicationName: 'trae-cn' }, true],
    [{ appVersion: '4.0.0', applicationName: 'trae-cn' }, false],
    [{ appVersion: '3.4.26', applicationName: 'code-oss' }, false],
    [{ appVersion: '3.4.33', applicationName: 'trae' }, false],
    [{ appVersion: '3.4.28', applicationName: 'trae' }, true],
    [{ appVersion: '3.4.26' }, true],
  ]) {
    writeProduct(app, product);
    assert.throws(() => readNativeCredentialProfile({ local, strict }), /trae_credential_version_unsupported/);
  }
  const file = path.join(app, 'product.json');
  for (const product of [{ appVersion: '' }, { appVersion: 3.426 }, {}]) {
    fs.writeFileSync(file, JSON.stringify(product));
    assert.throws(() => readNativeCredentialProfile({ local }), /trae_credential_version_unsupported/);
  }
});

test('a future Windows harness-only build derives AAD across read boundaries', t => {
  const local = tmp(t);
  const { app, modules } = windowsLibraries(local, { harnessOnly: true });
  writeProduct(app, { appVersion: '3.4.34', applicationName: 'trae-cn' });
  const chunk = 1024 * 1024;
  const code = windowsAadInstructions(MATERIAL.aad, 0x38);
  const material = windowsHarnessMaterial();
  const bytes = Buffer.concat([Buffer.alloc(chunk - 9), code,
    Buffer.alloc(chunk + 18 - code.length - material.length), material]);
  fs.writeFileSync(path.join(modules, 'harness.dll'), bytes);
  // Another module can be present in the directory without affecting the profile.
  fs.writeFileSync(path.join(modules, 'toolhost.dll'), 'unrelated fixture');
  const parsed = readNativeCredentialProfile({ local });
  const expected = derivedKey();
  assert.equal(parsed.trust, 'evergreen');
  assert.deepEqual(parsed.digests, { harness: createHash('sha256').update(bytes).digest('hex'), legacy: null });
  assert.deepEqual(parsed.key, expected.key);
  assert.deepEqual(parsed.aad, expected.aad);
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, expected), parsed), LOCAL_TOKEN);
  assert.throws(() => readNativeCredentialProfile({ local, strict: true }), /trae_credential_version_unsupported/);
});

test('Windows fails closed for a malformed, missing, or ambiguous harness-only profile', t => {
  const local = tmp(t);
  const { app, modules } = windowsLibraries(local, { harnessOnly: true });
  writeProduct(app, { appVersion: '3.4.34', applicationName: 'trae-cn' });
  const file = path.join(modules, 'harness.dll');
  const material = windowsHarnessMaterial(), code = windowsAadInstructions();
  const wrongSlot = Buffer.from(code);
  wrongSlot[4]++;
  const invalidMaterial = Buffer.from(material);
  invalidMaterial[0] |= 0x80;
  for (const bytes of [
    Buffer.concat([material, Buffer.from(MATERIAL.aad)]),
    Buffer.concat([material, wrongSlot]),
    Buffer.concat([material, windowsAadInstructions('not-digits')]),
    Buffer.concat([material, code, code]),
    Buffer.concat([material, material, code]),
    Buffer.concat([invalidMaterial, code]),
    code,
  ]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => readNativeCredentialProfile({ local }), /trae_credential_profile_unknown/);
  }
  fs.unlinkSync(file);
  assert.throws(() => readNativeCredentialProfile({ local }), /trae_credential_layout_unsupported/);
});

test('pinned Windows builds require their expected library layout and digest', t => {
  const local = tmp(t);
  const { app, modules } = windowsLibraries(local, { harnessOnly: true });
  for (const version of ['3.4.28', '3.4.33', '3.4.37', '3.4.38', '3.4.42']) {
    writeProduct(app, { appVersion: version, applicationName: 'trae-cn' });
    assert.throws(() => readNativeCredentialProfile({ local, strict: true }), /trae_credential_build_unsupported/);
  }
  const legacy = path.join(modules, 'ai_agent.dll');
  fs.mkdirSync(legacy);
  assert.throws(() => readNativeCredentialProfile({ local }), /trae_credential_layout_unsupported/);
});

test('the harness-only build cache requires independent proof and an exact layout match', async t => {
  const local = tmp(t);
  const { app, modules, harness } = windowsLibraries(local, { harnessOnly: true });
  const cacheFile = path.join(local, 'verified-builds.json');
  const version = '3.4.34';
  writeProduct(app, { appVersion: version, applicationName: 'trae-cn' });
  const profile = readNativeCredentialProfile({ local, cacheFile });
  assert.throws(() => verifyCredentialProfileAgainstCatalog(profile, [], { cacheFile, allowEmpty: true }),
    /trae_credential_empty_catalog_unverified/);
  assert.throws(() => verifyCredentialProfileAgainstCatalog(profile, [{ ak: 'invalid' }], { cacheFile }),
    /trae_credential_key_unverified/);
  assert.equal(fs.existsSync(cacheFile), false);
  const ak = encodeCredential(LOCAL_TOKEN, derivedKey());
  assert.equal(verifyCredentialProfileAgainstCatalog(profile, [{ ak }], { cacheFile }).trust, 'cryptographically_verified');
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  const entry = cache.builds['win32:3.4.34'];
  assert.deepEqual(entry, { version, platform: 'win32', harness, legacy: null, verifiedAt: entry.verifiedAt });
  assert.ok(Number.isFinite(Date.parse(entry.verifiedAt)));

  const fresh = (await import('../trae-local-token.mjs?harness-only-cache')).readNativeCredentialProfile;
  assert.equal(fresh({ local, cacheFile }).trust, 'cached');
  // An old entry with a legacy checksum cannot vouch for the single DLL.
  entry.legacy = 'f'.repeat(64);
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  const next = (await import('../trae-local-token.mjs?harness-only-cache-new-process')).readNativeCredentialProfile;
  assert.equal(next({ local, cacheFile }).trust, 'evergreen');
  entry.legacy = null;
  fs.writeFileSync(cacheFile, JSON.stringify(cache));
  fs.appendFileSync(path.join(modules, 'harness.dll'), 'changed hash');
  assert.equal(fresh({ local, cacheFile }).trust, 'evergreen');
});

test('an evergreen profile is proven by an existing ak, then cached without key material', t => {
  const root = tmp(t, 'trae-evergreen-verify-');
  const { app } = windowsLibraries(root);
  const cacheFile = path.join(root, '.config/magpie-trae/verified-builds.json');
  writeProduct(app, { appVersion: '3.4.26', applicationName: 'trae-cn' });
  const profile = readNativeCredentialProfile({ local: root, cacheFile });
  assert.equal(profile.verified, false);
  const ak = encodeCredential(LOCAL_TOKEN, profile);
  const entries = [{ id: '1', ak: 'not-a-valid-envelope' }, { id: '2', ak: encodeCredential('someone-else', profile) }, { id: '3', ak }, { id: '4', ak: '' }];
  const result = verifyCredentialProfileAgainstCatalog(profile, entries, { cacheFile });
  assert.deepEqual(result, { ok: true, trust: 'cryptographically_verified', matched: 2 });
  assert.equal(profile.verified, true); assert.equal(profile.trust, 'cryptographically_verified');

  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cached.version, 1);
  assert.deepEqual(Object.keys(cached.builds), ['win32:3.4.26']);
  assert.deepEqual(Object.keys(cached.builds['win32:3.4.26']).sort(), ['harness', 'legacy', 'platform', 'verifiedAt', 'version']);
  assert.equal(cached.builds['win32:3.4.26'].harness, profile.digests.harness);
  assert.equal(cached.builds['win32:3.4.26'].legacy, profile.digests.legacy);
  const raw = fs.readFileSync(cacheFile, 'utf8').toLowerCase();
  const forbidden = [MATERIAL.key.toLowerCase(), MATERIAL.salt.toLowerCase(), MATERIAL.aad, LOCAL_TOKEN.toLowerCase(),
    profile.key.toString('hex'), profile.key.toString('base64').toLowerCase(), profile.aad.toString('utf8').toLowerCase()];
  for (const value of forbidden) assert.equal(raw.includes(value), false, `cache leaked ${value.slice(0, 8)}`);
  if (process.platform !== 'win32') assert.equal(fs.statSync(cacheFile).mode & 0o777, 0o600);
});

test('the cache only covers the exact build it proved and is revalidated on read', async t => {
  const root = tmp(t, 'trae-evergreen-cache-');
  const { app, modules } = windowsLibraries(root);
  const cacheFile = path.join(root, 'verified-builds.json');
  writeProduct(app, { appVersion: '3.4.26', applicationName: 'trae-cn' });
  const first = readNativeCredentialProfile({ local: root, cacheFile });
  recordVerifiedBuild(cacheFile, first);
  // A fresh module instance is the next process: the cache alone promotes it.
  const fresh = (await import(`../trae-local-token.mjs?cache=${Date.now()}`)).readNativeCredentialProfile;
  const cached = fresh({ local: root, cacheFile });
  assert.equal(cached.trust, 'cached'); assert.equal(cached.verified, true);
  assert.equal(cached.key.toString('hex'), first.key.toString('hex'));

  // A tampered library keeps its version string but no longer matches the cache.
  fs.appendFileSync(path.join(modules, 'ai_agent.dll'), 'tamper');
  const changed = fresh({ local: root, cacheFile });
  assert.equal(changed.trust, 'evergreen'); assert.equal(changed.verified, false);
  assert.notEqual(changed.digests.legacy, first.digests.legacy);

  // A cached entry recorded against another build does not transfer.
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 1, builds: { 'win32:3.4.27': {
    version: '3.4.27', platform: 'win32', harness: first.digests.harness, legacy: first.digests.legacy, verifiedAt: 'x' } } }));
  assert.equal(fresh({ local: root, cacheFile }).trust, 'evergreen');
  fs.writeFileSync(cacheFile, '{bad');
  assert.equal(fresh({ local: root, cacheFile }).trust, 'evergreen');
});

test('an existing ak that fails decryption is a circuit breaker with no cache write', t => {
  const root = tmp(t, 'trae-evergreen-breaker-');
  const { app } = windowsLibraries(root);
  const cacheFile = path.join(root, 'verified-builds.json');
  writeProduct(app, { appVersion: '3.4.26', applicationName: 'trae-cn' });
  const profile = readNativeCredentialProfile({ local: root, cacheFile });
  const other = { key: Buffer.alloc(32, 0x7a), aad: Buffer.from('different') };
  assert.throws(() => verifyCredentialProfileAgainstCatalog(profile, [{ ak: encodeCredential(LOCAL_TOKEN, other) }], { cacheFile }),
    /trae_credential_key_unverified/);
  assert.equal(profile.verified, false); assert.equal(profile.trust, 'evergreen');
  assert.equal(fs.existsSync(cacheFile), false);
  for (const entries of [[{ ak: 'invalid-value' }], [{ ak: LOCAL_TOKEN }], [{ ak: Buffer.alloc(28).toString('base64') }]]) {
    assert.throws(() => verifyCredentialProfileAgainstCatalog(profile, entries, { cacheFile }), /trae_credential_key_unverified/);
  }
});

test('an empty account catalog is provisional only when allowed', t => {
  const root = tmp(t, 'trae-empty-catalog-');
  const { app } = windowsLibraries(root);
  const cacheFile = path.join(root, 'verified-builds.json');
  writeProduct(app, { appVersion: '3.4.26', applicationName: 'trae-cn' });
  const profile = readNativeCredentialProfile({ local: root, cacheFile });
  assert.deepEqual(verifyCredentialProfileAgainstCatalog(profile, [], { allowEmpty: true, cacheFile }),
    { ok: true, trust: 'empty_catalog_provisional', provisional: true });
  assert.equal(profile.verified, false); assert.equal(fs.existsSync(cacheFile), false);
  for (const entries of [[], [{ ak: '' }, { ak: '   '.trim() }], undefined]) {
    assert.throws(() => verifyCredentialProfileAgainstCatalog(profile, entries, { allowEmpty: false, cacheFile }),
      /trae_credential_empty_catalog_unverified/);
  }
});

test('a verified or cached profile skips catalog verification entirely', () => {
  const verified = { id: 'synthetic-verified', key: Buffer.alloc(32, 0x61), aad: Buffer.from('fixture'),
    verified: true, trust: 'verified' };
  assert.deepEqual(verifyCredentialProfileAgainstCatalog(verified, []), { ok: true, trust: 'verified' });
  assert.deepEqual(verifyCredentialProfileAgainstCatalog({ ...verified, trust: 'cached' }, []), { ok: true, trust: 'cached' });
  assert.deepEqual(verifyCredentialProfileAgainstCatalog({ ...verified, trust: 'cryptographically_verified' }, []),
    { ok: true, trust: 'cryptographically_verified' });
});

test('the macOS scanner needs identical 94-character runs in both dylibs', t => {
  const home = tmp(t, 'trae-darwin-');
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  const material = `${MATERIAL.key}${MATERIAL.aad}${MATERIAL.salt}`;
  assert.equal(material.length, 94);
  fs.writeFileSync(path.join(app, 'product.json'), JSON.stringify({ appVersion: '3.4.26', applicationName: 'trae-cn' }));
  // The harness marker is followed by unrelated literals, then the 94-character
  // run; the gap is build-dependent (8 bytes on 3.4.20, 206 on 3.4.28), so the
  // scanner must not depend on a fixed skip. The legacy library keeps the whole
  // run immediately before its marker.
  fs.writeFileSync(path.join(modules, 'libharness.dylib'), `random too short${'FIXTURE0'}${material}`);
  fs.writeFileSync(path.join(modules, 'libai_agent.dylib'), `${material}ciphertext too short`);
  const profile = readNativeCredentialProfile({ platform: 'darwin', home });
  assert.equal(profile.platform, 'darwin'); assert.equal(profile.trust, 'evergreen');
  assert.equal(profile.id.startsWith('trae-cn-3.4.26-darwin:'), true);
  const expected = derivedKey();
  assert.deepEqual(profile.key, expected.key); assert.deepEqual(profile.aad, expected.aad);
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, profile), profile), LOCAL_TOKEN);

  // A wider gap, as shipped by 3.4.28, still resolves to the same run.
  const wide = 'x'.repeat(206);
  fs.writeFileSync(path.join(modules, 'libharness.dylib'), `random too short${wide}${material}`);
  const shifted = readNativeCredentialProfile({ platform: 'darwin', home });
  assert.deepEqual(shifted.key, expected.key);
  assert.deepEqual(shifted.aad, expected.aad);

  // A one-character divergence is rejected before any key is derived.
  const divergent = `${material.slice(0, 93)}${material.endsWith('d') ? 'e' : 'd'}ciphertext too short`;
  fs.writeFileSync(path.join(modules, 'libai_agent.dylib'), divergent);
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home }), /trae_credential_profile_unknown/);
  // The strict guard still demands a whitelisted macOS build.
  fs.writeFileSync(path.join(modules, 'libai_agent.dylib'), `${material}ciphertext too short`);
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home, strict: true }), /trae_credential_version_unsupported/);
});

test('the macOS harness must carry the legacy run near its marker', t => {
  const home = tmp(t, 'trae-darwin-harness-');
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  const material = `${MATERIAL.key}${MATERIAL.aad}${MATERIAL.salt}`;
  fs.writeFileSync(path.join(app, 'product.json'), JSON.stringify({ appVersion: '3.4.26', applicationName: 'trae-cn' }));
  fs.writeFileSync(path.join(modules, 'libai_agent.dylib'), `${material}ciphertext too short`);

  // Missing from the harness entirely.
  fs.writeFileSync(path.join(modules, 'libharness.dylib'), `random too short${'FIXTURE0'}`);
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home }), /trae_credential_profile_unknown/);

  // Present twice past the marker, so the location is ambiguous.
  fs.writeFileSync(path.join(modules, 'libharness.dylib'),
    `random too short${material}${'FIXTURE0'}${material}`);
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home }), /trae_credential_profile_unknown/);

  // Present, but far outside the window a shifted run could occupy.
  fs.writeFileSync(path.join(modules, 'libharness.dylib'), `random too short${'x'.repeat(8192)}${material}`);
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home }), /trae_credential_profile_unknown/);
});

test('a macOS harness-only build derives the credential run between both markers', t => {
  const home = tmp(t, 'trae-darwin-harness-only-');
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  const material = `${MATERIAL.key}${MATERIAL.aad}${MATERIAL.salt}`;
  assert.equal(material.length, 94);
  const harness = Buffer.from(`random too short${'FIXTURE0'}${material}key too short`);
  fs.writeFileSync(path.join(modules, 'libharness.dylib'), harness);
  writeProduct(app, { appVersion: '3.4.34', applicationName: 'trae-cn' });
  const profile = readNativeCredentialProfile({ platform: 'darwin', home });
  const expected = derivedKey();
  assert.equal(profile.platform, 'darwin');
  assert.equal(profile.trust, 'evergreen');
  assert.deepEqual(profile.digests, { harness: createHash('sha256').update(harness).digest('hex'), legacy: null });
  assert.deepEqual(profile.key, expected.key);
  assert.deepEqual(profile.aad, expected.aad);
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, profile), profile), LOCAL_TOKEN);
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home, strict: true }), /trae_credential_version_unsupported/);

  const chunk = 1024 * 1024;
  const bytes = Buffer.concat([Buffer.alloc(chunk - 9), harness]);
  fs.writeFileSync(path.join(modules, 'libharness.dylib'), bytes);
  const acrossBoundaries = readNativeCredentialProfile({ platform: 'darwin', home });
  assert.deepEqual(acrossBoundaries.key, expected.key);
  assert.deepEqual(acrossBoundaries.aad, expected.aad);
});

test('macOS arm64 keeps the unshifted run when an adjacent hex digit also forms a match', t => {
  const { home, app, file } = darwinHarnessOnlyApp(t, '3.4.39');
  const key = '0123456789abcdef'.repeat(3) + '0123456789012345';
  const material = key + MATERIAL.aad + MATERIAL.salt;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.alloc(1024 * 1024 - 60), Buffer.from(`random too shortprefixf${material}key too short`),
  ]));
  const p = readNativeCredentialProfile({ platform: 'darwin', home });
  const expected = derivedKey(key);
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, expected), p), LOCAL_TOKEN);
  assert.equal(p.verified, false);
  writeProduct(app, { appVersion: '3.4.38', applicationName: 'trae-cn' });
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home }), /trae_credential_build_unsupported/);
});

test('macOS 3.4.33 preserves the unshifted credential run for cached credentials', t => {
  const { home, file } = darwinHarnessOnlyApp(t, '3.4.33');
  const key = '1'.repeat(64);
  const bytes = Buffer.from(`random too shortprefixf${key}${MATERIAL.aad}${MATERIAL.salt}key too short`);
  fs.writeFileSync(file, bytes);
  const expected = derivedKey(key);
  const cached = encodeCredential(LOCAL_TOKEN, expected);
  const profile = readNativeCredentialProfile({ platform: 'darwin', home });
  assert.deepEqual(profile.key, expected.key);
  assert.deepEqual(profile.aad, expected.aad);
  assert.equal(decodeCredential(cached, profile), LOCAL_TOKEN);
  assert.deepEqual(profile.digests, { harness: createHash('sha256').update(bytes).digest('hex'), legacy: null });
});

test('macOS 3.4.38 selects the shifted credential run', t => {
  const { home, file } = darwinHarnessOnlyApp(t, '3.4.38');
  const key = '0123456789abcdef'.repeat(3) + '0123456789012345';
  const bytes = darwinHarnessOnlyBytes(key, MATERIAL.aad, MATERIAL.salt, '3.4.38');
  fs.writeFileSync(file, bytes);
  const expected = derivedKey(key);
  const cached = encodeCredential(LOCAL_TOKEN, expected);

  // The synthetic fixture cannot have the official 3.4.38 dylib digest. Keep
  // the real product version and parser path while substituting only that
  // public digest, so a wrong material selection still fails authenticated
  // decryption below.
  const originalCreateHash = crypto.createHash;
  crypto.createHash = (...args) => {
    const hash = originalCreateHash(...args);
    hash.digest = () => 'fcbc325566aef1fc4c7783699075d5a14757c078782372e1bb9b2031863fb412';
    return hash;
  };
  syncBuiltinESMExports();
  try {
    const profile = readNativeCredentialProfile({ platform: 'darwin', home });
    assert.deepEqual(profile.key, expected.key);
    assert.deepEqual(profile.aad, expected.aad);
    assert.equal(decodeCredential(cached, profile), LOCAL_TOKEN);
    assert.equal(profile.trust, 'verified');
  } finally {
    crypto.createHash = originalCreateHash;
    syncBuiltinESMExports();
  }
});

test('macOS Intel uses the installed architecture and rejects ambiguous or unpinned bytes', t => {
  const home = tmp(t);
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  writeProduct(app, { appVersion: '3.4.39', applicationName: 'trae-cn' });
  const file = path.join(modules, 'libharness.dylib');
  const header = Buffer.from('cffaedfe07000001', 'hex');
  const code = Buffer.concat([
    Buffer.from('66c745ce0000c745ca0000000048b8', 'hex'), Buffer.from(MATERIAL.aad.slice(0, 8)),
    Buffer.from('488945c066c745c8', 'hex'), Buffer.from(MATERIAL.aad.slice(8)),
    Buffer.from('488d75c0ba01000000', 'hex'),
  ]);
  const region = Buffer.from(`random too short${MATERIAL.key}${MATERIAL.salt}key too short`);
  const read = () => readNativeCredentialProfile({ platform: 'darwin', home });
  for (const bytes of [[header, region], [header, code, code, region]]) {
    fs.writeFileSync(file, Buffer.concat(bytes));
    assert.throws(read, /trae_credential_profile_unknown/);
  }
  fs.writeFileSync(file, Buffer.concat([header, code, region]));
  const p = read();
  assert.equal(decodeCredential(encodeCredential(LOCAL_TOKEN, p), derivedKey()), LOCAL_TOKEN);
  assert.equal(p.verified, false);
  writeProduct(app, { appVersion: '3.4.38', applicationName: 'trae-cn' });
  assert.throws(read, /trae_credential_build_unsupported/);
});

test('a macOS harness-only build fails closed for malformed material', t => {
  const home = tmp(t);
  const app = path.join(home, 'Applications/Trae CN.app/Contents/Resources/app');
  const modules = path.join(app, 'modules/ai-agent');
  fs.mkdirSync(modules, { recursive: true });
  const file = path.join(modules, 'libharness.dylib');
  writeProduct(app, { appVersion: '3.4.34', applicationName: 'trae-cn' });
  const material = `${MATERIAL.key}${MATERIAL.aad}${MATERIAL.salt}`;
  const cases = [
    `${material}key too short`,
    `random too short${material}`,
    `random too short${'FIXTURE0'}key too short`,
    `random too short${material}${'FIXTURE0'}${material}key too short`,
    `random too shortprefixf${'1'.repeat(64)}${MATERIAL.aad}${MATERIAL.salt}fkey too short`,
    `random too short${'x'.repeat(8192)}${material}key too short`,
  ];
  for (const bytes of cases) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home }), /trae_credential_profile_unknown/);
  }
  fs.unlinkSync(file);
  assert.throws(() => readNativeCredentialProfile({ platform: 'darwin', home }), /trae_credential_layout_unsupported/);
});
