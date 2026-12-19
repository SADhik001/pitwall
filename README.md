# Relayloom

Relayloom runs local plans with named task owners, bounded concurrency, and review gates. It checkpoints a task before calling its adapter and queues dependents until every prerequisite has been approved.

![Relayloom dashboard showing a fictional product launch](docs/dashboard.png)

*Fictional example of a product launch in the Relayloom dashboard.*

## Quick start with a human or AI worker

Use Node.js 22 or newer on a local filesystem that supports hard links, such as NTFS, APFS, or ext4. From the Relayloom directory, start a fictional trail guide and write its first job brief.

```sh
node examples/inbox.mjs init
node examples/inbox.mjs dispatch
```

Open `.relayloom/inbox/job-1-1.json`. It contains a stable `workId`, the task brief, the required checks, and any approved prerequisite evidence. Give the brief to a person or a tool of your choice, or play the worker yourself. The inbox only reads and writes local JSON. It needs no account, API key, network access, or worker integration.

To try it yourself, save this as `.relayloom/inbox/result-1-1.json` and replace `COPY_WORK_ID_FROM_JOB` with the exact `workId` from the brief. For real work, record the deliverable and what each check observed.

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
node examples/inbox.mjs collect outline
node examples/inbox.mjs status
node examples/inbox.mjs approve outline "Read the outline and counted all three stops"
node examples/inbox.mjs dispatch
```

`collect` checks the work ID and sends the result through Relayloom’s evidence validation. A valid result with passing checks enters `review`. Read the evidence in `status` before approving it. Approval makes the next `dispatch` write `job-2-1.json` with the approved outline. Use the same steps to review and approve `intro`.

While a result is pending, the inbox `status` shows the task as `blocked` with a local “Awaiting result” note. An invalid file leaves the checkpoint as it was. A result with a failed check records the evidence and leaves the task blocked. Correct the file and explicitly `collect` again. To request a revision from review, run `node examples/inbox.mjs reject outline "Explain what needs to change"` and then dispatch. This creates `job-1-2.json` with a new work ID and expects `result-1-2.json`. Briefs and results from earlier revisions remain on disk. An explicit `retry <task-id> <note>` after reconciliation retains the current work ID and preserves an existing matching brief. Relayloom never re-dispatches approved work.

For your own plan, place it at `.relayloom/inbox/plan.json` before `init` in a workspace with no inbox checkpoint. See the plan fields below. Use the inbox CLI for changes to its checkpoint and save each result completely before collecting it. The inbox assumes a trusted local workspace. Briefs, dependency evidence, results, and review notes are plain text. Keep the folder private and share only the material you intend your chosen worker to see. Check the evidence before sharing any dashboard snapshot.

## Built-in demo and tests

The demo and tests need only Node.js.

```sh
node src/cli.mjs demo
node --test
```

The demo uses a fictional product launch and six named owners. It evaluates the checks in `examples/launch.json` against `examples/launch-artifacts.json`, approves the resulting demo evidence, and prints the paths to its checkpoint and dashboard snapshot under `.relayloom/`. Each demo run creates its own directory.

Open `dashboard/index.html` in a browser and use the file picker to open the printed `snapshot.json`. The dashboard can read this file offline. Export a fresh snapshot after changes and pick it again to refresh the view.

## Run your own plan

Copy the structure of `examples/launch.json`. Each task has an `id`, `title`, `agent`, `brief`, `dependsOn` array of prerequisite IDs, and one or more `checks` with an `id` and `description`. IDs are case sensitive and use letters, digits, underscores, or hyphens, beginning with a letter or digit. Use the same owner label for tasks that must share a concurrency slot. Relayloom validates the plan and rejects missing prerequisites and dependency cycles at initialization.

```sh
node src/cli.mjs init my-plan.json launch.state.json
node src/cli.mjs status launch.state.json
```

Call `run(stateFile, { adapter, concurrency })` from a JavaScript entry point you trust. The adapter receives a task and a context with `workflowId`, `workId`, the one-based `attempt`, and `dependencies` containing the IDs and approved evidence of the task's prerequisites. Plans contain data and the adapter's code decides how to dispatch work. Relayloom's CLI loads JSON and never imports modules or runs commands specified by a plan.

For example, place the following in a local runner. Implement `assignAndVerify` in your own module to dispatch to your agents and check their returned artifacts through an API or a local integration that you control.

```js
import { run } from './src/relayloom.mjs';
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

An approval releases the task's dependents for the next runner invocation. Use `reject <state> <task-id> <note>` to queue a new revision with a new work ID. Relayloom keeps the previous review evidence in the private checkpoint.

## Recover interrupted or failed work

Restarting a runner skips persisted reviews, approvals, blocked tasks, and interrupted tasks marked running. A running task also holds its owner's slot. Other owners with ready tasks can still progress after the checkpoint lock is released.

If a process was killed and left a `<state>.lock` directory, first confirm the previous runner has exited and no other process is operating or recovering that state. Remove only that empty directory using `rmdir launch.state.json.lock` in a POSIX shell or `[System.IO.Directory]::Delete('launch.state.json.lock')` in PowerShell. Then inspect the checkpoint and the external results using the recorded task and work ID. For a checkpoint record, the work ID is `workflowId/task-id/revision`.

For the inbox, the lock directories are `.relayloom/inbox/inbox.lock` and `.relayloom/inbox/state.json.lock`. Apply the same checks before removing any empty lock left by a stopped process. If the brief exists, inspect it and use `collect` when the matching result is available. If the brief was never written, use `retry` with a reconciliation note and dispatch again.

- If the previous attempt completed, use `submit <state> <task-id> <result.json>` to attach its verified evidence. The result JSON uses the same format as the adapter's return value. Approve the task after reviewing those checks.
- If no attempt is still running and the operation is safe to repeat, use `retry <state> <task-id> <note>` and record what you checked. Run the adapter again. The work ID stays the same for the retry so the integration can resume or deduplicate with that key.

## Limits

Relayloom is a single-machine coordinator. A checkpoint allows one writer at a time, and a runner holds that lock while its adapters settle. Review and recovery are operator actions. Relayloom does not verify the truth of an adapter's claims, sandbox trusted adapter code, manage accounts, or provide a provider integration.

The checkpoint keeps attempts, evidence, and review notes locally in plain JSON. Checkpoint replacement is atomic on a supported local filesystem. The checkpoint and an agent's external side effects are separate writes. An adapter must retain or deduplicate external work by work ID when the outcome of an interrupted attempt is uncertain. The runner does not impose timeouts or terminate adapter processes. Keep a backed-up checkpoint for recovery from storage loss.

Distributed checkpoints, shared network filesystems, and automatic stale-lock removal are outside the supported model.
