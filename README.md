# Pitwall

Pitwall is a Windows setup for Claude Code and the local Code view in Claude Desktop. Claude plans and reviews work, and dispatches scoped briefs to Codex workers using your own ChatGPT sign-ins. Pitwall routes work using the workers' reported usage limits. In Claude Desktop, `/hub` opens a panel for sessions, recent activity and workers.

## Set up

Clone this repository into a folder you can keep. Open the checkout in Claude Code or Codex and say **“Set this up.”** The agent runs the installer. Complete any sign-in, MFA or required approval in the window it opens.

You can also run the same installer from the checkout:

```powershell
pwsh.exe -NoProfile -File .\setup.ps1
```

Requirements are native Windows, PowerShell 7 with permission to run local scripts, internet access, Git for Windows, Node.js 24.2 or later, and a current Claude Code CLI. Setup uses WinGet to install missing Git, Node.js, Claude Code and Claude Desktop. If PowerShell 7 is missing, install it with `winget install --exact --id Microsoft.PowerShell --source winget` and reopen the terminal. An existing older Node.js or Claude Code installation may need an update through its original package manager. The planner needs Claude Code access and each worker needs a ChatGPT sign-in that supports Codex. The panel requires a current Claude Desktop app in a **local Code** session.

| Option | Effect |
| --- | --- |
| `-Accounts 3` | Configure three numbered slots. The default is one. |
| `-CodexModel <model-id>` | Use an available Codex model. By default, Codex chooses its own model. |
| `-DeviceAuth` | Use Codex device-code login if browser login is unavailable and your account allows it. |
| `-SkipLogin` | Install plugins and prepare slot directories without opening sign-in windows. Rerun without this flag to finish. |
| `-SkipDesktop` | Install for CLI use without installing the Desktop app. |
| `-Hyperframes` | Install the optional HyperFrames plugin from its publisher's marketplace. |
| `-PublicSkills` | Install the optional find-skills, humanizer and video-sound skills from upstream for Claude Code. |
| `-DryRun` | Print the planned changes. |

Rerun the installer after an interrupted sign-in or to add slots. It checks existing sign-ins first. A smaller count leaves higher slots configured. If Claude reports an earlier copy of either plugin enabled from a different marketplace, disable that copy in Claude before switching. If you intentionally customized `codexPath` in Pitwall's local configuration, review it before rerunning setup. Removing that property lets setup restore the managed executable path.

## Use it

Start a new Claude Code session and ask Claude to plan and delegate a task. Read-only dispatch is the default. Claude can request workspace writes when you authorize edits. It verifies worker reports against the brief. In a new Claude Desktop local Code session, enter `/hub`. It reads local Claude and Codex transcripts and cached worker usage and can send a reply when you use the panel's reply controls.

To refresh worker usage and see routing shares, run `node plugin/scripts/agents.mjs status 0`. Pitwall stops allocating jobs at 90% of a worker's reported five-hour quota and waits if no current five-hour reading is available. It supports per-slot weekly cutoffs through `weeklyStopAt` in local `config.json`. The optional Claude status line supplies usage readings for the 85% native subagent cap. If you already use a custom status line, keep it and pipe the same status-line input to `plugin/scripts/claude-quota.mjs` if you want that cap. For quantitative improvement tasks, set `boldBriefs` to `true` in local `config.json` to request baseline measurements and before/after proof for each new brief.

Antigravity is an optional coding-only worker. If you already have the official `agy` CLI, sign in there, set `antigravityEnabled` to `true`, add `"antigravity"` to `allowedAgents`, and set `antigravityModel` to a model available to that CLI. Set `antigravityPath` if it is outside `%LOCALAPPDATA%\agy\bin\agy.exe`. OpenClaw is optional for authorized desktop and browser work if you already have it connected.

## Files and permissions

Setup registers one user-scope Claude marketplace from the checkout and installs both Pitwall plugins. Keep the checkout at the registered path. It adds a quota status line only if you lack a user status line. It installs an isolated official Codex CLI under `%USERPROFILE%\.agent-bridge\pitwall`, alongside slot configuration, Codex-managed sign-ins and transcripts, quota caches, and local notes. Keep that directory private. Pitwall uses sandboxed Codex workers and inherits package-manager and Claude approval policies. Slots share your Windows user identity, and read access follows the worker's sandbox and local policies. Use briefs and workspaces you trust.

Pitwall bundles its two plugins and generic workflow rules. `-Hyperframes` installs [HyperFrames](https://github.com/heygen-com/hyperframes) using Claude's plugin manager. Claude may report missing Git LFS assets in that marketplace; follow the publisher's instructions if you need them. `-PublicSkills` installs [find-skills](https://github.com/vercel-labs/skills), [humanizer](https://github.com/blader/humanizer) and [video-sound](https://github.com/vargHQ/skills) using the Vercel Skills CLI. Video-sound needs a separate Varg connection to generate audio. Existing local skill directories are preserved. Machine-specific mods, skills, private projects, history, settings and sign-ins are outside the distribution.

## Uninstall

From the registered checkout, run:

```powershell
pwsh.exe -NoProfile -File .\setup.ps1 -Uninstall
```

This removes Pitwall's user-scope marketplace, its plugins and the status line it added if that command is still in use. It retains the local worker directory and optional upstream additions. After closing Pitwall sessions, you can delete `%USERPROFILE%\.agent-bridge\pitwall` to remove its isolated Codex CLI, slot sign-ins, transcripts and state. If you installed HyperFrames, remove it through Claude's plugin manager. For skills installed by `-PublicSkills`, use `npx skills remove --global --agent claude-code <skill-name>` for each skill you want removed. Remove any shared prerequisites through WinGet if you no longer use them.

## Checks

```powershell
npm.cmd test
claude plugin test hub
claude plugin validate --strict .claude-plugin/marketplace.json
claude plugin validate --strict plugin
claude plugin validate --strict hub
```

[Claude Code setup](https://code.claude.com/docs/en/setup) · [Claude plugin installation](https://code.claude.com/docs/en/plugins/install) · [Codex CLI](https://github.com/openai/codex) · [HyperFrames installation](https://github.com/heygen-com/hyperframes/blob/main/docs/faq.mdx)
