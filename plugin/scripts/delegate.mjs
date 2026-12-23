// Runs one brief on whoever has the most room, at the model and effort its difficulty calls for.
//   node delegate.mjs --level normal [--size small|normal|large] [--write] [-C <folder>] "<brief>"
// The brief may come on standard input instead. If an agent runs out part way, the next one continues.
// Every new brief needs a checkable "Done when:" line, and the report must quote the commands that checked it.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { LEVELS } from './agents.mjs';
import { runBridge } from './bridge.mjs';
import { readConfig } from './settings.mjs';

// A confident "done" nobody verified is the failure this guards against.
const DONE_WHEN = /\bdone when\s*:/i;
const PROOF_RULE = `\n\nBefore you finish, check the "Done when" line yourself. End your report with a section "Proof": each command you ran to check it, then its actual output, in code blocks. Never say done, fixed or passing without that. If a check could not run, say so plainly.`;
// Optional measurement protocol for briefs that have a quantitative baseline.
const BOLD_RULE = `\n\nWork protocol (mandatory):\n1. Baseline first: before changing anything, run the real check or measurement and record the numbers. No baseline, no changes.\n2. Aim for a step change (10x where the task allows it), not a minor tweak, but never at the cost of correctness.\n3. No skipped, stubbed or weakened checks or tests, ever.\n4. At most 3 structural iteration rounds. After each round re-run the baseline check; if anything regressed, revert that round automatically before trying another approach.\n5. End with exact before -> after numbers, then a list "Unverified:" of anything you could not check.`;
const boldOn = () => readConfig().boldBriefs === true;
const hasProof = answer => /```[\s\S]*?```/.test(answer);

const HELP = `Use: node delegate.mjs --level simple|normal|complex|critical [options] "<brief>"
  --level     Medium reasoning for simple and normal, high for complex and critical.
  --size      small, normal (default) or large: how much work, for sharing it out fairly
  --write     may edit files in the folder (default: read only)
  -C          folder to work in (default: here)
  --exclude   leave an agent out; repeat for more (keeps a reviewer apart from the implementer)
  --prefer-antigravity  prefer an eligible Antigravity coding worker when enabled
  --agent     use one configured slot, e.g. agent1, or antigravity when enabled
  --resume    continue an earlier run by its thread
A new brief must include a checkable line such as "Done when: npm test passes and GET /health returns 200".`;

try {
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
    level: { type: 'string' }, size: { type: 'string', default: 'normal' }, write: { type: 'boolean', default: false },
    cd: { type: 'string', short: 'C', default: process.cwd() }, exclude: { type: 'string', multiple: true, default: [] },
    'prefer-antigravity': { type: 'boolean' }, agent: { type: 'string' }, resume: { type: 'string' }, help: { type: 'boolean', default: false },
  } });
  const level = Object.hasOwn(LEVELS, v.level) ? LEVELS[v.level] : null;
  const named = [...v.exclude, ...(v.agent ? [v.agent] : [])];
  const brief = positionals.join(' ').trim() || (v.help || process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8').trim());
  if (v.help || !level || !brief || named.some(id => !/^(?:agent[1-9]\d*|antigravity)$/.test(id)) ||
      !['small', 'normal', 'large'].includes(v.size)) {
    console.error(HELP);
    process.exit(v.help ? 0 : 2);
  }
  if (!v.resume && !DONE_WHEN.test(brief)) {
    console.error('Refused: the brief has no "Done when:" line. Add one that anyone can check, e.g. "Done when: npm test passes and the new endpoint returns 200 with the order id."');
    process.exit(2);
  }
  let last;
  const run = (prompt, resume, inspectionBrief = prompt) => runBridge({
    inspectionBrief, role: 'worker',
    prompt, cwd: path.resolve(v.cd), reasoning: level.effort, readOnly: !v.write,
    preferAntigravity: v['prefer-antigravity'] && !resume, size: v.size, excluded: v.exclude, agent: v.agent, resume,
  }, event => {
    if (event.type === 'start') console.error(`Started on ${event.name}: ${event.model}, ${event.effort} effort`);
    if (event.type === 'switch') console.error(event.text);
    if (event.type === 'done' || event.type === 'failure') last = event;
  });
  await run(brief + (v.resume ? '' : boldOn() ? BOLD_RULE : '') + PROOF_RULE, v.resume, brief);
  // One chance to add the proof it left out.
  if (last?.type === 'done' && !hasProof(last.answer) && last.threadId) {
    console.error('The report had no proof; asking for the commands and their output.');
    const first = last;
    if (last.provider === 'antigravity' && !v.write) {
      await run('For your code review, add the missing source evidence with exact paths and line numbers in a fenced code block.', last.threadId);
    } else await run('Your report quotes no command output. Run the checks for the "Done when" line now and add the "Proof" section: each command, then its actual output, in code blocks.', last.threadId);
    if (last?.type !== 'done') last = first;
  }
  if (last?.type === 'done' && !hasProof(last.answer)) last = { ...last, answer: `${last.answer}\n\n[No proof: the agent quoted no command output. Treat this as not verified.]` };
  if (last?.type !== 'done') {
    console.error(`${last?.message || 'No answer came back.'}${last?.journal ? `\n${last.journal}` : ''}`);
    process.exit(1);
  }
  console.log(`${last.answer}\n\n[${last.name}: ${last.model}, ${last.effort} effort. Continue with --resume ${last.threadId}]`);
  process.exit(0);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
