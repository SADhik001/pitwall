import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { approve, init, reject, retry, run, snapshot, submit } from '../src/relayloom.mjs';
import { readJson, readState, withLock, writeJson } from '../src/storage.mjs';

const root = join('.relayloom', 'inbox');
const stateFile = join(root, 'state.json');
const samplePlan = {
  title: 'Fictional trail guide',
  tasks: [
    {
      id: 'outline', title: 'Draft the guide outline', agent: 'Drafter', dependsOn: [],
      brief: 'Write a three-stop outline for an imaginary trail guide. Include the outline in the evidence.',
      checks: [{ id: 'three-stops', description: 'The outline names exactly three stops.' }],
    },
    {
      id: 'intro', title: 'Draft the introduction', agent: 'Editor', dependsOn: ['outline'],
      brief: 'Write a one-sentence introduction that names the first stop in the approved outline.',
      checks: [{ id: 'first-stop', description: 'The introduction names the first approved stop.' }],
    },
  ],
};

async function checkDirectories(create) {
  for (const directory of ['.relayloom', root]) {
    if (create) {
      await mkdir(directory, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    if (!(await lstat(directory)).isDirectory()) throw new Error(`Expected a local directory at ${directory}`);
  }
}

async function readLocalJson(file) {
  if (!(await lstat(file)).isFile()) throw new Error(`Expected a regular file at ${file}`);
  return readJson(file);
}

function handoff(state, id) {
  const index = state.plan.tasks.findIndex((task) => task.id === id);
  if (index === -1) throw new Error(`Unknown task ${id}`);
  const { status, revision } = state.records[id];
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error(`Invalid revision for ${id}`);
  // Numeric file names also work with case-insensitive filesystems and reserved names.
  const suffix = `${index + 1}-${revision}.json`;
  return {
    status,
    workId: `${state.workflowId}/${id}/${revision}`,
    jobFile: join(root, `job-${suffix}`),
    resultFile: join(root, `result-${suffix}`),
  };
}

async function initialize() {
  const plan = await readLocalJson(join(root, 'plan.json')).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return samplePlan;
  });
  await init(stateFile, plan);
  console.log(`Initialized ${stateFile}`);
}

async function dispatch() {
  const state = await readState(stateFile);
  const waiting = new Set();
  const { started } = await run(stateFile, {
    adapter: async (task, { workId, dependencies }) => {
      const { jobFile, resultFile } = handoff(state, task.id);
      const job = { workId, task, dependencies };
      try {
        await writeJson(jobFile, job, { create: true });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!isDeepStrictEqual(await readLocalJson(jobFile), job)) {
          throw new Error(`Existing brief differs at ${jobFile}`);
        }
      }
      waiting.add(task.id);
      // End this run with a durable claim that a later collect can submit against.
      throw new Error(`Awaiting result at ${resultFile}. Brief at ${jobFile}`);
    },
  });
  if (!started.length) {
    console.log('No queued jobs ready to dispatch.');
    return;
  }
  const { records } = await readState(stateFile);
  for (const id of started) {
    const message = `${id}: ${records[id].note}`;
    if (waiting.has(id)) console.log(message);
    else {
      console.error(message);
      process.exitCode = 1;
    }
  }
}

async function collect(id) {
  const { status, workId, jobFile, resultFile } = handoff(await readState(stateFile), id);
  if (status !== 'blocked' && status !== 'running') {
    throw new Error(`${id} is ${status}. Collection requires a dispatched job.`);
  }
  if ((await readLocalJson(jobFile))?.workId !== workId) throw new Error(`Brief workId mismatch at ${jobFile}`);
  const { workId: receivedId, ...evidence } = (await readLocalJson(resultFile)) ?? {};
  if (receivedId !== workId) throw new Error(`Result workId mismatch at ${resultFile}`);
  return submit(stateFile, id, evidence);
}

async function status() {
  const data = await snapshot(stateFile);
  const { records } = await readState(stateFile);
  for (const task of data.tasks) {
    const record = records[task.id];
    if (record.status === 'blocked' && !record.result) task.note = record.note;
  }
  console.log(JSON.stringify(data, null, 2));
}

const usage = `File handoff for human or AI workers
  node examples/inbox.mjs init
  node examples/inbox.mjs dispatch
  node examples/inbox.mjs collect <task-id>
  node examples/inbox.mjs status
  node examples/inbox.mjs approve <task-id> <review-note>
  node examples/inbox.mjs reject <task-id> <review-note>
  node examples/inbox.mjs retry <task-id> <reconciliation-note>`;

const commands = {
  init: { count: 0, execute: initialize },
  dispatch: { count: 0, execute: dispatch },
  collect: { count: 1, execute: collect },
  status: { count: 0, execute: status },
  approve: { count: 2, execute: (id, note) => approve(stateFile, id, note) },
  reject: { count: 2, execute: (id, note) => reject(stateFile, id, note) },
  retry: { count: 2, execute: (id, note) => retry(stateFile, id, note) },
};

const [command, ...args] = process.argv.slice(2);
try {
  if (!command || command === '--help' || command === 'help') {
    console.log(usage);
  } else {
    if (!Object.hasOwn(commands, command) || commands[command].count !== args.length) {
      throw new Error(`Invalid arguments\n${usage}`);
    }
    await checkDirectories(command === 'init');
    // Serialize job/revision lookup with collection and operator decisions.
    const status = await withLock(join(root, 'inbox'), () => commands[command].execute(...args));
    if (typeof status === 'string') console.log(status);
  }
} catch (error) {
  console.error(`Inbox: ${error.message}`);
  process.exitCode = 1;
}
