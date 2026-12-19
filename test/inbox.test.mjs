import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const inboxCli = fileURLToPath(new URL('../examples/inbox.mjs', import.meta.url));
const scratch = fileURLToPath(new URL('../.pitwall/', import.meta.url));
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const writeJson = (file, data) => writeFile(file, JSON.stringify(data));

async function workspace(t) {
  await mkdir(scratch, { recursive: true });
  const cwd = await mkdtemp(join(scratch, 'inbox-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const inbox = join(cwd, '.pitwall', 'inbox');

  async function command(entrypoint, ...args) {
    const child = spawn(process.execPath, [entrypoint, ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    const [code] = await once(child, 'close');
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  }

  async function call(...args) {
    const { code, stdout, stderr } = await command(cli, 'inbox', ...args);
    assert.equal(code, 0, `${args.join(' ')}\n${stderr}`);
    return stdout;
  }

  async function fails(message, ...args) {
    const { code, stderr } = await command(cli, 'inbox', ...args);
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, message);
  }

  const file = (name) => join(inbox, name);
  const state = () => readJson(file('state.json'));
  return { cwd, inbox, file, call, fails, state, command };
}

function outlineResult(workId, passed = true) {
  return {
    workId,
    evidence: 'The outline lists three fictional stops.',
    checks: [{ id: 'three-stops', passed, evidence: passed ? 'Names were verified.' : 'One name was repeated.' }],
  };
}

test('README handoff runs offline from the first brief through both approvals', async (t) => {
  const { cwd, file, call, fails } = await workspace(t);
  const operatorReadme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const sampleResult = JSON.parse(/```json\r?\n([\s\S]*?)\r?\n```/.exec(operatorReadme)[1]);
  assert.equal(sampleResult.workId, 'COPY_WORK_ID_FROM_JOB');

  await call('init');
  assert.match(await call('dispatch'), /Awaiting result.*result-1-1\.json.*job-1-1\.json/);
  const brief = await readFile(file('job-1-1.json'), 'utf8');
  const workerFile = join(cwd, 'fictional-worker-job.json');
  await writeFile(workerFile, brief);
  const job = await readJson(workerFile);
  assert.match(job.workId, /\/outline\/1$/);
  assert.equal(job.task.agent, 'Drafter');
  assert.deepEqual(job.task.checks.map(({ id }) => id), ['three-stops']);
  assert.deepEqual(job.dependencies, []);
  const waiting = JSON.parse(await call('status')).tasks[0];
  assert.equal(waiting.status, 'blocked');
  assert.match(waiting.note, /Awaiting result.*result-1-1\.json/);
  assert.match(await call('dispatch'), /No queued jobs ready/);
  assert.equal(await readFile(file('job-1-1.json'), 'utf8'), brief);
  await assert.rejects(readFile(file('job-2-1.json')), { code: 'ENOENT' });

  const result = { ...sampleResult, workId: job.workId };
  const workerResult = join(cwd, 'fictional-worker-result.json');
  await writeJson(workerResult, result);
  await rename(workerResult, file('result-1-1.json'));
  assert.equal(await call('collect', 'outline'), 'review');
  const { tasks } = JSON.parse(await call('status'));
  assert.deepEqual(tasks.map(({ status }) => status), ['review', 'queued']);
  assert.match(tasks[0].evidence, /three-stops PASS/);
  assert.match(tasks[1].evidence, /Waiting for approval: outline/);
  assert.match(await call('dispatch'), /No queued jobs ready/);
  await assert.rejects(readFile(file('job-2-1.json')), { code: 'ENOENT' });
  await fails(/nonempty/, 'approve', 'outline', ' ');

  assert.equal(await call('approve', 'outline', 'Read the outline and counted all three stops'), 'done');
  await call('dispatch');
  const intro = await readJson(file('job-2-1.json'));
  assert.equal(intro.task.id, 'intro');
  assert.deepEqual(intro.dependencies, [{ id: 'outline', evidence: result.evidence, checks: result.checks }]);
  await writeJson(file('result-2-1.json'), {
    workId: intro.workId,
    evidence: 'Start your walk at Cedar Gate and follow the imaginary path.',
    checks: [{ id: 'first-stop', passed: true, evidence: 'Cedar Gate is the first stop in the outline.' }],
  });
  assert.equal(await call('collect', 'intro'), 'review');
  assert.equal(await call('approve', 'intro', 'Compared the introduction with the outline'), 'done');
  assert.match(await call('dispatch'), /No queued jobs ready/);
  await fails(/outline is done/, 'collect', 'outline');
  await fails(/EEXIST/, 'init');
  assert.equal(await readFile(file('job-1-1.json'), 'utf8'), brief);
  assert.deepEqual(await readJson(file('result-1-1.json')), result);
  assert.deepEqual(JSON.parse(await call('status')).tasks.map(({ status }) => status), ['done', 'done']);
});

test('invalid results preserve state, failed checks block, and rejection requires fresh evidence', async (t) => {
  const { file, call, fails, state } = await workspace(t);
  await call('init');
  await call('dispatch');
  const { workId } = await readJson(file('job-1-1.json'));
  const resultFile = file('result-1-1.json');
  const waiting = await state();
  await fails(/ENOENT/, 'collect', 'outline');
  await writeFile(resultFile, '{');
  await fails(/JSON|Unexpected/, 'collect', 'outline');
  await writeJson(resultFile, outlineResult('unrelated-work'));
  await fails(/Result workId mismatch/, 'collect', 'outline');
  await writeJson(resultFile, { ...outlineResult(workId), evidence: ' ' });
  await fails(/result evidence must be a nonempty string/, 'collect', 'outline');
  await writeJson(resultFile, { ...outlineResult(workId), checks: [] });
  await fails(/exactly the checks/, 'collect', 'outline');
  assert.deepEqual(await state(), waiting);

  await writeJson(resultFile, outlineResult(workId, false));
  assert.equal(await call('collect', 'outline'), 'blocked');
  await fails(/Expected review/, 'approve', 'outline', 'Attempted approval');
  assert.match(await call('status'), /three-stops FAIL/);
  assert.match(await call('dispatch'), /No queued jobs ready/);
  await assert.rejects(readFile(file('job-2-1.json')), { code: 'ENOENT' });

  await writeJson(resultFile, outlineResult(workId));
  assert.equal(await call('collect', 'outline'), 'review');
  assert.equal(await call('reject', 'outline', 'Clarify the stop names'), 'queued');
  await call('dispatch');
  const newJob = await readJson(file('job-1-2.json'));
  assert.equal(newJob.workId, workId.replace(/\/1$/, '/2'));
  await writeJson(file('result-1-2.json'), outlineResult(workId));
  await fails(/Result workId mismatch/, 'collect', 'outline');
  assert.equal((await state()).records.outline.status, 'blocked');
  await writeJson(file('result-1-2.json'), outlineResult(newJob.workId));
  assert.equal(await call('collect', 'outline'), 'review');
  await call('approve', 'outline', 'Reviewed revision two');
  await call('dispatch');
  assert.equal((await readJson(file('job-2-1.json'))).task.id, 'intro');
  assert.deepEqual(await readJson(resultFile), outlineResult(workId));
  assert.deepEqual((await state()).records.outline.history.filter(({ result }) => result)
    .map(({ action }) => action), ['checks-failed', 'submitted', 'submitted', 'approved']);
});

test('a local plan can use case-sensitive task IDs and owner labels without file collisions', async (t) => {
  const { inbox, file, call, fails } = await workspace(t);
  await mkdir(inbox, { recursive: true });
  const brief = 'Describe `example --flag` as plain text.';
  const checks = [{ id: 'text', description: 'Include the phrase as text.' }];
  await writeJson(file('plan.json'), {
    title: 'Fictional handoff',
    tasks: [
      { id: 'CON', title: 'First draft', agent: 'Human', brief, checks, dependsOn: [] },
      { id: 'con', title: 'Second draft', agent: 'AI', brief, checks, dependsOn: [] },
    ],
  });
  await call('init');
  await call('dispatch');
  const first = await readJson(file('job-1-1.json'));
  const second = await readJson(file('job-2-1.json'));
  assert.deepEqual([first.task.id, second.task.id], ['CON', 'con']);
  assert.deepEqual([first.task.agent, second.task.agent], ['Human', 'AI']);
  assert.equal(second.task.brief, brief);
  assert.notEqual(first.workId, second.workId);
  await fails(/Unknown task/, 'collect', '../outside');
  assert.deepEqual((await readdir(inbox)).sort(), ['job-1-1.json', 'job-2-1.json', 'plan.json', 'state.json']);
});

test('dispatch preserves a colliding brief and an explicit retry reuses a matching brief', async (t) => {
  const { file, call, fails, state } = await workspace(t);
  await call('init');
  const jobFile = file('job-1-1.json');
  await writeJson(jobFile, { workId: 'different-work' });
  await fails(/Existing brief differs/, 'dispatch');
  assert.deepEqual(await readJson(jobFile), { workId: 'different-work' });
  assert.equal((await state()).records.outline.attempts, 1);
  assert.match(await call('dispatch'), /No queued jobs ready/);
  await fails(/Brief workId mismatch/, 'collect', 'outline');

  await rename(jobFile, file('retained-brief.json'));
  await call('retry', 'outline', 'Retained the collision and confirmed no worker received it');
  await call('dispatch');
  const original = await readFile(jobFile, 'utf8');
  await call('retry', 'outline', 'Confirmed the same brief can be recovered without a new handoff');
  await call('dispatch');
  assert.equal(await readFile(jobFile, 'utf8'), original);
  assert.match(JSON.parse(original).workId, /\/outline\/1$/);
  assert.equal((await state()).records.outline.attempts, 3);
});

test('inbox rejects linked directories and results that are not regular files', async (t) => {
  const { cwd, inbox, file, call, fails, state } = await workspace(t);
  const outside = join(cwd, 'outside');
  await mkdir(outside);
  await mkdir(join(cwd, '.pitwall'));
  await symlink(outside, inbox, process.platform === 'win32' ? 'junction' : 'dir');
  await fails(/Expected a local directory/, 'init');
  assert.deepEqual(await readdir(outside), []);
  await rename(inbox, join(cwd, 'retained-link'));

  await call('init');
  await call('dispatch');
  const waiting = await state();
  await mkdir(file('result-1-1.json'));
  await fails(/Expected a regular file/, 'collect', 'outline');
  assert.deepEqual(await state(), waiting);
});

test('the branded CLI and legacy entry point resume the same inbox without moving it', async (t) => {
  const { cwd, inbox, file, call, fails, state, command } = await workspace(t);
  await call('init');
  await call('dispatch');
  const work = await readJson(file('job-1-1.json'));
  const checkpoint = await state();
  const legacy = join(cwd, '.relayloom');
  await rename(join(cwd, '.pitwall'), legacy);
  const legacyInbox = join(legacy, 'inbox');

  const oldCommand = await command(inboxCli, 'status');
  assert.equal(oldCommand.code, 0, oldCommand.stderr);
  assert.deepEqual(JSON.parse(oldCommand.stdout), JSON.parse(await call('status')));
  assert.deepEqual(await readJson(join(legacyInbox, 'state.json')), checkpoint);
  const proposed = JSON.parse(await call('route', 'outline', 'codex'));
  assert.equal(proposed.workId, work.workId);
  await writeJson(join(legacyInbox, 'result-1-1.json'), outlineResult(work.workId));
  assert.equal(await call('collect', 'outline'), 'review');
  assert.equal(await call('approve', 'outline', 'Verified the existing brief'), 'done');
  await call('dispatch');
  assert.equal((await readJson(join(legacyInbox, 'job-2-1.json'))).task.id, 'intro');
  await assert.rejects(readdir(join(cwd, '.pitwall')), { code: 'ENOENT' });

  await mkdir(inbox, { recursive: true });
  await fails(/Both .* exist/, 'dispatch');
  assert.deepEqual(await readdir(inbox), []);
});
