[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [Parameter(ParameterSetName = 'Install')]
    [ValidateRange(1, [int]::MaxValue)]
    [int]$Accounts = 1,
    [Parameter(ParameterSetName = 'Install')]
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')]
    [string]$CodexModel,
    [Parameter(ParameterSetName = 'Install')]
    [switch]$DeviceAuth,
    [Parameter(ParameterSetName = 'Install')]
    [switch]$SkipLogin,
    [Parameter(ParameterSetName = 'Install')]
    [switch]$SkipDesktop,
    [Parameter(ParameterSetName = 'Install')]
    [switch]$Hyperframes,
    [Parameter(ParameterSetName = 'Install')]
    [switch]$PublicSkills,
    [Parameter(ParameterSetName = 'Install')]
    [switch]$DryRun,
    [Parameter(Mandatory, ParameterSetName = 'Uninstall')]
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run setup on native Windows.' }
if ($env:PITWALL_ROLE -eq 'worker' -or $env:ORCHESTRATOR_SETUP_ROLE -eq 'worker') {
    throw 'Start setup from the user terminal or the planner.'
}

$profileRoot = [IO.Path]::GetFullPath($env:USERPROFILE)
$state = if ($env:PITWALL_HOME) { [IO.Path]::GetFullPath($env:PITWALL_HOME) }
         else { Join-Path $profileRoot '.agent-bridge/pitwall' }
$claudeConfig = if ($env:CLAUDE_CONFIG_DIR) { [IO.Path]::GetFullPath($env:CLAUDE_CONFIG_DIR) }
                else { Join-Path $profileRoot '.claude' }
$source = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\', '/')
foreach ($directory in @($state, $claudeConfig)) {
    $full = [IO.Path]::GetFullPath($directory).TrimEnd('\', '/')
    if ($full -eq $source -or $full.StartsWith($source + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Keep Pitwall state and Claude settings outside the checkout.'
    }
}
$stateRoot = $state.TrimEnd('\', '/')
$claudeRoot = $claudeConfig.TrimEnd('\', '/')
if ($stateRoot -eq $claudeRoot -or
    $stateRoot.StartsWith($claudeRoot + '\', [StringComparison]::OrdinalIgnoreCase) -or
    $claudeRoot.StartsWith($stateRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Use separate directories for Pitwall state and Claude settings.'
}

$marketplace = 'pitwall'
$pluginNames = @('orchestrator-mode', 'session-dashboard')
$plugins = $pluginNames | ForEach-Object { "$_@$marketplace" }
$codexPrefix = Join-Path $state 'cli'
$configFile = Join-Path $state 'config.json'
$limitsFile = Join-Path $state 'limits.json'
$factsFile = Join-Path $state 'FACTS.md'
$settingsFile = Join-Path $claudeConfig 'settings.json'

if ($DryRun) {
    Write-Output "Pitwall state: $state"
    Write-Output 'Use installed prerequisites or install missing Git, Node.js and Claude Code through WinGet.'
    if (-not $SkipDesktop) { Write-Output 'Install Claude Desktop through WinGet if missing.' }
    Write-Output 'Install the official pinned Codex CLI in Pitwall state and register both local plugins.'
    if ($SkipLogin) { Write-Output "Prepare $Accounts Codex slots without opening login windows." }
    else { Write-Output "Check Claude and $Accounts Codex slots and open login only where needed." }
    if ($Hyperframes) { Write-Output 'Install HyperFrames through its publisher marketplace.' }
    if ($PublicSkills) { Write-Output 'Install find-skills, humanizer and video-sound from their upstream repositories.' }
    return
}

function Invoke-Checked {
    param([string]$Executable, [string[]]$Arguments)
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Command failed (exit ${LASTEXITCODE}): $Executable $($Arguments -join ' ')" }
}

function Add-InstalledPaths {
    $installed = @([Environment]::GetEnvironmentVariable('Path', 'Machine'),
                   [Environment]::GetEnvironmentVariable('Path', 'User'),
                   (Join-Path $profileRoot '.local/bin'),
                   (Join-Path $env:ProgramFiles 'nodejs'), (Join-Path $env:ProgramFiles 'Git/cmd'))
    if ($env:APPDATA) { $installed += Join-Path $env:APPDATA 'npm' }
    if ($env:LOCALAPPDATA) { $installed += Join-Path $env:LOCALAPPDATA 'Microsoft/WinGet/Links' }
    $env:Path = (@($env:Path) + ($installed | Where-Object { $_ })) -join ';'
}

function Install-WinGet {
    param([string]$Package)
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (-not $winget) { throw "WinGet is required to install $Package. Install App Installer from Microsoft Store and rerun setup." }
    Invoke-Checked $winget.Source @('install', '--exact', '--id', $Package, '--source', 'winget')
    Add-InstalledPaths
}

function Test-ClaudeDesktop {
    if (Get-AppxPackage -Name 'Claude' -ErrorAction SilentlyContinue) { return $true }
    if ($env:LOCALAPPDATA) {
        foreach ($relative in @('AnthropicClaude/Claude.exe', 'Programs/Claude/Claude.exe')) {
            if (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA $relative)) { return $true }
        }
        $app = Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'AnthropicClaude') -Directory -Filter 'app-*' -ErrorAction SilentlyContinue |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'Claude.exe') } | Select-Object -First 1
        if ($app) { return $true }
    }
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if ($winget) {
        & $winget.Source list --exact --id Anthropic.Claude --source winget --disable-interactivity *> $null
        if ($LASTEXITCODE -eq 0) { return $true }
    }
    return $false
}

function Read-Json {
    param([string]$File)
    $options = @{}
    if ((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')) { $options.DateKind = 'String' }
    Get-Content -Raw -LiteralPath $File | ConvertFrom-Json @options
}

function Write-Json {
    param([string]$File, $Value)
    $temp = "$File.$([Guid]::NewGuid().ToString('N')).tmp"
    $utf8 = New-Object Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($temp, ($Value | ConvertTo-Json -Depth 100), $utf8)
    try {
        if ([IO.File]::Exists($File)) { [IO.File]::Replace($temp, $File, [NullString]::Value) }
        else { [IO.File]::Move($temp, $File) }
    } finally {
        [IO.File]::Delete($temp)
    }
}

function Set-PitwallStatusLine {
    param([switch]$Removing)
    $scriptPath = (Join-Path $source 'plugin/scripts/claude-quota.mjs').Replace('\', '/')
    $quotedPath = "'" + $scriptPath.Replace("'", "'\''") + "'"
    $command = "node $quotedPath"
    if (-not (Test-Path -LiteralPath $settingsFile)) {
        if ($Removing) { return }
        $settings = [pscustomobject]@{}
    } else {
        $settings = Read-Json $settingsFile
    }
    $current = $settings.PSObject.Properties['statusLine']
    if ($Removing) {
        if (-not $current -or -not $current.Value -or
            -not $current.Value.PSObject.Properties['type'] -or $current.Value.type -ne 'command' -or
            -not $current.Value.PSObject.Properties['command'] -or $current.Value.command -cne $command) { return }
        $settings.PSObject.Properties.Remove('statusLine')
    } elseif (-not $current) {
        $settings | Add-Member -NotePropertyName statusLine -NotePropertyValue @{ type = 'command'; command = $command }
    } else { return }
    Write-Json $settingsFile $settings
}

function Invoke-LoginWindow {
    param([string]$Command, [string]$Directory)
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
    $shell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    $signIn = Start-Process -FilePath $shell -ArgumentList @('-NoLogo', '-NoProfile', '-EncodedCommand', $encoded) `
        -WorkingDirectory $Directory -WindowStyle Normal -PassThru
    try { $signIn.WaitForExit() }
    finally { $signIn.Dispose() }
}

function Invoke-CodexLogin {
    param([string]$Executable, [string]$AccountHome)
    $quotedExe = "'" + $Executable.Replace("'", "''") + "'"
    $quotedHome = "'" + $AccountHome.Replace("'", "''") + "'"
    $loginFlags = if ($DeviceAuth) { '--device-auth' } else { '' }
    $command = @"
foreach (`$variable in @('OPENAI_API_KEY','OPENAI_BASE_URL','CODEX_API_KEY','CODEX_ACCESS_TOKEN','CODEX_MANAGED_BY_NPM')) {
    [Environment]::SetEnvironmentVariable(`$variable, `$null, 'Process')
}
`$env:CODEX_HOME = $quotedHome
& $quotedExe -c 'cli_auth_credentials_store=file' -c 'forced_login_method=chatgpt' login $loginFlags
exit `$LASTEXITCODE
"@
    Invoke-LoginWindow $command $AccountHome
}

function Test-CodexLogin {
    param([string]$Executable, [string]$AccountHome)
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $Executable
    $start.Arguments = '-c cli_auth_credentials_store=file -c forced_login_method=chatgpt login status'
    $start.WorkingDirectory = $AccountHome
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($name in @('OPENAI_API_KEY','OPENAI_BASE_URL','CODEX_API_KEY','CODEX_ACCESS_TOKEN','CODEX_MANAGED_BY_NPM')) {
        $start.EnvironmentVariables.Remove($name)
    }
    $start.EnvironmentVariables['CODEX_HOME'] = $AccountHome
    $process = [Diagnostics.Process]::Start($start)
    try {
        $process.BeginOutputReadLine()
        $process.BeginErrorReadLine()
        $process.WaitForExit()
        return ($process.ExitCode -eq 0)
    } finally {
        $process.Dispose()
    }
}

function Find-PrivateCodex {
    $packageRoot = Join-Path $codexPrefix 'node_modules/@openai'
    if (-not (Test-Path -LiteralPath $packageRoot)) { return }
    $architecture = & node.exe -p 'process.arch'
    foreach ($package in @(
        (Join-Path $packageRoot "codex-win32-$architecture"),
        (Join-Path $packageRoot "codex/node_modules/@openai/codex-win32-$architecture")
    )) {
        $exe = Get-ChildItem -LiteralPath (Join-Path $package 'vendor') -Recurse -File -Filter 'codex.exe' -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($exe) { return $exe.FullName }
    }
}

function Get-Marketplace {
    param([string]$Name)
    $list = Invoke-Checked $claude.Source @('plugin', 'marketplace', 'list', '--json') | Out-String | ConvertFrom-Json
    $list | Where-Object { $_ -and $_.name -eq $Name }
}

function Get-Plugins {
    Invoke-Checked $claude.Source @('plugin', 'list', '--json') | Out-String | ConvertFrom-Json
}

function Install-Plugin {
    param([string]$Id)
    $existing = Get-Plugins | Where-Object { $_ -and $_.id -eq $Id -and $_.scope -eq 'user' }
    if (-not $existing) {
        Invoke-Checked $claude.Source @('plugin', 'install', $Id, '--scope', 'user')
        $existing = Get-Plugins | Where-Object { $_ -and $_.id -eq $Id -and $_.scope -eq 'user' }
    }
    if (-not $existing -or -not $existing.enabled) {
        throw "Claude did not report enabled plugin $Id. Review its plugin settings before retrying."
    }
}

function Install-PublicSkill {
    param([string]$Name, [string]$Repository)
    # Preserve existing local or shared skill directories, including junctions.
    foreach ($directory in @((Join-Path $claudeConfig 'skills'), (Join-Path $profileRoot '.agents/skills'))) {
        if (Test-Path -LiteralPath (Join-Path $directory $Name)) {
            Write-Host "Existing $Name skill retained."
            return
        }
    }
    $npx = (Get-Command npx.cmd -CommandType Application).Source
    Invoke-Checked $npx @('--yes', '--registry=https://registry.npmjs.org', 'skills@1.12.2',
        'add', $Repository, '--skill', $Name, '--global', '--agent', 'claude-code', '--yes')
    if (-not (Test-Path -LiteralPath (Join-Path $claudeConfig "skills/$Name/SKILL.md"))) {
        throw "Skill installation did not report a file for $Name in the Claude profile."
    }
}

Add-InstalledPaths
$claude = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $Uninstall) {
    if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) { Install-WinGet 'Git.Git' }
    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) { Install-WinGet 'OpenJS.NodeJS.LTS' }
    if (-not $claude) {
        Install-WinGet 'Anthropic.ClaudeCode'
        $claude = Get-Command claude -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if (-not $SkipDesktop -and -not (Test-ClaudeDesktop)) {
        Install-WinGet 'Anthropic.Claude'
        if (-not (Test-ClaudeDesktop)) { throw 'Claude Desktop installation could not be confirmed.' }
    }
}
if (-not $claude) { throw 'Claude Code CLI is required on PATH.' }
$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue
if (-not $node) { throw 'Node.js 24.2 or later is required on PATH.' }
$nodeVersion = Invoke-Checked $node.Source @('--version')
if ([version]$nodeVersion.TrimStart('v') -lt [version]'24.2.0') {
    throw 'Node.js 24.2 or later is required. Update Node.js on PATH and rerun setup.'
}

New-Item -ItemType Directory -Force -Path $state | Out-Null
$mutex = [IO.File]::Open((Join-Path $state 'setup.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
try {
    $market = Get-Marketplace $marketplace
    if ($market -and ($market.source -ne 'directory' -or [IO.Path]::GetFullPath($market.path).TrimEnd('\', '/') -ne $source)) {
        throw "Pitwall marketplace belongs to a different checkout. Run setup from its registered checkout."
    }

    if ($Uninstall) {
        if ($market) {
            Invoke-Checked $claude.Source @('plugin', 'marketplace', 'remove', $marketplace, '--scope', 'user')
        }
        Set-PitwallStatusLine -Removing
        Write-Host "Pitwall plugins and managed status line removed from this user's scope. Local worker state: $state"
        return
    }

    $installed = Get-Plugins
    foreach ($name in $pluginNames) {
        $conflicts = $installed | Where-Object { $_ -and $_.enabled -and $_.id -like "$name@*" -and $_.id -ne "$name@$marketplace" }
        if ($conflicts) { throw "Another enabled $name plugin is already installed. Disable it in Claude Code before switching to Pitwall." }
    }

    foreach ($path in @('.claude-plugin/marketplace.json', 'plugin', 'hub')) {
        Invoke-Checked $claude.Source @('plugin', 'validate', '--strict', (Join-Path $source $path))
    }

    $config = if (Test-Path -LiteralPath $configFile) { Read-Json $configFile }
              else { Read-Json (Join-Path $source 'config/config.template.json') }
    if (-not $config.PSObject.Properties['allowedAgents'] -or $config.allowedAgents -isnot [array]) {
        throw 'Pitwall config.json must contain an allowedAgents array. Repair the existing file and rerun setup.'
    }
    $codex = Find-PrivateCodex
    $configuredCodex = $config.PSObject.Properties['codexPath']
    if ($configuredCodex -and $configuredCodex.Value) {
        $savedPath = [string]$configuredCodex.Value
        if (-not [IO.Path]::IsPathFullyQualified($savedPath) -or
            -not [IO.Path]::GetFullPath($savedPath).StartsWith($codexPrefix + '\', [StringComparison]::OrdinalIgnoreCase) -or
            ($codex -and $savedPath -ne $codex)) {
            throw 'Existing codexPath differs from the isolated Codex installation. Review config.json before rerunning setup.'
        }
    }
    if (-not $codex) {
        $npm = (Get-Command npm.cmd -CommandType Application).Source
        Invoke-Checked $npm @('install', '--prefix', $codexPrefix, '--no-save', '--no-package-lock', '--ignore-scripts',
            '--registry=https://registry.npmjs.org', '--strict-ssl=true', '@openai/codex@0.175.0')
        $codex = Find-PrivateCodex
        if (-not $codex) { throw 'Codex installation finished without a native Windows executable.' }
    }
    $versionHome = Join-Path $state 'accounts/agent1'
    New-Item -ItemType Directory -Force -Path $versionHome | Out-Null
    $previousCodexHome = $env:CODEX_HOME
    try {
        $env:CODEX_HOME = $versionHome
        Invoke-Checked $codex @('--version')
    } finally {
        $env:CODEX_HOME = $previousCodexHome
    }

    $configChanged = -not $configuredCodex -or $configuredCodex.Value -ne $codex
    if ($configChanged) { $config | Add-Member -NotePropertyName codexPath -NotePropertyValue $codex -Force }
    if ($PSBoundParameters.ContainsKey('CodexModel')) {
        $config | Add-Member -NotePropertyName codexModel -NotePropertyValue $CodexModel -Force
        $configChanged = $true
    }
    if ($configChanged -or -not (Test-Path -LiteralPath $configFile)) { Write-Json $configFile $config }
    foreach ($name in @('limits', 'FACTS')) {
        $extension = if ($name -eq 'limits') { 'json' } else { 'md' }
        $target = Join-Path $state "$name.$extension"
        if (-not (Test-Path -LiteralPath $target)) {
            Copy-Item -LiteralPath (Join-Path $source "config/$name.template.$extension") -Destination $target
        }
    }

    if (-not $market) {
        Invoke-Checked $claude.Source @('plugin', 'marketplace', 'add', $source, '--scope', 'user')
    }
    foreach ($plugin in $plugins) { Install-Plugin $plugin }
    Set-PitwallStatusLine

    if ($Hyperframes) {
        $external = Get-Marketplace 'hyperframes'
        if ($external -and ($external.source -ne 'github' -or $external.repo -ne 'heygen-com/hyperframes')) {
            throw 'HyperFrames marketplace source differs from the official publisher.'
        }
        if (-not $external) {
            Invoke-Checked $claude.Source @('plugin', 'marketplace', 'add', 'heygen-com/hyperframes', '--scope', 'user')
        }
        Install-Plugin 'hyperframes@hyperframes'
    }

    if ($PublicSkills) {
        Install-PublicSkill 'find-skills' 'vercel-labs/skills'
        Install-PublicSkill 'humanizer' 'blader/humanizer'
        Install-PublicSkill 'video-sound' 'vargHQ/skills'
    }

    if (-not $SkipLogin) {
        & $claude.Source auth status --text *> $null
        if ($LASTEXITCODE -ne 0) {
            Write-Host 'Complete Claude sign-in in the window that opens.'
            $quotedClaude = "'" + $claude.Source.Replace("'", "''") + "'"
            Invoke-LoginWindow ("& $quotedClaude auth login") $state
            & $claude.Source auth status --text *> $null
            if ($LASTEXITCODE -ne 0) { throw 'Claude sign-in incomplete. Rerun setup to continue.' }
        }
    }

    $missing = @()
    for ($index = 1L; $index -le $Accounts; $index++) {
        $slot = "agent$index"
        $accountHome = Join-Path $state "accounts/$slot"
        New-Item -ItemType Directory -Force -Path $accountHome | Out-Null
        $accountConfig = Join-Path $accountHome 'config.toml'
        if (-not (Test-Path -LiteralPath $accountConfig)) {
            @'
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"

[windows]
sandbox = "unelevated"
'@ | Set-Content -LiteralPath $accountConfig -Encoding Ascii
        }
        if ($SkipLogin) { continue }
        $ready = Test-CodexLogin $codex $accountHome
        if (-not $ready) {
            Write-Host "Complete ChatGPT sign-in for $slot in the window that opens."
            Invoke-CodexLogin $codex $accountHome
            $ready = Test-CodexLogin $codex $accountHome
            Write-Json $limitsFile (Read-Json (Join-Path $source 'config/limits.template.json'))
        }
        if ($ready -and $config.allowedAgents -notcontains $slot) {
            $config.allowedAgents = @($config.allowedAgents) + $slot
            Write-Json $configFile $config
        } elseif (-not $ready) {
            $missing += $slot
            if ($config.allowedAgents -contains $slot) {
                $config.allowedAgents = @($config.allowedAgents | Where-Object { $_ -ne $slot })
                Write-Json $configFile $config
            }
        }
    }

    if ($missing.Count) { throw "Sign-in incomplete for $($missing -join ', '). Rerun setup to continue." }
    if ($SkipLogin) { Write-Host "Pitwall installed. Prepared $Accounts Codex slots. Rerun without -SkipLogin to sign in." }
    else { Write-Host "Pitwall installed. Signed in to Claude and checked $Accounts Codex slots." }
    Write-Host 'Start a new Claude Code session for planning. In a new local Claude Desktop Code session, use /hub.'
} finally {
    $mutex.Dispose()
}
