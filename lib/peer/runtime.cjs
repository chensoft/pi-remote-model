'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

function serializeFrame(frame) {
  return JSON.stringify(frame).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function attachLfLineReader(stream, onLine, onEnd) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const flush = (final) => {
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      onLine(line);
    }
    if (final && buffer.length) {
      const line = buffer.replace(/\r$/, '');
      buffer = '';
      onLine(line);
    }
  };
  stream.on('data', (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    flush(false);
  });
  stream.on('end', () => {
    buffer += decoder.end();
    flush(true);
    onEnd?.();
  });
  // Explicit resume is required when the stream was paused beforehand (e.g. by the bootstrap readline.close()).
  stream.resume?.();
}

function buildEnv(baseEnv = process.env, platform = process.platform, home = os.homedir()) {
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const pathKey =
    platform === 'win32'
      ? Object.keys(baseEnv).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
      : 'PATH';
  return {
    ...baseEnv,
    [pathKey]: [
      baseEnv[pathKey],
      pathApi.join(home, '.local', 'bin'),
      ...(platform === 'win32' && baseEnv.LOCALAPPDATA
        ? [pathApi.join(baseEnv.LOCALAPPDATA, 'agy', 'bin')]
        : []),
    ]
      .filter(Boolean)
      .join(delimiter),
  };
}

// Detached workers can leave the agent's process group while remaining its children.
// Capture the parent links before killing the agent, while those links still exist.
function stopDetachedWorkersFromProc(agentPid) {
  const pending = [agentPid];
  const seen = new Set(pending);
  const detached = [];
  let readAny = false;
  while (pending.length) {
    const pid = pending.pop();
    let tasks;
    try {
      tasks = fs.readdirSync('/proc/' + pid + '/task');
    } catch {
      continue;
    }
    for (const tid of tasks) {
      let text;
      try {
        text = fs.readFileSync('/proc/' + pid + '/task/' + tid + '/children', 'utf8');
        if (pid === agentPid) readAny = true;
      } catch {
        continue;
      }
      for (const token of text.trim().split(/\s+/)) {
        const childPid = Number(token);
        if (!Number.isSafeInteger(childPid) || childPid <= 1 || seen.has(childPid)) continue;
        seen.add(childPid);
        pending.push(childPid);
        try {
          const stat = fs.readFileSync('/proc/' + childPid + '/stat', 'utf8');
          const afterName = stat.lastIndexOf(')');
          if (afterName < 0) continue;
          const fields = stat.slice(afterName + 2).split(' ');
          const group = Number(fields[2]);
          if (Number.isSafeInteger(group) && group !== agentPid) detached.push(childPid);
        } catch {
          // The worker may have already exited.
        }
      }
    }
  }
  if (!readAny) return false;
  // Kill only after traversing the full tree so grandchildren are not reparented first.
  for (const pid of detached) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The worker may have already exited.
    }
  }
  return true;
}

function stopDetachedWorkers(agentPid) {
  if (process.platform === 'linux' && fs.existsSync('/proc/' + agentPid + '/task')) {
    try {
      if (stopDetachedWorkersFromProc(agentPid)) return;
    } catch {
      // Fall back to ps if /proc traversal fails.
    }
  }
  let listing;
  const psOptions = {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 500,
    maxBuffer: 8 * 1024 * 1024,
  };
  const candidates =
    typeof process.geteuid === 'function'
      ? [
          ['-u', String(process.geteuid()), '-o', 'pid=,ppid=,pgid='],
          ['-A', '-o', 'pid=,ppid=,pgid='],
        ]
      : [['-A', '-o', 'pid=,ppid=,pgid=']];
  for (const psArgs of candidates) {
    try {
      listing = execFileSync('ps', psArgs, psOptions);
      break;
    } catch {
      // Retry with portable -A on BSD/BusyBox ps; process-group cleanup still works if ps is unavailable.
    }
  }
  if (!listing) return;
  const children = new Map();
  for (const line of listing.trim().split('\n')) {
    const [pid, parent, group] = line.trim().split(/\s+/).map(Number);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ pid, group });
  }
  const pending = [agentPid];
  while (pending.length) {
    for (const { pid, group } of children.get(pending.pop()) ?? []) {
      pending.push(pid);
      if (group === agentPid) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The worker may have already exited.
      }
    }
  }
}

function makeScratchWritable(root) {
  const uid = process.platform === 'win32' ? undefined : process.geteuid();
  const pending = [root];
  while (pending.length) {
    const current = pending.pop();
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) continue;
    if (uid !== undefined && stat.uid !== uid) continue;
    if (stat.isDirectory()) {
      if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(current, (stat.mode & 0o7777) | 0o700);
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.isDirectory() || (process.platform === 'win32' && !entry.isSymbolicLink()))
          pending.push(path.join(current, entry.name));
      }
    } else if (process.platform === 'win32' && (stat.mode & 0o200) === 0) {
      fs.chmodSync(current, (stat.mode & 0o7777) | 0o600);
    }
  }
}

function removeScratch(root) {
  const options = {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 15 : 3,
    retryDelay: 100,
  };
  try {
    fs.rmSync(root, options);
  } catch (error) {
    if (!['EACCES', 'EPERM', ...(process.platform === 'win32' ? ['EBUSY', 'ENOTEMPTY'] : [])].includes(error.code))
      throw error;
    // Agents can leave read-only directory trees or (on Windows) read-only files.
    // On POSIX, only directories need new permissions for unlinking their entries.
    // Never follow symlinks when restoring permissions.
    makeScratchWritable(root);
    fs.rmSync(root, options);
  }
}

function quoteWindowsArgs(args) {
  return args
    .map((arg) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"')
    .join(' ');
}

function parseCmdShim(content, shimDir, nodeExe = process.execPath) {
  // Match standard npm/pnpm/yarn cmd-shim lines invoking node on a script relative to %dp0%/%~dp0.
  const match =
    /(?:^|\r?\n)\s*(?:endLocal\s*&\s*goto\s+#_undefined_#\s+2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&\s*)?(?:"%_prog%"|"%~dp0\\?node\.exe"|node(?:\.exe)?)\s+((?:(?:-[A-Za-z0-9_=.,:-]+|"[^"\r\n]+")\s+)*)"(?:%dp0%\\|%~dp0\\?)([^"\r\n]+\.(?:[cm]?js))"\s+%\*\s*(?:\r?\n|$)/i.exec(
      content,
    );
  if (!match) return;
  const rawFlags = match[1].trim();
  const flags = rawFlags ? rawFlags.match(/"[^"]+"|\S+/g).map((t) => t.replace(/^"|"$/g, '')) : [];
  const scriptPath = path.resolve(shimDir, match[2]);
  const siblingNode = path.join(shimDir, 'node.exe');
  const resolvedNode = fs.existsSync(siblingNode) ? siblingNode : nodeExe;
  return { command: resolvedNode, args: [...flags, scriptPath] };
}

function resolveWindowsCommand(command, args, baseEnv = buildEnv()) {
  const trimmed = command.trim();
  const pathKey = Object.keys(baseEnv).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const pathDirs = (baseEnv[pathKey] || '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const resolveCmdFile = (cmdPath) => {
    let stat;
    try {
      stat = fs.statSync(cmdPath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size > 4096) return;
    const parsed = parseCmdShim(fs.readFileSync(cmdPath, 'utf8'), path.dirname(cmdPath));
    if (!parsed) return;
    try {
      if (!fs.statSync(parsed.command).isFile()) return;
      if (!fs.statSync(parsed.args.at(-1)).isFile()) return;
    } catch {
      return;
    }
    return { command: parsed.command, args: [...parsed.args, ...args] };
  };
  if (/\.(cmd|bat)$/i.test(trimmed)) {
    const candidates = /[\\/]/.test(trimmed) ? [trimmed] : [trimmed, ...pathDirs.map((dir) => path.join(dir, trimmed))];
    for (const candidate of candidates) {
      const resolved = resolveCmdFile(candidate);
      if (resolved) return resolved;
    }
    throw new Error(
      'Windows .cmd and .bat wrappers are not supported as agent executables unless they are standard npm Node shims; configure the underlying executable directly.',
    );
  }
  // If an extensionless command resolves on PATH only to a .cmd shim, unwrap it directly.
  if (!/[\\/]/.test(trimmed) && !path.extname(trimmed)) {
    for (const dir of pathDirs) {
      for (const ext of ['.exe', '.com']) {
        try {
          if (fs.statSync(path.join(dir, trimmed + ext)).isFile()) return { command, args };
        } catch {
          // Continue searching.
        }
      }
      const resolved = resolveCmdFile(path.join(dir, trimmed + '.cmd'));
      if (resolved) return resolved;
    }
  }
  return { command, args };
}

function ensureWindowsSupervisorExe(psSource) {
  if (!process.env.LOCALAPPDATA) return;
  const csMatch = /Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/.exec(psSource);
  if (!csMatch) return;
  const csharp = [
    'using System.IO;',
    'using System.Runtime.Serialization;',
    'using System.Runtime.Serialization.Json;',
    csMatch[1],
    '[DataContract] internal class LaunchConfig {',
    '  [DataMember] public string command { get; set; }',
    '  [DataMember] public string arguments { get; set; }',
    '  [DataMember] public int peerPid { get; set; }',
    '  [DataMember] public string workingDirectory { get; set; }',
    '  [DataMember] public string stdoutClosedMarker { get; set; }',
    '}',
    'public static class Program {',
    '  public static int Main(string[] args) {',
    '    try {',
    '      AgentJob.EncloseSupervisor();',
    '      var json = File.ReadAllBytes(args[0]);',
    '      LaunchConfig launch;',
    '      using (var ms = new MemoryStream(json)) {',
    '        var ser = new DataContractJsonSerializer(typeof(LaunchConfig));',
    '        launch = (LaunchConfig)ser.ReadObject(ms);',
    '      }',
    '      using (var peer = Process.GetProcessById(launch.peerPid)) {',
    '        var peerHandle = peer.Handle;',
    '        if (peer.StartTime > Process.GetCurrentProcess().StartTime) throw new Exception("The SSH helper has already exited.");',
    '        var start = new ProcessStartInfo { UseShellExecute = false, RedirectStandardOutput = true, FileName = launch.command, Arguments = launch.arguments };',
    '        if (!string.IsNullOrEmpty(launch.workingDirectory)) start.WorkingDirectory = launch.workingDirectory;',
    '        using (var agent = Process.Start(start)) {',
    '          return AgentJob.WaitForAgent(agent, peerHandle, launch.stdoutClosedMarker);',
    '        }',
    '      }',
    '    } catch (Exception ex) {',
    '      Console.Error.WriteLine(ex.Message);',
    '      return 1;',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const hash = createHash('sha256').update(csharp).digest('hex').slice(0, 16);
  const cacheDir = path.join(process.env.LOCALAPPDATA, 'pi-remote-model');
  const exePath = path.join(cacheDir, 'windows-job-' + hash + '.exe');
  if (fs.existsSync(exePath)) return exePath;
  const windir = process.env.WINDIR || 'C:\\Windows';
  const csc = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find((candidate) => fs.existsSync(candidate));
  if (!csc) return;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    const nonce = randomUUID();
    const csFile = path.join(cacheDir, 'windows-job-' + nonce + '.cs');
    const tmpExe = path.join(cacheDir, 'windows-job-' + nonce + '.exe');
    try {
      fs.writeFileSync(csFile, csharp, 'utf8');
      execFileSync(
        csc,
        ['/nologo', '/optimize+', '/r:System.Runtime.Serialization.dll', '/out:' + tmpExe, csFile],
        { stdio: 'ignore', timeout: 15_000, windowsHide: true },
      );
      try {
        fs.renameSync(tmpExe, exePath);
      } catch {
        if (!fs.existsSync(exePath)) return;
      }
      return exePath;
    } finally {
      fs.rmSync(csFile, { force: true });
      fs.rmSync(tmpExe, { force: true });
    }
  } catch {
    return;
  }
}

function createPeerRuntime(adapters, { bundledVersion, bundledWindowsJob } = {}) {
  const env = buildEnv();
  let child;
  let root;
  let clearCurrentDrain;
  let closed = false;
  let started = false;
  let adapter;
  let profile;
  const activeChildren = new Set();

  function terminateProcess(proc) {
    if (!proc) return;
    if (proc.pid) {
      try {
        if (process.platform === 'win32') proc.kill();
        else {
          if (proc.exitCode === null && proc.signalCode === null) stopDetachedWorkers(proc.pid);
          process.kill(-proc.pid, 'SIGKILL');
        }
      } catch {
        try {
          proc.kill();
        } catch {
          // Process may have already exited.
        }
      }
    }
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  }

  function killChild(proc = child) {
    if (!proc) return;
    if (proc === child) {
      clearCurrentDrain?.();
      clearCurrentDrain = undefined;
      child = undefined;
    }
    terminateProcess(proc);
    if (process.platform !== 'win32' || proc.exitCode !== null || proc.signalCode !== null) {
      activeChildren.delete(proc);
    } else {
      proc.once('exit', () => activeChildren.delete(proc));
    }
  }

  const clientVersion =
    typeof bundledVersion === 'string'
      ? bundledVersion
      : (() => {
          try {
            return JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8')).version;
          } catch {
            return '0.0.0';
          }
        })();

  function send(frame) {
    if (!closed) process.stdout.write(serializeFrame(frame) + '\n');
  }

  function close(message, code) {
    if (closed) return;
    if (message) send({ type: 'error', message, code });
    closed = true;
    clearCurrentDrain?.();
    clearCurrentDrain = undefined;
    try {
      adapter?.onClose?.(message || 'Connection closed');
    } catch {
      // Adapter teardown errors must not prevent process/scratch cleanup.
    }
    process.stdin.destroy();
    const live = [...activeChildren];
    activeChildren.clear();
    for (const proc of live) terminateProcess(proc);
    child = undefined;
    process.exitCode = message ? 1 : 0;
    if (root) {
      const scratchRoot = root;
      const cleanup = () => {
        try {
          removeScratch(scratchRoot);
        } catch (error) {
          process.stderr.write('Could not remove the remote agent scratch directory: ' + error.message + '\n');
          process.exitCode = 1;
        }
      };
      // Windows keeps the working directory locked until every supervisor actually exits.
      const pendingWindows =
        process.platform === 'win32'
          ? live.filter((proc) => proc?.pid && proc.exitCode === null && proc.signalCode === null)
          : [];
      if (pendingWindows.length) {
        let remaining = pendingWindows.length;
        const onProcExit = () => {
          if (--remaining === 0) cleanup();
        };
        for (const proc of pendingWindows) proc.once('exit', onProcExit);
      } else {
        cleanup();
      }
    }
  }

  function ensureScratch() {
    if (root) throw new Error('Already initialized');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-remote-model-'));
    return root;
  }

  function resolveLocalStateDir(stateSubdir) {
    if (!stateSubdir) return root;
    const isOwnedNonSymlinkDir = (dirPath) => {
      try {
        const st = fs.lstatSync(dirPath);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        if (process.platform !== 'win32' && typeof process.geteuid === 'function' && st.uid !== process.geteuid()) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    };
    const base =
      process.platform === 'win32'
        ? process.env.LOCALAPPDATA || (os.homedir() ? path.join(os.homedir(), 'AppData', 'Local') : '')
        : (process.env.XDG_STATE_HOME && path.isAbsolute(process.env.XDG_STATE_HOME)
            ? process.env.XDG_STATE_HOME
            : '') || (os.homedir() ? path.join(os.homedir(), '.local', 'state') : '');
    if (base && path.isAbsolute(base)) {
      const parent = path.join(base, 'pi-remote-model');
      const dir = path.join(parent, stateSubdir);
      try {
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
        if (isOwnedNonSymlinkDir(parent)) {
          try {
            fs.mkdirSync(dir, { mode: 0o700 });
          } catch (error) {
            if (error?.code !== 'EEXIST') throw error;
          }
          if (isOwnedNonSymlinkDir(dir)) return dir;
        }
      } catch {
        // Fall back to scratch root.
      }
    }
    return root;
  }

  async function spawnChild(
    command,
    args,
    {
      captureDiagnostics = true,
      onExit,
      cwd,
      cwdMode,
      stateSubdir,
      files,
      versionArgs,
      validateVersion,
      reversePort,
      bridgeAuthToken,
    } = {},
  ) {
    if (closed) return;
    clearCurrentDrain?.();
    clearCurrentDrain = undefined;
    if (!root) root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-remote-model-'));
    const stateDir = stateSubdir ? resolveLocalStateDir(stateSubdir) : root;
    if (Array.isArray(files)) {
      for (const file of files) {
        const rel = String(file.relPath || '').replace(/^\/+/, '');
        if (
          !rel ||
          /[\x00-\x1f\\]/.test(rel) ||
          rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')
        ) {
          throw new Error('Invalid bootstrap file path: ' + file.relPath);
        }
        const dest = path.join(root, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, file.content, { encoding: 'utf8', mode: file.mode ?? 0o600 });
      }
    }
    if (bridgeAuthToken && reversePort) {
      fs.writeFileSync(
        path.join(root, 'pi-bridge-auth.json'),
        JSON.stringify({
          bridgeUrl: 'http://127.0.0.1:' + reversePort + '/tool-call',
          configUrl: 'http://127.0.0.1:' + reversePort + '/config',
          token: bridgeAuthToken,
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
    }
    if (Array.isArray(versionArgs) && versionArgs.length && validateVersion) {
      const versionTarget =
        process.platform === 'win32'
          ? resolveWindowsCommand(command, versionArgs, env)
          : { command, args: versionArgs };
      const out = execFileSync(versionTarget.command, versionTarget.args, {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 8000,
        windowsHide: true,
      });
      validateVersion(out);
    }
    let resolvedCommand = command;
    let resolvedArgs = (args || []).map((a) =>
      String(a).replaceAll('__PI_REMOTE_SCRATCH__', root).replaceAll('__PI_REMOTE_STATE_DIR__', stateDir),
    );
    if (process.platform === 'win32') {
      ({ command: resolvedCommand, args: resolvedArgs } = resolveWindowsCommand(resolvedCommand, resolvedArgs, env));
    }
    const spawnCwd = cwd || (cwdMode === 'state' ? stateDir : root);
    let proc;
    let stdoutClosedMarker;
    if (process.platform === 'win32') {
      const nonce = randomUUID();
      stdoutClosedMarker = path.join(root, 'windows-stdout-closed-' + nonce);
      const source =
        typeof bundledWindowsJob === 'string'
          ? bundledWindowsJob
          : fs.readFileSync(path.join(__dirname, '..', 'windows-job.ps1'), 'utf8');
      const argumentsLine = quoteWindowsArgs(resolvedArgs);
      const launchFile = path.join(root, 'windows-launch-' + nonce + '.json');
      fs.writeFileSync(
        launchFile,
        JSON.stringify({
          command: resolvedCommand,
          arguments: argumentsLine,
          peerPid: process.pid,
          workingDirectory: spawnCwd,
          stdoutClosedMarker,
        }),
      );
      const cachedExe = ensureWindowsSupervisorExe(source);
      const spawnPowerShell = () => {
        const supervisor = path.join(root, 'windows-job.ps1');
        if (!fs.existsSync(supervisor)) fs.writeFileSync(supervisor, source);
        return spawn(
          'powershell.exe',
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            supervisor,
            launchFile,
          ],
          { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );
      };
      if (cachedExe) {
        const candidate = spawn(cachedExe, [launchFile], {
          cwd: root,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        proc = candidate;
        child = candidate;
        activeChildren.add(candidate);
        const spawned = await new Promise((resolve) => {
          const onSpawn = () => {
            candidate.off('error', onError);
            resolve(true);
          };
          const onError = () => {
            candidate.off('spawn', onSpawn);
            resolve(false);
          };
          candidate.once('spawn', onSpawn);
          candidate.once('error', onError);
        });
        if (closed) return;
        if (!spawned) {
          activeChildren.delete(candidate);
          child = undefined;
          proc = spawnPowerShell();
        }
      } else {
        proc = spawnPowerShell();
      }
    } else {
      proc = spawn(resolvedCommand, resolvedArgs, {
        cwd: spawnCwd,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    child = proc;
    activeChildren.add(proc);
    proc.on('error', (e) => {
      if (closed || child !== proc) return;
      close('Could not start ' + profile.command + ': ' + e.message);
    });
    let agentDiagnosticsChunks = [];
    let agentDiagnosticsBytes = 0;
    proc.stderr.setEncoding('utf8');
    if (captureDiagnostics) {
      proc.stderr.on('data', (chunk) => {
        if (chunk.length >= 1500) {
          agentDiagnosticsChunks = [chunk.slice(-1500)];
          agentDiagnosticsBytes = 1500;
          return;
        }
        agentDiagnosticsChunks.push(chunk);
        agentDiagnosticsBytes += chunk.length;
        while (agentDiagnosticsBytes > 3000 && agentDiagnosticsChunks.length > 1) {
          agentDiagnosticsBytes -= agentDiagnosticsChunks.shift().length;
        }
      });
      proc.stderr.pipe(process.stderr, { end: false });
    }
    // EOF can precede exit, and an inherited stdout can outlive the agent.
    // Let the last parsed protocol response complete before reporting disconnection.
    let procDrain;
    let finished = false;
    clearCurrentDrain = () => {
      clearTimeout(procDrain);
      procDrain = undefined;
    };
    const finish = () => {
      clearTimeout(procDrain);
      procDrain = undefined;
      if (finished || closed || child !== proc) return;
      finished = true;
      const status = proc.exitCode ?? proc.signalCode;
      const outputClosed =
        status === null ||
        (process.platform === 'win32' && Boolean(stdoutClosedMarker) && fs.existsSync(stdoutClosedMarker));
      const diagnostics = agentDiagnosticsChunks.join('').slice(-1500).trim();
      if (onExit) {
        onExit({ status, outputClosed, diagnostics });
        return;
      }
      const reason = outputClosed
        ? 'Remote agent protocol output closed.'
        : 'Agent exited (' + status + ')';
      close([reason, diagnostics].filter(Boolean).join(' '));
    };
    const onEnd = () => {
      if (finished || closed || child !== proc) return;
      clearTimeout(procDrain);
      procDrain = undefined;
      const exited = proc.exitCode !== null || proc.signalCode !== null;
      if (exited && proc.stdout.readableEnded) setImmediate(finish);
      else procDrain = setTimeout(finish, 250);
    };
    proc.stdin.on('error', (e) => {
      if (finished || closed || child !== proc) return;
      // When the child exits before draining a large stdin write (e.g., a failed fork),
      // let exit/stdout draining finish so onExit and stderr diagnostics still run.
      if (
        e.code === 'EPIPE' ||
        e.code === 'EOF' ||
        e.code === 'ECONNRESET' ||
        e.code === 'ERR_STREAM_DESTROYED'
      ) {
        if (!procDrain) procDrain = setTimeout(finish, 250);
        return;
      }
      close(e.message);
    });
    proc.once('exit', onEnd);
    proc.stdout.once('end', onEnd);
    return proc;
  }

  const host = {
    isRemote: false,
    env,
    clientVersion,
    send,
    close,
    isClosed: () => closed,
    hostname: () => os.hostname(),
    root: () => root,
    remotePort: (localPort) => localPort,
    child: () => child,
    ensureScratch,
    spawnChild,
    killChild,
    resolveWindowsCommand: (command, args) => resolveWindowsCommand(command, args, env),
  };

  function selectAdapter(nextProfile) {
    if (!adapter) {
      const factory = adapters[nextProfile?.driver];
      if (!factory) throw new Error('Unsupported remote driver: ' + nextProfile?.driver);
      profile = nextProfile;
      adapter = factory(host);
    }
    return adapter;
  }

  async function input(m) {
    if (m.type === 'close') return close();
    if (m.type === 'prepare') {
      await selectAdapter(m.profile).prepare(m);
      if (!closed) send({ type: 'prepared' });
      return;
    }
    if (m.type === 'open') {
      const active = selectAdapter(m.profile);
      return m.login ? active.login(m) : active.open(m);
    }
    if (!adapter) throw new Error('Peer session has not been opened.');
    if (m.type === 'login_code') return adapter.loginCode?.(m);
    if (m.type === 'steer') return adapter.steer(m);
    if (m.type === 'admit_tool') return adapter.admitTool(m);
    if (m.type === 'result') return adapter.toolResult(m);
    if (m.type === 'prompt') return adapter.prompt(m);
    throw new Error('Invalid peer frame: ' + m.type);
  }

  function startPeer() {
    if (started) return;
    started = true;
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, () => close());
    process.stdout.on('error', () => close());
    attachLfLineReader(
      process.stdin,
      (line) => {
        if (!line) return;
        try {
          input(JSON.parse(line)).catch((e) => close(e.message, e.code));
        } catch (e) {
          close(e.message);
        }
      },
      () => close(),
    );
    send({ type: 'boot' });
  }

  return { startPeer, host };
}

module.exports = {
  attachLfLineReader,
  buildEnv,
  createPeerRuntime,
  ensureWindowsSupervisorExe,
  parseCmdShim,
  quoteWindowsArgs,
  removeScratch,
  resolveWindowsCommand,
  serializeFrame,
  stopDetachedWorkers,
};
