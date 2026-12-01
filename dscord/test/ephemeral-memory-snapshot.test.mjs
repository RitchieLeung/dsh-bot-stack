import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('memory/native.mjs keeps knowledge-context ephemeral in llm/stream instead of mutating durable session on pre-step', () => {
  const nativeSrc = readFileSync(new URL('../memory/native.mjs', import.meta.url), 'utf8');
  const preStepIdx = nativeSrc.indexOf("ctx.on('agent/pre-step'");
  assert.ok(preStepIdx > 0);
  const preStepBlock = nativeSrc.slice(preStepIdx, preStepIdx + 1600);
  assert.doesNotMatch(preStepBlock, /snapshotContext\.retire\(/, 'pre-step must not call snapshotContext.retire() and trigger series request/header bloat');
  assert.match(preStepBlock, /pendingSnapshots\.set\(agent\.id,\s*message\)/);
  assert.match(preStepBlock, /return decision;/);

  assert.match(nativeSrc, /attachEphemeralSnapshot\(options\.messages,\s*snap\)/);

  const snapSrc = readFileSync(new URL('../memory/snapshot-context.mjs', import.meta.url), 'utf8');
  assert.match(snapSrc, /export function attachEphemeralSnapshot\(messages,\s*snapshot\)/);
  assert.match(snapSrc, /withoutLegacy = cleaned\.filter\(m => m\?\.source\?\.kind !== 'knowledge-context'\)/);
});
