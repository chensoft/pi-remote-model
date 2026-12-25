import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkProfile } from '../lib/connection.js';
import { saveProfile } from '../lib/profiles.js';
import { sshAliases } from '../lib/ssh-aliases.js';

test('the SSH picker finds literal aliases from OpenSSH includes and equals syntax', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-ssh-aliases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sshDir = join(root, '.ssh');
  await mkdir(join(sshDir, 'config fragments'), { recursive: true });
  await writeFile(
    join(sshDir, 'config'),
    [
      'Host = direct "quoted" build+gpu lab/dev rack#1 !except *.example test? -flag # ignore these words',
      'Include "config fragments/*.conf" absent.conf',
      'Host=other',
    ].join('\n'),
  );
  await writeFile(join(sshDir, 'config fragments', 'peer.conf'), 'Host included\nInclude ~/.ssh/nested\n');
  await writeFile(join(sshDir, 'nested'), 'host=nested direct\nInclude config\n');
  const aliases = sshAliases(sshDir);
  assert.deepEqual(aliases, [
    'direct',
    'quoted',
    'build+gpu',
    'lab/dev',
    'rack#1',
    'included',
    'nested',
    'other',
  ]);
  const profile = { driver: 'acp', command: 'agent', args: [] };
  for (const host of [...aliases, 'alice+ci@corp.example@build+gpu', 'corp/alice@build+gpu']) {
    assert.doesNotThrow(() => checkProfile({ ...profile, host }));
  }
  for (const host of [
    '-oProxyCommand=example',
    'alice@-flag',
    '@peer',
    'alice@',
    'peer\narg',
    'peer;arg',
    ['peer'],
  ]) {
    assert.throws(() => checkProfile({ ...profile, host }), /SSH host alias/);
  }
});

test('the SSH picker follows OpenSSH quoting and escapes in Host and Include', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-ssh-quoting-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'conf.d'));
  await writeFile(join(dir, 'team hosts'), 'Host spaced');
  await writeFile(join(dir, "team's"), 'Host apostrophe');
  await writeFile(join(dir, '#peers'), 'Host hash');
  await writeFile(join(dir, 'conf.d', 'peer'), 'Host nested');
  await writeFile(
    join(dir, 'config'),
    [
      'Include team\\ hosts "team\\\'s" "#peers" # ignored',
      process.platform === 'win32' ? 'Include conf.d\\peer' : 'Include conf.d/peer',
      'Host build"box" rack#1 "#lab" # skip me',
    ].join('\n'),
  );
  assert.deepEqual(sshAliases(dir), ['spaced', 'apostrophe', 'hash', 'nested', 'buildbox', 'rack#1', '#lab']);
});

test('a Windows domain-qualified account is accepted only in the login portion', () => {
  const check = (host) => checkProfile({ host, driver: 'acp', command: 'agent', args: [] });
  const account = 'CONTOSO\\alice@buildbox';
  if (process.platform === 'win32') assert.doesNotThrow(() => check(account));
  else assert.throws(() => check(account), /SSH host alias/);
  for (const host of ['\\alice@buildbox', 'CONTOSO\\@buildbox', 'a\\b\\c@host', 'alice@host\\peer']) {
    assert.throws(() => check(host), /SSH host alias/);
  }
});

test(
  'a catalog change points scoped Pi users to the current picker view',
  {
    skip: process.platform === 'win32',
    timeout: 20000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pi-scoped-picker-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dir = join(root, 'pi');
    const project = fileURLToPath(new URL('../', import.meta.url));
    const fixture = fileURLToPath(new URL('./fixture-agent.cjs', import.meta.url));
    const peer = {
      host: 'buildbox',
      driver: 'acp',
      command: process.execPath,
      args: [fixture],
      hostname: hostname(),
      models: [{ id: 'old', name: 'Old' }],
    };
    saveProfile(join(dir, 'remote-model', 'peers'), peer);
    await writeFile(
      join(root, 'ssh'),
      '#!/bin/sh\nprev=\nfor arg do\n  if [ "$prev" = "-R" ]; then p=${arg##*:}; printf \'Allocated port %s for remote forward to 127.0.0.1:%s\\n\' "$p" "$p" >&2; fi\n  prev=$arg; command=$arg\ndone\nexec sh -c "$command"\n',
      { mode: 0o755 },
    );
    const child = spawn(
      'pi',
      [
        '-ne',
        '-e',
        project,
        '--no-session',
        '--no-skills',
        '--mode',
        'rpc',
        '--model',
        'acp/old ' + peer.hostname,
        '--models',
        'acp/* ' + peer.hostname,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: dir,
          PATH: root + delimiter + process.env.PATH,
          FIXTURE_CATALOG: JSON.stringify([{ value: 'new', name: 'New' }]),
        },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    t.after(() => child.kill());
    const send = (frame) => child.stdin.write(JSON.stringify(frame) + '\n');
    send({ type: 'prompt', message: '/remote-model' });
    for await (const line of createInterface({ input: child.stdout })) {
      const frame = JSON.parse(line);
      if (frame.method === 'select') {
        const value =
          frame.title === 'Remote models'
            ? frame.options[1]
            : frame.options.includes('Refresh models')
              ? 'Refresh models'
              : frame.options[0];
        send({ type: 'extension_ui_response', id: frame.id, value });
      } else if (frame.method === 'notify') {
        assert.notEqual(frame.notifyType, 'error', frame.message);
        if (frame.message.startsWith('Connected to ')) {
          assert.match(frame.message, /switch the scope to all/);
          send({ type: 'get_available_models', id: 'after' });
        }
      } else if (frame.id === 'after') {
        const ids = frame.data.models.map((model) => model.id);
        assert.ok(ids.includes('new ' + peer.hostname));
        assert.ok(!ids.includes('old ' + peer.hostname));
        return;
      }
    }
    assert.fail('Pi exited before refreshing the catalog.');
  },
);
