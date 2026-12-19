import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { offlineLaunch } from '../src/demo.mjs';
import {
  approve, exportSnapshot, init, reject, retry, run, snapshot, submit,
} from '../src/relayloom.mjs';

const scratch = fileURLToPath(new URL('../.relayloom/', import.meta.url));
const apiUrl = new URL('../src/relayloom.mjs', import.meta.url).href;
const cliFile = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

function task(id, agent, dependsOn = []) {
  return {
    id,
    title: `Task ${id}`,
    agent,
    brief: `Complete ${id}.`,
    dependsOn,
    checks: [{ id: 'observed', description: 'Confirm the expected observation.' }],
  };
}

function plan(...tasks) {
  return { title: 'Launch test', tasks };
}

function result(evidence = 'Recorded observation', passed = true) {
  return { evidence, checks: [{ id: 'observed', passed, evidence: 'Observed value recorded.' }] };
}

async function workspace(t) {
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(scratch, 'test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, file: join(directory, 'state.json') };
}

function statusById(data) {
  return Object.fromEntries(data.tasks.map(({ id, status }) => [id, status]));
}

async function command(cwd, ...args) {
  const child = spawn(process.execPath, [cliFile, ...args], { cwd });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let output = '';
  let errors = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { errors += data; });
  const [code] = await once(child, 'close');
  return { code, output, errors };
}

test('validation rejects ambiguous or cyclic plans without creating a checkpoint', async (t) => {
  const { file } = await workspace(t);
  const invalid = [
    [plan(task('a', 'Finch', ['missing'])), /Unknown dependency/],
    [plan(task('a', 'Finch', ['a'])), /cycle/],
    [plan(task('a', 'Finch', ['b']), task('b', 'Lark', ['a'])), /cycle/],
    [plan(task('a', 'Finch'), task('a', 'Kite')), /Duplicate task/],
    [plan(task('a', 'Finch'), task('b', 'Kite', ['a', 'a'])), /Duplicate dependencies/],
    [plan({ ...task('a', 'Finch'), checks: [] }), /at least one check/],
    [plan({ ...task('a', 'Finch'), command: 'ignored text' }), /Unexpected field/],
  ];
  for (const [input, message] of invalid) {
    await assert.rejects(init(file, input), message);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
  await init(file, plan(task('a', 'Finch')));
  await assert.rejects(init(file, plan(task('replacement', 'Kite'))), { code: 'EEXIST' });
  assert.deepEqual(statusById(await snapshot(file)), { a: 'queued' });
});

test('dependencies wait for every approval and completed work is never replayed', async (t) => {
  const { file } = await workspace(t);
  await init(file, plan(task('final', 'Lark', ['a', 'b']), task('a', 'Finch'), task('b', 'Kestrel')));
  const seen = [];
  const adapter = (current, context) => {
    seen.push({ id: current.id, dependencies: context.dependencies });
    return result(`Evidence for ${current.id}`);
  };
  await assert.rejects(approve(file, 'a', 'No evidence yet'), /Expected review/);
  assert.deepEqual((await run(file, { adapter })).started, ['a', 'b']);
  assert.deepEqual(statusById(await snapshot(file)), { final: 'queued', a: 'review', b: 'review' });
  await assert.rejects(approve(file, 'a', ' '), /nonempty/);
  await approve(file, 'a', 'Read the recorded checks');
  assert.deepEqual((await run(file, { adapter })).started, []);
  await approve(file, 'b', 'Read the recorded checks');
  assert.deepEqual((await run(file, { adapter })).started, ['final']);
  await approve(file, 'final', 'Read the recorded checks');
  assert.deepEqual((await run(file, { adapter })).started, []);
  assert.deepEqual(seen.map(({ id }) => id), ['a', 'b', 'final']);
  assert.deepEqual(seen[2].dependencies.map(({ id, evidence }) => [id, evidence]), [
    ['a', 'Evidence for a'], ['b', 'Evidence for b'],
  ]);
});

test('two slots run independently, release dynamically, and serialize each owner', { timeout: 10_000 }, async (t) => {
  const { file } = await workspace(t);
  const ids = ['a', 'same-owner', 'b', 'c'];
  await init(file, plan(task('a', 'Finch'), task('same-owner', 'Finch'), task('b', 'Kestrel'), task('c', 'Lark')));
  const starts = new Map(ids.map((id) => [id, Promise.withResolvers()]));
  const finishes = new Map(ids.map((id) => [id, Promise.withResolvers()]));
  const active = new Set();
  let peak = 0;
  const running = run(file, {
    concurrency: 2,
    adapter: async ({ id }) => {
      active.add(id);
      peak = Math.max(peak, active.size);
      starts.get(id).resolve();
      await finishes.get(id).promise;
      active.delete(id);
      return result();
    },
  });
  // Wake a failed assertion instead of leaving the adapter barriers pending.
  const whenStarted = (id) => Promise.race([starts.get(id).promise, running.then(() => {
    throw new Error(`${id} did not start`);
  })]);
  try {
    await Promise.all([whenStarted('a'), whenStarted('b')]);
    assert.deepEqual([...active], ['a', 'b']);
    assert.deepEqual(statusById(await snapshot(file)), { a: 'running', 'same-owner': 'queued', b: 'running', c: 'queued' });
    await assert.rejects(run(file, { adapter: () => assert.fail('second writer dispatched') }), /State is locked/);
    finishes.get('b').resolve();
    await whenStarted('c');
    assert.deepEqual([...active], ['a', 'c']);
    finishes.get('a').resolve();
    await whenStarted('same-owner');
    assert.deepEqual([...active], ['c', 'same-owner']);
    assert.equal(peak, 2);
  } finally {
    for (const finish of finishes.values()) finish.resolve();
    await running;
  }
});

test('adapter failures block rather than replay, and a reconciled retry keeps its work id', async (t) => {
  const { file } = await workspace(t);
  await init(file, plan(task('a', 'Finch'), task('b', 'Kestrel'), task('child', 'Lark', ['a'])));
  const calls = [];
  const adapter = ({ id }, { workId, attempt }) => {
    calls.push({ id, workId, attempt });
    if (id === 'a' && attempt === 1) throw new Error('Execution failed after dispatch');
    return result();
  };
  await run(file, { adapter });
  const checkpoint = await snapshot(file);
  assert.deepEqual(statusById(checkpoint), { a: 'blocked', b: 'review', child: 'queued' });
  assert.match(checkpoint.tasks[0].evidence, /Adapter error/);
  const state = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(state.records.a.note, 'Execution failed after dispatch');
  assert.deepEqual((await run(file, { adapter })).started, []);
  await assert.rejects(retry(file, 'a', ''), /nonempty/);
  await retry(file, 'a', 'Checked for partial results. Previous execution stopped.');
  assert.deepEqual((await run(file, { adapter })).started, ['a']);
  const a = calls.filter(({ id }) => id === 'a');
  assert.equal(a[0].workId, a[1].workId);
  assert.deepEqual(a.map(({ attempt }) => attempt), [1, 2]);
  await approve(file, 'a', 'Verified the retried output');
  assert.deepEqual((await run(file, { adapter })).started, ['child']);
});

test('failed checks and incomplete evidence cannot enter review', async (t) => {
  const { file } = await workspace(t);
  await init(file, plan(task('failed', 'Finch'), task('missing', 'Lark'), task('empty', 'Kite')));
  await run(file, {
    adapter: ({ id }) => {
      if (id === 'failed') return result('Observation outside tolerance', false);
      if (id === 'missing') return { evidence: 'Missing check', checks: [] };
      return result(' ');
    },
  });
  const data = await snapshot(file);
  assert.deepEqual(statusById(data), { failed: 'blocked', missing: 'blocked', empty: 'blocked' });
  assert.match(data.tasks[0].evidence, /observed FAIL/);
  assert.match(data.tasks[1].evidence, /Adapter error/);
  assert.match(data.tasks[2].evidence, /Adapter error/);
  const state = JSON.parse(await readFile(file, 'utf8'));
  assert.match(state.records.missing.note, /exactly the checks/);
  assert.match(state.records.empty.note, /nonempty/);
  await assert.rejects(approve(file, 'failed', 'Override'), /Expected review/);
  await assert.rejects(submit(file, 'failed', { ...result(), checks: [result().checks[0], result().checks[0]] }), /Duplicate/);
  assert.deepEqual(await snapshot(file), data);
});

test('review rejection retains prior evidence and permits a new revision only when run again', async (t) => {
  const { file } = await workspace(t);
  await init(file, plan(task('a', 'Finch'), task('child', 'Lark', ['a'])));
  const ids = [];
  const adapter = (_, { workId }) => {
    ids.push(workId);
    return result(`Revision ${ids.length}`);
  };
  await run(file, { adapter });
  await reject(file, 'a', 'Clarify the deliverable');
  assert.deepEqual(statusById(await snapshot(file)), { a: 'queued', child: 'queued' });
  assert.equal(ids.length, 1);
  assert.deepEqual((await run(file, { adapter })).started, ['a']);
  assert.notEqual(ids[0], ids[1]);
  const state = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(state.records.a.history.find(({ action }) => action === 'submitted').result.evidence, 'Revision 1');
  assert.equal(state.records.a.history.find(({ action }) => action === 'rejected').note, 'Clarify the deliverable');
  assert.equal(state.records.a.revision, 2);
});

test('killed runner preserves its claim and resumed state does not duplicate a real side effect', { timeout: 15_000 }, async (t) => {
  const { directory, file } = await workspace(t);
  const effect = join(directory, 'effect.txt');
  await init(file, plan(task('a', 'Finch'), task('similar', 'Finch'), task('child', 'Lark', ['a'])));
  const script = `
    import { appendFile } from 'node:fs/promises';
    const [apiUrl, file, effect] = process.argv.slice(1);
    const { run } = await import(apiUrl);
    await run(file, { concurrency: 1, adapter: async (_, { workId }) => {
      await appendFile(effect, workId + '\\n');
      console.log(workId);
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    }});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, apiUrl, file, effect], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  });
  const lines = createInterface({ input: child.stdout });
  const [workId] = await Promise.race([once(lines, 'line'), closed.then(([code]) => {
    throw new Error(`Worker exited before writing evidence (exit ${code})`);
  })]);
  assert.equal(child.kill('SIGKILL'), true);
  await closed;
  assert.equal(await readFile(effect, 'utf8'), `${workId}\n`);
  assert.deepEqual(statusById(await snapshot(file)), { a: 'running', similar: 'queued', child: 'queued' });
  const never = () => assert.fail('interrupted work was re-dispatched');
  await assert.rejects(run(file, { adapter: never }), /State is locked/);
  // The child is confirmed stopped. Remove only the empty lock it left.
  await rmdir(`${file}.lock`);
  assert.deepEqual((await run(file, { adapter: never })).started, []);
  await submit(file, 'a', result(`Verified file contains ${workId}`));
  await approve(file, 'a', 'Inspected the durable result left by the interrupted worker');
  const resumed = await run(file, { adapter: ({ id }) => {
    assert.notEqual(id, 'a');
    return result();
  } });
  assert.deepEqual(resumed.started, ['similar', 'child']);
  assert.deepEqual(statusById(resumed.snapshot), { a: 'done', similar: 'review', child: 'review' });
  assert.equal(await readFile(effect, 'utf8'), `${workId}\n`);
});

test('snapshot exports only the dashboard contract and preserves an existing destination', async (t) => {
  const { directory, file } = await workspace(t);
  const output = join(directory, 'dashboard.json');
  await init(file, plan(task('a', 'Finch'), task('b', 'Lark', ['a'])));
  await run(file, { adapter: () => result() });
  await exportSnapshot(file, output);
  const data = JSON.parse(await readFile(output, 'utf8'));
  assert.deepEqual(Object.keys(data), ['title', 'tasks']);
  assert.deepEqual(Object.keys(data.tasks[0]), ['id', 'title', 'agent', 'status', 'dependsOn', 'evidence']);
  assert.deepEqual(data.tasks[1], {
    id: 'b', title: 'Task b', agent: 'Lark', status: 'queued', dependsOn: ['a'],
    evidence: 'Waiting for approval: a',
  });
  assert.match(data.tasks[0].evidence, /observed PASS/);
  await assert.rejects(exportSnapshot(file, output), { code: 'EEXIST' });
  await assert.rejects(exportSnapshot(file, file), { code: 'EEXIST' });
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), data);
});

test('dashboard snapshots keep approval, rejection, retry and adapter error details private', async (t) => {
  const { directory, file } = await workspace(t);
  const approvalNote = 'Private approval note';
  const rejectionNote = 'Private rejection note';
  const retryNote = 'Private retry note';
  const errorMessage = 'Private adapter error';
  await init(file, plan(task('approved', 'Finch'), task('rejected', 'Lark'), task('failed', 'Kite')));

  const wave = await run(file, { adapter: ({ id }) => {
    if (id === 'failed') throw new Error(errorMessage);
    return result();
  } });
  const errorEvidence = 'Adapter error. See the local checkpoint for details.';
  assert.equal(wave.snapshot.tasks[2].evidence, errorEvidence);
  await approve(file, 'approved', approvalNote);
  await reject(file, 'rejected', rejectionNote);

  const beforeRetry = join(directory, 'before-retry.json');
  await exportSnapshot(file, beforeRetry);
  const blocked = await readFile(beforeRetry, 'utf8');
  const dashboard = JSON.parse(blocked);
  assert.deepEqual(dashboard.tasks.map(({ status, evidence }) => [status, evidence]), [
    ['done', 'Recorded observation\nobserved PASS: Observed value recorded.'],
    ['queued', ''],
    ['blocked', errorEvidence],
  ]);

  await retry(file, 'failed', retryNote);
  const afterRetry = join(directory, 'after-retry.json');
  await exportSnapshot(file, afterRetry);
  const retried = await readFile(afterRetry, 'utf8');
  assert.deepEqual(JSON.parse(retried).tasks[2], { ...dashboard.tasks[2], status: 'queued', evidence: '' });
  for (const detail of [approvalNote, rejectionNote, retryNote, errorMessage]) {
    assert.ok(!blocked.includes(detail));
    assert.ok(!retried.includes(detail));
  }

  const { records } = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(records.approved.note, approvalNote);
  assert.equal(records.rejected.note, rejectionNote);
  assert.equal(records.failed.note, retryNote);
  assert.equal(records.failed.history.find(({ action }) => action === 'adapter-error').note, errorMessage);
});

test('trusted adapters are required and receive copies of inputs', async (t) => {
  const { file } = await workspace(t);
  await init(file, plan(task('a', 'Finch'), task('b', 'Lark', ['a'])));
  await assert.rejects(run(file), /trusted JavaScript adapter/);
  await assert.rejects(run(file, { adapter: () => result(), concurrency: 0 }), /positive safe integer/);
  await run(file, { adapter: (current) => {
    current.id = 'changed';
    current.checks.length = 0;
    return result();
  } });
  await approve(file, 'a', 'Verified original result');
  await run(file, { adapter: (_, context) => {
    context.dependencies[0].checks[0].passed = false;
    context.dependencies[0].evidence = 'changed';
    return result();
  } });
  const data = await snapshot(file);
  assert.match(data.tasks[0].evidence, /Recorded observation/);
  assert.match(data.tasks[0].evidence, /observed PASS/);
  assert.equal(data.tasks[1].status, 'review');
});

test('offline checks fail when fixture content is wrong', async (t) => {
  const { directory, file } = await workspace(t);
  const fixtureFile = join(directory, 'bad-fixture.json');
  const source = new URL('../examples/launch-artifacts.json', import.meta.url);
  const fixture = JSON.parse(await readFile(source, 'utf8'));
  fixture.rollout.steps.reverse();
  await writeFile(fixtureFile, JSON.stringify(fixture));
  const input = JSON.parse(await readFile(new URL('../examples/launch.json', import.meta.url), 'utf8'));
  await init(file, input);
  const wave = await run(file, { adapter: await offlineLaunch(fixtureFile) });
  assert.equal(statusById(wave.snapshot).rollout, 'blocked');
  assert.match(wave.snapshot.tasks.find(({ id }) => id === 'rollout').evidence, /rollout-order FAIL/);
  await approve(file, 'positioning', 'Verified fixture positioning');
  assert.deepEqual((await run(file, { adapter: await offlineLaunch(fixtureFile) })).started, ['landing']);
});

test('CLI runs the offline demo and re-exports a valid snapshot', async (t) => {
  const { directory } = await workspace(t);
  const demo = await command(directory, 'demo');
  assert.equal(demo.code, 0, demo.errors);
  assert.match(demo.output, /Demo complete: 6\/6 tasks approved/);
  const state = join(directory, /^State: (.+)$/m.exec(demo.output)[1].trim());
  const snapshotPath = join(directory, /^Snapshot: (.+)$/m.exec(demo.output)[1].trim());
  const data = JSON.parse(await readFile(snapshotPath, 'utf8'));
  assert.deepEqual(data.tasks.map(({ agent }) => agent), ['Finch', 'Kestrel', 'Lark', 'Swift', 'Heron', 'Kite']);
  assert.equal(data.tasks.filter(({ status, evidence }) => status === 'done' && evidence.includes('PASS')).length, 6);
  const exported = join(directory, 'second.json');
  assert.equal((await command(directory, 'export', state, exported)).code, 0);
  assert.deepEqual(JSON.parse(await readFile(exported, 'utf8')), data);
  const status = await command(directory, 'status', state);
  assert.equal(status.code, 0, status.errors);
  assert.deepEqual(JSON.parse(status.output), data);
});
