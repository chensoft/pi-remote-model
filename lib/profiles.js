import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkCatalog, checkProfile } from './connection.js';

export const profileKey = (p) =>
  createHash('sha256')
    .update(JSON.stringify([p.host, p.driver, p.command, p.args]))
    .digest('hex')
    .slice(0, 16);
function revision(file) {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('/') : null;
}

export function profilesIn(dir, onInvalid, revisions) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const profiles = [];
  for (const name of names.filter((n) => /^[a-f0-9]{16}\.json$/.test(n))) {
    try {
      const file = join(dir, name);
      if (revisions) {
        const version = revision(file);
        if (version === null) continue;
        revisions.set(name, version);
      }
      const profile = JSON.parse(readFileSync(file, 'utf8'));
      checkProfile(profile);
      checkCatalog(profile);
      if (name !== profileKey(profile) + '.json') throw new Error('Invalid connection filename');
      profiles.push(profile);
    } catch (error) {
      if (error.code !== 'ENOENT') onInvalid?.(name);
    }
  }
  return profiles;
}
// The OS releases SQLite's write lock on exit, including an interrupted Pi process.
// Keep the critical section synchronous and limited to the version check and filesystem change.
function changeProfile(dir, name, expected, change) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, name);
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const lock = new DatabaseSync(join(dir, '.profile-lock.sqlite'), { timeout: 500 });
  try {
    lock.exec('BEGIN IMMEDIATE');
    if (expected !== undefined && revision(target) !== expected) {
      throw new Error('This connection changed while the menu was open. Reopen /remote-model to try again.');
    }
    change(target);
  } finally {
    lock.close();
  }
}

export function saveProfile(dir, p, expected) {
  checkProfile(p);
  checkCatalog(p);
  changeProfile(dir, profileKey(p) + '.json', expected, (target) => {
    const tmp = target + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(p, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
  });
}

export function removeProfile(dir, p, expected) {
  const key = typeof p === 'string' ? p : profileKey(p);
  if (!/^[a-f0-9]{16}$/.test(key)) throw new Error('Invalid connection key');
  changeProfile(dir, key + '.json', expected, (target) => rmSync(target, { force: true }));
}
