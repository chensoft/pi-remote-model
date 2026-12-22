import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { gzipSync } from 'node:zlib';
import { getDriver, isValidDriver } from './drivers/index.js';
import { isSshDestination } from './ssh-aliases.js';
import {
  createHostKeyAskpass,
  formatSshDisconnectError,
  isUnknownHostKeyError,
} from './ssh-askpass.js';

const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const peerBundleModules = [
  ['./peer/runtime.cjs', new URL('./peer/runtime.cjs', import.meta.url)],
  ['./peer/agy.cjs', new URL('./peer/agy.cjs', import.meta.url)],
  ['./peer/acp.cjs', new URL('./peer/acp.cjs', import.meta.url)],
  ['./peer/claude.cjs', new URL('./peer/claude.cjs', import.meta.url)],
  ['./peer/codex.cjs', new URL('./peer/codex.cjs', import.meta.url)],
  ['./peer/pi.cjs', new URL('./peer/pi.cjs', import.meta.url)],
  ['./peer.cjs', new URL('./peer.cjs', import.meta.url)],
];

let cachedScript;
function getScript() {
  if (!cachedScript) {
    const windowsJob = readFileSync(new URL('./windows-job.ps1', import.meta.url), 'utf8');
    const moduleEntries = peerBundleModules
      .map(([id, url]) => {
        const source = readFileSync(url, 'utf8');
        return JSON.stringify(id) + ': function(require, module, exports) {\n' + source + '\n}';
      })
      .join(',\n');
    const bundle =
      '"use strict";\n(() => {\nconst bundledVersion = ' +
      JSON.stringify(packageVersion) +
      ';\nconst bundledWindowsJob = ' +
      JSON.stringify(windowsJob) +
      ';\nconst __modules = {\n' +
      moduleEntries +
      '\n};\nconst __cache = {};\nconst __posix = require("node:path").posix;\n' +
      'function __makeRequire(fromId) {\n' +
      '  const dir = __posix.dirname(fromId);\n' +
      '  return function __require(id) {\n' +
      '    if (id.startsWith(".")) {\n' +
      '      let resolved = __posix.normalize(__posix.join(dir, id));\n' +
      '      if (!resolved.startsWith(".")) resolved = "./" + resolved;\n' +
      '      if (Object.prototype.hasOwnProperty.call(__modules, resolved)) {\n' +
      '        if (!__cache[resolved]) {\n' +
      '          const mod = { exports: {} };\n' +
      '          __cache[resolved] = mod;\n' +
      '          __modules[resolved](__makeRequire(resolved), mod, mod.exports);\n' +
      '        }\n' +
      '        return __cache[resolved].exports;\n' +
      '      }\n' +
      '    }\n' +
      '    return require(id);\n' +
      '  };\n' +
      '}\n' +
      '__makeRequire("./")("./peer.cjs").startPeer();\n' +
      '})();\n';
    cachedScript = gzipSync(Buffer.from(bundle)).toString('base64');
  }
  return cachedScript;
}

// Send the compressed helper over stdin to keep the remote shell command short on Windows as well.
const launch = `node --input-type=commonjs -e "const r=require('node:readline').createInterface({input:process.stdin});r.once('line',s=>{r.close();eval(require('node:zlib').gunzipSync(Buffer.from(s,'base64')).toString())})"`;

const verifiedVersions = new Set();
const versionCacheKey = (profile) => getDriver(profile.driver)?.versionCacheKey(profile);

export function checkProfile(profile) {
  if (!isSshDestination(profile.host)) {
    throw new Error(
      'Enter an SSH host alias or user@hostname. Configure ports and IPv6 addresses in your SSH config.',
    );
  }
  if (
    !isValidDriver(profile.driver) ||
    typeof profile.command !== 'string' ||
    !profile.command.trim() ||
    /[\x00-\x1f]/.test(profile.command) ||
    !Array.isArray(profile.args) ||
    !profile.args.every((x) => typeof x === 'string' && !x.includes('\0'))
  ) {
    throw new Error('Invalid agent executable or argument list.');
  }
}

export function checkCatalog({ hostname, models }) {
  const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
  const positive = (v) => v === undefined || (Number.isSafeInteger(v) && v > 0);
  const validSelector = (t) =>
    t === undefined ||
    (t &&
      Array.isArray(t.options) &&
      t.options.every((o) => nonempty(o?.value) && (o.name === undefined || typeof o.name === 'string')) &&
      t.options.some((o) => o.value === t.current));
  if (
    !nonempty(hostname) ||
    !Array.isArray(models) ||
    !models.length ||
    !models.every(
      (model) =>
        nonempty(model?.id) &&
        nonempty(model.name) &&
        (model.image === undefined || typeof model.image === 'boolean') &&
        positive(model.contextWindow) &&
        positive(model.maxTokens) &&
        validSelector(model.thinking),
    ) ||
    new Set(models.map((model) => model.id)).size !== models.length
  ) {
    throw new Error('The peer returned an invalid or empty model catalog.');
  }
}

export class Connection {
  toolRequests = new Map();
  constructor(profile, tools, refreshCatalog = false, discoverCapabilities = false, sessionOptions = {}) {
    checkProfile(profile);
    this.profile = profile;
    this.queue = [];
    this.diagnosticsChunks = [];
    this.diagnosticsBytes = 0;
    const {
      env: customEnv,
      interactiveHostKey = false,
      acceptNewHostKey = false,
      ...remoteSessionOptions
    } = sessionOptions;
    const versionKey = !customEnv || interactiveHostKey ? versionCacheKey(profile) : undefined;
    const skipVersionCheck = Boolean(
      versionKey &&
        !refreshCatalog &&
        !discoverCapabilities &&
        !remoteSessionOptions.login &&
        verifiedVersions.has(versionKey),
    );
    this.versionKey = versionKey;
    this.initialized = false;
    this._readyPauseDepth = 0;
    const sshArgs = ['-T'];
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
      launch,
    );
    this.detached = interactiveHostKey && process.platform !== 'win32';
    this.child = spawn('ssh', sshArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.detached ? { detached: true } : {}),
      ...(customEnv ? { env: customEnv } : {}),
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (s) => {
      if (s.length >= 1500) {
        this.diagnosticsChunks = [s.slice(-1500)];
        this.diagnosticsBytes = 1500;
        return;
      }
      this.diagnosticsChunks.push(s);
      this.diagnosticsBytes += s.length;
      while (this.diagnosticsBytes > 3000 && this.diagnosticsChunks.length > 1) {
        this.diagnosticsBytes -= this.diagnosticsChunks.shift().length;
      }
    });
    this.child.on('error', (e) => this.close(e));
    this.child.stdin.on('error', (e) => {
      if (this.error) return;
      // When ssh exits quickly (e.g., host-key or auth failure), writing the bootstrap
      // script can hit EPIPE before stderr and the exit status finish draining.
      if (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED') {
        if (!this.drain) {
          this.drain = setTimeout(() => {
            if (this.error) return;
            const status = this.child.exitCode ?? this.child.signalCode;
            const diag = this.diagnostics.trim();
            if (status !== null || diag) {
              this.close(formatSshDisconnectError(profile.host, status, diag));
            } else {
              e.sshDisconnect = true;
              this.close(e);
            }
          }, 250);
        }
        return;
      }
      this.close(e);
    });
    const decoder = new StringDecoder('utf8');
    let stdoutBuffer = '';
    const onLine = (line) => {
      if (this.error || !line) return;
      try {
        const frame = JSON.parse(line);
        if (frame.type === 'tool') this.toolRequests.set(frame.id, { controller: new AbortController() });
        if (frame.type === 'cancel_tool') {
          // Withdrawal can race with result hooks or delivery. Drain the completion,
          // then rebuild from Pi's history because the peer missed this result.
          this.retireAfterTurn = true;
          this.cancelTool(frame.id);
          return;
        }
        if (frame.type === 'tool_admission') {
          const tool = this.toolRequests.get(frame.id);
          tool?.resolve?.(frame.allowed && !tool.controller.signal.aborted);
          return;
        }
        if (frame.type === 'steer_ack') {
          this.toolRequests.get(frame.id)?.steerAck?.(frame.injected === true);
          return;
        }
        if (frame.type === 'boot') {
          if (tools === undefined) this.send({ type: 'prepare', profile, skipVersionCheck });
          else {
            this.send({
              type: 'open',
              profile,
              tools,
              refreshCatalog,
              discoverCapabilities,
              skipVersionCheck,
              ...remoteSessionOptions,
            });
          }
          return;
        }
        if (frame.type === 'prepared') {
          clearTimeout(this.prepareTimer);
          this.prepareTimer = undefined;
          this.prepared = true;
          this.initialized = true;
          if (versionKey) verifiedVersions.add(versionKey);
          if (this.openFrame) this.send(this.openFrame);
          return;
        }
        if (frame.type === 'ready') {
          this.initialized = true;
          if (versionKey) verifiedVersions.add(versionKey);
        }
        if (frame.type === 'error') {
          if (versionKey && !this.initialized) verifiedVersions.delete(versionKey);
          return this.close(Object.assign(new Error(frame.message), { code: frame.code }));
        }
        if (this.receive) {
          const { resolve } = this.receive;
          this.receive = undefined;
          resolve(frame);
        } else this.queue.push(frame);
      } catch {
        this.close(new Error('Unexpected SSH output. Check the remote shell startup scripts.'));
      }
    };
    const flushStdout = (final) => {
      let idx;
      while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        onLine(line);
      }
      if (final && stdoutBuffer.length) {
        const line = stdoutBuffer.replace(/\r$/, '');
        stdoutBuffer = '';
        onLine(line);
      }
    };
    this.child.stdout.on('data', (chunk) => {
      stdoutBuffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      flushStdout(false);
    });
    this.child.stdout.on('end', () => {
      stdoutBuffer += decoder.end();
      flushStdout(true);
    });
    this.child.stdout.resume();
    // Either the process or its protocol pipe can outlive the other. Drain buffered
    // frames and allow a normal exit status to arrive, without waiting indefinitely.
    const finish = () => {
      if (this.error) return;
      const status = this.child.exitCode ?? this.child.signalCode;
      this.close(formatSshDisconnectError(profile.host, status, this.diagnostics));
      this.child.stdout.destroy();
      this.child.stderr.destroy();
    };
    const onEnd = () => {
      if (this.error) return;
      clearTimeout(this.drain);
      const exited = this.child.exitCode !== null || this.child.signalCode !== null;
      if (exited && this.child.stdout.readableEnded && this.child.stderr.readableEnded)
        setImmediate(finish);
      else this.drain = setTimeout(finish, 250);
    };
    const onStderrEnd = () => {
      if (this.error) return;
      const exited = this.child.exitCode !== null || this.child.signalCode !== null;
      if (exited && this.child.stdout.readableEnded) {
        clearTimeout(this.drain);
        setImmediate(finish);
      }
    };
    this.child.once('exit', onEnd);
    this.child.stdout.once('end', onEnd);
    this.child.stderr.once('end', onStderrEnd);
    if (tools === undefined) {
      this.prepareTimer = setTimeout(
        () => this.close(new Error('Timed out preparing the remote agent.')),
        60_000,
      ).unref();
    }
    this.child.stdin.write(getScript() + '\n');
  }
  get diagnostics() {
    return this.diagnosticsChunks.join('').slice(-1500);
  }
  openPrepared(tools, sessionOptions) {
    clearTimeout(this.prepareTimer);
    this.prepareTimer = undefined;
    this.openFrame = { type: 'open', tools, ...sessionOptions };
    if (this.prepared) this.send(this.openFrame);
  }
  cancelTool(id) {
    const request = this.toolRequests.get(id);
    if (!request) return;
    request.controller.abort();
    request.resolve?.(false);
    request.steerAck?.(false);
  }
  async steer(id, prompt, ids) {
    const request = this.toolRequests.get(id);
    if (!request || request.controller.signal.aborted || this.error) return false;
    // A peer that cannot confirm injection will be closed before it receives the tool result.
    const timer = setTimeout(() => request.steerAck?.(false), 5000);
    try {
      return await new Promise((resolve) => {
        request.steerAck = resolve;
        this.send({ type: 'steer', id, ids, prompt });
      });
    } finally {
      clearTimeout(timer);
      delete request.steerAck;
    }
  }
  async admitTool(id, signal) {
    const request = this.toolRequests.get(id);
    if (!request || request.controller.signal.aborted || signal?.aborted || this.error) return false;
    const cancel = () => request.resolve?.(false);
    // A live SSH transport does not guarantee that its helper is still responding.
    const timer = setTimeout(
      () => this.close(new Error('Timed out confirming the remote tool request.')),
      10_000,
    );
    try {
      return await new Promise((resolve) => {
        request.resolve = resolve;
        signal?.addEventListener('abort', cancel, { once: true });
        this.send({ type: 'admit_tool', id });
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      delete request.resolve;
    }
  }
  send(frame) {
    if (frame.type === 'result') {
      const request = this.toolRequests.get(frame.id);
      this.toolRequests.delete(frame.id);
      // A withdrawn MCP request has no caller. Its ACP completion may already be queued,
      // even if the transport has since closed. A live peer still needs workspace updates,
      // and remaining in-flight tools in a parallel batch still need updated settings.
      const keepForBatchSettings =
        this.toolRequests.size > 0 && (frame.parameters !== undefined || frame.thinking !== undefined);
      if (
        request?.controller.signal.aborted &&
        (this.error || (!frame.tools && frame.result.workspaceInstructions === undefined && !keepForBatchSettings))
      )
        return;
    }
    if (this.error) throw this.error;
    this.child.stdin.write(
      JSON.stringify(frame).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n',
    );
  }
  next() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.error) return Promise.reject(this.error);
    if (this.receive) throw new Error('Concurrent reads on SSH connection');
    return new Promise((resolve, reject) => {
      this.receive = { resolve, reject };
    });
  }
  pauseReadyTimer() {
    this._readyPauseDepth++;
    clearTimeout(this._readyTimer);
    this._readyTimer = undefined;
  }
  resumeReadyTimer() {
    if (this._readyPauseDepth > 0) this._readyPauseDepth--;
    if (this._readyPauseDepth === 0 && !this.error && !this.initialized && this._armReadyTimer) {
      this._armReadyTimer();
    }
  }
  async waitFirstFrame(timeoutMs, timeoutMessage) {
    this._armReadyTimer = () => {
      clearTimeout(this._readyTimer);
      this._readyTimer = setTimeout(() => this.close(new Error(timeoutMessage)), timeoutMs);
    };
    if (this._readyPauseDepth === 0) this._armReadyTimer();
    try {
      return await this.next();
    } finally {
      clearTimeout(this._readyTimer);
      this._readyTimer = undefined;
      this._armReadyTimer = undefined;
    }
  }
  async ready() {
    const data = await this.waitFirstFrame(
      60_000,
      'Timed out opening the remote agent. Verify SSH, agent login, and remote Node.js.',
    );
    if (data.type !== 'ready') throw new Error('Expected the remote model catalog.');
    checkCatalog(data);
    this.supportsSteering = data.supportsSteering === true;
    return data;
  }
  close(reason = new Error('Connection closed')) {
    if (this.error) return;
    clearTimeout(this._readyTimer);
    this._readyTimer = undefined;
    this._armReadyTimer = undefined;
    clearTimeout(this.prepareTimer);
    this.prepareTimer = undefined;
    clearTimeout(this.drain);
    this.drain = undefined;
    if (this.versionKey && !this.initialized) verifiedVersions.delete(this.versionKey);
    this.error = reason;
    for (const id of this.toolRequests.keys()) this.cancelTool(id);
    this.receive?.reject(reason);
    this.receive = undefined;
    this.child.stdin.end();
    // EOF allows the peer to remove its scratch directory and stop the agent before closing SSH.
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const timer = setTimeout(() => {
        if (this.detached && this.child.pid) {
          try {
            process.kill(-this.child.pid, 'SIGTERM');
            return;
          } catch {}
        }
        this.child.kill();
      }, 1000);
      timer.unref();
      this.child.once('exit', () => clearTimeout(timer));
    }
  }
}

async function discoverOnce(profile, signal, sessionOptions = {}, onConnection) {
  signal?.throwIfAborted();
  const conn = new Connection(profile, [], Boolean(profile.models), true, {
    restoreModel: false,
    ...sessionOptions,
  });
  onConnection?.(conn);
  const cancel = () => conn.close(new Error('Discovery cancelled.'));
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const { hostname, models, agentDefault } = await conn.ready();
    // Some agents only publish usage while generating. Keep the last observed window on refresh.
    if (hostname === profile.hostname && Boolean(profile.agentDefault) === agentDefault) {
      const previous = new Map(profile.models?.map((model) => [model.id, model.contextWindow]));
      for (const model of models) {
        const window = previous.get(model.id);
        if (window && model.contextWindow === undefined) model.contextWindow = window;
      }
    }
    return { ...profile, hostname, models, agentDefault };
  } finally {
    signal?.removeEventListener('abort', cancel);
    conn.close();
  }
}

export async function withHostKeyPrompt(profile, options, connectFn) {
  const signal = options?.signal;
  const confirmHostKey = options?.confirmHostKey;
  let initialError;
  try {
    return await connectFn({}, undefined);
  } catch (error) {
    if (!confirmHostKey || signal?.aborted || !isUnknownHostKeyError(error)) throw error;
    initialError = error;
  }
  let activeConn;
  const askpass = await createHostKeyAskpass({
    onPrompt: (prompt, dialogSignal) => confirmHostKey(prompt, dialogSignal),
    onPromptStart: () => activeConn?.pauseReadyTimer(),
    onPromptEnd: () => activeConn?.resumeReadyTimer(),
  });
  let retryError = initialError;
  if (askpass) {
    const cancelAskpass = () => askpass.close();
    signal?.addEventListener('abort', cancelAskpass, { once: true });
    try {
      return await connectFn({ interactiveHostKey: true, env: askpass.env }, (conn) => {
        activeConn = conn;
      });
    } catch (error) {
      retryError = error;
    } finally {
      signal?.removeEventListener('abort', cancelAskpass);
      askpass.close();
    }
    signal?.throwIfAborted();
    if (askpass.declined) {
      throw Object.assign(new Error('SSH host key was not trusted.'), { code: 'HOST_KEY_DECLINED' });
    }
  }
  // Fallback if the local ssh binary did not invoke SSH_ASKPASS (or native askpass was unavailable).
  if ((!askpass || askpass.promptCount === 0) && !signal?.aborted && isUnknownHostKeyError(retryError)) {
    const accepted = Boolean(
      await confirmHostKey(
        'The authenticity of host "' +
          profile.host +
          '" cannot be established.\nTrust this new SSH host key and add it to known_hosts?',
        signal,
      ),
    );
    signal?.throwIfAborted();
    if (!accepted) {
      throw Object.assign(new Error('SSH host key was not trusted.'), { code: 'HOST_KEY_DECLINED' });
    }
    return await connectFn({ acceptNewHostKey: true }, undefined);
  }
  throw retryError;
}

export async function discover(profile, options) {
  const signal = options instanceof AbortSignal ? options : options?.signal;
  const confirmHostKey = options instanceof AbortSignal ? undefined : options?.confirmHostKey;
  return withHostKeyPrompt(profile, { signal, confirmHostKey }, (hostKeyOptions, onActive) =>
    discoverOnce(profile, signal, hostKeyOptions, onActive),
  );
}

export async function loginRemote(profile, interaction) {
  const auth = getDriver(profile.driver)?.auth;
  if (!auth) throw new Error('This remote agent does not support interactive sign-in.');
  interaction.signal?.throwIfAborted();
  const { conn, first } = await withHostKeyPrompt(
    profile,
    { signal: interaction.signal, confirmHostKey: interaction.confirmHostKey },
    async (hostKeyOptions, onActive) => {
      interaction.signal?.throwIfAborted();
      const candidate = new Connection(profile, [], false, false, { login: true, ...hostKeyOptions });
      onActive?.(candidate);
      const cancel = () => candidate.close(new Error('Sign-in cancelled.'));
      interaction.signal?.addEventListener('abort', cancel, { once: true });
      try {
        const frame = await candidate.waitFirstFrame(60_000, 'Timed out waiting for remote sign-in.');
        return { conn: candidate, first: frame };
      } catch (error) {
        candidate.close();
        throw error;
      } finally {
        interaction.signal?.removeEventListener('abort', cancel);
      }
    },
  );
  const cancel = () => conn.close(new Error('Sign-in cancelled.'));
  const dialog = new AbortController();
  interaction.signal?.addEventListener('abort', cancel, { once: true });
  const deadline = (ms = 60_000) =>
    setTimeout(() => conn.close(new Error('Timed out waiting for remote sign-in.')), ms);
  let timer;
  const parseAuthUrl = (url) => {
    if (typeof url !== 'string' || !url || /[\s\x00-\x1f\x7f-\x9f]/.test(url)) return;
    try {
      const parsed = new URL(url);
      if (
        parsed.protocol !== 'https:' ||
        parsed.username ||
        parsed.password ||
        !auth.allowedOrigins.includes(parsed.origin)
      )
        return;
      return parsed.href;
    } catch {
      return;
    }
  };
  try {
    if (first.type === 'login_done') return;
    if (first.type === 'login_device_code') {
      const href = auth.mode === 'device_code' ? parseAuthUrl(first.url) : undefined;
      const code = typeof first.code === 'string' ? first.code.trim() : '';
      if (!href || !code || /[\x00-\x1f\x7f-\x9f]/.test(code))
        throw new Error(auth.unexpectedUrlError);
      clearTimeout(timer);
      const instructions = auth.deviceCodeInstructions
        ? auth.deviceCodeInstructions(profile.host, code)
        : 'Open the URL and enter code: ' + code;
      interaction.notify({ type: 'auth_url', url: href, instructions, deviceCode: code });
      timer = deadline(300_000);
      const done = await conn.next();
      if (done.type !== 'login_done') throw new Error(auth.unexpectedDoneError);
      return;
    }
    const href = first.type === 'login_url' && auth.mode === 'auth_code' ? parseAuthUrl(first.url) : undefined;
    if (!href) throw new Error(auth.unexpectedUrlError);
    clearTimeout(timer);
    interaction.notify({
      type: 'auth_url',
      url: href,
      instructions: auth.urlInstructions(profile.host),
    });
    const completion = conn.next();
    const submit = async () => {
      const code = await interaction.prompt({
        type: 'secret',
        message: auth.codePrompt,
        signal: dialog.signal,
      });
      dialog.signal.throwIfAborted();
      if (!code?.trim()) {
        throw Object.assign(new Error('Sign-in cancelled.'), { code: 'LOGIN_CANCELLED' });
      }
      conn.send({ type: 'login_code', code: code.trim() });
      timer = deadline();
      return completion;
    };
    const done = await Promise.race([completion, submit()]);
    if (done.type !== 'login_done') throw new Error(auth.unexpectedDoneError);
  } finally {
    clearTimeout(timer);
    dialog.abort();
    interaction.signal?.removeEventListener('abort', cancel);
    conn.close();
  }
}
