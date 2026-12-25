import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Connection } from '../lib/connection.js';
import { formatSshDisconnectError, isRetryableSshDisconnect } from '../lib/ssh-askpass.js';
import { buildRemoteBashCommand } from '../lib/ssh-host.js';

const posix = { skip: process.platform === 'win32' };

function findFishPath() {
  if (process.platform === 'win32') return '';
  try {
    return execFileSync('which', ['fish'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

test('buildRemoteBashCommand is shell-agnostic (fish/zsh/bash), Bash-3.2 safe, and never invokes remote node', () => {
  const cmd = buildRemoteBashCommand({
    command: 'agy',
    args: ['--settings', '{"useG1Credits":false}', 'acp', '--agent', 'pi-remote', "arg with 'quotes' and $var"],
    cwdMode: 'scratch',
    files: [{ relPath: '.agents/agents/pi-remote.md', content: 'hello\nworld' }],
    versionArgs: ['--version'],
    needHandshake: true,
  });
  assert.ok(cmd.startsWith("exec bash -c '"));
  assert.ok(cmd.endsWith("'"));
  const inner = cmd.slice("exec bash -c '".length, -1);
  // Zero single quotes or backslashes inside outer single quotes so fish, zsh, bash, sh, and tcsh parse identically.
  assert.equal(inner.includes("'"), false, 'Outer single-quoted command must not contain single quotes');
  assert.equal(inner.includes('\\'), false, 'Outer single-quoted command must not contain backslashes');
  assert.equal(/\bnode\b/.test(cmd), false, 'Remote bootstrap must never invoke node');

  // Rejects path traversal in bootstrap files.
  assert.throws(
    () =>
      buildRemoteBashCommand({
        command: 'agy',
        args: [],
        files: [{ relPath: '../escape.txt', content: 'x' }],
      }),
    /Invalid bootstrap file path/,
  );

  // Error classification: SSH_FORWARD_FAILED is non-retryable; keepalive timeout & remote close are retryable.
  const fwdErr = formatSshDisconnectError(
    'ai-box',
    255,
    'Error: remote port forwarding failed for listen port 0',
  );
  assert.equal(fwdErr.code, 'SSH_FORWARD_FAILED');
  assert.equal(isRetryableSshDisconnect(fwdErr), false);
  assert.match(fwdErr.message, /AllowTcpForwarding/);

  const timeoutErr = formatSshDisconnectError('ai-box', 255, 'Timeout, server ai-box not responding.');
  assert.equal(timeoutErr.code, 'SSH_DISCONNECTED');
  assert.equal(isRetryableSshDisconnect(timeoutErr), true);

  const remoteCloseErr = formatSshDisconnectError(
    'ai-box',
    255,
    'Connection to ai-box closed by remote host.',
  );
  assert.equal(remoteCloseErr.code, 'SSH_DISCONNECTED');
  assert.equal(isRetryableSshDisconnect(remoteCloseErr), true);
});

test('remote hosts with only ssh, bash, and agent CLI (no node, even under fish login shell) work across all drivers', posix, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-no-remote-node-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const localBin = path.join(root, 'local-bin');
  const poisonBin = path.join(root, 'poison-bin');
  const remoteHome = path.join(root, 'remote-home');
  const remoteUserBin = path.join(remoteHome, '.local', 'bin');
  const loginOnlyBin = path.join(root, 'login-only-bin');
  const poisonLog = path.join(root, 'poison-node.log');
  const sshArgsLog = path.join(root, 'ssh-args.log');
  const agySeenUrlFile = path.join(root, 'agy-seen-url.txt');
  const piAuthCheckFile = path.join(root, 'pi-auth-check.txt');
  await mkdir(localBin, { recursive: true });
  await mkdir(poisonBin, { recursive: true });
  await mkdir(remoteUserBin, { recursive: true });
  await mkdir(loginOnlyBin, { recursive: true });

  // Poison node shim placed ahead of /usr/bin on the remote side: any attempt to execute `node` fails loudly.
  await writeFile(
    path.join(poisonBin, 'node'),
    `#!/bin/sh\necho "POISON_NODE_CALLED: $*" >> ${JSON.stringify(poisonLog)}\nexit 99\n`,
    { mode: 0o755 },
  );

  // Pure-bash fake Codex CLI installed ONLY in $HOME/.local/bin (not in bare sshd PATH).
  await writeFile(
    path.join(remoteUserBin, 'codex'),
    `#!/bin/bash
get_id() { printf '%s' "$1" | grep -o '"id":[0-9]*' | head -n 1 | cut -d: -f2; }
while IFS= read -r line; do
  [ -z "$line" ] && continue
  if [[ "$line" == *'"method":"initialize"'* ]]; then
    printf '{"id":%s,"result":{"userAgent":"bash-codex"}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"account/read"'* ]]; then
    printf '{"id":%s,"result":{"account":{"type":"chatgpt","email":"a@b.com"},"requiresOpenaiAuth":true}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"model/list"'* ]]; then
    printf '{"id":%s,"result":{"data":[{"id":"codex-bash","displayName":"Codex Bash","isDefault":true,"supportedReasoningEfforts":[]}]}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"config/read"'* ]]; then
    printf '{"id":%s,"result":{"config":{}}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"thread/start"'* ]]; then
    printf '{"id":%s,"result":{"thread":{"id":"thr-1"}}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"turn/start"'* ]]; then
    printf '{"id":%s,"result":{"turn":{"id":"turn-1"}}}\\n' "$(get_id "$line")"
    printf '{"method":"item/tool/call","id":9001,"params":{"threadId":"thr-1","turnId":"turn-1","callId":"call-1","tool":"read","arguments":{"path":"README.md"}}}\\n'
  elif [[ "$line" == *'"id":9001'* ]]; then
    printf '{"method":"item/agentMessage/delta","params":{"threadId":"thr-1","turnId":"turn-1","itemId":"m1","delta":"CODEX_NO_NODE_OK"}}\\n'
    printf '{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"completed"}}}\\n'
  fi
done
`,
    { mode: 0o755 },
  );

  // Pure-bash fake Claude Code CLI installed ONLY in $HOME/.local/bin.
  await writeFile(
    path.join(remoteUserBin, 'claude'),
    `#!/bin/bash
get_req_id() { printf '%s' "$1" | grep -o '"request_id":"[^"]*"' | head -n 1 | cut -d'"' -f4; }
while IFS= read -r line; do
  [ -z "$line" ] && continue
  if [[ "$line" == *'"subtype":"initialize"'* ]]; then
    printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{"account":{"email":"a@b.com"},"models":[{"value":"claude-bash","displayName":"Claude Bash"}]}}}\\n' "$(get_req_id "$line")"
  elif [[ "$line" == *'"subtype":"set_model"'* ]]; then
    printf '{"type":"control_response","response":{"subtype":"success","request_id":"%s","response":{}}}\\n' "$(get_req_id "$line")"
  elif [[ "$line" == *'"type":"user"'* ]]; then
    printf '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}\\n'
    printf '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"CLAUDE_NO_NODE_OK"}}}\\n'
    printf '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}\\n'
    printf '{"type":"result","subtype":"success","is_error":false,"result":"CLAUDE_NO_NODE_OK","session_id":"c-sess-1"}\\n'
  fi
done
`,
    { mode: 0o755 },
  );

  // Pure-bash fake Antigravity (agy) CLI verifying --version, .agents/agents/pi-remote.md, and -R TCP tunnel.
  await writeFile(
    path.join(remoteUserBin, 'agy'),
    `#!/bin/bash
if [ "$1" = "--version" ]; then
  printf 'agy 1.6.0\\n'
  exit 0
fi
[ -f ".agents/agents/pi-remote.md" ] || { echo "missing pi-remote.md" >&2; exit 2; }
get_id() { printf '%s' "$1" | grep -o '"id":[0-9]*' | head -n 1 | cut -d: -f2; }
while IFS= read -r line; do
  [ -z "$line" ] && continue
  if [[ "$line" == *'"method":"initialize"'* ]]; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"mcpCapabilities":{"http":true}}}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"session/new"'* ]]; then
    mcp_url=$(printf '%s' "$line" | grep -o 'http://127\\.0\\.0\\.1:[0-9]*/[^"]*' | head -n 1)
    printf '%s' "$mcp_url" > ${JSON.stringify(agySeenUrlFile)}
    port=$(printf '%s' "$mcp_url" | sed -E 's|http://127\\.0\\.0\\.1:([0-9]+)/.*|\\1|')
    path_only=$(printf '%s' "$mcp_url" | sed -E 's|http://127\\.0\\.0\\.1:[0-9]+(/.*)|\\1|')
    # Probe the local HTTP MCP server directly through the ssh -R reverse tunnel using pure bash /dev/tcp!
    exec 3<>"/dev/tcp/127.0.0.1/$port"
    body='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"bash-agy","version":"1.0"}}}'
    printf 'POST %s HTTP/1.1\\r\\nHost: 127.0.0.1:%s\\r\\nContent-Type: application/json\\r\\nAccept: application/json, text/event-stream\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n%s' "$path_only" "$port" "\${#body}" "$body" >&3
    resp=$(cat <&3)
    exec 3>&-
    [[ "$resp" == *"200 OK"* ]] || { echo "MCP tunnel probe failed: $resp" >&2; exit 3; }
    printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"agy-s1","configOptions":[{"id":"model","category":"model","type":"select","currentValue":"m1","options":[{"value":"m1","name":"M1"}]}]}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"session/prompt"'* ]]; then
    printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"AGY_TUNNEL_NO_NODE_OK"}}}}\\n'
    printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\\n' "$(get_id "$line")"
  fi
done
`,
    { mode: 0o755 },
  );

  // Pure-bash fake Pi CLI verifying GO <b64> handshake, 0600 pi-bridge-auth.json, pi-remote-bridge.mjs,
  // __PI_REMOTE_STATE_DIR__ / __PI_REMOTE_SCRATCH__ expansion, and GET /config + POST /tool-call over -R tunnel.
  await writeFile(
    path.join(remoteUserBin, 'pi'),
    `#!/bin/bash
[ -f "pi-bridge-auth.json" ] || { echo "missing pi-bridge-auth.json" >&2; exit 2; }
[ -f "pi-remote-bridge.mjs" ] || { echo "missing pi-remote-bridge.mjs" >&2; exit 2; }
auth=$(cat pi-bridge-auth.json)
token=$(printf '%s' "$auth" | grep -o '"token":"[^"]*"' | head -n 1 | cut -d'"' -f4)
port=$(printf '%s' "$auth" | grep -o 'http://127\\.0\\.0\\.1:[0-9]*' | head -n 1 | cut -d: -f3)
# Probe GET /config over -R tunnel via pure bash /dev/tcp.
exec 3<>"/dev/tcp/127.0.0.1/$port"
printf 'GET /config HTTP/1.1\\r\\nHost: 127.0.0.1:%s\\r\\nAuthorization: Bearer %s\\r\\nConnection: close\\r\\n\\r\\n' "$port" "$token" >&3
cfg_resp=$(cat <&3)
exec 3>&-
[[ "$cfg_resp" == *"200 OK"* ]] && [[ "$cfg_resp" == *'"name":"read"'* ]] || { echo "GET /config failed: $cfg_resp" >&2; exit 3; }
printf '%s|%s' "$port" "$*" > ${JSON.stringify(piAuthCheckFile)}
get_id() { printf '%s' "$1" | grep -o '"id":"[^"]*"' | head -n 1 | cut -d'"' -f4; }
while IFS= read -r line; do
  [ -z "$line" ] && continue
  id=$(get_id "$line")
  if [[ "$line" == *'"type":"get_available_models"'* ]]; then
    printf '{"type":"response","id":"%s","command":"get_available_models","success":true,"data":{"models":[{"provider":"openai","id":"pi-bash","name":"Pi Bash","reasoning":false,"contextWindow":128000,"maxTokens":4096,"input":["text"]}]}}\\n' "$id"
  elif [[ "$line" == *'"type":"get_state"'* ]]; then
    printf '{"type":"response","id":"%s","command":"get_state","success":true,"data":{"sessionId":"pi-sess-1","model":{"provider":"openai","id":"pi-bash"}}}\\n' "$id"
  elif [[ "$line" == *'"type":"set_auto_compaction"'* ]]; then
    printf '{"type":"response","id":"%s","command":"set_auto_compaction","success":true}\\n' "$id"
  elif [[ "$line" == *'"type":"prompt"'* ]]; then
    printf '{"type":"response","id":"%s","command":"prompt","success":true}\\n' "$id"
    printf '{"type":"agent_start"}\\n'
    # Execute a local tool call over POST /tool-call through the -R tunnel!
    exec 4<>"/dev/tcp/127.0.0.1/$port"
    tbody='{"toolCallId":"tc-1","name":"read","args":{"path":"README.md"}}'
    printf 'POST /tool-call HTTP/1.1\\r\\nHost: 127.0.0.1:%s\\r\\nAuthorization: Bearer %s\\r\\nContent-Type: application/json\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n%s' "$port" "$token" "\${#tbody}" "$tbody" >&4
    tresp=$(cat <&4)
    exec 4>&-
    [[ "$tresp" == *"LOCAL_TOOL_OK"* ]] || { echo "POST /tool-call failed: $tresp" >&2; exit 4; }
    printf '{"type":"message_start","message":{"role":"assistant"}}\\n'
    printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"PI_BRIDGE_NO_NODE_OK"}}\\n'
    printf '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"PI_BRIDGE_NO_NODE_OK"}]}}\\n'
    printf '{"type":"agent_settled","aborted":false}\\n'
  fi
done
`,
    { mode: 0o755 },
  );

  // Pure-bash custom ACP CLI placed ONLY in loginOnlyBin (NOT in $HOME/.local/bin or bare sshd PATH),
  // discovered strictly via $SHELL -lc lookup fallback; also runs with args: [] (Bash 3.2 empty-array safety).
  await writeFile(
    path.join(loginOnlyBin, 'custom-acp-only'),
    `#!/bin/bash
get_id() { printf '%s' "$1" | grep -o '"id":[0-9]*' | head -n 1 | cut -d: -f2; }
while IFS= read -r line; do
  [ -z "$line" ] && continue
  if [[ "$line" == *'"method":"initialize"'* ]]; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"mcpCapabilities":{"http":true}}}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"session/new"'* ]]; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"c-s1","models":{"currentModelId":"c1","availableModels":[{"modelId":"c1","name":"C1"}]}}}\\n' "$(get_id "$line")"
  elif [[ "$line" == *'"method":"session/prompt"'* ]]; then
    printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"c-s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ACP_LOGIN_PATH_OK"}}}}\\n'
    printf '{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}\\n' "$(get_id "$line")"
  fi
done
`,
    { mode: 0o755 },
  );

  // Configure remote fish (and bash) login shell profiles so loginOnlyBin is ONLY available to login shells.
  await mkdir(path.join(remoteHome, '.config', 'fish'), { recursive: true });
  await writeFile(
    path.join(remoteHome, '.config', 'fish', 'config.fish'),
    `if status is-login\n  set -gx PATH ${JSON.stringify(loginOnlyBin)} $PATH\nend\n`,
  );
  await writeFile(
    path.join(remoteHome, '.bash_profile'),
    `export PATH=${JSON.stringify(loginOnlyBin)}:"$PATH"\n`,
  );

  // Local fake `ssh` that:
  // 1. Logs every invocation's argv.
  // 2. Supports simulated remote port forwarding failure (when host === 'no-forward').
  // 3. Supports a REAL TCP -R reverse tunnel on an ephemeral port (splitting `Allocated port` across
  //    two stderr writes to verify line buffering, and printing an unrelated RemoteForward first to
  //    verify exact target-port matching!).
  // 4. Launches the remote command inside `fish -c` (if fish is installed, else `sh -c`) with a
  //    minimal sshd PATH where `poisonBin/node` shadows any system `node`!
  const fishPath = findFishPath();
  const loginShell = fishPath || '/bin/bash';
  const sshSim = path.join(root, 'ssh-sim.cjs');
  await writeFile(
    sshSim,
    `const fs = require('node:fs');
const net = require('node:net');
const { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(sshArgsLog)}, JSON.stringify(argv) + '\\n');
const ddIdx = argv.indexOf('--');
const host = ddIdx >= 0 ? argv[ddIdx + 1] : '';
const remoteCmd = argv[argv.length - 1];
if (host === 'no-forward') {
  process.stderr.write('Error: remote port forwarding failed for listen port 0\\n');
  process.exit(255);
}
let forwardLocalPort;
const rIdx = argv.indexOf('-R');
if (rIdx >= 0 && argv[rIdx + 1]) {
  const m = /:(\\d+)$/.exec(argv[rIdx + 1]);
  if (m) forwardLocalPort = Number(m[1]);
}
let tunnel;
const cleanup = () => { try { tunnel?.close(); } catch {} };
const startRemote = () => {
  const remoteEnv = {
    PATH: ${JSON.stringify(poisonBin)} + ':/usr/bin:/bin',
    SHELL: ${JSON.stringify(loginShell)},
    TMPDIR: ${JSON.stringify(root)},
  };
  if (host !== 'no-home') remoteEnv.HOME = ${JSON.stringify(remoteHome)};
  const child = spawn(${JSON.stringify(loginShell)}, ['-c', remoteCmd], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: remoteEnv,
  });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  process.on('SIGTERM', () => { child.kill('SIGTERM'); cleanup(); });
  process.on('SIGINT', () => { child.kill('SIGINT'); cleanup(); });
  child.on('exit', (code, sig) => {
    cleanup();
    process.exit(code ?? (sig ? 1 : 0));
  });
};
if (forwardLocalPort) {
  tunnel = net.createServer((remoteSock) => {
    const localSock = net.connect(forwardLocalPort, '127.0.0.1');
    remoteSock.pipe(localSock);
    localSock.pipe(remoteSock);
    remoteSock.on('error', () => localSock.destroy());
    localSock.on('error', () => remoteSock.destroy());
  });
  tunnel.listen(0, '127.0.0.1', () => {
    const allocated = tunnel.address().port;
    // Emit an unrelated RemoteForward first + split the matching Allocated port line across two chunks!
    process.stderr.write('Allocated port 19999 for remote forward to 127.0.0.1:19998\\n');
    const line = 'Allocated port ' + allocated + ' for remote forward to 127.0.0.1:' + forwardLocalPort + '\\n';
    const mid = Math.floor(line.length / 2);
    process.stderr.write(line.slice(0, mid));
    setTimeout(() => {
      process.stderr.write(line.slice(mid));
    }, 15);
    startRemote();
  });
} else {
  startRemote();
}
`,
  );
  const sshBin = path.join(localBin, 'ssh');
  await writeFile(
    sshBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(sshSim)} "$@"\n`,
    { mode: 0o755 },
  );
  await chmod(sshBin, 0o755);

  const origPath = process.env.PATH;
  process.env.PATH = localBin + path.delimiter + origPath;
  t.after(() => {
    process.env.PATH = origPath;
  });

  // 1. Codex over SSH (no remote node, no -R tunnel, found in $HOME/.local/bin under fish)
  {
    const conn = new Connection({ host: 'ai-no-node', driver: 'codex', command: 'codex', args: [] }, [
      { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
    ]);
    t.after(() => conn.close());
    const ready = await conn.ready();
    assert.equal(ready.models[0].id, 'codex-bash');
    conn.send({ type: 'prompt', model: 'codex-bash', prompt: [{ type: 'text', text: 'hi' }] });
    const toolFrame = await conn.next();
    assert.equal(toolFrame.type, 'tool');
    assert.equal(toolFrame.name, 'read');
    conn.send({ type: 'result', id: toolFrame.id, result: { isError: false, content: [{ type: 'text', text: 'ok' }] } });
    let text = '';
    for (;;) {
      const f = await conn.next();
      if (f.type === 'text') text += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(text, 'CODEX_NO_NODE_OK');
    conn.close();
  }

  // 2. Claude over SSH (no remote node, no -R tunnel, found in $HOME/.local/bin under fish)
  {
    const conn = new Connection({ host: 'ai-no-node', driver: 'claude', command: 'claude', args: [] }, []);
    t.after(() => conn.close());
    const ready = await conn.ready();
    assert.equal(ready.models[0].id, 'claude-bash');
    conn.send({ type: 'prompt', model: 'claude-bash', prompt: [{ type: 'text', text: 'hi' }] });
    let text = '';
    for (;;) {
      const f = await conn.next();
      if (f.type === 'text') text += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(text, 'CLAUDE_NO_NODE_OK');
    conn.close();
  }

  // 3. Antigravity (agy) over SSH with real -R TCP reverse tunnel (split stderr chunk + decoy forward port)
  {
    const conn = new Connection({ host: 'ai-no-node', driver: 'agy', command: 'agy', args: [] }, []);
    t.after(() => conn.close());
    const ready = await conn.ready();
    assert.equal(ready.models[0].id, 'm1');
    conn.send({ type: 'prompt', model: 'm1', prompt: [{ type: 'text', text: 'hi' }] });
    let text = '';
    for (;;) {
      const f = await conn.next();
      if (f.type === 'text') text += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(text, 'AGY_TUNNEL_NO_NODE_OK');
    const seenUrl = await readFile(agySeenUrlFile, 'utf8');
    assert.match(seenUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
    assert.equal(seenUrl.includes(':19999/'), false, 'Must ignore unrelated RemoteForward port');
    conn.close();
  }

  // 4. Pi over SSH with GO <b64> handshake, pi-bridge-auth.json, GET /config & POST /tool-call over -R tunnel
  {
    const conn = new Connection({ host: 'ai-no-node', driver: 'pi', command: 'pi', args: [] }, [
      { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
    ]);
    t.after(() => conn.close());
    const ready = await conn.ready();
    assert.equal(ready.models[0].id, 'openai/pi-bash');
    conn.send({ type: 'prompt', model: 'openai/pi-bash', prompt: [{ type: 'text', text: 'hi' }] });
    const toolFrame = await conn.next();
    assert.equal(toolFrame.type, 'tool');
    assert.equal(toolFrame.name, 'read');
    conn.send({
      type: 'result',
      id: toolFrame.id,
      result: { isError: false, content: [{ type: 'text', text: 'LOCAL_TOOL_OK' }] },
    });
    let text = '';
    for (;;) {
      const f = await conn.next();
      if (f.type === 'text') text += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(text, 'PI_BRIDGE_NO_NODE_OK');
    const check = await readFile(piAuthCheckFile, 'utf8');
    assert.equal(check.startsWith('19999|'), false, 'Pi bridge must use exact allocated tunnel port');
    assert.match(check, /pi-sessions/);
    assert.match(check, /pi-remote-bridge\.mjs/);
    conn.close();
  }

  // 5. Custom ACP with args: [] found via $SHELL -lc login-shell lookup (NOT in $HOME/.local/bin)
  {
    const conn = new Connection({ host: 'ai-no-node', driver: 'acp', command: 'custom-acp-only', args: [] }, []);
    t.after(() => conn.close());
    const ready = await conn.ready();
    assert.equal(ready.models[0].id, 'c1');
    conn.send({ type: 'prompt', model: 'c1', prompt: [{ type: 'text', text: 'hi' }] });
    let text = '';
    for (;;) {
      const f = await conn.next();
      if (f.type === 'text') text += f.text;
      if (f.type === 'done') break;
    }
    assert.equal(text, 'ACP_LOGIN_PATH_OK');
    conn.close();
  }

  // 6. Unset $HOME + empty args (Bash 3.2 / set -u safety) + missing command reports exit 127 cleanly
  {
    const conn = new Connection(
      { host: 'no-home', driver: 'agy', command: 'definitely-missing-agy', args: [] },
      [],
    );
    t.after(() => conn.close());
    await assert.rejects(conn.ready(), /Remote command not found: definitely-missing-agy/);
    conn.close();
  }

  // 7. SSH_FORWARD_FAILED E2E through Connection
  {
    const conn = new Connection({ host: 'no-forward', driver: 'agy', command: 'agy', args: [] }, []);
    t.after(() => conn.close());
    await assert.rejects(conn.ready(), (err) => {
      assert.equal(err.code, 'SSH_FORWARD_FAILED');
      assert.equal(isRetryableSshDisconnect(err), false);
      return true;
    });
    conn.close();
  }

  // Verify SSH flags: codex & claude did NOT use -R; agy, pi & acp DID use -R + ExitOnForwardFailure + LogLevel=INFO.
  const invocations = (await readFile(sshArgsLog, 'utf8'))
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(invocations.length, 7);
  assert.equal(invocations[0].includes('-R'), false, 'codex should not request -R port forwarding');
  assert.equal(invocations[1].includes('-R'), false, 'claude should not request -R port forwarding');
  for (const idx of [2, 3, 4]) {
    assert.equal(invocations[idx].includes('-R'), true, 'driver #' + idx + ' must request -R port forwarding');
    assert.equal(invocations[idx].includes('ExitOnForwardFailure=yes'), true);
    assert.equal(invocations[idx].includes('LogLevel=INFO'), true);
  }

  // Poison node must NEVER have been invoked!
  assert.equal(existsSync(poisonLog), false, 'Remote node must never be invoked!');
});
