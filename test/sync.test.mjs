import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { syncModels, syncPaths, modelRequest, startModelSync, write, resetJournal } from '../sync.mjs';
import { TraeAPI, readSession } from '../trae-api.mjs';
import { encodeCredential, decodeCredential } from '../trae-local-token.mjs';
import { LOCAL_TOKEN } from '../bridge.mjs';

const copy = value => JSON.parse(JSON.stringify(value));
const fixtureAK = 'fixture-native-encoded-key';
const models = [{ id: 'fixture/one', name: 'One', context: 128000, output: 16000, images: true, efforts: ['low', 'high'] },
  { id: 'fixture/two', name: 'Two', context: 64000, output: 8000, images: false, efforts: [] }];

class MemoryAPI {
  session = { account: 'a'.repeat(64) };
  entries = [];
  writes = [];
  nextID = 100;
  async list() { return copy(this.entries); }
  async call(method, body) {
    this.writes.push({ method, body: copy(body) });
    if (method === 'add_custom_model') {
      this.entries.push({ id: String(this.nextID++), model: body.model_name, provider: body.provider,
        ak: body.ak, name: body.display_name, baseURL: body.base_url, status: true,
        config: { auth_type: 0 }, detail: copy(body.config_detail) });
    } else if (method === 'update_custom_model') {
      const e = this.entries.find(e => e.id === String(body.id));
      if (!e) throw new Error('missing_fixture_model');
      if (body.action === 'delete') this.entries = this.entries.filter(entry => entry !== e);
      else Object.assign(e, { model: body.model_name, provider: body.provider, ...(Object.hasOwn(body, 'ak') ? { ak: body.ak } : {}),
        name: body.display_name, baseURL: body.base_url, status: body.status, detail: copy(body.config_detail) });
    } else throw new Error('unexpected_fixture_operation');
    if (this.failAfter === method) { this.failAfter = null; throw new Error('lost_response'); }
    return { code: 0 };
  }
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-sync-test-'));
  const paths = syncPaths(root);
  fs.mkdirSync(path.dirname(paths.control), { recursive: true });
  const write = (list = models) => fs.writeFileSync(paths.control, JSON.stringify({ version: 2, gatewayKey: 'fixture', models: list }));
  write();
  const api = new MemoryAPI();
  const sync = () => syncModels({ paths, apiFactory: () => api, credentialFactory: () => fixtureAK });
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, paths, write, api, sync, state: () => JSON.parse(fs.readFileSync(paths.state, 'utf8')) };
}

test('a host without the bridge port can withdraw but cannot publish models', async t => {
  const f = setup(t);
  const tick = async () => {
    const sync = startModelSync({ paths: f.paths, apiFactory: () => f.api,
      credentialFactory: () => fixtureAK, bridgeListening: () => false });
    await sync.ready;
    await sync.stop();
  };
  await tick();
  assert.equal(f.api.writes.length, 0);
  await f.sync();
  assert.equal(f.api.entries.length, 2);
  fs.unlinkSync(f.paths.control);
  await tick();
  assert.equal(f.api.entries.length, 0);
});

test('one connection provisions all models in Trae, with capability metadata', async t => {
  const f = setup(t);
  const result = await f.sync();
  assert.equal(result.state, 'synced'); assert.equal(result.models, 2);
  assert.deepEqual(f.api.entries.map(e => e.model), ['fixture/one', 'fixture/two']);
  assert.equal(f.api.entries[0].detail.multimodal, true);
  assert.deepEqual(f.api.entries[0].detail.model_hyper_params.reasoning_param.values, ['default', 'low', 'high']);
  assert.equal(f.api.entries[1].detail.model_hyper_params.thinking_enable, 0);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 128000);
});

test('repeating sync does not create duplicates or rewrite unchanged models', async t => {
  const f = setup(t); await f.sync(); const writes = f.api.writes.length;
  await f.sync(); assert.equal(f.api.writes.length, writes); assert.equal(f.api.entries.length, 2);
});

test('catalog metadata changes update the existing Trae model ID', async t => {
  const f = setup(t); await f.sync(); const id = f.api.entries[0].id;
  f.write([{ ...models[0], context: 256000, images: false, efforts: ['high', 'max'] }, models[1]]);
  await f.sync(); assert.equal(f.api.entries[0].id, id);
  assert.equal(f.api.entries[0].detail.multimodal, false);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
  assert.deepEqual(f.api.entries[0].detail.model_hyper_params.reasoning_param.values, ['default', 'high', 'max']);
});

test('removing a model deletes its native entry; re-adding creates one fresh entry', async t => {
  const f = setup(t); await f.sync(); const id = f.api.entries[1].id;
  f.write([models[0]]); await f.sync(); assert.equal(f.api.entries.length, 1);
  assert.equal(f.state().entries[models[1].id], undefined);
  f.write(); await f.sync(); assert.equal(f.api.entries.length, 2);
  assert.notEqual(f.api.entries[1].id, id); assert.equal(f.api.entries[1].status, true);
});

test('a pending update that disables thinking ignores the stale reasoning_param Trae keeps', async t => {
  const f = setup(t); await f.sync();
  const call = f.api.call.bind(f.api);
  f.api.call = async (method, body) => {
    const target = method === 'update_custom_model' ? f.api.entries.find(e => e.id === String(body.id)) : null;
    const stale = target?.detail?.model_hyper_params?.reasoning_param;
    try { return await call(method, body); }
    finally {
      if (target && body.action === 'update' && body.config_detail?.model_hyper_params?.thinking_enable === 0 &&
        !body.config_detail.model_hyper_params.reasoning_param) target.detail.model_hyper_params.reasoning_param = stale;
    }
  };
  f.write([{ ...models[0], efforts: [] }, models[1]]);
  f.api.failAfter = 'update_custom_model';
  await assert.rejects(f.sync(), /lost_response/);
  assert.equal(f.state().pending.kind, 'update');
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(f.state().pending, null);
  assert.equal(f.api.entries[0].detail.model_hyper_params.thinking_enable, 0);
  assert.ok(f.api.entries[0].detail.model_hyper_params.reasoning_param);
});

test('a pending replay does not swallow a hand edit of the leftover reasoning_param', async t => {
  const f = setup(t); await f.sync();
  const call = f.api.call.bind(f.api);
  f.api.call = async (method, body) => {
    const target = method === 'update_custom_model' ? f.api.entries.find(e => e.id === String(body.id)) : null;
    const stale = target?.detail?.model_hyper_params?.reasoning_param;
    try { return await call(method, body); }
    finally {
      if (target && body.action === 'update' && body.config_detail?.model_hyper_params?.thinking_enable === 0 &&
        !body.config_detail.model_hyper_params.reasoning_param) target.detail.model_hyper_params.reasoning_param = stale;
    }
  };
  f.write([{ ...models[0], efforts: [] }, models[1]]);
  f.api.failAfter = 'update_custom_model';
  await assert.rejects(f.sync(), /lost_response/);
  assert.equal(f.state().pending.kind, 'update');
  // The user edits the leftover field in Trae while the update is still pending.
  f.api.entries[0].detail.model_hyper_params.reasoning_param = { parameter: 'reasoning_effort', values: ['default', 'user-choice'] };
  await assert.rejects(f.sync(), /trae_pending_model_edited/);
  assert.equal(f.state().pending.kind, 'update');
  assert.equal(f.api.entries[0].detail.model_hyper_params.reasoning_param.values[1], 'user-choice');
});

test('an entry that keeps the leftover is not written again on the next sync', async t => {
  const f = setup(t); await f.sync();
  const call = f.api.call.bind(f.api);
  f.api.call = async (method, body) => {
    const target = method === 'update_custom_model' ? f.api.entries.find(e => e.id === String(body.id)) : null;
    const stale = target?.detail?.model_hyper_params?.reasoning_param;
    try { return await call(method, body); }
    finally {
      if (target && body.action === 'update' && body.config_detail?.model_hyper_params?.thinking_enable === 0 &&
        !body.config_detail.model_hyper_params.reasoning_param) target.detail.model_hyper_params.reasoning_param = stale;
    }
  };
  f.write([{ ...models[0], efforts: [] }, models[1]]);
  const first = await f.sync();
  assert.equal(first.state, 'synced');
  const writes = f.api.writes.length;
  const second = await f.sync();
  assert.equal(second.state, 'synced');
  assert.equal(second.warnings.length, 0);
  assert.equal(f.api.writes.length, writes);
});

test('an adopted entry this plugin created is deleted when the catalog drops it', async t => {
  // The credential is this plugin's own, which is the only evidence that allows
  // a delete. The display name deliberately is not the one this plugin writes.
  const f = setup(t);
  f.api.entries.push({ id: '900', model: models[0].id, provider: 'custom_openai_compatible', ak: fixtureAK,
    name: 'Renamed by the user', baseURL: 'http://127.0.0.1:3498/v1/chat/completions', status: true,
    config: { auth_type: 0 },
    detail: { multimodal: true, model_hyper_params: { thinking_enable: 1, prompt_max_tokens: 128000, max_tokens: 16000,
      reasoning_param: { parameter: 'reasoning_effort', values: ['default', 'low', 'high'] } }, max_turn: 500 } });
  await f.sync();
  const managed = f.state().entries[models[0].id];
  assert.equal(managed.created, false);
  assert.equal(managed.owned, true);
  f.write([models[1]]);
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.deepEqual(f.api.entries.map(e => e.model), [models[1].id]);
  assert.equal(f.state().entries[models[0].id], undefined);
});

test('a journal rebuilt over lookalike entries restores them instead of deleting them', async t => {
  // Provider, base URL and display name match this plugin's own entries, but the
  // journal holds no proof that this plugin wrote them.
  const f = setup(t); await f.sync();
  const state = f.state();
  for (const managed of Object.values(state.entries)) {
    managed.created = false;
    managed.before = copy(f.api.entries.find(e => e.id === managed.id));
  }
  write(f.paths.state, state);
  f.write([models[0]]);
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(result.warnings.length, 0);
  assert.deepEqual(f.api.entries.map(e => e.model), [models[0].id, models[1].id]);
  assert.equal(f.state().entries[models[1].id], undefined);
});

test('a disconnected plugin restores a lookalike entry and keeps a hand edit', async t => {
  const f = setup(t); await f.sync();
  const state = f.state();
  for (const managed of Object.values(state.entries)) {
    managed.created = false;
    managed.before = copy(f.api.entries.find(e => e.id === managed.id));
  }
  write(f.paths.state, state);
  f.api.entries[1].name = 'Edited in Trae';
  fs.rmSync(f.paths.control);
  const result = await f.sync();
  assert.equal(result.state, 'disconnected');
  assert.deepEqual(result.warnings, [{ model: models[1].id, code: 'model_edited_in_trae' }]);
  assert.deepEqual(f.api.entries.map(e => e.model), [models[0].id, models[1].id]);
  assert.equal(f.api.entries[1].name, 'Edited in Trae');
});

test('metadata and status updates preserve the key by omitting ak, as the native editor does', async t => {
  const f = setup(t); await f.sync(); const ak = f.api.entries[0].ak;
  f.write([{ ...models[0], context: 256000 }]); await f.sync();
  const updates = f.api.writes.filter(w => w.method === 'update_custom_model');
  assert.equal(updates.length, 2);
  assert.ok(updates.every(w => !Object.hasOwn(w.body, 'ak')));
  assert.equal(f.api.entries[0].ak, ak);
  assert.equal(updates[1].body.action, 'delete');
  assert.equal(f.api.entries.length, 1);
});

test('an unavailable verified credential profile prevents cloud writes', async t => {
  const f = setup(t);
  await assert.rejects(syncModels({ paths: f.paths, apiFactory: () => f.api,
    credentialFactory: () => { throw new Error('trae_credential_build_unsupported'); } }), /trae_credential_build_unsupported/);
  assert.equal(f.api.writes.length, 0);
});

test('disconnect deletes created entries and leaves unrelated providers intact', async t => {
  const f = setup(t);
  f.api.entries.push({ id: '9', model: 'mine', provider: 'mine', name: 'Mine', baseURL: 'https://example.com', status: true });
  await f.sync(); fs.writeFileSync(f.paths.control, '{}'); await f.sync();
  assert.deepEqual(f.api.entries.map(e => e.id), ['9']); assert.equal(f.api.entries[0].status, true);
  assert.deepEqual(f.state().entries, {});
});

test('adopted local entries have their original capability settings restored', async t => {
  const f = setup(t);
  const original = { id: '9', model: models[0].id, provider: 'custom_openai_compatible', name: 'Personal name',
    ak: 'original-local-marker', baseURL: 'http://127.0.0.1:3498/v1/chat/completions', status: false,
    config: { auth_type: 0 }, detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 12 } };
  f.api.entries.push(copy(original)); await f.sync();
  assert.equal(f.api.entries[0].name, 'One · Magpie');
  fs.writeFileSync(f.paths.control, '{}'); await f.sync();
  assert.equal(f.api.entries[0].name, original.name);
  assert.equal(f.api.entries[0].ak, original.ak);
  assert.deepEqual(f.api.entries[0].detail, original.detail);
  assert.equal(f.api.entries[0].status, false);
});

test('manual edits in Trae are reported and preserved', async t => {
  const f = setup(t); await f.sync(); f.api.entries[0].name = 'User edit';
  const result = await f.sync(); assert.equal(f.api.entries[0].name, 'User edit');
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
});

test('disconnect preserves manually edited entries while removing untouched additions', async t => {
  const f = setup(t); await f.sync(); f.api.entries[0].name = 'User edit';
  fs.writeFileSync(f.paths.control, '{}'); const result = await f.sync();
  assert.deepEqual(f.api.entries.map(e => e.name), ['User edit']);
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
});

test('catalog removal restores an adopted original even when only name and key differ', async t => {
  const f = setup(t); await f.sync();
  const original = copy(f.api.entries[0]); original.name = 'Personal'; original.ak = 'personal-key';
  f.api.entries = [copy(original)]; fs.unlinkSync(f.paths.state); f.write([models[0]]);
  await f.sync(); f.write([]); await f.sync();
  assert.deepEqual(f.api.entries, [original]); assert.deepEqual(f.state().entries, {});
});

test('lost restoration response releases the adoption only after exact readback', async t => {
  const f = setup(t); await f.sync();
  const original = copy(f.api.entries[0]); original.name = 'Personal'; original.ak = 'personal-key';
  f.api.entries = [copy(original)]; fs.unlinkSync(f.paths.state); f.write([models[0]]);
  await f.sync(); fs.writeFileSync(f.paths.control, '{}');
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  assert.equal(f.state().pending.release, true);
  await f.sync(); assert.deepEqual(f.api.entries, [original]); assert.deepEqual(f.state().entries, {});
});

test('lost delete response is verified and recovered without deleting unrelated models', async t => {
  const f = setup(t); await f.sync(); f.write([models[0]]);
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  assert.equal(f.state().pending.kind, 'delete'); const writes = f.api.writes.length;
  await f.sync(); assert.equal(f.api.writes.length, writes);
  assert.deepEqual(f.api.entries.map(e => e.model), [models[0].id]); assert.equal(f.state().pending, null);
});

test('failed delete remains recoverable and refuses to delete a subsequently edited entry', async t => {
  const f = setup(t); await f.sync(); f.write([models[0]]);
  const call = f.api.call.bind(f.api); f.api.call = async () => { throw new Error('offline'); };
  await assert.rejects(f.sync(), /offline/); f.api.call = call;
  f.api.entries[1].name = 'User edit';
  await assert.rejects(f.sync(), /trae_pending_model_edited/);
  assert.equal(f.api.entries[1].name, 'User edit');
});

test('a no-op delete response never clears the journal or reports successful removal', async t => {
  const f = setup(t); await f.sync(); f.write([models[0]]);
  f.api.call = async () => ({ code: 0 });
  await assert.rejects(f.sync(), /trae_model_delete_unverified/);
  assert.equal(f.state().pending.kind, 'delete'); assert.equal(f.api.entries.length, 2);
});

test('catalog revision is stable without changes and changes after catalog removal', async t => {
  const f = setup(t); const first = await f.sync(), repeated = await f.sync();
  assert.match(first.revision, /^[a-f0-9]{64}$/); assert.equal(first.revision, repeated.revision);
  f.write([models[0]]); const removed = await f.sync(); assert.notEqual(removed.revision, first.revision);
});

test('a credential edit in Trae is preserved and reported before any update', async t => {
  const f = setup(t); await f.sync(); const writes = f.api.writes.length;
  f.api.entries[0].ak = 'user-changed-local-key';
  const result = await f.sync();
  assert.equal(f.api.writes.length, writes);
  assert.equal(f.api.entries[0].ak, 'user-changed-local-key');
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
});

test('version 1 journal upgrades the local marker without duplicating native IDs', async t => {
  const f = setup(t); await f.sync();
  const state = f.state(); state.version = 1;
  for (const entry of f.api.entries) {
    entry.ak = 'old-development-marker';
    state.entries[entry.model].last = JSON.stringify({ model: entry.model, name: entry.name,
      baseURL: entry.baseURL, status: entry.status, detail: entry.detail });
  }
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  const ids = f.api.entries.map(e => e.id);
  const result = await f.sync();
  assert.deepEqual(result.warnings, []); assert.equal(f.state().version, 2);
  assert.deepEqual(f.api.entries.map(e => e.id), ids);
  assert.equal(f.api.entries[0].ak, modelRequest(models[0], '', fixtureAK).ak);
});

test('eventually consistent native catalog is read back before confirming an update', async t => {
  const f = setup(t); await f.sync();
  const stale = copy(f.api.entries), originalList = f.api.list.bind(f.api);
  let staleReads = 0;
  const call = f.api.call.bind(f.api);
  f.api.call = async (...args) => { const result = await call(...args); staleReads = 1; return result; };
  f.api.list = async () => staleReads-- > 0 ? copy(stale) : originalList();
  f.write([{ ...models[0], context: 256000 }, models[1]]);
  const result = await f.sync();
  assert.deepEqual(result.warnings, []); assert.equal(f.state().pending, null);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
});

test('account changes archive the old journal and sync only the new account', async t => {
  const f = setup(t);
  const accountA = 'a'.repeat(64), accountB = 'b'.repeat(64);
  f.api.session.account = accountA;
  await f.sync();
  const apiA = f.api, writesA = apiA.writes.length;
  const apiB = new MemoryAPI(); apiB.session.account = accountB;
  const syncB = () => syncModels({ paths: f.paths, apiFactory: () => apiB, credentialFactory: () => fixtureAK });

  const result = await syncB();
  assert.equal(result.state, 'synced');
  assert.equal(apiA.writes.length, writesA);
  assert.deepEqual(apiA.entries.map(entry => entry.model), models.map(model => model.id));
  assert.deepEqual(apiB.entries.map(entry => entry.model), models.map(model => model.id));
  assert.equal(JSON.parse(fs.readFileSync(f.paths.state, 'utf8')).account, accountB);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.paths.journal(accountA), 'utf8')).account, accountA);
  assert.equal(fs.existsSync(f.paths.journal(accountB)), false);
});

test('a disconnected account switch with no current journal is safe and retains the old archive', async t => {
  const f = setup(t);
  const accountA = 'a'.repeat(64), accountB = 'b'.repeat(64);
  f.api.session.account = accountA;
  await f.sync();
  const apiB = new MemoryAPI(); apiB.session.account = accountB;
  fs.writeFileSync(f.paths.control, '{}');

  const result = await syncModels({ paths: f.paths, apiFactory: () => apiB, credentialFactory: () => fixtureAK });
  assert.equal(result.state, 'disconnected');
  assert.equal(apiB.writes.length, 0);
  assert.deepEqual(apiB.entries, []);
  assert.equal(JSON.parse(fs.readFileSync(f.paths.state, 'utf8')).account, accountB);
  assert.equal(fs.existsSync(f.paths.journal(accountA)), true);
});

test('switching back to an archived account while disconnected withdraws its orphaned entries', async t => {
  const f = setup(t);
  const accountA = 'a'.repeat(64), accountB = 'b'.repeat(64);
  f.api.session.account = accountA;
  await f.sync();
  const apiA = f.api;
  const apiB = new MemoryAPI(); apiB.session.account = accountB;
  await syncModels({ paths: f.paths, apiFactory: () => apiB, credentialFactory: () => fixtureAK });
  fs.writeFileSync(f.paths.control, '{}');

  const result = await syncModels({ paths: f.paths, apiFactory: () => apiA, credentialFactory: () => fixtureAK });
  assert.equal(result.state, 'disconnected');
  assert.deepEqual(apiA.entries, []);
  assert.deepEqual(apiB.entries.map(entry => entry.model), models.map(model => model.id));
  assert.equal(fs.existsSync(f.paths.journal(accountA)), false);
  assert.equal(fs.existsSync(f.paths.journal(accountB)), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.paths.state, 'utf8')).entries, {});
});

test('invalid journal account hashes fail closed without creating an archive path', async t => {
  const f = setup(t);
  fs.writeFileSync(f.paths.state, JSON.stringify({ version: 2, account: '../outside', entries: {}, pending: null }));
  await assert.rejects(f.sync(), /sync_account_invalid/);
  assert.equal(f.api.writes.length, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(f.paths.state)).filter(name => name.includes('outside')), []);
});

test('atomic writes retry transient Windows rename failures and leave no temporary files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-write-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  let attempts = 0;
  const renameSync = (source, destination) => {
    attempts++;
    if (attempts < 3) { const error = new Error('temporarily locked'); error.code = 'EPERM'; throw error; }
    fs.renameSync(source, destination);
  };
  write(file, { ok: true }, { platform: 'win32', renameSync });
  assert.equal(attempts, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ok: true });
  assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith('.tmp')), []);
});

test('atomic writes surface exhausted Windows rename failures and clean the temporary file', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-write-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'state.json');
  let attempts = 0;
  const renameSync = () => { attempts++; const error = new Error('still locked'); error.code = 'EBUSY'; throw error; };
  assert.throws(() => write(file, { ok: true }, { platform: 'win32', renameSync }), /still locked/);
  assert.equal(attempts, 6);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith('.tmp')), []);
});

test('lost create response is recovered without duplicate creation', async t => {
  const f = setup(t); f.api.failAfter = 'add_custom_model';
  await assert.rejects(f.sync(), /lost_response/); assert.equal(f.state().pending.kind, 'add');
  await f.sync(); assert.equal(f.api.entries.length, 2); assert.equal(f.state().pending, null);
});

test('lost update response is recovered rather than mistaken for a manual edit', async t => {
  const f = setup(t); await f.sync(); f.write([{ ...models[0], context: 256000 }, models[1]]);
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  const result = await f.sync(); assert.deepEqual(result.warnings, []);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
});

test('an interrupted update whose target left the catalog recovers and re-provisions the model', async t => {
  const f = setup(t); await f.sync();
  const id = f.api.entries[0].id;
  f.write([{ ...models[0], context: 256000 }, models[1]]);
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  assert.equal(f.state().pending.kind, 'update');
  // The entry the interrupted update targeted is removed in Trae afterwards.
  f.api.entries = f.api.entries.filter(entry => entry.id !== id);

  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.deepEqual(result.warnings, [{ model: models[0].id, code: 'pending_model_missing_in_trae' }]);
  assert.equal(f.state().pending, null);
  assert.equal(f.api.entries.length, 2);
  const recreated = f.api.entries.find(entry => entry.model === models[0].id);
  assert.notEqual(recreated.id, id);
  assert.equal(recreated.detail.model_hyper_params.prompt_max_tokens, 256000);
  // The recovery is idempotent: a further pass writes nothing.
  const writes = f.api.writes.length;
  const repeated = await f.sync();
  assert.equal(f.api.writes.length, writes);
  assert.deepEqual(repeated.warnings, []);
});

test('an interrupted update is still replayed when a fresh catalog read finds its target', async t => {
  const f = setup(t); await f.sync();
  f.write([{ ...models[0], context: 256000 }, models[1]]);
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  const id = f.api.entries[0].id;
  // The first read of the next pass omits the target; only the confirmation
  // read is authoritative, so a stale catalog never ends a managed entry.
  const stale = copy(f.api.entries).filter(entry => entry.id !== id);
  const list = f.api.list.bind(f.api);
  let first = true;
  f.api.list = async () => { if (first) { first = false; return stale; } return list(); };

  const result = await f.sync();
  assert.deepEqual(result.warnings, []);
  assert.equal(f.state().pending, null);
  assert.deepEqual(f.api.entries.map(entry => entry.id), [id, f.api.entries[1].id]);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
});

test('a journaled update target removed while disconnected is dropped without touching it', async t => {
  const f = setup(t); await f.sync();
  const state = f.state(), managed = state.entries[models[0].id];
  state.pending = { kind: 'update', model: models[0].id, before: copy(f.api.entries.find(entry => entry.id === managed.id)),
    body: { id: Number(managed.id) }, credentialFormat: 2 };
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  f.api.entries = f.api.entries.filter(entry => entry.id !== managed.id);
  fs.writeFileSync(f.paths.control, '{}');

  const result = await f.sync();
  assert.equal(result.state, 'disconnected');
  assert.equal(f.state().pending, null);
  assert.deepEqual(result.warnings, [{ model: models[0].id, code: 'pending_model_missing_in_trae' }]);
  // The removed entry is never written to again and never recreated.
  assert.deepEqual(f.api.writes.filter(w => Number(w.body?.id) === Number(managed.id)), []);
  assert.deepEqual(f.api.entries.map(entry => entry.model), []);
  assert.deepEqual(f.state().entries, {});
});

test('reset-journal clears an interrupted operation and keeps every journaled entry', async t => {
  const f = setup(t); await f.sync();
  const ids = f.api.entries.map(entry => entry.id);
  f.write([{ ...models[0], context: 256000 }, models[1]]);
  const call = f.api.call.bind(f.api);
  f.api.call = async () => { throw new Error('offline'); };
  await assert.rejects(f.sync(), /offline/);
  f.api.call = call;
  const before = f.state();
  assert.equal(before.pending.kind, 'update');

  const result = resetJournal({ paths: f.paths });
  assert.equal(result.state, 'archived');
  assert.deepEqual(result.clearedPending, [result.archive]);
  const archived = JSON.parse(fs.readFileSync(result.archive, 'utf8'));
  assert.equal(archived.pending, null);
  assert.deepEqual(archived.entries, before.entries);
  assert.equal(fs.existsSync(f.paths.state), false);
  assert.equal(JSON.parse(fs.readFileSync(f.paths.status, 'utf8')).code, 'journal_reset');

  const synced = await f.sync();
  assert.equal(synced.state, 'synced');
  assert.deepEqual(synced.warnings, []);
  assert.equal(f.state().pending, null);
  assert.deepEqual(f.api.entries.map(entry => entry.id), ids);
  assert.equal(f.api.entries[0].detail.model_hyper_params.prompt_max_tokens, 256000);
});

test('corrupt control or state is unknown and causes no cloud mutation', async t => {
  const f = setup(t); fs.writeFileSync(f.paths.control, '{bad');
  await assert.rejects(f.sync(), /sync_file_unreadable/); assert.equal(f.api.writes.length, 0);
  f.write(); fs.writeFileSync(f.paths.state, '{bad');
  await assert.rejects(f.sync(), /sync_file_unreadable/); assert.equal(f.api.writes.length, 0);
});

test('failed authoritative catalog read leaves cloud configuration unchanged', async t => {
  const f = setup(t); f.api.list = async () => { throw new Error('unreadable_catalog'); };
  await assert.rejects(f.sync(), /unreadable_catalog/); assert.equal(f.api.writes.length, 0);
});

test('native API sends the verified endpoint, headers and structured request body', async () => {
  let sent;
  const profile = { key: Buffer.alloc(32, 0x61), aad: Buffer.from('fixture') };
  const api = new TraeAPI({ account: 'fixture', headers: { Authorization: 'fixture-only' } }, { request: async (url, options) => {
    sent = { url, options }; return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }, encodeEmptySecret: () => encodeCredential('', profile) });
  const body = modelRequest(models[0], 'http://127.0.0.1:3498/v1/chat/completions', fixtureAK);
  await api.call('add_custom_model', body);
  assert.equal(sent.url, 'https://trae-api-cn.mchost.guru/api/ide/v1/add_custom_model');
  const encoded = JSON.parse(sent.options.body);
  assert.equal(decodeCredential(encoded.sk, profile), '');
  assert.deepEqual({ ...encoded, sk: '' }, body); assert.equal(body.sk, '');
  assert.equal(sent.options.redirect, 'error');
  const update = { action: 'update', id: 100, sk: '' };
  await api.call('update_custom_model', update);
  assert.equal(decodeCredential(JSON.parse(sent.options.body).sk, profile), '');
  assert.equal(Object.hasOwn(JSON.parse(sent.options.body), 'ak'), false);
  await api.call('update_custom_model', { action: 'delete', id: 100 });
  assert.equal(Object.hasOwn(JSON.parse(sent.options.body), 'sk'), false);
  await assert.rejects(api.call('delete_everything', {}), /unsupported_trae_operation/);
});

test('old entries receive one SK-format repair, with unchanged IDs and manual edits preserved', async t => {
  const f = setup(t); await f.sync(); const state = f.state();
  for (const entry of Object.values(state.entries)) delete entry.credentialFormat;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  f.api.entries[1].name = 'User edit';
  const before = copy(f.api.entries), writes = f.api.writes.length;
  const result = await f.sync();
  assert.deepEqual(f.api.entries, before);
  assert.equal(f.api.writes.length, writes + 1);
  assert.equal(f.state().entries[models[0].id].credentialFormat, 2);
  assert.equal(f.state().entries[models[1].id].credentialFormat, undefined);
  assert.equal(result.warnings[0].code, 'model_edited_in_trae');
  await f.sync(); assert.equal(f.api.writes.length, writes + 1);
});

test('a lost SK-format repair response is replayed because the catalog omits SK', async t => {
  const f = setup(t); await f.sync(); const state = f.state();
  delete state.entries[models[0].id].credentialFormat;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  f.api.failAfter = 'update_custom_model'; await assert.rejects(f.sync(), /lost_response/);
  const writes = f.api.writes.length;
  await f.sync(); assert.equal(f.api.writes.length, writes + 1);
  assert.equal(f.state().pending, null);
  assert.equal(f.state().entries[models[0].id].credentialFormat, 2);
  await f.sync(); assert.equal(f.api.writes.length, writes + 1);
});

test('native API rejects unknown catalog shape and per-function errors', async () => {
  for (const payload of [{}, { function_configs: [{ error_code: 2001 }] }]) {
    const api = new TraeAPI({ account: 'fixture', headers: {} }, { request: async () => new Response(JSON.stringify(payload)) });
    await assert.rejects(api.list(), /trae_catalog/);
  }
});

test('native API reads the catalog when optional functions are no longer served', async () => {
  const payload = { function_configs: [
    { function: 'chat_v3', config_info_list: [{ config_name: 'fixture-one', display_config: { display_name: 'Fixture One · Magpie', multimodal: true },
      model_detail_list: [{ model_name: 'fixture/one', provider: 'custom_openai_compatible', max_tokens: 16000, prompt_max_tokens: 128000,
        custom_config: { custom_model_id: 42, ak: fixtureAK, base_url: 'http://127.0.0.1:3498/v1/chat/completions', status: true,
          thinking_enable: 1, reasoning_param: { parameter: 'reasoning_effort', values: ['default', 'low', 'high'] } } }] }] },
    { function: 'solo_work_lite', error_code: 2001, error_message: 'Config detail for function: solo_work_lite not found' },
    { function: 'solo_agent', error_code: 2001, error_message: 'Config detail for function: solo_agent not found' },
    { function: 'solo_agent_lite', error_code: 2001, error_message: 'Config detail for function: solo_agent_lite not found' },
    { function: 'solo_coder', error_code: 2001, error_message: 'Config detail for function: solo_coder not found' },
  ] };
  const api = new TraeAPI({ account: 'fixture', headers: {} }, { request: async () => new Response(JSON.stringify(payload)) });
  const entries = await api.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, '42'); assert.equal(entries[0].model, 'fixture/one'); assert.equal(entries[0].ak, fixtureAK);
  assert.equal(entries[0].baseURL, 'http://127.0.0.1:3498/v1/chat/completions'); assert.equal(entries[0].status, true);
});

test('native API keeps a missing chat_v3 and other catalog errors fatal', async () => {
  const missingChat = { function: 'solo_agent', error_code: 2001, error_message: 'Config detail for function: solo_agent not found' };
  const chat = { function: 'chat_v3', config_info_list: [] };
  const cases = [
    { function_configs: [missingChat] },
    { function_configs: [{ function: 'chat_v3', error_code: 2001, error_message: 'Config detail for function: chat_v3 not found' }, missingChat] },
    { function_configs: [chat, { function: 'solo_agent', error_code: 2001, error_message: 'upstream unavailable' }] },
    { function_configs: [chat, { function: 'solo_agent', error_code: 5000, error_message: 'Config detail for function: solo_agent not found' }] },
    { function_configs: [chat, { error_code: 2001, error_message: 'Config detail for function: solo_agent not found' }] },
  ];
  for (const payload of cases) {
    const api = new TraeAPI({ account: 'fixture', headers: {} }, { request: async () => new Response(JSON.stringify(payload)) });
    await assert.rejects(api.list(), /trae_catalog/);
  }
});

test('session reads use the real client shape and reject expired or ambiguous identities', t => {
  const f = setup(t); const roaming = path.join(f.root, 'roaming'), local = path.join(f.root, 'local');
  const storage = path.join(roaming, 'Trae CN/User/globalStorage/storage.json');
  const product = path.join(local, 'Programs/Trae CN/resources/app/product.json');
  fs.mkdirSync(path.dirname(storage), { recursive: true }); fs.mkdirSync(path.dirname(product), { recursive: true });
  fs.writeFileSync(product, '{"appVersion":"fixture-version"}');
  const jwt = exp => `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.fixture`;
  const save = (exp, extra = {}) => fs.writeFileSync(storage, JSON.stringify({
    'iCubeAuthInfo://icube.cloudide': JSON.stringify({ token: jwt(exp), userId: 'fixture-user' }),
    'iCubeAuthInfo://icube-dc:12345678': 'fixture', ...extra }));
  save(Math.floor(Date.now() / 1000) + 600);
  const session = readSession({ roaming, local });
  assert.equal(session.headers['x-app-version'], 'fixture-version'); assert.equal(session.headers['x-device-id'], '12345678');
  save(1); assert.throws(() => readSession({ roaming, local }), /trae_sign_in_expired/);
  save(Math.floor(Date.now() / 1000) + 600, { 'iCubeAuthInfo://icube-dc:87654321': 'fixture' });
  assert.throws(() => readSession({ roaming, local }), /trae_device_unavailable/);
});

test('the exit worker withdraws a model using the custom Windows installation', { skip: process.platform !== 'win32' }, t => {
  const { root, paths } = setup(t);
  const local = path.join(root, 'local');
  const roaming = path.join(root, 'roaming');
  const app = path.join(root, 'Editor/resources/app');
  const storage = path.join(roaming, 'Trae CN/User/globalStorage/storage.json');
  fs.mkdirSync(path.dirname(storage), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'product.json'), '{"appVersion":"3.4.25"}');
  const claims = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
  fs.writeFileSync(storage, JSON.stringify({
    'iCubeAuthInfo://icube.cloudide': JSON.stringify({ token: `e30.${claims}.fixture`, userId: 'fixture-user' }),
    'iCubeAuthInfo://icube-dc:12345678': 'fixture',
  }));
  const { account } = readSession({ local, roaming, app });
  fs.unlinkSync(paths.control);
  fs.writeFileSync(paths.state, JSON.stringify({
    version: 2, account, entries: { 'fixture/one': { id: '100', created: true } }, pending: null,
  }));

  const preload = `
    let modelPresent = true;
    globalThis.fetch = async (url, request) => {
      if (url.endsWith('/batch_get_detail_param')) {
        const models = modelPresent ? [{ model_name: 'fixture/one', custom_config: { custom_model_id: 100 } }] : [];
        return Response.json({ function_configs: [{ config_info_list: [{ model_detail_list: models }] }] });
      }
      const body = JSON.parse(request.body);
      if (!url.endsWith('/update_custom_model') || body.action !== 'delete' || body.id !== 100) {
        throw new Error('Unexpected model operation');
      }
      modelPresent = false;
      return Response.json({ code: 0 });
    };
  `;
  const restore = fileURLToPath(new URL('../restore.mjs', import.meta.url));
  execFileSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, restore, '3498', app], {
    env: { ...process.env, USERPROFILE: root, APPDATA: roaming, LOCALAPPDATA: local },
    windowsHide: true, timeout: 5000,
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(paths.state, 'utf8')).entries, {});
  assert.equal(JSON.parse(fs.readFileSync(paths.status, 'utf8')).state, 'disconnected');
});

test('an enterprise journal without a recorded tenant adopts it without rewriting models', async t => {
  const f = setup(t);
  const scope = { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' };
  Object.assign(f.api.session, scope);
  await f.sync();
  const state = f.state(), writes = f.api.writes.length;
  delete state.tenant;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));

  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(f.state(), { ...state, ...scope });
  assert.equal(f.api.writes.length, writes);
  await f.sync();
  assert.deepEqual(f.state(), { ...state, ...scope });
  assert.equal(f.api.writes.length, writes);
});

test('an unrecorded origin adopts the enterprise scope and drops only stale native IDs', async t => {
  const f = setup(t);
  await f.sync();
  const state = f.state(), writes = f.api.writes.length;
  const stale = f.api.entries.pop();
  delete state.origin;
  delete state.tenant;
  state.pending = { kind: 'update', model: stale.model, before: stale, body: { id: Number(stale.id) } };
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  const scope = { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' };
  Object.assign(f.api.session, scope);

  const result = await f.sync(), migrated = f.state();
  assert.equal(result.state, 'synced');
  assert.deepEqual(result.warnings, []);
  assert.equal(migrated.origin, scope.origin);
  assert.equal(migrated.tenant, scope.tenant);
  assert.equal(migrated.pending, null);
  assert.deepEqual(migrated.entries[models[0].id], state.entries[models[0].id]);
  assert.notEqual(migrated.entries[stale.model].id, stale.id);
  assert.deepEqual(f.api.writes.slice(writes).map(write => write.method), ['add_custom_model']);
});

test('an unrecorded tenant is persisted after list even when replay of pending work fails', async t => {
  const f = setup(t);
  const scope = { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' };
  Object.assign(f.api.session, scope);
  await f.sync();
  f.write([{ ...models[0], context: 256000 }, models[1]]);
  f.api.failAfter = 'update_custom_model';
  await assert.rejects(f.sync(), /lost_response/);
  const state = f.state();
  state.tenant = null;
  fs.writeFileSync(f.paths.state, JSON.stringify(state));
  f.api.call = async () => { throw new Error('offline'); };

  await assert.rejects(f.sync(), /offline/);
  assert.deepEqual(f.state(), { ...state, ...scope });
});

test('scope changes preserve the journal until the original scope finishes withdrawal', async t => {
  const f = setup(t);
  await f.sync();
  const saved = fs.readFileSync(f.paths.state, 'utf8');
  const writes = f.api.writes.length;
  for (const scope of [{ origin: 'https://other.trae.cn' }, { tenant: 'other' }]) {
    Object.assign(f.api.session, scope);
    await assert.rejects(f.sync, /trae_journal_scope_changed/);
    assert.equal(fs.readFileSync(f.paths.state, 'utf8'), saved);
    assert.equal(f.api.writes.length, writes);
    delete f.api.session.origin;
    delete f.api.session.tenant;
  }
  fs.unlinkSync(f.paths.control);
  await f.sync();
  assert.deepEqual(f.state().entries, {});
  f.api.session.tenant = 'next';
  f.write();
  await f.sync();
  assert.equal(f.state().tenant, 'next');
});

test('a recorded tenant change is rejected even when the journal has only pending work', async t => {
  const f = setup(t);
  Object.assign(f.api.session, { origin: 'https://enterprise.trae.cn', tenant: 'fixture-tenant' });
  f.api.failAfter = 'add_custom_model';
  await assert.rejects(f.sync(), /lost_response/);
  const state = f.state(), writes = f.api.writes.length;
  assert.deepEqual(state.entries, {});
  assert.equal(state.pending.kind, 'add');
  f.api.session.tenant = 'other';

  await assert.rejects(f.sync(), /trae_journal_scope_changed/);
  assert.deepEqual(f.state(), state);
  assert.equal(f.api.writes.length, writes);
});


// --- Dual-channel credential verification in the sync pipeline ---------------

// A synthetic verified/evergreen profile. Tests never read a real client.
const testProfile = (overrides = {}) => ({ id: 'fixture-profile', key: Buffer.alloc(32, 0x61),
  aad: Buffer.from('fixture-aad'), verified: false, trust: 'evergreen', version: '3.4.26', platform: 'win32',
  digests: { harness: 'a'.repeat(64), legacy: 'b'.repeat(64) }, ...overrides });

function credentialSetup(t, { entries = [], ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-sync-credential-'));
  const paths = syncPaths(root);
  fs.mkdirSync(path.dirname(paths.control), { recursive: true });
  fs.writeFileSync(paths.control, JSON.stringify({ version: 2, gatewayKey: 'fixture', models }));
  const api = new MemoryAPI();
  api.entries = entries.map(copy);
  const profile = options.profile || testProfile();
  const sync = () => syncModels({ paths, apiFactory: () => api, profileFactory: () => profile, ...options.sync });
  t.after(() => {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, paths, api, profile, sync };
}

test('an evergreen profile is proven by an existing ak before any cloud write', async t => {
  const profile = testProfile();
  // A user-provided upstream key still proves the account's encoding because
  // the envelope decrypts; its plaintext need not be the local token.
  const existing = { id: '9', model: 'fixture/existing', provider: 'custom_openai_compatible', name: 'Existing',
    ak: encodeCredential('user-provided-upstream-key', profile), baseURL: 'http://127.0.0.1:3498/v1/chat/completions', status: true,
    config: { auth_type: 0 }, detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 500 } };
  const f = credentialSetup(t, { entries: [existing], profile });
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'cryptographically_verified');
  assert.equal(f.api.entries.length, 3);
  const status = JSON.parse(fs.readFileSync(f.paths.status, 'utf8'));
  assert.equal(status.trust, 'cryptographically_verified');
  const cache = JSON.parse(fs.readFileSync(f.paths.verifiedBuilds, 'utf8'));
  assert.equal(cache.builds['win32:3.4.26'].harness, profile.digests.harness);
});

test('a cached profile is trusted across syncs without another ak check', async t => {
  const f = credentialSetup(t, { profile: testProfile({ verified: true, trust: 'cached' }) });
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'cached');
  assert.equal(f.api.writes.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(f.paths.status, 'utf8')).trust, 'cached');
});

test('an existing ak that fails decryption stops the sync before any cloud write', async t => {
  const profile = testProfile();
  const other = { key: Buffer.alloc(32, 0x7a), aad: Buffer.from('other') };
  const existing = { id: '9', model: 'fixture/existing', provider: 'custom_openai_compatible', name: 'Existing',
    ak: encodeCredential(LOCAL_TOKEN, other), baseURL: 'http://127.0.0.1:3498/v1/chat/completions', status: true,
    config: { auth_type: 0 }, detail: { multimodal: false, model_hyper_params: { thinking_enable: 0 }, max_turn: 500 } };
  const f = credentialSetup(t, { entries: [existing], profile });
  await assert.rejects(f.sync(), /trae_credential_key_unverified/);
  assert.equal(f.api.writes.length, 0);
  assert.equal(fs.existsSync(f.paths.verifiedBuilds), false);
});

test('a pinned macOS build syncs alongside an unreadable third-party entry without changing it', async t => {
  const profile = testProfile({ version: '3.4.38', platform: 'darwin', verified: true, trust: 'verified',
    digests: { harness: 'a'.repeat(64), legacy: null } });
  const existing = { id: '9', model: 'other/model', name: 'Other', ak: 'not-an-envelope',
    provider: 'custom_openai_compatible', baseURL: 'https://example.org/v1', status: true, detail: {} };
  const f = credentialSetup(t, { profile, entries: [existing] });
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'verified');
  assert.deepEqual(f.api.entries[0], existing);
  assert.deepEqual(f.api.entries.slice(1).map(entry => entry.model), models.map(model => model.id));
  fs.unlinkSync(f.paths.control);
  await f.sync();
  assert.deepEqual(f.api.entries, [existing]);
});

test('a cold-start empty catalog is provisional and promoted after the first readback', async t => {
  const profile = testProfile();
  const f = credentialSetup(t, { profile });
  assert.equal(f.api.entries.length, 0);
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'cryptographically_verified');
  assert.equal(f.api.writes.length, 2);
  const cache = JSON.parse(fs.readFileSync(f.paths.verifiedBuilds, 'utf8'));
  assert.equal(cache.builds['win32:3.4.26'].legacy, profile.digests.legacy);
  assert.equal(profile.verified, true);
});

test('a cold-start empty catalog is refused when allowUnverifiedEmptyCatalog is false', async t => {
  const f = credentialSetup(t, { sync: { allowUnverifiedEmptyCatalog: false } });
  await assert.rejects(f.sync(), /trae_credential_empty_catalog_unverified/);
  assert.equal(f.api.writes.length, 0);
  assert.equal(fs.existsSync(f.paths.verifiedBuilds), false);
});

test('an unverified harness-only profile cannot start from an empty account catalog', async t => {
  const profile = testProfile({ version: '3.4.34', digests: { harness: 'a'.repeat(64), legacy: null } });
  const f = credentialSetup(t, { profile, sync: { allowUnverifiedEmptyCatalog: true } });
  await assert.rejects(f.sync(), /trae_credential_empty_catalog_unverified/);
  assert.equal(f.api.writes.length, 0);
  assert.equal(fs.existsSync(f.paths.credential), false);
  assert.equal(fs.existsSync(f.paths.verifiedBuilds), false);
});

test('a verified harness-only profile writes models without needing an existing ak', async t => {
  const profile = testProfile({ version: '3.4.33', digests: { harness: 'a'.repeat(64), legacy: null },
    verified: true, trust: 'verified' });
  const f = credentialSetup(t, { profile });
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'verified');
  assert.equal(f.api.writes.length, 2);
  assert.equal(f.api.entries.every(entry => decodeCredential(entry.ak, profile) === LOCAL_TOKEN), true);
});

test('the profile is resolved once per sync and reused for the empty SK envelope', async t => {
  const profile = testProfile({ verified: true, trust: 'verified' });
  const f = credentialSetup(t, { profile });
  let reads = 0, received = null;
  const result = await syncModels({ paths: f.paths,
    apiFactory: ({ encodeEmptySecret }) => { received = encodeEmptySecret; return f.api; },
    profileFactory: () => { reads++; return profile; } });
  assert.equal(result.state, 'synced');
  assert.equal(reads, 1);
  assert.equal(result.trust, 'verified');
  // The injected encoder uses the very same profile, so the empty SK decrypts.
  assert.equal(decodeCredential(received(), profile), '');
  assert.equal(received.length, 0);
});

test('custom credentialFactory keeps the legacy path without profile verification', async t => {
  const f = credentialSetup(t, { sync: { credentialFactory: () => fixtureAK } });
  const result = await f.sync();
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, undefined);
  assert.equal(f.api.writes.length, 2);
});

test('the real TraeAPI parser carries an evergreen cold start through to a cached build', async t => {
  const f = credentialSetup(t);
  fs.writeFileSync(f.paths.control, JSON.stringify({ version: 2, gatewayKey: 'fixture', models: [models[0]] }));
  const profile = f.profile;
  const entries = [], writes = [];
  const catalog = () => ({ function_configs: [{ config_info_list: entries.length ? [{
    display_config: { display_name: entries[0].name, multimodal: entries[0].detail.multimodal },
    model_detail_list: entries.map(e => ({ model_name: e.model, provider: e.provider,
      max_tokens: e.detail.model_hyper_params.max_tokens, prompt_max_tokens: e.detail.model_hyper_params.prompt_max_tokens,
      max_turn: e.detail.max_turn, custom_config: { custom_model_id: Number(e.id), ak: e.ak, base_url: e.baseURL,
        status: true, thinking_enable: e.detail.model_hyper_params.thinking_enable,
        reasoning_param: e.detail.model_hyper_params.reasoning_param } })) }] : [] }] });
  const request = async (url, options) => {
    const body = JSON.parse(options.body), method = url.split('/').at(-1);
    if (method === 'batch_get_detail_param') return Response.json(catalog());
    writes.push({ method, body });
    if (method === 'add_custom_model') entries.push({ id: String(entries.length + 1), model: body.model_name,
      provider: body.provider, name: body.display_name, ak: body.ak, baseURL: body.base_url, detail: body.config_detail });
    return Response.json({ code: 0 });
  };
  const session = { account: 'a'.repeat(64), headers: {}, origin: 'https://trae-api-cn.mchost.guru', tenant: '' };
  const result = await syncModels({ paths: f.paths, profileFactory: () => profile,
    apiFactory: ({ encodeEmptySecret }) => new TraeAPI(session, { request, encodeEmptySecret }) });
  assert.equal(result.state, 'synced');
  assert.equal(result.trust, 'cryptographically_verified');
  assert.equal(writes.length, 1);
  assert.equal(decodeCredential(entries[0].ak, profile), LOCAL_TOKEN);
  assert.equal(decodeCredential(writes[0].body.sk, profile), '');
  const cache = JSON.parse(fs.readFileSync(f.paths.verifiedBuilds, 'utf8'));
  assert.equal(cache.builds['win32:3.4.26'].version, '3.4.26');
  const raw = fs.readFileSync(f.paths.verifiedBuilds, 'utf8');
  for (const secret of [profile.key.toString('hex'), profile.aad.toString('utf8'), LOCAL_TOKEN]) {
    assert.equal(raw.includes(secret), false);
  }
});

test('the model sync logs an update hint when a stale build cannot verify', async t => {
  const f = credentialSetup(t);
  fs.writeFileSync(f.paths.updateStatus, JSON.stringify({ current: '0.4.1', latest: '0.5.0', available: true,
    source: 'npm', url: 'https://www.npmjs.com/package/magpie-agent-trae', checkedAt: new Date().toISOString() }));
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => { console.error = original; });
  const sync = startModelSync({ paths: f.paths, apiFactory: () => f.api,
    profileFactory: () => { throw new Error('trae_credential_key_unverified'); }, interval: 10 });
  await sync.ready;
  await sync.stop();
  assert.ok(errors.some(line => /newer magpie-agent-trae v0\.5\.0/.test(line)), errors.join('\n'));
  assert.ok(errors.some(line => /magpie-trae update/.test(line)));
  assert.equal(JSON.parse(fs.readFileSync(f.paths.status, 'utf8')).code, 'trae_credential_key_unverified');
});
