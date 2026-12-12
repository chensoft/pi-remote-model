// A deterministic ACP agent for exercising the client, peer, and MCP round trip.
const { createInterface } = require('node:readline');
const assert = require('node:assert/strict');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
if (process.argv.includes('--version')) {
  console.log('1.5.27');
  process.exit(0);
}
if (process.argv.includes('--login')) {
  console.log('https://accounts.google.com/fixture');
  createInterface({ input: process.stdin }).once('line', (line) => {
    if (line !== 'fixture-code') process.exit(1);
    if (process.env.FIXTURE_AUTH_FILE) fs.writeFileSync(process.env.FIXTURE_AUTH_FILE, 'signed in');
    process.exit(0);
  });
  return;
}
let sessionId = 'test';
const chunk = (text) =>
  send({
    method: 'session/update',
    params: {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });
async function* eventMessages(response) {
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const events = buffer.split('\n\n');
    buffer = events.pop();
    for (const event of events) {
      const data = event.split('\n').find((line) => line.startsWith('data: {'));
      if (data) yield JSON.parse(data.slice(6));
    }
  }
}
let server,
  configOptions,
  model = 'small',
  injectedSteering;
const topPOption = () => ({id: 'top_p', type: 'select', category: 'model_config', currentValue: '1',
  options: ['0', '0.75', '1'].map((value) => ({value, name: value}))});
function updateThinkingSelector() {
  if (!process.env.FIXTURE_FEATURES) return;
  const values = model === 'large' ? ['low', 'medium', 'high', 'xhigh'] : ['off', 'low'];
  configOptions.splice(1, configOptions.length, {
    type: 'select', category: 'thought_level', id: 'effort-' + model,
    currentValue: model === 'large' ? 'high' : 'off', options: values.map((value) => ({ value, name: value })),
  });
  const budgets = model === 'large' ? ['2048', '4096'] : ['512', '1024'];
  for (const [id, options] of [['max_output_tokens', budgets], ['context_size', ['32768', '65536']], ['temperature', ['0.5', '1']]]) {
    configOptions.push({type: 'select', category: 'model_config', id, currentValue: options[0],
      options: options.map((value) => ({ value, name: value }))});
  }
  configOptions.push({
    id: 'workflow', type: 'select', category: 'mode', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }],
  });
  if (process.env.FIXTURE_SAMPLING) {
    const enabled = process.env.FIXTURE_SAMPLING !== 'disabled';
    if (enabled) configOptions.push(topPOption());
    configOptions.push({id: 'do_sample', type: 'boolean', category: 'model_config', currentValue: enabled});
  }

}
async function handle(m) {
  let result;
  switch (m.method) {
    case 'initialize':
      if (process.env.FIXTURE_SAMPLING) assert.deepEqual(m.params.clientCapabilities.session.configOptions.boolean, {});
      result = {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: !!process.env.FIXTURE_FEATURES } },
        agentInfo: { name: 'Fixture' },
      };
      if (process.env.FIXTURE_SESSION_LOG)
        result.agentCapabilities.sessionCapabilities = { systemPrompt: {}, fork: {} };
      if (['injected', 'promptRequired'].includes(process.env.FIXTURE_STEER))
        result._meta = {steering: {supported: true}};
      break;
    case '_session/steering':
      assert.equal(m.params._meta.steering.idleBehavior, 'promptRequired');
      if (process.env.FIXTURE_STEER === 'injected') injectedSteering = m.params.prompt;
      result = {outcome: process.env.FIXTURE_STEER};
      break;
    case 'session/fork':
      assert.equal(m.params.sessionId, 'test');
      fs.appendFileSync(process.env.FIXTURE_SESSION_LOG, 'fork\n');
      if (!process.env.FIXTURE_FORK_AVAILABLE)
        return send({id: m.id, error: {code: -32002, message: 'Session expired'}});
      sessionId = 'forked';
      // Use the same model and tool configuration for the new independent session.
    case 'session/new':
      if (process.env.FIXTURE_AUTH_FILE && !fs.existsSync(process.env.FIXTURE_AUTH_FILE))
        return send({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
      if (process.env.FIXTURE_OPEN_COST) {
        send({method: 'session/update', params: {sessionId, update: {sessionUpdate: 'usage_update',
          used: 0, size: 32768, cost: JSON.parse(process.env.FIXTURE_OPEN_COST)}}});
      }
      if (process.env.FIXTURE_SESSION_LOG) {
        assert.equal(m.params.systemPrompt.mode, 'append');
        assert.ok(m.params.systemPrompt.content[0].text);
        if (m.method === 'session/new') fs.appendFileSync(process.env.FIXTURE_SESSION_LOG, 'new\n');
      }
      server = m.params.mcpServers[0].url;
      result = {
        sessionId,
        configOptions: [
          {
            type: 'select',
            id: 'model',
            currentValue: 'small',
            options: [
              { value: 'small', name: 'Small' },
              { value: 'large', name: 'Large' },
            ],
          },
        ],
      };
      if (process.env.FIXTURE_CATALOG) {
        const models = JSON.parse(process.env.FIXTURE_CATALOG);
        if (models === null) delete result.configOptions;
        else result.configOptions[0].options = models;
      }
      configOptions = result.configOptions;
      updateThinkingSelector();
      if (process.env.FIXTURE_OPEN_SIZE_CHANGE) {
        const announce = update => send({method: 'session/update', params: {sessionId, update}});
        announce({sessionUpdate: 'config_option_update', configOptions});
        announce({sessionUpdate: 'usage_update', size: 32768, used: 0});
        configOptions.find(o => o.id === 'context_size').currentValue = '65536';
        if (process.env.FIXTURE_OPEN_SIZE_CHANGE === 'notify')
          announce({sessionUpdate: 'config_option_update', configOptions});
      }
      const initialSelector = process.env.FIXTURE_DELAYED_SELECTOR;
      if (initialSelector) {
        const partial = [{ ...configOptions[0], options: configOptions[0].options.slice(0, 1) }];
        const announce = (options) => {
          send({
            method: 'session/update',
            params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: options } },
          });
        };
        result.configOptions = initialSelector === 'partial' ? partial : undefined;
        const late = initialSelector === 'after-deadline';
        if (!result.configOptions) setTimeout(() => announce(partial), late ? 3000 : 850);
        setTimeout(() => announce(configOptions), late ? 6500 : 1500);
      }
      break;
    case 'session/set_config_option':
      if (m.params.configId === 'workflow') {
        const mode = configOptions.find((o) => o.id === 'workflow');
        if (!process.env.FIXTURE_REJECT_MODE) mode.currentValue = m.params.value;
        result = { configOptions };
        break;
      }
      if (process.env.FIXTURE_FEATURES && configOptions.some((o) => o.id === m.params.configId && o.category === 'model_config')) {
        const parameter = configOptions.find((o) => o.id === m.params.configId);
        if (parameter.type === 'boolean') {
          assert.equal(m.params.type, 'boolean');
          assert.equal(typeof m.params.value, 'boolean');
        } else assert.ok(parameter.options.some((o) => o.value === m.params.value));
        parameter.currentValue = m.params.value;
        if (parameter.id === 'do_sample' && ['conditional', 'disabled'].includes(process.env.FIXTURE_SAMPLING)) {
          if (parameter.currentValue) configOptions.push(topPOption());
          else configOptions = configOptions.filter(o => o.id !== 'top_p');
        }
        result = { configOptions };
        break;
      }
      if (m.params.configId === 'effort-' + model && process.env.FIXTURE_FEATURES) {
        assert.ok(configOptions[1].options.some((o) => o.value === m.params.value));
        if (process.env.FIXTURE_FEATURES !== 'reject') configOptions[1].currentValue = m.params.value;
        if (process.env.FIXTURE_RESET_TEMPERATURE === 'withdraw')
          configOptions = configOptions.filter(o => o.id !== 'temperature');
        else if (process.env.FIXTURE_RESET_TEMPERATURE)
          configOptions.find(o => o.id === 'temperature').currentValue = '0.5';
        if (process.env.FIXTURE_RESET_MODE)
          configOptions.find(o => o.id === 'workflow').currentValue = 'default';
        result = { configOptions };
        break;
      }
      if (model === m.params.value) throw new Error('Model was redundantly selected');
      model = m.params.value;
      configOptions[0].currentValue = model;
      updateThinkingSelector();
      result = { configOptions };
      break;
    case 'session/prompt': {
      if (process.env.FIXTURE_PROMPT_LOG)
        fs.appendFileSync(process.env.FIXTURE_PROMPT_LOG, JSON.stringify(m.params.prompt) + '\n');
      const prompt = m.params.prompt.findLast(block => block.type === 'text')?.text;
      const changeSetting = (id, value) => {
        configOptions.find(o => o.id === id).currentValue = value;
        send({method: 'session/update', params: {sessionId, update: {
          sessionUpdate: 'config_option_update', configOptions,
        }}});
      };
      if (process.env.FIXTURE_MODE_DRIFT || process.env.FIXTURE_TEMPERATURE_DRIFT === 'initial') {
        if (process.env.FIXTURE_MODE_DRIFT) changeSetting('workflow', 'default');
        else changeSetting('temperature', '1');
        await delay(30);
      }
      if (prompt?.startsWith('Account for ')) {
        const {cost, warning} = JSON.parse(prompt.slice('Account for '.length));
        send({method: 'session/update', params: {sessionId, update: {
          sessionUpdate: 'usage_update', used: 8, size: 32768, cost,
        }}});
        chunk(warning ? '\n⚠ You have exhausted your quota\n' : 'Finished');
        result = {stopReason: 'end_turn', usage: {
          inputTokens: 100, cachedReadTokens: 40, cachedWriteTokens: 20,
          outputTokens: 10, thoughtTokens: 2, totalTokens: 110,
        }};
        break;
      }
      if (prompt === 'Which mode?') {
        chunk(configOptions.find((o) => o.id === 'workflow').currentValue);
        result = { stopReason: 'end_turn' };
        break;
      }
      if (process.env.FIXTURE_ROUTED && model === 'small') {
        chunk('Continued on ' + model);
        result = { stopReason: 'end_turn' };
        break;
      }
      if (prompt === 'Replay tool history' ||
          (prompt?.includes('The recorded tool calls already ran.') && process.env.FIXTURE_REPLAY_HISTORY)) {
        const prefix = 'Previous Pi conversation (completed history):\n';
        const history = m.params.prompt.find((b) => b.text?.startsWith(prefix));
        chunk(history.text.slice(prefix.length));
        result = { stopReason: 'end_turn' };
        break;
      }
      if (prompt === 'Which parameters?') {
        send({method:'session/update', params:{sessionId,update:{sessionUpdate:'usage_update',size:32768,used:12,cost:{amount:0.015,currency:'USD'}}}});
        chunk(JSON.stringify(configOptions.filter((o) => o.category === 'model_config').map((o) => [o.id, o.currentValue])));
        result = {stopReason:'end_turn',usage:{inputTokens:12,outputTokens:6,thoughtTokens:3,totalTokens:18}};
        break;
      }
      if (prompt === 'Which effort?') {
        chunk(configOptions[1].currentValue);
        result = { stopReason: 'end_turn' };
        break;
      }
      if (prompt === 'Which model?') {
        chunk('Using model ' + model);
        result = { stopReason: 'end_turn' };
        if (process.env.FIXTURE_USAGE) result.usage = JSON.parse(process.env.FIXTURE_USAGE);
        break;
      }
      if (model !== 'large') throw new Error('Pi model choice was not applied');
      if (prompt === 'Close ACP output' || prompt === 'Finish then close ACP output') {
        if (prompt.startsWith('Finish')) send({ id: m.id, result: { stopReason: 'end_turn' } });
        process.stdout.end(() => {
          try {
            fs.closeSync(1);
          } catch (error) {
            if (error.code !== 'EBADF') throw error;
          }
        });
        setTimeout(() => process.exit(8), 30000);
        return;
      }
      if (prompt === 'Stream ACP output') {
        for (const update of JSON.parse(process.env.FIXTURE_OUTPUT)) {
          send({ method: 'session/update', params: { sessionId, update } });
        }
        result = { stopReason: 'end_turn' };
        break;
      }
      if (prompt === 'Remote cancellation' || prompt === 'Remote refusal') {
        result = {
          stopReason: prompt === 'Remote cancellation' ? 'cancelled' : 'refusal',
          usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
        };
        break;
      }
      if (prompt === 'Exit with inherited pipes' || prompt === 'Start a background worker') {
        const background = prompt === 'Start a background worker';
        const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          detached: background,
          stdio: background ? 'ignore' : 'inherit',
        });
        descendant.unref();
        fs.writeFileSync(
          path.join(process.env.REMOTE_MODEL_TEST_DIR, 'descendant.pid'),
          String(descendant.pid),
        );
        fs.writeFileSync(path.join(process.env.REMOTE_MODEL_TEST_DIR, 'scratch'), process.cwd());
        if (background) {
          result = { stopReason: 'end_turn' };
          break;
        }
        fs.writeSync(2, 'Sign in to the fixture agent to continue.\n');
        process.exit(4);
      }
      if (prompt === 'Split quotation' || prompt === 'Weekly quota') {
        if (prompt === 'Split quotation') chunk('The example reads:');
        chunk('\n⚠ Exceeded your ');
        chunk('weekly quota\n');
        result = { stopReason: 'end_turn' };
        break;
      }
      if (prompt === 'Resource exhausted') {
        chunk('\n⚠ RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).\n');
        result = { stopReason: 'end_turn' };
        break;
      }
      if (['Quota failure', 'Quota recovered', 'Quoted warning'].includes(prompt)) {
        chunk(
          prompt === 'Quoted warning'
            ? 'Example warning: ⚠ You have exhausted your quota'
            : '\n⚠ You have exhausted your quota\n',
        );
        if (prompt === 'Quota recovered') chunk('Recovered and finished.');
        result = { stopReason: 'end_turn' };
        break;
      }
      if (m.params.prompt.some((block) => block.text === 'Follow up')) {
        assert.ok(m.params.prompt.some((b) => b.text?.startsWith('Previous Pi conversation')));
        chunk('Follow-up received with Pi history.');
        result = { stopReason: 'end_turn' };
        break;
      }
      if (['Cancel write', 'Disconnect write', 'Cancel running command'].includes(prompt)) {
        const running = prompt === 'Cancel running command';
        const controller = new AbortController();
        const request = fetch(server, {
          method: 'POST',
          signal: controller.signal,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'write-request',
            method: 'tools/call',
            params: running
              ? {
                  name: 'bash',
                  arguments: { command: 'echo $$ > started.txt; exec sleep 30' },
                }
              : { name: 'write', arguments: { path: 'cancelled.txt', content: 'unexpected' } },
          }),
        })
          .then((r) => r.json())
          .catch((e) => ({ error: { message: e.message } }));
        const gate = path.join(process.env.REMOTE_MODEL_TEST_DIR, running ? 'started.txt' : 'release');
        while (!fs.existsSync(gate)) await delay(10);
        if (prompt !== 'Disconnect write') {
          await fetch(server, {
            method: 'POST',
            body: JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/cancelled',
              params: { requestId: 'write-request' },
            }),
          });
        } else controller.abort();
        await request;
        fs.writeFileSync(gate + '.ack', 'cancelled');
        chunk('Cancellation completed.');
        if (process.env.FIXTURE_EXIT_AFTER_CANCEL) {
          const completed = process.env.FIXTURE_EXIT_AFTER_CANCEL === 'completed';
          if (completed) send({ id: m.id, result: { stopReason: 'end_turn' } });
          process.stdout.end(() => process.exit(completed ? 0 : 4));
          return;
        }
        result = { stopReason: 'end_turn' };
        break;
      }
      let nextMcpId = 0;
      const call = async (method, params) => {
        const notification = method.startsWith('notifications/');
        const r = await fetch(server, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-11-25',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: notification ? undefined : ++nextMcpId,
            method,
            params,
          }),
        });
        if (notification) {
          assert.equal(r.status, 202);
          return;
        }
        return (await r.json()).result;
      };
      if (prompt === 'Inspect changed tools') {
        const { capabilities } = await call('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'fixture', version: '1' },
        });
        await call('notifications/initialized');
        const available = await call('tools/list', {});
        const transport = process.env.FIXTURE_TOOL_EVENTS;
        const standalone =
          transport === 'standalone'
            ? await fetch(server, {
                headers: { Accept: 'text/event-stream' },
                signal: AbortSignal.timeout(5000),
              })
            : undefined;
        const read = await fetch(server, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: transport === 'json' ? 'application/json' : 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'read-file',
            method: 'tools/call',
            params: { name: 'read', arguments: { path: 'marker.txt' } },
          }),
        });
        const events = [];
        if (read.headers.get('content-type')?.startsWith('application/json')) {
          assert.equal((await read.json()).result.isError, false);
          if (standalone?.ok) {
            for await (const message of eventMessages(standalone)) {
              events.push(message);
              break;
            }
          }
        } else {
          assert.equal(standalone, undefined, 'A tool update should use only one stream');
          for await (const message of eventMessages(read)) events.push(message);
          const response = events.pop();
          assert.equal(response.id, 'read-file');
          assert.equal(response.result.isError, false);
        }
        let cached = available;
        if (transport === 'json') {
          assert.equal(read.headers.get('content-type'), 'application/json');
          cached = await call('tools/list', {});
        } else if (capabilities.tools.listChanged) {
          assert.deepEqual(events, [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }]);
          cached = await call('tools/list', {});
        }
        const listed = cached.tools.some((tool) => tool.name === 'ls')
          ? await call('tools/call', { name: 'ls', arguments: { path: '.' } })
          : undefined;
        chunk(
          JSON.stringify({
            before: available.tools.map((t) => t.name),
            after: cached.tools.map((t) => t.name),
            listing: listed?.content,
          }),
        );
        result = { stopReason: 'end_turn' };
        break;
      }
      const available = await call('tools/list', {});
      if (process.env.FIXTURE_LONG_TOOL) {
        if (prompt === 'Call the marker tool') {
          assert.equal(available.tools.length, 2);
          assert.ok(available.tools.some((t) => t.name === 'pi_tool_1'));
          const marker = available.tools.find((t) => t.description.includes(process.env.FIXTURE_LONG_TOOL));
          assert.match(marker.name, /^[A-Za-z0-9_-]{1,47}$/);
          assert.deepEqual(marker.inputSchema.required, ['color']);
          await call('tools/call', {name: marker.name, arguments: {color: 'green'}});
          throw new Error('agy continued with the obsolete tool catalog');
        }
        assert.deepEqual(available.tools.map((t) => t.name), ['ls']);
        const history = m.params.prompt.find((b) => b.text?.startsWith('Previous Pi conversation'));
        assert.ok(history.text.includes('green marker retrieved'));
        const listing = await call('tools/call', {name: 'ls', arguments: {}});
        chunk(listing.content[0].text);
        result = {stopReason: 'end_turn'};
        break;
      }
      if (prompt === 'Inspect custom tool') {
        const advertised = available.tools.some((t) => t.name === 'workspace_marker');
        const response = advertised && await call('tools/call', { name: 'workspace_marker', arguments: {} });
        chunk(JSON.stringify({ advertised, response }));
        result = { stopReason: 'end_turn' };
        break;
      }
      if (!available.tools.some((t) => t.name === 'read')) throw new Error('Pi read tool was not advertised');
      if (prompt === 'Inspect image result') {
        const read = await call('tools/call', { name: 'read', arguments: { path: 'marker.png' } });
        chunk(JSON.stringify(read));
        result = { stopReason: 'end_turn' };
        break;
      }
      if (prompt === 'Inspect updated instructions') {
        const results = [];
        for (let i = 0; i < 3; i++) {
          results.push(await call('tools/call', { name: 'read', arguments: { path: 'marker.txt' } }));
        }
        chunk(JSON.stringify(results));
        result = { stopReason: 'end_turn' };
        break;
      }
      const wantsWrite = m.params.prompt.at(-1)?.text === 'Write the marker';
      const read = await call(
        'tools/call',
        wantsWrite
          ? { name: 'write', arguments: { path: 'generated.txt', content: 'Workspace marker' } }
          : { name: 'read', arguments: { path: 'marker.txt' } },
      );
      if (process.env.FIXTURE_STEER && wantsWrite) {
        if (injectedSteering) chunk(JSON.stringify(injectedSteering));
        else await call('tools/call', { name: 'write', arguments: {path: 'obsolete.txt', content: 'Old plan'} });
        result = {stopReason: 'end_turn'};
        break;
      }
      const text = read.content.map((b) => b.text).join('');
      if (process.env.FIXTURE_TEMPERATURE_DRIFT === 'after-tool') changeSetting('temperature', '0.5');
      if (process.env.FIXTURE_RESET_TEMPERATURE === '1')
        assert.equal(configOptions.find(o => o.id === 'temperature').currentValue, '1');
      send({
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Local tool returned ' + text },
          },
        },
      });
      result = { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 5 } };
      break;
    }
    default:
      throw new Error('Unknown ACP request ' + m.method);
  }
  send({ id: m.id, result });
}
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  handle(m).catch((e) => send({ id: m.id, error: { code: -32603, message: e.message } }));
});
