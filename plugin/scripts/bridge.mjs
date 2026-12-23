import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  agyPath, codexForAgent, dispatches, LEVELS, logDispatch, markLimited,
  markOutOfCredits, nameOf, pick, readLimits, room, roster,
} from './agents.mjs';
import { ROOT, readConfig, workerEnv } from './settings.mjs';

const CODING = /\b(?:coding|source code|code review|codebase|software (?:bug|development|implementation)|refactor|unit tests?|integration tests?|test suite|typescript|javascript|python|node\.js|npm|api endpoint|http endpoint|sql|lint|stack trace|git (?:commit|repo|diff)|shell script|powershell script|database migration)\b|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|py|css|html|sql|ps1)\b/i;
const CREDIT_HIT = /out[\s_-]+of[\s_-]+credits|insufficient[\s_-]+credits|credits[\s_-]+exhausted/i;
const LIMIT_HIT = /usage.?limit|quota|rate.?limit|limit.{0,30}(reached|exceed)|resource.?exhausted|too many requests|\b429\b/i;
const AGY_THREAD = /^agy-([a-f0-9-]+)$/i;

function workerBrief(packet) {
  const guidePath = path.join(packet.cwd, 'ORCHESTRATION.md');
  const factsPath = path.join(ROOT, 'FACTS.md');
  const files = [guidePath, factsPath].filter(file => fs.existsSync(file));
  return [
    'You are a worker for the Claude planner. Execute only this brief and report proof. Never dispatch workers.',
    ...files.map(file => 'Read and follow the applicable instructions in ' + JSON.stringify(file) + '.'),
    packet.readOnly
      ? 'This assignment is read-only. Inspect and report without changing files or external state.'
      : 'Check current state before repeating actions. Report checks and release readiness. Deploy only when explicitly assigned as sole deployer.',
    packet.prompt,
  ].join('\n\n');
}

export function codexArgs(packet) {
  const args = ['exec'];
  if (packet.resume) args.push('resume', packet.resume);
  if (packet.model) args.push('-m', packet.model);
  args.push('--json', '--skip-git-repo-check',
    '-c', 'model_reasoning_effort=' + JSON.stringify(packet.reasoning),
    '-c', 'sandbox_mode=' + JSON.stringify(packet.readOnly ? 'read-only' : 'workspace-write'),
    '-c', 'approval_policy="never"', '-c', 'cli_auth_credentials_store="file"',
    '-c', 'forced_login_method="chatgpt"', '-c', 'agents.enabled=false',
    '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
    '-c', 'notify=[]', '-c', 'memories.generate_memories=false', '-');
  return args;
}

async function collect(executable, args, env, packet, input, handle) {
  const child = spawn(executable, args, { cwd: packet.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  lines.on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event && typeof event === 'object') handle(event);
  });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
  const cancel = () => {
    if (!child.pid) return;
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else child.kill('SIGTERM');
  };
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
    return { code, stderr: stderr.trim() };
  } finally {
    lines.close();
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}

async function runCodex(packet, config) {
  const { executable, env } = codexForAgent(packet.agent, config);
  let answer = '', message = '', threadId = packet.resume, completed = false;
  const changed = new Set();
  const { code, stderr } = await collect(executable, codexArgs(packet), env, packet, workerBrief(packet), event => {
    if (event.type === 'thread.started') threadId = event.thread_id;
    if (event.type === 'turn.completed') completed = true;
    if (event.type === 'turn.failed' || event.type === 'error') message = event.error?.message || event.message || message;
    if (event.type !== 'item.completed') return;
    if (event.item?.type === 'agent_message') answer = event.item.text || answer;
    if (event.item?.type === 'file_change') {
      for (const change of event.item.changes || []) if (change.path) changed.add(change.path);
    }
  });
  return code === 0 && completed
    ? { type: 'done', answer, threadId }
    : { type: 'failure', threadId, message: message || stderr || 'Codex exited without completing.',
        journal: [...changed].slice(0, 20).join('\n') };
}

async function runAntigravity(packet, config) {
  const args = ['--model', packet.model, '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--mode', packet.readOnly ? 'plan' : 'accept-edits', '--sandbox'];
  if (packet.resume) args.push('--conversation', AGY_THREAD.exec(packet.resume)[1]);
  const prompt = packet.readOnly
    ? 'Use only file readers and search. Report exact source evidence. Mark checks requiring commands unverified.\n\n' + workerBrief(packet)
    : workerBrief(packet);
  let result;
  const input = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
  const { code, stderr } = await collect(agyPath(config), args, workerEnv(), packet, input, event => {
    if (event.event === 'result') result = event.result;
  });
  if (code !== 0 || result?.status !== 'SUCCESS') {
    return { type: 'failure', message: result?.error || stderr || 'Antigravity exited without completing.' };
  }
  return { type: 'done', answer: result.response || '', threadId: result.conversation_id && 'agy-' + result.conversation_id,
    provider: 'antigravity' };
}

function cleanError(message) {
  return String(message || 'The worker failed.').replace(/\bBearer\s+[\w.~+/-]{16,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk-|eyJ)[\w.-]{16,}/g, '[REDACTED]').slice(0, 1500);
}

export async function runBridge(packet, emit, { codex = runCodex, antigravity = runAntigravity, limits = readLimits } = {}) {
  const fail = message => emit({ type: 'failure', message });
  if (packet.role !== 'worker' || process.env.PITWALL_ROLE === 'worker' || process.env.ORCHESTRATOR_SETUP_ROLE === 'worker') {
    return fail('Only Claude can plan and dispatch workers.');
  }

  const config = readConfig();
  const agents = roster(config);
  const excluded = [...(packet.excluded ?? [])];
  const previous = packet.resume ? dispatches(5000).findLast(row => row.thread === packet.resume) : undefined;
  if (packet.resume && !previous) return fail('Unknown worker thread. Start a fresh brief with the verified state.');
  if (previous && packet.agent && packet.agent !== previous.agent) return fail('This thread belongs to a different worker slot.');
  const pinned = packet.agent || previous?.agent;
  const coding = previous ? previous.coding === true : CODING.test(packet.inspectionBrief || packet.prompt);
  if (!coding) excluded.push('antigravity');
  if (pinned && (!agents.some(agent => agent.id === pinned) || excluded.includes(pinned))) {
    return fail('Requested worker is unavailable or ineligible for this brief.');
  }

  const reasoning = packet.reasoning === 'high' ? 'high' : LEVELS.normal.effort;
  const attempts = [];
  for (let turn = 0; turn < agents.length; turn++) {
    const available = await limits(turn === 0 ? undefined : 0);
    const agAvailable = packet.preferAntigravity && !excluded.includes('antigravity') &&
      room(available.find(row => row.id === 'antigravity')) > 0;
    const id = pinned || (agAvailable ? 'antigravity' : pick(available, {
      size: packet.size, excluded: excluded.includes('antigravity') ? excluded : [...excluded, 'antigravity'],
    }) || pick(available, { size: packet.size, excluded }));
    if (!id) break;
    if (!room(available.find(row => row.id === id))) return fail(nameOf(id) + ' is capped or has no quota reading.');

    const ag = id === 'antigravity';
    const model = ag ? config.antigravityModel.replace('{effort}', reasoning) : config.codexModel || undefined;
    const name = nameOf(id);
    const run = Date.now() + '-' + process.pid + '-' + turn;
    const prompt = attempts.length
      ? packet.prompt + '\n\nCheck workspace state before continuing. Earlier attempts:\n' + attempts.join('\n')
      : packet.prompt;
    logDispatch({ run, agent: id, coding, model, effort: reasoning, at: new Date().toISOString(), state: 'working' });
    emit({ type: 'start', agent: id, name, model: model ?? 'Codex default', effort: reasoning });
    let result;
    try {
      result = await (ag ? antigravity : codex)({ ...packet, prompt, agent: id, model, reasoning }, config);
    } catch (error) {
      result = { type: 'failure', message: error.message };
    }

    const empty = result.type === 'done' && !String(result.answer || '').trim();
    const message = empty ? 'returned an empty answer' : cleanError(result.message);
    const credit = result.type === 'failure' && CREDIT_HIT.test(message);
    const limited = result.type === 'failure' && LIMIT_HIT.test(message);
    logDispatch({ run, state: empty ? 'empty' : result.type, thread: result.threadId, endedAt: new Date().toISOString() });
    if (credit) markOutOfCredits(id);
    else if (limited) markLimited(id);

    if (result.type === 'done' && !empty) return emit({ ...result, agent: id, name, model: model ?? 'Codex default', effort: reasoning });
    if (pinned || (!credit && !limited && !empty)) return fail(name + ': ' + message);
    excluded.push(id);
    attempts.push(name + ': ' + message + (result.journal ? '\nFiles reported changed:\n' + result.journal : ''));
    emit({ type: 'switch', text: name + ': ' + message + '. Checking for another eligible worker.' });
  }
  return fail(['No eligible workers available.', ...attempts].join('\n'));
}
