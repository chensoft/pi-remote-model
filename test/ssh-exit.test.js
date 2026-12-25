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
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const send = (frame, done) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\\n', done);
const rIdx = process.argv.indexOf('-R');
if (rIdx >= 0 && process.argv[rIdx + 1]) {
  const p = process.argv[rIdx + 1].split(':').pop();
  process.stderr.write('Allocated port ' + p + ' for remote forward to 127.0.0.1:' + p + '\\n');
}
process.stdout.write('__PI_REMOTE_META__ ' + b64('peer') + ' ' + b64('/tmp/r') + ' ' + b64('/tmp/r') + ' \\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
  }
  if (m.method === 'session/new') {
    return send({ id: m.id, result: { sessionId: 's1', models: { currentModelId: 'a', availableModels: [{ modelId: 'a', name: 'A' }] } } });
  }
  if (m.method !== 'session/prompt') return;
  const scenario = ${JSON.stringify(scenario)};
  if (scenario.endsWith('eof')) {
    if (scenario === 'completed-then-eof') send({ id: m.id, result: { stopReason: 'end_turn' } });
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
  if (scenario === 'failure') process.exit(255);
  send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x'.repeat(128 * 1024) } } } });
  send({ id: m.id, result: { stopReason: 'end_turn' } }, () => process.exit(0));
});
`,
        { mode: 0o755 },
      );
      process.env.PATH = dir + path.delimiter + originalPath;
      const conn = new Connection({ host: 'isolated', driver: 'acp', command: 'node', args: [] }, []);
      t.after(() => conn.close());
      await conn.ready();
      conn.send({ type: 'prompt', model: 'a', prompt: [{ type: 'text', text: 'hi' }] });
      if (scenario.endsWith('eof')) {
        if (scenario === 'completed-then-eof') assert.equal((await conn.next()).type, 'done');
        await assert.rejects(conn.next(), /(?:ACP|SSH) protocol output closed/);
        return;
      }
      if (scenario === 'completed') {
        assert.equal((await conn.next()).text.length, 128 * 1024);
        assert.equal((await conn.next()).type, 'done');
      }
      await assert.rejects(conn.next(), scenario === 'failure' ? /ended \(255\)/ : /(?:exited|ended) \(0\)/);
      process.kill(Number(await readFile(pidFile, 'utf8')), 0);
    },
  );
}
