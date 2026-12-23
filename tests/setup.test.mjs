import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));

test('Windows setup stages both plugins, preserves user settings on rerun, and uninstalls idempotently', {
  skip: process.platform !== 'win32',
}, t => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "pitwall install's profile-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const state = path.join(profile, '.agent-bridge', 'pitwall');
  const bin = path.join(profile, 'bin');
  const claudeDir = path.join(profile, '.claude');
  const settings = path.join(claudeDir, 'settings.json');
  const facts = path.join(state, 'FACTS.md');
  fs.mkdirSync(bin);
  fs.mkdirSync(claudeDir);

  const env = { ...process.env };
  const isolated = ['PATH', 'USERPROFILE', 'PITWALL_HOME', 'PITWALL_ROLE',
    'ORCHESTRATOR_SETUP_ROLE', 'CLAUDE_CONFIG_DIR'];
  for (const name of Object.keys(env)) {
    if (isolated.includes(name.toUpperCase())) delete env[name];
  }
  env.USERPROFILE = profile;
  env.CLAUDE_CONFIG_DIR = claudeDir;
  env.PATH = [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter);
  env.PITWALL_TEST_NODE = process.execPath;
  env.PITWALL_TEST_CLAUDE_STATE = path.join(profile, 'plugin-state.json');

  // Stand in for the Claude plugin CLI. The separate smoke run uses the real CLI and npm.
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@"%PITWALL_TEST_NODE%" "%~dp0claude.mjs" %*\r\n');
  fs.writeFileSync(path.join(bin, 'claude.mjs'), [
    "import fs from 'node:fs';",
    'const file = process.env.PITWALL_TEST_CLAUDE_STATE;',
    "const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { marketplaces: [], plugins: [] };",
    'const [, , category, action, name, ...args] = process.argv;',
    "if (category !== 'plugin') process.exit(9);",
    "if (action === 'list') console.log(JSON.stringify(data.plugins));",
    "else if (action === 'validate') process.exit(0);",
    "else if (action === 'install' && !data.plugins.some(plugin => plugin.id === name)) {",
    "  data.plugins.push({ id: name, scope: 'user', enabled: true });",
    "} else if (action === 'marketplace') {",
    "  if (name === 'list') console.log(JSON.stringify(data.marketplaces));",
    "  else if (name === 'add' && !data.marketplaces.length) {",
    "    data.marketplaces.push({ name: 'pitwall', path: args[0], source: 'directory' });",
    "  } else if (name === 'remove' && args[0] === 'pitwall' && data.marketplaces.length) {",
    '    data.marketplaces = []; data.plugins = [];',
    '  } else process.exit(8);',
    '} else process.exit(8);',
    'fs.writeFileSync(file, JSON.stringify(data));',
  ].join('\n'));
  const vendor = path.join(state, 'cli', 'node_modules', '@openai', 'codex-win32-' + process.arch, 'vendor');
  fs.mkdirSync(vendor, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(vendor, 'codex.exe'));

  const run = (...args) => {
    const result = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(repo, 'setup.ps1'), ...args], {
      env, encoding: 'utf8', timeout: 60_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  const permissions = { defaultMode: 'default', deny: ['Bash(example:*)'] };
  fs.writeFileSync(settings, JSON.stringify({ permissions }));
  run('-SkipLogin', '-SkipDesktop', '-Accounts', '2');
  assert.deepEqual(read(env.PITWALL_TEST_CLAUDE_STATE).plugins.map(p => p.id),
    ['orchestrator-mode@pitwall', 'session-dashboard@pitwall']);
  const config = read(path.join(state, 'config.json'));
  assert.deepEqual(config.allowedAgents, []);
  assert.ok(fs.existsSync(path.join(state, 'accounts', 'agent2', 'config.toml')));
  assert.deepEqual(fs.readFileSync(facts), fs.readFileSync(path.join(repo, 'config', 'FACTS.template.md')));
  assert.deepEqual(read(settings).permissions, permissions);
  assert.match(read(settings).statusLine.command, /claude-quota\.mjs/);

  const planner = spawnSync(process.execPath, [path.join(repo, 'plugin', 'scripts', 'claude-hook.mjs'), 'planner'], {
    env, encoding: 'utf8', timeout: 10_000,
  });
  assert.ifError(planner.error);
  assert.equal(planner.status, 0, planner.stderr);
  const { additionalContext } = JSON.parse(planner.stdout).hookSpecificOutput;
  assert.ok(additionalContext.split('\n').includes('Local FACTS.md path: ' + facts));

  const edited = 'Local notes\r\n';
  fs.writeFileSync(facts, edited);
  const configurationFile = path.join(state, 'config.json');
  const originalConfig = fs.readFileSync(configurationFile, 'utf8');
  const editedConfig = JSON.stringify({ ...config, customSetting: 'keep me' }, null, 4);
  fs.writeFileSync(configurationFile, editedConfig);
  const slotConfig = path.join(state, 'accounts', 'agent2', 'config.toml');
  const editedSlot = fs.readFileSync(slotConfig, 'utf8') + '\n# Local change\n';
  fs.writeFileSync(slotConfig, editedSlot);
  run('-SkipLogin', '-SkipDesktop');
  assert.equal(fs.readFileSync(facts, 'utf8'), edited);
  assert.equal(fs.readFileSync(configurationFile, 'utf8'), editedConfig);
  assert.equal(fs.readFileSync(slotConfig, 'utf8'), editedSlot);

  const customCodex = JSON.stringify({ ...config, codexPath: process.execPath });
  fs.writeFileSync(configurationFile, customCodex);
  const conflict = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(repo, 'setup.ps1'), '-SkipLogin', '-SkipDesktop'], {
    env, encoding: 'utf8', timeout: 60_000,
  });
  assert.ifError(conflict.error);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Existing codexPath differs/);
  assert.equal(fs.readFileSync(configurationFile, 'utf8'), customCodex);
  fs.writeFileSync(configurationFile, originalConfig);
  run('-Uninstall');
  run('-Uninstall');
  assert.deepEqual(read(settings), { permissions });
  assert.deepEqual(read(env.PITWALL_TEST_CLAUDE_STATE), { marketplaces: [], plugins: [] });
  assert.equal(fs.readFileSync(facts, 'utf8'), edited);

  const statusLine = { type: 'command', command: 'custom-status' };
  fs.writeFileSync(settings, JSON.stringify({ permissions, statusLine }));
  run('-SkipLogin', '-SkipDesktop');
  run('-Uninstall');
  assert.deepEqual(read(settings), { permissions, statusLine });
});
