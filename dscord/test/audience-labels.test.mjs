import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripAudienceTag } from '../vendor/ds-bot/src/host/text.js';
import { WorkCore } from '../dsh-connect/work-core.mjs';

test('stripAudienceTag removes leading recipient labels without touching normal text', () => {
  assert.equal(stripAudienceTag('🤖 **【→ 鲸鱼】**\n重试失败，报错如下'), '重试失败，报错如下');
  assert.equal(stripAudienceTag('💬 **【对你说】**\n好的，我来查一下'), '好的，我来查一下');
  assert.equal(stripAudienceTag('⚙️ **【→ 工作者】**\n请补跑一下单测'), '请补跑一下单测');
  assert.equal(stripAudienceTag('📌 **【内部处理】**\n已登记'), '已登记');
  assert.equal(stripAudienceTag('> 🤖 **【→ kiki】**：\n收到'), '收到');
  assert.equal(stripAudienceTag('普通消息正文'), '普通消息正文');
  // Never strip down to an empty string if the model only emitted the tag.
  assert.equal(stripAudienceTag('🤖 **【→ 鲸鱼】**'), '🤖 **【→ 鲸鱼】**');
});

test('WorkCore.frontResultText prefixes worker reports and questions while keeping resultText clean', () => {
  const core = Object.create(WorkCore.prototype);
  const task = { id: 'T-abc123', title: '核查报价', status: 'done', reply: '720p 已核对。' };

  const roomText = core.resultText(task, { kind: 'result' });
  assert.doesNotMatch(roomText, /^⚙️/);
  assert.match(roomText, /「核查报价」完成了/);

  const frontResult = core.frontResultText(task, { kind: 'result' });
  assert.match(frontResult, /^⚙️ \[工作者汇报 · T-abc123\]\n「核查报价」完成了/);

  const frontQuestion = core.frontResultText(task, { kind: 'question', question: '账号余额多少？' });
  assert.match(frontQuestion, /^⚙️ \[工作者提问 · T-abc123\]\n\[task\.question\]/);
});

test('prompt.js uses internal markers only for non-user replies and client.js collapses them', () => {
  const src = readFileSync(new URL('../vendor/ds-bot/src/host/prompt.js', import.meta.url), 'utf8');
  assert.match(src, /NO prefix or label/);
  assert.match(src, /NEVER add a `💬 【对你说】`/);
  assert.match(src, /🤖 \*\*【→ <BotName>】\*\*/);
  assert.match(src, /⚙️ \*\*【→ 工作者】\*\*/);
  assert.match(src, /📌 \*\*【内部处理】\*\*/);

  const clientSrc = readFileSync(new URL('../dsh-connect/client.js', import.meta.url), 'utf8');
  assert.match(clientSrc, /installClassicInternalCollapse/);
  assert.match(clientSrc, /data-dc-internal="1"/);
});
