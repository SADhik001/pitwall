// The roster of numbered ChatGPT sign-ins and Antigravity. Reads their live limits (no model is
// called), turns what is left into a share of new work, and picks who takes the next brief.
//   node agents.mjs status     limits, shares and who is next, as JSON
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { ROOT, readConfig, workerEnv } from './settings.mjs';

const LIMITS = path.join(ROOT, 'limits.json');
const DISPATCH = path.join(ROOT, 'dispatch.jsonl');
const FRESH_MS = 15 * 60e3;
const CREDIT_RECHECK_MS = 15 * 60e3;
export const FIVE_HOUR_CUTOFF = 90;

const numbered = /^agent[1-9]\d*$/;
export function roster(config = readConfig()) {
  const ids = Array.isArray(config.allowedAgents) ? config.allowedAgents : [];
  const list = [...new Set(ids)].filter(id => typeof id === 'string' && numbered.test(id))
    .map(id => ({ id, name: nameOf(id), base: 30 }));
  if (config.antigravityEnabled === true && typeof config.antigravityModel === 'string' &&
      config.antigravityModel && ids.includes('antigravity')) {
    list.push({ id: 'antigravity', name: 'Antigravity', base: 30 });
  }
  return list;
}
export const nameOf = id => numbered.test(id) ? `ChatGPT Agent ${id.slice(5)}` : id === 'antigravity' ? 'Antigravity' : id;

// How hard a task is decides the model and the effort.
export const LEVELS = {
  simple: { effort: 'medium' },
  normal: { effort: 'medium' },
  complex: { effort: 'high' },
  critical: { effort: 'high' },
};
const json = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
export function codexForAgent(id, config = readConfig()) {
  if (!numbered.test(id) || !config.allowedAgents?.includes(id)) {
    throw new Error('Codex slot has not been enabled by setup.');
  }
  const executable = config.codexPath;
  if (typeof executable !== 'string' || !path.isAbsolute(executable) || !fs.existsSync(executable)) {
    throw new Error('Codex executable is missing. Run setup.ps1 again.');
  }
  return { executable, env: { ...workerEnv(), CODEX_HOME: path.join(ROOT, 'accounts', id) } };
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 1));
  try { fs.renameSync(temp, file); }
  finally { fs.rmSync(temp, { force: true }); }
}

// ---- Live limits -------------------------------------------------------------
const gptLimit = ({ id, name }, config) => new Promise(done => {
  let executable, env;
  try { ({ executable, env } = codexForAgent(id, config)); }
  catch (error) { return done({ id, name, error: error.message }); }
  const p = spawn(executable, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, cwd: os.tmpdir(), env });
  let text = '';
  let isOver = false;
  const end = value => { if (isOver) return; isOver = true; clearTimeout(timer); p.stdin.end(); setTimeout(() => p.kill(), 1500).unref(); done({ id, name, ...value }); };
  const timer = setTimeout(() => end({ error: 'No answer' }), 25_000);
  p.on('error', () => end({ error: 'Could not launch Codex' }));
  p.on('exit', () => end({ error: 'Could not read it' }));
  p.stdin.on('error', () => {});
  p.stdout.on('data', chunk => {
    text += chunk;
    const lines = text.split('\n');
    text = lines.pop();
    for (const line of lines) {
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m?.id !== 2) continue;
      const l = m.result?.rateLimits;
      if (!l) return end({ error: 'Codex quota unavailable' });
      const win = w => Number.isFinite(w?.usedPercent) && w.usedPercent >= 0
        ? { used: w.usedPercent, resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt * 1000 : null } : null;
      return end({ plan: l.planType || '', short: win(l.primary), week: win(l.secondary) });
    }
  });
  for (const m of [{ id: 1, method: 'initialize', params: { clientInfo: { name: 'agent-pool', version: '1' } } }, { method: 'initialized' }, { id: 2, method: 'account/rateLimits/read' }]) p.stdin.write(`${JSON.stringify(m)}\n`);
});

export const agyPath = config => config.antigravityPath || (process.platform === 'win32'
  ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'agy', 'bin', 'agy.exe') : 'agy');
const agyLimit = ({ id, name }, config) => new Promise(done => {
  const p = execFile(agyPath(config), ['usage'], { timeout: 40_000, windowsHide: true, cwd: os.tmpdir(), env: workerEnv() }, (error, out) => {
    const get = re => { const m = out?.match(re); return m ? { used: 100 - Number(m[1]), resetsAt: Date.parse(m[2]) } : null; };
    const short = get(/Five Hour Limit Remaining\s+(\d+)%\s+(\S+)/);
    const week = get(/Weekly Limit Remaining\s+(\d+)%\s+(\S+)/);
    done(short || week ? { id, name, plan: '', short, week } : { id, name, error: error ? 'Could not read it' : 'No limits shown' });
  });
  p.stdin?.end();
});

/** Limits from the last reading, read again when older than `maxAgeMs`. */
export async function readLimits(maxAgeMs = FRESH_MS) {
  const config = readConfig();
  const agents = roster(config);
  const enabled = ({ id }) => agents.some(agent => agent.id === id);
  const last = json(LIMITS);
  if (Array.isArray(last?.list) && last.list.every(limit => limit && typeof limit.id === 'string') &&
      Date.now() - last.readAt < maxAgeMs && agents.every(agent => last.list.some(limit =>
        limit.id === agent.id && (!limit.short?.resetsAt || limit.short.resetsAt > Date.now())))) {
    return last.list.filter(enabled);
  }
  const now = await Promise.all(agents.map(a => (a.id === 'antigravity' ? agyLimit(a, config) : gptLimit(a, config))));
  // One failed reading keeps the last good one for an hour.
  const list = now.map(l => {
    const before = Array.isArray(last?.list) ? last.list.find(x => x?.id === l.id) : undefined;
    return l.error && weeklyStopOf(l.id) === undefined && before && !before.error && Date.now() - (before.at ?? 0) < 3600e3 ? before : { ...l, at: Date.now() };
  });
  write(LIMITS, { readAt: Date.now(), list });
  return list;
}

/** A run stopped on its limit before the reading showed it. */
export function markLimited(id) {
  const last = json(LIMITS);
  if (!Array.isArray(last?.list)) return;
  const list = last.list.map(l => (l.id === id ? { ...l, short: { used: 100, resetsAt: l.short?.resetsAt > Date.now() ? l.short.resetsAt : Date.now() + 15 * 60e3 } } : l));
  write(LIMITS, { ...last, list });
}

// Workspace credit failures can outlast a usage window, and quota readings do not clear them.
const creditFile = id => path.join(ROOT, 'credit-backoff', `${id}.json`);
export const creditRetryAt = id => json(creditFile(id))?.retryAt || 0;
export function markOutOfCredits(id) {
  const retryAt = Date.now() + CREDIT_RECHECK_MS;
  write(creditFile(id), { retryAt });
  return retryAt;
}

// ---- Shares --------------------------------------------------------------------
const usedOf = (w, now) => (!w || (w.resetsAt && w.resetsAt <= now) ? 0 : w.used);
// In step with what is left, then falling away fast as the end gets near.
const slope = (used, from, to, atTo) => (used <= from ? (100 - used) / 100 : Math.max(atTo, (100 - from) / 100 - ((used - from) / (to - from)) * ((100 - from) / 100 - atTo)));

export const atFiveHourCutoff = (limit, now = Date.now()) => usedOf(limit?.short, now) >= FIVE_HOUR_CUTOFF;

// config.json "weeklyStopAt": { agentN: percent }. A capped agent with no reading takes no work.
export const weeklyStopOf = id => readConfig().weeklyStopAt?.[id];
export function atWeeklyStop(limit, now = Date.now()) {
  const stop = limit?.id && weeklyStopOf(limit.id);
  if (typeof stop !== 'number') return false;
  const week = limit.week;
  return !!limit.error || !week || !Number.isFinite(week.used) || week.used < 0 ||
    !Number.isFinite(week.resetsAt) || week.resetsAt <= now ||
    (limit.at !== undefined && (!Number.isFinite(limit.at) || now - limit.at >= FRESH_MS)) ||
    week.used >= stop;
}

/** What an agent may take on, 0 to 1. From 90% of the week, hardly ever. */
export function room(limit, now = Date.now()) {
  if (!limit || limit.error || !Number.isFinite(limit.short?.used) || limit.short.used < 0 ||
      (limit.short.resetsAt && limit.short.resetsAt <= now)) return 0;
  const short = usedOf(limit.short, now);
  const week = usedOf(limit.week, now);
  if (atFiveHourCutoff(limit, now) || atWeeklyStop(limit, now) || week >= 99 || (limit.id && creditRetryAt(limit.id) > now)) return 0;
  return slope(short, 60, 90, 0.03) * slope(week, 60, 90, 0.03);
}

export function shares(limits, { excluded = [], now = Date.now() } = {}) {
  const rows = roster().map(({ id, name, base }) => {
    const eligible = !excluded.includes(id);
    return { id, name, weight: eligible ? base * room(limits.find(l => l.id === id), now) : 0 };
  });
  const total = rows.reduce((sum, r) => sum + r.weight, 0);
  return rows.map(r => ({ ...r, share: total ? Math.round((r.weight / total) * 100) : 0 }));
}

// ---- Picking ---------------------------------------------------------------------
const UNITS = { small: 1, normal: 2, large: 4 };

/** Who takes the next brief. Turns are dealt in proportion to the shares, across every session. */
export function pick(limits, { size = 'normal', ...rest } = {}) {
  if (!UNITS[size]) throw new Error('Use --size small, normal, or large.');
  const able = shares(limits, rest).filter(r => r.weight > 0);
  if (!able.length) return null;
  fs.mkdirSync(ROOT, { recursive: true });
  const db = new DatabaseSync(path.join(ROOT, 'codex-dispatch.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS turns (agent TEXT PRIMARY KEY, credit REAL NOT NULL, weight REAL NOT NULL);');
    const saved = new Map(db.prepare('SELECT agent, credit, weight FROM turns').all().map(r => [r.agent, r]));
    // Credit saved up at a bigger share shrinks with the share, so nobody nearly out is owed work.
    const rows = able.map(r => {
      const old = saved.get(r.id);
      const credit = !old ? 0 : old.credit > 0 && old.weight > r.weight ? old.credit * (r.weight / old.weight) : old.credit;
      return { ...r, credit: credit + r.weight * UNITS[size] };
    });
    const best = rows.reduce((a, b) => (b.credit > a.credit ? b : a));
    best.credit -= rows.reduce((sum, r) => sum + r.weight, 0) * UNITS[size];
    const save = db.prepare('INSERT INTO turns (agent, credit, weight) VALUES (?, ?, ?) ON CONFLICT (agent) DO UPDATE SET credit = excluded.credit, weight = excluded.weight');
    for (const r of rows) save.run(r.id, r.credit, r.weight);
    db.exec('COMMIT');
    return best.id;
  } finally { db.close(); }
}

// ---- Who ran what ------------------------------------------------------------------
export function logDispatch(row) {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.appendFileSync(DISPATCH, `${JSON.stringify(row)}\n`);
}
export function dispatches(limit = 400) {
  let lines = [];
  try { lines = fs.readFileSync(DISPATCH, 'utf8').trim().split('\n').slice(-limit); } catch { return []; }
  const runs = new Map();
  for (const line of lines) { try { const r = JSON.parse(line); runs.set(r.run, { ...runs.get(r.run), ...r }); } catch { /* a torn line */ } }
  return [...runs.values()];
}

if (import.meta.main && process.argv[2] === 'status') {
  const limits = await readLimits(Number(process.argv[3] ?? FRESH_MS));
  const part = shares(limits);
  console.log(JSON.stringify(limits.map(l => ({ ...l, share: part.find(s => s.id === l.id)?.share ?? 0 }))));
}
