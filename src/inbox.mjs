import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { approve, init, reject, retry, run, snapshot, submit } from './pitwall.mjs';
import { executeRoute, previewRoute } from './router.mjs';
import { readJson, readState, withLock, writeJson } from './storage.mjs';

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

async function directoryExists(directory) {
  const entry = await lstat(directory).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (entry && !entry.isDirectory()) throw new Error(`Expected a local directory at ${directory}`);
  return Boolean(entry);
}

async function chooseInbox(create) {
  const current = join('.pitwall', 'inbox');
  const legacy = join('.relayloom', 'inbox');
  const hasCurrent = await directoryExists(dirname(current)) && await directoryExists(current);
  const hasLegacy = await directoryExists(dirname(legacy)) && await directoryExists(legacy);
  if (hasCurrent && hasLegacy) {
    throw new Error(`Both ${current} and ${legacy} exist. Use a workspace with a single inbox.`);
  }
  if (hasLegacy) return legacy;
  if (create && !hasCurrent) {
    for (const directory of [dirname(current), current]) {
      await mkdir(directory, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      await directoryExists(directory);
    }
  }
  return current;
}

async function readLocalJson(file) {
  if (!(await lstat(file)).isFile()) throw new Error(`Expected a regular file at ${file}`);
  return readJson(file);
}

function handoff(stateFile, state, id) {
  const root = dirname(stateFile);
  const index = state.plan.tasks.findIndex((task) => task.id === id);
  if (index === -1) throw new Error(`Unknown task ${id}`);
  const { status, revision, attempts } = state.records[id];
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error(`Invalid revision for ${id}`);
  // Numeric file names also work with case-insensitive filesystems and reserved names.
  const suffix = `${index + 1}-${revision}.json`;
  return {
    status,
    attempt: attempts,
    workId: `${state.workflowId}/${id}/${revision}`,
    jobFile: join(root, `job-${suffix}`),
    resultFile: join(root, `result-${suffix}`),
    claimFile: join(root, `route-${index + 1}-${revision}-${attempts}.json`),
  };
}

async function initialize(stateFile) {
  const plan = await readLocalJson(join(dirname(stateFile), 'plan.json')).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return samplePlan;
  });
  await init(stateFile, plan);
  console.log(`Initialized ${stateFile}`);
}

async function dispatch(stateFile) {
  const state = await readState(stateFile);
  const waiting = new Set();
  const { started } = await run(stateFile, {
    adapter: async (task, { workId, dependencies }) => {
      const { jobFile, resultFile } = handoff(stateFile, state, task.id);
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

async function collect(stateFile, id) {
  const { status, workId, jobFile, resultFile } = handoff(stateFile, await readState(stateFile), id);
  if (status !== 'blocked' && status !== 'running') {
    throw new Error(`${id} is ${status}. Collection requires a dispatched job.`);
  }
  if ((await readLocalJson(jobFile))?.workId !== workId) throw new Error(`Brief workId mismatch at ${jobFile}`);
  const { workId: receivedId, ...evidence } = (await readLocalJson(resultFile)) ?? {};
  if (receivedId !== workId) throw new Error(`Result workId mismatch at ${resultFile}`);
  return submit(stateFile, id, evidence);
}

async function route(stateFile, [id, name, mode, approval, executable], options) {
  const dryRun = mode === undefined || mode === '--dry-run';
  const state = await readState(stateFile);
  const { status, attempt, workId, jobFile, claimFile, resultFile } = handoff(stateFile, state, id);
  if (status !== 'blocked' && status !== 'running') {
    throw new Error(`${id} is ${status}. Routing requires a dispatched job.`);
  }
  const task = state.plan.tasks.find((entry) => entry.id === id);
  const dependencies = task.dependsOn.map((id) => ({ id, ...state.records[id].result }));
  const job = { workId, task, dependencies };
  if (!isDeepStrictEqual(await readLocalJson(jobFile), job)) {
    throw new Error(`Existing brief differs at ${jobFile}`);
  }
  const preview = previewRoute(name, job, attempt);
  if (dryRun) return JSON.stringify(preview, null, 2);
  await executeRoute(preview, approval, executable, { task, claimFile, resultFile }, options);
  return `Saved ${resultFile}. Use collect ${id} to submit its evidence for review.`;
}

async function status(stateFile) {
  const data = await snapshot(stateFile);
  const { records } = await readState(stateFile);
  for (const task of data.tasks) {
    const record = records[task.id];
    if (record.status === 'blocked' && !record.result) task.note = record.note;
  }
  console.log(JSON.stringify(data, null, 2));
}

const usage = `Pitwall inbox for human or AI workers
  pitwall inbox init
  pitwall inbox dispatch
  pitwall inbox route <task-id> <claude-sonnet|claude-haiku|codex|antigravity> [--dry-run]
  pitwall inbox route <task-id> <route> --execute <preview-approval> <absolute-executable>
  pitwall inbox collect <task-id>
  pitwall inbox status
  pitwall inbox approve <task-id> <review-note>
  pitwall inbox reject <task-id> <review-note>
  pitwall inbox retry <task-id> <reconciliation-note>

Use route previews offline. Execute only public text you reviewed in the preview, with a trusted local
CLI in a dedicated profile free of private instructions and integrations. Antigravity also requires
wildcard tool denials for command, read_file, write_file, read_url, execute_url, download_url and mcp.`;

const commands = {
  init: { count: 0, execute: initialize },
  dispatch: { count: 0, execute: dispatch },
  collect: { count: 1, execute: collect },
  status: { count: 0, execute: status },
  approve: { count: 2, execute: approve },
  reject: { count: 2, execute: reject },
  retry: { count: 2, execute: retry },
};

function validRouteArgs(args) {
  return args.length === 2 || (args.length === 3 && args[2] === '--dry-run')
    || (args.length === 5 && args[2] === '--execute');
}

export async function runInbox([command, ...args], options) {
  if (!command || command === '--help' || command === 'help') {
    return usage;
  }
  const valid = command === 'route' ? validRouteArgs(args)
    : Object.hasOwn(commands, command) && commands[command].count === args.length;
  if (!valid) throw new Error(`Invalid arguments\n${usage}`);
  const root = await chooseInbox(command === 'init');
  const stateFile = join(root, 'state.json');
  // Serialize job/revision lookup with collection and operator decisions.
  return withLock(join(root, 'inbox'), () => command === 'route'
    ? route(stateFile, args, options)
    : commands[command].execute(stateFile, ...args));
}
