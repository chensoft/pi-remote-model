import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { profileKey, profilesIn, removeProfile, saveProfile } from '../lib/profiles.js';

test('a profile writer can retry after a competing lock owner is killed', { timeout: 10000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-profile-lock-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const peer = {
    host: 'peer',
    driver: 'agy',
    command: 'agy',
    args: [],
    hostname: 'peer',
    models: [{ id: 'large', name: 'Large' }],
  };
  saveProfile(dir, peer);
  const revisions = new Map();
  profilesIn(dir, undefined, revisions);
  const before = revisions.get(profileKey(peer) + '.json');

  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const lock = new DatabaseSync(process.argv[1]);
    lock.exec('BEGIN IMMEDIATE');
    process.on('message', () => {});
    process.send('locked');
  `;
  const holder = spawn(
    process.execPath,
    ['--input-type=module', '-e', script, join(dir, '.profile-lock.sqlite')],
    {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );
  const stopped = once(holder, 'close');
  const updated = { ...peer, hostname: 'updated' };
  try {
    assert.deepEqual(await once(holder, 'message'), ['locked', undefined]);
    assert.throws(() => saveProfile(dir, updated, before), /database is locked/i);
    assert.deepEqual(profilesIn(dir), [peer]);
  } finally {
    holder.kill('SIGKILL');
    await stopped;
  }
  saveProfile(dir, updated, before);
  assert.throws(() => removeProfile(dir, peer, before), /connection changed/i);
  assert.deepEqual(profilesIn(dir), [updated]);
});
