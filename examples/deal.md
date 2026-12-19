# Reconcile a fictional deal

Two fictional public statements describe one purchase. The buyer reports an INR 500 crore equity valuation. The seller identifies the stake and says the consideration is undisclosed.

## Start offline

Use Node.js 22 or newer from the root of a fresh Pitwall checkout with these files in `examples/`. Copy the plan into the inbox before initializing it.

```sh
node -e "const fs = require('node:fs'); fs.mkdirSync('.pitwall/inbox', { recursive: true }); fs.copyFileSync('examples/deal.json', '.pitwall/inbox/plan.json', fs.constants.COPYFILE_EXCL)"
node src/cli.mjs inbox init
node src/cli.mjs inbox dispatch
```

## Reconcile and approve

Open `.pitwall/inbox/job-1-1.json` to read the statements and checks. To play the worker, compare the row and checks below with the job, then save the JSON as `.pitwall/inbox/result-1-1.json`. Replace `COPY_WORK_ID_FROM_JOB` with the job's exact `workId`. The consecutive commas after the valuation leave the cheque-size cell blank.

```json
{
  "workId": "COPY_WORK_ID_FROM_JOB",
  "evidence": "Vellumfen Growth Fund,Sedgequill Founders Holdings,Copperwhorl Systems,20%,INR 500 crore,,DEAL-01;DEAL-02",
  "checks": [
    { "id": "one-transaction", "passed": true, "evidence": "Both statements identify the same parties and 12 February 2026 completion. One fifth is a minority stake. The single row cites both IDs." },
    { "id": "field-support", "passed": true, "evidence": "Both statements support the party roles. DEAL-02 says one fifth and DEAL-01 values all equity at INR 500 crore." },
    { "id": "cheque-blank", "passed": true, "evidence": "The cheque-size cell is empty. DEAL-02 says the consideration is undisclosed." }
  ]
}
```

```sh
node src/cli.mjs inbox collect reconcile
node src/cli.mjs inbox status
node src/cli.mjs inbox dispatch
```

The draft is in `review`. Dispatch reports that no jobs are ready. After checking the row against both statements, approve it and dispatch the audit.

```sh
node src/cli.mjs inbox approve reconcile "Matched both statements and verified the blank cheque-size cell"
node src/cli.mjs inbox dispatch
```

## Audit and approve

Open `.pitwall/inbox/job-2-1.json` to see the approved row and the source statements. Compare the row with the sources and save your audit as `.pitwall/inbox/result-2-1.json`. Use the `workId` from this second job.

```json
{
  "workId": "COPY_WORK_ID_FROM_JOB",
  "evidence": "DEAL-01 and DEAL-02 support one purchase by Vellumfen Growth Fund from Sedgequill Founders Holdings in Copperwhorl Systems. DEAL-02 supports 20% and DEAL-01 supports INR 500 crore of equity valuation. The cheque-size cell is blank because DEAL-02 says the consideration is undisclosed.",
  "checks": [
    { "id": "source-match", "passed": true, "evidence": "One row cites both IDs. Both statements agree on the parties and date, and 20% fits the minority description." },
    { "id": "field-audit", "passed": true, "evidence": "Both statements confirm the buyer, seller and target. The row records 20% from DEAL-02 and INR 500 crore of equity valuation from DEAL-01." },
    { "id": "no-inferred-cheque", "passed": true, "evidence": "The CSV has an empty sixth cell. DEAL-02 explicitly says the consideration is undisclosed." }
  ]
}
```

```sh
node src/cli.mjs inbox collect audit
node src/cli.mjs inbox status
node src/cli.mjs inbox approve audit "Verified each field against both fictional statements"
node src/cli.mjs inbox status
```

Both tasks should show `done`. The tracker row is in the reconciliation evidence.

## Optional route previews

Run each preview after dispatching its task and before collecting its result. The previews are local and show the payload a provider would receive.

```sh
node src/cli.mjs inbox route reconcile claude-sonnet --dry-run
node src/cli.mjs inbox route reconcile codex --dry-run
node src/cli.mjs inbox route reconcile antigravity --dry-run
node src/cli.mjs inbox route audit claude-haiku --dry-run
```
