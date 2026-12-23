import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(process.env.PITWALL_HOME ||
  path.join(os.homedir(), '.agent-bridge', 'pitwall'));
export const CONFIG = path.join(ROOT, 'config.json');

export function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export function workerEnv() {
  const env = { ...process.env, PITWALL_ROLE: 'worker' };
  for (const key of Object.keys(env)) {
    if (/^(?:OPENAI_API_KEY|OPENAI_BASE_URL|CODEX_API_KEY|CODEX_ACCESS_TOKEN|CODEX_HOME|CODEX_MANAGED_BY_NPM)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}
