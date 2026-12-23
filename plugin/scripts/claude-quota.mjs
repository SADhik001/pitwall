import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROOT } from './settings.mjs';

const QUOTA = path.join(ROOT, 'claude-usage.sqlite');
const WINDOWS = ['five_hour', 'seven_day'];
export const CUTOFF = 85;

export function claudeQuota(rateLimits = {}, now = Date.now()) {
  const windows = WINDOWS.map(window => {
    const reading = rateLimits?.[window];
    return { window, used: reading?.used_percentage, reset: reading?.resets_at * 1000 };
  }).filter(({ used, reset }) => Number.isFinite(used) && used >= 0 && Number.isFinite(reset) && reset > now);

  if (!windows.length && !fs.existsSync(QUOTA)) return [];
  fs.mkdirSync(ROOT, { recursive: true });
  const db = new DatabaseSync(QUOTA);
  try {
    db.exec('PRAGMA busy_timeout = 3000; CREATE TABLE IF NOT EXISTS readings (window TEXT PRIMARY KEY, used REAL, reset INTEGER);');
    const save = db.prepare(`INSERT INTO readings (window, used, reset) VALUES (?, ?, ?)
      ON CONFLICT(window) DO UPDATE SET used = excluded.used, reset = excluded.reset
      WHERE readings.reset < excluded.reset OR (readings.reset = excluded.reset AND readings.used < excluded.used)`);
    for (const { window, used, reset } of windows) save.run(window, used, reset);
    return db.prepare('SELECT window, used, reset FROM readings WHERE reset > ? ORDER BY window').all(now);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim() || '{}');
  const readings = claudeQuota(payload.rate_limits);
  const usage = readings.map(({ window, used }) => (window === 'five_hour' ? 'Claude 5h ' : 'Claude 7d ') + used + '%');
  console.log([payload.model?.display_name, ...usage, readings.some(row => row.used >= CUTOFF) && 'Native subagent cap active']
    .filter(Boolean).join(' | '));
}
