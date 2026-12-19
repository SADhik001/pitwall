import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('CLI demo reports approvals and blocked tasks separately in a mixed wave', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'relayloom-demo-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await Promise.all([
    cp(new URL('../src/', import.meta.url), join(directory, 'src'), { recursive: true }),
    cp(new URL('../examples/', import.meta.url), join(directory, 'examples'), { recursive: true }),
  ]);
  const fixtureFile = join(directory, 'examples', 'launch-artifacts.json');
  const fixture = JSON.parse(await readFile(fixtureFile, 'utf8'));
  fixture.rollout.steps = ['public', 'preview', 'followup'];
  await writeFile(fixtureFile, JSON.stringify(fixture));

  const demo = spawnSync(process.execPath, [join('src', 'cli.mjs'), 'demo'], {
    cwd: directory,
    encoding: 'utf8',
  });
  assert.ifError(demo.error);
  assert.equal(demo.status, 1, demo.stderr);
  assert.deepEqual(demo.stdout.trimEnd().split(/\r?\n/), [
    'Reviewed and approved: positioning',
    'Blocked: rollout',
    'Reviewed and approved: landing',
  ]);
  const stopped = /^Relayloom: Demo stopped before approval of every task\. See (\.relayloom[\\/]demo-[^\\/\r\n]+[\\/]snapshot\.json)$/.exec(demo.stderr.trimEnd());
  assert.ok(stopped, demo.stderr);
  const snapshot = JSON.parse(await readFile(join(directory, stopped[1]), 'utf8'));
  assert.deepEqual(Object.fromEntries(snapshot.tasks.map(({ id, status }) => [id, status])), {
    positioning: 'done',
    rollout: 'blocked',
    landing: 'done',
    support: 'queued',
    signoff: 'queued',
    followup: 'queued',
  });
  assert.match(snapshot.tasks.find(({ id }) => id === 'rollout').evidence, /rollout-order FAIL/);
});
