import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { offlineLaunch } from './demo.mjs';
import { approve, exportSnapshot, init, reject, retry, run, snapshot, submit } from './relayloom.mjs';
import { readJson } from './storage.mjs';

const usage = `Relayloom
  node src/cli.mjs demo
  node src/cli.mjs init <plan.json> <state.json>
  node src/cli.mjs status <state.json>
  node src/cli.mjs approve <state.json> <task-id> <review-note>
  node src/cli.mjs reject <state.json> <task-id> <review-note>
  node src/cli.mjs retry <state.json> <task-id> <reconciliation-note>
  node src/cli.mjs submit <state.json> <task-id> <result.json>
  node src/cli.mjs export <state.json> <new-snapshot.json>

Use run(stateFile, { adapter, concurrency }) from src/relayloom.mjs to execute a custom plan.`;

async function demo() {
  const plan = await readJson(new URL('../examples/launch.json', import.meta.url));
  const root = join(process.cwd(), '.relayloom');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'demo-'));
  const file = join(directory, 'state.json');
  const output = join(directory, 'snapshot.json');
  await init(file, plan);
  const adapter = await offlineLaunch();
  while (true) {
    const wave = await run(file, { adapter, concurrency: 2 });
    if (!wave.started.length) break;
    const approved = [];
    for (const task of wave.snapshot.tasks.filter(({ status }) => status === 'review')) {
      await approve(file, task.id, 'Offline demo: approved the recorded fixture checks.');
      approved.push(task.id);
    }
    if (approved.length) console.log(`Reviewed and approved: ${approved.join(', ')}`);

    const blocked = wave.snapshot.tasks.filter(({ id, status }) =>
      status === 'blocked' && wave.started.includes(id));
    if (blocked.length) console.log(`Blocked: ${blocked.map(({ id }) => id).join(', ')}`);
  }
  const result = await snapshot(file);
  if (result.tasks.some(({ status }) => status !== 'done')) {
    await exportSnapshot(file, output);
    throw new Error(`Demo stopped before approval of every task. See ${relative(process.cwd(), output)}`);
  }
  await exportSnapshot(file, output);
  console.log(`Demo complete: ${result.tasks.length}/${result.tasks.length} tasks approved`);
  console.log(`State: ${relative(process.cwd(), file)}`);
  console.log(`Snapshot: ${relative(process.cwd(), output)}`);
}

const commands = {
  demo: { count: 0, run: demo },
  init: { count: 2, run: async (plan, file) => init(file, await readJson(plan)) },
  status: { count: 1, run: async (file) => console.log(JSON.stringify(await snapshot(file), null, 2)) },
  approve: { count: 3, run: approve },
  reject: { count: 3, run: reject },
  retry: { count: 3, run: retry },
  submit: { count: 3, run: async (file, id, result) => submit(file, id, await readJson(result)) },
  export: { count: 2, run: exportSnapshot },
};

const [command, ...args] = process.argv.slice(2);
try {
  if (!command || command === '--help' || command === 'help') {
    console.log(usage);
  } else {
    if (!Object.hasOwn(commands, command) || args.length !== commands[command].count) {
      throw new Error(`Invalid arguments\n${usage}`);
    }
    const status = await commands[command].run(...args);
    if (typeof status === 'string') console.log(status);
  }
} catch (error) {
  console.error(`Relayloom: ${error.message}`);
  process.exitCode = 1;
}
