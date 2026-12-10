import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test(
  'disconnect removes read-only scratch directories and preserves linked directories',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pi-scratch-test-'));
    const external = path.join(dir, 'external');
    const temp = path.join(dir, 'temp');
    await mkdir(external);
    await mkdir(temp);
    let scratch;
    t.after(async () => {
      await chmod(external, 0o700);
      if (scratch && (await readdir(temp)).length) {
        await chmod(scratch, 0o700);
        await chmod(path.join(scratch, 'cache'), 0o700).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      await rm(dir, { recursive: true, force: true });
    });
    const peer = fileURLToPath(new URL('../lib/peer.cjs', import.meta.url));
    const fixture = fileURLToPath(new URL('./fixture-agent.cjs', import.meta.url));
    const child = spawn(process.execPath, [peer], {
      env: { ...process.env, TMPDIR: temp },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const done = once(child, 'close');
    const timeout = setTimeout(() => child.kill(), 10000);
    t.after(async () => {
      child.stdin.end();
      await done;
      clearTimeout(timeout);
    });
    const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    assert.equal(JSON.parse((await frames.next()).value).type, 'boot');
    const profile = { driver: 'acp', command: process.execPath, args: [fixture] };
    child.stdin.write(JSON.stringify({ type: 'open', profile, tools: [] }) + '\n');
    assert.equal(JSON.parse((await frames.next()).value).type, 'ready');
    const entries = await readdir(temp);
    assert.equal(entries.length, 1);
    scratch = path.join(temp, entries[0]);
    const cache = path.join(scratch, 'cache');
    await writeFile(path.join(external, 'keep'), 'original');
    await chmod(external, 0o500);
    await mkdir(cache);
    await writeFile(path.join(cache, 'data'), 'cached');
    await symlink(external, path.join(cache, 'link'));
    await chmod(cache, 0o500);
    await chmod(scratch, 0o500);
    child.stdin.end();
    assert.deepEqual(await done, [0, null]);
    assert.deepEqual(await readdir(temp), []);
    assert.equal((await stat(external)).mode & 0o777, 0o500);
    assert.equal(await readFile(path.join(external, 'keep'), 'utf8'), 'original');
  },
);
