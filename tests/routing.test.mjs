import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestrator-test-'));
const here = new URL('../plugin/scripts/', import.meta.url);
process.env.PITWALL_HOME = root;
delete process.env.PITWALL_ROLE;
delete process.env.ORCHESTRATOR_SETUP_ROLE;
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const { runBridge, codexArgs } = await import(new URL('bridge.mjs', here));
const { roster, codexForAgent, readLimits, pick, room } = await import(new URL('agents.mjs', here));
const { claudeQuota } = await import(new URL('claude-quota.mjs', here));
const config = (allowedAgents, more = {}) => fs.writeFileSync(path.join(root, 'config.json'),
  JSON.stringify({ allowedAgents, codexPath: process.execPath, ...more }));
const limit = (id, used = 0, week = 0) => ({
  id, short: { used, resetsAt: Date.now() + 100000 }, week: { used: week, resetsAt: Date.now() + 100000 },
});
const completed = async () => ({ type: 'done', answer: 'Verified response', threadId: 'local-test-thread' });
async function dispatch(readings, packet = {}, codex = completed, antigravity = completed) {
  const events = [];
  await runBridge({ role: 'worker', cwd: root, prompt: 'Inspect files', ...packet },
    event => events.push(event), { limits: async () => readings, codex, antigravity });
  return events;
}
const hook = arg => spawnSync(process.execPath, [fileURLToPath(new URL('claude-hook.mjs', here)), arg],
  { input: '{}', encoding: 'utf8' });

test('empty roster denies dispatch and a portable roster can use a slot above nine', async () => {
  config([]);
  assert.deepEqual(await readLimits(), []);
  assert.match((await dispatch([])).at(-1).message, /No eligible workers/);
  config(['agent1', 'agent12', 'agent12', 'invalid'], { codexModel: 'gpt-6.2-sol' });
  assert.deepEqual(roster().map(row => row.id), ['agent1', 'agent12']);
  assert.equal(codexForAgent('agent12').env.CODEX_HOME, path.join(root, 'accounts', 'agent12'));
  assert.throws(() => codexForAgent('agent2'), /not been enabled/);
  const events = await dispatch([limit('agent1', 90), limit('agent12')], { model: 'other', reasoning: 'low' },
    async packet => {
      assert.equal(packet.agent, 'agent12');
      assert.equal(packet.model, 'gpt-6.2-sol');
      assert.equal(packet.reasoning, 'medium');
      return completed();
    });
  assert.equal(events.at(-1).type, 'done');
});

test('Claude alone dispatches and chosen slots respect weekly caps, exclusions and thread ownership', async () => {
  config(['agent1', 'agent12'], { weeklyStopAt: { agent12: 75 } });
  const readings = [limit('agent1'), limit('agent12', 0, 75)];
  const unexpected = () => assert.fail('Worker must not run.');
  assert.match((await dispatch(readings, { role: 'orchestrator' }, unexpected)).at(-1).message, /Only Claude/);
  process.env.PITWALL_ROLE = 'worker';
  try {
    assert.match((await dispatch(readings, {}, unexpected)).at(-1).message, /Only Claude/);
  } finally {
    delete process.env.PITWALL_ROLE;
  }
  assert.match((await dispatch(readings, { agent: 'agent12' }, unexpected)).at(-1).message, /capped/);
  assert.match((await dispatch(readings, { agent: 'agent1', excluded: ['agent1'] }, unexpected)).at(-1).message, /ineligible/);
  assert.match((await dispatch(readings, { resume: 'local-test-thread', agent: 'agent1' }, unexpected)).at(-1).message, /different worker/);
  const results = await dispatch([limit('agent12')], { resume: 'local-test-thread', reasoning: 'high' },
    async packet => {
      assert.equal(packet.resume, 'local-test-thread');
      assert.equal(packet.reasoning, 'high');
      assert.equal(packet.model, undefined);
      return completed();
    });
  assert.equal(results.at(-1).agent, 'agent12');
});

test('quota-weighted picks remain balanced at equal quota', () => {
  config(['agent31', 'agent32']);
  const readings = [limit('agent31'), limit('agent32')];
  const choices = Array.from({ length: 10 }, () => pick(readings));
  assert.equal(choices.filter(id => id === 'agent31').length, 5);
});

test('an absent, invalid or expired five-hour reading cannot authorize work', () => {
  config(['agent1']);
  const now = Date.now();
  assert.equal(room({ id: 'agent1' }, now), 0);
  assert.equal(room({ id: 'agent1', short: { used: null } }, now), 0);
  assert.equal(room({ id: 'agent1', short: { used: 1, resetsAt: now - 1 } }, now), 0);
  assert.ok(room(limit('agent1'), now) > 0);
});

test('Antigravity is coding-only and empty results pass saved-state guidance to Codex', async () => {
  config(['agent1', 'antigravity'], { antigravityEnabled: true, antigravityModel: 'coding-model-{effort}' });
  const readings = [limit('agent1'), limit('antigravity')];
  const neverAg = () => assert.fail('Antigravity must not get this brief.');
  assert.equal((await dispatch(readings, { preferAntigravity: true }, completed, neverAg)).at(-1).agent, 'agent1');
  const events = await dispatch(readings, { prompt: 'Review source code', preferAntigravity: true },
    async packet => {
      assert.match(packet.prompt, /Check workspace state before continuing/);
      assert.match(packet.prompt, /Antigravity: returned an empty answer/);
      return completed();
    }, async packet => {
      assert.equal(packet.model, 'coding-model-medium');
      return { type: 'done', answer: ' ' };
    });
  assert.deepEqual(events.filter(e => e.type === 'start').map(e => e.agent), ['antigravity', 'agent1']);
});

test('Codex flags keep read-only resumes and explicit workspace-write sandboxed', () => {
  assert.ok(!codexArgs({ readOnly: true, reasoning: 'medium' }).includes('-m'));
  for (const packet of [{ readOnly: true, resume: 'local-test-thread' }, { readOnly: false }]) {
    const args = codexArgs({ ...packet, model: 'gpt-6.2-sol', reasoning: 'medium' });
    assert.ok(args.includes('sandbox_mode="' + (packet.readOnly ? 'read-only' : 'workspace-write') + '"'));
    assert.ok(args.includes('agents.enabled=false'));
    assert.deepEqual(args.flatMap((arg, index) => arg === '--disable' ? [args[index + 1]] : []),
      ['multi_agent', 'multi_agent_v2']);
    assert.ok(args.includes('gpt-6.2-sol'));
    assert.ok(args.includes('approval_policy="never"'));
    assert.ok(!args.some(arg => arg.includes('bypass')));
  }
});

test('hook loads planner guidance and blocks Claude subagents during an active cap', () => {
  const planner = hook('planner');
  assert.equal(planner.status, 0, planner.stderr);
  const context = JSON.parse(planner.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /sole planner/);
  assert.match(context, /delegate\.mjs/);
  assert.equal(hook('quota').stdout, '');
  const now = Date.now();
  const reset = Math.ceil((now + 60e3) / 1000);
  claudeQuota({ seven_day: { used_percentage: 85, resets_at: reset } }, now);
  claudeQuota({ seven_day: { used_percentage: 80, resets_at: reset } }, now);
  assert.equal(JSON.parse(hook('quota').stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(claudeQuota({}, reset * 1000), []);
});
