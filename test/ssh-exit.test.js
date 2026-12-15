import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Connection } from '../lib/connection.js';

for (const scenario of ['failure', 'completed', 'early-eof', 'completed-then-eof']) {
  test(
    'SSH exit with inherited pipes and a ' + scenario + ' frame sequence',
    {
      skip: process.platform === 'win32',
      timeout: 8000,
    },
    async (t) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'pi-ssh-exit-'));
      const pidFile = path.join(dir, 'holder.pid');
      const originalPath = process.env.PATH;
      t.after(async () => {
        process.env.PATH = originalPath;
        try {
          const pid = Number(await readFile(pidFile, 'utf8'));
          process.kill(pid, 'SIGTERM');
        } catch (error) {
          if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
      await writeFile(
        path.join(dir, 'ssh'),
        `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const send = (frame, done) => process.stdout.write(JSON.stringify(frame) + '\\n', done);
let boot = true;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (boot) {
    boot = false;
    return send({ type: 'boot' });
  }
  if (JSON.parse(line).type === 'open') {
    return send({ type: 'ready', hostname: 'peer', models: [{ id: 'a', name: 'A' }] });
  }
  const scenario = ${JSON.stringify(scenario)};
  if (scenario.endsWith('eof')) {
    if (scenario === 'completed-then-eof') send({ type: 'done', reason: 'end_turn' });
    process.stdout.end(() => {
      try { require('node:fs').closeSync(1); } catch (e) { if (e.code !== 'EBADF') throw e; }
    });
    setTimeout(() => process.exit(9), 10000);
    return;
  }
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
  holder.unref();
  if (${JSON.stringify(scenario)} === 'failure') process.exit(255);
  send({ type: 'text', text: 'x'.repeat(128 * 1024) });
  send({ type: 'done', reason: 'end_turn' }, () => process.exit(0));
});
`,
        { mode: 0o755 },
      );
      process.env.PATH = dir + path.delimiter + originalPath;
      const conn = new Connection({ host: 'isolated', driver: 'acp', command: 'node', args: [] }, []);
      t.after(() => conn.close());
      await conn.ready();
      conn.send({ type: 'prompt' });
      if (scenario.endsWith('eof')) {
        if (scenario === 'completed-then-eof') assert.equal((await conn.next()).type, 'done');
        await assert.rejects(conn.next(), /SSH protocol output closed/);
        return;
      }
      if (scenario === 'completed') {
        assert.equal((await conn.next()).text.length, 128 * 1024);
        assert.deepEqual(await conn.next(), { type: 'done', reason: 'end_turn' });
      }
      await assert.rejects(conn.next(), scenario === 'failure' ? /ended \(255\)/ : /ended \(0\)/);
      process.kill(Number(await readFile(pidFile, 'utf8')), 0);
    },
  );
}
