import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { Connection } from '../lib/connection.js';
import { getDriver, isValidDriver, listDrivers } from '../lib/drivers/index.js';
import {
  connectionName,
  driverName,
  profileKey,
  readProfile,
  removeProfile,
  saveProfile,
  withNameDb,
} from '../lib/profiles.js';
import { sshAliases } from '../lib/ssh-aliases.js';
import {
  createHostKeyAskpass,
  formatSshDisconnectError,
  isHostKeyPrompt,
  isRetryableSshDisconnect,
  isUnknownHostKeyError,
} from '../lib/ssh-askpass.js';
import { boundedJsonPreview } from '../lib/ui-progress.js';

const require = createRequire(import.meta.url);
const peerHelpers = require('../lib/peer.cjs');

test('buildEnv preserves Windows mixed-case Path key and omits empty POSIX PATH entries', () => {
  const winEnv = peerHelpers.buildEnv(
    { Path: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
    'win32',
    'C:\\Users\\dev',
  );
  assert.equal('PATH' in winEnv, false);
  assert.equal(
    winEnv.Path,
    'C:\\Windows\\System32;C:\\Users\\dev\\.local\\bin;C:\\Users\\dev\\AppData\\Local\\agy\\bin',
  );

  const posixEnv = peerHelpers.buildEnv({ PATH: '' }, 'linux', '/home/dev');
  assert.equal(posixEnv.PATH, '/home/dev/.local/bin');
});

test('parseCmdShim unwraps standard npm/pnpm node shims and rejects arbitrary batch scripts', () => {
  const npmShim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  --experimental-sqlite "%dp0%\\node_modules\\agent\\bin\\cli.js" %*',
  ].join('\r\n');
  const parsed = peerHelpers.parseCmdShim(npmShim, '/fake/bin', '/fake/node');
  assert.deepEqual(parsed, {
    command: '/fake/node',
    args: ['--experimental-sqlite', path.resolve('/fake/bin', 'node_modules\\agent\\bin\\cli.js')],
  });

  const tildeShim = '@echo off\r\n"%~dp0node.exe" "%~dp0node_modules\\pkg\\index.mjs" %*\r\n';
  const parsedTilde = peerHelpers.parseCmdShim(tildeShim, '/fake/bin', '/fake/node');
  assert.deepEqual(parsedTilde, {
    command: '/fake/node',
    args: [path.resolve('/fake/bin', 'node_modules\\pkg\\index.mjs')],
  });

  const arbitraryBat = '@echo off\r\ncalc.exe %*\r\n';
  assert.equal(peerHelpers.parseCmdShim(arbitraryBat, '/fake/bin', '/fake/node'), undefined);
});

test('quoteWindowsArgs escapes quotes, spaces, empty args, and trailing backslashes', () => {
  const quoted = peerHelpers.quoteWindowsArgs(['plain', 'two words', '', 'a"b', 'tail\\']);
  assert.equal(quoted, '"plain" "two words" "" "a\\"b" "tail\\\\"');
});

test('aliasTools shortens long agy tool names without collisions and leaves acp untouched', () => {
  const longA = 'a'.repeat(55);
  const longB = 'b'.repeat(55);
  const { list, aliases } = peerHelpers.aliasTools(
    [
      { name: 'pi_tool_1', description: 'existing' },
      { name: longA, description: 'first long' },
      { name: longB, description: 'second long' },
    ],
    'agy',
  );
  assert.equal(list[0].name, 'pi_tool_1');
  assert.equal(list[1].name, 'pi_tool_2');
  assert.equal(list[2].name, 'pi_tool_3');
  assert.equal(aliases.get('pi_tool_2'), longA);
  assert.equal(aliases.get('pi_tool_3'), longB);

  const acp = peerHelpers.aliasTools([{ name: longA, description: 'first' }], 'acp');
  assert.equal(acp.list[0].name, longA);
  assert.equal(acp.aliases.size, 0);
});

test('terminalWarning, outputText, acceptsEvents, tokenCount, and checkWindow handle edge cases', () => {
  assert.equal(peerHelpers.terminalWarning('\n⚠ RESOURCE_EXHAUSTED (code 429): quota\n'), 'RESOURCE_EXHAUSTED (code 429): quota');
  assert.equal(peerHelpers.terminalWarning('Ordinary text mentioning quota exhausted.'), undefined);

  assert.equal(peerHelpers.outputText({ type: 'text', text: 'hello' }), 'hello');
  assert.equal(
    peerHelpers.outputText({ type: 'resource_link', title: 'Doc', uri: 'file:///a', description: 'desc' }),
    'Doc\nfile:///a\ndesc',
  );
  assert.equal(
    peerHelpers.outputText({ type: 'resource', resource: { uri: 'file:///b', mimeType: 'application/pdf' } }),
    '[Binary resource (application/pdf)] file:///b',
  );
  assert.equal(peerHelpers.outputText({ type: 'image', mimeType: 'image/png' }), '[image (image/png)]');

  assert.equal(peerHelpers.acceptsEvents({ headers: { accept: 'application/json, text/event-stream' } }), true);
  assert.equal(peerHelpers.acceptsEvents({ headers: { accept: 'text/event-stream; q=0' } }), false);
  assert.equal(peerHelpers.tokenCount('4096'), 4096);
  assert.equal(peerHelpers.tokenCount('0'), undefined);
  assert.equal(peerHelpers.tokenCount('4096.5'), undefined);
});

test('profiles readProfile, read-first naming, collision retries, and validation', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-profiles-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const peerA = {
    host: 'alice@box',
    driver: 'acp',
    command: 'node',
    args: ['a.js'],
    hostname: 'box',
    models: [{ id: 'm1', name: 'M1' }],
  };
  const peerB = { ...peerA, host: 'bob@box', args: ['b.js'] };
  saveProfile(dir, peerA);
  const keyA = profileKey(peerA);
  const revisions = new Map();
  const loaded = readProfile(dir, keyA, revisions);
  assert.deepEqual(loaded, peerA);
  assert.ok(revisions.get(keyA + '.json'));
  assert.equal(readProfile(dir, '0000000000000000'), undefined);
  assert.throws(() => readProfile(dir, '../bad'), /Invalid connection key/);
  assert.throws(() => removeProfile(dir, '../bad'), /Invalid connection key/);

  const [nameA, nameB, cachedA] = withNameDb(dir, (db) => [
    connectionName(dir, peerA, () => false, db),
    connectionName(dir, peerB, () => false, db),
    connectionName(dir, peerA, () => false, db),
  ]);
  assert.equal(nameA, 'box');
  assert.equal(nameB, 'box-bob');
  assert.equal(cachedA, 'box');

  const retired = new Set();
  assert.equal(driverName(dir, 'acp', () => false, retired), 'acp');
  assert.equal(driverName(dir, 'acp', (id) => id === 'acp', retired), 'acp-remote');
  assert.ok(retired.has('acp'));
});

test('sshAliases skips oversized Include files cleanly', async (t) => {
  const sshDir = await mkdtemp(path.join(tmpdir(), 'pi-ssh-cap-'));
  t.after(() => rm(sshDir, { recursive: true, force: true }));
  await mkdir(path.join(sshDir, 'conf.d'));
  await writeFile(path.join(sshDir, 'config'), 'Include conf.d/*\nHost small-box\n');
  await writeFile(path.join(sshDir, 'conf.d', 'huge.conf'), 'Host huge-box\n' + ' '.repeat(1100 * 1024));
  await writeFile(path.join(sshDir, 'conf.d', 'ok.conf'), 'Host ok-box\n');
  const aliases = sshAliases(sshDir);
  assert.deepEqual(aliases.sort(), ['ok-box', 'small-box']);
});

test('boundedJsonPreview caps giant payloads and handles circular references', () => {
  const giant = { path: 'a.txt', content: 'x'.repeat(200_000) };
  const preview = boundedJsonPreview(giant, 160);
  assert.ok(preview.length <= 160);
  assert.match(preview, /^\{"path":"a\.txt","content":"x+/);

  const giantKey = { ['k'.repeat(200_000)]: 1 };
  assert.ok(boundedJsonPreview(giantKey, 160).length <= 160);
  assert.equal(boundedJsonPreview([() => {}, 1n, undefined], 160), '[null,1,null]');

  const circular = { name: 'loop' };
  circular.self = circular;
  assert.equal(boundedJsonPreview(circular, 160), '{"name":"loop","self":"[Circular]"}');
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

test('ssh-askpass distinguishes unknown vs changed host keys and bridges host-key prompts safely', async (t) => {
  assert.equal(isUnknownHostKeyError(new Error('SSH connection ended (255). Host key verification failed.')), true);
  assert.equal(
    isUnknownHostKeyError(
      'SSH connection ended (255). @@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@ Host key verification failed.',
    ),
    false,
  );
  assert.equal(
    isUnknownHostKeyError('Host key for buildbox has changed and you have requested strict checking. Host key verification failed.'),
    false,
  );
  assert.equal(
    isUnknownHostKeyError('Offending ED25519 key in /home/u/.ssh/known_hosts:1\nHost key verification failed.'),
    false,
  );
  assert.equal(
    isUnknownHostKeyError(
      'WARNING: REVOKED HOST KEY DETECTED! The ED25519 host key for buildbox is marked as revoked.\nHost key verification failed.',
    ),
    false,
  );
  assert.equal(
    isUnknownHostKeyError('POSSIBLE DNS SPOOFING DETECTED!\nHost key verification failed.'),
    false,
  );
  assert.equal(
    isUnknownHostKeyError(
      'No ED25519 host key is known for buildbox and you have requested strict checking.\nHost key verification failed.',
    ),
    false,
  );
  assert.equal(isUnknownHostKeyError('Permission denied (publickey).'), false);

  const changedErr = formatSshDisconnectError(
    'alice@buildbox',
    255,
    '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.',
  );
  assert.equal(changedErr.code, 'SSH_HOST_KEY_CHANGED');
  assert.equal(isUnknownHostKeyError(changedErr), false);
  assert.equal(isRetryableSshDisconnect(changedErr), false);
  assert.match(changedErr.message, /REMOTE HOST IDENTIFICATION HAS CHANGED/);
  assert.match(changedErr.message, /ssh-keygen -R buildbox/);

  const unknownErr = formatSshDisconnectError('buildbox', 255, 'Host key verification failed.');
  assert.equal(unknownErr.code, 'SSH_HOST_KEY_UNKNOWN');
  assert.equal(isUnknownHostKeyError(unknownErr), true);
  assert.equal(isRetryableSshDisconnect(unknownErr), false);
  assert.match(unknownErr.message, /buildbox/);
  assert.match(unknownErr.message, /\/remote-model/);

  const revokedErr = formatSshDisconnectError(
    'buildbox',
    255,
    'WARNING: REVOKED HOST KEY DETECTED!\nHost key verification failed.',
  );
  assert.equal(revokedErr.code, 'SSH_HOST_KEY_REVOKED');
  assert.equal(isUnknownHostKeyError(revokedErr), false);
  assert.equal(isRetryableSshDisconnect(revokedErr), false);

  const strictErr = formatSshDisconnectError(
    'buildbox',
    255,
    'No ED25519 host key is known for buildbox and you have requested strict checking.\nHost key verification failed.',
  );
  assert.equal(strictErr.code, 'SSH_HOST_KEY_STRICT');
  assert.equal(isUnknownHostKeyError(strictErr), false);
  assert.equal(isRetryableSshDisconnect(strictErr), false);

  const authErr = formatSshDisconnectError('alice@buildbox', 255, 'Warning: banner\nPermission denied (publickey).');
  assert.equal(authErr.code, 'SSH_AUTH_FAILED');
  assert.equal(isRetryableSshDisconnect(authErr), false);
  assert.match(authErr.message, /Permission denied \(publickey\)/);

  const unreachableErr = formatSshDisconnectError('buildbox', 255, 'ssh: connect to host buildbox port 22: Connection refused');
  assert.equal(unreachableErr.code, 'SSH_UNREACHABLE');
  assert.equal(isRetryableSshDisconnect(unreachableErr), true);
  assert.match(unreachableErr.message, /Could not reach SSH host "buildbox"/);

  const droppedErr = formatSshDisconnectError('buildbox', 255, 'client_loop: send disconnect: Broken pipe');
  assert.equal(droppedErr.code, 'SSH_DISCONNECTED');
  assert.equal(isRetryableSshDisconnect(droppedErr), true);
  assert.match(droppedErr.message, /interrupted/);

  const eofErr = formatSshDisconnectError('buildbox', null, '');
  assert.equal(isRetryableSshDisconnect(eofErr), true);
  assert.match(eofErr.message, /SSH protocol output closed/);

  assert.equal(isRetryableSshDisconnect(Object.assign(new Error('login needed'), { code: 'AUTH_REQUIRED' })), false);
  assert.equal(isRetryableSshDisconnect(new Error('plain error')), false);

  const samplePrompt =
    "The authenticity of host 'buildbox (10.0.0.5)' can't be established.\n" +
    'ED25519 key fingerprint is: SHA256:testfingerprint123.\n' +
    'Are you sure you want to continue connecting (yes/no/[fingerprint])? ';
  assert.equal(isHostKeyPrompt(samplePrompt), true);
  assert.equal(isHostKeyPrompt("The authenticity of host 'buildbox (10.0.0.5)' can't be established."), false);
  assert.equal(isHostKeyPrompt("user@buildbox's password: "), false);
  assert.equal(isHostKeyPrompt("Enter passphrase for key '/home/u/.ssh/id_ed25519': "), false);

  const events = [];
  let accept = true;
  const bridge = await createHostKeyAskpass({
    onPrompt: async (prompt, dialogSignal) => {
      assert.equal(dialogSignal.aborted, false);
      events.push(['prompt', prompt]);
      return accept;
    },
    onPromptStart: () => events.push(['start']),
    onPromptEnd: () => events.push(['end']),
  });
  t.after(() => bridge.close());

  // Unauthorized request is rejected.
  const badAuth = await fetch(bridge.env.PI_REMOTE_ASKPASS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
    body: JSON.stringify({ prompt: samplePrompt }),
  });
  assert.equal(badAuth.status, 403);

  // Non-host-key prompt is rejected even with valid auth.
  const badPrompt = await fetch(bridge.env.PI_REMOTE_ASKPASS_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + bridge.env.PI_REMOTE_ASKPASS_TOKEN,
    },
    body: JSON.stringify({ prompt: "user@buildbox's password: " }),
  });
  assert.equal(badPrompt.status, 403);

  const runHelper = (prompt, extraEnv = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(bridge.env.SSH_ASKPASS, [prompt], {
        env: { ...bridge.env, ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
    });

  // Loopback askpass bypasses HTTP_PROXY even when NODE_USE_ENV_PROXY=1 is set.
  const accepted = await runHelper(samplePrompt, {
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    http_proxy: 'http://127.0.0.1:1',
  });
  assert.deepEqual(accepted, { code: 0, stdout: 'yes\n' });
  assert.equal(bridge.promptCount, 1);
  assert.equal(bridge.declined, false);

  accept = false;
  const declined = await runHelper(samplePrompt);
  assert.deepEqual(declined, { code: 0, stdout: 'no\n' });
  assert.equal(bridge.promptCount, 2);
  assert.equal(bridge.declined, true);
  assert.deepEqual(events, [
    ['start'],
    ['prompt', samplePrompt.trim()],
    ['end'],
    ['start'],
    ['prompt', samplePrompt.trim()],
    ['end'],
  ]);

  const askpassDir = path.dirname(bridge.env.SSH_ASKPASS);
  bridge.close();
  if (process.platform !== 'win32') assert.equal(existsSync(askpassDir), false);

  // Closing the bridge while a prompt is open aborts its dialogSignal without marking declined.
  let abortedDuringPrompt = false;
  let releasePrompt;
  let dialogStarted;
  const startedPromise = new Promise((resolve) => {
    dialogStarted = resolve;
  });
  const abortBridge = await createHostKeyAskpass({
    onPrompt: async (_prompt, dialogSignal) => {
      dialogSignal.addEventListener('abort', () => {
        abortedDuringPrompt = true;
        releasePrompt?.();
      });
      dialogStarted();
      await new Promise((resolve) => {
        releasePrompt = resolve;
      });
      return false;
    },
  });
  t.after(() => abortBridge.close());
  const inFlight = fetch(abortBridge.env.PI_REMOTE_ASKPASS_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + abortBridge.env.PI_REMOTE_ASKPASS_TOKEN,
    },
    body: JSON.stringify({ prompt: samplePrompt }),
  }).catch(() => {});
  await startedPromise;
  abortBridge.close();
  await inFlight;
  assert.equal(abortedDuringPrompt, true);
  assert.equal(abortBridge.declined, false);
});

test('driver registry exposes pi, claude, codex, agy, and acp with expected descriptors', () => {
  const ids = listDrivers().map((d) => d.id);
  assert.deepEqual(ids, ['pi', 'claude', 'codex', 'agy', 'acp']);
  assert.equal(isValidDriver('pi'), true);
  assert.equal(isValidDriver('claude'), true);
  assert.equal(isValidDriver('codex'), true);
  assert.equal(isValidDriver('agy'), true);
  assert.equal(isValidDriver('acp'), true);
  assert.equal(isValidDriver('unknown'), false);
  assert.equal(getDriver('pi').rebuildOnToolChange, false);
  assert.equal(getDriver('pi').auth, null);
  assert.equal(getDriver('claude').rebuildOnToolChange, true);
  assert.equal(getDriver('claude').auth.mode, 'auth_code');
  assert.ok(getDriver('claude').auth.allowedOrigins.includes('https://claude.ai'));
  assert.ok(getDriver('claude').auth.allowedOrigins.includes('https://platform.claude.com'));
  assert.equal(getDriver('codex').rebuildOnToolChange, true);
  assert.equal(getDriver('codex').auth.mode, 'device_code');
  assert.equal(getDriver('agy').auth.mode, 'auth_code');
  assert.ok(getDriver('codex').auth.allowedOrigins.includes('https://auth.openai.com'));
  assert.equal(getDriver('acp').auth, null);
});

test('acpDriver.promptProfile rejects non-array or non-string JSON args before confirmation', async () => {
  const acp = getDriver('acp');
  for (const badRaw of ['123', '{}', '["--acp", 42]', '["ok\\u0000bad"]']) {
    let confirmed = false;
    const answers = ['/usr/bin/agent', badRaw];
    await assert.rejects(
      acp.promptProfile(
        {
          input: async () => answers.shift(),
          confirm: async () => {
            confirmed = true;
            return true;
          },
        },
        'buildbox',
      ),
      /Arguments must be a JSON array of strings/,
    );
    assert.equal(confirmed, false);
  }
});

test('codex peer helpers map models, dynamic tools, inputs, tool results, and token usage deltas', () => {
  const args = peerHelpers.codexLaunchArgs({ args: ['--extra'] });
  assert.equal(args[0], 'app-server');
  assert.ok(args.includes('features.shell_tool=false'));
  assert.ok(args.includes('features.unified_exec=false'));
  assert.ok(args.includes('web_search="disabled"'));
  assert.ok(args.includes('approvals_reviewer="user"'));
  assert.equal(args.at(-1), '--extra');

  const model = peerHelpers.mapCodexModel({
    id: 'gpt-5-codex',
    displayName: 'GPT-5 Codex',
    inputModalities: ['text', 'image'],
    defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'fast' },
      { reasoningEffort: 'medium', description: 'balanced' },
      { reasoningEffort: 'high', description: 'deep' },
    ],
  });
  assert.deepEqual(model, {
    id: 'gpt-5-codex',
    name: 'GPT-5 Codex',
    image: true,
    thinking: {
      current: 'medium',
      options: [
        { value: 'low', name: 'low' },
        { value: 'medium', name: 'medium' },
        { value: 'high', name: 'high' },
      ],
    },
  });

  const tools = peerHelpers.mapDynamicTools([
    { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
  ]);
  assert.deepEqual(tools, [
    {
      type: 'function',
      name: 'read',
      description: 'Read file',
      inputSchema: { type: 'object', properties: {} },
    },
  ]);

  const input = peerHelpers.mapPromptInput([
    { type: 'text', text: 'hello' },
    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
  ]);
  assert.deepEqual(input, [
    { type: 'text', text: 'hello', text_elements: [] },
    { type: 'image', url: 'data:image/png;base64,AAAA' },
  ]);

  const items = peerHelpers.mapToolContentItems(
    [
      { type: 'text', text: 'file content' },
      { type: 'image', mimeType: 'image/png', data: 'BBBB' },
    ],
    'Updated instructions',
  );
  assert.deepEqual(items, [
    { type: 'inputText', text: 'file content' },
    { type: 'inputImage', imageUrl: 'data:image/png;base64,BBBB' },
    { type: 'inputText', text: 'Updated instructions' },
  ]);

  const delta = peerHelpers.mapTokenUsage(
    {
      inputTokens: 1200,
      cachedInputTokens: 300,
      cacheWriteInputTokens: 50,
      outputTokens: 400,
      reasoningOutputTokens: 150,
      totalTokens: 1600,
    },
    {
      inputTokens: 500,
      cachedInputTokens: 100,
      cacheWriteInputTokens: 0,
      outputTokens: 100,
      reasoningOutputTokens: 50,
      totalTokens: 600,
    },
  );
  assert.deepEqual(delta, {
    inputTokens: 700,
    cachedReadTokens: 200,
    cachedWriteTokens: 50,
    outputTokens: 300,
    thoughtTokens: 100,
    totalTokens: 1000,
  });
  // Negative delta returns undefined so caller can fall back to last-call breakdown.
  assert.equal(
    peerHelpers.mapTokenUsage({ inputTokens: 10, totalTokens: 10 }, { inputTokens: 20, totalTokens: 20 }),
    undefined,
  );
});

test('claude peer helpers map launch args, auth, models, prompt content, usage, context window, and tool permissions', () => {
  assert.deepEqual(peerHelpers.claudeLaunchArgs({}, { login: true }), ['auth', 'login']);

  const discArgs = peerHelpers.claudeLaunchArgs({ args: ['--extra'] }, { discoverOnly: true });
  assert.ok(discArgs.includes('--output-format'));
  assert.ok(discArgs.includes('--tools='));
  assert.ok(discArgs.includes('--strict-mcp-config'));
  assert.ok(discArgs.includes('--setting-sources='));
  assert.ok(discArgs.includes('--disable-slash-commands'));
  assert.ok(discArgs.includes('--no-chrome'));
  assert.ok(discArgs.includes('--permission-prompt-tool=stdio'));
  assert.ok(discArgs.includes('--no-session-persistence'));
  assert.equal(discArgs.at(-1), '--extra');

  const forkArgs = peerHelpers.claudeLaunchArgs({}, { forkFrom: 'sess-parent', sessionId: 'sess-fork' });
  assert.ok(forkArgs.includes('--resume=sess-parent'));
  assert.ok(forkArgs.includes('--fork-session'));
  assert.ok(forkArgs.includes('--session-id=sess-fork'));

  // Flag-shaped forkFrom must be rejected to prevent CLI option injection.
  const injectedArgs = peerHelpers.claudeLaunchArgs(
    {},
    { forkFrom: '--dangerously-skip-permissions', sessionId: 'sess-safe' },
  );
  assert.equal(injectedArgs.some((a) => a.startsWith('--resume')), false);
  assert.equal(injectedArgs.includes('--fork-session'), false);
  assert.equal(injectedArgs.includes('--dangerously-skip-permissions'), false);
  assert.ok(injectedArgs.includes('--session-id=sess-safe'));

  assert.equal(peerHelpers.isSafeSessionId('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(peerHelpers.isSafeSessionId('--tools=default'), false);
  assert.equal(peerHelpers.isSafeSessionId('-r'), false);
  assert.equal(peerHelpers.isSafeSessionId('bad id'), false);

  const sessArgs = peerHelpers.claudeLaunchArgs({}, { sessionId: 'sess-new' });
  assert.ok(sessArgs.includes('--session-id=sess-new'));

  const longToolName = 'x'.repeat(50);
  const aliased = peerHelpers.aliasClaudeTools([
    { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
    { name: 'pi_tool_1', description: 'Existing reserved name' },
    { name: 'fs.read', description: 'Dotted tool' },
    { name: longToolName, description: 'Overlong tool', inputSchema: { properties: { a: { type: 'string' } } } },
  ]);
  assert.deepEqual(
    aliased.list.map((t) => t.name),
    ['read', 'pi_tool_1', 'pi_tool_2', 'pi_tool_3'],
  );
  assert.equal(aliased.aliases.get('pi_tool_2'), 'fs.read');
  assert.equal(aliased.aliases.get('pi_tool_3'), longToolName);
  assert.deepEqual(aliased.list[1].inputSchema, { type: 'object', properties: {} });
  assert.equal(aliased.list[3].inputSchema.type, 'object');

  assert.equal(
    peerHelpers.extractClaudeLoginUrl(
      '\x1b[32mVisit:\x1b[0m \x1b]8;;https://claude.ai/oauth/authorize?x=1\x07https://claude.ai/oauth/authorize?x=1\x1b]8;;\x07.',
    ),
    'https://claude.ai/oauth/authorize?x=1',
  );
  assert.equal(
    peerHelpers.extractClaudeLoginUrl('https://evil.example/oauth/authorize?x=1'),
    undefined,
  );
  assert.equal(
    peerHelpers.extractClaudeLoginUrl('https://user:pass@claude.ai/oauth/authorize?x=1'),
    undefined,
  );

  assert.equal(peerHelpers.isClaudeAuthenticated({ tokenSource: 'none', apiProvider: 'firstParty' }), false);
  assert.equal(
    peerHelpers.isClaudeAuthenticated({ apiKeySource: 'none', tokenSource: 'none', apiProvider: 'firstParty' }),
    false,
  );
  assert.equal(peerHelpers.isClaudeAuthenticated({ apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' }), true);
  assert.equal(peerHelpers.isClaudeAuthenticated({ email: 'dev@example.com', apiProvider: 'firstParty' }), true);
  assert.equal(peerHelpers.isClaudeAuthenticated({ apiProvider: 'bedrock' }), true);
  assert.equal(peerHelpers.isClaudeAuthenticated({ apiProvider: 'vertex' }), true);

  const model = peerHelpers.mapClaudeModel({
    value: 'sonnet',
    displayName: 'Sonnet',
    supportsThinkingOff: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
  });
  assert.deepEqual(model, {
    id: 'sonnet',
    name: 'Sonnet',
    image: true,
    thinking: {
      current: 'high',
      options: [
        { value: 'off', name: 'off' },
        { value: 'low', name: 'low' },
        { value: 'medium', name: 'medium' },
        { value: 'high', name: 'high' },
        { value: 'max', name: 'max' },
      ],
    },
  });

  assert.deepEqual(
    peerHelpers.mapClaudePromptContent([
      { type: 'text', text: 'inspect' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    ]),
    [
      { type: 'text', text: 'inspect' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ],
  );

  assert.deepEqual(
    peerHelpers.mapClaudeUsage({
      input_tokens: 100,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 25,
      output_tokens: 75,
      output_tokens_details: { thinking_tokens: 30 },
    }),
    {
      inputTokens: 100,
      cachedReadTokens: 50,
      cachedWriteTokens: 25,
      outputTokens: 75,
      thoughtTokens: 30,
      totalTokens: 250,
    },
  );

  assert.equal(
    peerHelpers.extractContextWindow({ 'claude-sonnet-5-5': { contextWindow: 200000 } }, 'claude-sonnet-5-5'),
    200000,
  );
  assert.equal(
    peerHelpers.extractContextWindow(
      {
        'claude-haiku-helper': { contextWindow: 100000 },
        'claude-opus-5-5': { contextWindow: 1000000 },
      },
      'claude-opus-5-5',
      'default',
    ),
    1000000,
  );
  // Ambiguous multi-model usage with no matching key must not persist an arbitrary model's window.
  assert.equal(
    peerHelpers.extractContextWindow(
      {
        'claude-haiku-helper': { contextWindow: 100000 },
        'claude-sonnet-helper': { contextWindow: 200000 },
      },
      'default',
      'default',
    ),
    undefined,
  );

  const allowed = new Set(['read', 'write']);
  assert.equal(
    peerHelpers.isAllowedClaudeTool({ tool_name: 'mcp__pi_workspace__read', mcp_server: { name: 'pi_workspace' } }, allowed),
    true,
  );
  assert.equal(peerHelpers.isAllowedClaudeTool({ tool_name: 'Bash' }, allowed), false);
  assert.equal(peerHelpers.isAllowedClaudeTool({ tool_name: 'mcp__other__read' }, allowed), false);
  assert.equal(peerHelpers.isAllowedClaudeTool({ tool_name: 'mcp__pi_workspace__exec' }, allowed), false);
  assert.equal(
    peerHelpers.isAllowedClaudeTool({ tool_name: 'mcp__pi_workspace__read', mcp_server: { name: 'evil' } }, allowed),
    false,
  );
});

test('pi peer helpers map launch args, models, thinking clamping, prompts, LF framing, and usage', () => {
  const discArgs = peerHelpers.piLaunchArgs({ args: ['--offline'] }, { discoverOnly: true });
  assert.ok(discArgs.includes('--mode'));
  assert.ok(discArgs.includes('rpc'));
  assert.ok(discArgs.includes('--no-builtin-tools'));
  assert.ok(discArgs.includes('--no-extensions'));
  assert.ok(discArgs.includes('--no-mcp'));
  assert.ok(discArgs.includes('--no-skills'));
  assert.ok(discArgs.includes('--no-prompt-templates'));
  assert.ok(discArgs.includes('--no-themes'));
  assert.ok(discArgs.includes('--no-context-files'));
  assert.ok(discArgs.includes('--no-approve'));
  assert.ok(discArgs.includes('--no-session'));
  assert.equal(discArgs.at(-1), '--offline');

  const forkArgs = peerHelpers.piLaunchArgs(
    {},
    {
      forkFrom: '01a279b7-3173-712f-b183-e680f8ecaf02',
      sessionDir: '/tmp/sess',
      bridgeExtension: '/tmp/ext.mjs',
    },
  );
  assert.ok(forkArgs.includes('-e'));
  assert.ok(forkArgs.includes('/tmp/ext.mjs'));
  assert.equal(forkArgs[forkArgs.indexOf('--session-dir') + 1], '/tmp/sess');
  assert.equal(forkArgs[forkArgs.indexOf('--fork') + 1], '01a279b7-3173-712f-b183-e680f8ecaf02');

  // Flag-shaped forkFrom must be rejected to prevent CLI option injection.
  const injected = peerHelpers.piLaunchArgs({}, { forkFrom: '--tools=bash', sessionDir: '/tmp/sess' });
  assert.equal(injected.some((a) => a.startsWith('--fork')), false);
  assert.equal(injected.includes('--tools=bash'), false);

  assert.deepEqual(peerHelpers.splitPiModelId('openrouter/anthropic/claude-sonnet-4'), {
    provider: 'openrouter',
    modelId: 'anthropic/claude-sonnet-4',
  });
  assert.equal(peerHelpers.splitPiModelId('no-slash'), undefined);

  const thinkModel = peerHelpers.mapPiModel({
    provider: 'anthropic',
    id: 'claude-sonnet-4',
    name: 'Claude Sonnet 4',
    reasoning: true,
    input: ['text', 'image'],
    contextWindow: 200000,
    maxTokens: 16384,
  });
  assert.equal(thinkModel.id, 'anthropic/claude-sonnet-4');
  assert.equal(thinkModel.name, 'Claude Sonnet 4');
  assert.equal(thinkModel.image, true);
  assert.equal(thinkModel.contextWindow, 200000);
  assert.equal(thinkModel.maxTokens, 16384);
  assert.equal(thinkModel.thinking.current, 'medium');
  assert.ok(thinkModel.thinking.options.some((o) => o.value === 'xhigh'));

  const plainModel = peerHelpers.mapPiModel({
    provider: 'ollama',
    id: 'qwen3',
    name: 'Qwen 3',
    reasoning: false,
    input: ['text'],
  });
  assert.equal(plainModel.id, 'ollama/qwen3');
  assert.equal(plainModel.image, false);
  assert.equal(plainModel.thinking, undefined);

  assert.equal(peerHelpers.clampPiThinkingLevel('xhigh', ['off', 'minimal', 'low', 'medium', 'high']), 'high');
  assert.equal(peerHelpers.clampPiThinkingLevel('low', ['off', 'minimal', 'low', 'medium', 'high']), 'low');
  // Unsorted levels still pick the lowest recognized level when requested is below all options.
  assert.equal(peerHelpers.clampPiThinkingLevel('off', ['high', 'low']), 'low');

  assert.deepEqual(
    peerHelpers.mapPiPromptInput([
      { type: 'text', text: 'first' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'text', text: 'second' },
    ]),
    {
      message: 'first\nsecond',
      images: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
    },
  );

  // Strict LF-only reader must not split on U+2028/U+2029 inside JSON strings.
  const stream = new PassThrough();
  const lines = [];
  peerHelpers.attachLfLineReader(stream, (line) => lines.push(line));
  stream.write('{"text":"a\u2028b\u2029c"}\r\n{"n":2}\n');
  stream.end();
  assert.deepEqual(lines, ['{"text":"a\u2028b\u2029c"}', '{"n":2}']);

  assert.deepEqual(
    peerHelpers.mapPiUsage([
      {
        usage: {
          input: 100,
          cacheRead: 20,
          cacheWrite: 10,
          output: 40,
          reasoning: 15,
          totalTokens: 170,
          cost: { total: 0.012, totalFromProvider: true },
        },
      },
      {
        usage: {
          input: 50,
          cacheRead: 30,
          cacheWrite: 0,
          output: 20,
          reasoning: 5,
          totalTokens: 100,
          cost: { total: 0.008, totalFromProvider: true },
        },
      },
    ]),
    {
      usage: {
        inputTokens: 150,
        cachedReadTokens: 50,
        cachedWriteTokens: 10,
        outputTokens: 60,
        thoughtTokens: 20,
        totalTokens: 270,
      },
      cost: 0.02,
    },
  );

  // Separate reasoning > output keeps totalTokens consistent with turn.js separate-cache math.
  assert.deepEqual(
    peerHelpers.mapPiUsage([
      {
        usage: {
          input: 100,
          cacheRead: 20,
          cacheWrite: 0,
          output: 0,
          reasoning: 50,
          totalTokens: 170,
        },
      },
    ]),
    {
      usage: {
        inputTokens: 100,
        cachedReadTokens: 20,
        cachedWriteTokens: 0,
        outputTokens: 0,
        thoughtTokens: 50,
        totalTokens: 170,
      },
      cost: undefined,
    },
  );
});

test('resolvePiSessionDir rejects symlink parent directories without creating targets through them', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-sessdir-sym-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateBase = path.join(dir, 'state');
  const outside = path.join(dir, 'outside');
  const fallback = path.join(dir, 'fallback');
  await mkdir(stateBase, { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(fallback, { recursive: true });
  await symlink(outside, path.join(stateBase, 'pi-remote-model'));

  const prev = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = stateBase;
  try {
    const resolved = peerHelpers.resolvePiSessionDir(fallback);
    assert.equal(resolved, path.join(fallback, 'pi-sessions'));
    assert.equal(existsSync(path.join(outside, 'pi-sessions')), false);
  } finally {
    if (prev === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prev;
  }
});

test('deliverAuthLink copies unbroken OAuth URL via clip.exe first on WSL, saves single-line file, never emits OSC 8, and stays side-effect-free in non-TTY', async () => {
  const {
    buildOsc52Sequence,
    clipboardCandidates,
    deliverAuthLink,
  } = await import('../lib/auth-ui.js');

  const longUrl =
    'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=123&code_challenge=abc&scope=openid';

  // Non-TTY (RPC / tests): plain text only, never touches clipboard/stdout/disk.
  let sideEffects = 0;
  const nonTty = deliverAuthLink(
    { url: longUrl, instructions: 'Sign in to agy on ai.' },
    {
      isTTY: false,
      writeStdout: () => {
        sideEffects++;
      },
      runClipboard: () => {
        sideEffects++;
        return true;
      },
      saveTempFile: () => {
        sideEffects++;
        return undefined;
      },
    },
  );
  assert.equal(sideEffects, 0);
  assert.equal(nonTty.copied, false);
  assert.equal(nonTty.message, 'Sign in to agy on ai.\n' + longUrl);

  // WSL2 (WSLg): clip.exe must be prioritized BEFORE wl-copy/xclip even when WAYLAND_DISPLAY/DISPLAY are set.
  assert.deepEqual(
    clipboardCandidates('linux', { WSL_DISTRO_NAME: 'Ubuntu', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' })[0],
    ['clip.exe', []],
  );

  // TTY on WSL: copies unbroken URL via clip.exe, emits OSC 52 under WT_SESSION, writes clean single-line file, never emits OSC 8.
  const clips = [];
  const osc = [];
  const wslRes = deliverAuthLink(
    { url: longUrl, instructions: 'Open this URL on ai.' },
    {
      isTTY: true,
      platform: 'linux',
      env: { WSL_DISTRO_NAME: 'Ubuntu', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0', WT_SESSION: 'wt-1' },
      runClipboard: (cmd, args, input) => {
        clips.push([cmd, args, input]);
        return true;
      },
      writeStdout: (seq) => osc.push(seq),
    },
  );
  try {
    assert.equal(wslRes.copied, true);
    assert.equal(wslRes.copyMethod, 'native');
    assert.deepEqual(clips, [['clip.exe', [], longUrl]]);
    assert.equal(osc.length, 1);
    assert.equal(osc[0], buildOsc52Sequence(longUrl, { WT_SESSION: 'wt-1' }));
    assert.ok(wslRes.message.includes('Sign-in URL copied to clipboard'));
    assert.equal(wslRes.message.includes('\x1b]8;;'), false, 'Must not emit OSC 8 sequences into Pi notify text');
    assert.ok(wslRes.urlFile && existsSync(wslRes.urlFile));
    const savedUrl = (await readFile(wslRes.urlFile, 'utf8')).trim();
    assert.equal(savedUrl, longUrl);
  } finally {
    wslRes.cleanup();
  }
  assert.equal(existsSync(wslRes.urlFile), false, 'Temp URL file must be deleted on cleanup');

  // Headless Linux over SSH + tmux: OSC 52 tmux passthrough succeeds without spawning any GUI tool.
  const headlessOsc = [];
  const headlessRes = deliverAuthLink(
    { url: longUrl, instructions: 'Open this URL on ai.' },
    {
      isTTY: true,
      platform: 'linux',
      env: { SSH_CONNECTION: '1 2 3 4', TMUX: '/tmp/tmux' },
      runClipboard: () => false,
      writeStdout: (seq) => headlessOsc.push(seq),
      saveTempFile: () => undefined,
    },
  );
  assert.equal(headlessRes.copied, true);
  assert.equal(headlessRes.copyMethod, 'osc52');
  assert.ok(headlessOsc[0].startsWith('\x1bPtmux;\x1b\x1b]52;c;'));

  assert.deepEqual(clipboardCandidates('darwin', {}), [['pbcopy', []]]);
  assert.deepEqual(clipboardCandidates('win32', {}), [['clip', []]]);
});
