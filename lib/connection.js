import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getDriver, isValidDriver } from './drivers/index.js';
import { isSshDestination } from './ssh-aliases.js';
import { createHostKeyAskpass, isUnknownHostKeyError } from './ssh-askpass.js';
import { createSshHost } from './ssh-host.js';

const require = createRequire(import.meta.url);
const { createAdapter } = require('./peer.cjs');

const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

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

    const recordDiag = (s) => {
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
    };

    this.host = createSshHost(profile, {
      clientVersion: packageVersion,
      sessionOptions: { env: customEnv, interactiveHostKey, acceptNewHostKey },
      onFrame: (frame) => this._onFrame(frame),
      onClose: (err) => this.close(err ?? new Error('Connection closed')),
      onDiagnostics: recordDiag,
    });
    this.adapter = createAdapter(profile.driver, this.host);
    this.host.setAdapter(this.adapter);

    if (tools === undefined) {
      this.prepareTimer = setTimeout(
        () => this.close(new Error('Timed out preparing the remote agent.')),
        60_000,
      ).unref();
    }

    queueMicrotask(() => {
      if (this.error) return;
      if (tools === undefined) {
        Promise.resolve(this.adapter.prepare({ type: 'prepare', profile, skipVersionCheck }))
          .then(() => {
            if (!this.error) this._onFrame({ type: 'prepared' });
          })
          .catch((err) => this.close(err instanceof Error ? err : new Error(String(err))));
      } else {
        const frame = {
          type: 'open',
          profile,
          tools,
          refreshCatalog,
          discoverCapabilities,
          skipVersionCheck,
          ...remoteSessionOptions,
        };
        const run = remoteSessionOptions.login ? this.adapter.login(frame) : this.adapter.open(frame);
        Promise.resolve(run).catch((err) => this.close(err instanceof Error ? err : new Error(String(err))));
      }
    });
  }
  _onFrame(frame) {
    if (this.error || !frame) return;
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
    if (frame.type === 'prepared') {
      clearTimeout(this.prepareTimer);
      this.prepareTimer = undefined;
      this.prepared = true;
      this.initialized = true;
      if (this.versionKey) verifiedVersions.add(this.versionKey);
      if (this.openFrame) this.send(this.openFrame);
      return;
    }
    if (frame.type === 'ready') {
      this.initialized = true;
      if (this.versionKey) verifiedVersions.add(this.versionKey);
    }
    if (frame.type === 'error') {
      if (this.versionKey && !this.initialized) verifiedVersions.delete(this.versionKey);
      return this.close(Object.assign(new Error(frame.message), { code: frame.code }));
    }
    if (this.receive) {
      const { resolve } = this.receive;
      this.receive = undefined;
      resolve(frame);
    } else this.queue.push(frame);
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
    const dispatch = () => {
      if (frame.type === 'open') return this.adapter.open(frame);
      if (frame.type === 'login_code') return this.adapter.loginCode?.(frame);
      if (frame.type === 'steer') return this.adapter.steer(frame);
      if (frame.type === 'admit_tool') return this.adapter.admitTool(frame);
      if (frame.type === 'result') return this.adapter.toolResult(frame);
      if (frame.type === 'prompt') return this.adapter.prompt(frame);
      throw new Error('Invalid peer frame: ' + frame.type);
    };
    Promise.resolve()
      .then(dispatch)
      .catch((err) => this.close(err instanceof Error ? err : new Error(String(err))));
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
      'Timed out opening the remote agent. Verify SSH, bash, and remote agent CLI.',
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
    if (this.versionKey && !this.initialized) verifiedVersions.delete(this.versionKey);
    this.error = reason;
    for (const id of this.toolRequests.keys()) this.cancelTool(id);
    this.receive?.reject(reason);
    this.receive = undefined;
    this.host?.close(reason);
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
