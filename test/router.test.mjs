import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runInbox } from '../examples/inbox.mjs';
import { readJson } from '../src/storage.mjs';

const inbox = join('.relayloom', 'inbox');
const route = (id, name, ...args) => runInbox(['route', id, name, ...args]);
const preview = async (id, name, ...args) => JSON.parse(await route(id, name, ...args));
const jsonLines = (events) => events.map((event) => JSON.stringify(event)).join('\n') + '\n';

async function workspace(t, plan) {
  const previous = process.cwd();
  const cwd = await mkdtemp(join(tmpdir(), 'relayloom-router-test-'));
  process.chdir(cwd);
  t.after(async () => {
    process.chdir(previous);
    await rm(cwd, { recursive: true, force: true });
  });
  const home = join(cwd, 'public-profile');
  const bin = join(cwd, 'test bin');
  await mkdir(bin);
  for (const provider of ['claude', 'codex', 'agy']) await writeFile(join(bin, provider), '');
  if (plan) {
    await mkdir(inbox, { recursive: true });
    await writeFile(join(inbox, 'plan.json'), JSON.stringify(plan));
  }
  await runInbox(['init']);
  await runInbox(['dispatch']);
  return { home, bin };
}

function mockProvider(answer) {
  const calls = [];
  const launch = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: () => queueMicrotask(() => child.emit('close', null)),
    });
    const call = { file, args, options, stdin: '' };
    calls.push(call);
    child.stdin.setEncoding('utf8').on('data', (part) => { call.stdin += part; });
    child.stdin.on('end', () => {
      Promise.resolve().then(() => answer(call)).then(({ events, code = 0 }) => {
        child.stdout.end(Buffer.from(jsonLines(events)));
        child.emit('close', code);
      }, (error) => {
        child.emit('error', error);
        child.emit('close', null);
      });
    });
    return child;
  };
  return { launch, calls };
}

function execute(id, proposal, { bin, home }, launch, approval = proposal.approval) {
  return runInbox(['route', id, proposal.route, '--execute', approval, join(bin, proposal.executable)],
    { launch, home });
}

function result(proposal, id = 'three-stops', passed = true) {
  return { workId: proposal.workId, evidence: 'Cedar Gate, Pebble Bridge, and Lookout Meadow.',
    checks: [{ id, passed, evidence: 'Read and counted the fictional trail stops.' }] };
}

function claudeEvents(model, answer) {
  const id = 'toolu_fictional';
  return [
    { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-opus-4-6', content: [
      { type: 'tool_use', id, name: 'Agent', input: { subagent_type: `relayloom-${model}` } },
    ] } },
    { type: 'assistant', parent_tool_use_id: id, message: { model: `claude-${model}-4-5`,
      content: [{ type: 'text', text: JSON.stringify(answer) }] } },
    { type: 'user', parent_tool_use_id: null, message: { content: [
      { type: 'tool_result', tool_use_id: id, is_error: false, content: 'Completed' },
    ] } },
    { type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(answer) },
  ];
}

const codexEvents = (answer) => [
  { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } },
  { type: 'turn.completed' },
];

test('offline preview shows exact input for one job and never launches or updates the checkpoint', async (t) => {
  const { launch, calls } = mockProvider(() => assert.fail('Preview launched a provider'));
  await workspace(t);
  const stateFile = join(inbox, 'state.json');
  const before = await readFile(stateFile, 'utf8');
  const files = await readdir(inbox);
  const defaultPreview = JSON.parse(await runInbox(['route', 'outline', 'codex'], { launch }));
  const explicitPreview = JSON.parse(await runInbox(['route', 'outline', 'codex', '--dry-run'], { launch }));
  assert.deepEqual(defaultPreview, explicitPreview);
  assert.match(defaultPreview.stdin, /imaginary trail guide/);
  assert.equal(defaultPreview.attempt, 1);
  assert.equal(defaultPreview.stdin.includes('workflowId'), false);
  await assert.rejects(route('intro', 'codex'), /requires a dispatched job/);
  await assert.rejects(route('outline', '__proto__'), /Unknown route/);
  await assert.rejects(route('outline', 'codex', '--execute'), /Invalid arguments/);
  assert.equal(calls.length, 0);
  assert.equal(await readFile(stateFile, 'utf8'), before);
  assert.deepEqual(await readdir(inbox), files);
});

test('Opus delegates one inbox task to Sonnet and one to Haiku through the mocked Claude CLI', async (t) => {
  const paths = await workspace(t);
  const sonnet = await preview('outline', 'claude-sonnet');
  const first = mockProvider(() => ({ events: claudeEvents('sonnet', result(sonnet)) }));
  await execute('outline', sonnet, paths, first.launch);
  const call = first.calls[0];
  assert.equal(basename(call.file), 'claude');
  assert.equal(call.options.shell, false);
  assert.notEqual(call.options.cwd, process.cwd());
  assert.equal(call.stdin, sonnet.stdin);
  assert.deepEqual(call.args, sonnet.args);
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'opus');
  const agents = JSON.parse(call.args[call.args.indexOf('--agents') + 1]);
  assert.equal(agents['relayloom-sonnet'].model, 'sonnet');
  assert.deepEqual(agents['relayloom-coordinator'].tools, ['Agent(relayloom-sonnet)', 'Read']);
  assert.ok(call.args.includes('--restricted'));
  assert.ok(!call.args.includes('--fallback-model'));
  assert.equal((await readJson(join(inbox, 'state.json'))).records.outline.status, 'blocked');
  await assert.rejects(route('intro', 'claude-haiku'), /requires a dispatched job/);
  assert.equal(await runInbox(['collect', 'outline']), 'review');
  await assert.rejects(route('intro', 'claude-haiku'), /requires a dispatched job/);
  assert.equal(await runInbox(['approve', 'outline', 'Counted the three stops myself']), 'done');
  await runInbox(['dispatch']);
  const haiku = await preview('intro', 'claude-haiku');
  assert.match(haiku.stdin, /Cedar Gate, Pebble Bridge, and Lookout Meadow/);
  assert.ok(!haiku.stdin.includes('Counted the three stops myself'));
  const next = mockProvider(() => ({ events: claudeEvents('haiku', result(haiku, 'first-stop')) }));
  await execute('intro', haiku, paths, next.launch);
  const nextArgs = next.calls[0].args;
  const nextAgents = JSON.parse(nextArgs[nextArgs.indexOf('--agents') + 1]);
  assert.equal(nextAgents['relayloom-haiku'].model, 'haiku');
  assert.equal(await runInbox(['collect', 'intro']), 'review');
});

test('Codex and Antigravity route through stdin and preserve review and failed-check gates', async (t) => {
  const paths = await workspace(t);
  const codex = await preview('outline', 'codex');
  const first = mockProvider(() => ({ events: codexEvents(result(codex)) }));
  await execute('outline', codex, paths, first.launch);
  assert.deepEqual(first.calls[0].args, codex.args);
  assert.equal(first.calls[0].stdin, codex.stdin);
  assert.equal(first.calls[0].options.shell, false);
  assert.ok(codex.args.includes('read-only'));
  assert.ok(!codex.args.some((arg) => arg.includes('danger')));
  assert.equal(await runInbox(['collect', 'outline']), 'review');
  await runInbox(['approve', 'outline', 'Checked the fictional outline']);
  await runInbox(['dispatch']);

  const agy = await preview('intro', 'antigravity');
  const next = mockProvider(() => ({ events: [
    { event: 'result', result: { status: 'SUCCESS', response: JSON.stringify(result(agy, 'first-stop', false)) } },
  ] }));
  await assert.rejects(execute('intro', agy, paths, next.launch), /wildcard tool denials/);
  assert.equal(next.calls.length, 0);
  const settingsDir = join(paths.home, '.gemini', 'antigravity-cli');
  await mkdir(settingsDir, { recursive: true });
  await writeFile(join(settingsDir, 'settings.json'), JSON.stringify({ permissions: { deny: [
    'command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)',
    'download_url(*)', 'mcp(*)',
  ] } }));
  const configDir = join(paths.home, '.gemini', 'config');
  await mkdir(configDir);
  const hooks = join(configDir, 'hooks.json');
  await writeFile(hooks, '{}');
  await assert.rejects(execute('intro', agy, paths, next.launch), /without hooks, MCP or plugins/);
  await rm(hooks);
  await execute('intro', agy, paths, next.launch);
  const call = next.calls[0];
  assert.equal(call.options.shell, false);
  assert.deepEqual(call.args, agy.args);
  assert.ok(call.args.includes('--mode=plan') && call.args.includes('--sandbox'));
  assert.equal(JSON.parse(call.stdin).event, 'user');
  assert.match(JSON.parse(call.stdin).message.content, /Cedar Gate/);
  assert.equal(await runInbox(['collect', 'intro']), 'blocked');
  await assert.rejects(runInbox(['approve', 'intro', 'Approve failed evidence']), /Expected review/);
});

test('task metacharacters stay in stdin and arbitrary environment variables stay local', async (t) => {
  const brief = 'Quote these fictional labels verbatim: --flag & | $() ` "é" @draft.txt';
  const paths = await workspace(t, { title: 'Fictional text exercise', tasks: [{
    id: 'quote', title: 'Quote the labels', agent: 'Drafter', dependsOn: [], brief,
    checks: [{ id: 'read-back', description: 'Compare the labels to the supplied text.' }],
  }] });
  process.env.RELAYLOOM_TEST_SECRET = 'synthetic-value';
  t.after(() => { delete process.env.RELAYLOOM_TEST_SECRET; });
  const proposed = await preview('quote', 'codex');
  const provider = mockProvider(() => ({ events: codexEvents(result(proposed, 'read-back')) }));
  const codexHome = join(paths.home, '.codex');
  await mkdir(codexHome, { recursive: true });
  const globalInstructions = join(codexHome, 'AGENTS.md');
  await writeFile(globalInstructions, 'Synthetic local instructions.');
  await assert.rejects(execute('quote', proposed, paths, provider.launch), /without global instructions/);
  await rm(globalInstructions);
  await execute('quote', proposed, paths, provider.launch);
  const [call] = provider.calls;
  assert.equal(provider.calls.length, 1);
  assert.equal(call.options.shell, false);
  assert.equal(call.args.some((arg) => arg.includes('@draft.txt')), false);
  assert.ok(call.stdin.includes(JSON.stringify(brief)));
  assert.equal(call.options.env.RELAYLOOM_TEST_SECRET, undefined);
});

test('execution rejects stale approval, bad paths and altered inbox briefs without launching', async (t) => {
  const paths = await workspace(t);
  const codex = await preview('outline', 'codex');
  const { launch, calls } = mockProvider(() => assert.fail('Unsafe request launched a provider'));
  await assert.rejects(execute('outline', codex, paths, launch, 'wrong'), /does not match/);
  await assert.rejects(runInbox(['route', 'outline', 'codex', '--execute', codex.approval, 'codex.cmd'],
    { launch }), /absolute path/);
  await runInbox(['retry', 'outline', 'Confirmed the first attempt did not launch']);
  await runInbox(['dispatch']);
  assert.equal((await preview('outline', 'codex')).attempt, 2);
  await assert.rejects(execute('outline', codex, paths, launch), /does not match/);
  const file = join(inbox, 'job-1-1.json');
  const job = await readJson(file);
  job.task.brief += ' Changed after review.';
  await writeFile(file, JSON.stringify(job));
  await assert.rejects(route('outline', 'codex'), /Existing brief differs/);
  assert.equal(calls.length, 0);
});

test('mismatched model, provider failure and bad evidence never produce a result or retry implicitly', async (t) => {
  const paths = await workspace(t);
  const stateFile = join(inbox, 'state.json');
  const original = await readJson(stateFile);
  const sonnet = await preview('outline', 'claude-sonnet');
  const wrongModel = mockProvider(() => ({ events: claudeEvents('haiku', result(sonnet)) }));
  await assert.rejects(execute('outline', sonnet, paths, wrongModel.launch), /did not confirm/);
  const codex = await preview('outline', 'codex');
  await assert.rejects(execute('outline', codex, paths, wrongModel.launch), /already claimed/);
  assert.equal(wrongModel.calls.length, 1);
  assert.deepEqual(await readJson(stateFile), original);
  await assert.rejects(readJson(join(inbox, 'result-1-1.json')), { code: 'ENOENT' });

  const failures = [
    [{ code: 1, events: [] }, /did not exit successfully/],
    [{ events: codexEvents({ ...result(codex), workId: 'other-task' }) }, /workId mismatch/],
    [{ events: codexEvents({ ...result(codex), checks: [] }) }, /exactly the checks/],
  ];
  for (const [response, message] of failures) {
    await runInbox(['retry', 'outline', 'Reconciled the previous route attempt']);
    await runInbox(['dispatch']);
    const next = await preview('outline', 'codex');
    const provider = mockProvider(() => response);
    await assert.rejects(execute('outline', next, paths, provider.launch), message);
    assert.equal(provider.calls.length, 1);
    await assert.rejects(readJson(join(inbox, 'result-1-1.json')), { code: 'ENOENT' });
  }
});

test('a running route holds the inbox lock and preserves a racing manual result', async (t) => {
  const paths = await workspace(t);
  const codex = await preview('outline', 'codex');
  const manual = { ...result(codex), evidence: 'Verified directly by the local operator.' };
  const resultFile = join(inbox, 'result-1-1.json');
  let indicateStart;
  const started = new Promise((resolve) => { indicateStart = resolve; });
  let finishProvider;
  const finished = new Promise((resolve) => { finishProvider = resolve; });
  const provider = mockProvider(async () => {
    indicateStart();
    await finished;
    return { events: codexEvents(result(codex)) };
  });
  const running = execute('outline', codex, paths, provider.launch);
  const rejected = assert.rejects(running, { code: 'EEXIST' });
  try {
    await started;
    await assert.rejects(runInbox(['retry', 'outline', 'Wait for the active route']), /State is locked/);
    await writeFile(resultFile, JSON.stringify(manual), { flag: 'wx' });
  } finally {
    finishProvider();
  }
  await rejected;
  assert.deepEqual(await readJson(resultFile), manual);
  assert.equal(await runInbox(['collect', 'outline']), 'review');
});
