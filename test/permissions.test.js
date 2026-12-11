import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('permissions use the current prompt’s tool identity across ACP updates', async (t) => {
  const peer = fileURLToPath(new URL('../lib/peer.cjs', import.meta.url));
  const agent = fileURLToPath(new URL('./permission-agent.cjs', import.meta.url));
  const child = spawn(process.execPath, [peer], { stdio: ['pipe', 'pipe', 'inherit'] });
  const done = new Promise((resolve) => child.once('close', resolve));
  const timer = setTimeout(() => child.kill(), 10000);
  t.after(async () => {
    clearTimeout(timer);
    child.stdin.end();
    await done;
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  assert.equal((await next()).type, 'boot');
  send({
    type: 'open',
    profile: { driver: 'acp', command: process.execPath, args: [agent] },
    tools: [{ name: 'read' }, { name: 'write' }],
  });
  assert.equal((await next()).type, 'ready');

  const update = (sessionUpdate, toolCallId, fields, sessionId = 'test') => ({
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate, toolCallId, ...fields } },
  });
  const create = (id, fields, session) => update('tool_call', id, { title: 'Read file', ...fields }, session);
  const patch = (id, fields) => update('tool_call_update', id, fields);
  const allow = { outcome: 'selected', optionId: 'once' };
  const cancel = { outcome: 'cancelled' };
  let rpcId = 0;
  const expected = [];
  const request = (toolCallId, outcome, fields, sessionId = 'test') => {
    expected.push([toolCallId, outcome]);
    return {
      method: 'session/request_permission',
      id: ++rpcId,
      params: {
        sessionId,
        toolCall: { toolCallId, ...fields },
        options: [{ kind: 'allow_once', name: 'Allow once', optionId: 'once' }],
      },
    };
  };
  const turn = async (...frames) => {
    send({ type: 'prompt', model: 'model', prompt: [{ type: 'text', text: JSON.stringify(frames) }] });
    for (const [id, outcome] of expected.splice(0)) {
      let frame = await next();
      while (frame.type === 'tool_update') frame = await next();
      assert.equal(frame.type, 'text', id);
      assert.deepEqual(JSON.parse(frame.text), outcome, id);
    }
    assert.equal((await next()).type, 'done');
  };
  const name = 'mcp__pi_workspace__read';
  const rawInput = { ServerName: 'pi_workspace', ToolName: 'read' };
  // codex-acp reports the MCP route at tool creation, then asks permission by ID.
  const codexCall = {
    _meta: { is_mcp_tool_call: true },
    kind: 'execute',
    status: 'in_progress',
    rawInput: { server: 'pi_workspace', tool: 'read', arguments: { path: 'marker.txt' } },
  };
  const codexApproval = (id, outcome) => {
    const frame = request(id, outcome, { kind: 'execute', status: 'pending' });
    frame.params._meta = { is_mcp_tool_approval: true };
    return frame;
  };
  await turn(
    create('codex', codexCall),
    codexApproval('codex', allow),
    request('codex', cancel),
    patch('codex', { rawInput: { ...codexCall.rawInput, server: 'other' } }),
    codexApproval('codex', cancel),
    create('unmarked', { rawInput: codexCall.rawInput }),
    codexApproval('unmarked', cancel),
    create('mixed', { ...codexCall, rawInput: { ...codexCall.rawInput, ...rawInput, ToolName: 'write' } }),
    codexApproval('mixed', cancel),
    create('read', { name }),
    patch('read', { status: 'pending', name: null, title: 'Reading marker.txt' }),
    request('read', allow),
    request('unknown', cancel),
    create('foreign', { name }, 'other'),
    request('foreign', cancel),
    request('read', cancel, { name: 'native' }, 'other'),
    request('read', allow),
    patch('read', { name: 'native' }),
    request('read', cancel),
    request('read', cancel, { rawInput }),
    create('wrapped', { name: 'call_mcp_tool', rawInput }),
    request('wrapped', allow, { rawInput: null }),
    patch('wrapped', { rawInput: { ToolName: 'write' } }),
    request('wrapped', cancel),
    request('raw', allow, { rawInput }),
    request('raw', cancel, { rawInput: {} }),
    request('disagree', cancel, { name, rawInput: { ...rawInput, ToolName: 'write' } }),
    create('title-only', { title: name }),
    request('title-only', cancel),
    create('reused', { name }),
    create('reused', {}),
    request('reused', cancel),
    create('finished', { name }),
    patch('finished', { status: 'completed' }),
    request('finished', cancel),
    request('next', allow, { name: 'mcp_pi_workspace_read' }),
  );
  await turn(request('next', cancel));
});
