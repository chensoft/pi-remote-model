import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { connectionName, profileKey, saveProfile, profilesIn } from '../lib/profiles.js';

import { Connection } from '../lib/connection.js';

const project = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('./fixture-agent.cjs', import.meta.url));
const peer = {
  host: 'peer',
  driver: 'acp',
  command: 'node',
  args: [fixture],
  hostname: hostname(),
  models: [{ id: 'large', name: 'Large' }],
};
const posix = { skip: process.platform === 'win32' };

async function setup(t, driver = 'acp') {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-bridge-regression-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const piDir = path.join(root, 'pi');
  const peers = path.join(piDir, 'remote-model', 'peers');
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  await writeFile(
    path.join(bin, 'ssh'),
    '#!/bin/sh\nfor arg do command=$arg; done\nexec sh -c "$command"\n',
    { mode: 0o755 },
  );
  await writeFile(path.join(bin, 'agy'), '#!/usr/bin/env node\nrequire(' + JSON.stringify(fixture) + ');\n', {
    mode: 0o755,
  });
  saveProfile(peers, driver === 'agy' ? { ...peer, driver, command: 'agy', args: [] } : peer);
  return {
    root,
    peers,
    driver,
    env: {
      ...process.env,
      PATH: bin + path.delimiter + process.env.PATH,
      PI_CODING_AGENT_DIR: piDir,
      REMOTE_MODEL_TEST_DIR: root,
    },
  };
}

// Exercise actual Pi extension notifications, tool approvals and steering delivery.
async function rpc(setup, initial, handle) {
  const child = spawn(
    'pi',
    [
      '-ne',
      ...(setup.policy ? ['-e', setup.policy] : []),
      '-e',
      project,
      ...(setup.extension ? ['-e', setup.extension] : []),
      ...(setup.sessionFile ? ['--session', setup.sessionFile] : ['--no-session']),
      '--no-skills',
      ...(setup.tools ? ['--tools', setup.tools] : []),
      ...(setup.thinking ? ['--thinking', setup.thinking] : []),
      ...(setup.provider ? ['--provider', setup.provider] : []),
      ...(setup.models ? ['--models', setup.models] : []),
      ...(setup.model === null ? [] : ['--model', setup.model ?? setup.driver + '/large ' + hostname()]),
      '--mode',
      'rpc',
    ],
    { cwd: setup.root, env: setup.env, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const done = new Promise((resolve) => child.once('close', resolve));
  const timer = setTimeout(() => child.kill(), 15000);
  let stderr = '';
  child.stderr.on('data', (s) => {
    stderr += s;
  });
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  try {
    send(initial);
    for await (const line of createInterface({ input: child.stdout })) {
      const frame = JSON.parse(line);
      if (frame.type === 'response' && !frame.success) throw new Error(frame.error);
      const result = await handle(frame, send);
      if (result !== undefined) return result;
    }
    throw new Error('Pi exited before expected response. ' + stderr);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
    await done;
  }
}
function runPrompt(setup, message, handle) {
  return rpc(setup, { type: 'prompt', message }, async (frame, send) => {
    await handle?.(frame, send);
    if (frame.type === 'agent_end') return frame.messages.filter((m) => m.role === 'assistant');
  });
}

test('legacy selections resolve to distinct short connection names across restarts', posix, async (t) => {
  const config = await setup(t);
  const dev = { ...peer, host: 'dev@box', hostname: 'box', args: ['--profile', 'standard'] };
  const prod = { ...dev, host: 'prod@box' };
  const alt = { ...dev, args: ['--profile', 'alternate'] };
  for (const p of [dev, prod, alt]) saveProfile(config.peers, p);
  config.model = 'remote-' + profileKey(prod) + '/box/large';
  let selected;
  for (let i = 0; i < 2; i++) {
    await rpc(config, { type: 'get_available_models' }, (frame, send) => {
      if (frame.type !== 'response') return;
      if (frame.command === 'get_available_models') {
        const models = frame.data.models.filter((m) => m.provider === 'acp' && m.id.startsWith('large box'));
        assert.equal(new Set(models.map((m) => m.id)).size, 3);
        assert.ok(models.every((m) => !m.label));
        assert.ok(!frame.data.models.some((m) => m.provider.startsWith('remote-')));
        send({ type: 'get_state' });
      } else if (frame.command === 'get_state') {
        const expected = connectionName(config.peers, prod, () => false);
        assert.equal(frame.data.model.provider, 'acp');
        assert.equal(frame.data.model.id, 'large ' + expected);
        if (selected) assert.equal(expected, selected);
        selected = expected;
        return true;
      }
    });
    config.model = selected + '/large';
  }
});

test('legacy peer names preserve other extensions’ providers and exact model selections', posix, async (t) => {
  const config = await setup(t);
  saveProfile(config.peers, { ...peer, hostname: 'fixture-local',
    models: [...peer.models, { id: 'reader', name: 'Reader' }] });
  const local = path.join(config.root, 'local.mjs');
  await writeFile(local, (await readFile(path.join(project, 'test', 'routing-extension.js'), 'utf8'))
    .replace("name: 'Reader'", "name: 'Large reader'"));
  for (const setup of [
    { ...config, policy: local, model: 'acp/large fixture-local' },
    { ...config, extension: local, model: 'fixture-local/reader' },
    { ...config, policy: local, model: 'reader', provider: 'fixture-local' },
    { ...config, policy: local, model: 'fixture-local/large' },
    { ...config, policy: local, model: 'large' },
    { ...config, extension: local, model: 'large', provider: 'fixture-local' },
  ]) {
    await rpc(setup, { type: 'get_available_models' }, (frame, send) => {
      if (frame.command === 'get_available_models') {
        const models = frame.data.models;
        assert.deepEqual(models.filter(m => m.provider === 'fixture-local').map(m => m.id), ['reader']);
        assert.ok(models.some(m => m.provider === 'acp' && m.id === 'large fixture-local'));
        send({ type: 'get_state' });
      } else if (frame.command === 'get_state') {
        const expected = setup.model.endsWith('reader') ? ['fixture-local', 'reader'] : ['acp', 'large fixture-local'];
        assert.deepEqual([frame.data.model.provider, frame.data.model.id], expected);
        return true;
      }
    });
  }
  for (const flags of [['--model', 'fixture-local/large'], ['--provider', 'fixture-local', '--model', 'large']]) {
    const listing = spawnSync('pi', ['-ne', '-e', project, '--list-models', ...flags],
      { cwd: config.root, env: config.env, encoding: 'utf8' });
    assert.equal(listing.status, 0, listing.stderr);
    assert.doesNotMatch(listing.stderr, /Error:|not found|Unknown provider/i);
    assert.match(listing.stdout, /^acp\s+large fixture-local/m);
    assert.doesNotMatch(listing.stdout, /^fixture-local\s|pi-remote-model-lookup-/m);
  }
  const gateway = path.join(config.root, 'gateway.mjs');
  await writeFile(gateway, (await readFile(local, 'utf8'))
    .replaceAll('fixture-local', 'gateway').replace("id: 'reader'", "id: 'fixture-local/large'"));
  for (const [provider, model] of [[undefined, 'fixture-local/large'], [undefined, ' fixture-local/large '],
      ['gateway', 'fixture-local/large']]) {
    const selection = await rpc({ ...config, extension: gateway, model, provider },
      { type: 'get_state' }, frame => frame.command === 'get_state' ? frame.data.model : undefined);
    assert.deepEqual([selection.provider, selection.id],
      provider ? ['gateway', 'fixture-local/large'] : ['acp', 'large fixture-local']);
  }
  const second = path.join(config.root, 'second-gateway.mjs');
  const providerOnly = (await readFile(gateway, 'utf8')).split('  pi.registerVirtualModel(')[0];
  await writeFile(second, providerOnly.replaceAll("'gateway'", "'other-gateway'") + '}\n');
  const gateways = { ...config, policy: second, extension: gateway };
  for (const choice of [{ provider: 'fixture-local', model: 'large' }, { model: 'acp/large fixture-local' }]) {
    const model = await rpc({ ...gateways, ...choice }, { type: 'get_state' },
      frame => frame.command === 'get_state' ? frame.data.model : undefined);
    assert.deepEqual([model.provider, model.id], ['acp', 'large fixture-local']);
  }
  await writeFile(second, providerOnly.replaceAll("'gateway'", "'other-gateway'")
    .replace("id: 'fixture-local/large'", "id: 'large'") + '}\n');
  await assert.rejects(rpc({ ...gateways, model: 'large' }, { type: 'get_state' },
    frame => frame.command === 'get_state' ? frame.data.model : undefined), /ambiguous across providers/i);
  saveProfile(config.peers, { ...peer, hostname: 'fixture-local',
    models: [...peer.models, { id: 'tools/gpt', name: 'Tools GPT' }] });
  saveProfile(config.peers, { ...peer, host: 'tools-peer', hostname: 'tools',
    models: [{ id: 'large fixture-local', name: 'Other model' }] });
  await writeFile(second, providerOnly.replaceAll("'gateway'", "'other-gateway'")
    .replace("id: 'fixture-local/large'", "id: 'tools/gpt'") + '}\n');
  for (const id of ['tools/gpt', 'large fixture-local']) {
    await assert.rejects(rpc({ ...gateways, model: id }, { type: 'get_state' },
      frame => frame.command === 'get_state' ? frame.data.model : undefined), /ambiguous across providers/i);
  }
  saveProfile(config.peers, { ...peer, hostname: 'fixture-local', models: [{ id: 'team/gpt', name: 'Team GPT' }] });
  await writeFile(second, providerOnly.replaceAll("'gateway'", "'fixture-local/team'")
    .replace("id: 'fixture-local/large'", "id: 'fixture-local/team/gpt'") + '}\n');
  const nested = await rpc({ ...config, extension: second, model: 'fixture-local/team/gpt' },
    { type: 'get_state' }, frame => frame.command === 'get_state' ? frame.data.model : undefined);
  assert.deepEqual([nested.provider, nested.id], ['fixture-local/team', 'fixture-local/team/gpt']);
  saveProfile(config.peers, { ...peer, host: 'other-peer', hostname: 'fixture-local',
    models: [{ id: 'large', name: 'Large' }] });
  await assert.rejects(rpc({ ...config, extension: gateway, model: 'fixture-local/large' },
    { type: 'get_state' }, frame => frame.command === 'get_state' ? frame.data.model : undefined),
    /ambiguous across providers/i);
});

function localProvider(provider, id, stream = '') {
  return `pi.registerProvider(${JSON.stringify(provider)}, {
    baseUrl: 'http://fixture.invalid', api: 'local', apiKey: 'test',
    ${stream}
    models: [${JSON.stringify({
      id, name: 'Existing', reasoning: false, input: ['text'], contextWindow: 65536, maxTokens: 8192,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
    })}],
  });`;
}

const stateOf = config => rpc(config, {type: 'get_state'}, frame =>
  frame.command === 'get_state' ? frame.data : undefined);

test('retired driver names still select the requested SSH model after restarts', posix, async t => {
  const config = await setup(t);
  saveProfile(config.peers, {...peer, hostname: 'box', models: [{id: 'small', name: 'Small'}, ...peer.models]});
  config.extension = path.join(config.root, 'existing.mjs');
  await writeFile(config.extension, `export default pi => { ${localProvider('acp', 'reader')} }`);
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
    JSON.stringify({defaultProvider: 'acp', defaultModel: 'large box'}));
  for (const flags of [{model: 'acp/large box'}, {model: 'acp/large box'},
      {provider: 'acp', model: 'large box'}, {model: null}]) {
    const {model} = await stateOf({...config, ...flags});
    assert.deepEqual([model.provider, model.id], ['acp-remote', 'large box']);
  }
});

test('a resumed SSH session keeps its transport after an exact provider collision', posix, async t => {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = '1';
  config.sessionFile = path.join(config.root, 'saved.jsonl');
  const thinking = {current: 'high', options: ['low', 'high', 'xhigh'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, hostname: 'box', models: [{...peer.models[0], thinking}]});
  const [first] = await runPrompt({...config, model: 'acp/large box:xhigh'}, 'Which effort?');
  assert.equal(first.api, 'pi-remote-model-acp');
  const entries = (await readFile(config.sessionFile, 'utf8')).trim().split('\n').map(JSON.parse);
  const change = entries.find(e => e.type === 'model_change');
  // Older versions recorded another selection of the same model during a catalog refresh.
  entries.push({...change, id: '00000001', parentId: entries.at(-1).id});
  const session = () => entries.map(e => JSON.stringify(e)).join('\n') + '\n';
  await writeFile(config.sessionFile, session());
  config.model = null;
  const extension = path.join(config.root, 'existing.mjs');
  await writeFile(extension, `export default pi => {
    ${localProvider('acp', 'large box')}
    ${localProvider('other', 'reader')}
  }`);
  const resume = {...config, extension};
  const {model, thinkingLevel} = await stateOf(resume);
  assert.deepEqual([model.api, thinkingLevel], ['pi-remote-model-acp-remote', 'xhigh']);
  const [continued] = await runPrompt(config, 'Which effort?');
  assert.equal(continued.api, model.api);
  assert.equal(textOf([continued]), 'xhigh');
  assert.equal((await stateOf({...resume, model: 'acp/large box'})).model.api, 'local');
  entries.push({...change, id: '00000002', parentId: entries.at(-1).id, provider: 'other', modelId: 'reader'});
  await writeFile(config.sessionFile, session());
  assert.equal((await stateOf(resume)).model.provider, 'other');
});

test('a newly installed virtual model cannot take over a saved SSH conversation', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'ssh.jsonl');
  const [first] = await runPrompt(config, 'Which model?');
  assert.equal(first.api, 'pi-remote-model-acp');
  config.extension = path.join(config.root, 'router.mjs');
  await writeFile(config.extension, `export default pi => {
    ${localProvider('other', 'reader')}
    pi.registerVirtualModel({
      provider: 'acp', id: ${JSON.stringify(first.model)}, name: 'Router',
      route: (_, ctx) => ({model: ctx.modelRegistry.find('other', 'reader'), thinkingLevel: 'off'}),
    });
  };`);
  const [resumed] = await runPrompt({...config, model: null}, 'Which model?');
  assert.equal(resumed.api, 'pi-remote-model-acp-remote');
  assert.equal(textOf([resumed]), 'Using model large');
  assert.equal((await stateOf(config)).model.api, 'pi-virtual');
});

for (const source of ['CLI', 'settings']) {
  test(`a missing virtual router selected through ${source} cannot fall through to its last SSH peer`, posix, async t => {
    const config = await setup(t);
    config.sessionFile = path.join(config.root, 'routed.jsonl');
    config.extension = path.join(project, 'test', 'routing-extension.js');
    config.env.FIXTURE_ROUTED = peer.hostname;
    config.model = source === 'CLI' ? 'fixture-router/auto' : null;
    if (!config.model) await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
      JSON.stringify({defaultProvider: 'fixture-router', defaultModel: 'auto'}));
    const [first] = await runPrompt(config, 'Which model?');
    assert.equal(first.api, 'pi-remote-model-acp');
    config.model = null;
    assert.equal((await stateOf({...config, extension: undefined})).model.id, 'choose-model');
    assert.equal((await stateOf(config)).model.api, 'pi-virtual');
  });
}

async function nativeSession(t) {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'native.jsonl');
  config.extension = path.join(config.root, 'native.mjs');
  const id = 'large ' + peer.hostname;
  const native = localProvider('acp', id, `
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const message = {role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: [{type: 'text', text: 'Local reply'}], stopReason: 'stop', timestamp: Date.now(),
        usage: {input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {...model.cost, total: 0}}};
      stream.push({type: 'done', reason: 'stop', message});
      stream.end();
      return stream;
    },`);
  await writeFile(config.extension, `import {createAssistantMessageEventStream} from '@earendil-works/pi-ai';
    export default pi => { ${native} }`);
  const [first] = await runPrompt(config, 'Local request');
  assert.equal(first.api, 'local');
  config.model = null;
  return config;
}

test('a missing native provider does not turn its saved conversation into an SSH session', posix, async t => {
  const config = await nativeSession(t);
  const id = 'large ' + peer.hostname;
  const original = await readFile(config.extension);
  await writeFile(config.extension, `export default pi => { ${localProvider('other', 'reader')} }`);
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
    JSON.stringify({defaultProvider: 'other', defaultModel: 'reader'}));
  assert.equal((await stateOf(config)).model.provider, 'other');
  // With only SSH available, require an explicit selection before sending history.
  delete config.extension;
  await rpc(config, {type: 'prompt', message: 'Private follow-up'}, frame => {
    assert.notEqual(frame.type, 'agent_start');
    if (frame.method === 'notify' && frame.message.includes('saved provider')) return true;
  });
  // A rejected print-mode request is recorded in the session. Retrying it
  // without selecting a model must still leave the conversation local.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = spawnSync('pi', ['-ne', '-e', project, '--session', config.sessionFile,
      '--no-skills', '-p', 'Which model?'], {cwd: config.root, env: config.env, encoding: 'utf8'});
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stderr, /saved provider is unavailable/);
    assert.doesNotMatch(result.stdout, /Using model/);
  }
  config.extension = path.join(config.root, 'returned.mjs');
  await writeFile(config.extension, original);
  const [returned] = await runPrompt(config, 'Resume locally');
  assert.equal(returned.api, 'local');
  delete config.extension;
  const [explicit] = await runPrompt({...config, model: 'acp-remote/' + id}, 'Which model?');
  assert.equal(explicit.api, 'pi-remote-model-acp-remote');
  assert.equal(textOf([explicit]), 'Using model large');
});

for (const source of ['same ID', 'default']) {
  test(`a virtual router with the ${source} cannot replace a missing native provider`, posix, async t => {
    const config = await nativeSession(t);
    const id = 'large ' + peer.hostname;
    const [provider, model] = source === 'same ID' ? ['acp', id] : ['fixture-router', 'auto'];
    config.extension = path.join(config.root, 'router.mjs');
    await writeFile(config.extension, `export default pi => pi.registerVirtualModel({
      provider: ${JSON.stringify(provider)}, id: ${JSON.stringify(model)}, name: 'Router',
      route: (_, ctx) => ({model: ctx.modelRegistry.find('acp-remote', ${JSON.stringify(id)}), thinkingLevel: 'off'}),
    });`);
    if (source === 'default') await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
      JSON.stringify({defaultProvider: provider, defaultModel: model}));
    assert.equal((await stateOf(config)).model.id, 'choose-model');
    assert.equal((await stateOf({...config, model: provider + '/' + model})).model.api, 'pi-virtual');
    assert.equal((await stateOf(config)).model.api, 'pi-virtual');
  });
}

test('a missing native choice without a reply cannot fall back to SSH', posix, async t => {
  const config = await nativeSession(t);
  await writeFile(config.extension, `export default pi => { ${localProvider('other', 'reader')} }`);
  assert.equal((await stateOf({...config, model: 'other/reader'})).model.provider, 'other');
  delete config.extension;
  const saved = await readFile(config.sessionFile, 'utf8');
  assert.equal((await stateOf(config)).model.id, 'choose-model');
  // Simulate a selection made before transport metadata was recorded.
  await writeFile(config.sessionFile, saved.replaceAll('remote-model-selection', 'ignored-selection'));
  assert.equal((await stateOf(config)).model.id, 'choose-model');
});

test('selecting the only real model after a catalog refresh allows an explicit SSH switch', posix, async t => {
  const config = await nativeSession(t);
  delete config.extension;
  const {model} = await manage(config, refresh);
  assert.equal(model.api, 'pi-virtual');
  // A copied session can contain a placeholder from a different installation.
  const saved = await readFile(config.sessionFile, 'utf8');
  await writeFile(config.sessionFile, saved.replaceAll(model.provider, 'ssh-0123456789abcdef/unavailable'));
  // Reopening the branch must still require selection after the refresh.
  await rpc(config, {type: 'prompt', message: 'Private follow-up'}, (frame, send) => {
    if (frame.method === 'notify' && frame.message.includes('saved provider')) {
      send({type: 'set_model', provider: 'acp-remote', modelId: 'large ' + peer.hostname});
    }
    if (frame.command === 'set_model') send({type: 'prompt', message: 'Which model?'});
    if (frame.type === 'agent_end') {
      assert.equal(textOf([frame.messages.at(-1)]), 'Using model large');
      return true;
    }
  });
});

for (const via of ['CLI', 'RPC']) {
  test(`a same-ID native switch via ${via} survives restart before the next reply`, posix, async t => {
    const config = await setup(t);
    config.sessionFile = path.join(config.root, 'saved.jsonl');
    const [first] = await runPrompt(config, 'Which model?');
    config.model = null;
    config.extension = path.join(config.root, 'native.mjs');
    await writeFile(config.extension, `export default pi => { ${localProvider('acp', first.model)} }`);
    const selected = via === 'CLI'
      ? (await stateOf({...config, model: 'acp/' + first.model})).model
      : await rpc(config, {type: 'set_model', provider: 'acp', modelId: first.model},
          frame => frame.command === 'set_model' ? frame.data : undefined);
    assert.equal(selected.api, 'local');
    assert.equal((await stateOf(config)).model.api, 'local');
    delete config.extension;
    assert.equal((await stateOf(config)).model.id, 'choose-model');
  });
}

test('two successive driver collisions preserve an SSH selection without an intervening reply', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'saved.jsonl');
  const [first] = await runPrompt(config, 'Which model?');
  config.model = null;
  config.extension = path.join(config.root, 'native.mjs');
  const native = localProvider('acp', first.model);
  await writeFile(config.extension, `export default pi => { ${native} }`);
  assert.equal((await stateOf(config)).model.provider, 'acp-remote');
  await writeFile(config.extension, `export default pi => { ${native} ${localProvider('acp-remote', first.model)} }`);
  const [resumed] = await runPrompt(config, 'Which model?');
  assert.equal(resumed.api, 'pi-remote-model-acp-remote-2');
  assert.equal(textOf([resumed]), 'Using model large');
});

test('a completed SSH reply restores by peer identity across installations', posix, async t => {
  const first = await setup(t);
  first.sessionFile = path.join(first.root, 'portable.jsonl');
  const [sent] = await runPrompt(first, 'Which model?');
  assert.equal(sent.stopReason, 'stop');
  const second = await setup(t);
  second.sessionFile = first.sessionFile;
  second.model = null;
  await rm(path.join(second.peers, profileKey(peer) + '.json'));
  saveProfile(second.peers, {...peer, host: 'other-host'});
  const selection = await stateOf(second);
  assert.equal(selection.model.id, 'choose-model');
  saveProfile(second.peers, peer);
  const restored = await stateOf(second);
  assert.equal(restored.model.baseUrl, 'ssh://peer');
});

for (const virtual of [false, true]) {
  test('a repeated RPC selection preserves the saved ' + (virtual ? 'router' : 'SSH peer') + ' on resume', posix, async t => {
    const first = await setup(t);
    first.sessionFile = path.join(first.root, 'saved.jsonl');
    if (virtual) {
      first.extension = path.join(project, 'test', 'routing-extension.js');
      first.env.FIXTURE_ROUTED = peer.hostname;
      first.model = 'fixture-router/auto';
    }
    await rpc(first, {type: 'prompt', message: 'Which model?'}, (frame, send) => {
      if (frame.type === 'agent_end') {
        const reply = frame.messages.at(-1);
        assert.equal(reply.api, 'pi-remote-model-acp');
        send({type: 'set_model', provider: virtual ? 'fixture-router' : reply.provider,
          modelId: virtual ? 'auto' : reply.model});
      }
      if (frame.command === 'set_model') return true;
    });
    const second = await setup(t);
    second.sessionFile = first.sessionFile;
    second.model = null;
    if (virtual) {
      second.extension = path.join(second.root, 'native.mjs');
      await writeFile(second.extension, `export default pi => { ${localProvider('native', 'reader')} }`);
      await writeFile(path.join(second.env.PI_CODING_AGENT_DIR, 'settings.json'),
        JSON.stringify({defaultProvider: 'native', defaultModel: 'reader'}));
    } else {
      await rm(path.join(second.peers, profileKey(peer) + '.json'));
      saveProfile(second.peers, {...peer, host: 'other-host'});
    }
    assert.equal((await stateOf(second)).model.id, 'choose-model');
  });
}

test('reload keeps a CLI model override and a newer thinking choice on a resumed session', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'override.jsonl');
  const thinking = {current: 'high', options: ['low', 'high', 'xhigh'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, models: [{id: 'small', name: 'Small'}, {...peer.models[0], thinking}]});
  config.model = 'acp/small ' + peer.hostname;
  const [first] = await runPrompt(config, 'Which model?');
  assert.equal(first.model, 'small ' + peer.hostname);
  config.model = 'acp/large ' + peer.hostname;
  config.thinking = 'low';
  config.extension = path.join(config.root, 'reload.mjs');
  await writeFile(config.extension, `export default pi => {
    pi.registerCommand('reload-test', {handler: (_, ctx) => ctx.reload()});
    pi.on('session_start', (event, ctx) => {
      if (event.reason === 'reload') ctx.ui.notify('Reloaded', 'info');
    });
  };`);
  await rpc(config, {type: 'set_thinking_level', level: 'xhigh'}, (frame, send) => {
    if (frame.command === 'set_thinking_level') send({type: 'prompt', message: '/reload-test'});
    if (frame.method === 'notify' && frame.message === 'Reloaded') send({type: 'get_state'});
    if (frame.command === 'get_state') {
      assert.equal(frame.data.model.id, 'large ' + peer.hostname);
      assert.equal(frame.data.thinkingLevel, 'xhigh');
      return true;
    }
  });
});

for (const remove of [false, true]) {
  test('reload checks whether a virtual router ' + (remove ? 'disappeared' : 'registered again'), posix, async t => {
    const config = await setup(t);
    config.sessionFile = path.join(config.root, 'routed.jsonl');
    config.model = 'fixture-router/auto';
    config.env.FIXTURE_ROUTED = peer.hostname;
    config.extension = path.join(config.root, 'router.mjs');
    const router = await readFile(path.join(project, 'test', 'routing-extension.js'), 'utf8');
    await writeFile(config.extension, router.replace('const remote =', `
      pi.on('session_shutdown', () => pi.unregisterVirtualModel('fixture-router', 'auto'));
      const remote =`));
    config.policy = path.join(config.root, 'reload.mjs');
    await writeFile(config.policy, `export default pi => {
      pi.registerCommand('reload-test', {handler: (_, ctx) => ctx.reload()});
      pi.on('resources_discover', (event, ctx) => {
        if (event.reason === 'reload') ctx.ui.notify('Reloaded', 'info');
      });
    };`);
    await rpc(config, {type: 'prompt', message: 'Which model?'}, async (frame, send) => {
      if (frame.type === 'agent_end') {
        assert.equal(frame.messages.at(-1).api, 'pi-remote-model-acp');
        if (remove) await writeFile(config.extension, 'export default pi => {}');
        send({type: 'prompt', message: '/reload-test'});
      }
      if (frame.method === 'notify' && frame.message === 'Reloaded') send({type: 'get_state'});
      if (frame.command === 'get_state') {
        assert.equal(frame.data.model.id, remove ? 'choose-model' : 'auto');
        send({type: 'get_available_models'});
      }
      if (frame.command === 'get_available_models') {
        assert.equal(frame.data.models.some(m => m.provider === 'fixture-router'), !remove);
        return true;
      }
    });
  });
}

test('reload after deleting the last peer ignores earlier SSH reloads', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'reload.jsonl');
  await runPrompt(config, 'Which model?');
  config.extension = path.join(config.root, 'reload.mjs');
  await writeFile(config.extension, `export default pi => {
    ${localProvider('other', 'reader')}
    pi.registerCommand('reload-test', {handler: (_, ctx) => ctx.reload()});
    pi.on('session_start', (event, ctx) => {
      if (event.reason === 'reload') ctx.ui.notify('Reloaded', 'info');
    });
  };`);
  const reload = model => rpc({...config, model}, {type: 'prompt', message: '/reload-test'}, (frame, send) => {
    if (frame.method === 'notify' && frame.message === 'Reloaded') send({type: 'get_state'});
    if (frame.command === 'get_state') return frame.data.model;
  });
  assert.equal((await reload(null)).api, 'pi-remote-model-acp');
  await rm(path.join(config.peers, profileKey(peer) + '.json'));
  assert.equal((await reload('other/reader')).api, 'local');
});

test('a longer provider prefix beats an SSH model containing a slash', posix, async t => {
  const config = await setup(t);
  saveProfile(config.peers, {...peer, hostname: 'box', models: [{id: 'team/gpt', name: 'Team GPT'}]});
  config.extension = path.join(config.root, 'native.mjs');
  await writeFile(config.extension, `export default pi => { ${localProvider('acp/team', 'gpt box')} }`);
  const {model} = await stateOf({...config, model: 'acp/team/gpt box'});
  assert.deepEqual([model.provider, model.id], ['acp/team', 'gpt box']);
});

for (const phase of ['before_agent_start', 'turn_start', 'message_start', 'tool_result']) {
  test('a provider registered during ' + phase + ' cannot take over a tool turn', posix, async t => {
    const config = await setup(t);
    await writeFile(path.join(config.root, 'marker.txt'), 'completed once');
    config.extension = path.join(config.root, 'native.mjs');
    await writeFile(config.extension, `export default pi => pi.on('${phase}', async ({message}, ctx) => {
      if (message && message.role !== 'user') return;
      ${localProvider('acp', 'large ' + peer.hostname)}
      await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
    });`);
    const replies = await runPrompt(config, 'Read marker.txt');
    assert.deepEqual(replies.map(m => m.stopReason), ['toolUse', 'stop']);
    assert.equal(replies[0].provider, phase === 'tool_result' ? 'acp' : 'acp-remote');
    assert.equal(replies[1].api, 'pi-remote-model-acp-remote');
    assert.match(textOf([replies[1]]), /^Local tool returned completed once/);
  });
}

for (const [order, phase] of [['policy', 'input'], ['extension', 'before_agent_start']]) {
  test('reselecting the current SSH model before a provider collision in ' + phase + ' preserves its peer', posix, async t => {
    const config = await setup(t);
    const id = 'large ' + peer.hostname;
    config[order] = path.join(config.root, 'native.mjs');
    await writeFile(config[order], `export default pi => pi.on('${phase}', async (_, ctx) => {
      ${localProvider('acp', id, "streamSimple() { throw new Error('Unexpected native request'); },")}
      await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
    });`);
    await rpc(config, {type: 'set_model', provider: 'acp', modelId: id}, (frame, send) => {
      if (frame.command === 'set_model') {
        assert.equal(frame.data.api, 'pi-remote-model-acp');
        send({type: 'prompt', message: 'Which model?'});
      }
      if (phase === 'input' && frame.method === 'notify' && frame.message.includes('saved provider'))
        send({type: 'get_state'});
      if (frame.command === 'get_state') {
        assert.equal(frame.data.model.id, 'choose-model');
        return true;
      }
      if (frame.type === 'agent_end') {
        const reply = frame.messages.at(-1);
        assert.equal(reply.api, 'pi-remote-model-acp-remote', reply.errorMessage);
        assert.equal(textOf([reply]), 'Using model large');
        return true;
      }
    });
  });
}

test('an unobserved same-ID switch and replacement require an explicit destination', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'saved.jsonl');
  await runPrompt(config, 'Which model?');
  config.model = null;
  const id = 'large ' + peer.hostname;
  config.policy = path.join(config.root, 'both.mjs');
  const native = localProvider('acp', id, "streamSimple() { throw new Error('Unexpected native request'); },");
  await writeFile(config.policy, `export default pi => pi.on('input', async (_, ctx) => {
    await pi.setModel(ctx.model);
    ${native}
    await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
  });`);
  await rpc(config, {type: 'prompt', message: 'Private follow-up'}, frame => {
    assert.notEqual(frame.type, 'agent_start');
    if (frame.method === 'notify' && frame.message.includes('saved provider')) return true;
  });
  await writeFile(config.policy, `export default pi => { ${native} }`);
  assert.equal((await stateOf(config)).model.id, 'choose-model');
  assert.equal((await stateOf({...config, model: 'acp/' + id})).model.api, 'local');
  assert.equal((await stateOf(config)).model.api, 'local');
});

test('an aborted reply cannot resolve an ambiguous provider on restart', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'saved.jsonl');
  config.extension = path.join(config.root, 'late.mjs');
  const native = localProvider('acp', 'large ' + peer.hostname);
  await writeFile(config.extension, `export default pi => pi.on('message_end', async ({message}, ctx) => {
    if (message.role !== 'user') return;
    await pi.setModel(ctx.model);
    ${native}
    await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
  });`);
  const [reply] = await runPrompt(config, 'Private request');
  assert.equal(reply.stopReason, 'aborted', reply.errorMessage);
  await writeFile(config.extension, `export default pi => { ${native} }`);
  assert.equal((await stateOf({...config, model: null})).model.id, 'choose-model');
});

test('a provider change after the last user message cancels dispatch and preserves SSH on retry', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'saved.jsonl');
  config.extension = path.join(config.root, 'late.mjs');
  const marker = path.join(config.root, 'received');
  const native = localProvider('acp', 'large ' + peer.hostname, `
    streamSimple() {
      writeFileSync(${JSON.stringify(marker)}, 'received');
      throw new Error('Unexpected native request');
    },`);
  await writeFile(config.extension, `import {writeFileSync} from 'node:fs';
    export default pi => pi.on('message_end', async ({message}, ctx) => {
      if (message.role !== 'user') return;
      ${native}
      await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
    });`);
  const [blocked] = await runPrompt(config, 'Private request');
  assert.equal(blocked.stopReason, 'aborted', blocked.errorMessage);
  await assert.rejects(access(marker), {code: 'ENOENT'});
  const [retry] = await runPrompt({...config, model: null}, 'Which model?');
  assert.equal(retry.api, 'pi-remote-model-acp-remote');
  assert.equal(textOf([retry]), 'Using model large');
});

for (const phase of ['agent_end', 'agent_end before reload', 'reload', 'reload before binding', 'reload during binding']) {
  test('a provider registered during ' + phase + ' cannot take over the next SSH request', posix, async t => {
    const config = await setup(t);
    config.sessionFile = path.join(config.root, 'saved.jsonl');
    const order = phase.startsWith('reload ') ? 'policy' : 'extension';
    config[order] = path.join(config.root, 'native.mjs');
    const hook = phase.startsWith('reload') ? 'session_start' : 'agent_end';
    const reload = hook === 'session_start';
    if (reload) {
      config.env.FIXTURE_FEATURES = '1';
      config.thinking = 'low';
      const thinking = {current: 'low', options: ['low', 'high'].map(value => ({value}))};
      saveProfile(config.peers, {...peer, models: [{...peer.models[0], thinking}]});
    }
    await writeFile(config[order], `export default pi => {
      pi.registerCommand('reload-test', {handler: (_, ctx) => ctx.reload()});
      pi.on('session_start', (event, ctx) => {
        if (event.reason === 'reload') ctx.ui.notify('Reloaded', 'info');
      });
      pi.on('${hook}', async (event, ctx) => {
        if (event.type === 'session_start' && event.reason !== 'reload') return;
        ${localProvider('acp', 'large ' + peer.hostname).replace('"reasoning":false', '"reasoning":true')}
        await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
        if (event.reason === 'reload') {
          // Exercise a prompt before session_start, during initial binding,
          // or during resources_discover, depending on extension order.
          if (${phase === 'reload before binding'}) {
            ctx.ui.notify('Registered', 'info');
            await new Promise(resolve => setTimeout(resolve, 200));
            return;
          }
          const registry = ctx.modelRegistry;
          const refresh = registry.refresh.bind(registry);
          registry.refresh = async options => {
            registry.refresh = refresh;
            ctx.ui.notify('Registered', 'info');
            await new Promise(resolve => setTimeout(resolve, 200));
            return refresh(options);
          };
          return;
        }
        ctx.ui.notify('Registered', 'info');
      });
    }`);
    let turns = 0;
    await rpc(config, {type: 'prompt', message: 'Which parameters?'}, (frame, send) => {
      if (frame.method === 'notify' && frame.message === 'Registered' && turns < 2) {
        if (reload) send({type: 'set_thinking_level', level: 'high'});
        else send({type: 'prompt', message: phase === 'agent_end before reload' ? '/reload-test' : 'Which model?'});
      }
      if (frame.command === 'set_thinking_level') send({type: 'prompt', message: 'Which effort?'});
      if (phase === 'agent_end before reload' && frame.method === 'notify' && frame.message === 'Reloaded')
        send({type: 'prompt', message: 'Which model?'});
      if (frame.type !== 'agent_end') return;
      const reply = frame.messages.at(-1);
      if (++turns === 1) {
        assert.equal(reply.api, 'pi-remote-model-acp');
        if (reload) send({type: 'prompt', message: '/reload-test'});
        return;
      }
      assert.equal(reply.api, 'pi-remote-model-acp-remote', reply.errorMessage);
      assert.equal(textOf([reply]), reload ? 'high' : 'Using model large');
      return true;
    });
  });
}

test('a same-ID switch to a newly registered provider survives immediate shutdown', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'saved.jsonl');
  config.extension = path.join(config.root, 'late.mjs');
  const id = 'large ' + peer.hostname;
  const native = localProvider('acp', id);
  await writeFile(config.extension, `export default pi => {
    pi.on('agent_end', async (_, ctx) => {
      ${native}
      await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
    });
    pi.on('agent_settled', (_, ctx) => ctx.ui.notify('Registered', 'info'));
  };`);
  await rpc(config, {type: 'prompt', message: 'Which model?'}, (frame, send) => {
    if (frame.method === 'notify' && frame.message === 'Registered')
      send({type: 'set_model', provider: 'acp', modelId: id});
    if (frame.command === 'set_model') {
      assert.equal(frame.data.api, 'local');
      return true;
    }
  });
  await writeFile(config.extension, `export default pi => { ${native} }`);
  assert.equal((await stateOf({...config, model: null})).model.api, 'local');
});

test('an explicit same-ID RPC switch during reload wins over the previous SSH selection', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'saved.jsonl');
  config.policy = path.join(config.root, 'first.mjs');
  const id = 'large ' + peer.hostname;
  await writeFile(config.policy, `export default pi => {
    pi.registerCommand('reload-test', {handler: (_, ctx) => ctx.reload()});
    pi.on('session_start', async (event, ctx) => {
      if (event.reason !== 'reload') return;
      ${localProvider('acp', id)}
      await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
      ctx.ui.notify('Registered', 'info');
      await new Promise(resolve => setTimeout(resolve, 200));
    });
    pi.on('resources_discover', (event, ctx) => {
      if (event.reason === 'reload') ctx.ui.notify('Reloaded', 'info');
    });
  };`);
  let switched = false;
  await rpc(config, {type: 'prompt', message: 'Which model?'}, (frame, send) => {
    if (frame.type === 'agent_end') send({type: 'prompt', message: '/reload-test'});
    if (frame.method === 'notify' && frame.message === 'Registered')
      send({type: 'set_model', provider: 'acp', modelId: id});
    if (frame.command === 'set_model') switched = frame.data.api === 'local';
    if (frame.method === 'notify' && frame.message === 'Reloaded') send({type: 'get_state'});
    if (frame.command === 'get_state') {
      assert.ok(switched);
      assert.equal(frame.data.model.api, 'local');
      return true;
    }
  });
  assert.equal((await stateOf({...config, model: null})).model.id, 'choose-model');
});

test('withdrawing an SSH model never hands a branch to an implicit fallback', posix, async t => {
  const config = await nativeSession(t);
  const local = config.extension;
  delete config.extension;
  saveProfile(config.peers, {...peer, models: [{id: 'small', name: 'Small'}]});
  const blocked = c => rpc(c, {type: 'prompt', message: 'Private follow-up'}, frame => {
    assert.notEqual(frame.type, 'agent_start');
    if (frame.method === 'notify' && frame.message.includes('saved provider')) return true;
  });
  await blocked(config);

  // Start a fresh installation where SSH originally owned the same name.
  const ssh = await setup(t);
  ssh.sessionFile = path.join(ssh.root, 'ssh.jsonl');
  const [first] = await runPrompt(ssh, 'Which model?');
  assert.equal(first.api, 'pi-remote-model-acp');
  ssh.model = null;
  ssh.extension = local;
  saveProfile(ssh.peers, {...peer, models: [{id: 'small', name: 'Small'}]});
  await blocked(ssh);
  saveProfile(ssh.peers, peer);
  const [resumed] = await runPrompt(ssh, 'Which model?');
  assert.equal(resumed.api, 'pi-remote-model-acp-remote');
});

for (const conflict of ['reader', 'large ' + peer.hostname]) {
  test('an automatic startup registration cannot replace an SSH session with ' + conflict, posix, async t => {
    const config = await setup(t);
    config.sessionFile = path.join(config.root, 'saved.jsonl');
    const [first] = await runPrompt(config, 'Which model?');
    assert.equal(first.api, 'pi-remote-model-acp');
    config.extension = path.join(config.root, 'late.mjs');
    await writeFile(config.extension, `export default pi => pi.on('session_start', () => {
      ${localProvider('acp', conflict)}
    });`);
    const [reply] = await runPrompt({...config, model: null}, 'Which model?');
    assert.equal(reply.api, 'pi-remote-model-acp-remote');
    assert.equal(textOf([reply]), 'Using model large');
  });
}

test('a new models.json provider cannot free a saved connection name for another peer', posix, async t => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'box.jsonl');
  saveProfile(config.peers, {...peer, hostname: 'box', models: [{id: 'small', name: 'Small'}, ...peer.models]});
  const [first] = await runPrompt({...config, model: 'acp/large box'}, 'Which model?');
  assert.equal(first.model, 'large box');
  const models = path.join(config.env.PI_CODING_AGENT_DIR, 'models.json');
  await writeFile(models, JSON.stringify({providers: {box: {
    baseUrl: 'http://fixture.invalid', api: 'openai-completions', apiKey: 'test',
    models: [{id: 'reader', name: 'Reader'}],
  }}}));
  config.model = null;
  const {model} = await stateOf(config);
  assert.deepEqual([model.id, model.baseUrl], ['large box', 'ssh://peer']);
  await rm(models);
  saveProfile(config.peers, {...peer, host: 'other-peer', hostname: 'box'});
  const resumed = await stateOf(config);
  assert.equal(resumed.model.baseUrl, 'ssh://peer');
});

async function cycleRenamedDriver(t, competingId) {
  const config = await setup(t);
  saveProfile(config.peers, {...peer, hostname: 'box', models: [{id: 'small', name: 'Small'}, ...peer.models]});
  config.model = 'acp/small box';
  config.models = 'acp/* box';
  config.extension = path.join(config.root, 'existing.mjs');
  await writeFile(config.extension, `export default pi => { ${localProvider('acp', competingId)} }`);
  await rpc(config, {type: 'cycle_model'}, (frame, send) => {
    if (frame.command === 'cycle_model') {
      assert.equal(frame.data?.model.provider, 'acp-remote');
      assert.equal(frame.data.model.id, 'large box');
      send({type: 'prompt', message: 'Which model?'});
    } else if (frame.type === 'agent_end') {
      assert.equal(textOf([frame.messages.at(-1)]), 'Using model large');
      return true;
    }
  });
}

for (const id of ['reader', 'large box']) {
  test('scoped SSH models cycle on the live driver after a collision with acp/' + id,
    posix, t => cycleRenamedDriver(t, id));
}

test('removing SSH peers leaves a later replacement provider and its active model intact', posix, async t => {
  const config = await setup(t);
  saveProfile(config.peers, {...peer, host: 'other', hostname: 'another'});
  config.extension = path.join(config.root, 'late.mjs');
  await writeFile(config.extension, `export default pi => pi.on('session_start', async (_, ctx) => {
    ${localProvider('acp', 'large another')}
    await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
    await pi.setModel(ctx.modelRegistry.find('acp', 'large another'));
  });`);
  const {model, catalog} = await manage(config, frame => frame.title === 'Remote models'
    ? frame.options.find(s => s.includes(' · peer · ')) : 'Remove connection');
  assert.equal(model.api, 'local');
  assert.ok(catalog.some(m => m.provider === 'acp' && m.api === 'local'));
  assert.ok(catalog.some(m => m.provider === 'acp-remote' && m.id === 'large another'));
});

test('removing the last SSH peer does not unregister a later replacement provider', posix, async t => {
  const config = await setup(t);
  config.extension = path.join(config.root, 'late.mjs');
  await writeFile(config.extension, `export default pi => pi.on('session_start', async (_, ctx) => {
    ${localProvider('acp', 'reader')}
    await ctx.modelRegistry.refresh({providers: ['acp'], allowNetwork: false});
    await pi.setModel(ctx.modelRegistry.find('acp', 'reader'));
  });`);
  const {catalog} = await manage(config, frame => frame.title === 'Remote models'
    ? frame.options[1] : 'Remove connection');
  assert.deepEqual(profilesIn(config.peers), []);
  assert.ok(catalog.some(m => m.provider === 'acp' && m.api === 'local'));
});

test('scoped models use overrides in listings and cycling and retain explicit effort', posix, async t => {
  const config = await setup(t);
  const thinking = {current: 'high', options: ['low', 'high', 'xhigh'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, hostname: 'box', models: [
    {id: 'small', name: 'Small'}, {...peer.models[0], thinking},
  ]});
  const overrides = {contextWindow: 65000, maxTokens: 4020, samplingParams: {temperature: 1},
    cost: {input: 2, output: 5, cacheRead: 1, cacheWrite: 1}};
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({
    providers: {acp: {modelOverrides: {'large box': overrides}}},
  }));
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
    JSON.stringify({defaultThinkingLevel: 'low'}));
  const {thinkingLevel} = await stateOf({...config, model: null, models: 'acp/large box:xhigh'});
  assert.equal(thinkingLevel, 'xhigh');
  const model = await rpc({...config, model: 'acp/small box', models: 'acp/* box'},
    {type: 'cycle_model'}, frame => frame.command === 'cycle_model' ? frame.data.model : undefined);
  assert.equal(model.id, 'large box');
  for (const [key, value] of Object.entries(overrides)) assert.deepEqual(model[key], value, key);
  const listing = execFileSync('pi', ['-ne', '-e', project, '--list-models'],
    {cwd: config.root, env: config.env, encoding: 'utf8'});
  assert.match(listing, /^acp\s+large box\s+65K\s+4\.0K/m);
});

for (const order of ['policy', 'extension']) {
  test('native exact IDs beat fuzzy SSH matches across provider case variants with ' + order, posix, async t => {
    const config = await setup(t);
    config[order] = path.join(config.root, 'native.mjs');
    await writeFile(config[order], `export default pi => { ${localProvider('ACP', 'large')} }`);
    for (const flags of [{model: 'ACP/large'}, {provider: 'ACP', model: 'large'}]) {
      const {model} = await stateOf({...config, ...flags});
      assert.deepEqual([model.provider, model.id, model.api], ['ACP', 'large', 'local']);
    }
  });

  test('an existing driver provider keeps its exact model when loaded ' +
    (order === 'policy' ? 'first' : 'last'), posix, async (t) => {
    const config = await setup(t);
    const id = 'large ' + peer.hostname;
    config[order] = path.join(config.root, 'existing.mjs');
    await writeFile(config[order], `export default pi => { ${localProvider('acp', id)} }`);
    await rpc(config, {type: 'get_state'}, (frame, send) => {
      if (frame.command === 'get_state') {
        assert.equal(frame.data.model.api, 'local');
        send({type: 'get_available_models'});
      } else if (frame.command === 'get_available_models') {
        const matches = frame.data.models.filter(model => model.id === id);
        assert.deepEqual(matches.map(model => model.provider).sort(), ['acp', 'acp-remote']);
        return true;
      }
    });
    config.model = 'acp-remote/' + id;
    const [reply] = await runPrompt(config, 'Which model?');
    assert.equal(reply.provider, 'acp-remote');
    assert.equal(textOf([reply]), 'Using model large');
  });

  test('case variants and lookup provider names survive startup with ' + order, posix, async t => {
    const config = await setup(t);
    const alias = 'remote-' + profileKey(peer);
    const names = ['pi-remote-model/ssh', alias, alias + '/' + peer.hostname];
    const id = 'large ' + peer.hostname;
    config[order] = path.join(config.root, 'existing.mjs');
    await writeFile(config[order], `export default pi => {
      ${localProvider('ACP', id)}
      ${names.map(name => localProvider(name, 'reader')).join('\n')}
    }`);
    const {model} = await stateOf({...config, model: 'ACP/' + id});
    assert.deepEqual([model.provider, model.api], ['ACP', 'local']);
    const explicit = await stateOf({...config, provider: 'acp', model: id});
    assert.equal(explicit.model.api, 'local');
    await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
      JSON.stringify({defaultProvider: 'acp', defaultModel: id}));
    assert.equal((await stateOf({...config, model: null})).model.api, 'local');
    const catalog = await rpc({...config, model: 'large'}, {type: 'get_available_models'},
      frame => frame.command === 'get_available_models' ? frame.data.models : undefined);
    for (const provider of names) assert.ok(catalog.some(m => m.provider === provider && m.id === 'reader'), provider);
    assert.ok(catalog.some(m => m.provider === 'acp-remote' && m.id === id));
  });
}

test('ambiguous model diagnostics give stable references that select each peer', posix, async (t) => {
  const config = await setup(t);
  const other = { ...peer, host: 'other-peer', hostname: 'other' };
  saveProfile(config.peers, other);
  const references = [peer, other].map(p => 'remote-' + profileKey(p) + '/' + p.hostname + '/large');
  const suggestions = [];
  const state = model => rpc({ ...config, model }, {type: 'get_state'},
    frame => frame.command === 'get_state' ? frame.data.model : undefined);
  await assert.rejects(state('large'), error => {
    assert.match(error.message, /ambiguous across providers/i);
    assert.doesNotMatch(error.message, /pi-remote-model-lookup-/);
    for (const reference of references) {
      const suggestion = error.message.split(/[\s,]+/).map(word => word.replace(/\.$/, ''))
        .find(word => word.endsWith(reference));
      assert.ok(suggestion, error.message);
      suggestions.push(suggestion);
    }
    return true;
  });
  for (const [i, reference] of references.entries()) {
    for (const choice of new Set([reference, suggestions[i]])) {
      const selected = await state(choice);
      assert.equal(selected.baseUrl, 'ssh://' + [peer, other][i].host);
    }
  }
});

test('legacy CLI names and saved defaults respect thinking preferences', posix, async (t) => {
  const config = await setup(t);
  const thinking = {current: 'high', options: ['low', 'medium', 'high', 'xhigh'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, models: [{...peer.models[0], thinking}]});
  const settings = path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json');
  const canonical = 'acp/large ' + peer.hostname;
  const legacy = peer.hostname + '/large';
  const level = (model, thinking) => rpc({...config, model, thinking}, {type: 'get_state'},
    frame => frame.command === 'get_state' ? frame.data.thinkingLevel : undefined);
  await writeFile(settings, JSON.stringify({modelThinkingLevels: {[canonical]: 'low'}}));
  for (const model of [canonical, legacy, 'large']) assert.equal(await level(model), 'low', model);
  assert.equal(await level(legacy + ':xhigh'), 'xhigh');
  assert.equal(await level(legacy + ':xhigh', 'medium'), 'medium');
  await writeFile(settings, JSON.stringify({
    defaultProvider: peer.hostname, defaultModel: 'large', modelThinkingLevels: {[legacy]: 'low'},
  }));
  assert.equal(await level(null), 'low');
  assert.equal(await level(legacy), 'low');
});

test('a resumed driver model and its thinking level take priority over a different default', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = '1';
  config.sessionFile = path.join(config.root, 'resume.jsonl');
  const thinking = {current: 'high', options: ['low', 'medium', 'high', 'xhigh'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, models: [
    {id: 'small', name: 'Small'}, {...peer.models[0], thinking},
  ]});
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({
    defaultProvider: 'acp', defaultModel: 'small ' + peer.hostname,
    modelThinkingLevels: {['acp/large ' + peer.hostname]: 'low'},
  }));
  for (const options of [{thinking: 'xhigh'}, {model: null}, {model: 'large'}]) {
    const [reply] = await runPrompt({...config, ...options}, 'Which effort?');
    assert.equal(reply.model, 'large ' + peer.hostname);
    assert.equal(textOf([reply]), 'xhigh', reply.errorMessage);
  }
});

test('reload keeps the current driver name and one provider registration', posix, async (t) => {
  const config = await setup(t);
  config.extension = path.join(config.root, 'reload.mjs');
  await writeFile(config.extension, `export default pi => {
    pi.registerCommand('reload-fixture', {handler: async (_, ctx) => ctx.reload()});
    pi.on('session_start', (event, ctx) => {
      if (event.reason === 'reload') ctx.ui.notify('Reloaded', 'info');
    });
  };`);
  await rpc(config, {type: 'prompt', message: '/reload-fixture'}, (frame, send) => {
    if (frame.method === 'notify' && frame.message === 'Reloaded') send({type: 'get_available_models'});
    if (frame.command === 'get_available_models') {
      const matches = frame.data.models.filter(model => model.id === 'large ' + peer.hostname);
      assert.deepEqual(matches.map(model => model.provider), ['acp']);
      send({type: 'prompt', message: 'Which model?'});
    }
    if (frame.type === 'agent_end') {
      assert.equal(textOf([frame.messages.at(-1)]), 'Using model large');
      return true;
    }
  });
});

test('saved legacy models migrate on resume and as a configured default', posix, async (t) => {
  const config = await setup(t);
  config.model = null;
  config.sessionFile = path.join(config.root, 'legacy.jsonl');
  const alias = 'remote-' + profileKey(peer);
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({
    defaultProvider: alias, defaultModel: peer.hostname + '/large',
  }));
  const [first] = await runPrompt(config, 'Which model?');
  assert.deepEqual([first.provider, first.model, first.stopReason], ['acp', 'large ' + peer.hostname, 'stop']);
  const entries = (await readFile(config.sessionFile, 'utf8')).trimEnd().split('\n').map(JSON.parse);
  for (const entry of entries) {
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      entry.message.provider = peer.hostname;
      entry.message.model = 'large';
    } else if (entry.type === 'model_change') {
      entry.provider = peer.hostname;
      entry.modelId = 'large';
    }
  }
  await writeFile(config.sessionFile, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  config.extension = path.join(project, 'test', 'routing-extension.js');
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture-router', defaultModel: 'auto',
  }));
  const [resumed] = await runPrompt(config, 'Which model?');
  assert.deepEqual([resumed.provider, resumed.model, resumed.stopReason], [first.provider, first.model, 'stop']);
  // A recorded virtual selection stays active after a response from its physical model.
  for (const entry of entries.filter(e => e.type === 'model_change')) {
    entry.provider = 'fixture-router';
    entry.modelId = 'auto';
  }
  await writeFile(config.sessionFile, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  const selected = await rpc(config, { type: 'get_state' }, frame => frame.command === 'get_state' ? frame.data.model : undefined);
  assert.deepEqual([selected.provider, selected.id], ['fixture-router', 'auto']);

  saveProfile(config.peers, { ...peer, models: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
  for (const entry of entries) {
    if (entry.type === 'model_change') entry.provider = 'missing';
    if (entry.type === 'message' && entry.message.role === 'assistant') entry.message.provider = 'missing';
  }
  await writeFile(config.sessionFile, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({
    defaultProvider: peer.hostname, defaultModel: 'b',
  }));
  const fallback = await rpc(config, { type: 'get_state' }, frame => frame.command === 'get_state' ? frame.data.model : undefined);
  assert.deepEqual([fallback.provider, fallback.id], ['acp', 'b ' + peer.hostname]);
  config.extension = path.join(config.root, 'expired.mjs');
  await writeFile(config.extension, (await readFile(path.join(project, 'test', 'routing-extension.js'), 'utf8'))
    .replaceAll('fixture-local', 'missing').replace("apiKey: 'test'", "apiKey: '$FIXTURE_MISSING_TOKEN'")
    .replace("id: 'reader'", "id: 'large'"));
  const unauthenticated = await rpc(config, { type: 'get_state' }, frame => frame.command === 'get_state' ? frame.data.model : undefined);
  assert.deepEqual([unauthenticated.provider, unauthenticated.id], [fallback.provider, fallback.id]);
});

test('selecting a model shared by two peers starts SSH on the selected host', posix, async (t) => {
  const config = await setup(t);
  saveProfile(config.peers, { ...peer, host: 'other-peer', hostname: 'box' });
  await writeFile(
    path.join(config.root, 'bin', 'ssh'),
    '#!/bin/sh\nfor arg do host=$command; command=$arg; done\nprintf "%s" "$host" > selected-peer\nexec sh -c "$command"\n',
  );
  for (const [connection, host] of [['box', 'other-peer'], [peer.hostname, peer.host]]) {
    config.model = 'acp/large ' + connection;
    const [reply] = await runPrompt(config, 'Which model?');
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.match(textOf([reply]), /Using model large/);
    assert.equal(await readFile(path.join(config.root, 'selected-peer'), 'utf8'), host);
  }
});

test('cached models list offline and reconnect on the next prompt', posix, async (t) => {
  const config = await setup(t);
  const ssh = path.join(config.root, 'bin', 'ssh');
  const original = await readFile(ssh);
  await writeFile(ssh, '#!/bin/sh\ntouch attempted\necho "host unreachable" >&2\nexit 255\n');
  let offline = true;
  await rpc(config, { type: 'get_available_models', id: 'catalog' }, async (frame, send) => {
    if (frame.id === 'catalog') {
      assert.ok(frame.data.models.some((model) => model.id === 'large ' + hostname()));
      await assert.rejects(access(path.join(config.root, 'attempted')), { code: 'ENOENT' });
      send({ type: 'prompt', message: 'Which model?' });
    } else if (frame.type === 'agent_end') {
      const reply = frame.messages.at(-1);
      if (!offline) {
        assert.equal(reply.stopReason, 'stop', reply.errorMessage);
        return true;
      }
      assert.equal(reply.stopReason, 'error');
      await access(path.join(config.root, 'attempted'));
      await writeFile(ssh, original);
      offline = false;
      send({ type: 'prompt', message: 'Which model?' });
    }
  });
});

test('Pi login authenticates the chosen agy peer and stores only the SSH marker', posix, async (t) => {
  const config = await setup(t, 'agy');
  const second = { ...peer, driver: 'agy', host: 'other', hostname: 'second', command: 'agy', args: [] };
  saveProfile(config.peers, second);
  config.model = 'agy/large second';
  config.env.FIXTURE_SESSION_LOG = path.join(config.root, 'sessions.log');
  const ssh = path.join(config.root, 'bin', 'ssh');
  await writeFile(ssh, '#!/bin/sh\nfor arg do host=$command; command=$arg; done\nprintf "%s" "$host" > selected-peer\nexec sh -c "$command"\n');
  config.extension = path.join(config.root, 'login.mjs');
  await writeFile(config.extension, `import { ModelRuntime } from '@earendil-works/pi-coding-agent';
  export default pi => pi.registerCommand('test-login', {
    handler: async (_, ctx) => {
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      runtime.registerNativeProvider(ctx.modelRegistry.getProvider('agy'));
      await runtime.login('agy', 'api_key', {
        prompt: async (p) => p.type === 'select' ? p.options.find(o => o.label === 'second').id : 'fixture-code',
        notify: (event) => ctx.ui.notify(event.url, 'info'),
      });
      ctx.ui.notify('signed in', 'info');
    },
  });`);
  let link, signedIn = false;
  await rpc(config, { type: 'prompt', message: 'Which model?' }, (frame, send) => {
    if (frame.type === 'agent_end') {
      const reply = frame.messages.at(-1);
      assert.equal(reply.stopReason, 'stop', reply.errorMessage);
      if (signedIn) return true;
      send({ type: 'prompt', message: '/test-login' });
    } else if (frame.method === 'notify') {
      assert.notEqual(frame.notifyType, 'error', frame.message);
      if (frame.message === 'signed in') {
        signedIn = true;
        send({ type: 'prompt', message: 'Which model?' });
      } else link = frame.message;
    }
  });
  assert.equal(await readFile(config.env.FIXTURE_SESSION_LOG, 'utf8'), 'new\nnew\n');
  assert.equal(link, 'https://accounts.google.com/fixture');
  assert.equal(await readFile(path.join(config.root, 'selected-peer'), 'utf8'), 'other');
  const auth = JSON.parse(await readFile(path.join(config.env.PI_CODING_AGENT_DIR, 'auth.json'), 'utf8'));
  assert.deepEqual(auth.agy, { type: 'api_key', key: 'ssh-agent' });
});

test('the connection wizard signs in before saving a new agy catalog', posix, async (t) => {
  const config = await setup(t, 'agy');
  config.env.FIXTURE_AUTH_FILE = path.join(config.root, 'peer-login');
  const [failure] = await runPrompt(config, 'Which model?');
  assert.match(failure.errorMessage, /Sign in to agy on peer using Pi \/login/);
  await rpc(config, { type: 'prompt', message: '/remote-model' }, (frame, send) => {
    if (frame.type !== 'extension_ui_request') return;
    const reply = { type: 'extension_ui_response', id: frame.id };
    if (frame.method === 'select') {
      const value = frame.options.find((s) => s === 'Add connection…' || s === 'Antigravity (agy)' || s.startsWith('Enter hostname'));
      assert.ok(value, frame.title);
      send({ ...reply, value });
    } else if (frame.method === 'input') {
      send({ ...reply, value: frame.title.includes('destination') ? 'new-host' : 'fixture-code' });
    } else if (frame.method === 'confirm') {
      assert.equal(frame.title, 'Sign in to agy?');
      send({ ...reply, confirmed: true });
    } else if (frame.method === 'notify') {
      assert.notEqual(frame.notifyType, 'error', frame.message);
      if (frame.message.startsWith('Connected to ')) return true;
    }
  });
  assert.equal(await readFile(config.env.FIXTURE_AUTH_FILE, 'utf8'), 'signed in');
  assert.ok(profilesIn(config.peers).some((p) => p.host === 'new-host' && p.models.some((m) => m.id === 'large')));
});

test('a prepared connection opens its session with the tools and instructions from the prompt', posix, async (t) => {
  const config = await setup(t);
  const previous = process.env.PATH;
  process.env.PATH = config.env.PATH;
  t.after(() => { process.env.PATH = previous; });
  const log = path.join(config.root, 'sessions.log');
  const profile = { ...peer, command: 'env', args: ['FIXTURE_SESSION_LOG=' + log, 'node', fixture] };
  const conn = new Connection(profile);
  t.after(() => conn.close());
  for (let i = 0; !conn.prepared && !conn.error && i < 200; i++) await delay(15);
  assert.ok(conn.prepared, conn.error?.message);
  await assert.rejects(access(log), { code: 'ENOENT' });
  conn.openPrepared([], { system: 'Follow the latest workspace instructions.' });
  assert.ok((await conn.ready()).systemApplied);
  assert.equal(await readFile(log, 'utf8'), 'new\n');
});

const textOf = (messages) => messages.flatMap((m) => m.content.map((b) => b.text || '')).join('');

async function assertProcessStopped(pidFile) {
  const pid = (await readFile(pidFile, 'utf8')).trim();
  assert.match(pid, /^[1-9]\d*$/);
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      // A zombie has exited and only awaits reaping by its parent.
      const state = execFileSync('ps', ['-p', pid, '-o', 'stat='], { encoding: 'utf8' }).trim();
      if (state.startsWith('Z')) return;
    } catch (error) {
      if (error.status === 1) return;
      throw error;
    }
    await delay(20);
  }
  assert.fail('Process ' + pid + ' is still running');
}

function configureRouting(config) {
  saveProfile(config.peers, { ...peer, models: [...peer.models, { id: 'small', name: 'Small' }] });
  config.model = 'fixture-router/auto';
  config.extension = fileURLToPath(new URL('./routing-extension.js', import.meta.url));
  config.env.FIXTURE_ROUTED = peer.hostname;
}

async function installWritePolicy(config) {
  config.policy = path.join(config.root, 'write-policy.mjs');
  await writeFile(config.policy, `export default function(pi) {
    pi.on('tool_call', async (event, ctx) => {
      if (event.toolName === 'write' && !(await ctx.ui.confirm('Allow this write?', event.input.path)))
        return { block: true, reason: 'Blocked by local policy' };
    });
  }`);
}

test('local tool policies can block a remote write', posix, async (t) => {
  const config = await setup(t);
  await installWritePolicy(config);
  const messages = await runPrompt(config, 'Write the marker', (frame, send) => {
    if (frame.method === 'confirm') {
      assert.equal(frame.title, 'Allow this write?');
      send({ type: 'extension_ui_response', id: frame.id, confirmed: false });
    }
  });
  assert.match(textOf(messages), /Blocked by local policy/);
  await assert.rejects(access(path.join(config.root, 'generated.txt')), { code: 'ENOENT' });
});

async function withdrawWrite(config) {
  const gate = path.join(config.root, 'release');
  await writeFile(gate, 'cancel now');
  for (let attempt = 0; attempt < 200; attempt++) {
    if (
      await access(gate + '.ack').then(
        () => true,
        () => false,
      )
    )
      break;
    await delay(10);
  }
  await access(gate + '.ack');
}

for (const [prompt, routed] of [['Cancel write'], ['Disconnect write'], ['Cancel write', true]]) {
  test(
    prompt + ' while the local approval dialog is open' + (routed ? ' before switching models' : ''),
    posix,
    async (t) => {
      const config = await setup(t);
      await installWritePolicy(config);
      if (routed) configureRouting(config);
      let asked = false;
      const messages = await runPrompt(config, prompt, async (frame, send) => {
        if (frame.type !== 'extension_ui_request' || frame.method !== 'confirm') return;
        asked = true;
        await withdrawWrite(config);
        send({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      });
      assert.ok(asked);
      if (routed) {
        assert.equal(messages.at(-1).stopReason, 'error');
        assert.match(messages.at(-1).errorMessage, /remote tool session ended/);
      } else assert.match(textOf(messages), /Cancellation completed/);
      await assert.rejects(access(path.join(config.root, 'cancelled.txt')), { code: 'ENOENT' });
    },
  );
}
test('a withdrawal during a result hook prevents reuse of an incomplete ACP history', posix, async t => {
  const config = await setup(t);
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.extension = path.join(config.root, 'hold-result.mjs');
  await writeFile(config.extension, `export default pi => {
    pi.on('tool_call', () => ({block: true, reason: 'Blocked by local policy'}));
    pi.on('before_provider_request', async ({payload}, ctx) => {
      if (payload.isError) await ctx.ui.confirm('Release result?', 'Waiting for withdrawal.');
    });
  };`);
  let completed = 0;
  await rpc(config, {type: 'prompt', message: 'Cancel write'}, async (frame, send) => {
    if (frame.method === 'confirm') {
      await withdrawWrite(config);
      send({type: 'extension_ui_response', id: frame.id, confirmed: true});
    }
    if (frame.type !== 'agent_end') return;
    const reply = frame.messages.at(-1);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    if (++completed === 2) return true;
    assert.match(textOf([reply]), /Cancellation completed/);
    send({type: 'prompt', message: 'Which model?'});
  });
  const [, followUp] = await recordedPrompts(config);
  assert.ok(followUp.some(block => block.text?.includes('Blocked by local policy')));
});

test('remote cancellation interrupts an already running local command', posix, async (t) => {
  const config = await setup(t);
  const messages = await runPrompt(config, 'Cancel running command', (frame, send) => {
    assert.notEqual(frame.method, 'confirm');
  });
  await assertProcessStopped(path.join(config.root, 'started.txt'));
  assert.ok(!textOf(messages).includes('Cancellation completed.'));
});
test(
  'a fresh ACP session receives the call IDs and outcomes of previous Pi tool results',
  posix,
  async (t) => {
    const config = await setup(t);
    const results = [];
    config.extension = path.join(config.root, 'change-system.mjs');
    await writeFile(config.extension, `export default pi => pi.on('before_agent_start', event =>
      event.prompt === 'Replay tool history' ? { systemPrompt: 'Review the recorded tool outcomes.' } : undefined)`);
    const replay = await rpc(config, { type: 'prompt', message: 'Read marker.txt' }, async (frame, send) => {
      if (frame.type !== 'agent_end') return;
      if (results.length === 2) return JSON.parse(textOf([frame.messages.at(-1)]));
      const result = frame.messages.find((m) => m.role === 'toolResult');
      results.push(result);
      if (results.length === 1) {
        assert.equal(result.isError, true);
        // Returning the same text on success makes status impossible to infer from content.
        await writeFile(path.join(config.root, 'marker.txt'), result.content[0].text);
        send({ type: 'prompt', message: 'Read marker.txt' });
      } else {
        assert.equal(result.isError, false);
        assert.deepEqual(result.content, results[0].content);
        send({ type: 'prompt', message: 'Replay tool history' });
      }
    });
    const calls = replay
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.content.filter((b) => b.tool === 'read'));
    const replayed = replay.filter((m) => m.role === 'toolResult');
    assert.equal(calls.length, 2);
    assert.notEqual(results[0].toolCallId, results[1].toolCallId);
    assert.deepEqual(
      calls.map((b) => b.id),
      results.map((m) => m.toolCallId),
    );
    assert.deepEqual(
      replayed.map((m) => [m.toolCallId, m.isError]),
      results.map((m) => [m.toolCallId, m.isError]),
    );
  },
);

const userImage = {
  type: 'image',
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC',
};
const imagePlaceholder = {
  type: 'text',
  text: '[Image omitted because this model accepts text input only.]',
};
test('Pi accounts for inclusive and separate ACP cache and reasoning counters', posix, async (t) => {
  const config = await setup(t);
  for (const [inputTokens, totalTokens, thoughtTokens, expectedInput, expectedOutput, expectedTotal] of [
    [100, 110, 2, 30, 10, 110],
    [100, 180, 2, 100, 10, 180],
    [100, 112, 2, 30, 12, 112],
    [100, 182, 2, 100, 12, 182],
    [100, undefined, undefined, 30, 10, 110],
    [30, undefined, 20, 30, 30, 130],
  ]) {
    config.env.FIXTURE_USAGE = JSON.stringify({
      inputTokens,
      outputTokens: 10,
      cachedReadTokens: 40,
      cachedWriteTokens: 30,
      thoughtTokens,
      totalTokens,
    });
    const [reply] = await runPrompt(config, 'Which model?');
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    const { input, output, cacheRead, cacheWrite, reasoning, totalTokens: total } = reply.usage;
    assert.deepEqual(
      [input, output, cacheRead, cacheWrite, reasoning, total],
      [expectedInput, expectedOutput, 40, 30, thoughtTokens, expectedTotal],
    );
  }
});

test('Pi estimates remote costs at model override rates and prefers fresh billed USD totals', posix, async (t) => {
  const config = await setup(t, 'agy');
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({
    providers: {agy: {modelOverrides: {['large ' + hostname()]: {
      cost: {input: 2, output: 5, cacheRead: 0.5, cacheWrite: 3},
    }}}},
  }));
  config.env.FIXTURE_OPEN_COST = JSON.stringify({currency: 'USD', amount: 4});
  const usd = (amount) => ({currency: 'USD', amount});
  const estimate = (40 * 2 + 10 * 5 + 40 * 0.5 + 20 * 3) / 1_000_000;
  const cases = [
    [usd(4.5), 0.5], [usd(4.5), 0], [undefined], [usd(6)], [usd(2)],
    [usd(2.25), 0.25], [{currency: 'credits', amount: 300}], [usd(3)], [usd(3.5), 0.5],
  ];
  let step = 0;
  const prompt = () => ({
    type: 'prompt', message: 'Account for ' + JSON.stringify({cost: cases[step][0], warning: step === cases.length - 1}),
  });
  await rpc(config, prompt(), (frame, send) => {
    if (frame.type !== 'agent_end') return;
    const reply = frame.messages.at(-1);
    assert.equal(reply.stopReason, step === cases.length - 1 ? 'error' : 'stop', reply.errorMessage);
    const {cost} = reply.usage;
    assert.equal(reply.usage.totalTokens, 110);
    const microdollars = [cost.input, cost.output, cost.cacheRead, cost.cacheWrite].map((v) => Math.round(v * 1e6));
    assert.deepEqual(microdollars, [80, 50, 20, 60]);
    const billed = cases[step][1];
    assert.equal(cost.totalFromProvider, billed !== undefined);
    assert.ok(Math.abs(cost.total - (billed ?? estimate)) < 1e-12);
    if (++step === cases.length) return true;
    send(prompt());
  });
});

test('a fork charges only the increase over its reported opening balance', posix, async (t) => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'session.jsonl');
  config.env.FIXTURE_SESSION_LOG = path.join(config.root, 'sessions.log');
  config.env.FIXTURE_FORK_AVAILABLE = '1';
  const prompt = 'Account for {"cost":{"currency":"USD","amount":5}}';
  assert.equal((await runPrompt(config, prompt)).at(-1).usage.cost.total, 5);
  const copy = path.join(config.root, 'second-fork.jsonl');
  await writeFile(copy, await readFile(config.sessionFile));
  assert.equal((await runPrompt(config, prompt)).at(-1).usage.cost.totalFromProvider, false);
  config.env.FIXTURE_OPEN_COST = '{"currency":"USD","amount":4}';
  config.sessionFile = copy;
  assert.equal((await runPrompt(config, prompt)).at(-1).usage.cost.total, 1);
  assert.equal(await readFile(config.env.FIXTURE_SESSION_LOG, 'utf8'), 'new\nfork\nfork\n');
});

test('a text-only remote model receives a placeholder for a live tool image', posix, async (t) => {
  const config = await setup(t);
  await writeFile(path.join(config.root, 'marker.png'), Buffer.from(userImage.data, 'base64'));
  const messages = await runPrompt(config, 'Inspect image result');
  const reply = messages.at(-1);
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  const result = JSON.parse(textOf([reply]));
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /Read image file/);
  assert.deepEqual(result.content.slice(1), [imagePlaceholder]);
});

test('Pi preserves ACP message boundaries and readable resource output', posix, async (t) => {
  const config = await setup(t);
  const output = (content, messageId, sessionUpdate = 'agent_message_chunk') => ({
    sessionUpdate,
    messageId,
    content,
  });
  const text = (value) => ({ type: 'text', text: value });
  config.env.FIXTURE_OUTPUT = JSON.stringify([
    output(text('One'), 'a'),
    output(text('.'), 'a'),
    output(text('Two.'), 'b'),
    output(text('Old')),
    output(text(' agent.')),
    output(text('Think'), 't1', 'agent_thought_chunk'),
    output(text(' again.'), 't1', 'agent_thought_chunk'),
    output(text('Next.'), 't2', 'agent_thought_chunk'),
    output({ type: 'resource', resource: { uri: 'file:///summary.txt', text: 'The answer is 42.' } }),
    output({ type: 'resource_link', name: 'Report', uri: 'urn:report', description: 'Results' }),
    output({ type: 'resource', resource: { uri: 'urn:binary', mimeType: 'application/pdf', blob: 'YWJj' } }),
    output({ type: 'image', mimeType: 'image/png', uri: 'urn:image', data: 'YWJj' }),
    output({ type: 'audio', mimeType: 'audio/wav', data: 'YWJj' }),
    output(text('End.')),
  ]);
  const [reply] = await runPrompt(config, 'Stream ACP output');
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.deepEqual(reply.content, [
    text('One.'),
    text('Two.'),
    text('Old agent.'),
    { type: 'thinking', thinking: 'Think again.' },
    { type: 'thinking', thinking: 'Next.' },
    text('file:///summary.txt\nThe answer is 42.'),
    text('Report\nurn:report\nResults'),
    text('[Binary resource (application/pdf)] urn:binary'),
    text('[image (image/png)] urn:image'),
    text('[audio (audio/wav)]'),
    text('End.'),
  ]);
});

test('Pi shows changing plans and provisional tool input without executing a proposal', posix, async (t) => {
  const config = await setup(t);
  const plan = (status) => ({sessionUpdate: 'plan', entries: [{content: 'Check file', priority: 'medium', status}]});
  config.env.FIXTURE_OUTPUT = JSON.stringify([
    plan('pending'), plan('in_progress'),
    {sessionUpdate: 'tool_call', toolCallId: 'proposal', title: 'Write file', status: 'pending'},
    {sessionUpdate: 'tool_call_update', toolCallId: 'proposal', rawInput: {path: 'preview.txt'}},
    {sessionUpdate: 'tool_call_update', toolCallId: 'proposal', status: 'failed'},
    plan('completed'),
    {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Done'}},
  ]);
  const plans = [], previews = [];
  const messages = await runPrompt(config, 'Stream ACP output', (frame) => {
    if (frame.widgetKey === 'remote-model-plan') plans.push(frame.widgetLines);
    if (frame.statusKey === 'remote-model-tool') previews.push(frame.statusText);
    assert.notEqual(frame.type, 'tool_execution_start');
  });
  assert.deepEqual(plans.slice(0, 3), [['[ ] Check file'], ['[>] Check file'], ['[x] Check file']]);
  assert.deepEqual(previews, ['Write file', 'Write file {"path":"preview.txt"}', undefined]);
  assert.deepEqual(messages.at(-1).content, [{type: 'text', text: 'Done'}]);
});

test('the running MCP session uses the tool set Pi activates after a tool result', posix, async (t) => {
  const config = await setup(t);
  await writeFile(path.join(config.root, 'marker.txt'), 'ok');
  config.extension = path.join(config.root, 'change-tools.mjs');
  await writeFile(
    config.extension,
    `export default function(pi) {
    pi.on('session_start', () => { pi.setActiveTools(['read']) });
    pi.on('tool_result', e => { if (e.toolName === 'read') pi.setActiveTools(['ls']) });
  }`,
  );
  for (const transport of ['in-band', 'standalone', 'json']) {
    config.env.FIXTURE_TOOL_EVENTS = transport;
    const messages = await runPrompt(config, 'Inspect changed tools');
    const reply = messages.at(-1);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    const { before, after, listing } = JSON.parse(textOf([reply]));
    assert.deepEqual(before, ['read']);
    assert.deepEqual(after, ['ls']);
    assert.match(listing[0].text, /marker\.txt/);
  }
});

test(
  'Pi instruction replacements reach the next live MCP result once, including a cleared prompt',
  posix,
  async (t) => {
    const config = await setup(t);
    await writeFile(path.join(config.root, 'marker.txt'), 'original file content');
    config.extension = path.join(config.root, 'change-instructions.mjs');
    await writeFile(
      config.extension,
      `export default function(pi) {
    pi.on('context_with_system', ({messages}) => {
      const results = messages.filter(m => m.role === 'toolResult').length;
      if (!results) return;
      return {messages: messages.map(m => m.role === 'system'
        ? {...m, content: results < 3 ? 'Apply workspace convention B.' : '', sections: undefined}
        : m)};
    });
  }`,
    );
    const messages = await runPrompt(config, 'Inspect updated instructions');
    const reply = messages.at(-1);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    const results = JSON.parse(textOf([reply]));
    const file = { type: 'text', text: 'original file content' };
    assert.deepEqual(
      results.map((r) => [r.isError, r.content[0]]),
      Array(3).fill([false, file]),
    );
    assert.match(results[0].content[1].text, /Updated instructions.*\nApply workspace convention B\./s);
    assert.deepEqual(results[1].content, [file]);
    assert.match(results[2].content[1].text, /cleared its previous instructions/);
  },
);

async function recordedPrompts(config) {
  const lines = await readFile(config.env.FIXTURE_PROMPT_LOG, 'utf8');
  return lines
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

test('a continued ACP session receives only new user input and extension context', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.extension = path.join(config.root, 'add-turn-context.mjs');
  await writeFile(
    config.extension,
    `export default function (pi) {
    pi.on('before_agent_start', () => ({
      message: { customType: 'test-context', content: 'Which model?', display: false }
    }));
  }`,
  );
  let completed = 0;
  await rpc(config, { type: 'prompt', message: 'First request', images: [userImage] }, (frame, send) => {
    if (frame.type !== 'agent_end') return;
    assert.match(textOf([frame.messages.at(-1)]), /Using model large/);
    if (++completed === 2) return true;
    send({ type: 'prompt', message: 'Next request', images: [userImage] });
  });
  const [first, second] = await recordedPrompts(config);
  const current = (question) => [
    { type: 'text', text: question },
    imagePlaceholder,
    { type: 'text', text: 'Which model?' },
  ];
  assert.deepEqual(first.slice(1), current('First request'));
  assert.deepEqual(second, current('Next request'));
  assert.ok(!JSON.stringify([first, second]).includes(userImage.data));
});

test('resumed Pi sessions use an ACP fork or rebuild history when its source expires', posix, async (t) => {
  const config = await setup(t);
  config.sessionFile = path.join(config.root, 'session.jsonl');
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.env.FIXTURE_SESSION_LOG = path.join(config.root, 'sessions.log');
  for (let i = 0; i < 2; i++) {
    const replies = await runPrompt(config, 'Which model?');
    assert.match(textOf(replies), /Using model large/);
  }
  assert.equal(await readFile(config.env.FIXTURE_SESSION_LOG, 'utf8'), 'new\nfork\nnew\n');
  const [first, second] = await recordedPrompts(config);
  assert.deepEqual(first, [{type: 'text', text: 'Which model?'}]);
  assert.match(second[0].text, /^Previous Pi conversation/);
  assert.deepEqual(second.slice(1), first);
  config.env.FIXTURE_FORK_AVAILABLE = '1';
  // --session restores the original project's cwd even when Pi starts in a different directory.
  const launchDir = path.join(config.root, 'other project');
  await mkdir(launchDir);
  assert.match(textOf(await runPrompt({ ...config, root: launchDir }, 'Which model?')), /Using model large/);
  assert.equal(await readFile(config.env.FIXTURE_SESSION_LOG, 'utf8'), 'new\nfork\nnew\nfork\n');
  assert.deepEqual((await recordedPrompts(config))[2], first);
});

test('edited Pi history opens a fresh session with current and historical images in attachment order', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  saveProfile(config.peers, { ...peer, models: peer.models.map((model) => ({ ...model, image: true })) });
  config.extension = path.join(config.root, 'edit-history.mjs');
  await writeFile(config.extension, `export default pi => pi.on('context_with_system', ({ messages }) => {
    if (messages.some(m => m.role === 'assistant')) return {messages: messages.map(m => m.role === 'assistant'
      ? {...m, content: [{type: 'text', text: 'Edited assistant reply'}]} : m)};
  });`);
  const secondImage = { ...userImage, data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' };
  let completed = 0;
  await rpc(config, { type: 'prompt', message: 'Which model?', images: [userImage, secondImage] }, (frame, send) => {
    if (frame.type !== 'agent_end') return;
    assert.equal(frame.messages.at(-1).stopReason, 'stop', frame.messages.at(-1).errorMessage);
    if (++completed === 2) return true;
    send({ type: 'prompt', message: 'Which model?', images: [secondImage] });
  });
  const [first, second] = await recordedPrompts(config);
  assert.deepEqual(first.filter((block) => block.type === 'image'), [userImage, secondImage]);
  assert.deepEqual(second.filter((block) => block.type === 'image'), [userImage, secondImage, secondImage]);
  const history = JSON.parse(second[1].text.slice('Previous Pi conversation (completed history):\n'.length));
  assert.deepEqual(history[0].content, ['Which model?', '[Attached history image 1]', '[Attached history image 2]']);
  assert.deepEqual(history[1].content, ['Edited assistant reply']);
});

test('in-place request hook edits keep the original Pi history for tool continuations', posix, async t => {
  const config = await setup(t);
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.env.FIXTURE_REPLAY_HISTORY = '1';
  config.extension = path.join(config.root, 'edit-request.mjs');
  await writeFile(config.extension, `export default pi => pi.on('before_provider_request', ({payload}) => {
    if (payload.prompt?.at(-1).text === 'Read three times')
      payload.prompt.at(-1).text = 'Inspect updated instructions';
    if (payload.content) payload.content[0].text = 'Redacted result';
  });`);
  await writeFile(path.join(config.root, 'marker.txt'), 'original result');
  const replies = await runPrompt(config, 'Read three times');
  const reply = replies.at(-1);
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.equal((await recordedPrompts(config)).length, 1);
  assert.deepEqual(JSON.parse(textOf([reply])).map(r => r.content[0].text), Array(3).fill('Redacted result'));
});

test('timestamp changes keep a paused ACP prompt open', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.extension = path.join(config.root, 'retime-history.mjs');
  await writeFile(config.extension, `export default pi => pi.on('context_with_system', ({ messages }) => {
    if (messages.some(m => m.role === 'toolResult')) return {messages: messages.map(m => ({...m, timestamp: 1}))};
  });`);
  await writeFile(path.join(config.root, 'marker.txt'), 'original result');
  const replies = await runPrompt(config, 'Read marker.txt');
  assert.equal(replies.at(-1).stopReason, 'stop', replies.at(-1).errorMessage);
  assert.equal((await recordedPrompts(config)).length, 1);
});

test('editing Pi history during a tool call rebuilds from the edited transcript and completed result', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.env.FIXTURE_REPLAY_HISTORY = '1';
  config.extension = path.join(config.root, 'edit-paused-history.mjs');
  await writeFile(config.extension, `export default pi => pi.on('context_with_system', ({ messages }) => {
    if (messages.some(m => m.role === 'toolResult')) return {messages: messages.map(m =>
      m.role === 'user' ? {...m, content: 'Summarize the completed read'} : m)};
  });`);
  await writeFile(path.join(config.root, 'marker.txt'), 'original result');
  let executions = 0;
  const replies = await runPrompt(config, 'Read marker.txt', (event) => {
    if (event.type === 'tool_execution_start') executions++;
  });
  assert.equal(executions, 1);
  const final = replies.at(-1);
  assert.equal(final.stopReason, 'stop', final.errorMessage);
  const history = JSON.parse(textOf([final]));
  assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'toolResult']);
  assert.equal(history[0].content, 'Summarize the completed read');
  assert.deepEqual(history[2].content, ['original result']);
  assert.equal(history[1].content.at(-1).id, history[2].toolCallId);
  assert.equal((await recordedPrompts(config)).length, 2);
});

for (const viaLocal of [false, true]) {
  test(
    'Pi routes completed tools to a new remote model' + (viaLocal ? ' via another provider' : ''),
    posix,
    async (t) => {
      const config = await setup(t);
      configureRouting(config);
      if (viaLocal) config.env.FIXTURE_ROUTE_LOCAL = '1';
      config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
      await writeFile(path.join(config.root, 'marker.txt'), 'first result');
      await writeFile(path.join(config.root, 'second.txt'), 'second result');
      let executions = 0;
      const messages = await runPrompt(config, 'Read marker.txt', (event) => {
        if (event.type === 'tool_execution_start') executions++;
      });
      const final = messages.at(-1);
      assert.equal(final.stopReason, 'stop', final.errorMessage);
      assert.equal(textOf([final]), 'Continued on small');
      assert.equal(executions, viaLocal ? 2 : 1);
      const prompts = await recordedPrompts(config);
      assert.equal(prompts.length, 2);
      const prefix = 'Previous Pi conversation (completed history):\n';
      const history = JSON.parse(
        prompts[1].find((block) => block.text.startsWith(prefix)).text.slice(prefix.length),
      );
      assert.deepEqual(
        history.filter((m) => m.role === 'toolResult').map((m) => m.content),
        viaLocal ? [['first result'], ['second result']] : [['first result']],
      );
      assert.match(prompts[1].at(-1).text, /already ran/);
    },
  );
}

for (const delivery of ['injected', 'promptRequired', 'unsupported']) {
  test('steering precedes the next workspace action: ' + delivery, posix, async (t) => {
    const config = await setup(t);
    config.env.FIXTURE_STEER = delivery;
    config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
    await installWritePolicy(config);
    let approval;
    const messages = await runPrompt(config, 'Write the marker', (frame, send) => {
      if (frame.method === 'confirm') {
        assert.equal(approval, undefined, 'Only the first write should run');
        approval = frame.id;
        send({ type: 'steer', id: 'steer-now', message: 'Follow up', images: [userImage] });
      } else if (frame.type === 'response' && frame.id === 'steer-now') {
        send({ type: 'extension_ui_response', id: approval, confirmed: true });
      }
    });
    assert.ok(approval);
    const reply = messages.at(-1);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    const prompts = await recordedPrompts(config);
    const expected = [{type: 'text', text: 'Follow up'}, imagePlaceholder];
    if (delivery === 'injected') {
      assert.equal(prompts.length, 1);
      assert.deepEqual(JSON.parse(textOf([reply])), expected);
    } else {
      assert.equal(prompts.length, 2);
      assert.deepEqual(prompts[1].slice(-2), expected);
      assert.ok(prompts[1].some((b) => b.text?.includes('Successfully wrote')));
    }
    assert.equal(await readFile(path.join(config.root, 'generated.txt'), 'utf8'), 'Workspace marker');
    await assert.rejects(access(path.join(config.root, 'obsolete.txt')), {code: 'ENOENT'});
  });
}

test('steering receives changed instructions when the MCP request was withdrawn', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.extension = path.join(config.root, 'update-after-cancel.mjs');
  await writeFile(
    config.extension,
    `export default function(pi) {
    pi.on('context_with_system', ({messages}) => {
      if (messages.some(m => m.role === 'toolResult')) return {messages: [
        ...messages, {role: 'system', content: 'Use the updated instructions.', timestamp: Date.now()}
      ]};
    });
  }`,
  );
  await installWritePolicy(config);
  let approval;
  const messages = await runPrompt(config, 'Cancel write', async (frame, send) => {
    if (frame.method === 'confirm') {
      approval = frame.id;
      send({ type: 'steer', id: 'queued', message: 'Follow up' });
    }
    if (frame.type === 'response' && frame.id === 'queued') {
      await withdrawWrite(config);
      send({ type: 'extension_ui_response', id: approval, confirmed: false });
    }
  });
  assert.equal(messages.at(-1).stopReason, 'stop', messages.at(-1).errorMessage);
  const prompts = await recordedPrompts(config);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].some((b) => b.text?.includes('Use the updated instructions.')));
  assert.equal(prompts[1].at(-1).text, 'Follow up');
  await assert.rejects(access(path.join(config.root, 'cancelled.txt')), { code: 'ENOENT' });
});
test('agy terminal quota failure, recovery, and ordinary warning text', posix, async (t) => {
  const config = await setup(t, 'agy');
  const [failed] = await runPrompt(config, 'Quota failure');
  assert.equal(failed.stopReason, 'error');
  assert.match(failed.errorMessage, /exhausted your quota/);
  const [exhausted] = await runPrompt(config, 'Resource exhausted');
  assert.equal(exhausted.stopReason, 'error');
  assert.match(exhausted.errorMessage, /RESOURCE_EXHAUSTED/);
  for (const message of ['Quota recovered', 'Quoted warning']) {
    const [ok] = await runPrompt(config, message);
    assert.equal(ok.stopReason, 'stop');
    assert.ok(textOf([ok]).includes(message === 'Quota recovered' ? 'Recovered' : 'Example warning'));
  }
});
test('custom ACP output is not classified as an agy quota failure', posix, async (t) => {
  const config = await setup(t);
  const [ok] = await runPrompt(config, 'Quota failure');
  assert.equal(ok.stopReason, 'stop');
});
test('one corrupt profile leaves healthy models and the repair menu available', posix, async (t) => {
  const config = await setup(t);
  const name = 'dddddddddddddddd.json';
  await writeFile(path.join(config.peers, name), '{');
  let warned = false,
    selected = false;
  await rpc(config, { type: 'get_available_models', id: 'catalog' }, (frame, send) => {
    if (frame.id === 'catalog') {
      assert.ok(frame.data.models.some((m) => m.id === 'large ' + hostname() && m.provider === 'acp'));
      send({ type: 'prompt', message: '/remote-model', id: 'manage' });
    } else if (frame.type === 'extension_ui_request') {
      if (frame.method === 'notify' && frame.message.includes(name)) warned = true;
      if (frame.method === 'select') {
        const value = frame.options.find((v) => v.includes(name));
        assert.ok(value);
        selected = true;
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (frame.method === 'confirm')
        send({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      else if (selected && frame.method === 'setStatus') return true;
    }
  });
  assert.ok(warned);
  await assert.rejects(access(path.join(config.peers, name)), { code: 'ENOENT' });
  assert.deepEqual(profilesIn(config.peers), [peer]);
});

test(
  'agent exit with inherited output pipes ends the turn and removes its scratch directory',
  posix,
  async (t) => {
    const config = await setup(t);
    const [reply] = await runPrompt(config, 'Exit with inherited pipes');
    assert.equal(reply.stopReason, 'error');
    assert.match(reply.errorMessage, /Agent exited \(4\)/);
    assert.match(reply.errorMessage, /Sign in to the fixture agent to continue/);
    await assertProcessStopped(path.join(config.root, 'descendant.pid'));
    const scratch = await readFile(path.join(config.root, 'scratch'), 'utf8');
    await assert.rejects(access(scratch), { code: 'ENOENT' });
  },
);

test('closing a completed turn stops the agent’s detached background worker', posix, async (t) => {
  const config = await setup(t);
  const [reply] = await runPrompt(config, 'Start a background worker');
  assert.equal(reply.stopReason, 'stop');
  await assertProcessStopped(path.join(config.root, 'descendant.pid'));
});

test('local abort during delivery of a buffered completion takes precedence', posix, async (t) => {
  const config = await setup(t);
  config.extension = path.join(config.root, 'abort-on-done.mjs');
  await writeFile(
    config.extension,
    `export default function (pi) {
    pi.on('provider_stream_event', async (event, ctx) => {
      if (event.data.type === 'done') {
        await new Promise((resolve) => setImmediate(resolve));
        ctx.abort();
      }
    });
  }`,
  );
  const [reply] = await runPrompt(config, 'Which model?');
  assert.equal(reply.stopReason, 'aborted');
});

test('closing ACP stdout ends the turn even while the agent is still running', posix, async (t) => {
  const config = await setup(t);
  const [failed] = await runPrompt(config, 'Close ACP output');
  assert.equal(failed.stopReason, 'error');
  assert.match(failed.errorMessage, /ACP protocol output closed/);
  const [completed] = await runPrompt(config, 'Finish then close ACP output');
  assert.equal(completed.stopReason, 'stop');
});

test('ACP cancellations and refusals retain reported usage', posix, async (t) => {
  const config = await setup(t);
  for (const [prompt, reason, diagnostic] of [
    ['Remote cancellation', 'aborted', /cancelled/],
    ['Remote refusal', 'error', /refusal/],
  ]) {
    const [reply] = await runPrompt(config, prompt);
    assert.equal(reply.stopReason, reason);
    assert.match(reply.errorMessage, diagnostic);
    assert.deepEqual([reply.usage.input, reply.usage.output, reply.usage.totalTokens], [20, 5, 25]);
  }
});

test('agy distinguishes a fragmented weekly quota failure from a quotation', posix, async (t) => {
  const config = await setup(t, 'agy');
  const [failed] = await runPrompt(config, 'Weekly quota');
  assert.equal(failed.stopReason, 'error');
  assert.match(failed.errorMessage, /Exceeded your weekly quota/);
  const [quoted] = await runPrompt(config, 'Split quotation');
  assert.equal(quoted.stopReason, 'stop');
  assert.match(textOf([quoted]), /The example reads:\n⚠ Exceeded your weekly quota/);
});

async function manage(config, select, prompt) {
  const notifications = [];
  let opened = false,
    model,
    catalog;
  return rpc(config, { type: 'prompt', message: '/remote-model' }, (frame, send) => {
    if (frame.type === 'extension_ui_request') {
      if (frame.method === 'select') {
        opened = true;
        const value = select(frame);
        assert.ok(value === undefined || frame.options.includes(value), frame.title);
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (frame.method === 'confirm') {
        send({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      } else if (frame.method === 'notify') {
        notifications.push(frame);
      } else if (opened && frame.method === 'setStatus' && !frame.statusText?.startsWith('Connecting')) {
        send({ type: 'get_state', id: 'state' });
      }
    } else if (frame.id === 'state') {
      model = frame.data.model;
      send({ type: 'get_available_models', id: 'catalog' });
    } else if (frame.id === 'catalog') {
      catalog = frame.data.models;
      if (prompt) send({ type: 'prompt', message: prompt });
      else return { model, catalog, notifications };
    } else if (frame.type === 'agent_end' && catalog) {
      return { model, catalog, notifications, reply: frame.messages.at(-1) };
    }
  });
}
const refresh = (frame) => (frame.title === 'Remote models' ? frame.options[1] : frame.options[0]);

async function changingEffort(t, overrides) {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = '1';
  config.env.FIXTURE_PROMPT_LOG = path.join(config.root, 'prompts.jsonl');
  config.thinking = 'high';
  const thinking = {current: 'high', options: ['low', 'high'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, models: [{...peer.models[0], thinking}]});
  await writeFile(path.join(config.root, 'marker.txt'), 'completed once');
  config.extension = path.join(config.root, 'lower.mjs');
  await writeFile(config.extension, `export default pi => pi.on('tool_call', () => {
    pi.setThinkingLevel('low');
  });`);
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({
    providers: {acp: {modelOverrides: {['large ' + peer.hostname]: overrides}}},
  }));
  return config;
}

test('removing sampling overrides during a tool call restores agent defaults', posix, async t => {
  const config = await changingEffort(t, {
    samplingParamsByThinkingLevel: {high: {temperature: 1, max_output_tokens: 4096}},
  });
  let executions = 0, turns = 0;
  await rpc(config, {type: 'prompt', message: 'Read marker.txt'}, (frame, send) => {
    if (frame.type === 'tool_execution_start') executions++;
    if (frame.type !== 'agent_end') return;
    const reply = frame.messages.at(-1);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(reply.providerThinkingLevel, 'low');
    assert.equal(executions, 1);
    if (++turns === 1) {
      assert.match(textOf([reply]), /completed once/);
      send({type: 'prompt', message: 'Which parameters?'});
    } else {
      const params = Object.fromEntries(JSON.parse(textOf([reply])));
      assert.equal(params.temperature, '0.5');
      assert.equal(params.max_output_tokens, '2048');
      return true;
    }
  });
});

test('ignored parameters do not replay a tool and unchanged overrides survive a new effort', posix, async t => {
  const config = await changingEffort(t, {
    samplingParams: {temperature: 1}, samplingParamsByThinkingLevel: {high: {nonexistent_param: 1}},
  });
  config.env.FIXTURE_RESET_TEMPERATURE = '1';
  let calls = 0;
  const results = await runPrompt(config, 'Read marker.txt', frame => {
    if (frame.type === 'tool_execution_start') calls++;
  });
  assert.equal(results.at(-1).stopReason, 'stop', results.at(-1).errorMessage);
  assert.equal(calls, 1);
  assert.equal((await recordedPrompts(config)).length, 1);
});

test('prompt hook sampling overrides survive a local tool continuation', posix, async t => {
  const config = await changingEffort(t, {});
  config.env.FIXTURE_RESET_TEMPERATURE = '1';
  await writeFile(config.extension, `export default pi => {
    pi.on('before_provider_request', ({payload}) => {
      if (payload.type === 'prompt') {
        payload.parameters.temperature = 1;
        payload.thinking = 'low';
      }
    });
  }`);
  const results = await runPrompt(config, 'Read marker.txt');
  assert.equal(results.at(-1).stopReason, 'stop', results.at(-1).errorMessage);
  assert.deepEqual(results.map(reply => reply.providerThinkingLevel), ['low', 'low']);
  assert.match(textOf(results), /completed once/);
});

for (const level of ['low', 'high']) {
  test('effort changes cannot withdraw a requested setting starting at ' + level, posix, async t => {
    const config = await changingEffort(t, {samplingParams: {temperature: 1}});
    config.thinking = level;
    config.env.FIXTURE_RESET_TEMPERATURE = 'withdraw';
    const replies = await runPrompt(config, 'Read marker.txt');
    assert.equal(replies.at(-1).stopReason, 'error');
    assert.match(replies.at(-1).errorMessage, /did not confirm temperature/);
    assert.equal(replies.filter(reply => reply.stopReason === 'toolUse').length, level === 'high' ? 1 : 0);
  });
}

test('a sampling setting can expose a requested option listed earlier', posix, async t => {
  const config = await changingEffort(t, {samplingParams: {top_p: 0.75, do_sample: true}});
  config.env.FIXTURE_SAMPLING = 'disabled';
  const [reply] = await runPrompt(config, 'Which parameters?');
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.equal(Object.fromEntries(JSON.parse(textOf([reply]))).top_p, '0.75');
});

test('withdrawing a requested sampling option fails in either parameter order', posix, async t => {
  for (const samplingParams of [{do_sample: false, top_p: 0.75}, {top_p: 0.75, do_sample: false}]) {
    const config = await changingEffort(t, {samplingParams});
    config.env.FIXTURE_SAMPLING = 'conditional';
    const [reply] = await runPrompt(config, 'Which parameters?');
    assert.equal(reply.stopReason, 'error');
    assert.match(reply.errorMessage, /did not confirm top_p/);
    await assert.rejects(access(config.env.FIXTURE_PROMPT_LOG), {code: 'ENOENT'});
  }
});

for (const phase of ['initial', 'after-tool']) {
  test('unsolicited sampling changes stop generation: ' + phase, posix, async t => {
    const initial = phase === 'initial';
    const config = await changingEffort(t, {samplingParams: {temperature: initial ? 0.5 : 1}});
    config.env.FIXTURE_TEMPERATURE_DRIFT = phase;
    let calls = 0;
    const replies = await runPrompt(config, 'Read marker.txt', frame => {
      if (frame.type === 'tool_execution_start') calls++;
    });
    assert.equal(replies.at(-1).stopReason, 'error');
    assert.match(replies.at(-1).errorMessage, /changed the requested temperature/);
    assert.equal(calls, initial ? 0 : 1);
  });
}

test('unsolicited mode drift stops the prompt before local tools run', posix, async t => {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = '1';
  config.env.FIXTURE_MODE_DRIFT = '1';
  const mode = {current: 'default', options: ['default', 'plan'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, models: [{...peer.models[0], mode}]});
  await rpc(config, {type: 'prompt', message: '/remote-mode plan'}, (frame, send) => {
    if (frame.method === 'notify') send({type: 'prompt', message: 'Write the marker'});
    assert.notEqual(frame.type, 'tool_execution_start');
    if (frame.type === 'agent_end') {
      assert.match(frame.messages.at(-1).errorMessage, /changed the requested mode/);
      return true;
    }
  });
  await assert.rejects(access(path.join(config.root, 'generated.txt')), {code: 'ENOENT'});
});

test('an effort change cannot silently reset an explicit mode during a tool call', posix, async t => {
  const config = await changingEffort(t, {});
  config.env.FIXTURE_RESET_MODE = '1';
  const mode = {current: 'default', options: ['default', 'plan'].map(value => ({value}))};
  const [p] = profilesIn(config.peers);
  saveProfile(config.peers, {...p, models: p.models.map(m => ({...m, mode}))});
  await rpc(config, {type: 'prompt', message: '/remote-mode plan'}, (frame, send) => {
    if (frame.method === 'notify') send({type: 'prompt', message: 'Read marker.txt'});
    if (frame.type === 'agent_end') {
      const reply = frame.messages.at(-1);
      assert.equal(reply.stopReason, 'error');
      assert.match(reply.errorMessage, /changed the requested mode/);
      return true;
    }
  });
});

test('a withdrawn request drains its completion when an effort change removes an override', posix, async t => {
  const config = await changingEffort(t, {samplingParamsByThinkingLevel: {high: {temperature: 1}}});
  await installWritePolicy(config);
  const results = await runPrompt(config, 'Cancel write', async (frame, send) => {
    if (frame.method !== 'confirm') return;
    await withdrawWrite(config);
    send({type: 'extension_ui_response', id: frame.id, confirmed: true});
  });
  assert.equal(results.at(-1).stopReason, 'stop', results.at(-1).errorMessage);
  assert.match(textOf(results), /Cancellation completed/);
  assert.equal((await recordedPrompts(config)).length, 1);
});

test('a newer opening configuration supersedes an earlier usage size', posix, async t => {
  for (const phase of ['notify', 'response']) {
    const config = await setup(t);
    config.env.FIXTURE_FEATURES = '1';
    config.env.FIXTURE_OPEN_SIZE_CHANGE = phase;
    config.model = 'acp/small ' + peer.hostname;
    saveProfile(config.peers, {...peer, models: [{id: 'small', name: 'Small'}]});
    const [reply] = await runPrompt(config, 'Which model?');
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(profilesIn(config.peers)[0].models[0].contextWindow, 65536, phase);
  }
});

test('cycling a scoped model keeps its observed window and renamed thinking preference', posix, async t => {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = '1';
  const thinking = {current: 'high', options: ['low', 'high', 'xhigh'].map(value => ({value}))};
  saveProfile(config.peers, {...peer, hostname: 'box', models: [
    {...peer.models[0], thinking}, {id: 'small', name: 'Small'},
  ]});
  config.extension = path.join(config.root, 'native.mjs');
  await writeFile(config.extension, `export default pi => { ${localProvider('acp', 'reader')} }`);
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
    JSON.stringify({defaultThinkingLevel: 'low'}));
  config.model = null;
  config.models = 'acp/large box:xhigh,acp/small box';
  let cycles = 0;
  await rpc(config, {type: 'get_state'}, (frame, send) => {
    if (frame.command === 'get_state') {
      assert.equal(frame.data.model.provider, 'acp-remote');
      assert.equal(frame.data.thinkingLevel, 'xhigh');
      send({type: 'prompt', message: 'Which parameters?'});
    } else if (frame.type === 'agent_end') {
      assert.equal(frame.messages.at(-1).stopReason, 'stop', frame.messages.at(-1).errorMessage);
      send({type: 'cycle_model'});
    } else if (frame.command === 'cycle_model') {
      if (++cycles === 1) send({type: 'cycle_model'});
      else {
        assert.equal(frame.data.model.id, 'large box');
        assert.equal(frame.data.model.contextWindow, 32768);
        assert.equal(frame.data.thinkingLevel, 'xhigh');
        return true;
      }
    }
  });
});

test('a confirmed context size supersedes earlier usage until a new report arrives', posix, async t => {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = '1';
  config.env.FIXTURE_OPEN_COST = JSON.stringify({currency: 'USD', amount: 0});
  saveProfile(config.peers, {...peer, models: [{id: 'small', name: 'Small'}]});
  const id = 'small ' + peer.hostname;
  config.model = 'acp/' + id;
  await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({
    providers: {acp: {modelOverrides: {[id]: {samplingParams: {context_size: 65536}}}}},
  }));
  for (const [prompt, expected] of [['Which model?', 65536], ['Which parameters?', 32768]]) {
    const [reply] = await runPrompt(config, prompt);
    assert.equal(reply.stopReason, 'stop', reply.errorMessage);
    assert.equal(profilesIn(config.peers)[0].models[0].contextWindow, expected);
  }
});

test('Pi caches the context window first reported during a prompt', posix, async (t) => {
  const config = await setup(t);
  const [reply] = await runPrompt(config, 'Which parameters?');
  assert.equal(reply.stopReason, 'stop');
  const model = await rpc(config, { type: 'get_state' }, (frame) => {
    if (frame.command === 'get_state') return frame.data.model;
  });
  assert.equal(model.contextWindow, 32768);
  assert.equal(model.maxTokens, 0);
  assert.equal((await manage(config, refresh)).model.contextWindow, 32768);
});

test('agy routes long tool names to Pi and refreshes its eager catalog after local execution', posix, async (t) => {
  const config = await setup(t, 'agy');
  const name = 'mcp__workspace__fetch_the_selected_artifact_and_revision_by_name';
  config.env.FIXTURE_LONG_TOOL = name;
  config.extension = path.join(config.root, 'marker.mjs');
  await writeFile(config.extension, `export default pi => {
    const marker = {
      name: ${JSON.stringify(name)}, label: 'Marker', description: 'Get the marker',
      parameters: {type: 'object', properties: {color: {type: 'string'}}, required: ['color']},
      async execute(id, args) {return {content: [{type: 'text', text: args.color + ' marker retrieved'}], details: {}}}
    };
    pi.registerTool(marker);
    pi.registerTool({...marker, name: 'pi_tool_1'});
    pi.on('session_start', () => {pi.setActiveTools([marker.name, 'pi_tool_1'])});
    pi.on('tool_result', e => {if (e.toolName === marker.name) pi.setActiveTools(['ls'])});
  }`);
  const calls = [];
  const messages = await runPrompt(config, 'Call the marker tool', (frame) => {
    if (frame.type === 'tool_execution_start') calls.push([frame.toolName, frame.args]);
  });
  assert.equal(messages.at(-1).stopReason, 'stop', messages.at(-1).errorMessage);
  assert.deepEqual(calls, [[name, {color: 'green'}], ['ls', {}]]);
  assert.match(textOf([messages.at(-1)]), /marker\.mjs/);
});

test('custom Pi tools use the active schema, local policy, and native image results', posix, async (t) => {
  const config = await setup(t);
  saveProfile(config.peers, { ...peer, models: peer.models.map((m) => ({ ...m, image: true })) });
  config.extension = path.join(config.root, 'custom-tool.mjs');
  await writeFile(
    config.extension,
    `export default (pi) => {
    pi.registerTool({name: 'workspace_marker', label: 'Marker', description: 'Read the test marker',
      parameters: {type: 'object', properties: {}},
      async execute() { return {content: [${JSON.stringify(userImage)}], details: {}}; }});
    pi.on('tool_call', (event) => {
      if (event.toolName === 'workspace_marker' && process.env.DENY_MARKER)
        return {block: true, reason: 'Local marker policy'};
    });
  }`,
  );
  config.tools = 'workspace_marker';
  const result = async () => JSON.parse(textOf([(await runPrompt(config, 'Inspect custom tool')).at(-1)]));
  assert.deepEqual((await result()).response.content, [userImage]);
  config.env.DENY_MARKER = '1';
  const denied = await result();
  assert.equal(denied.response.isError, true);
  assert.match(denied.response.content[0].text, /Local marker policy/);
  config.tools = 'read';
  assert.equal((await result()).advertised, false);
});

test(
  'Pi discovers per-model effort, preserves explicit choices and requires remote confirmation',
  posix,
  async (t) => {
    const config = await setup(t);
    config.env.FIXTURE_FEATURES = 'enabled';
    const { model } = await manage(config, refresh);
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.input, ['text', 'image']);
    assert.equal(model.contextWindow, 32768);
    assert.equal(model.maxTokens, 4096);
    const [saved] = profilesIn(config.peers);
    assert.deepEqual(saved.models.map((item) => item.maxTokens), [1024, 4096]);
    assert.deepEqual(
      saved.models.map((item) => item.thinking.current),
      ['off', 'high'],
    );
    await rpc(config, { type: 'get_state' }, (frame, send) => {
      if (frame.command === 'get_state') {
        assert.equal(frame.data.thinkingLevel, 'high');
        send({ type: 'get_available_thinking_levels' });
      } else if (frame.command === 'get_available_thinking_levels') {
        assert.deepEqual(frame.data.levels, ['low', 'medium', 'high', 'xhigh']);
        send({ type: 'set_thinking_level', level: 'xhigh' });
      } else if (frame.command === 'set_thinking_level') send({ type: 'prompt', message: 'Which effort?' });
      else if (frame.type === 'agent_end') {
        assert.equal(textOf([frame.messages.at(-1)]), 'xhigh');
        assert.equal(frame.messages.at(-1).providerThinkingLevel, 'xhigh');
        return true;
      }
    });
    config.thinking = 'medium';
    const [explicit] = await runPrompt(config, 'Which effort?');
    assert.equal(textOf([explicit]), 'medium');
    config.env.FIXTURE_SAMPLING = '1';
    await writeFile(path.join(config.env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({
      providers: { acp: { modelOverrides: { [model.id]: {
        samplingParams: {max_tokens: 2048, temperature: 1, do_sample: false, top_p: 0.75},
        samplingParamsByThinkingLevel: {
          medium: {max_output_tokens: 4096, top_p: 0},
          xhigh: {max_output_tokens: 4096, top_p: 0, do_sample: true},
        },
      } } } },
    }));
    const [parameters] = await runPrompt(config, 'Which parameters?');
    assert.deepEqual(Object.fromEntries(JSON.parse(textOf([parameters]))), {
      max_output_tokens: '4096', temperature: '1', context_size: '32768', top_p: '0', do_sample: false,
    });
    assert.equal(parameters.usage.cost.total, 0.015);
    assert.equal(parameters.usage.cost.totalFromProvider, true);
    assert.equal(parameters.usage.reasoning, 3);
    config.extension = path.join(config.root, 'request-options.mjs');
    await writeFile(config.extension, `export default pi => pi.registerCommand('sample', {
      handler: async (_, ctx) => {
        const messages = [{role: 'user', content: 'Which parameters?', timestamp: Date.now()}];
        const stream = ctx.modelRegistry.streamSimple(ctx.model, {messages}, {
          reasoning: 'max', temperature: 1, maxTokens: 4096,
          samplingParams: {temperature: 0.5, max_tokens: 2048, top_p: 0.75},
        });
        const reply = await stream.result();
        ctx.ui.notify(reply.errorMessage ?? JSON.stringify({
          effort: reply.providerThinkingLevel, ...Object.fromEntries(JSON.parse(reply.content[0].text)),
        }), 'info');
      },
    });`);
    const requested = await rpc(config, {type: 'prompt', message: '/sample'}, (frame) => {
      if (frame.method === 'notify') return JSON.parse(frame.message);
    });
    assert.deepEqual(requested, {
      effort: 'xhigh', max_output_tokens: '2048', temperature: '0.5', context_size: '32768', top_p: '0.75', do_sample: true,
    });
    config.env.FIXTURE_FEATURES = 'reject';
    const [failed] = await runPrompt(config, 'Which effort?');
    assert.equal(failed.stopReason, 'error');
    assert.match(failed.errorMessage, /did not confirm requested thinking level "medium"/);
  },
);

test('remote mode selection is confirmed before generation and can follow the agent default again', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = 'enabled';
  const mode = {current: 'default', options: ['default', 'plan'].map((value) => ({value}))};
  saveProfile(config.peers, {...peer, models: peer.models.map((model) => ({...model, mode}))});
  async function selectMode(reject) {
    let first = true;
    await rpc(config, {type: 'prompt', message: '/remote-mode'}, (frame, send) => {
      if (frame.method === 'select') {
        assert.ok(frame.options.includes('plan'));
        send({type: 'extension_ui_response', id: frame.id, value: 'plan'});
      } else if (frame.method === 'notify') {
        assert.equal(frame.notifyType, 'info', frame.message);
        send({type: 'prompt', message: 'Which mode?'});
      } else if (frame.type === 'agent_end') {
        const reply = frame.messages.at(-1);
        if (reject) {
          assert.equal(reply.stopReason, 'error');
          assert.match(reply.errorMessage, /did not confirm mode/);
          return true;
        }
        assert.equal(textOf([reply]), first ? 'plan' : 'default');
        if (!first) return true;
        first = false;
        send({type: 'prompt', message: '/remote-mode --reset'});
      }
    });
  }
  await selectMode(false);
  config.env.FIXTURE_REJECT_MODE = '1';
  await selectMode(true);
});

test('refresh clamps a withdrawn effort from the active choice', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_FEATURES = 'enabled';
  const thinking = { current: 'high', options: ['low', 'high', 'max'].map((value) => ({ value })) };
  saveProfile(config.peers, { ...peer, models: peer.models.map((model) => ({ ...model, thinking })) });
  await writeFile(
    path.join(config.env.PI_CODING_AGENT_DIR, 'settings.json'),
    JSON.stringify({ defaultThinkingLevel: 'low' }),
  );
  config.thinking = 'max';
  const { reply } = await manage(config, refresh, 'Which effort?');
  assert.equal(reply.providerThinkingLevel, 'xhigh', reply.errorMessage);
});

for (const [scenario, catalog] of [
  ['missing agy selector', null],
  ['empty agy selector', []],
  [
    'empty model ID',
    [
      { value: 'large', name: 'Large' },
      { value: '', name: 'Bad' },
    ],
  ],
  ['blank model name', [{ value: 'large', name: '  ' }]],
]) {
  test('refresh preserves cached models after ' + scenario, posix, async (t) => {
    const config = await setup(t, 'agy');
    const [before] = profilesIn(config.peers);
    config.env.FIXTURE_CATALOG = JSON.stringify(catalog);
    const result = await manage(config, refresh);
    assert.ok(result.notifications.some((n) => n.notifyType === 'error' && /catalog/i.test(n.message)));
    assert.deepEqual(profilesIn(config.peers), [before]);
    assert.deepEqual(
      result.catalog.filter((m) => m.provider === result.model.provider).map((m) => m.id),
      ['large ' + hostname()],
    );
  });
}

test('custom ACP agents without a selector keep a default entry', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_CATALOG = 'null';
  const { model, reply } = await manage(config, refresh, 'Which model?');
  assert.equal(model.id, 'default ' + hostname());
  assert.equal(reply.stopReason, 'stop');
  const [saved] = profilesIn(config.peers);
  assert.deepEqual(saved.models, [{ id: 'default', name: 'Fixture' }]);
  assert.equal(saved.agentDefault, true);
});

test('refresh distinguishes a literal default model from a cached agent default', posix, async t => {
  const config = await setup(t);
  saveProfile(config.peers, {...peer, agentDefault: true, models: [{id: 'default', name: 'Fixture'}]});
  config.model = 'acp/default ' + peer.hostname;
  config.env.FIXTURE_CATALOG = JSON.stringify([
    {value: 'small', name: 'Small'}, {value: 'default', name: 'Literal default'},
  ]);
  config.extension = path.join(config.root, 'fixed-prompt.mjs');
  await writeFile(config.extension, `export default pi => pi.on('before_agent_start', () =>
    ({systemPrompt: 'Fixed instructions.'}));`);
  const question = {type: 'prompt', message: 'Which model?'};
  let refreshed = false;
  await rpc(config, question, (frame, send) => {
    if (frame.method === 'select') send({type: 'extension_ui_response', id: frame.id, value: refresh(frame)});
    if (frame.method === 'notify') {
      assert.equal(frame.notifyType, 'info', frame.message);
      assert.equal(profilesIn(config.peers)[0].agentDefault, false);
      refreshed = true;
      send(question);
    }
    if (frame.type !== 'agent_end') return;
    assert.equal(textOf([frame.messages.at(-1)]), refreshed ? 'Using model default' : 'Using model small');
    if (refreshed) return true;
    send({type: 'prompt', message: '/remote-model'});
  });
});

test(
  'refresh discovers a delayed catalog and the selected model works in a fresh session',
  posix,
  async (t) => {
    const config = await setup(t);
    const agent = fileURLToPath(new URL('./model-selection-agent.cjs', import.meta.url));
    const delayed = { ...peer, args: [agent, 'slow-selector'] };
    const file = path.join(config.peers, profileKey(peer) + '.json');
    await rm(file);
    saveProfile(config.peers, delayed);
    const { model, reply } = await manage(config, refresh, 'Which model?');
    assert.equal(model.id, 'large ' + hostname());
    assert.equal(textOf([reply]), 'large');
    const [saved] = profilesIn(config.peers);
    assert.deepEqual(
      saved.models.map((entry) => entry.id),
      ['small', 'large'],
    );
    assert.equal(saved.agentDefault, false);
  },
);

test('Pi refresh and model selection follow additions to a populated ACP catalog', posix, async (t) => {
  const config = await setup(t);
  await rm(path.join(config.peers, profileKey(peer) + '.json'));
  const agent = fileURLToPath(new URL('./model-selection-agent.cjs', import.meta.url));
  const partial = { ...peer, args: [agent, 'partial-selector'], models: [{ id: 'small', name: 'Small' }] };
  saveProfile(config.peers, partial);
  config.model = hostname() + '/small';
  const { catalog } = await manage(config, refresh);
  assert.deepEqual(
    catalog
      .filter((m) => m.provider === 'acp')
      .map((m) => m.id)
      .sort(),
    ['large ' + hostname(), 'small ' + hostname()],
  );
  config.model = hostname() + '/large';
  const [reply] = await runPrompt(config, 'Which model?');
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.equal(textOf([reply]), 'large');
});

test('Antigravity refresh and prompting pick up late model announcements', posix, async (t) => {
  const config = await setup(t, 'agy');
  config.env.FIXTURE_DELAYED_SELECTOR = 'partial';
  const { reply } = await manage(config, refresh, 'Which model?');
  const [saved] = profilesIn(config.peers);
  assert.deepEqual(saved.models.map((m) => m.id), ['small', 'large']);
  assert.equal(reply.stopReason, 'stop', reply.errorMessage);
  assert.match(textOf([reply]), /Using model large/);

  config.env.FIXTURE_DELAYED_SELECTOR = 'missing';
  const [next] = await runPrompt(config, 'Which model?');
  assert.equal(next.stopReason, 'stop', next.errorMessage);
  assert.match(textOf([next]), /Using model large/);
});

test('Antigravity shares one catalog deadline between discovery and the first prompt', posix, async (t) => {
  const config = await setup(t, 'agy');
  config.env.FIXTURE_DELAYED_SELECTOR = 'after-deadline';
  const [reply] = await runPrompt(config, 'Which model?');
  assert.equal(reply.stopReason, 'error');
  assert.match(reply.errorMessage, /Model no longer available; refresh the connection/);
});

test('refresh preserves the active model across a hostname change', posix, async (t) => {
  const config = await setup(t);
  saveProfile(config.peers, { ...peer, hostname: 'old-host' });
  config.model = 'old-host/large';
  const { model, reply } = await manage(config, refresh, 'Which model?');
  assert.equal(model.id, 'large old-host');
  assert.match(textOf([reply]), /Using model large/);
});

test('cancelling replacement of a withdrawn active model preserves the old catalog', posix, async (t) => {
  const config = await setup(t);
  config.env.FIXTURE_CATALOG = JSON.stringify([{ value: 'small', name: 'Small' }]);
  const { model, catalog } = await manage(config, (frame) =>
    frame.title.startsWith('Select a replacement') ? undefined : refresh(frame),
  );
  assert.equal(model.id, 'large ' + hostname());
  assert.deepEqual(profilesIn(config.peers), [peer]);
  assert.ok(catalog.some((m) => m.provider === model.provider && m.id === model.id));
});

test('removal closes the idle SSH connection while Pi stays open', posix, async (t) => {
  const config = await setup(t);
  saveProfile(config.peers, { ...peer, host: 'another-peer', hostname: 'alternate' });
  await writeFile(path.join(config.root, 'bin', 'ssh'),
    '#!/bin/sh\necho $$ > ssh.pid\nfor arg do command=$arg; done\nexec sh -c "$command"\n');
  await rpc(config, {type: 'prompt', message: 'Which model?'}, async (frame, send) => {
    if (frame.type === 'agent_end') {
      assert.equal(frame.messages.at(-1).stopReason, 'stop');
      send({type: 'prompt', message: '/remote-model'});
    } else if (frame.method === 'select') {
      const value = frame.title === 'Remote models' ? frame.options.find(s => s.includes(' · peer · '))
        : frame.title.startsWith('Switch models') ? 'acp/large alternate' : 'Remove connection';
      send({type: 'extension_ui_response', id: frame.id, value});
    } else if (frame.method === 'confirm') {
      send({type: 'extension_ui_response', id: frame.id, confirmed: true});
    } else if (frame.method === 'notify') {
      assert.match(frame.message, /^Connection removed/);
      await assertProcessStopped(path.join(config.root, 'ssh.pid'));
      return true;
    }
  });
});

test('removing the selected connection switches Pi before its next prompt', posix, async (t) => {
  const config = await setup(t);
  const alternate = { ...peer, host: 'another-peer', hostname: 'alternate' };
  saveProfile(config.peers, alternate);
  const { model, catalog, reply } = await manage(
    config,
    (frame) => {
      if (frame.title === 'Remote models') return frame.options.find((s) => s.includes(' · peer · '));
      if (frame.title.startsWith('Switch models'))
        return frame.options.find((s) => s === 'acp/large alternate');
      return 'Remove connection';
    },
    'Which model?',
  );
  assert.equal(model.id, 'large alternate');
  assert.match(textOf([reply]), /Using model large/);
  assert.deepEqual(profilesIn(config.peers), [alternate]);
  assert.ok(!catalog.some((m) => m.provider === 'acp' && m.id.endsWith(' ' + peer.hostname)));
});

test('menu selections preserve executable argument boundaries', posix, async (t) => {
  const config = await setup(t);
  const joined = { ...peer, args: [fixture, 'A B'] };
  const split = { ...peer, args: [fixture, 'A', 'B'] };
  for (const p of [joined, split]) saveProfile(config.peers, p);
  config.model = 'remote-' + profileKey(peer) + '/' + hostname() + '/large';
  await manage(config, (frame) => {
    if (frame.title !== 'Remote models') return 'Remove connection';
    assert.equal(new Set(frame.options).size, frame.options.length);
    return frame.options.find((option) => option.includes('"A","B"'));
  });
  assert.deepEqual(profilesIn(config.peers).map(profileKey).sort(), [peer, joined].map(profileKey).sort());
});

test('a stalled admission times out, closes the connection and clears its waiter', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = { controller: new AbortController() };
  let failure;
  const transport = {
    toolRequests: new Map([['stalled', request]]),
    send: (frame) => assert.deepEqual(frame, { type: 'admit_tool', id: 'stalled' }),
    close(error) {
      failure = error;
      Connection.prototype.cancelTool.call(this, 'stalled');
    },
  };
  const pending = Connection.prototype.admitTool.call(transport, 'stalled');
  t.mock.timers.tick(10_000);
  assert.equal(await pending, false);
  assert.match(failure.message, /Timed out/);
  assert.equal(request.resolve, undefined);
});

test(
  'a local abort while awaiting remote admission releases Pi without executing the write',
  posix,
  async (t) => {
    const config = await setup(t);
    // This SSH stand-in keeps the transport alive but never acknowledges admission.
    await writeFile(
      path.join(config.root, 'bin', 'ssh'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const send = (frame) => console.log(JSON.stringify(frame));
let boot = true;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (boot) {
    boot = false;
    return send({ type: 'boot' });
  }
  const frame = JSON.parse(line);
  if (frame.type === 'open') send({ type: 'ready', hostname: 'peer', models: [{ id: 'large', name: 'Large' }] });
  if (frame.type === 'prompt') send({ type: 'tool', name: 'write', id: 'pi-remote-model-stalled',
    args: { path: 'stalled.txt', content: 'unexpected' } });
  if (frame.type === 'admit_tool') fs.writeFileSync(path.join(process.env.REMOTE_MODEL_TEST_DIR, 'waiting'), '');
});
`,
    );
    let abortedAt;
    const replies = await runPrompt(config, 'Request a write', async (frame, send) => {
      if (frame.type !== 'message_end' || frame.message.stopReason !== 'toolUse') return;
      const gate = path.join(config.root, 'waiting');
      for (let i = 0; i < 200; i++) {
        if (
          await access(gate).then(
            () => true,
            () => false,
          )
        )
          break;
        await delay(10);
      }
      await access(gate);
      abortedAt = performance.now();
      send({ type: 'abort' });
    });
    assert.ok(
      abortedAt !== undefined && performance.now() - abortedAt < 5000,
      'Pi waited for the admission timeout',
    );
    assert.ok(!replies.some((m) => m.errorMessage?.includes('Timed out')));
    await assert.rejects(access(path.join(config.root, 'stalled.txt')), { code: 'ENOENT' });
  },
);

test('reusing a selected model and switching back to the initial model on the same ACP session', async (t) => {
  const child = spawn(process.execPath, [path.join(project, 'lib', 'peer.cjs')], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const done = new Promise((resolve) => child.once('close', resolve));
  const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timeout = setTimeout(() => child.kill(), 8000);
  t.after(async () => {
    clearTimeout(timeout);
    child.stdin.end();
    await done;
  });
  const next = async () => {
    const { value, done } = await frames.next();
    assert.equal(done, false, 'Peer closed before the expected frame');
    return JSON.parse(value);
  };
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  assert.equal((await next()).type, 'boot');
  send({ type: 'open', tools: [], profile: { ...peer, command: process.execPath } });
  assert.equal((await next()).type, 'ready');
  for (const model of ['large', 'large', 'small']) {
    send({ type: 'prompt', model, prompt: [{ type: 'text', text: 'Which model?' }] });
    assert.deepEqual(await next(), { type: 'text', text: 'Using model ' + model });
    assert.equal((await next()).reason, 'end_turn');
  }
});

for (const scenario of ['corrupt', 'cancel switch', 'repair during switch', 'unlink failure']) {
  test('removing a loaded connection: ' + scenario, posix, async (t) => {
    const config = await setup(t);
    const alternate = { ...peer, host: 'another-peer', hostname: 'alternate' };
    saveProfile(config.peers, alternate);
    const key = profileKey(peer);
    const connection = peer.hostname;
    const file = path.join(config.peers, key + '.json');
    const damaged = scenario !== 'unlink failure';
    if (!damaged) {
      const thinking = { current: 'high', options: ['low', 'high', 'xhigh'].map((value) => ({ value })) };
      saveProfile(config.peers, { ...peer, models: peer.models.map((model) => ({ ...model, thinking })) });
      config.thinking = 'xhigh';
    }
    let switched = false;
    const notifications = [];
    const result = await rpc(config, { type: 'get_state', id: 'initial' }, async (frame, send) => {
      if (frame.id === 'initial') {
        assert.equal(frame.data.model.provider, 'acp');
        assert.equal(frame.data.model.id, 'large ' + connection);
        if (!damaged) assert.equal(frame.data.thinkingLevel, 'xhigh');
        if (damaged) await writeFile(file, '{');
        send({ type: 'prompt', message: '/remote-model' });
      } else if (frame.method === 'select') {
        let value;
        if (frame.title === 'Remote models') {
          value = frame.options.find((s) => s.includes(damaged ? key : ' · peer · '));
          assert.ok(value);
        } else if (frame.title.startsWith('Switch models')) {
          switched = true;
          if (scenario === 'repair during switch') saveProfile(config.peers, peer);
          if (scenario === 'unlink failure') {
            // A directory at the target reliably fails unlink, even when tests run as root.
            await rm(file);
            await mkdir(file);
          }
          if (scenario !== 'cancel switch') {
            value = frame.options.find((s) => s === 'acp/large alternate');
            assert.ok(value);
          }
        } else value = 'Remove connection';
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (frame.method === 'confirm') {
        send({ type: 'extension_ui_response', id: frame.id, confirmed: true });
      } else if (frame.method === 'notify') {
        notifications.push(frame);
      } else if (switched && frame.method === 'setStatus') {
        send({ type: 'get_state', id: 'after' });
      } else if (frame.id === 'after') {
        if (!damaged) assert.equal(frame.data.thinkingLevel, 'xhigh');
        assert.equal(
          frame.data.model.id,
          'large ' + (scenario === 'corrupt' ? alternate.hostname : connection),
        );
        send({ type: 'get_available_models', id: 'models' });
      } else if (frame.id === 'models') return frame.data.models;
    });
    assert.equal(
      result.some((m) => m.provider === 'acp' && m.id.endsWith(' ' + connection)),
      scenario !== 'corrupt',
    );
    if (scenario === 'corrupt') await assert.rejects(access(file), { code: 'ENOENT' });
    if (scenario === 'cancel switch') assert.equal(await readFile(file, 'utf8'), '{');
    if (scenario === 'repair during switch') assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), peer);
    if (scenario === 'unlink failure')
      assert.ok(
        notifications.some(
          (n) => n.notifyType === 'error' && /directory|connection changed/i.test(n.message),
        ),
      );
  });
}

for (const scenario of ['completed', 'interrupted']) {
  test('late result for a withdrawn write after the ACP session ' + scenario, posix, async (t) => {
    const config = await setup(t);
    config.env.FIXTURE_EXIT_AFTER_CANCEL = scenario;
    config.extension = path.join(config.root, 'wait-for-exit.mjs');
    // Release Pi's result hook only once the helper has finished flushing all frames.
    await writeFile(
      path.join(config.root, 'bin', 'ssh'),
      '#!/bin/sh\nfor arg do command=$arg; done\nsh -c "$command"\nstatus=$?\ntouch "$REMOTE_MODEL_TEST_DIR/exited"\nexit "$status"\n',
    );
    await writeFile(
      config.extension,
      `import { existsSync } from 'node:fs';
      import { setTimeout as delay } from 'node:timers/promises';
      export default function (pi) {
        pi.on('before_provider_request', async (event) => {
          if (!('isError' in event.payload)) return;
          while (!existsSync(${JSON.stringify(path.join(config.root, 'exited'))})) await delay(10);
        });
      }`,
    );
    await installWritePolicy(config);
    const messages = await runPrompt(config, 'Cancel write', async (frame, send) => {
      if (frame.method !== 'confirm') return;
      await withdrawWrite(config);
      send({ type: 'extension_ui_response', id: frame.id, confirmed: false });
    });
    const reply = messages.at(-1);
    assert.equal(messages[0].stopReason, 'toolUse');
    assert.match(textOf([reply]), /Cancellation completed/);
    if (scenario === 'completed') assert.equal(reply.stopReason, 'stop');
    else {
      assert.equal(reply.stopReason, 'error');
      assert.match(reply.errorMessage, /Agent exited \(4\)/);
    }
    await assert.rejects(access(path.join(config.root, 'cancelled.txt')), { code: 'ENOENT' });
  });
}

for (const loaded of [true, false]) {
  test(
    'failed refresh restores the live registration when the cached profile is ' +
      (loaded ? 'missing' : 'new to this process'),
    posix,
    async (t) => {
      const config = await setup(t);
      const target = loaded ? peer : { ...peer, host: 'another-peer', hostname: 'alternate' };
      const connection = target.hostname;
      const file = path.join(config.peers, profileKey(target) + '.json');
      let failed = false;
      const reply = await rpc(config, { type: 'get_available_models', id: 'before' }, async (frame, send) => {
        if (frame.id === 'before') {
          assert.equal(
            frame.data.models.some((m) => m.provider === 'acp' && m.id.endsWith(' ' + connection)),
            loaded,
          );
          if (loaded) await rm(file);
          else saveProfile(config.peers, target);
          send({ type: 'prompt', message: '/remote-model' });
        } else if (frame.method === 'select') {
          let value;
          if (frame.title === 'Remote models')
            value = frame.options.find((v) => v.includes(' · another-peer · '));
          else if (frame.title === 'SSH peer')
            value = frame.options.find((v) => v.startsWith('Enter hostname'));
          else if (frame.title === 'Remote agent') value = 'Custom ACP agent';
          else {
            await rm(file);
            await mkdir(file);
            value = 'Test connection and refresh models';
          }
          assert.ok(value, frame.title);
          send({ type: 'extension_ui_response', id: frame.id, value });
        } else if (frame.method === 'input') {
          const value = frame.title.includes('destination')
            ? target.host
            : frame.title.includes('executable')
              ? target.command
              : JSON.stringify(target.args);
          send({ type: 'extension_ui_response', id: frame.id, value });
        } else if (frame.method === 'confirm') {
          await mkdir(file);
          send({ type: 'extension_ui_response', id: frame.id, confirmed: true });
        } else if (frame.method === 'notify' && frame.notifyType === 'error') {
          assert.match(frame.message, /rename|connection changed/);
          failed = true;
        } else if (failed && frame.method === 'setStatus') {
          send({ type: 'get_available_models', id: 'after' });
        } else if (frame.id === 'after') {
          assert.deepEqual(
            frame.data.models.filter((m) => m.provider === 'acp' && m.id.endsWith(' ' + connection)).map((m) => m.id),
            loaded ? ['large ' + connection] : [],
          );
          send({ type: 'prompt', message: 'Which model?' });
        } else if (frame.type === 'agent_end') return frame.messages.at(-1);
      });
      assert.equal(reply.stopReason, 'stop');
      assert.match(textOf([reply]), /Using model large/);
    },
  );
}

for (const action of ['remove', 'refresh']) {
  test('an in-flight refresh preserves a later ' + action + ' from another Pi', posix, async (t) => {
    const config = await setup(t);
    const alternate = { ...peer, host: 'another-peer', hostname: 'alternate' };
    saveProfile(config.peers, alternate);
    const connection = peer.hostname;
    const concurrent = {
      ...config,
      model: 'alternate/large',
      env: { ...config.env, FIXTURE_CATALOG: JSON.stringify([{ value: 'new', name: 'New' }]) },
    };
    config.env.FIXTURE_CATALOG = JSON.stringify([{ value: 'stale', name: 'Stale' }]);
    const selectPeer = (frame) => frame.options.find((s) => s.includes(' · peer · '));
    let conflict = false;
    await rpc(config, { type: 'prompt', message: '/remote-model' }, async (frame, send) => {
      if (frame.method === 'select') {
        let value;
        if (frame.title === 'Remote models') value = selectPeer(frame);
        else if (frame.title.startsWith('Select a replacement')) {
          // The first process has completed discovery. Let the second one commit before it resumes.
          const { notifications } = await manage(concurrent, (menu) => {
            if (menu.title === 'Remote models') return selectPeer(menu);
            return action === 'remove' ? 'Remove connection' : 'Test connection and refresh models';
          });
          assert.ok(notifications.some((n) => n.notifyType === 'info'));
          value = 'stale';
        } else value = 'Test connection and refresh models';
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (frame.method === 'notify') {
        assert.equal(frame.notifyType, 'error');
        assert.match(frame.message, /connection changed/i);
        conflict = true;
      } else if (conflict && frame.method === 'setStatus') {
        send({ type: 'get_state', id: 'state' });
      } else if (frame.id === 'state') {
        assert.equal(frame.data.model.provider, 'acp');
        assert.equal(frame.data.model.id, 'large ' + connection);
        send({ type: 'get_available_models', id: 'models' });
      } else if (frame.id === 'models') {
        assert.deepEqual(
          frame.data.models.filter((m) => m.provider === 'acp' && m.id.endsWith(' ' + connection)).map((m) => m.id),
          ['large ' + connection],
        );
        return true;
      }
    });
    const persisted = profilesIn(config.peers).find((p) => profileKey(p) === profileKey(peer));
    if (action === 'remove') assert.equal(persisted, undefined);
    else assert.deepEqual(persisted.models, [{ id: 'new', name: 'New' }]);
  });
}
