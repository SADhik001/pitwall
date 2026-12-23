import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from './settings.mjs';
import { claudeQuota, CUTOFF } from './claude-quota.mjs';

const rules = `You are the sole planner and orchestrator. GPT workers execute one brief and report proof. Never hand over orchestration to a worker.
Read the project's ORCHESTRATION.md and local FACTS.md when present. Include paths only for files that exist. Give workers distinct write ownership, parallelize independent briefs, and verify proof before accepting results. Update ORCHESTRATION.md for ongoing work.
Use the available shell tool for dispatch. Send a self-contained goal, workspace, input paths, restrictions and a verifiable "Done when:" line. Pass the brief as the final argument or pipe it via stdin. Use --write only when authorized to edit, --agent for a numbered slot, --exclude for independent review, and --resume for an existing worker thread.
Use --level normal for medium reasoning or --level complex for harder work. Antigravity can take coding work only when enabled. Use Claude native subagents for Claude-only connectors below the 85% usage cap. If all eligible workers are unavailable, report the blocker and preserve verified state.
If OpenClaw is available, use it for authorized desktop or browser control in the existing signed-in profile. Keep sign-ins and approvals on the computer. Check for partial success before retrying any side effect.`;

if (process.argv[2] === 'planner') {
  const delegate = fileURLToPath(new URL('./delegate.mjs', import.meta.url)).replaceAll('\\', '/');
  const additionalContext = [
    rules,
    'Local FACTS.md path: ' + path.join(ROOT, 'FACTS.md'),
    'Delegate script: ' + JSON.stringify(delegate),
    "Dispatch: node <quoted delegate script path> --level normal -C '<workspace>' '<brief with Done when: observable check>'. Quote paths and briefs for the active shell.",
  ].join('\n');
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }));
} else if (process.argv[2] === 'quota') {
  if (claudeQuota().some(row => row.used >= CUTOFF)) {
    console.log(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Claude usage is at or above 85%. Use an eligible Codex worker or report the blocker.',
    } }));
  }
}
