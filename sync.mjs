import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { TraeAPI, readSession, ORIGIN } from './trae-api.mjs';
import { LOCAL_TOKEN } from './bridge.mjs';
import { readUpdateStatus } from './updater.mjs';
import { syncPaths, accountJournalPath, validateAccountHash } from './state-paths.mjs';
import { encodeCredential, decodeCredential, localCredential, readNativeCredentialProfile,
  recordVerifiedBuild, verifyCredentialProfileAgainstCatalog } from './trae-local-token.mjs';

const CREDENTIAL_FORMAT = 2; // Both AK and empty SK use native envelopes.
const WINDOWS_RENAME_RETRIES = 5;
const WINDOWS_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

export { syncPaths };

function read(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw new Error('sync_file_unreadable'); }
}
function shortBackoff(attempt) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(50, 5 * (attempt + 1)));
}
function renameWithRetry(source, destination, { platform = process.platform, renameSync = fs.renameSync } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(source, destination); return; }
    catch (error) {
      if (platform !== 'win32' || !WINDOWS_RENAME_ERRORS.has(error.code) || attempt >= WINDOWS_RENAME_RETRIES) throw error;
      shortBackoff(attempt);
    }
  }
}
export function write(file, value, { platform = process.platform, renameSync = fs.renameSync } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    renameWithRetry(temporary, file, { platform, renameSync });
  } finally { fs.rmSync(temporary, { force: true }); }
}
function lock(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = randomUUID();
  const attempt = () => {
    try { fs.writeFileSync(file, JSON.stringify({ pid: process.pid, key }), { flag: 'wx', mode: 0o600 }); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const current = read(file);
      if (!Number.isInteger(current?.pid) || current.pid <= 0) throw new Error('sync_lock_invalid');
      try { process.kill(current.pid, 0); throw new Error('sync_busy'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; fs.unlinkSync(file); attempt(); }
    }
  };
  attempt();
  return () => { if (read(file)?.key === key) fs.unlinkSync(file); };
}

function journalPath(paths, accountHash) {
  validateAccountHash(accountHash);
  return typeof paths.journal === 'function' ? paths.journal(accountHash) : accountJournalPath(path.dirname(paths.state), accountHash);
}

function journalFilePattern(paths) {
  const base = path.basename(paths.state, path.extname(paths.state)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${base}\\.([a-f0-9]{64})\\.json$`);
}

export function journalFiles(paths = syncPaths()) {
  let names;
  try { names = fs.readdirSync(path.dirname(paths.state)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const pattern = journalFilePattern(paths);
  return names.filter(name => pattern.test(name)).map(name => path.join(path.dirname(paths.state), name));
}

export function hasJournal(paths = syncPaths()) {
  return fs.existsSync(paths.state) || journalFiles(paths).length > 0;
}

function journalAccount(state) {
  return validateAccountHash(state?.account);
}

function emptyJournal(account) {
  return { version: 2, account, entries: {}, pending: null };
}

function readAccountJournal(paths, account) {
  const state = read(journalPath(paths, account), null);
  if (!state) return null;
  if (journalAccount(state) !== account) throw new Error('sync_journal_account_mismatch');
  return state;
}

function archiveActiveJournal(paths, state) {
  const account = journalAccount(state);
  const destination = journalPath(paths, account);
  if (fs.existsSync(destination)) {
    write(destination, state);
    fs.rmSync(paths.state, { force: true });
  } else renameWithRetry(paths.state, destination);
  return destination;
}

function activateJournal(paths, state, account) {
  if (journalAccount(state) !== account) throw new Error('sync_journal_account_mismatch');
  write(paths.state, state);
  fs.rmSync(journalPath(paths, account), { force: true });
  return state;
}

function selectJournal(paths, legacy, account) {
  if (legacy) {
    const owner = journalAccount(legacy);
    if (owner === account) return legacy;
    // Validate the destination before moving the old active journal, so a
    // malformed archive cannot leave the active journal half-transitioned.
    const current = readAccountJournal(paths, account);
    archiveActiveJournal(paths, legacy);
    return current ? activateJournal(paths, current, account) : emptyJournal(account);
  }
  const current = readAccountJournal(paths, account);
  return current ? activateJournal(paths, current, account) : null;
}

export function resetJournal({ paths = syncPaths() } = {}) {
  const unlock = lock(paths.lock);
  try {
    const state = read(paths.state, null);
    let account, archive;
    if (state) {
      account = journalAccount(state);
      archive = archiveActiveJournal(paths, state);
    }
    // The documented recovery clears the interrupted operation only. Journaled
    // entries stay, so a later disconnect can still withdraw or restore them;
    // the next sync re-derives everything from the catalog read.
    const clearedPending = [];
    for (const file of journalFiles(paths)) {
      const journal = read(file, null);
      if (!journal?.pending) continue;
      if (journalAccount(journal) !== path.basename(file).split('.')[1]) throw new Error('sync_journal_account_mismatch');
      journal.pending = null;
      write(file, journal);
      clearedPending.push(file);
    }
    const updatedAt = new Date().toISOString();
    write(paths.status, { state: 'disconnected', models: 0, code: 'journal_reset', updatedAt });
    return { state: archive ? 'archived' : 'not_found', ...(account ? { account } : {}), ...(archive ? { archive } : {}),
      clearedPending, updatedAt };
  } finally { unlock(); }
}

export function modelRequest(model, endpoint, ak) {
  if (typeof ak !== 'string' || !ak) throw new Error('trae_credential_required');
  const levels = [...new Set(model.efforts || [])].filter(v => typeof v === 'string' && v !== 'default');
  const params = { thinking_enable: levels.length ? 1 : 0 };
  if (model.context > 0) params.prompt_max_tokens = model.context;
  if (model.output > 0) params.max_tokens = model.output;
  if (levels.length) params.reasoning_param = { parameter: 'reasoning_effort', values: ['default', ...levels] };
  return { ak, provider: 'custom_openai_compatible', model_name: model.id,
    is_custom: true, auth_type: 0, region: '', sk: '', base_url: endpoint, custom_model_type: '',
    config_detail: { multimodal: !!model.images, model_hyper_params: params, max_turn: 500 },
    display_name: `${model.name || model.id} · Magpie`.slice(0, 64) };
}

function legacyFingerprint(entry) {
  return JSON.stringify({ model: entry.model, name: entry.name, baseURL: entry.baseURL, status: entry.status, detail: entry.detail });
}
function fingerprint(entry) {
  return JSON.stringify({ configuration: legacyFingerprint(entry),
    credential: createHash('sha256').update(String(entry.ak || '')).digest('hex') });
}
function matching(entry, request) {
  return entry.model === request.model_name && entry.provider === request.provider && entry.baseURL === request.base_url;
}
const reportedStaleReasoning = new Set();
function cloneDetail(detail) {
  return JSON.parse(JSON.stringify(detail));
}
/**
 * Trae 3.4.46 keeps the reasoning_param an earlier update wrote when a later
 * update turns thinking off. Only that known leftover may be ignored: the value
 * must be the one this plugin recorded for the entry, so a hand edit of the
 * field is never mistaken for the leftover and swallowed.
 */
function keepsKnownStaleReasoning(entry, request, previous) {
  const params = entry?.detail?.model_hyper_params;
  const target = request?.config_detail?.model_hyper_params;
  const known = previous?.model_hyper_params?.reasoning_param;
  if (!params || !target || known === undefined) return false;
  if (params.thinking_enable !== 0 || target.thinking_enable !== 0) return false;
  if (!Object.hasOwn(params, 'reasoning_param') || Object.hasOwn(target, 'reasoning_param')) return false;
  if (!isDeepStrictEqual(params.reasoning_param, known)) return false;
  const signature = JSON.stringify(params);
  if (!reportedStaleReasoning.has(signature)) {
    reportedStaleReasoning.add(signature);
    console.log('Trae model sync: ignoring the stale reasoning_param this plugin wrote before thinking was disabled');
  }
  return true;
}
function withoutReasoning(detail) {
  const clone = cloneDetail(detail);
  const params = clone?.model_hyper_params;
  if (params && Object.hasOwn(params, 'reasoning_param')) delete params.reasoning_param;
  return clone;
}
/**
 * The detail this plugin last recorded for a journaled entry. A journal that
 * predates the fingerprint format carries no usable detail.
 */
function recordedDetail(managed) {
  if (typeof managed?.last === 'string') {
    try {
      const outer = JSON.parse(managed.last);
      const inner = typeof outer?.configuration === 'string' ? JSON.parse(outer.configuration) : outer;
      if (inner?.detail) return inner.detail;
    } catch { /* A journal that predates the fingerprint format has no detail. */ }
  }
  return managed?.before?.detail ?? null;
}
/**
 * Evidence that this plugin wrote an entry: its ak is the local bridge
 * credential this plugin uses. Provider, base URL and the display-name suffix
 * are not evidence, because a user can create an entry that looks the same.
 */
function pluginOwned(ak, ownAK, profile) {
  if (typeof ak !== 'string' || !ak) return false;
  if (typeof ownAK === 'string' && ak === ownAK) return true;
  if (!profile) return false;
  try { return decodeCredential(ak, profile) === LOCAL_TOKEN; } catch { return false; }
}
/**
 * Compare a catalog entry with the requested configuration. `previous` is the
 * detail this plugin recorded for the entry; it is the only evidence that a
 * leftover reasoning_param is ours.
 */
function desiredMatches(entry, request, status = true, previous = null) {
  if (!matching(entry, request) || entry.ak !== request.ak || entry.name !== request.display_name || entry.status !== status) return false;
  if (isDeepStrictEqual(cloneDetail(entry.detail), cloneDetail(request.config_detail))) return true;
  if (!keepsKnownStaleReasoning(entry, request, previous)) return false;
  return isDeepStrictEqual(withoutReasoning(entry.detail), withoutReasoning(request.config_detail));
}
function updateBody(entry, request, status = true) {
  return { action: 'update', id: Number(entry.id), ...(entry.ak !== request.ak ? { ak: request.ak } : {}), provider: request.provider,
    model_name: request.model_name, status, auth_type: request.auth_type || 0,
    region: request.region || '', sk: request.sk || '', base_url: request.base_url,
    custom_model_type: request.custom_model_type || '', config_detail: request.config_detail,
    display_name: request.display_name };
}
function originalRequest(entry) {
  return { ak: entry.ak, provider: entry.provider, model_name: entry.model, base_url: entry.baseURL,
    auth_type: entry.config.auth_type || 0, sk: entry.config.sk || '', region: entry.config.region || '',
    custom_model_type: entry.config.custom_model_type || '', config_detail: entry.detail, display_name: entry.name };
}

// Only this plugin's endpoint and IDs are managed. The vendor remains the
// source of truth; nothing is injected into Trae's SQLite cache.
export async function syncModels({ paths = syncPaths(), app, port = 3498,
  strictBuildGuard = process.env.MAGPIE_TRAE_STRICT_BUILD_GUARD === '1',
  allowUnverifiedEmptyCatalog = process.env.MAGPIE_TRAE_REQUIRE_EXISTING_AK !== '1',
  profileFactory, apiFactory, credentialFactory } = {}) {
  const customCredential = typeof credentialFactory === 'function';
  let profile = null;
  const resolveProfile = profileFactory ??
    (() => readNativeCredentialProfile({ app, strict: strictBuildGuard, cacheFile: paths.verifiedBuilds }));
  const currentProfile = () => (profile ??= resolveProfile());
  const encodeEmptySecret = () => encodeCredential('', currentProfile());
  const unlock = lock(paths.lock);
  try {
    const control = read(paths.control, null);
    const connected = control?.version === 2 && typeof control.gatewayKey === 'string' && !!control.gatewayKey && Array.isArray(control.models);
    const legacy = read(paths.state, null);
    if (!connected && !legacy && !journalFiles(paths).length) {
      const result = { state: 'disconnected', models: 0, updatedAt: new Date().toISOString() };
      write(paths.status, result);
      return result;
    }
    const api = apiFactory ? await apiFactory({ encodeEmptySecret }) : new TraeAPI(readSession({ app }), { encodeEmptySecret });
    const account = validateAccountHash(api.session?.account);
    let state = selectJournal(paths, legacy, account);
    if (!connected && !state) {
      const result = { state: 'disconnected', models: 0, updatedAt: new Date().toISOString() };
      write(paths.status, result);
      return result;
    }
    const origin = api.session.origin || ORIGIN;
    const tenant = api.session.tenant || '';
    const unrecordedOrigin = state && state.origin == null;
    const unrecordedTenant = state && state.tenant == null;
    const originChanged = state && (state.origin || ORIGIN) !== origin;
    if (state) {
      if (![1, 2].includes(state.version)) throw new Error('sync_state_version_unknown');
      const scopeChanged = (!unrecordedOrigin && originChanged) || (!unrecordedTenant && state.tenant !== tenant);
      if (scopeChanged && (state.pending || Object.keys(state.entries).length)) {
        // Return to the recorded scope to withdraw its entries and verify them first.
        throw new Error('trae_journal_scope_changed');
      }
    }
    let remote = await api.list();
    // Verify the credential before cloud writes. Verified and cached builds
    // pass directly. An unverified harness-only build needs an existing ak.
    // Disconnection only withdraws journaled entries, so it is never gated on
    // a profile that cannot be read from an installed client.
    let verification = null;
    if (!customCredential && connected) {
      verification = verifyCredentialProfileAgainstCatalog(currentProfile(), remote, {
        allowEmpty: allowUnverifiedEmptyCatalog, cacheFile: paths.verifiedBuilds,
      });
    }
    state ||= emptyJournal(account);
    if (unrecordedOrigin && originChanged) {
      // Main-era journals assumed the default origin. Do not replay pending work across origins.
      state.pending = null;
      const remoteIDs = new Set(remote.map(e => e.id));
      for (const [model, managed] of Object.entries(state.entries)) {
        if (!remoteIDs.has(managed.id)) delete state.entries[model];
      }
    }
    state.origin = origin;
    state.tenant = tenant;
    if (!state.pending) {
      for (const managed of Object.values(state.entries)) {
        const entry = remote.find(e => e.id === managed.id);
        if (entry && managed.last === legacyFingerprint(entry)) managed.last = fingerprint(entry);
      }
      state.version = 2;
    }
    if (!state.pending || unrecordedOrigin || unrecordedTenant) write(paths.state, state);
    if (unrecordedOrigin && originChanged) console.log('Trae model sync: migrated journal from an unrecorded scope');
    const endpoint = `http://127.0.0.1:${port}/v1/chat/completions`;
    const ak = connected
      ? customCredential ? await credentialFactory(paths.credential) : localCredential(paths.credential, { profile: currentProfile() })
      : undefined;
    // Only a profile this build can read proves that an adopted entry carries
    // the credential this plugin writes.
    const credentialProfile = () => { if (customCredential) return null; try { return currentProfile(); } catch { return null; } };
    const desired = connected ? control.models.map(m => modelRequest(m, endpoint, ak)) : [];
    const active = new Set(desired.map(r => r.model_name));
    const warnings = [];
    const save = () => write(paths.state, state);
    const refresh = async (verified = () => true) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        remote = await api.list();
        if (verified(remote)) return;
        if (attempt < 5) await delay(200);
      }
    };
    const remove = async (model, entry) => {
      state.pending = { kind: 'delete', model, before: entry }; save();
      await api.call('update_custom_model', { action: 'delete', id: Number(entry.id) });
      await refresh(list => !list.some(e => e.id === entry.id));
      if (remote.some(e => e.id === entry.id)) throw new Error('trae_model_delete_unverified');
      delete state.entries[model]; state.pending = null; save();
    };

    // Recover a response lost after a successful create using its exact tuple.
    if (state.pending?.kind === 'add') {
      const pending = state.pending;
      const found = remote.filter(e => matching(e, pending.request) && e.name === pending.request.display_name);
      if (found.length > 1) throw new Error('ambiguous_managed_model');
      if (found.length) state.entries[pending.model] = { id: found[0].id, created: true, last: fingerprint(found[0]), credentialFormat: pending.credentialFormat };
      state.pending = null; save();
    }
    if (state.pending?.kind === 'update') {
      const pending = state.pending;
      let entry = remote.find(e => e.id === String(pending.body.id));
      if (!entry) {
        // Confirm with a fresh catalog read before concluding the target is
        // gone: a partially replicated catalog must never end a managed entry.
        remote = await api.list();
        entry = remote.find(e => e.id === String(pending.body.id));
      }
      if (!entry) {
        // The entry an interrupted update targeted is no longer in the account
        // catalog, so nothing was applied and nothing can be replayed, restored
        // or withdrawn. Only the journal record is dropped here; no cloud write
        // is made, and the normal pass below decides whether a still-desired
        // model is provisioned again.
        warnings.push({ model: pending.model, code: 'pending_model_missing_in_trae' });
        console.log(`Trae model sync: journaled update target ${pending.body.id} is gone from the catalog; ` +
          'the entry is dropped and re-evaluated');
        delete state.entries[pending.model];
        state.pending = null; save();
      } else {
        const expected = pending.body;
        const expectedAK = expected.ak ?? pending.before.ak;
        const target = { ...expected, ak: expectedAK };
        // The interrupted update is the only proof that a leftover reasoning_param
        // is the one this plugin wrote; a hand edit never matches it.
        const previous = pending.before?.detail ?? null;
        const applied = desiredMatches(entry, target, expected.status, previous);
        if (!applied && fingerprint(entry) !== fingerprint(pending.before)) throw new Error('trae_pending_model_edited');
        // SK is not returned by the catalog. Replay a lost format-repair response
        // even when the visible metadata already matches; the write is idempotent.
        if (!applied || pending.credentialFormat === CREDENTIAL_FORMAT) { await api.call('update_custom_model', expected); await refresh(list => list.some(e => e.id === entry.id && desiredMatches(e, target, expected.status, previous))); }
        const current = remote.find(e => e.id === entry.id);
        if (!current || !desiredMatches(current, target, expected.status, previous)) throw new Error('trae_model_update_unverified');
        if (state.entries[pending.model]) {
          state.entries[pending.model].last = fingerprint(current);
          if (pending.credentialFormat) state.entries[pending.model].credentialFormat = pending.credentialFormat;
        }
        if (pending.release) delete state.entries[pending.model];
        state.pending = null; save();
      }
    }
    if (state.pending?.kind === 'delete') {
      const pending = state.pending;
      const entry = remote.find(e => e.id === pending.before.id);
      if (entry) {
        if (fingerprint(entry) !== fingerprint(pending.before)) throw new Error('trae_pending_model_edited');
        await remove(pending.model, entry);
      } else {
        delete state.entries[pending.model]; state.pending = null; save();
      }
    }

    for (const request of desired) {
      let managed = state.entries[request.model_name];
      let entry = managed && remote.find(e => e.id === managed.id);
      if (!managed) {
        const same = remote.filter(e => matching(e, request));
        if (same.length > 1) throw new Error('ambiguous_model_configuration');
        entry = same[0];
        if (entry) {
          // This includes the local entries made during development; all are
          // journaled before adopting so disconnect puts them back exactly.
          managed = { id: entry.id, created: false, before: entry, last: fingerprint(entry),
            ...(pluginOwned(entry.ak, ak, credentialProfile()) ? { owned: true } : {}) };
          state.entries[request.model_name] = managed; save();
        } else {
          state.pending = { kind: 'add', model: request.model_name, request, credentialFormat: CREDENTIAL_FORMAT }; save();
          await api.call('add_custom_model', request); await refresh(list => list.some(e => matching(e, request) && e.name === request.display_name));
          entry = remote.find(e => matching(e, request) && e.name === request.display_name);
          if (!entry) throw new Error('trae_model_create_unverified');
          // A cold-start catalog had no ak to prove the profile. The first
          // successful add is now the proof; remember the build after readback.
          if (verification?.provisional) {
            let matched = false;
            try { matched = decodeCredential(entry.ak, profile) === LOCAL_TOKEN; } catch { /* Keep provisional. */ }
            if (matched) {
              recordVerifiedBuild(paths.verifiedBuilds, profile);
              profile.verified = true; profile.trust = 'cryptographically_verified';
              verification = { ok: true, trust: 'cryptographically_verified', matched: 1 };
            }
          }
          managed = { id: entry.id, created: true, last: fingerprint(entry), credentialFormat: CREDENTIAL_FORMAT };
          state.entries[request.model_name] = managed; state.pending = null; save();
        }
      }
      if (!entry) { warnings.push({ model: request.model_name, code: 'managed_model_removed_in_trae' }); continue; }
      if (managed.last && managed.last !== fingerprint(entry)) { warnings.push({ model: request.model_name, code: 'model_edited_in_trae' }); continue; }
      if (!desiredMatches(entry, request, true, recordedDetail(managed)) || managed.credentialFormat !== CREDENTIAL_FORMAT) {
        const body = updateBody(entry, request);
        // The entry as it stands is the evidence for whatever Trae keeps of it.
        const previous = entry.detail;
        state.pending = { kind: 'update', model: request.model_name, before: entry, body, credentialFormat: CREDENTIAL_FORMAT }; save();
        await api.call('update_custom_model', body); await refresh(list => list.some(e => e.id === managed.id && desiredMatches(e, request, true, previous)));
        entry = remote.find(e => e.id === managed.id);
        if (!entry || !desiredMatches(entry, request, true, previous)) throw new Error('trae_model_update_unverified');
        managed.last = fingerprint(entry); managed.credentialFormat = CREDENTIAL_FORMAT; state.pending = null; save();
      }
    }

    // Release only journaled entries: delete our additions, restore adoptions.
    // The same rule applies to catalog removal and full disconnection. Deleting
    // an adopted entry needs recorded proof that this plugin wrote it; a matching
    // provider, address and display name are not proof.
    for (const [model, managed] of Object.entries(state.entries)) {
      if (active.has(model)) continue;
      const entry = remote.find(e => e.id === managed.id);
      if (!entry) { delete state.entries[model]; save(); continue; }
      if (managed.last && managed.last !== fingerprint(entry)) { warnings.push({ model, code: 'model_edited_in_trae' }); continue; }
      if (managed.created || managed.owned === true) {
        if (!managed.created) console.log(`Trae model sync: removing the entry ${model} this plugin created`);
        await remove(model, entry); continue;
      }
      const request = originalRequest(managed.before), status = managed.before.status;
      if (!desiredMatches(entry, request, status)) {
        const body = updateBody(entry, request, status);
        state.pending = { kind: 'update', model, before: entry, body, release: true }; save();
        await api.call('update_custom_model', body); await refresh(list => list.some(e => e.id === managed.id && desiredMatches(e, request, status)));
        const after = remote.find(e => e.id === managed.id);
        if (!after || !desiredMatches(after, request, status)) throw new Error('trae_model_restore_unverified');
      }
      delete state.entries[model]; state.pending = null; save();
    }
    // Keep the catalog revision available in bridge status without exposing credentials.
    const revision = createHash('sha256').update(JSON.stringify(remote.map(e => [e.id, fingerprint(e)]).sort())).digest('hex');
    const result = { state: connected ? 'synced' : 'disconnected', models: desired.length, warnings, revision, updatedAt: new Date().toISOString(),
      ...(typeof profile?.trust === 'string' ? { trust: profile.trust } : {}) };
    write(paths.status, result);
    return result;
  } finally { unlock(); }
}

export function startModelSync(options = {}) {
  let busy = null, stopped = false, last = '', previous = '', previousJournal = '', checked = 0;
  const journalSignature = paths => {
    try {
      const stat = fs.statSync(paths.state);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch (error) { return error.code === 'ENOENT' ? 'missing' : 'unavailable'; }
  };
  // The background sync reduces every error to a short code for the status
  // file. The real reason is logged here too, or a path-bearing failure such
  // as ENOENT would read as nothing but trae_sync_failed.
  const tick = () => {
    if (stopped || busy) return busy;
    const paths = options.paths || syncPaths();
    let content;
    try { content = fs.readFileSync(paths.control, 'utf8'); } catch { content = ''; }
    // A short-lived Magpie CLI host can race the resident process for the
    // port. Only its owner may publish models. Withdrawal still works offline.
    if (options.bridgeListening && !options.bridgeListening()) {
      checked = 0;
      try { if (JSON.parse(content).gatewayKey) return; } catch { /* Let syncModels report malformed files. */ }
    }
    const journal = journalSignature(paths);
    if (content === previous && journal === previousJournal && Date.now() - checked < 60000) return;
    checked = Date.now();
    busy = syncModels(options).then(() => { last = ''; previous = content; previousJournal = journalSignature(paths); }).catch(e => {
      if (e.message === 'sync_busy') return;
      const code = /^[a-z_0-9]+$/.test(e.message) ? e.message : 'trae_sync_failed';
      const fresh = code !== last;
      if (fresh) { console.error(`Trae model sync: ${code}${code === e.message ? '' : ` (${e.message})`}`); last = code; }
      // A newer release may cover a client this build cannot verify. Point at
      // the update path once instead of leaving only an opaque error code.
      if (fresh && ['trae_credential_version_unsupported', 'trae_credential_build_unsupported',
        'trae_credential_layout_unsupported', 'trae_credential_profile_unknown', 'trae_credential_key_unverified'].includes(code)) {
        const update = readUpdateStatus(paths.updateStatus);
        if (update?.available && update.latest) {
          console.error(`Trae model sync: a newer magpie-agent-trae v${update.latest} is available; ` +
            'run "magpie-trae update" to upgrade.');
        }
      }
      try { write(paths.status, { state: 'pending', code, updatedAt: new Date().toISOString() }); } catch { /* Leave recoverable state alone. */ }
    }).finally(() => { busy = null; });
  };
  const ready = tick();
  const timer = setInterval(tick, options.interval ?? 5000); timer.unref?.();
  return { ready, stop: async () => { stopped = true; clearInterval(timer); await busy; } };
}
