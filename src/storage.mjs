import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

async function localPath(file) {
  const absolute = resolve(file);
  return join(await realpath(dirname(absolute)), basename(absolute));
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

export async function writeJson(file, value, { create = false } = {}) {
  const staging = join(dirname(file), `.relayloom-${randomUUID()}.tmp`);
  const handle = await open(staging, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Linking publishes a new file atomically while refusing any existing target.
    if (create) await link(staging, file);
    else await rename(staging, file);
  } finally {
    await unlink(staging).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

export async function readState(file) {
  const entry = await lstat(file);
  if (!entry.isFile()) throw new Error('State path must be a regular file');
  const state = await readJson(file);
  if (state?.version !== 1) throw new Error('Unsupported Relayloom state version');
  return state;
}

export async function withLock(file, action) {
  const stateFile = await localPath(file);
  const lock = `${stateFile}.lock`;
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`State is locked at ${lock}. See crash recovery in the README.`, { cause: error });
    }
    throw error;
  }
  try {
    return await action(stateFile);
  } finally {
    await rmdir(lock);
  }
}
