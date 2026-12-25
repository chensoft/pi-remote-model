import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { formatSshDisconnectError } from './ssh-askpass.js';

const META_PREFIX = '__PI_REMOTE_META__ ';
const ALLOCATED_PORT_LINE_RE =
  /^Allocated port (\d+) for remote forward(?: to (?:127\.0\.0\.1|localhost|\[?::1\]?):(\d+))?\s*$/i;
const MAX_PRE_META_BYTES = 64 * 1024;
const PORT_WAIT_TIMEOUT_MS = 5000;

function posixSingleQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function decodeBase64Field(field) {
  if (!field) return '';
  return Buffer.from(field, 'base64').toString('utf8');
}

function assertSafeRelPath(relPath) {
  const rel = String(relPath || '').replace(/^\/+/, '');
  if (
    !rel ||
    /[\x00-\x1f\\]/.test(rel) ||
    rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    throw new Error('Invalid bootstrap file path: ' + relPath);
  }
  return rel;
}

// Build a self-contained remote bash launcher wrapped in single quotes with ZERO
// single quotes or backslashes inside, so it executes identically under fish, zsh,
// bash, sh, dash, ksh, and tcsh—requiring only ssh, bash, and the remote agent CLI.
export function buildRemoteBashCommand({
  command,
  args = [],
  cwdMode = 'scratch',
  stateSubdir = '',
  files = [],
  versionArgs,
  needHandshake = false,
}) {
  const lines = [
    'set -u',
    'export PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}"',
    '_pi_add_path() { [ -d "$1" ] || return 0; case ":$PATH:" in *":$1:"*) ;; *) PATH="$PATH:$1" ;; esac; }',
    '_pi_add_path "/opt/homebrew/bin"',
    '_pi_add_path "/usr/local/bin"',
    '_pi_add_path "/snap/bin"',
    'if [ -n "${HOME:-}" ]; then',
    '  _pi_add_path "$HOME/.local/bin"',
    '  _pi_add_path "$HOME/bin"',
    '  _pi_add_path "$HOME/.volta/bin"',
    '  _pi_add_path "$HOME/.asdf/shims"',
    '  _pi_add_path "$HOME/.local/share/mise/shims"',
    '  _pi_add_path "$HOME/.nodenv/shims"',
    '  _pi_add_path "$HOME/.fnm/current/bin"',
    '  _pi_add_path "$HOME/.local/share/fnm/aliases/default/bin"',
    '  _pi_add_path "$HOME/.bun/bin"',
    '  if [ -d "$HOME/.nvm/versions/node" ]; then',
    '    _pi_nvm_bin=$(ls -1d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
    '    [ -n "$_pi_nvm_bin" ] && _pi_add_path "$_pi_nvm_bin"',
    '  fi',
    'fi',
    'export PATH',
    'if printf AA== | base64 -d >/dev/null 2>&1; then _pi_b64d() { base64 -d; }; else _pi_b64d() { base64 -D; }; fi',
    'ROOT=$(mktemp -d "${TMPDIR:-/tmp}/pi-remote-model-XXXXXX") || exit 1',
    'chmod 700 "$ROOT" 2>/dev/null || true',
    'AGENT_PID=""',
    '_pi_cleaned=0',
    '_pi_kill_tree() {',
    '  local root_pid=$1 pid tid c',
    '  local -a q=("$root_pid") seen=("$root_pid")',
    '  if [ -d "/proc/$root_pid/task" ]; then',
    '    while ((${#q[@]})); do',
    '      pid=${q[0]}',
    '      if ((${#q[@]} > 1)); then q=("${q[@]:1}"); else q=(); fi',
    '      for tid in "/proc/$pid/task"/*/children; do',
    '        [ -r "$tid" ] || continue',
    '        for c in $(<"$tid"); do',
    '          case " ${seen[*]} " in *" $c "*) continue ;; esac',
    '          seen+=("$c"); q+=("$c")',
    '        done',
    '      done',
    '    done',
    '  elif command -v ps >/dev/null 2>&1; then',
    '    local ps_out',
    '    ps_out=$(ps -Ao pid=,ppid= 2>/dev/null || true)',
    '    while ((${#q[@]})); do',
    '      pid=${q[0]}',
    '      if ((${#q[@]} > 1)); then q=("${q[@]:1}"); else q=(); fi',
    '      while read -r c p; do',
    '        [ "$p" = "$pid" ] || continue',
    '        case " ${seen[*]} " in *" $c "*) continue ;; esac',
    '        seen+=("$c"); q+=("$c")',
    '      done <<< "$ps_out"',
    '    done',
    '  fi',
    '  kill -9 -- "-$root_pid" "$root_pid" 2>/dev/null || true',
    '  for pid in "${seen[@]}"; do',
    '    [ "$pid" != "$root_pid" ] && kill -9 -- "-$pid" "$pid" 2>/dev/null || true',
    '  done',
    '}',
    '_pi_cleanup() {',
    '  [ "$_pi_cleaned" = 1 ] && return 0',
    '  _pi_cleaned=1',
    '  if [ -n "$AGENT_PID" ]; then _pi_kill_tree "$AGENT_PID"; fi',
    '  if [ -n "${ROOT:-}" ] && [ -d "$ROOT" ]; then',
    '    chmod u+rwx "$ROOT" 2>/dev/null || true',
    '    find "$ROOT" -type d -exec chmod u+rwx {} \';\' 2>/dev/null || true',
    '    rm -rf -- "$ROOT" 2>/dev/null || true',
    '  fi',
    '}',
    'trap \'_pi_cleanup\' EXIT',
    'trap \'_pi_cleanup; exit 143\' HUP INT TERM',
    'STATE_DIR=""',
  ];

  if (stateSubdir) {
    lines.push(
      '_pi_base=""',
      'if [ -n "${XDG_STATE_HOME:-}" ] && [[ "$XDG_STATE_HOME" == /* ]]; then _pi_base="$XDG_STATE_HOME"',
      'elif [ -n "${HOME:-}" ] && [[ "$HOME" == /* ]]; then _pi_base="$HOME/.local/state"; fi',
      'if [ -n "$_pi_base" ]; then',
      '  _pi_parent="$_pi_base/pi-remote-model"',
      '  _pi_target="$_pi_parent/"' + posixSingleQuote(stateSubdir),
      '  mkdir -p -m 700 "$_pi_parent" 2>/dev/null || true',
      '  if [ -d "$_pi_parent" ] && [ ! -L "$_pi_parent" ] && [ -O "$_pi_parent" ]; then',
      '    if [ ! -e "$_pi_target" ] && [ ! -L "$_pi_target" ]; then mkdir -m 700 "$_pi_target" 2>/dev/null || true; fi',
      '    if [ -d "$_pi_target" ] && [ ! -L "$_pi_target" ] && [ -O "$_pi_target" ]; then STATE_DIR="$_pi_target"; fi',
      '  fi',
      'fi',
    );
  }
  lines.push('[ -z "$STATE_DIR" ] && STATE_DIR="$ROOT"');

  lines.push(
    'CMD=' + posixSingleQuote(command),
    'if [[ "$CMD" != */* ]] && ! command -v -- "$CMD" >/dev/null 2>&1; then',
    '  if [ -n "${SHELL:-}" ] && [ -x "$SHELL" ]; then',
    '    case "$(basename "$SHELL")" in',
    '      csh|tcsh) _pi_found="" ;;',
    '      *)',
    '        if command -v timeout >/dev/null 2>&1; then',
    '          _pi_found=$(_PI_CMD="$CMD" timeout 5 "$SHELL" -lc \'command -v -- "$_PI_CMD"\' </dev/null 2>/dev/null | tail -n 1 || true)',
    '        else',
    '          _pi_found=$(_PI_CMD="$CMD" "$SHELL" -lc \'command -v -- "$_PI_CMD"\' </dev/null 2>/dev/null | tail -n 1 || true)',
    '        fi',
    '        ;;',
    '    esac',
    '    if [ -n "$_pi_found" ] && [ -x "$_pi_found" ]; then _pi_add_path "$(dirname "$_pi_found")"; export PATH; fi',
    '  fi',
    'fi',
    'if [[ "$CMD" == */* ]]; then',
    '  if [ ! -x "$CMD" ]; then printf \'Remote command not found: %s\\n\' "$CMD" >&2; exit 127; fi',
    'elif ! command -v -- "$CMD" >/dev/null 2>&1; then',
    '  printf \'Remote command not found: %s\\n\' "$CMD" >&2; exit 127',
    'fi',
  );

  for (const file of files) {
    const rel = assertSafeRelPath(file.relPath);
    const b64Content = Buffer.from(file.content, 'utf8').toString('base64');
    lines.push(
      '_pi_f="$ROOT/"' + posixSingleQuote(rel),
      'mkdir -p "$(dirname "$_pi_f")" || exit 1',
      '(umask 077; printf %s ' + posixSingleQuote(b64Content) + ' | _pi_b64d > "$_pi_f") || exit 1',
    );
  }

  lines.push('VER_B64=""');
  if (Array.isArray(versionArgs) && versionArgs.length) {
    const verArgList = versionArgs.map(posixSingleQuote).join(' ');
    lines.push(
      'if command -v timeout >/dev/null 2>&1; then',
      '  _pi_ver=$(timeout 8 "$CMD" ' + verArgList + ' </dev/null 2>&1 || true)',
      'else',
      '  _pi_ver=$("$CMD" ' + verArgList + ' </dev/null 2>&1 || true)',
      'fi',
      'VER_B64=$(printf \'%s\' "$_pi_ver" | base64 | tr -d \'\\r\\n\')',
    );
  }

  lines.push(
    '_pi_host=$(hostname 2>/dev/null || uname -n 2>/dev/null || true)',
    'HOST_B64=$(printf \'%s\' "$_pi_host" | tr -d \'\\r\\n\' | base64 | tr -d \'\\r\\n\')',
    'ROOT_B64=$(printf \'%s\' "$ROOT" | base64 | tr -d \'\\r\\n\')',
    'STATE_B64=$(printf \'%s\' "$STATE_DIR" | base64 | tr -d \'\\r\\n\')',
    'printf \'__PI_REMOTE_META__ %s %s %s %s\\n\' "$HOST_B64" "$ROOT_B64" "$STATE_B64" "$VER_B64"',
  );

  if (needHandshake) {
    lines.push(
      'IFS= read -r _pi_go || exit 0',
      'case "$_pi_go" in',
      '  GO) ;;',
      '  "GO "*)',
      '    _pi_auth_b64="${_pi_go#GO }"',
      '    (umask 077; printf \'%s\' "$_pi_auth_b64" | _pi_b64d > "$ROOT/pi-bridge-auth.json") || exit 1',
      '    ;;',
      '  *) exit 1 ;;',
      'esac',
    );
  }

  lines.push(
    cwdMode === 'state' ? 'cd "$STATE_DIR" || exit 1' : 'cd "$ROOT" || exit 1',
    'RAW_ARGS=(' + args.map(posixSingleQuote).join(' ') + ')',
    'FINAL_ARGS=()',
    'for _pi_a in ${RAW_ARGS[@]+"${RAW_ARGS[@]}"}; do',
    '  _pi_a="${_pi_a//__PI_REMOTE_SCRATCH__/$ROOT}"',
    '  _pi_a="${_pi_a//__PI_REMOTE_STATE_DIR__/$STATE_DIR}"',
    '  FINAL_ARGS+=("$_pi_a")',
    'done',
    'set -m',
    '"$CMD" ${FINAL_ARGS[@]+"${FINAL_ARGS[@]}"} <&0 &',
    'AGENT_PID=$!',
    'exec 1>/dev/null',
    'wait "$AGENT_PID"',
    'RC=$?',
    // Reserve exit status 255 exclusively for OpenSSH transport failures.
    'if [ "$RC" -eq 255 ]; then RC=254; fi',
    '_pi_cleanup',
    'exit "$RC"',
  );

  const script = lines.join('\n') + '\n';
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  // Detect GNU (-d) vs BSD/macOS (-D) base64 on a 4-byte probe before decoding the payload,
  // with zero single quotes or backslashes inside outer single quotes for fish/zsh/bash/tcsh safety.
  return (
    'exec bash -c \'B=$(printf AA== | base64 -d >/dev/null 2>&1 && echo -d || echo -D); eval "$(printf %s ' +
    b64 +
    ' | base64 $B)"\''
  );
}

function terminateSshProcess(proc, detached) {
  if (!proc) return;
  try {
    proc.stdin?.end();
  } catch {
    // Ignore already closed stdin.
  }
  if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
    try {
      if (detached && process.platform !== 'win32') process.kill(-proc.pid, 'SIGTERM');
      else proc.kill('SIGTERM');
    } catch {
      try {
        proc.kill();
      } catch {
        // Ignore already exited process.
      }
    }
    const force = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          if (detached && process.platform !== 'win32') process.kill(-proc.pid, 'SIGKILL');
          else proc.kill('SIGKILL');
        } catch {
          // Ignore already exited process.
        }
      }
    }, 500);
    force.unref();
  }
  proc.stdout?.destroy();
  proc.stderr?.destroy();
}

export function createSshHost(
  profile,
  { clientVersion, sessionOptions = {}, onFrame, onClose, onDiagnostics } = {},
) {
  const {
    env: customEnv,
    interactiveHostKey = false,
    acceptNewHostKey = false,
  } = sessionOptions;

  let closed = false;
  let adapter;
  let currentChild;
  let remoteHostname = profile.host;
  let remoteRoot = '';
  let remoteStateDir = '';
  let activeTunnelPort;
  const activeChildren = new Set();

  function send(frame) {
    if (!closed) onFrame?.(frame);
  }

  function close(reason, code) {
    if (closed) return;
    closed = true;
    try {
      const msg = reason instanceof Error ? reason.message : reason || 'Connection closed';
      adapter?.onClose?.(msg);
    } catch {
      // Adapter teardown errors must not prevent SSH process cleanup.
    }
    const live = [...activeChildren];
    activeChildren.clear();
    currentChild = undefined;
    for (const entry of live) {
      entry.teardown?.();
    }
    if (reason instanceof Error) {
      onClose?.(reason);
    } else if (typeof reason === 'string' && reason) {
      onClose?.(Object.assign(new Error(reason), code ? { code } : {}));
    } else {
      onClose?.();
    }
  }

  function killChild(proc = currentChild) {
    if (!proc) return;
    const entry = proc._sshEntry;
    if (proc === currentChild) {
      currentChild = undefined;
    }
    if (entry) {
      activeChildren.delete(entry);
      entry.teardown?.();
    }
  }

  async function spawnChild(
    command,
    args = [],
    {
      captureDiagnostics = true,
      pipeStderr = false,
      onExit,
      cwdMode = 'scratch',
      stateSubdir = '',
      files = [],
      versionArgs,
      validateVersion,
      reversePort,
      bridgeAuthToken,
    } = {},
  ) {
    if (closed) return;
    activeTunnelPort = undefined;

    const needHandshake = Boolean(validateVersion || bridgeAuthToken);
    const remoteCommand = buildRemoteBashCommand({
      command,
      args,
      cwdMode,
      stateSubdir,
      files,
      versionArgs,
      needHandshake,
    });

    const sshArgs = ['-T'];
    if (reversePort) {
      sshArgs.push(
        '-R',
        '127.0.0.1:0:127.0.0.1:' + reversePort,
        '-o',
        'ExitOnForwardFailure=yes',
        '-o',
        'LogLevel=INFO',
      );
    }
    if (interactiveHostKey) {
      sshArgs.push(
        '-o',
        'PasswordAuthentication=no',
        '-o',
        'KbdInteractiveAuthentication=no',
        '-o',
        'NumberOfPasswordPrompts=0',
      );
    } else {
      sshArgs.push('-o', 'BatchMode=yes');
      if (acceptNewHostKey) sshArgs.push('-o', 'StrictHostKeyChecking=accept-new');
    }
    sshArgs.push(
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=20',
      '-o',
      'ServerAliveCountMax=3',
      '--',
      profile.host,
      remoteCommand,
    );

    const detached = interactiveHostKey && process.platform !== 'win32';
    const sshProc = spawn('ssh', sshArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(detached ? { detached: true } : {}),
      ...(customEnv ? { env: customEnv } : {}),
    });

    const agentStdout = new PassThrough();
    const agentStderr = new PassThrough();

    let diagChunks = [];
    let diagBytes = 0;
    let allocatedPort;
    let portResolved = !reversePort;
    let resolvePort;
    let rejectPort;
    const portReady = reversePort
      ? new Promise((resolve, reject) => {
          resolvePort = resolve;
          rejectPort = reject;
        })
      : Promise.resolve(undefined);
    portReady.catch(() => {});

    let metaResolved = false;
    let resolveMeta;
    let rejectMeta;
    const metaReady = new Promise((resolve, reject) => {
      resolveMeta = resolve;
      rejectMeta = reject;
    });
    metaReady.catch(() => {});

    let procDrain;
    let portTimer;
    let finished = false;

    const recordDiag = (text) => {
      if (!text) return;
      onDiagnostics?.(text);
      if (!captureDiagnostics) return;
      if (text.length >= 1500) {
        diagChunks = [text.slice(-1500)];
        diagBytes = 1500;
        return;
      }
      diagChunks.push(text);
      diagBytes += text.length;
      while (diagBytes > 3000 && diagChunks.length > 1) {
        diagBytes -= diagChunks.shift().length;
      }
    };
    const getDiagnostics = () => diagChunks.join('').slice(-1500).trim();

    const settlePendingError = (err) => {
      if (!metaResolved) {
        metaResolved = true;
        rejectMeta(err);
      }
      if (!portResolved) {
        portResolved = true;
        rejectPort?.(err);
      }
    };

    const entry = {
      sshProc,
      detached,
      agentStdout,
      agentStderr,
      teardown() {
        finished = true;
        clearTimeout(procDrain);
        procDrain = undefined;
        clearTimeout(portTimer);
        portTimer = undefined;
        settlePendingError(new Error('Connection closed'));
        agentStdout.destroy();
        agentStderr.destroy();
        terminateSshProcess(sshProc, detached);
      },
    };
    activeChildren.add(entry);

    const wrapper = {
      pid: sshProc.pid,
      stdin: sshProc.stdin,
      stdout: agentStdout,
      stderr: agentStderr,
      get exitCode() {
        return sshProc.exitCode;
      },
      get signalCode() {
        return sshProc.signalCode;
      },
      _sshEntry: entry,
    };
    currentChild = wrapper;

    let stderrLineBuf = '';
    const processStderrLine = (rawLine, hasNewline) => {
      const stripped = rawLine.replace(/\r$/, '');
      if (reversePort && !portResolved) {
        const portMatch = ALLOCATED_PORT_LINE_RE.exec(stripped);
        if (portMatch) {
          const parsed = Number(portMatch[1]);
          const targetPort = portMatch[2] ? Number(portMatch[2]) : undefined;
          const targetMatches = targetPort === undefined || targetPort === reversePort;
          if (targetMatches && Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 65535) {
            allocatedPort = parsed;
            activeTunnelPort = parsed;
            portResolved = true;
            clearTimeout(portTimer);
            portTimer = undefined;
            resolvePort(parsed);
            return;
          }
        }
      }
      const out = hasNewline ? rawLine + '\n' : rawLine;
      if (out) {
        recordDiag(out);
        if (pipeStderr && !agentStderr.destroyed) agentStderr.write(out);
      }
    };

    sshProc.stderr.setEncoding('utf8');
    sshProc.stderr.on('data', (chunk) => {
      stderrLineBuf += chunk;
      for (;;) {
        const nl = stderrLineBuf.indexOf('\n');
        if (nl < 0) break;
        const line = stderrLineBuf.slice(0, nl);
        stderrLineBuf = stderrLineBuf.slice(nl + 1);
        processStderrLine(line, true);
      }
      // Flush partial lines when no newline is pending and not waiting for an Allocated port header
      // (so prompts or unbuffered login stderr aren't stalled).
      if (stderrLineBuf && (!reversePort || portResolved)) {
        const rest = stderrLineBuf;
        stderrLineBuf = '';
        processStderrLine(rest, false);
      }
    });
    sshProc.stderr.on('end', () => {
      if (stderrLineBuf) {
        const rest = stderrLineBuf;
        stderrLineBuf = '';
        processStderrLine(rest, false);
      }
      if (!agentStderr.destroyed) agentStderr.end();
    });

    let preMetaBuf = Buffer.alloc(0);
    let preMetaBytes = 0;
    const onStdoutData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (metaResolved) {
        if (!agentStdout.destroyed) agentStdout.write(buf);
        return;
      }
      preMetaBytes += buf.length;
      if (preMetaBytes > MAX_PRE_META_BYTES) {
        settlePendingError(new Error('Unexpected SSH output. Check the remote shell startup scripts.'));
        return;
      }
      preMetaBuf = preMetaBuf.length ? Buffer.concat([preMetaBuf, buf]) : buf;
      for (;;) {
        const nl = preMetaBuf.indexOf(0x0a);
        if (nl < 0) return;
        const line = preMetaBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        preMetaBuf = preMetaBuf.subarray(nl + 1);
        if (line.startsWith(META_PREFIX)) {
          const fields = line.slice(META_PREFIX.length).split(' ');
          metaResolved = true;
          const rest = preMetaBuf;
          preMetaBuf = Buffer.alloc(0);
          resolveMeta({
            hostname: decodeBase64Field(fields[0]) || profile.host,
            root: decodeBase64Field(fields[1]),
            stateDir: decodeBase64Field(fields[2]),
            versionOutput: decodeBase64Field(fields[3]),
          });
          if (rest.length && !agentStdout.destroyed) agentStdout.write(rest);
          return;
        }
      }
    };
    sshProc.stdout.on('data', onStdoutData);
    sshProc.stdout.on('end', () => {
      if (!agentStdout.destroyed) agentStdout.end();
    });

    const finish = () => {
      clearTimeout(procDrain);
      procDrain = undefined;
      clearTimeout(portTimer);
      portTimer = undefined;
      if (finished) return;
      finished = true;
      const status = sshProc.exitCode ?? sshProc.signalCode;
      const diag = getDiagnostics();
      if (!metaResolved || !portResolved) {
        activeChildren.delete(entry);
        if (currentChild === wrapper) currentChild = undefined;
        const err = formatSshDisconnectError(profile.host, status, diag);
        settlePendingError(err);
        return;
      }
      if (closed || currentChild !== wrapper) return;
      const outputClosed = status === null;
      // Remote bash remaps agent exit 255 to 254, so exit status 255 is unambiguously an SSH transport failure.
      if (status === 255) {
        close(formatSshDisconnectError(profile.host, status, diag));
        return;
      }
      if (onExit) {
        onExit({ status, outputClosed, diagnostics: diag });
        return;
      }
      const reason = outputClosed
        ? 'SSH protocol output closed.'
        : 'Agent exited (' + status + ')';
      const err = Object.assign(
        new Error([reason, diag].filter(Boolean).join(' ')),
        outputClosed ? { sshDisconnect: true } : {},
      );
      close(err);
    };

    const onEnd = () => {
      if (finished || closed) return;
      clearTimeout(procDrain);
      procDrain = undefined;
      const exited = sshProc.exitCode !== null || sshProc.signalCode !== null;
      if (exited && sshProc.stdout.readableEnded && sshProc.stderr.readableEnded) {
        setImmediate(finish);
      } else {
        procDrain = setTimeout(finish, 250);
        procDrain.unref();
      }
    };
    const onStderrEnd = () => {
      if (finished || closed) return;
      const exited = sshProc.exitCode !== null || sshProc.signalCode !== null;
      if (exited && sshProc.stdout.readableEnded) {
        clearTimeout(procDrain);
        procDrain = undefined;
        setImmediate(finish);
      }
    };

    sshProc.on('error', (e) => {
      if (!metaResolved || !portResolved) {
        finished = true;
        activeChildren.delete(entry);
        if (currentChild === wrapper) currentChild = undefined;
        settlePendingError(e);
        return;
      }
      if (closed || currentChild !== wrapper) return;
      close('Could not start ssh: ' + e.message);
    });

    sshProc.stdin.on('error', (e) => {
      if (finished || closed) return;
      if (
        e.code === 'EPIPE' ||
        e.code === 'EOF' ||
        e.code === 'ECONNRESET' ||
        e.code === 'ERR_STREAM_DESTROYED'
      ) {
        if (!procDrain) {
          procDrain = setTimeout(finish, 250);
          procDrain.unref();
        }
        return;
      }
      if (!metaResolved || !portResolved) {
        finished = true;
        settlePendingError(e);
      } else if (!closed && currentChild === wrapper) {
        close(e);
      }
    });

    sshProc.once('exit', onEnd);
    sshProc.stdout.once('end', onEnd);
    sshProc.stderr.once('end', onStderrEnd);

    let meta;
    try {
      meta = await metaReady;
      if (reversePort && !portResolved) {
        portTimer = setTimeout(() => {
          if (portResolved) return;
          portResolved = true;
          rejectPort(
            Object.assign(
              new Error(
                'SSH remote port forwarding (-R) did not report an allocated port on "' +
                  profile.host +
                  '". Ensure AllowTcpForwarding is enabled on the remote SSH server.',
              ),
              { code: 'SSH_FORWARD_FAILED', sshDisconnect: false },
            ),
          );
        }, PORT_WAIT_TIMEOUT_MS);
        portTimer.unref();
        await portReady;
      }
    } catch (error) {
      killChild(wrapper);
      throw error;
    } finally {
      clearTimeout(portTimer);
      portTimer = undefined;
    }
    if (closed || currentChild !== wrapper) {
      killChild(wrapper);
      return;
    }

    remoteHostname = meta.hostname;
    remoteRoot = meta.root;
    remoteStateDir = meta.stateDir || meta.root;

    if (validateVersion) {
      try {
        validateVersion(meta.versionOutput);
      } catch (error) {
        killChild(wrapper);
        throw error;
      }
    }

    if (needHandshake) {
      if (bridgeAuthToken) {
        const authPayload = JSON.stringify({
          bridgeUrl: 'http://127.0.0.1:' + allocatedPort + '/tool-call',
          configUrl: 'http://127.0.0.1:' + allocatedPort + '/config',
          token: bridgeAuthToken,
        });
        sshProc.stdin.write('GO ' + Buffer.from(authPayload, 'utf8').toString('base64') + '\n');
      } else {
        sshProc.stdin.write('GO\n');
      }
    }

    return wrapper;
  }

  const host = {
    isRemote: true,
    env: process.env,
    clientVersion,
    send,
    close,
    isClosed: () => closed,
    hostname: () => remoteHostname,
    root: () => remoteRoot,
    stateDir: () => remoteStateDir || remoteRoot,
    remotePort: (localPort) => activeTunnelPort ?? localPort,
    child: () => currentChild,
    ensureScratch: () => remoteRoot,
    spawnChild,
    killChild,
    resolveWindowsCommand: (command, args) => ({ command, args }),
    setAdapter(nextAdapter) {
      adapter = nextAdapter;
    },
  };

  return host;
}
