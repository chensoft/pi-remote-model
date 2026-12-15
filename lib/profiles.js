import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { checkCatalog, checkProfile } from './connection.js';

export const profileKey = (p) =>
  createHash('sha256')
    .update(JSON.stringify([p.host, p.driver, p.command, p.args]))
    .digest('hex')
    .slice(0, 16);

function formatRevision(stat) {
  return stat ? [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join('/') : null;
}

function revision(file) {
  return formatRevision(statSync(file, { bigint: true, throwIfNoEntry: false }));
}

function readProfileFile(file, name, revisions) {
  const fd = openSync(file, 'r');
  try {
    if (revisions) revisions.set(name, formatRevision(fstatSync(fd, { bigint: true })));
    const profile = JSON.parse(readFileSync(fd, 'utf8'));
    checkProfile(profile);
    checkCatalog(profile);
    if (name !== profileKey(profile) + '.json') throw new Error('Invalid connection filename');
    return profile;
  } finally {
    closeSync(fd);
  }
}

export function readProfile(dir, key, revisions) {
  if (!/^[a-f0-9]{16}$/.test(key)) throw new Error('Invalid connection key');
  const name = key + '.json';
  try {
    return readProfileFile(join(dir, name), name, revisions);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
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
      profiles.push(readProfileFile(join(dir, name), name, revisions));
    } catch (error) {
      if (error.code !== 'ENOENT') onInvalid?.(name);
    }
  }
  return profiles;
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
}

function allocateInDb(db, key, base, suffix, isReserved, previousNames) {
  const prefix = 'alias:' + key + ':';
  // Optimistic read-first path avoids acquiring an exclusive write lock on cache hits.
  try {
    if (previousNames) {
      const rows = db.prepare('SELECT key, name FROM connection_names WHERE key = ? OR key GLOB ?').all(key, prefix + '*');
      const saved = rows.find((row) => row.key === key);
      if (saved && !isReserved(saved.name)) {
        for (const row of rows) {
          if (row.key !== key) previousNames.add(row.name);
        }
        return saved.name;
      }
    } else {
      const saved = db.prepare('SELECT name FROM connection_names WHERE key = ?').get(key);
      if (saved) return saved.name;
    }
  } catch {
    // Table may not exist yet; fall through to the write transaction.
  }

  db.exec('BEGIN IMMEDIATE');
  let committed = false;
  try {
    db.exec('CREATE TABLE IF NOT EXISTS connection_names (key TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
    const saved = db.prepare('SELECT name FROM connection_names WHERE key = ?').get(key);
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
    committed = true;
    return name;
  } finally {
    if (!committed) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if SQLite already rolled back the transaction.
      }
    }
  }
}

function openNameDb(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  return new DatabaseSync(join(dir, '.profile-lock.sqlite'), { timeout: 500 });
}

export function connectionName(dir, profile, isReserved, db) {
  const base = slug(profile.hostname) || 'peer';
  const suffix = slug(profile.host.split('@')[0]) || profile.driver;
  if (db) return allocateInDb(db, profileKey(profile), base, suffix, isReserved);
  const owned = openNameDb(dir);
  try {
    return allocateInDb(owned, profileKey(profile), base, suffix, isReserved);
  } finally {
    owned.close();
  }
}

// Driver providers and the old connection-provider aliases share Pi's provider namespace.
export function driverName(dir, driver, isReserved, previousNames = new Set(), db) {
  if (db) return allocateInDb(db, 'driver:' + driver, driver, 'remote', isReserved, previousNames);
  const owned = openNameDb(dir);
  try {
    return allocateInDb(owned, 'driver:' + driver, driver, 'remote', isReserved, previousNames);
  } finally {
    owned.close();
  }
}

export function withNameDb(dir, fn) {
  const db = openNameDb(dir);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function hasProfileFiles(dir) {
  try {
    return readdirSync(dir).some((n) => /^[a-f0-9]{16}\.json$/.test(n));
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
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
    try {
      lock.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if no transaction is active.
    }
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
