import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const peer = fileURLToPath(new URL('../lib/peer.cjs', import.meta.url));
const agentCode = `
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'initialize') {
      send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    } else if (m.method === 'session/new') {
      send({ id: m.id, result: { sessionId: 'test' } });
    } else if (m.method === 'session/prompt') {
      const background = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
      fs.writeFileSync(process.argv[1], JSON.stringify({ agent: process.pid, child: background.pid,
        cwd: process.cwd(), args: process.argv.slice(2) }));
      console.error('Diagnostic from the ACP agent.');
      if (m.params.prompt[0].text === 'exit') process.exit(7);
      send({ method: 'session/update', params: { sessionId: 'test',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started' } } } });
    }
  });
`;

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
};

for (const scenario of ['exit', 'disconnect', 'helper termination']) {
  test(
    'Windows terminates descendants on ACP ' + scenario,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-job-test-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const record = path.join(dir, 'processes.json');
      const args = ['two words', '', 'a"b', 'quoted\\"value', 'tail\\', 'price \u20ac'];
      const host = spawn(process.execPath, [peer], { stdio: ['pipe', 'pipe', 'pipe'] });
      const done = once(host, 'exit');
      const timeout = setTimeout(() => host.kill(), 20000);
      t.after(() => {
        clearTimeout(timeout);
        host.stdin.end();
      });
      let diagnostic = '';
      host.stderr.on('data', (chunk) => {
        diagnostic += chunk;
      });
      const frames = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
      const next = async () => {
        const frame = await frames.next();
        assert.equal(frame.done, false, diagnostic);
        return JSON.parse(frame.value);
      };
      const send = (frame) => host.stdin.write(JSON.stringify(frame) + '\n');
      assert.equal((await next()).type, 'boot');
      send({
        type: 'open',
        tools: [],
        profile: { driver: 'acp', command: process.execPath, args: ['-e', agentCode, '--', record, ...args] },
      });
      const ready = await next();
      assert.equal(ready.type, 'ready', JSON.stringify(ready) + diagnostic);
      send({ type: 'prompt', model: 'default', prompt: [{ type: 'text', text: scenario }] });
      if (scenario === 'exit') assert.match((await next()).message, /Agent exited \(7\)/);
      else {
        assert.equal((await next()).text, 'Started');
        if (scenario === 'disconnect') host.stdin.end();
        else host.kill();
      }
      const [status] = await done;
      if (scenario === 'disconnect') assert.equal(status, 0, diagnostic);
      const state = JSON.parse(await readFile(record, 'utf8'));
      assert.deepEqual(state.args, args);
      assert.match(diagnostic, /Diagnostic from the ACP agent/);
      for (let i = 0; i < 100 && (isAlive(state.agent) || isAlive(state.child)); i++) await delay(20);
      assert.equal(isAlive(state.agent), false);
      assert.equal(isAlive(state.child), false);
      if (scenario === 'helper termination') await rm(state.cwd, { recursive: true, force: true });
      else await assert.rejects(access(state.cwd), { code: 'ENOENT' });
    },
  );
}
