import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') {
      return { shortCircuit: true, url: 'data:text/javascript,export class LlmAdapter {} export class LlmError extends Error { constructor(m, c) { super(m); this.code = c; } }' };
    }
    return nextResolve(specifier, context);
  },
});

const { WorkCore } = await import('../dsh-connect/work-core.mjs');
const { CodexEngine } = await import('../vendor/ds-bot/src/host/local-agents/codex.js');
const { LocalAgentAdapter, renderReplay } = await import('../vendor/ds-bot/src/host/local-agents/adapter.js');

function makeWorkHarness() {
  const dir = mkdtempSync(path.join(tmpdir(), 'workcore-resilience-'));
  let seq = 0;
  const createdSessions = [];
  const agents = new Map();
  let coreRef = null;
  const ctx = {
    tools: { guard: () => () => {} },
    on: () => () => {},
    workspaceRegistry: { async archiveSession() {} },
    sessionController: {
      async create({ cwd }) {
        const sessionId = `worker-sess-${++seq}`;
        createdSessions.push({ sessionId, cwd });
        const registered = coreRef ? coreRef.workerTools(sessionId) : [];
        agents.set(sessionId, {
          session: { id: sessionId },
          ctx: { tools: { register: d => registered.push(d), schemas: () => registered.map(d => ({ name: d.name })), restrict: () => {} } },
        });
        return { sessionId };
      },
      async selectModel({ provider, model }) { return { selected: { provider, model } }; },
      async prompt() {},
    },
  };
  const native = {
    async state() { return { mainBotIds: ['bot-main'], bots: [] }; },
    async bot(id) { return { id, name: 'zhenying', model: 'deepseek-official/deepseek-flash', workerModel: 'codex-cli/gpt-6.1-sol' }; },
    async agent(sid) {
      const a = agents.get(sid);
      if (!a) throw new Error('not found');
      return a;
    },
  };
  const state = { tasks: {} };
  const core = new WorkCore({ ctx, native, node: { id: 'node-1', nativeBotId: 'bot-zy', directory: dir }, state, save: async () => {} });
  coreRef = core;
  core.frontSessions.add('front-1');
  return { core, state, createdSessions, cleanup: () => { core.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

test('renderReplay preserves full latest message without 2000-char truncation while capping older history', () => {
  const older = 'A'.repeat(3_500);
  const latestBrief = `## 任务说明\n${'B'.repeat(9_500)}END_MARKER`;
  const out = renderReplay([
    { role: 'user', content: [{ type: 'text', text: older }] },
    { role: 'user', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: latestBrief }] },
    { role: 'user', source: { kind: 'runtime-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Current runtime context...' }] },
    { role: 'user', source: { kind: 'time-context', form: 'snapshot' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 1, step 1' }] },
  ], 'sys');
  assert.ok(out.includes('END_MARKER'), 'latest message must not be truncated even when followed by time-context snapshot');
  assert.ok(out.includes('B'.repeat(9_500)), 'full latest brief should remain intact');
  assert.ok(!out.includes('Time sampled while preparing'), 'time-context snapshot must be filtered out of replay');
  assert.ok(!out.includes('A'.repeat(2_001)), 'older replayed messages remain capped at 2000 chars');
});

test('LocalAgentAdapter.sendInput falls back to live.queue when steer rejects instead of emitting fatal error', async () => {
  const adapter = new LocalAgentAdapter({
    rt: {},
    customAgents: () => [],
    findExecutable: () => undefined,
    spawnEngine: () => { throw new Error('unused'); },
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'danger-full-access',
    cwdFor: async () => tmpdir(),
    probeCwd: () => tmpdir(),
    toolsFor: () => [],
  });
  const pushed = [];
  const live = {
    dead: false,
    state: 'suspended',
    spec: { kind: 'codex' },
    queue: [],
    engineSession: { threadId: 'th-1', turnId: 'turn-1' },
    engine: {
      async steer() { throw new Error('turn/steer rejected while suspended'); },
      async prompt() { throw new Error('should not prompt while suspended'); },
    },
    push: ev => pushed.push(ev),
  };

  adapter.sendInput(live, '前台答复：补发完整说明', undefined);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(pushed, [], 'steer rejection must not push fatal error event');
  assert.deepEqual(live.queue, ['前台答复：补发完整说明'], 'rejected steer must fall back to queue');
});

test('CodexEngine.steer sends expectedTurnId and rejects on RPC error; compact returns false on timeout', async () => {
  const engine = new CodexEngine('codex-cli', { name: 'Codex', command: 'codex' }, { findExecutable: () => '/bin/codex' });
  const calls = [];
  engine.peer = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'turn/steer') throw new Error('expectedTurnId mismatch');
      if (method === 'thread/compact/start') return { ok: true };
      return {};
    },
  };
  const thread = { threadId: 'th-1', turnId: 'turn-42', compacting: false };

  await assert.rejects(() => engine.steer(thread, 'hello'), /expectedTurnId mismatch/);
  assert.equal(calls[0].method, 'turn/steer');
  assert.equal(calls[0].params.expectedTurnId, 'turn-42');

  const timedOut = await engine.compact(thread, { timeoutMs: 25 });
  assert.equal(timedOut, false, 'compact timeout must return false rather than pretending it finished');
  assert.equal(thread.compacting, false);
});

test('CodexEngine.prompt retries through ActiveTurnNotSteerable Compact until turn/start succeeds', async () => {
  const engine = new CodexEngine('codex-cli', { name: 'Codex', command: 'codex' }, { findExecutable: () => '/bin/codex' });
  let attempts = 0;
  engine.peer = {
    async request(method) {
      assert.equal(method, 'turn/start');
      attempts += 1;
      if (attempts <= 5) throw new Error('failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }');
      return { turn: { id: 'turn-after-compact' } };
    },
  };
  const thread = { threadId: 'th-1' };
  const turnId = await engine.prompt(thread, [{ type: 'text', text: 'continue' }], {
    compactRetryMax: 8,
    compactRetryBaseMs: 5,
    compactRetryCapMs: 10,
  });
  assert.equal(turnId, 'turn-after-compact');
  assert.equal(attempts, 6);
});

test('WorkCore does not keep failed worker sessions sticky and honors fresh=true', async () => {
  const h = makeWorkHarness();
  try {
    const res1 = await h.core.dispatch({ issueId: 'I-24', title: 'first', brief: 'do work', audience: 'dev' });
    const id1 = res1.match(/T-[0-9a-f]+/)[0];
    const t1 = h.state.tasks[id1];
    assert.equal(h.createdSessions.length, 1);

    // Fail task 1 -> must NOT be saved as sticky.
    await h.core.finish(t1, { status: 'failed', summary: 'Compact error' });
    assert.equal(h.state.stickyWorkers?.['I-24'], undefined);

    // Dispatch task 2 -> must create a brand-new session.
    const res2 = await h.core.dispatch({ issueId: 'I-24', title: 'second', brief: 'retry', audience: 'dev' });
    const id2 = res2.match(/T-[0-9a-f]+/)[0];
    const t2 = h.state.tasks[id2];
    assert.equal(h.createdSessions.length, 2);
    assert.notEqual(t2.sessionId, t1.sessionId);

    // Complete task 2 -> now sticky is saved.
    await h.core.finish(t2, { status: 'done', summary: 'ok', reply: 'ok' });
    assert.equal(h.state.stickyWorkers?.['I-24']?.sessionId, t2.sessionId);

    // Dispatch task 3 with fresh=true -> must bypass sticky and create a 3rd session.
    const res3 = await h.core.dispatch({ issueId: 'I-24', title: 'third', brief: 'clean start', audience: 'dev', fresh: true });
    const id3 = res3.match(/T-[0-9a-f]+/)[0];
    const t3 = h.state.tasks[id3];
    assert.equal(h.createdSessions.length, 3);
    assert.notEqual(t3.sessionId, t2.sessionId);
  } finally {
    h.cleanup();
  }
});

test('WorkCore registers workerOwners on runtime so secrets can inherit owner Bot credentials', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'workcore-secret-owner-'));
  const runtime = {};
  const agents = new Map();
  let coreRef = null;
  const ctx = {
    tools: { guard: () => () => {} },
    on: () => () => {},
    workspaceRegistry: { async archiveSession() {} },
    sessionController: {
      async create() {
        const sessionId = 'worker-secret-1';
        const registered = coreRef ? coreRef.workerTools(sessionId) : [];
        agents.set(sessionId, {
          session: { id: sessionId },
          ctx: { tools: { register: d => registered.push(d), schemas: () => registered.map(d => ({ name: d.name })), restrict: () => {} } },
        });
        return { sessionId };
      },
      async selectModel({ provider, model }) { return { selected: { provider, model } }; },
      async prompt() {},
    },
  };
  const native = {
    runtime,
    async state() { return { mainBotIds: ['bot-main'], bots: [] }; },
    async bot(id) { return { id, name: 'zhenying', model: 'deepseek-official/deepseek-flash', workerModel: 'codex-cli/gpt-6.1-sol' }; },
    async agent(sid) { return agents.get(sid); },
  };
  const core = new WorkCore({ ctx, native, node: { id: 'node-1', nativeBotId: 'bot-zy', directory: dir }, state: { tasks: {} }, save: async () => {} });
  coreRef = core;
  core.frontSessions.add('front-1');
  try {
    await core.dispatch({ issueId: 'I-99', title: 'merge MR', brief: 'merge', audience: 'dev' });
    assert.equal(runtime.workerOwners?.get('worker-secret-1'), 'bot-zy');
  } finally {
    core.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkCore defaults to unlimited front tool calls and injects elapsed-time reminder past frontRemindMinutes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'workcore-elapsed-'));
  const listeners = new Map();
  const ctx = {
    tools: { guard: () => () => {} },
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev); },
    sessionController: { async create() { return { sessionId: 'w-1' }; }, async selectModel() { return {}; }, async prompt() {} },
  };
  const core = new WorkCore({
    ctx,
    native: { runtime: { state: { prefs: {} } } },
    node: { id: 'node-1', nativeBotId: 'bot-zy', directory: dir },
    state: { tasks: {} },
    save: async () => {},
  });
  core.frontSessions.add('front-1');
  try {
    // Default frontMaxToolCalls is 0 (no hard cap on tool call count).
    for (let i = 0; i < 12; i++) {
      assert.equal(core.guard({ name: 'bash', agent: { session: { id: 'front-1' } }, turn: 1 }), undefined);
    }

    const wrap = listeners.get('tools/execute');
    assert.equal(typeof wrap, 'function');

    // Within 10-minute default threshold -> lightweight timer line.
    core.frontTurnStartedAt.set('front-1', Date.now() - 45_000);
    const shortRes = await wrap(
      { name: 'bash', agent: { session: { id: 'front-1' } } },
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    );
    const shortText = shortRes.content.map(c => c.text).join('\n');
    assert.match(shortText, /本轮前台已执行 .*建议上限 10 分钟/);
    assert.doesNotMatch(shortText, /耗时提醒/);

    // Beyond 10-minute threshold -> soft split reminder.
    core.frontTurnStartedAt.set('front-1', Date.now() - 11 * 60_000);
    const longRes = await wrap(
      { name: 'bash', agent: { session: { id: 'front-1' } } },
      async () => ({ content: [{ type: 'text', text: 'still working' }] }),
    );
    const longText = longRes.content.map(c => c.text).join('\n');
    assert.match(longText, /\[耗时提醒\]/);
    assert.match(longText, /dispatch_work/);

    // FRONT_TOOLS (like issue_get) are not annotated.
    const teamRes = await wrap(
      { name: 'issue_get', agent: { session: { id: 'front-1' } } },
      async () => ({ content: [{ type: 'text', text: '#24' }] }),
    );
    assert.equal(teamRes.content.length, 1);
  } finally {
    core.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});


