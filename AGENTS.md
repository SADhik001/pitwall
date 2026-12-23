# Pitwall setup

When the user asks to set this up, install it from this checkout. Run these steps yourself in the terminal.

1. Check for `pwsh.exe`. If missing, install PowerShell 7 with `winget install --exact --id Microsoft.PowerShell --source winget`. Use the new executable in the current terminal or discover its installed path. Follow the computer's existing execution policy.
2. Run `pwsh.exe -NoProfile -File ./setup.ps1` from the checkout. This installs the planner and dashboard, including Claude Desktop if missing. Use one worker slot unless the user requests another count. Pass `-PublicSkills` or `-Hyperframes` when the user asks for those upstream additions. Allow time for package installation and interactive login. Let the user handle sign-in, MFA and required approvals in the windows that open. Keep the installer running while they do so.
3. Verify the exit status. On an interrupted run, inspect the reported step and rerun the same command after fixing the blocker. A run with `-SkipLogin` only verifies installation. Never read, echo, move or copy another profile's authentication files. Keep permission prompts, workspace trust, sandboxing and execution policy in force.
4. Report what setup verified. Start a new Claude Code session to plan work or open `/hub` in a new local Claude Desktop Code session. Let the user sign in to Desktop if prompted. Only claim UI or worker execution if verified.

Claude is the planner. Codex can run setup or execute an assigned worker brief. Give each worker a bounded goal, repository path, write scope and observable completion check. Follow local repository instructions, preserve existing work, and verify tool results before reporting success. Keep credentials and project-specific state out of this repository. Avoid dispatch, sends and release side effects beyond the current user authorization.
