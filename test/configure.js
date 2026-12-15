import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Drive the same Pi UI dialogs used by the terminal, using its public RPC client protocol.
export async function configure(flags, options, peer, fixture) {
  const pi = spawn('pi', [...flags, '--mode', 'rpc'], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  const send = (data) => pi.stdin.write(JSON.stringify(data) + '\n');
  let stderr = '';
  pi.stderr.on('data', (s) => {
    stderr += s;
  });
  const timer = setTimeout(() => pi.kill(), 20000);
  try {
    send({ type: 'prompt', id: 'setup', message: '/remote-model' });
    for await (const line of createInterface({ input: pi.stdout })) {
      const m = JSON.parse(line);
      if (m.type === 'extension_ui_request') {
        const reply = { type: 'extension_ui_response', id: m.id };
        if (m.method === 'select') {
          if (m.title.startsWith('Select model')) {
            const pick = m.options.find((s) => s.includes('large'));
            assert.ok(pick, 'Expected remote model in picker: ' + JSON.stringify(m.options));
            send({ ...reply, value: pick });
          } else {
            const choice = m.options.find((s) => s.startsWith('Enter hostname') || s === 'Custom ACP agent');
            assert.ok(choice, 'Unexpected selection: ' + m.title);
            send({ ...reply, value: choice });
          }
        } else if (m.method === 'input') {
          const value = m.title.includes('destination')
            ? peer.host
            : m.title.includes('executable')
              ? 'node'
              : JSON.stringify([fixture]);
          send({ ...reply, value });
        } else if (m.method === 'confirm') send({ ...reply, confirmed: true });
        else if (m.method === 'notify') {
          assert.notEqual(m.notifyType, 'error', m.message);
          if (m.message.startsWith('Connected to ') || m.message.startsWith('Selected '))
            send({ type: 'get_available_models', id: 'models' });
        }
      } else if (m.type === 'response' && m.id === 'models') {
        assert.ok(
          m.data.models.some((model) => model.provider === 'acp' && model.id.startsWith('large ') && model.name === 'Large'),
        );
        return;
      } else if (m.type === 'response' && !m.success) throw new Error(m.error);
    }
    throw new Error('Pi closed before the configuration dialog completed. ' + stderr);
  } finally {
    clearTimeout(timer);
    pi.stdin.end();
    pi.kill();
  }
}
