import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, statSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { registerCaptain } from '../src/extension.ts';
import { saveConfig, captainPaths, loadConfig } from '../src/config.ts';
import { createLedgerMaintenance, ERASE_PHRASE } from '../src/ledger-maintenance.ts';
import { createTaskStore } from '../src/tasks.ts';

const Type = Object.fromEntries(['Object', 'String', 'Optional', 'Array', 'Boolean']
  .map(name => [name, value => ({ type: name, value })]));
const ownPiId = '20000000-0000-4000-8000-000000000001';
const self = { id: '10000000-0000-4000-8000-000000000001', piSessionId: ownPiId,
  name: 'captain', role: 'primary', parentPiSessionId: null, projectRoot: '/projects/captain',
  cwd: '/projects/captain', projectId: 'captain-project', pid: 123, status: 'idle' };
const worker = { ...self, id: '10000000-0000-4000-8000-000000000002',
  piSessionId: '20000000-0000-4000-8000-000000000002', name: 'worker', projectRoot: '/elsewhere', cwd: '/elsewhere' };

function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'captain-extension-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = captainPaths({ PI_CODING_AGENT_DIR: root });
  const messages = [];
  const calls = [];
  const entries = [];
  const notices = [];
  const inspection = [];
  const busActivity = [];
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  let active = ['read', 'bash', 'send_agent_message', 'spawn_sub_agent'];
  const client = {
    self: async id => { calls.push(['self', id]); return self; },
    listMain: async () => [worker],
    resolveMain: async name => { if (name !== worker.id && name !== worker.name) throw new Error('Not a live main agent'); return worker; },
    readPage: async (_id, after) => ({ status: 'ok', nextCursor: String(messages.length), hasMore: false,
      messages: messages.slice(Number(after ?? 0)) }),
    send: async args => { calls.push(['send', args]); return { id: '30000000-0000-4000-8000-000000000001',
      from: { id: self.id, name: self.name }, to: args.recipient, text: args.text, kind: args.kind,
      taskId: args.taskId, inReplyTo: args.inReplyTo, createdAtMs: Date.now() }; },
    ...overrides.client,
  };
  const pi = {
    events: {
      on(name) { busActivity.push(name); return () => {}; },
      emit(name, data) {
        busActivity.push(name);
        if (name !== 'paj:captain-inspection:v1') return;
        inspection.push({ enabled: data.enabled });
        assert.equal(data.piSessionId, ctx.sessionManager.getSessionId());
        data.reply(Promise.resolve());
      },
    },
    registerTool: tool => { tools.set(tool.name, tool); if (tool.exposure === 'direct') active = [...new Set([...active, tool.name])]; },
    getActiveTools: () => active,
    setActiveTools: names => { active = names; },
    registerCommand: (name, command) => commands.set(name, command),
    appendEntry: (customType, data) => entries.push({ id: String(entries.length + 1),
      parentId: entries.at(-1)?.id ?? null, type: 'custom', customType, data }),
    on: (event, handler) => { handlers.set(event, handler); },
  };
  const ctx = { cwd: root, sessionManager: { getSessionId: () => ownPiId, getBranch: () => entries,
    getSessionFile: () => undefined },
    ui: { setStatus() {}, notify: (...args) => notices.push(args) }, waitForIdle: async () => {} };
  const rebind = () => registerCaptain(pi, Type, { piVersion: '1.5.2', ...overrides, paths, client });
  rebind();
  return { root, paths, client, calls, entries, notices, inspection, busActivity, handlers, tools, pi, ctx, rebind,
    command: args => commands.get('captain').handler(args, ctx),
    tool: (name, params = {}, id = 'tool-call') => tools.get(name).execute(id, params, undefined, undefined, ctx),
    event: (name, event = {}) => handlers.get(name)(event, ctx) };
}

test('erase is interactive, requires the exact phrase, and waits for an in-flight send after off', async t => {
  let dispatch;
  let settle;
  const sent = new Promise(resolve => { dispatch = resolve; });
  const pending = new Promise(resolve => { settle = resolve; });
  const f = fixture(t, { client: { send: async args => {
    dispatch();
    await pending;
    return { ...args, id: '30000000-0000-4000-8000-000000000001',
      from: { id: self.id, name: self.name }, to: worker.id, createdAtMs: 1 };
  } } });
  let confirmation = ERASE_PHRASE;
  const prompts = [];
  f.ctx.hasUI = true;
  f.ctx.isIdle = () => true;
  f.ctx.ui.input = async title => { prompts.push(title); return confirmation; };
  f.ctx.mode = 'rpc';
  await f.command('erase-ledgers');
  assert.match(f.notices.at(-1)[0], /interactive/);
  assert.equal(prompts.length, 0);
  f.ctx.mode = 'tui';
  await f.command('establish-ledger-cutover');
  assert.match(f.notices.at(-1)[0], /^Usage: /);
  assert.doesNotMatch(f.notices.at(-1)[0], /cutover/);
  assert.equal(prompts.length, 0);
  await f.command('erase-ledgers');
  assert.match(f.notices.at(-1)[0], /No saved Captain task ledgers/);
  assert.equal(prompts.length, 0);
  await f.command('on');
  const inFlight = f.tool('captain_delegate', { recipient: worker.id, assignment: 'Finish the review.' });
  await sent;
  await f.command('erase-ledgers');
  assert.match(f.notices.at(-1)[0], new RegExp(ownPiId));
  await f.command('off');
  await f.command('erase-ledgers');
  assert.match(f.notices.at(-1)[0], /finishing an operation/);
  assert.equal(prompts.length, 0);
  settle();
  assert.equal((await inFlight).details.status, 'queued');
  const maintenance = createLedgerMaintenance(f.paths.stateDir);
  confirmation = `${ERASE_PHRASE} `;
  await f.command('erase-ledgers');
  assert.match(prompts.at(-1), /1 saved Captain task ledgers.*1 known unfinished or unresolved/);
  assert.equal(maintenance.preview().tasks, 1);
  confirmation = ERASE_PHRASE;
  let turnOffOther;
  f.ctx.ui.input = async () => {
    turnOffOther = createLedgerMaintenance(f.paths.stateDir).lease();
    return confirmation;
  };
  await f.command('erase-ledgers');
  assert.match(f.notices.at(-1)[0], /Turn Captain off/);
  turnOffOther();
  assert.equal(maintenance.preview().tasks, 1);
  f.ctx.ui.input = async () => confirmation;
  await f.command('erase-ledgers');
  assert.equal(maintenance.preview().names.length, 0);
  await f.command('on');
  assert.deepEqual((await f.tool('captain_tasks')).details, []);
  await f.command('off');
});

test('an interrupted erase still requires confirmation when no ledgers remain', async t => {
  const f = fixture(t);
  const maintenance = createLedgerMaintenance(f.paths.stateDir);
  assert.equal(maintenance.preview().names.length, 0);
  const interrupted = join(f.paths.stateDir, '.captain-ledger-erase-incomplete');
  writeFileSync(interrupted, 'captain-ledger-cutover-v1\n', { mode: 0o600 });
  f.ctx.mode = 'tui';
  f.ctx.hasUI = true;
  f.ctx.isIdle = () => true;
  const prompts = [];
  let confirmation;
  f.ctx.ui.input = async title => { prompts.push(title); return confirmation; };
  await f.command('erase-ledgers');
  assert.match(prompts.at(-1), /prior erasure was interrupted.*ALL 0 saved Captain task ledgers/);
  assert.throws(() => maintenance.lease(), /interrupted/);
  confirmation = ERASE_PHRASE;
  await f.command('erase-ledgers');
  assert.equal(prompts.length, 2);
  assert.match(f.notices.at(-1)[0], /Erased 0 Captain task ledgers/);
  assert.ok(!existsSync(interrupted));
  maintenance.lease()();
});

test('a confirmed erase during runtime replacement cancels the old ON handoff', async t => {
  const f = fixture(t);
  const maintenance = createLedgerMaintenance(f.paths.stateDir);
  await f.command('on');
  const task = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Review.' })).details;
  await f.tool('captain_tasks');
  await f.event('session_shutdown', { reason: 'reload' });
  const preview = maintenance.preview();
  assert.equal(preview.tasks, 1);
  assert.equal(maintenance.erase(preview.digest), 1);
  f.rebind();
  await f.event('session_start', { reason: 'reload' });
  await f.event('resources_discover', { reason: 'reload' });
  assert.match(f.notices.at(-1)[0], /ledgers were erased during navigation/);
  assert.ok(!f.pi.getActiveTools().includes('captain_delegate'));
  assert.equal(maintenance.preview().names.length, 0);
  await f.command('on');
  assert.deepEqual((await f.tool('captain_tasks')).details, []);
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1, task.id);
  await f.command('off');
});

test('Captain lifecycle does not discover or subscribe to Voice', async t => {
  const f = fixture(t);
  await f.event('session_start');
  await f.command('on');
  await f.event('before_agent_start', { systemPrompt: 'Original' });
  await f.command('off');
  await f.command('on');
  await f.event('session_shutdown', { reason: 'reload' });
  f.rebind();
  await f.event('session_start', { reason: 'reload' });
  await f.event('resources_discover', { reason: 'reload' });
  await f.event('session_shutdown', { reason: 'quit' });
  assert.ok(f.busActivity.includes('paj:captain-inspection:v1'));
  assert.deepEqual(f.busActivity.filter(name => name.startsWith('paj-voice:')), []);
});

function compactionEvent(entries = []) {
  return { branchEntries: entries, signal: new AbortController().signal, preparation: {
    firstKeptEntryId: 'kept-entry', tokensBefore: 12000, previousSummary: undefined,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
  } };
}

function compactionContext(f) {
  f.ctx.model = { id: 'test-model', api: 'test-api' };
  f.ctx.modelRegistry = { streamSimple() { throw new Error('Unexpected provider call'); } };
}

const compactResult = preparation => ({ summary: 'Reviewed summary',
  firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore,
  details: { readFiles: [], modifiedFiles: [] }, usage: { totalTokens: 10 } });

test('compaction stays stock while dormant, after disabling, and in a new session', async t => {
  let calls = 0;
  const f = fixture(t, { compact: async preparation => { calls++; return compactResult(preparation); } });
  compactionContext(f);
  const event = compactionEvent(f.entries);
  const fileOps = event.preparation.fileOps;
  assert.equal(await f.event('session_before_compact', event), undefined);
  assert.equal(event.preparation.fileOps, fileOps);
  assert.equal(calls, 0);
  await f.command('on');
  assert.equal((await f.event('session_before_compact', event)).compaction.details.pajCaptainCompaction, 1);
  await f.command('off');
  assert.equal(await f.event('session_before_compact', event), undefined);
  f.entries.length = 0;
  await f.event('session_start');
  assert.equal(await f.event('session_before_compact', event), undefined);
  assert.equal(calls, 1);
});

test('explicitly reactivated Captain retains the compaction hook and preserves result metadata', async t => {
  const f = fixture(t, { compact: async preparation => compactResult(preparation) });
  compactionContext(f);
  await f.command('on');
  await f.event('session_start');
  await f.command('on');
  const result = await f.event('session_before_compact', compactionEvent(f.entries));
  assert.equal(result.compaction.summary, 'Reviewed summary');
  assert.deepEqual(result.compaction.usage, { totalTokens: 10 });
  assert.equal(result.compaction.firstKeptEntryId, 'kept-entry');
});

test('enabled turns remind Captain to reread the complete skill after compaction', async t => {
  const f = fixture(t, { compact: async preparation => compactResult(preparation) });
  compactionContext(f);
  await f.command('on');
  for (const compacted of [false, true]) {
    if (compacted) await f.event('session_before_compact', compactionEvent(f.entries));
    const { systemPrompt } = await f.event('before_agent_start', { systemPrompt: 'Original' });
    assert.match(systemPrompt, /Read the complete .*skills\/paj-captain\/SKILL\.md/);
    assert.match(systemPrompt, /After compaction, read it again even if you read it earlier in the session/);
    assert.match(systemPrompt, /captain_tasks for current assignment details/);
  }
  await f.command('off');
  assert.equal(await f.event('before_agent_start', { systemPrompt: 'Original' }), undefined);
});

test('disabling Captain mid-compaction cancels instead of accepting stale results', async t => {
  let f;
  f = fixture(t, { compact: async preparation => { await f.command('off'); return compactResult(preparation); } });
  compactionContext(f);
  await f.command('on');
  assert.deepEqual(await f.event('session_before_compact', compactionEvent(f.entries)), { cancel: true });
  assert.match(f.notices.at(-1)[0], /mode changed/);
});

test('old, missing, and prerelease Pi runtimes cannot silently omit split-summary guidance', async t => {
  for (const piVersion of [undefined, '1.2.0', '1.5.1', '1.5.2-dev', 'invalid']) {
    let calls = 0;
    const f = fixture(t, { piVersion, compact: async preparation => { calls++; return compactResult(preparation); } });
    compactionContext(f);
    await f.command('on');
    assert.deepEqual(await f.event('session_before_compact', compactionEvent(f.entries)), { cancel: true });
    assert.equal(calls, 0);
    assert.match(f.notices.at(-1)[0], /requires Pi 1.5.2/);
  }
});

test('settings or notification failures cannot cause unguided fallback', async t => {
  const f = fixture(t);
  await f.command('on');
  f.pi.getSettings = () => { throw new Error('Settings unavailable'); };
  f.ctx.ui.notify = () => { throw new Error('Notification unavailable'); };
  assert.deepEqual(await f.event('session_before_compact', compactionEvent(f.entries)), { cancel: true });
});

test('stock compaction after Captain off carries its last structured file metadata', async t => {
  const f = fixture(t);
  const previous = { type: 'compaction', fromHook: true, summary: 'Previous summary',
    details: { pajCaptainCompaction: 1, readFiles: ['old.txt'], modifiedFiles: ['edited.txt'] } };
  f.entries.push(previous);
  const event = compactionEvent(f.entries);
  event.preparation.previousSummary = previous.summary;
  const original = event.preparation.fileOps;
  assert.equal(await f.event('session_before_compact', event), undefined);
  assert.deepEqual([...event.preparation.fileOps.read], ['old.txt']);
  assert.deepEqual([...event.preparation.fileOps.edited], ['edited.txt']);
  assert.equal(original.read.size, 0);
  previous.details.readFiles = null;
  assert.deepEqual(await f.event('session_before_compact', event), { cancel: true });
});

test('ordinary sessions stay dormant and disabled tools cannot execute', async t => {
  const f = fixture(t);
  await f.event('session_start');
  assert.equal(f.calls.length, 0);
  assert.equal(existsSync(f.paths.stateDir), false);
  assert.ok([...f.tools.values()].every(tool => tool.exposure === 'hidden'));
  assert.equal(await f.event('before_agent_start', { systemPrompt: 'Original' }), undefined);
  await assert.rejects(f.tool('captain_agents'), /Run \/captain/);
});

test('/captain activates only this session and preserves the existing system prompt', async t => {
  const f = fixture(t);
  await f.command('');
  assert.ok(f.pi.getActiveTools().includes('captain_delegate'));
  assert.ok(!f.pi.getActiveTools().includes('spawn_sub_agent'));
  assert.ok(f.pi.getActiveTools().includes('bash'));
  const prompt = await f.event('before_agent_start', { systemPrompt: 'Original repository instructions' });
  assert.ok(prompt.systemPrompt.startsWith('Original repository instructions\n'));
  assert.match(prompt.systemPrompt, /MAIN agents/);
  assert.match(prompt.systemPrompt, /almost no project work/);
  assert.match(prompt.systemPrompt, /even when busy/);
  assert.match(prompt.systemPrompt, /OWN regular subagent reviews/);
  assert.match(f.tools.get('captain_start_agent').description, /Only when no relevant existing MAIN/);
  assert.match(f.tools.get('captain_delegate').description, /resolve findings/);
  assert.match(prompt.systemPrompt, /keep routine progress quiet/);
  assert.equal(f.entries.at(-1).data.enabled, true);
  await f.command('off');
  assert.ok(f.pi.getActiveTools().includes('spawn_sub_agent'));
  assert.ok(!f.pi.getActiveTools().includes('captain_delegate'));
  assert.equal(await f.event('before_agent_start', { systemPrompt: 'Original' }), undefined);
});

test('activation requires a live main Paj identity and reports failure without enabling', async t => {
  const f = fixture(t, { client: { self: async () => { throw new Error('Paj is not available'); } } });
  await f.command('');
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  assert.equal(f.entries.length, 0);
  assert.ok(!f.inspection.some(data => data.enabled));
  assert.match(f.notices.at(-1)[0], /Paj is not available/);
});

test('failed inspection publication rolls activation back to ordinary mode', async t => {
  const f = fixture(t);
  f.pi.events.emit = (name, data) => {
    assert.equal(name, 'paj:captain-inspection:v1');
    f.inspection.push({ enabled: data.enabled });
    data.reply(data.enabled ? Promise.reject(new Error('Inspection publication failed')) : Promise.resolve());
  };
  await f.command('on');
  assert.deepEqual(f.inspection, [{ enabled: false }, { enabled: true }, { enabled: false }]);
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  assert.ok(f.pi.getActiveTools().includes('spawn_sub_agent'));
  assert.equal(f.entries.length, 0);
  assert.match(f.notices.at(-1)[0], /Inspection publication failed/);
});

test('tool activation failure revokes the acknowledged registry grant', async t => {
  const f = fixture(t);
  const registerTool = f.pi.registerTool;
  f.pi.registerTool = tool => {
    if (tool.exposure === 'direct') throw new Error('Tool activation failed');
    registerTool(tool);
  };
  await f.command('on');
  assert.deepEqual(f.inspection, [{ enabled: false }, { enabled: true }, { enabled: false }]);
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  assert.match(f.notices.at(-1)[0], /Tool activation failed/);
});

test('missing Paj receiver cannot enable Captain', async t => {
  const f = fixture(t);
  f.pi.events.emit = () => {};
  await f.command('on');
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  assert.equal(f.entries.length, 0);
  assert.match(f.notices.at(-1)[0], /compatible live Paj receiver/);
});

test('late activation acknowledgement cannot enable after lifecycle revocation', async t => {
  for (const boundary of ['session_shutdown', 'off']) {
    const f = fixture(t);
    let acknowledge;
    let requested;
    const request = new Promise(resolve => { requested = resolve; });
    const enabled = new Promise(resolve => { acknowledge = resolve; });
    const calls = [];
    f.pi.events.emit = (_name, data) => {
      calls.push(data.enabled);
      data.reply(data.enabled ? enabled : Promise.resolve());
      if (data.enabled) requested();
    };
    const activation = f.command('on');
    await request;
    assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
    if (boundary === 'off') await f.command('off');
    else await f.event(boundary);
    acknowledge();
    await activation;
    assert.deepEqual(calls, [false, true, false]);
    assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  }
});

test('a superseding failed activation revokes the previous pending grant', async t => {
  let checks = 0;
  const f = fixture(t, { client: { self: async () => {
    if (++checks > 1) throw new Error('Main registration disappeared');
    return self;
  } } });
  let acknowledge;
  let requested;
  let registryEnabled = false;
  let pending = Promise.resolve();
  const grantRequested = new Promise(resolve => { requested = resolve; });
  const grant = new Promise(resolve => { acknowledge = resolve; });
  f.pi.events.emit = (_name, data) => {
    pending = pending.then(async () => {
      if (data.enabled) { requested(); await grant; }
      registryEnabled = data.enabled;
    });
    data.reply(pending);
  };
  const first = f.command('on');
  await grantRequested;
  const second = f.command('on');
  acknowledge();
  await Promise.all([first, second]);
  assert.equal(registryEnabled, false);
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  assert.match(f.notices.at(-1)[0], /Main registration disappeared/);
});

test('off waits for registry revocation while immediately disabling Captain tools', async t => {
  const f = fixture(t);
  await f.command('on');
  let acknowledge;
  let settled = false;
  const revoked = new Promise(resolve => { acknowledge = resolve; });
  f.pi.events.emit = (_name, data) => data.reply(revoked);
  const off = f.command('off').then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  acknowledge();
  await off;
  assert.equal(settled, true);
});

test('cold startup never restores historical mode', async t => {
  const f = fixture(t);
  for (const reason of ['startup']) {
    await f.command('on');
    assert.deepEqual(f.inspection.at(-1), { enabled: true });
    await f.event('session_shutdown', { reason });
    assert.deepEqual(f.inspection.at(-1), { enabled: false });
    f.rebind();
    await f.event('session_start', { reason });
    await f.event('resources_discover', { reason });
    assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
    assert.deepEqual(f.inspection.at(-1), { enabled: false });
    assert.equal(await f.event('before_agent_start', { systemPrompt: 'Original' }), undefined);
  }
  await f.command('on');
  f.pi.setActiveTools(['read', 'spawn_sub_agent']);
  await f.event('session_tree');
  assert.ok(f.pi.getActiveTools().includes('captain_agents'));
  assert.ok(!f.pi.getActiveTools().includes('spawn_sub_agent'));
  assert.deepEqual(f.inspection.at(-1), { enabled: true });
  await f.command('off');
  f.pi.setActiveTools(['read', 'captain_agents']);
  await f.event('session_tree');
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
  assert.ok(f.entries.some(entry => entry.data.enabled));
  assert.ok(!f.tools.has('captain_mode'));
});

test('reload waits for fresh inspection and keeps task identity and request dedup without sending', async t => {
  const f = fixture(t);
  const params = { recipient: worker.id, assignment: 'Review and report.' };
  await f.command('on');
  const task = (await f.tool('captain_delegate', params, 'stable-request')).details;
  await f.event('session_shutdown', { reason: 'reload' });
  assert.deepEqual(f.inspection.at(-1), { enabled: false });
  f.rebind();
  await f.event('session_start', { reason: 'reload' });
  f.pi.appendEntry('paj-registration', { id: self.id });
  f.pi.appendEntry('unrelated-startup-metadata', {});
  assert.ok(!f.pi.getActiveTools().includes('captain_delegate'));
  await f.event('resources_discover', { reason: 'reload' });
  assert.deepEqual(f.inspection.at(-1), { enabled: true });
  assert.ok(f.pi.getActiveTools().includes('captain_delegate'));
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
  assert.equal((await f.tool('captain_tasks', { taskId: task.id })).details.id, task.id);
  assert.equal((await f.tool('captain_delegate', params, 'stable-request')).details.id, task.id);
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
  assert.equal(f.entries.filter(entry => entry.customType === 'paj-captain-mode').length, 1);
});

test('reload handoff is scoped to the open manager and identity and fails closed on a rejected regrant', async t => {
  for (const boundary of ['different-manager', 'different-identity', 'off', 'rejected']) {
    const f = fixture(t);
    await f.command('on');
    if (boundary === 'off') await f.command('off');
    await f.event('session_shutdown', { reason: 'reload' });
    f.rebind();
    if (boundary === 'different-manager') f.ctx.sessionManager = { ...f.ctx.sessionManager };
    if (boundary === 'different-identity') f.ctx.sessionManager.getSessionId = () => 'another-session';
    await f.event('session_start', { reason: 'reload' });
    if (boundary === 'rejected') f.pi.events.emit = (_name, data) => {
      data.reply(data.enabled ? Promise.reject(new Error('Inspection rejected')) : Promise.resolve());
    };
    const before = f.inspection.length;
    await f.event('resources_discover', { reason: 'reload' });
    assert.ok(!f.pi.getActiveTools().includes('captain_delegate'), boundary);
    assert.ok(!f.inspection.slice(before).some(data => data.enabled), boundary);
    if (boundary === 'rejected') assert.match(f.notices.at(-1)[0], /Captain stayed off/);
  }
});

test('off racing teardown wins over an ON handoff', async t => {
  const f = fixture(t);
  await f.command('on');
  let release;
  const revoked = new Promise(resolve => { release = resolve; });
  f.pi.events.emit = (_name, data) => data.reply(revoked);
  const shutdown = f.event('session_shutdown', { reason: 'reload' });
  const off = f.command('off');
  release();
  await Promise.all([shutdown, off]);
  f.rebind();
  await f.event('session_start', { reason: 'reload' });
  await f.event('resources_discover', { reason: 'reload' });
  assert.ok(!f.pi.getActiveTools().includes('captain_agents'));
});

test('pending activation cannot outlive off, shutdown or a changed session', async t => {
  for (const boundary of ['off', 'session_shutdown', 'identity']) {
    let resolve;
    let checking;
    const checked = new Promise(done => { checking = done; });
    const f = fixture(t, { client: { self: () => {
      checking();
      return new Promise(done => { resolve = done; });
    } } });
    const activation = f.command('on');
    await checked;
    if (boundary === 'off') await f.command('off');
    else if (boundary === 'identity') f.ctx.sessionManager.getSessionId = () => 'different-session';
    else await f.event(boundary);
    resolve(self);
    await activation;
    assert.ok(!f.inspection.some(data => data.enabled), boundary);
    assert.ok(!f.pi.getActiveTools().includes('captain_agents'), boundary);
  }
});

test('subagent tools and untracked requests are blocked while main-only questions remain possible', async t => {
  const f = fixture(t);
  await f.command('');
  assert.equal((await f.event('tool_call', { toolName: 'spawn_sub_agent', input: {} })).block, true);
  assert.equal((await f.event('tool_call', { toolName: 'send_agent_message', input: { recipient: worker.id, kind: 'request' } })).block, true);
  assert.equal(await f.event('tool_call', { toolName: 'send_agent_message', input: { recipient: worker.id, kind: 'question' } }), undefined);
  assert.equal((await f.event('tool_call', { toolName: 'send_agent_message', input: { recipient: 'child', kind: 'question' } })).block, true);
});

test('shared Paj inspection authorizes child observation while messaging remains main-only', async t => {
  const f = fixture(t);
  f.pi.setActiveTools([...f.pi.getActiveTools(), 'inspect_agent']);
  await f.command('');
  const prompt = await f.event('before_agent_start', { systemPrompt: 'Original' });
  assert.match(prompt.systemPrompt, /use Paj inspect_agent/);
  assert.equal(await f.event('tool_call', { toolName: 'inspect_agent', input: { recipient: worker.id } }), undefined);
  assert.equal(await f.event('tool_call', { toolName: 'inspect_agent', input: { recipient: 'child' } }), undefined);
  assert.match(prompt.systemPrompt, /direct all instructions through the owning main/);
  assert.equal((await f.event('tool_call', { toolName: 'send_agent_message',
    input: { recipient: 'child', kind: 'update' } })).block, true);
  await f.command('off');
  assert.equal(await f.event('tool_call', { toolName: 'inspect_agent', input: { recipient: 'child' } }), undefined);
});

test('missing shared inspection is explicit rather than assumed to provide live access', async t => {
  const f = fixture(t);
  await f.command('');
  const prompt = await f.event('before_agent_start', { systemPrompt: 'Original' });
  assert.match(prompt.systemPrompt, /Live inspection is unavailable/);
});

test('delegation persists a queued task, accepts a worker outside launch roots and does not resend', async t => {
  const f = fixture(t);
  await f.command('');
  const first = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Review changes. Report checks.' })).details;
  assert.equal(first.status, 'queued');
  await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Review changes. Report checks.' });
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
  const tasks = (await f.tool('captain_tasks')).details;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, first.id);
});

test('task views show capacity, questions, uncertainty, reported results and last-known freshness', async t => {
  let unavailable = false;
  let historyFailed = false;
  let recordFailed = false;
  let registration = self;
  const messages = [];
  const f = fixture(t, { client: {
    self: async () => { if (unavailable) throw new Error('Paj unavailable'); return registration; },
    readPage: async (id, after) => {
      if (historyFailed) throw new Error('Paj read unavailable');
      const available = id === self.id ? messages : [];
      return { status: 'ok', nextCursor: String(available.length), hasMore: false,
        messages: recordFailed ? [{ to: 'wrong-recipient' }] : available.slice(Number(after ?? 0)) };
    },
    send: async () => { throw new Error('Dispatch timed out'); },
  } });
  await f.command('on');
  const task = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Review the draft.' })).details;
  const envelope = { from: { id: worker.id, name: worker.name }, to: self.id, taskId: task.id };
  const questionId = '30000000-0000-4000-8000-000000000002';
  messages.push({ ...envelope, id: questionId, kind: 'question', text: 'Which draft?', createdAtMs: 1 });
  await f.tool('captain_reply', { taskId: task.id, questionId, answer: 'The current one.' });
  messages.push({ ...envelope, id: '30000000-0000-4000-8000-000000000003',
    kind: 'result', text: 'Review reported with caveats.', createdAtMs: 2 });
  const response = await f.tool('captain_tasks');
  const fresh = JSON.parse(response.content[0].text);
  assert.equal(response.details[0].id, task.id);
  assert.equal(fresh.freshness.status, 'refreshed');
  assert.equal(fresh.capacity.remainingTasks, 127);
  assert.equal(fresh.capacity.remainingBytes + fresh.capacity.usedBytes, 16 * 1024 * 1024);
  assert.equal(fresh.tasks[0].status, 'result_reported');
  assert.equal(fresh.tasks[0].requestEnqueue, 'unknown');
  assert.equal(fresh.tasks[0].unansweredQuestions, 1);
  assert.equal(fresh.tasks[0].nextQuestion, null);
  assert.equal(fresh.tasks[0].freshness, 'refreshed');
  assert.equal(fresh.tasks[0].nextUncertainReply.questionId, questionId);
  assert.equal(fresh.tasks[0].reportedOutcome, 'Review reported with caveats.');
  registration = { ...self, id: '10000000-0000-4000-8000-000000000004' };
  const older = JSON.parse((await f.tool('captain_tasks')).content[0].text);
  assert.equal(older.freshness.pajRegistration, registration.id);
  assert.equal(older.tasks[0].freshness, 'last_known');
  historyFailed = true;
  await f.command('tasks');
  const [saved, level] = f.notices.at(-1);
  assert.equal(level, 'info');
  assert.match(saved, /^Captain tasks — last known \(paj read failed\)/);
  assert.ok(saved.includes(task.id));
  assert.match(saved, /result reported; request enqueue uncertain; 1 unanswered; 1 uncertain reply/);
  assert.match(saved, /report: Review reported with caveats/);
  historyFailed = false;
  recordFailed = true;
  const unrecorded = JSON.parse((await f.tool('captain_tasks')).content[0].text);
  assert.equal(unrecorded.freshness.reason, 'ledger_recording_failed');
  recordFailed = false;
  assert.equal(JSON.parse((await f.tool('captain_tasks')).content[0].text).freshness.status, 'refreshed');
  unavailable = true;
  const detail = await f.tool('captain_tasks', { taskId: task.id });
  assert.equal(detail.details.id, task.id);
  const detailView = JSON.parse(detail.content[0].text);
  assert.equal(detailView.freshness.status, 'last_known');
  assert.equal(detailView.detail.id, task.id);
  await assert.rejects(f.tool('captain_reply', { taskId: task.id, questionId, answer: 'Retry.' }), /Paj unavailable/);
  await f.command('off');
  await assert.rejects(f.tool('captain_tasks'), /disabled/);
});

test('the human list puts attention first and shows exact retained detail, even while off', async t => {
  let readCalls = 0;
  let storeOpens = 0;
  let shouldSend = true;
  const f = fixture(t, {
    createTaskStore: file => { storeOpens++; return createTaskStore(file); },
    client: {
      readPage: async () => { readCalls++; return { status: 'ok', nextCursor: '0', hasMore: false, messages: [] }; },
      send: async args => {
        if (!shouldSend) throw new Error('Dispatch timed out');
        return { ...args, id: '30000000-0000-4000-8000-000000000001',
          from: { id: self.id, name: self.name }, to: worker.id, createdAtMs: 1 };
      },
    },
  });
  const activeTools = f.pi.getActiveTools();
  await f.command('tasks');
  assert.match(f.notices.at(-1)[0], /^Captain tasks — last known .*\n0 tracked.*\nNo saved assignments/);
  assert.ok(!existsSync(f.paths.stateDir));
  assert.ok(!existsSync(f.paths.configFile));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.busActivity, []);
  assert.deepEqual(f.entries, []);
  assert.equal(storeOpens, 0);
  assert.equal(readCalls, 0);
  await f.command('on');
  const queued = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Queued.' }, 'first')).details;
  shouldSend = false;
  const assignment = `Review thoroughly.\n${'Long '.repeat(60)}full retained tail`;
  const uncertain = (await f.tool('captain_delegate', { recipient: worker.id, assignment }, 'second')).details;
  await f.command('tasks');
  const list = f.notices.at(-1)[0];
  assert.match(list, /refreshed for the current Paj registration\n2 tracked · 1 needs attention/);
  assert.match(list, /request enqueue uncertain/);
  assert.ok(list.indexOf(uncertain.id) < list.indexOf(queued.id));
  assert.doesNotMatch(list, /full retained tail/);
  await f.command(`tasks   ${uncertain.id}  `);
  assert.match(f.notices.at(-1)[0], /refreshed for the current Paj registration/);
  assert.match(f.notices.at(-1)[0], /full retained tail/);
  assert.ok(!f.notices.at(-1)[0].includes(queued.id));

  await f.command('off');
  const file = join(f.paths.stateDir, `${ownPiId}.json`);
  const ledger = JSON.parse(readFileSync(file, 'utf8'));
  const retained = ledger.tasks.find(task => task.id === uncertain.id);
  retained.status = 'prepared';
  retained.events = [1, 2, 3].map(n => ({
    id: `30000000-0000-4000-8000-${String(n + 10).padStart(12, '0')}`,
    from: { id: worker.id, name: worker.name }, to: self.id, taskId: retained.id,
    kind: 'update', createdAtMs: n, text: `${'x'.repeat(12000)}retained update ${n}`,
  }));
  writeFileSync(file, JSON.stringify(ledger));
  const savedBytes = readFileSync(file);
  const savedMtime = statSync(file).mtimeMs;
  const names = readdirSync(f.paths.stateDir);
  const activity = [readCalls, storeOpens, f.calls.length, f.busActivity.length, f.entries.length];
  await f.command(`tasks ${uncertain.id}`);
  const detail = f.notices.at(-1)[0];
  assert.match(detail, /^Captain tasks — last known \(Captain is off; saved ledger only\)/);
  assert.match(detail, /request prepared/);
  assert.match(detail, /full retained tail/);
  assert.match(detail, /Dispatch timed out/);
  assert.ok(Buffer.byteLength(detail) > 32768);
  assert.match(detail, /retained update 3/);
  assert.doesNotMatch(detail, /fullOutputPath/);
  await f.command('tasks unknown');
  assert.match(f.notices.at(-1)[0], /Unknown Captain assignment in the saved ledger/);
  await f.command('tasks too many');
  assert.match(f.notices.at(-1)[0], /Usage: \/captain tasks \[task-id\]/);
  f.ctx.sessionManager.getSessionId = () => 'another-Pi-session';
  await f.command('tasks');
  assert.match(f.notices.at(-1)[0], /0 tracked/);
  assert.deepEqual([readCalls, storeOpens, f.calls.length, f.busActivity.length, f.entries.length], activity);
  assert.deepEqual(readdirSync(f.paths.stateDir), names);
  assert.deepEqual(readFileSync(file), savedBytes);
  assert.equal(statSync(file).mtimeMs, savedMtime);
  assert.deepEqual(f.pi.getActiveTools(), activeTools);
  await assert.rejects(f.tool('captain_tasks'), /disabled/);
  assert.equal(createLedgerMaintenance(f.paths.stateDir).preview().tasks, 2);
});

test('a human refresh retains its maintenance lease and cannot display old data after off', async t => {
  let markStarted;
  let finishPage;
  const started = new Promise(resolve => { markStarted = resolve; });
  const f = fixture(t, { client: { readPage: async () => {
    markStarted();
    return new Promise(resolve => { finishPage = resolve; });
  } } });
  await f.command('on');
  const task = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Review.' })).details;
  const pending = f.command(`tasks ${task.id}`);
  await started;
  await f.command('off');
  const maintenance = createLedgerMaintenance(f.paths.stateDir);
  assert.throws(() => maintenance.preview(), /finishing an operation/);
  await f.command('tasks');
  assert.match(f.notices.at(-1)[0], /last known/);
  finishPage({ status: 'ok', hasMore: false, nextCursor: '0', messages: [] });
  await pending;
  assert.match(f.notices.at(-1)[0], /session changed or is off/);
  assert.ok(!f.notices.at(-1)[0].includes(task.id));
  assert.equal(maintenance.preview().tasks, 1);
});

test('indexed refresh resumes bounded backlog and fails closed on a source gap without legacy fallback', async t => {
  let task;
  let reset = false;
  const cursors = [];
  const f = fixture(t, { client: {
    readPage: async (_recipient, after) => {
      cursors.push(after);
      if (reset) return { status: 'gap', reason: 'reset' };
      const n = Number(after ?? 0) + 1;
      return { status: 'ok', nextCursor: String(n), hasMore: n < 6, messages: [{
        id: `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        from: { id: worker.id, name: worker.name }, to: self.id, taskId: task.id,
        kind: n === 1 ? 'question' : n === 6 ? 'result' : 'update', text: `message ${n}`, createdAtMs: n,
      }] };
    },
  } });
  await f.command('on');
  task = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Review.' })).details;
  const view = async () => JSON.parse((await f.tool('captain_tasks')).content[0].text);
  const partial = await view();
  assert.equal(partial.freshness.reason, 'paj_catchup_in_progress');
  assert.equal(partial.tasks[0].unansweredQuestions, 1);
  assert.deepEqual(cursors, [undefined, '1', '2', '3']);
  const caughtUp = await view();
  assert.equal(caughtUp.freshness.status, 'refreshed');
  assert.equal(caughtUp.tasks[0].reportedOutcome, 'message 6');
  reset = true;
  assert.equal((await view()).freshness.reason, 'paj_reset');
  await assert.rejects(f.tool('captain_reply', { taskId: task.id, questionId: 'unknown', answer: 'No.' }), /paj_reset/);
  assert.deepEqual(cursors, [undefined, '1', '2', '3', '4', '5', '6', '6']);
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('a terminal page does not mark a replaced registration current', async t => {
  const replacement = { ...self, id: '10000000-0000-4000-8000-000000000009' };
  let registration = self;
  const cursors = [];
  const f = fixture(t, { client: {
    self: async () => registration,
    readPage: async (id, after) => {
      cursors.push([id, after]);
      registration = replacement;
      return { status: 'ok', messages: [], nextCursor: `zero-${id}`, hasMore: false };
    },
  } });
  await f.command('on');
  const view = async () => JSON.parse((await f.tool('captain_tasks')).content[0].text);
  assert.equal((await view()).freshness.reason, 'paj_registration_changed');
  assert.equal((await view()).freshness.pajRegistration, replacement.id);
  assert.deepEqual(cursors, [[self.id, undefined], [replacement.id, undefined]]);
});

test('a large exact task view stays bounded and preserves private full details', async t => {
  const f = fixture(t, { client: { resolveMain: async () => ({ ...worker, name: '🧪'.repeat(20000) }) } });
  await f.command('on');
  const task = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Review.' })).details;
  const fullTask = JSON.parse(readFileSync(task.fullOutputPath, 'utf8'));
  t.after(() => rmSync(dirname(task.fullOutputPath), { recursive: true, force: true }));
  const response = await f.tool('captain_tasks', { taskId: fullTask.id });
  const text = response.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 32768);
  const view = JSON.parse(text);
  assert.equal(view.shownTasks, 1);
  assert.equal(view.tasks[0].taskId, fullTask.id);
  assert.ok(view.fullOutputPath);
  t.after(() => rmSync(dirname(view.fullOutputPath), { recursive: true, force: true }));
  assert.equal(statSync(view.fullOutputPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(view.fullOutputPath, 'utf8')).target.name, fullTask.target.name);
});

test('unknown delivery remains visible and is never automatically resent', async t => {
  const f = fixture(t, { client: { send: async args => { f.calls.push(['send', args]); throw new Error('Timeout after dispatch'); } } });
  await f.command('');
  const task = (await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Finite task' })).details;
  assert.equal(task.status, 'delivery_unknown');
  await f.tool('captain_delegate', { recipient: worker.id, assignment: 'Finite task' });
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 1);
});

test('launch receives freshly read policy and stable request identity, and shutdown does not stop workers', async t => {
  const launches = [];
  const f = fixture(t, { launchMain: async (...args) => { launches.push(args); return { status: 'launched' }; } });
  await f.command('');
  saveConfig(f.paths.configFile, { workspaces: { allow: ['~/Development/**', '~/.nixos'] } });
  await f.tool('captain_start_agent', { workspace: '~/.nixos' }, 'launch-id');
  assert.deepEqual(launches[0][1].allow, ['~/Development/**', '~/.nixos']);
  assert.equal(launches[0][0].requestId, `${ownPiId}:launch-id`);
  await f.event('session_shutdown');
  assert.equal(launches.length, 1);
});

test('settings update only the shared Captain section and are reflected in the next prompt', async t => {
  const f = fixture(t);
  const siblings = { subagents: { future: ['opaque'] }, voice: { future: true }, other: null };
  writeFileSync(f.paths.configFile, JSON.stringify(siblings));
  await f.command('');
  await f.tool('captain_settings', { allow: ['~/Development/**', '~/.nixos'], progress: true, verbosity: 'detailed' });
  const config = loadConfig(f.paths.configFile);
  assert.equal(config.reporting.progress, true);
  assert.deepEqual(JSON.parse(readFileSync(f.paths.configFile, 'utf8')), { ...siblings, captain: config });
  assert.equal(f.paths.configFile, join(f.root, 'paj.json'));
  const prompt = await f.event('before_agent_start', { systemPrompt: 'Original' });
  assert.match(prompt.systemPrompt, /include useful progress/);
  assert.match(prompt.systemPrompt, /detailed/);
});

test('aborting during target resolution prevents an unsubmitted delegation', async t => {
  const controller = new AbortController();
  const f = fixture(t, { client: { resolveMain: async () => { controller.abort(); return worker; } } });
  await f.command('');
  await assert.rejects(f.tools.get('captain_delegate').execute('cancelled',
    { recipient: worker.id, assignment: 'Must not dispatch' }, controller.signal, undefined, f.ctx));
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 0);
});

test('malformed live configuration keeps a protective Captain prompt and blocks delegation', async t => {
  const f = fixture(t);
  await f.command('');
  writeFileSync(f.paths.configFile, '{');
  const prompt = await f.event('before_agent_start', { systemPrompt: 'Original' });
  assert.match(prompt.systemPrompt, /configuration is invalid/);
  await assert.rejects(f.tool('captain_delegate', { recipient: worker.id, assignment: 'Do not dispatch' }));
  assert.equal(f.calls.filter(call => call[0] === 'send').length, 0);
});

test('large tool output is bounded and the complete private result remains readable', async t => {
  const large = Array.from({ length: 100 }, (_, index) => ({ ...worker, name: `${index}-${'x'.repeat(1000)}` }));
  const f = fixture(t, { client: { listMain: async () => large } });
  await f.command('');
  const output = await f.tool('captain_agents');
  assert.equal(output.details.truncated, true);
  t.after(() => rmSync(dirname(output.details.fullOutputPath), { recursive: true, force: true }));
  assert.ok(Buffer.byteLength(output.content[0].text) < 32768);
  assert.equal(statSync(output.details.fullOutputPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(output.details.fullOutputPath, 'utf8')), large);
});
