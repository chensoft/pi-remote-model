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
function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
}

export function connectionName(dir, profile, isReserved) {
  const base = slug(profile.hostname) || 'peer';
  const suffix = slug(profile.host.split('@')[0]) || profile.driver;
  return allocateName(dir, profileKey(profile), base, suffix, isReserved);
}

// Driver providers and the old connection-provider aliases share Pi's provider namespace.
export function driverName(dir, driver, isReserved, previousNames = new Set()) {
  return allocateName(dir, 'driver:' + driver, driver, 'remote', isReserved, previousNames);
}

function allocateName(dir, key, base, suffix, isReserved, previousNames) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(dir, '.profile-lock.sqlite'), { timeout: 500 });
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('CREATE TABLE IF NOT EXISTS connection_names (key TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
    const saved = db.prepare('SELECT name FROM connection_names WHERE key = ?').get(key);
    const prefix = 'alias:' + key + ':';
    if (previousNames) {
      for (const row of db.prepare('SELECT name FROM connection_names WHERE key GLOB ?').all(prefix + '*'))
        previousNames.add(row.name);
    }
    // A connection name is part of every saved model ID. A later provider
    // collision affects legacy lookup only and must never free another peer's suffix.
    if (saved && (!previousNames || !isReserved(saved.name))) return saved.name;
    const other = db.prepare('SELECT 1 FROM connection_names WHERE name = ? AND key <> ?');
    let name = base;
    for (let i = 1; isReserved(name) || /^remote-[a-f0-9]{16}$/.test(name) || other.get(name, key); i++) {
      name = base + '-' + suffix + (i === 1 ? '' : '-' + i);
    }
    db.prepare(
      'INSERT INTO connection_names (key, name) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET name = excluded.name',
    ).run(key, name);
    // Keep retired driver names reserved for old CLI references, settings and session files.
    if (previousNames && saved) {
      db.prepare('INSERT INTO connection_names (key, name) VALUES (?, ?)').run(prefix + saved.name, saved.name);
      previousNames.add(saved.name);
    }
    db.exec('COMMIT');
    return name;
  } finally {
    db.close();
  }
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

const retryLock = new Int32Array(new SharedArrayBuffer(4));
function replaceFile(tmp, target) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, target);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code))
        throw error;
      Atomics.wait(retryLock, 0, 0, 20);
    }
  }
}

export function saveProfile(dir, p, expected) {
  checkProfile(p);
  checkCatalog(p);
  changeProfile(dir, profileKey(p) + '.json', expected, (target) => {
    const tmp = target + '.' + randomUUID();
    try {
      writeFileSync(tmp, JSON.stringify(p, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      replaceFile(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
  });
}

export function removeProfile(dir, p, expected) {
  const key = typeof p === 'string' ? p : profileKey(p);
  if (!/^[a-f0-9]{16}$/.test(key)) throw new Error('Invalid connection key');
  changeProfile(dir, key + '.json', expected, (target) =>
    rmSync(target, { force: true, maxRetries: process.platform === 'win32' ? 5 : 0, retryDelay: 20 }),
  );
}
