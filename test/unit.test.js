import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Connection } from '../lib/connection.js';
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
  assert.ok(winEnv.Path.includes('C:\\Windows\\System32'));
  assert.ok(winEnv.Path.includes('agy'));
  assert.ok(winEnv.Path.includes('.local'));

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
