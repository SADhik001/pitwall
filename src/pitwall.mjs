import { randomUUID } from 'node:crypto';
import { nonempty, validatePlan, validateResult } from './plan.mjs';
import { readState, withLock, writeJson } from './storage.mjs';

function transition(record, status, action, note, result = null) {
  Object.assign(record, { status, note, result });
  record.history.push({ at: new Date().toISOString(), action, note, result });
}

function receive(record, result) {
  const failed = result.checks.filter((check) => !check.passed).map((check) => check.id);
  if (failed.length) {
    transition(record, 'blocked', 'checks-failed', `Failed checks: ${failed.join(', ')}`, result);
    return;
  }
  transition(record, 'review', 'submitted', '', result);
}

export async function init(file, plan) {
  const normalized = validatePlan(plan);
  const state = {
    version: 1,
    workflowId: randomUUID(),
    plan: normalized,
    records: Object.fromEntries(normalized.tasks.map(({ id }) => [id, {
      status: 'queued', attempts: 0, revision: 1, result: null, note: '', history: [],
    }])),
  };
  await withLock(file, (path) => writeJson(path, state, { create: true }));
}

async function changeTask(file, taskId, change) {
  return withLock(file, async (path) => {
    const state = await readState(path);
    const task = state.plan.tasks.find(({ id }) => id === taskId);
    if (!task) throw new Error(`Unknown task ${taskId}`);
    const record = state.records[taskId];
    change(record, task);
    await writeJson(path, state);
    return record.status;
  });
}

function requireStatus(record, task, ...statuses) {
  if (!statuses.includes(record.status)) {
    throw new Error(`${task.id} is ${record.status}. Expected ${statuses.join(' or ')}.`);
  }
}

export function approve(file, taskId, note) {
  return changeTask(file, taskId, (record, task) => {
    requireStatus(record, task, 'review');
    const result = validateResult(task, record.result);
    if (result.checks.some((check) => !check.passed)) throw new Error('Approval requires every check to pass');
    transition(record, 'done', 'approved', nonempty(note, 'review note'), result);
  });
}

export function reject(file, taskId, note) {
  return changeTask(file, taskId, (record, task) => {
    requireStatus(record, task, 'review');
    const reason = nonempty(note, 'review note');
    record.revision++;
    transition(record, 'queued', 'rejected', reason);
  });
}

export function retry(file, taskId, note) {
  return changeTask(file, taskId, (record, task) => {
    requireStatus(record, task, 'running', 'blocked');
    transition(record, 'queued', 'retry-requested', nonempty(note, 'reconciliation note'));
  });
}

export function submit(file, taskId, result) {
  return changeTask(file, taskId, (record, task) => {
    requireStatus(record, task, 'running', 'blocked');
    receive(record, validateResult(task, result));
  });
}

async function execute(adapter, task, state) {
  const record = state.records[task.id];
  const context = {
    workflowId: state.workflowId,
    workId: `${state.workflowId}/${task.id}/${record.revision}`,
    attempt: record.attempts,
    dependencies: task.dependsOn.map((id) => ({ id, ...state.records[id].result })),
  };
  try {
    const result = await adapter(structuredClone(task), structuredClone(context));
    return { task, result: validateResult(task, result) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { task, reason: reason.trim() || 'Unknown adapter error' };
  }
}

function eligibleTasks(state, slots) {
  const { tasks } = state.plan;
  const { records } = state;
  const busyOwners = new Set(tasks.filter(({ id }) => records[id].status === 'running')
    .map(({ agent }) => agent));
  const selected = [];
  for (const task of tasks) {
    if (selected.length === slots) break;
    if (records[task.id].status !== 'queued' || busyOwners.has(task.agent)) continue;
    if (task.dependsOn.some((id) => records[id].status !== 'done')) continue;
    selected.push(task);
    busyOwners.add(task.agent);
  }
  return selected;
}

export async function run(file, { adapter, concurrency = 2 } = {}) {
  if (typeof adapter !== 'function') throw new Error('Supply a trusted JavaScript adapter function');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error('Concurrency must be a positive safe integer');
  }
  return withLock(file, async (path) => {
    const state = await readState(path);
    const active = new Map();
    const started = [];
    try {
      while (true) {
        const ready = eligibleTasks(state, concurrency - active.size);
        for (const task of ready) {
          const record = state.records[task.id];
          record.attempts++;
          transition(record, 'running', 'started', `Attempt ${record.attempts}`);
        }
        if (ready.length) await writeJson(path, state);
        for (const task of ready) {
          active.set(task.id, execute(adapter, task, state));
          started.push(task.id);
        }
        if (!active.size) return { started, snapshot: toSnapshot(state) };

        const { task, result, reason } = await Promise.race(active.values());
        active.delete(task.id);
        const record = state.records[task.id];
        if (result) receive(record, result);
        else transition(record, 'blocked', 'adapter-error', reason);
        await writeJson(path, state);
      }
    } finally {
      // Keep the lock while already-dispatched work settles after a storage failure.
      await Promise.allSettled(active.values());
    }
  });
}

function evidenceFor(task, state) {
  const { status, attempts, result } = state.records[task.id];
  const lines = [];
  if (result) {
    lines.push(result.evidence);
    for (const check of result.checks) {
      lines.push(`${check.id} ${check.passed ? 'PASS' : 'FAIL'}: ${check.evidence}`);
    }
  }
  if (status === 'running') lines.push(`Attempt ${attempts}`);
  if (status === 'blocked' && !result) lines.push('Adapter error. See the local checkpoint for details.');
  if (status === 'queued') {
    const waiting = task.dependsOn.filter((id) => state.records[id].status !== 'done');
    if (waiting.length) lines.push(`Waiting for approval: ${waiting.join(', ')}`);
  }
  return lines.join('\n');
}

function toSnapshot(state) {
  return {
    title: state.plan.title,
    tasks: state.plan.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      agent: task.agent,
      status: state.records[task.id].status,
      dependsOn: task.dependsOn,
      evidence: evidenceFor(task, state),
    })),
  };
}

export async function snapshot(file) {
  return toSnapshot(await readState(file));
}

export async function exportSnapshot(file, destination) {
  await writeJson(destination, await snapshot(file), { create: true });
}
