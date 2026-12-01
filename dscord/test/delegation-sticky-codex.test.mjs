import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkCore } from '../dsh-connect/work-core.mjs';
import { cliMode } from '../vendor/ds-bot/src/host/local-agents/engines.js';

function makeHarness({ nativeBotId = 'bot-kiki', bots = [], mainBotIds = ['bot-main'] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'workcore-sticky-'));
  let seq = 0;
  const createdSessions = [];
  const prompts = [];
  const archived = [];
  const agents = new Map();
  let coreRef = null;

  const ctx = {
    tools: { guard: () => () => {} },
    on: () => () => {},
    workspaceRegistry: {
      async archiveSession(sid) { archived.push(sid); },
    },
    sessionController: {
      async create({ cwd }) {
        const sessionId = `worker-sess-${++seq}`;
        createdSessions.push({ sessionId, cwd });
        // Pre-bind raw workerTools(sessionId) to avoid importing @deepseek-ai/dsh-tools outside host runtime.
        const registered = coreRef ? coreRef.workerTools(sessionId) : [];
        agents.set(sessionId, {
          session: { id: sessionId },
          ctx: {
            tools: {
              register: def => registered.push(def),
              schemas: () => registered.map(d => ({ name: d.name })),
              restrict: () => {},
            },
          },
          _registered: registered,
        });
        return { sessionId };
      },
      async selectModel({ provider, model }) {
        return { selected: { provider, model } };
      },
      async prompt({ sessionId, content }) {
        prompts.push({ sessionId, text: content.map(c => c.text).join('') });
      },
    },
  };

  const native = {
    async state() {
      return { mainBotIds, bots };
    },
    async bot(id) {
      return bots.find(b => b.id === id) || { id, name: 'kiki', model: 'deepseek-account/deepseek-flash', workerModel: 'codex-cli/gpt-6.1-sol' };
    },
    async agent(sid) {
      const a = agents.get(sid);
      if (!a) throw new Error('not found');
      return a;
    },
  };

  const state = { tasks: {} };
  const core = new WorkCore({
    ctx,
    native,
    node: { id: 'node-1', nativeBotId, directory: dir },
    state,
    save: async () => {},
  });
  coreRef = core;
  core.frontSessions.add('front-1');

  return {
    core, state, createdSessions, prompts, archived, agents,
    cleanup: () => { core.dispose(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('Main Bot is refused dispatch_work when specialist Bots exist, while specialist Bots can dispatch', async () => {
  const bots = [
    { id: 'bot-main', name: '鲸鱼', model: 'deepseek-official/deepseek-flash' },
    { id: 'bot-kiki', name: 'kiki', model: 'deepseek-account/deepseek-flash', workerModel: 'codex-cli/gpt-6.1-sol' },
  ];
  const mainH = makeHarness({ nativeBotId: 'bot-main', bots, mainBotIds: ['bot-main'] });
  try {
    const res = await mainH.core.dispatch({ title: '建画布', brief: '上传首帧图', audience: '用户' });
    assert.match(res, /主 Bot 负责统筹派工与验收/);
    assert.match(res, /kiki/);
    assert.equal(mainH.createdSessions.length, 0);
  } finally {
    mainH.cleanup();
  }

  const soloMainH = makeHarness({ nativeBotId: 'bot-main', bots: [bots[0]], mainBotIds: ['bot-main'] });
  try {
    const res = await soloMainH.core.dispatch({ title: '单人任务', brief: '查文件', audience: '用户' });
    assert.match(res, /已派工/);
    assert.equal(soloMainH.createdSessions.length, 1);
  } finally {
    soloMainH.cleanup();
  }
});

test('WorkCore reuses warm sticky worker session across follow-up tasks on the same issueId', async () => {
  const bots = [
    { id: 'bot-main', name: '鲸鱼', model: 'deepseek-official/deepseek-flash' },
    { id: 'bot-kiki', name: 'kiki', model: 'deepseek-account/deepseek-flash', workerModel: 'codex-cli/gpt-6.1-sol' },
  ];
  const h = makeHarness({ nativeBotId: 'bot-kiki', bots, mainBotIds: ['bot-main'] });
  try {
    const firstMsg = await h.core.dispatch({ title: '出 6 张图', brief: '生成首帧图', audience: '鲸鱼', issueId: 'I-11' });
    assert.match(firstMsg, /已派工/);
    assert.equal(h.createdSessions.length, 1);
    const sid = h.createdSessions[0].sessionId;
    const t1 = h.core.tasks()[0];
    assert.equal(t1.sessionId, sid);
    assert.match(h.prompts[0].text, /你看不到原来的对话/);

    // Finish t1 -> pinned as sticky, NOT archived.
    await h.core.finish(t1, { status: 'done', summary: '6张齐', reply: '6张图已完成' }, { notify: false });
    assert.equal(h.archived.length, 0);
    assert.equal(h.state.stickyWorkers['I-11']?.sessionId, sid);

    // Second dispatch on same issueId -> reuses exact same sessionId and sends followupBriefText.
    const secondMsg = await h.core.dispatch({ title: '重出 Shot 1/2/5', brief: '按验收意见重出三张', audience: '鲸鱼', issueId: 'I-11' });
    assert.match(secondMsg, /已复用同一事务的热工作者会话/);
    assert.equal(h.createdSessions.length, 1);
    const t2 = h.core.tasks().find(t => t.id !== t1.id);
    assert.equal(t2.sessionId, sid);
    assert.equal(t2.dir, t1.dir);
    assert.equal(t2.reusedSession, true);
    assert.match(h.prompts[1].text, /已复用你现有的热上下文和工作目录/);

    // Calling work_report on the reused session dynamically resolves t2, not t1!
    const reportTool = h.agents.get(sid)._registered.find(t => t.name === 'work_report');
    assert.ok(reportTool);
    const reportRes = await reportTool.execute({ status: 'done', summary: '重出完成', reply: '三张已重出' });
    assert.match(reportRes, /已汇报|完成/);
    assert.equal(t2.status, 'done');
    assert.equal(t2.reply, '三张已重出');
  } finally {
    h.cleanup();
  }
});

test('codex.js uses camelCase sandbox/approvalPolicy/developerInstructions and tools.js/prompt.js expose workerModel and delegation rules', () => {
  const codexSrc = readFileSync(new URL('../vendor/ds-bot/src/host/local-agents/codex.js', import.meta.url), 'utf8');
  assert.match(codexSrc, /developerInstructions:\s*instructions/);
  assert.match(codexSrc, /sandbox:\s*mode,\s*approvalPolicy:/);
  assert.match(codexSrc, /thread\/resume',\s*\{\s*threadId:\s*thread\.threadId,\s*\.\.\.config\s*\}/);

  const toolsSrc = readFileSync(new URL('../vendor/ds-bot/src/host/tools.js', import.meta.url), 'utf8');
  assert.match(toolsSrc, /worker \$\{bot\.workerModel\}/);

  const promptSrc = readFileSync(new URL('../vendor/ds-bot/src/host/prompt.js', import.meta.url), 'utf8');
  assert.match(promptSrc, /NEVER launch your own background worker \(dispatch_work\)/);
  assert.match(promptSrc, /No redundant verification loops/);

  assert.equal(cliMode('codex', 'full-access'), 'danger-full-access');
  assert.equal(cliMode('codex', 'danger-full-access'), 'danger-full-access');
  assert.equal(cliMode('claude', 'full-access'), 'bypassPermissions');
});
