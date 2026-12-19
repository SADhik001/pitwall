const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function nonempty(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a nonempty string`);
  }
  return value.trim();
}

function id(value, label) {
  const normalized = nonempty(value, label);
  if (!identifier.test(normalized)) {
    throw new Error(`${label} must use letters, digits, hyphens or underscores and start with a letter or digit`);
  }
  return normalized;
}

function fields(value, names, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!names.includes(key)) throw new Error(`Unexpected field ${label}.${key}`);
  }
}

function array(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function unique(values, label) {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`);
}

export function validatePlan(plan) {
  fields(plan, ['title', 'tasks'], 'plan');
  const title = nonempty(plan.title, 'plan title');
  const tasks = array(plan.tasks, 'tasks').map((task, index) => {
    const label = `tasks[${index}]`;
    fields(task, ['id', 'title', 'agent', 'brief', 'dependsOn', 'checks'], label);
    const taskId = id(task.id, `${label}.id`);
    const dependsOn = array(task.dependsOn, `${taskId}.dependsOn`).map((dependency) =>
      id(dependency, `${taskId} dependency`));
    unique(dependsOn, `dependencies on ${taskId}`);
    const checks = array(task.checks, `${taskId}.checks`).map((check) => {
      fields(check, ['id', 'description'], `${taskId} check`);
      return {
        id: id(check.id, `${taskId} check id`),
        description: nonempty(check.description, `${taskId} check description`),
      };
    });
    if (!checks.length) throw new Error(`${taskId} must specify at least one check`);
    unique(checks.map((check) => check.id), `check ids for ${taskId}`);
    return {
      id: taskId,
      title: nonempty(task.title, `${taskId} title`),
      agent: nonempty(task.agent, `${taskId} agent`),
      brief: nonempty(task.brief, `${taskId} brief`),
      dependsOn,
      checks,
    };
  });
  if (!tasks.length) throw new Error('A plan must have at least one task');
  unique(tasks.map((task) => task.id), 'task ids');

  const children = new Map(tasks.map((task) => [task.id, []]));
  const remaining = new Map(tasks.map((task) => [task.id, task.dependsOn.length]));
  const ready = [];
  for (const task of tasks) {
    if (!task.dependsOn.length) ready.push(task.id);
    for (const dependency of task.dependsOn) {
      if (!children.has(dependency)) throw new Error(`Unknown dependency ${dependency} on ${task.id}`);
      children.get(dependency).push(task.id);
    }
  }
  for (const taskId of ready) {
    for (const child of children.get(taskId)) {
      const count = remaining.get(child) - 1;
      remaining.set(child, count);
      if (count === 0) ready.push(child);
    }
  }
  if (ready.length !== tasks.length) throw new Error('Task dependencies contain a cycle');
  return { title, tasks };
}

export function validateResult(task, result) {
  fields(result, ['evidence', 'checks'], 'result');
  const evidence = nonempty(result.evidence, 'result evidence');
  const outcomes = array(result.checks, 'result checks').map((check) => {
    fields(check, ['id', 'passed', 'evidence'], 'check result');
    const checkId = id(check.id, 'check result id');
    if (typeof check.passed !== 'boolean') throw new Error(`${checkId}.passed must be a boolean`);
    return { id: checkId, passed: check.passed, evidence: nonempty(check.evidence, `${checkId} evidence`) };
  });
  unique(outcomes.map((check) => check.id), 'check results');
  const byId = new Map(outcomes.map((check) => [check.id, check]));
  if (outcomes.length !== task.checks.length || task.checks.some((check) => !byId.has(check.id))) {
    throw new Error(`Result must cover exactly the checks for ${task.id}`);
  }
  return { evidence, checks: task.checks.map((check) => byId.get(check.id)) };
}
