import { readJson } from './storage.mjs';

export async function offlineLaunch(artifactsFile = new URL('../examples/launch-artifacts.json', import.meta.url)) {
  const { positioning, rollout, landing, support, signoff, followup } = await readJson(artifactsFile);
  const checks = new Map([
    ['positioning-field', () => ({
      passed: [positioning.product, positioning.audience, positioning.promise].every((field) => field.trim()),
      evidence: `Product: ${positioning.product}. Audience: ${positioning.audience}. Promise: ${positioning.promise}.`,
    })],
    ['rollout-order', () => ({
      passed: rollout.steps.join(',') === 'preview,public,followup',
      evidence: `Rollout order: ${rollout.steps.join(', ')}.`,
    })],
    ['landing-message', () => ({
      passed: landing.headline.includes(positioning.product) && landing.subtitle === positioning.promise,
      evidence: `Headline: ${landing.headline}. Subtitle: ${landing.subtitle}.`,
    })],
    ['support-coverage', () => ({
      passed: support.answers.every((entry) => entry.answer.trim()) &&
        ['availability', 'feedback'].every((topic) => support.answers.some((entry) => entry.topic === topic)),
      evidence: `Answered topics: ${support.answers.map(({ topic }) => topic).join(', ')}.`,
    })],
    ['signoff-coverage', ({ dependencies }) => ({
      passed: ['landing', 'support'].every((id) => signoff.accepted.includes(id) &&
        dependencies.some((entry) => entry.id === id && entry.checks.every((check) => check.passed))),
      evidence: `Signoff lists ${signoff.accepted.join(', ')}. Received approvals for ${dependencies.map(({ id }) => id).join(', ')}.`,
    })],
    ['followup-metrics', () => ({
      passed: ['visits', 'feedback'].every((metric) => followup.metrics.includes(metric)) &&
        Number.isInteger(followup.afterDays) && followup.afterDays > 0,
      evidence: `Metrics: ${followup.metrics.join(', ')}. Days after launch: ${followup.afterDays}.`,
    })],
  ]);
  return (task, context) => ({
    evidence: `Offline fixture checked for ${task.title}.`,
    checks: task.checks.map(({ id }) => {
      const check = checks.get(id);
      if (!check) throw new Error(`No offline fixture check for ${id}`);
      const outcome = check(context);
      return { id, passed: Boolean(outcome.passed), evidence: outcome.evidence };
    }),
  });
}
