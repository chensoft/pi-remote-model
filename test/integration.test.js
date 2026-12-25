import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { configure } from './configure.js';
import { profilesIn, removeProfile } from '../lib/profiles.js';

function exec(command, args, options) {
  return new Promise((resolve, reject) => {
    const proc = execFile(command, args, options, (err, stdout, stderr) => {
      if (err) reject(new Error(err.message + '\n' + stderr));
      else resolve({ stdout, stderr });
    });
    proc.stdin.end();
  });
}
const project = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('./fixture-agent.cjs', import.meta.url));

// An optional real SSH destination can see the same checkout for the test fixture.
// Otherwise the SSH stand-in starts the identical bootstrap in its own process.
test(
  'model discovery, persisted Pi model selection, and a round trip through the local read tool',
  { skip: process.platform === 'win32' && !process.env.TEST_SSH_HOST },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'pi-remote-test-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = { ...process.env, PI_CODING_AGENT_DIR: path.join(root, 'pi') };
    if (!env.TEST_SSH_HOST) {
      const bin = path.join(root, 'bin');
      await mkdir(bin);
      await writeFile(
        path.join(bin, 'ssh'),
        '#!/bin/sh\nprev=\nfor arg do\n  if [ "$prev" = "-R" ]; then p=${arg##*:}; printf \'Allocated port %s for remote forward to 127.0.0.1:%s\\n\' "$p" "$p" >&2; fi\n  prev=$arg; command=$arg\ndone\nexec sh -c "$command"\n',
        { mode: 0o755 },
      );
      const originalPath = process.env.PATH;
      env.PATH = bin + path.delimiter + originalPath;
      process.env.PATH = env.PATH;
      t.after(() => {
        process.env.PATH = originalPath;
      });
    }
    const peer = {
      host: env.TEST_SSH_HOST || 'alice+ci@corp.example@build+gpu',
      command: 'node',
      args: [fixture],
      driver: 'acp',
    };
    const options = { cwd: root, env, timeout: 30000, maxBuffer: 2 * 1024 * 1024 };
    const flags = ['-ne', '-e', project, '--no-skills', '--no-session'];
    await configure(flags, options, peer, fixture);
    const peers = path.join(env.PI_CODING_AGENT_DIR, 'remote-model', 'peers');
    const [catalog] = profilesIn(peers);
    assert.equal(catalog.models[1].id, 'large');
    if (!env.TEST_SSH_HOST) assert.equal(catalog.hostname, hostname());
    const listing = await exec('pi', [...flags, '--list-models', 'large'], options);
    assert.ok(listing.stdout.split('\n').some((line) => {
      const [provider, model, connection] = line.trim().split(/\s+/);
      return provider === 'acp' && model === 'large' && connection === catalog.hostname;
    }), listing.stdout + listing.stderr);
    await writeFile(path.join(root, 'marker.txt'), 'client-workspace-marker');
    const chat = await exec(
      'pi',
      [...flags, '--model', 'acp/large ' + catalog.hostname, '-p', 'Read marker.txt'],
      options,
    );
    assert.match(chat.stdout, /Local tool returned client-workspace-marker/);
    const written = await exec(
      'pi',
      [...flags, '--model', 'acp/large ' + catalog.hostname, '--tools', 'read,write', '-p', 'Write the marker'],
      options,
    );
    assert.match(written.stdout, /Local tool returned/);
    assert.equal(await readFile(path.join(root, 'generated.txt'), 'utf8'), 'Workspace marker');
    removeProfile(peers, catalog);
    assert.deepEqual(profilesIn(peers), []);
  },
);
