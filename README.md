# Pitwall

Pitwall runs local plans with named task owners, bounded concurrency, and review gates. It checkpoints a task before calling its adapter and queues dependents until every prerequisite has been approved.

Source and issues are at [github.com/nexthorizoncapital/pitwall](https://github.com/nexthorizoncapital/pitwall).

**Worked example:** [Reconcile a fictional deal](examples/deal.md) with two source statements and an independent review.

## Quick start with a human or AI worker

Use Node.js 22 or newer on a local filesystem that supports hard links, such as NTFS, APFS, or ext4. From the repository, start a fictional trail guide and write its first job brief. If you install this checkout with `npm install -g .`, use `pitwall` in place of `node src/cli.mjs`.

```sh
node src/cli.mjs inbox init
node src/cli.mjs inbox dispatch
```

Open `.pitwall/inbox/job-1-1.json`. It contains a stable `workId`, the task brief, the required checks, and any approved prerequisite evidence. Give the brief to a person or a tool of your choice, or play the worker yourself. Manual inbox handoffs and route previews use local JSON and require only Node.js. Live routing is optional and requires explicit execution.

To try it yourself, save this as `.pitwall/inbox/result-1-1.json` and replace `COPY_WORK_ID_FROM_JOB` with the exact `workId` from the brief. For real work, record the deliverable and what each check observed.

```json
{
  "workId": "COPY_WORK_ID_FROM_JOB",
  "evidence": "The trail stops are Cedar Gate, Pebble Bridge, and Lookout Meadow.",
  "checks": [
    {
      "id": "three-stops",
      "passed": true,
      "evidence": "The outline names exactly three stops."
    }
  ]
}
```

```sh
node src/cli.mjs inbox collect outline
node src/cli.mjs inbox status
node src/cli.mjs inbox approve outline "Read the outline and counted all three stops"
node src/cli.mjs inbox dispatch
```

`collect` checks the work ID and sends the result through Pitwall’s evidence validation. A valid result with passing checks enters `review`. Read the evidence in `status` before approving it. Approval makes the next `dispatch` write `job-2-1.json` with the approved outline. Use the same steps to review and approve `intro`.

While a result is pending, the inbox `status` shows the task as `blocked` with a local “Awaiting result” note. An invalid file leaves the checkpoint as it was. A result with a failed check records the evidence and leaves the task blocked. Correct the file and explicitly `collect` again. To request a revision from review, run `node src/cli.mjs inbox reject outline "Explain what needs to change"` and then dispatch. This creates `job-1-2.json` with a new work ID and expects `result-1-2.json`. Briefs and results from earlier revisions remain on disk. An explicit `retry <task-id> <note>` after reconciliation retains the current work ID and preserves an existing matching brief. Pitwall never re-dispatches approved work.

For your own plan, place it at `.pitwall/inbox/plan.json` before `init` in a workspace with no inbox checkpoint. See the plan fields below. Use the inbox CLI for changes to its checkpoint and save each result completely before collecting it. The inbox assumes a trusted local workspace. Briefs, dependency evidence, results, and review notes are plain text. Keep the folder private and share only the material you intend your chosen worker to see. Check the evidence before sharing any dashboard snapshot.

Existing `.relayloom/inbox/` workspaces continue in place with their original work IDs, briefs and results. Use a workspace with one inbox directory. Existing scripts can still use `node examples/inbox.mjs` and import `src/relayloom.mjs`. Generate a fresh route preview before executing with Pitwall.

## Optional routing through local AI CLIs

The inbox offers two routing modes for dispatched, public text-only tasks.

- **Claude delegation** uses `claude-sonnet` or `claude-haiku` to request one foreground Claude Code subagent call from Opus to the selected Sonnet or Haiku worker per task. The coordinator can call the selected worker, and the worker has an empty tool list. Pitwall saves the worker's complete JSON only when the coordinator's successful answer agrees with it.
- **Direct routing** uses `codex` or `antigravity` to submit one task to the OpenAI Codex CLI or Google Antigravity CLI using that CLI’s default model selection.

In a fresh inbox, run `init` and `dispatch` from the quick start, then preview any route for `outline`. All four commands work offline, even without provider CLIs installed.

```sh
node src/cli.mjs inbox route outline claude-sonnet --dry-run
node src/cli.mjs inbox route outline claude-haiku --dry-run
node src/cli.mjs inbox route outline codex --dry-run
node src/cli.mjs inbox route outline antigravity --dry-run
```

Omitting `--dry-run` also previews. Review the JSON, including the executable name, arguments, any `preflightArgs`, full `stdin` payload, work ID, attempt and `approval` hash. The preview leaves the checkpoint and inbox files unchanged.

### Prerequisites for live execution

- Install a compatible, trusted provider CLI and authenticate it separately in a dedicated OS user profile free of private instructions, hooks and integrations. Confirm the provider account and any usage charges before execution. Pitwall uses the CLI's existing authentication and forwards a limited environment with ordinary system and profile variables. Environment-based API keys are excluded.
- Use the absolute path to the executable named `claude`, `codex` or `agy` (or the corresponding `.exe` on Windows). Shell wrappers such as `.cmd` are unsupported. Review the binary as well as the preview.
- For Claude Code, use version 2.1.271 or later. Pitwall sets `omitClaudeMd` on the worker subagent and requires support for restricted mode and forwarded foreground subagent text. Keep managed startup integrations out of the dedicated profile. [Claude Code subagent fields](https://code.claude.com/docs/en/sub-agents#frontmatter-fields)
- For Codex, the reviewed reference version is [0.175.0](https://github.com/openai/codex/releases/tag/rust-v0.175.0). Keep `AGENTS.md` and `AGENTS.override.md` absent from `~/.codex/`. Before sending the task, Pitwall runs a config-only app-server preflight. It requires the public-text restrictions to be effective, the MCP and integration settings to be empty, and no nonempty local configuration layers or managed requirements. Both invocations disable apps and plugins. The preflight may contact the provider to resolve account policy.
- For Antigravity, keep `AGENTS.md` and `GEMINI.md` absent from both `~/.gemini/` and `~/.gemini/config/`. Also keep `rules`, `hooks.json`, `mcp_config.json` and `plugins` absent from `~/.gemini/config/`. Its `~/.gemini/antigravity-cli/settings.json` must be free of custom status lines and include these wildcard tool denials in `permissions.deny` (preserve other compatible settings).

```json
{
  "permissions": {
    "deny": ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "mcp(*)"]
  }
}
```

Pitwall requires `download_url(*)` as an extra deny entry in its CLI settings check. Google documents `download_url` for the Antigravity App’s browser and omits it from the supported CLI actions. [Google Antigravity permissions](https://antigravity.google/docs/cli/permissions)

### Execute and review one task

Choose one of the previewed routes. Substitute the exact `approval` hash from the matching preview and the actual absolute executable path for the placeholders. These commands make a live provider request.

```sh
node src/cli.mjs inbox route outline claude-sonnet --execute COPY_APPROVAL "ABSOLUTE_CLAUDE_EXECUTABLE"
node src/cli.mjs inbox route outline claude-haiku --execute COPY_APPROVAL "ABSOLUTE_CLAUDE_EXECUTABLE"
node src/cli.mjs inbox route outline codex --execute COPY_APPROVAL "ABSOLUTE_CODEX_EXECUTABLE"
node src/cli.mjs inbox route outline antigravity --execute COPY_APPROVAL "ABSOLUTE_AGY_EXECUTABLE"
```

Each command requires its own matching preview. The hash covers the route, payload and attempt. Preview again after any change or retry. Pitwall sends the work ID, task title, brief, required checks, and approved prerequisite IDs, evidence and check outcomes via standard input. Use only material suitable for disclosure to the provider, which may retain requests under its own policies. Keep any secrets and private material out of the preview and provider profile.

On a valid response, execution writes the matching result JSON. Continue with the ordinary review gate.

```sh
node src/cli.mjs inbox collect outline
node src/cli.mjs inbox status
node src/cli.mjs inbox approve outline "Read the outline and counted all three stops"
node src/cli.mjs inbox dispatch
```

Approve only after verifying the deliverable and checks. Failed checks leave the task blocked. Execution refuses an existing result or a previously claimed attempt. If execution fails or is interrupted, inspect the matching `route-<task-number>-<revision>-<attempt>.json` in the inbox. Use its work ID, start time, provider PID and any available session ID to reconcile external work and review any existing result. The PID identifies the launched process at the recorded start time. An uncertain outcome can include work that continued after the deadline. Once reconciled, use `retry outline "Reconciled the previous attempt"`, `dispatch` and a fresh preview to launch a new attempt. Pitwall does not automatically retry or switch routes.

Routing uses an empty temporary working directory, requests CLI tool restrictions, and limits task input to 32 KiB and each process's output to 1 MiB. Preflight and provider execution share a 120-second deadline. At the deadline Pitwall attempts to stop the direct process, closes its pipes and releases the inbox lock after recording the outcome. A descendant can survive termination of the direct process. Treat the CLI as trusted code and keep routing to public text tasks.

The offline tests exercise all four routes with provider fixtures and verify result collection and review. A separate fixture uses a real child process to check timeout recovery. Live provider compatibility, account policy and the truth of model-reported evidence require independent verification.

## Built-in demo and tests

The demo and tests need only Node.js.

```sh
node src/cli.mjs demo
node --test
```

The demo uses a fictional product launch and six named owners. It evaluates the checks in `examples/launch.json` against `examples/launch-artifacts.json`, approves the resulting demo evidence, and prints the paths to its checkpoint and dashboard snapshot under `.pitwall/`. Each demo run creates its own directory.

Open `dashboard/index.html` in a browser and use the file picker to open the printed `snapshot.json`. The dashboard can read this file offline. Export a fresh snapshot after changes and pick it again to refresh the view.

## Run your own plan

Copy the structure of `examples/launch.json`. Each task has an `id`, `title`, `agent`, `brief`, `dependsOn` array of prerequisite IDs, and one or more `checks` with an `id` and `description`. IDs are case sensitive and use letters, digits, underscores, or hyphens, beginning with a letter or digit. Use the same owner label for tasks that must share a concurrency slot. Pitwall validates the plan and rejects missing prerequisites and dependency cycles at initialization.

```sh
node src/cli.mjs init my-plan.json launch.state.json
node src/cli.mjs status launch.state.json
```

Call `run(stateFile, { adapter, concurrency })` from a JavaScript entry point you trust. The adapter receives a task and a context with `workflowId`, `workId`, the one-based `attempt`, and `dependencies` containing the IDs and approved evidence of the task's prerequisites. Plans contain data and the adapter's code decides how to dispatch work. Pitwall's CLI loads JSON and never imports modules or runs commands specified by a plan.

For example, place the following in a local runner. Implement `assignAndVerify` in your own module to dispatch to your agents and check their returned artifacts through an API or a local integration that you control.

```js
import { run } from './src/pitwall.mjs';
import { assignAndVerify } from './my-agent-integration.mjs';

const wave = await run(process.argv[2], {
  concurrency: 2,
  adapter: async (task, { workId, attempt, dependencies }) => {
    const report = await assignAndVerify({
      owner: task.agent,
      brief: task.brief,
      checks: task.checks,
      workId,
      attempt,
      dependencies,
    });
    return { evidence: report.summary, checks: report.checks };
  },
});

console.log(wave.snapshot);
```

The adapter must return a nonblank `evidence` string and one entry per required check with the shape `{ id, passed, evidence }`. Each entry must include a boolean `passed` and a nonblank account of what the check observed. Adapter errors, missing evidence, and failed checks leave a task blocked. Evidence-backed successful checks place it in review.

```sh
node my-runner.mjs launch.state.json
node src/cli.mjs status launch.state.json
node src/cli.mjs approve launch.state.json positioning "Verified the output and the required checks"
node my-runner.mjs launch.state.json
node src/cli.mjs export launch.state.json launch.snapshot.json
```

Use a new path for each export. The public snapshot includes `title` and `tasks`, with each task's `id`, `title`, `agent` label, `status`, `dependsOn`, and `evidence`, including check evidence. Exports omit operator notes and raw adapter errors. Inspect the entire snapshot before sharing it.

An approval releases the task's dependents for the next runner invocation. Use `reject <state> <task-id> <note>` to queue a new revision with a new work ID. Pitwall keeps the previous review evidence in the private checkpoint.

## Recover interrupted or failed work

Restarting a runner skips persisted reviews, approvals, blocked tasks, and interrupted tasks marked running. A running task also holds its owner's slot. Other owners with ready tasks can still progress after the checkpoint lock is released.

If a process was killed and left a `<state>.lock` directory, first confirm the previous runner has exited and no other process is operating or recovering that state. Remove only that empty directory using `rmdir launch.state.json.lock` in a POSIX shell or `[System.IO.Directory]::Delete('launch.state.json.lock')` in PowerShell. Then inspect the checkpoint and the external results using the recorded task and work ID. For a checkpoint record, the work ID is `workflowId/task-id/revision`.

For the inbox, check `inbox.lock` and `state.json.lock` inside the active inbox directory. Apply the same checks before removing any empty lock left by a stopped process. If the brief exists, inspect it and use `collect` when the matching result is available. If the brief was never written, use `retry` with a reconciliation note and dispatch again.

- If the previous attempt completed, use `submit <state> <task-id> <result.json>` to attach its verified evidence. The result JSON uses the same format as the adapter's return value. Approve the task after reviewing those checks.
- If no attempt is still running and the operation is safe to repeat, use `retry <state> <task-id> <note>` and record what you checked. Run the adapter again. The work ID stays the same for the retry so the integration can resume or deduplicate with that key.

## Limits

Pitwall is a single-machine coordinator. A checkpoint allows one writer at a time, and a runner holds that lock while its adapters settle. Review and recovery are operator actions. Pitwall does not verify the truth of an adapter's claims, sandbox trusted adapter code, or manage provider accounts. Optional inbox routing relies on compatible, separately authenticated local CLIs.

The checkpoint keeps attempts, evidence, and review notes locally in plain JSON. Checkpoint replacement is atomic on a supported local filesystem. The checkpoint and an agent's external side effects are separate writes. An adapter must retain or deduplicate external work by work ID when the outcome of an interrupted attempt is uncertain. The generic `run` API leaves timeouts and process termination to the adapter. Keep a backed-up checkpoint for recovery from storage loss.

Distributed checkpoints, shared network filesystems, and automatic stale-lock removal are outside the supported model.
