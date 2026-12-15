import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';

const peer = fileURLToPath(new URL('../lib/peer.cjs', import.meta.url));
const fixture = fileURLToPath(new URL('./model-selection-agent.cjs', import.meta.url));

async function openPeer(t, scenario, expected = ['small', 'large'], profile = {}, discoverCapabilities = false) {
  const child = spawn(process.execPath, [peer], { stdio: ['pipe', 'pipe', 'inherit'] });
  const done = new Promise((resolve) => child.once('close', resolve));
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill(), 10000);
  t.after(async () => {
    clearTimeout(timer);
    child.stdin.end();
    await done;
  });
  const next = async () => {
    const line = await reader.next();
    assert.equal(line.done, false, 'Expected another frame from the peer');
    return JSON.parse(line.value);
  };
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  assert.equal((await next()).type, 'boot');
  send({
    type: 'open',
    tools: [],
    discoverCapabilities,
    profile: { driver: 'acp', command: process.execPath, args: [fixture, scenario], ...profile },
  });
  const ready = await next();
  assert.equal(ready.type, 'ready');
  assert.deepEqual(
    ready.models.map((model) => model.id),
    expected,
  );
  return {
    next,
    ready,
    prompt(model = 'large', thinking) {
      send({ type: 'prompt', model, thinking, prompt: [{ type: 'text', text: 'Which model?' }] });
    },
  };
}

describe('model selection', { concurrency: 6 }, () => {
test('returning to a model with a changed context size invalidates its old usage window', async (t) => {
  const peer = await openPeer(t, 'window-on-return');
  for (const expected of [48000, 65536]) {
    peer.prompt();
    assert.deepEqual(await peer.next(), { type: 'text', text: 'large' });
    if (expected === 48000) assert.equal((await peer.next()).type, 'usage_update');
    assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn', contextWindow: expected });
  }
});

test('an effort change that withdraws the selected model stops generation', async (t) => {
  const peer = await openPeer(t, 'effort-removes-model');
  peer.prompt('large', 'low');
  const error = await peer.next();
  assert.equal(error.type, 'error');
  assert.match(error.message, /Requested model "large".*no selected model/);
});

test('discovery waits for a later model to publish its own window', async (t) => {
  const { ready } = await openPeer(t, 'delayed-second-window', undefined, {}, true);
  assert.deepEqual(ready.models.map((model) => model.contextWindow), [32768, 96000]);
});

for (const scenario of ['early-usage', 'delayed-usage', 'early-window-switch']) {
  test('initial discovery assigns the reported window only to the active model: ' + scenario, async (t) => {
    const { ready } = await openPeer(t, scenario, undefined, {}, true);
    assert.deepEqual(ready.models.map((model) => model.contextWindow), [48000, undefined]);
  });
}

for (const scenario of ['rejected-selection', 'delayed-conflict', 'ack-then-fallback', 'mid-turn-fallback']) {
  test('a remote model mismatch is surfaced before accepting output: ' + scenario, async (t) => {
    const peer = await openPeer(t, scenario);
    peer.prompt();
    const error = await peer.next();
    assert.equal(error.type, 'error');
    assert.match(error.message, /requested model "large".*reports "small"/i);
  });
}

for (const scenario of [
  'unconfirmed',
  'foreign-confirmation',
  'stalled-selection',
  'stalled-legacy',
  'late-confirmation',
]) {
  test('selection expires without confirmation from this session: ' + scenario, async (t) => {
    const peer = await openPeer(t, scenario);
    peer.prompt();
    const error = await peer.next();
    assert.equal(error.type, 'error');
    assert.match(error.message, /did not confirm requested model "large"/);
  });
}

for (const scenario of [
  'idle-fallback',
  'late-selector',
  'early-selector',
  'early-response-supersedes',
  'early-legacy-supersedes',
  'delayed-selector',
  'empty-then-populated',
  'empty-update-then-populated',
  'notification-only',
  'delayed-confirmation',
  'speed-selector-first',
  'uncategorized-selector-first',
  'id-only-model',
  'legacy',
  'unrelated-session',
]) {
  test('two prompts run on the requested model: ' + scenario, async (t) => {
    const peer = await openPeer(t, scenario);
    for (let round = 0; round < 2; round++) {
      peer.prompt();
      assert.deepEqual(await peer.next(), { type: 'text', text: 'large' });
      assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn' });
    }
  });
}

for (const scenario of ['early-foreign-only', 'early-response-clears']) {
  test('an early snapshot cannot introduce a stale model: ' + scenario, async (t) => {
    const peer = await openPeer(t, scenario, ['default']);
    assert.equal(peer.ready.agentDefault, true);
    peer.prompt('default');
    assert.deepEqual(await peer.next(), { type: 'text', text: 'small' });
    assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn' });
  });
}

test('a speed selector with the model ID leaves the agent on its default model', async (t) => {
  const peer = await openPeer(t, 'speed-only', ['default']);
  assert.equal(peer.ready.agentDefault, true);
  peer.prompt('default');
  assert.deepEqual(await peer.next(), { type: 'text', text: 'small' });
  assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn' });
});

test('a cached concrete model waits for a selector that arrives after discovery', async (t) => {
  const peer = await openPeer(t, 'slow-selector', ['default'], { agentDefault: false });
  peer.prompt();
  assert.deepEqual(await peer.next(), { type: 'text', text: 'large' });
  assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn' });
});

test('a later prompt on the same peer gets a fresh catalog deadline', async (t) => {
  const peer = await openPeer(t, 'later-prompt-catalog', ['small']);
  for (const model of ['small', 'large']) {
    peer.prompt(model);
    assert.deepEqual(await peer.next(), { type: 'text', text: model });
    assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn' });
  }
});

test('a withdrawn model eventually reports that the connection needs refreshing', async (t) => {
  const peer = await openPeer(t, 'partial-selector', ['small']);
  peer.prompt('retired');
  const error = await peer.next();
  assert.equal(error.type, 'error');
  assert.match(error.message, /Model no longer available; refresh the connection/);
});

test('a saved default follows the session default across discovery timings', async (t) => {
  const probe = await openPeer(t, 'selector-on-prompt', ['default']);
  const { agentDefault, models } = probe.ready;
  assert.equal(agentDefault, true);
  const live = await openPeer(t, 'literal-default', ['small', 'default'], { models, agentDefault });
  live.prompt('default');
  assert.deepEqual(await live.next(), { type: 'text', text: 'small' });
  assert.deepEqual(await live.next(), { type: 'done', reason: 'end_turn' });
});

test('a concrete model named default selects the literal ID', async (t) => {
  const peer = await openPeer(t, 'literal-default', ['small', 'default']);
  assert.equal(peer.ready.agentDefault, false);
  peer.prompt('default');
  assert.deepEqual(await peer.next(), { type: 'text', text: 'default' });
  assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn' });
});

test('an unmarked default accepts a selector first sent during its turn and remains usable', async (t) => {
  const peer = await openPeer(t, 'selector-on-prompt', ['default'], {
    models: [{ id: 'default', name: 'Default' }],
  });
  for (let round = 0; round < 2; round++) {
    peer.prompt('default');
    assert.deepEqual(await peer.next(), { type: 'text', text: 'small' });
    assert.deepEqual(await peer.next(), { type: 'done', reason: 'end_turn' });
  }
});

test('a default turn detects a change after learning its concrete model', async (t) => {
  const peer = await openPeer(t, 'fallback-after-first-selector', ['default']);
  peer.prompt('default');
  const error = await peer.next();
  assert.equal(error.type, 'error');
  assert.match(error.message, /requested model "small".*reports "large"/i);
});
});
