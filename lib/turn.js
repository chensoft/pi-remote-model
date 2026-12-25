import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import {
  calculateCost,
  clampThinkingLevel,
  createAssistantMessageEventStream,
  getCurrentSystemMessage,
  getSystemMessageText,
  getCurrentTools,
} from '@earendil-works/pi-ai';
import { Connection, withHostKeyPrompt } from './connection.js';
import { TOOL_ID_PREFIX } from './constants.js';
import { getDriver } from './drivers/index.js';
import { profileKey } from './profiles.js';
import { isRetryableSshDisconnect } from './ssh-askpass.js';

const emptyCost = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
const sameProfile = (a, b) =>
  Boolean(a && b && profileKey(a) === profileKey(b) && a.agentDefault === b.agentDefault);
const TOOL_BATCH_WINDOW_MS = 15;

// Stream values directly into a hash with JSON-equivalent semantics and no giant allocations.
function hashValue(hash, value, seen = new Set()) {
  if (value !== null && typeof value === 'object' && typeof value.toJSON === 'function') {
    value = value.toJSON();
  }
  if (value === undefined) return hash.update('u\0');
  if (value === null) return hash.update('z\0');
  const type = typeof value;
  if (type === 'string') {
    hash.update('s');
    hash.update(String(value.length));
    hash.update(':');
    hash.update(value);
    return hash.update('\0');
  }
  if (type === 'number') return hash.update('n' + (Number.isFinite(value) ? String(value) : 'null') + '\0');
  if (type === 'boolean') return hash.update(value ? 't\0' : 'f\0');
  if (type === 'bigint') return hash.update('g' + String(value) + '\0');
  if (type !== 'object') return hash.update('u\0');
  if (seen.has(value)) return hash.update('C\0');
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      hash.update('[');
      hash.update(String(value.length));
      hash.update(':');
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const t = typeof item;
        hashValue(hash, item === undefined || t === 'function' || t === 'symbol' ? null : item, seen);
      }
      return hash.update(']');
    }
    const keys = [];
    for (const key of Object.keys(value)) {
      const entry = value[key];
      const t = typeof entry;
      if (entry === undefined || t === 'function' || t === 'symbol') continue;
      keys.push(key);
    }
    hash.update('{');
    hash.update(String(keys.length));
    hash.update(':');
    for (const key of keys) {
      hashValue(hash, key, seen);
      hashValue(hash, value[key], seen);
    }
    return hash.update('}');
  } finally {
    seen.delete(value);
  }
}

function valueDigest(value) {
  const hash = createHash('sha256');
  hashValue(hash, value);
  return hash.digest('hex');
}

function historyDigest(messages) {
  const hash = createHash('sha256');
  for (const m of messages) {
    // Pi adds accounting and timing metadata after the stream returns.
    hashValue(hash, m.role);
    hashValue(hash, m.timestamp);
    hashValue(hash, m.provider);
    hashValue(hash, m.model);
    hashValue(hash, m.stopReason);
    hashValue(hash, m.content);
    hashValue(hash, m.toolCallId);
    hashValue(hash, m.toolName);
    hashValue(hash, m.isError);
    hashValue(hash, m.errorMessage);
  }
  return hash.digest('hex');
}

function sessionInstructions(profile, message, system) {
  return getDriver(profile.driver)?.prepareSystemInstructions(message, system, getSystemMessageText) ?? { system };
}

function generationParameters(model, options, level) {
  const params = {};
  let budget;
  const applyLayer = (layer) => {
    if (!layer) return;
    const { max_output_tokens, max_tokens, max_completion_tokens, ...sampling } = layer;
    Object.assign(params, sampling);
    budget = max_output_tokens ?? max_tokens ?? max_completion_tokens ?? budget;
  };
  applyLayer(model.samplingParams);
  applyLayer(model.samplingParamsByThinkingLevel?.[level]);
  if (options.temperature !== undefined) params.temperature = options.temperature;
  if (options.maxTokens !== undefined) budget = options.maxTokens;
  applyLayer(options.samplingParams);
  if (budget !== undefined) params.max_output_tokens = budget;
  return params;
}

// Hooks can edit outgoing blocks in place. Keep Pi's transcript intact for the next history comparison.
function inputBlocks(message, model) {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }];
  return message.content.flatMap((block) => {
    if (block.type === 'text') return [{ ...block }];
    if (block.type !== 'image') return [];
    return model.input.includes('image')
      ? [{ ...block }]
      : [{ type: 'text', text: '[Image omitted because this model accepts text input only.]' }];
  });
}

function historyMessage(m, model, images) {
  return {
    role: m.role,
    tool: m.toolName,
    toolCallId: m.toolCallId,
    isError: m.isError,
    stopReason: m.stopReason,
    errorMessage: m.errorMessage,
    content:
      typeof m.content === 'string'
        ? m.content
        : m.content.flatMap((b) => {
            if (b.type === 'text') return [b.text];
            if (b.type === 'toolCall') return [{ id: b.id, tool: b.name, arguments: b.arguments }];
            if (b.type === 'image') {
              if (!model.input.includes('image')) return ['[Earlier image omitted]'];
              images.push(b);
              return ['[Attached history image ' + images.length + ']'];
            }
            return [];
          }),
  };
}

// Match exactly the history Pi could replay, including attachments and completed tool calls.
function toolHistoryDigest(messages, model) {
  const hash = createHash('sha256');
  const acceptsImages = model.input.includes('image');
  for (const m of messages) {
    hashValue(hash, m.role);
    hashValue(hash, m.toolName);
    hashValue(hash, m.toolCallId);
    hashValue(hash, m.isError);
    hashValue(hash, m.stopReason);
    hashValue(hash, m.errorMessage);
    if (typeof m.content === 'string') {
      hashValue(hash, m.content);
    } else {
      let imageIndex = 0;
      const images = [];
      hash.update('C[');
      for (const b of m.content) {
        if (b.type === 'text') {
          hash.update('T:');
          hashValue(hash, b.text);
        } else if (b.type === 'toolCall') {
          hash.update('K:');
          hashValue(hash, b.id);
          hashValue(hash, b.name);
          hashValue(hash, b.arguments);
        } else if (b.type === 'image') {
          if (!acceptsImages) {
            hash.update('O:');
          } else {
            imageIndex++;
            images.push(b);
            hash.update('I:' + imageIndex + '\0');
          }
        }
      }
      hash.update(']I[');
      for (const image of images) hashValue(hash, image);
      hash.update(']');
    }
  }
  return hash.digest('hex');
}

function promptBlocks(messages, system, model, routed) {
  const firstCurrent = messages.findLastIndex((m) => m.role !== 'user') + 1;
  if (!routed && firstCurrent === messages.length)
    throw new Error('Start a new user turn to reconnect the remote agent.');
  const blocks = [];
  if (system) blocks.push({ type: 'text', text: 'Instructions from the Pi workspace:\n' + system });
  if (firstCurrent > 0) {
    const images = [];
    const previous = messages.slice(0, firstCurrent).map((m) => historyMessage(m, model, images));
    blocks.push(
      {
        type: 'text',
        text: 'Previous Pi conversation (completed history):\n' + JSON.stringify(previous),
      },
      ...images.map((image) => ({ ...image })),
    );
  }
  if (routed) {
    blocks.push({
      type: 'text',
      text: 'Continue the user request using the recorded tool results. The recorded tool calls already ran.',
    });
  }
  for (const current of messages.slice(firstCurrent)) blocks.push(...inputBlocks(current, model));
  return blocks;
}

function assistant(model) {
  return {
    role: 'assistant',
    provider: model.provider,
    model: model.id,
    api: model.api,
    timestamp: Date.now(),
    content: [],
    stopReason: 'pending',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: emptyCost() },
  };
}

function setUsage(message, usage) {
  if (!usage) return;
  const parsed = (key) => (Number.isSafeInteger(usage[key]) && usage[key] >= 0 ? usage[key] : 0);
  const input = parsed('inputTokens');
  const output = parsed('outputTokens');
  const cached = parsed('cachedReadTokens');
  const written = parsed('cachedWriteTokens');
  const thought = parsed('thoughtTokens');
  const total = parsed('totalTokens');
  // Pi separates cached input and includes reasoning in output. Some agents
  // count those separately in their totals; keep inclusive counts when ambiguous.
  const cache = cached + written;
  const separateCache = cache > input || total === input + output + cache + thought ||
    (thought <= output && total === input + output + cache);
  const uncached = separateCache ? input : input - cache;
  const separateThought = thought > output || total === uncached + cache + output + thought;
  const allOutput = separateThought ? output + thought : output;
  message.usage.input += uncached;
  message.usage.output += allOutput;
  if (Number.isSafeInteger(usage.thoughtTokens) && usage.thoughtTokens >= 0)
    message.usage.reasoning = (message.usage.reasoning ?? 0) + thought;
  message.usage.cacheRead += cached;
  message.usage.cacheWrite += written;
  message.usage.totalTokens += total || uncached + allOutput + cache;
}

async function collectToolBatch(connection, firstEvent, signal) {
  const batch = [firstEvent];
  const drainQueuedTools = () => {
    while (connection.queue.length && connection.queue[0].type === 'tool') {
      batch.push(connection.queue.shift());
    }
  };
  drainQueuedTools();
  if (connection.queue.length || connection.error || signal?.aborted) return batch;
  // Brief coalesce window captures concurrent MCP tool calls emitted in the same model step.
  const deadline = performance.now() + TOOL_BATCH_WINDOW_MS;
  while (!connection.error && !signal?.aborted) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    let timer;
    let timedOut = false;
    const nextFrame = await new Promise((resolve) => {
      if (connection.queue.length) return resolve(connection.queue.shift());
      if (connection.error) return resolve(undefined);
      const onAbort = () => {
        clearTimeout(timer);
        if (connection.receive?.resolve === onFrame) connection.receive = undefined;
        resolve(undefined);
      };
      const onFrame = (frame) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(frame);
      };
      const onError = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(undefined);
      };
      connection.receive = { resolve: onFrame, reject: onError };
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        signal?.removeEventListener('abort', onAbort);
        if (connection.receive?.resolve === onFrame) connection.receive = undefined;
        resolve(undefined);
      }, remaining).unref();
    });
    if (timedOut || !nextFrame) break;
    if (nextFrame.type !== 'tool') {
      connection.queue.unshift(nextFrame);
      break;
    }
    batch.push(nextFrame);
    drainQueuedTools();
  }
  return batch;
}

// An MCP call pauses the *same* remote ACP prompt while Pi executes its normal local tool.
// The next provider invocation delivers that result back into the waiting MCP request.
export class RemoteTurns {
  workspaceCwd = process.cwd();
  pending = new Map();
  live = new Set();
  contextWindows = new Map();
  prepare(profile, selectedId) {
    if (
      this.idle &&
      this.idle.model === selectedId &&
      sameProfile(this.idle.connection.profile, profile) &&
      !this.idle.connection.error
    ) {
      this.idle.connection.profile = profile;
      profile = undefined;
    }
    if (profile && sameProfile(this.warm?.profile, profile) && !this.warm?.error) {
      this.warm.profile = profile;
      return;
    }
    if (!profile && !this.warm) return;
    this.warm?.close();
    this.warm = profile ? new Connection(profile) : undefined;
  }
  retireProfiles(matches) {
    if (this.warm && matches(this.warm.profile)) this.prepare(undefined);
    for (const connection of this.live) {
      if (!matches(connection.profile)) continue;
      if (this.idle?.connection === connection) this.close(connection);
      else connection.retireAfterTurn = true;
    }
  }
  signedIn(profile) {
    this.retireProfiles((peer) => peer.host === profile.host && peer.driver === profile.driver);
  }
  detachInterrupt(id, entry = this.pending.get(id)) {
    if (!entry?.interrupt) return;
    entry.connection.toolRequests.get(id)?.controller.signal.removeEventListener('abort', entry.interrupt);
    entry.interrupt = undefined;
  }
  close(connection) {
    if (this.idle?.connection === connection) this.idle = undefined;
    this.live.delete(connection);
    for (const [key, entry] of this.pending) {
      if (entry.connection !== connection) continue;
      this.detachInterrupt(key, entry);
      this.pending.delete(key);
    }
    connection.close();
  }
  closeAll(keepIdle = false) {
    if (!keepIdle) this.prepare(undefined);
    for (const c of this.live) if (!keepIdle || this.idle?.connection !== c) this.close(c);
  }
  #computeScopes(reusable, profile, modelId, model, system, tools, parameters, thinking) {
    if (!reusable) return { idleScope: false, checkpointScope: false };
    const base = [
      this.workspaceCwd,
      profile.host,
      profile.driver,
      profile.command,
      profile.args,
      // A refresh can replace the agent's implicit default with a literal model named "default".
      modelId === 'default' ? [modelId, profile.agentDefault] : modelId,
      model.input,
      system,
      tools,
    ];
    // Live idle connections in the same peer process track and restore thinking and parameter overrides.
    const idleScope = createHash('sha256').update(JSON.stringify(base)).digest('hex');
    // Cross-process checkpoint forks start with empty override maps, so require exact thinking/parameter match.
    const checkpointScope = createHash('sha256')
      .update(JSON.stringify([...base, parameters, thinking]))
      .digest('hex');
    return { idleScope, checkpointScope };
  }
  async #acquireConnection({
    profile,
    tools,
    system,
    systemMessage,
    reusable,
    idleScope,
    checkpointScope,
    history,
    options,
    checkpoint,
    confirmHostKey,
    allowIdle = true,
    onConnection,
  }) {
    const idle = this.idle;
    if (allowIdle && reusable && idle) {
      const expectedScope = idle.connection.forked ? checkpointScope : idleScope;
      if (
        history &&
        idle.sessionId === options.sessionId &&
        idle.idleScope === expectedScope &&
        idle.history === history &&
        !idle.connection.error
      ) {
        this.idle = undefined;
        onConnection?.(idle.connection);
        const idleCheckpoint = idle.connection.forkSource
          ? { source: idle.connection.forkSource, scope: idle.scope, history: idle.history }
          : undefined;
        return { connection: idle.connection, continuing: true, reusedIdle: true, idleCheckpoint };
      }
      this.close(idle.connection);
    }
    const resolvedCheckpoint = typeof checkpoint === 'function' ? checkpoint() : checkpoint;
    const forkFrom =
      history && resolvedCheckpoint?.history === history && resolvedCheckpoint.scope === checkpointScope
        ? resolvedCheckpoint.source
        : undefined;
    const instructions = sessionInstructions(profile, systemMessage, system);
    const baseSessionOptions = { system: instructions.system, forkFrom };
    const { connection, ready } = await withHostKeyPrompt(
      profile,
      { signal: options.signal, confirmHostKey },
      async (hostKeyOptions, onActive) => {
        const allowWarm = Object.keys(hostKeyOptions).length === 0;
        const openOnce = async (useWarm) => {
          let candidate;
          let usedWarm = false;
          if (useWarm && sameProfile(this.warm?.profile, profile) && !this.warm.error) {
            candidate = this.warm;
            this.warm = undefined;
            candidate.profile = profile;
            candidate.openPrepared(tools, baseSessionOptions);
            usedWarm = true;
          } else {
            this.prepare(undefined);
            candidate = new Connection(profile, tools, false, false, {
              ...baseSessionOptions,
              ...hostKeyOptions,
            });
          }
          this.live.add(candidate);
          onConnection?.(candidate);
          onActive?.(candidate);
          try {
            options.signal?.throwIfAborted();
            const readyFrame = await candidate.ready();
            return { connection: candidate, ready: readyFrame };
          } catch (error) {
            this.close(candidate);
            throw Object.assign(error, { _usedWarm: usedWarm });
          }
        };
        try {
          return await openOnce(allowWarm);
        } catch (error) {
          const usedWarm = Boolean(error?._usedWarm);
          if (error && typeof error === 'object') delete error._usedWarm;
          if (usedWarm && !options.signal?.aborted && isRetryableSshDisconnect(error)) {
            return await openOnce(false);
          }
          throw error;
        }
      },
    );
    connection.systemApplied = ready.systemApplied;
    connection.harnessContext = instructions.harness;
    connection.forkSource = ready.forkSource;
    connection.forked = ready.forked;
    connection.openSystem = system;
    return { connection, continuing: ready.forked, reusedIdle: false };
  }
  stream(profile, modelId, model, context, options = {}, checkpoint, streamOptions = {}) {
    const confirmHostKey = streamOptions?.confirmHostKey;
    const stream = createAssistantMessageEventStream();
    const message = assistant(model);
    const level = clampThinkingLevel(model, options.reasoning ?? 'off');
    const parameters = generationParameters(model, options, level);
    const thinking = model.reasoning ? model.thinkingLevelMap?.[level] : undefined;
    const emit = (type, data = {}) => stream.push({ type, partial: message, ...data });
    const run = async () => {
      let connection,
        parameterOverrides,
        thinkingOverride,
        idleRetryContext,
        keepOpen = false,
        kind,
        blockMessageId,
        index;
      function endBlock() {
        if (!kind) return;
        const content = message.content[index][kind];
        emit(kind + '_end', { contentIndex: index, content });
        kind = undefined;
      }
      const abort = () => connection?.close(new Error('Remote turn cancelled.'));
      async function amend(payload) {
        if (!options.onPayload) return payload;
        const before = valueDigest(payload);
        const result = (await options.onPayload(payload, model)) ?? payload;
        if (valueDigest(result) !== before) connection.modified = true;
        return result;
      }
      try {
        options.signal?.addEventListener('abort', abort, { once: true });
        options.signal?.throwIfAborted();
        const messages = context.messages.filter((m) => m.role !== 'system');
        const systemMessage = getCurrentSystemMessage(context.messages);
        const system = systemMessage ? getSystemMessageText(systemMessage) : '';
        const last = messages.at(-1);
        const tools =
          options.toolChoice === 'none'
            ? []
            : getCurrentTools(context.messages).map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.parameters,
              }));
        const reusable = Boolean(options.sessionId && !options.disableContinuation);
        const { idleScope, checkpointScope } = this.#computeScopes(
          reusable,
          profile,
          modelId,
          model,
          system,
          tools,
          parameters,
          thinking,
        );
        const previousIndex = messages.findLastIndex((m) => m.role === 'assistant');
        const resultMessages = [];
        let firstResultIndex = -1;
        let lastResultIndex = -1;
        for (let i = previousIndex + 1; i < messages.length; i++) {
          if (messages[i].role === 'toolResult') {
            if (firstResultIndex < 0) firstResultIndex = i;
            lastResultIndex = i;
            resultMessages.push(messages[i]);
          }
        }
        const resultMessage = lastResultIndex > previousIndex ? messages[lastResultIndex] : undefined;
        const interleaved =
          firstResultIndex >= 0 &&
          messages.slice(firstResultIndex, lastResultIndex + 1).some((m) => m.role !== 'toolResult');
        const matchedEntries = [];
        for (const rm of resultMessages) {
          const pendingEntry = this.pending.get(rm.toolCallId);
          if (pendingEntry) {
            this.detachInterrupt(rm.toolCallId, pendingEntry);
            matchedEntries.push({ message: rm, entry: pendingEntry });
          }
        }
        const entry = matchedEntries[0]?.entry;
        const uniqueResultIds = new Set(resultMessages.map((m) => m.toolCallId));
        let pendingCountForConnection = 0;
        if (entry) {
          for (const pendingEntry of this.pending.values()) {
            if (pendingEntry.connection === entry.connection) pendingCountForConnection++;
          }
        }
        const batchMatchesConnection =
          Boolean(entry) &&
          uniqueResultIds.size === resultMessages.length &&
          matchedEntries.length === resultMessages.length &&
          pendingCountForConnection === resultMessages.length &&
          matchedEntries.every((item) => item.entry.connection === entry.connection);
        const requests = matchedEntries.map(({ message: rm, entry: pendingEntry }) =>
          pendingEntry.connection.toolRequests.get(rm.toolCallId),
        );
        const allRequestsActive =
          batchMatchesConnection && requests.every((req) => req && !req.controller.signal.aborted);
        const sameModel =
          batchMatchesConnection && entry.model === model.id && entry.provider === model.provider;
        const historyChanged =
          sameModel && (interleaved || toolHistoryDigest(messages.slice(0, firstResultIndex), model) !== entry.history);
        // Pi delivers steering after tool execution, before the next model decision.
        // An ACP prompt paused on MCP could resume its old plan as soon as it gets the result.
        const steering = resultMessage
          ? messages.slice(firstResultIndex + 1).filter((m) => m.role === 'user')
          : [];
        const toolsChanged = entry && !isDeepStrictEqual(entry.tools, tools);
        // Some drivers snapshot tool declarations at session creation and need a fresh session when tools change.
        const refreshTools =
          sameModel &&
          toolsChanged &&
          Boolean(getDriver(profile.driver)?.rebuildOnToolChange) &&
          allRequestsActive &&
          !entry.connection.error;
        let restartForSteering = steering.length > 0;
        const restartForContext = historyChanged || refreshTools;
        if (
          sameModel &&
          restartForSteering &&
          !restartForContext &&
          entry.connection.supportsSteering &&
          allRequestsActive
        ) {
          connection = entry.connection;
          const payload = await amend({
            type: 'prompt',
            model: modelId,
            prompt: steering.flatMap((m) => inputBlocks(m, model)),
          });
          options.signal?.throwIfAborted();
          const batchIds = resultMessages.map((m) => m.toolCallId);
          restartForSteering = !(await connection.steer(resultMessage.toolCallId, payload.prompt, batchIds));
          options.signal?.throwIfAborted();
          connection = undefined;
        }
        if (sameModel && !restartForContext && !restartForSteering) {
          connection = entry.connection;
          parameterOverrides = entry.parameterOverrides;
          thinkingOverride = entry.thinkingOverride;
          message.providerThinkingLevel = entry.thinking;
          for (const rm of resultMessages) this.pending.delete(rm.toolCallId);
          const systemChanged = system !== entry.system;
          // Attach settings and workspace updates to the first live request so the peer applies
          // them while every call in the batch is still paused on MCP.
          let firstActiveIndex = requests.findIndex((req) => req && !req.controller.signal.aborted);
          if (firstActiveIndex < 0) firstActiveIndex = 0;
          const resolvedThinking = thinkingOverride ? thinkingOverride.value : thinking;
          for (let i = 0; i < resultMessages.length; i++) {
            const rm = resultMessages[i];
            const isSettingsCarrier = i === firstActiveIndex;
            const result = { isError: rm.isError, content: inputBlocks(rm, model) };
            if (isSettingsCarrier && systemChanged) result.workspaceInstructions = system;
            const amended = await amend(result);
            options.signal?.throwIfAborted();
            if (i === 0) message.timestamp = Date.now();
            connection.send({
              type: 'result',
              id: rm.toolCallId,
              result: amended,
              // An effort switch can reset even unchanged sampling selectors.
              parameters: isSettingsCarrier ? { ...parameters, ...parameterOverrides } : undefined,
              thinking: isSettingsCarrier ? (resolvedThinking ?? null) : undefined,
              tools: isSettingsCarrier && toolsChanged ? tools : undefined,
            });
          }
        } else {
          const routed = Boolean(entry || last?.role === 'toolResult');
          if (routed) {
            const previous = messages[previousIndex];
            const switched =
              previous && (previous.model !== model.id || previous.provider !== model.provider);
            const hasCall = resultMessages.every((rm) =>
              previous?.content.some((b) => b.type === 'toolCall' && b.id === rm.toolCallId),
            );
            const remoteWithdrawn = resultMessages.some((rm) => {
              if (!rm.toolCallId.startsWith(TOOL_ID_PREFIX)) return false;
              const matched = matchedEntries.find((item) => item.message === rm);
              const req = matched?.entry.connection.toolRequests.get(rm.toolCallId);
              return !req || (req.controller.signal.aborted && !restartForSteering);
            });
            // Explicit steering can continue from Pi's recorded outcome after withdrawal.
            // A router alone cannot revive a withdrawn call.
            if (
              !(switched || restartForContext || restartForSteering) ||
              (!hasCall && !historyChanged) ||
              remoteWithdrawn
            ) {
              for (const conn of new Set(matchedEntries.map((item) => item.entry.connection))) this.close(conn);
              throw new Error(
                'The remote tool session ended. Send a new message to continue; the tool will not be repeated.',
              );
            }
            for (const conn of new Set(matchedEntries.map((item) => item.entry.connection))) this.close(conn);
          }
          const prefix = messages.findLastIndex((m) => m.role !== 'user') + 1;
          const history =
            reusable && !routed && prefix > 0 && prefix < messages.length
              ? historyDigest(messages.slice(0, prefix))
              : undefined;
          const acquireArgs = {
            profile,
            tools,
            system,
            systemMessage,
            reusable,
            idleScope,
            checkpointScope,
            history,
            options,
            checkpoint,
            confirmHostKey,
            onConnection: (c) => {
              connection = c;
            },
          };
          const sendPrompt = async (acquired) => {
            connection = acquired.connection;
            parameterOverrides = undefined;
            thinkingOverride = undefined;
            const payload = {
              type: 'prompt',
              model: modelId,
              thinking: thinking ?? undefined,
              parameters: { ...parameters },
              prompt: acquired.continuing
                ? messages.slice(prefix).flatMap((m) => inputBlocks(m, model))
                : promptBlocks(messages, connection.systemApplied ? connection.harnessContext : system, model, routed),
            };
            const amended = await amend(payload);
            // Hooks amend the prompt, while continuation hooks see a tool result.
            // Keep their changes without freezing Pi's effort-dependent defaults.
            const effective = amended.parameters ?? {};
            if (amended.thinking !== (thinking ?? undefined)) thinkingOverride = { value: amended.thinking };
            parameterOverrides = {};
            for (const key of new Set([...Object.keys(parameters), ...Object.keys(effective)])) {
              if (!isDeepStrictEqual(parameters[key], effective[key])) parameterOverrides[key] = effective[key];
            }
            options.signal?.throwIfAborted();
            message.timestamp = Date.now();
            connection.send({ ...amended, type: 'prompt' });
          };
          let acquired = await this.#acquireConnection(acquireArgs);
          options.signal?.throwIfAborted();
          const reconnectStaleIdle = async (deadConnection, idleCheckpoint) => {
            this.close(deadConnection);
            connection = undefined;
            const fresh = await this.#acquireConnection({
              ...acquireArgs,
              allowIdle: false,
              checkpoint: idleCheckpoint ?? checkpoint,
            });
            options.signal?.throwIfAborted();
            await sendPrompt(fresh);
            return fresh;
          };
          try {
            await sendPrompt(acquired);
          } catch (err) {
            if (acquired.reusedIdle && !options.signal?.aborted && isRetryableSshDisconnect(err)) {
              acquired = await reconnectStaleIdle(acquired.connection, acquired.idleCheckpoint);
            } else {
              throw err;
            }
          }
          if (acquired.reusedIdle) {
            const idleCheckpoint = acquired.idleCheckpoint;
            idleRetryContext = {
              reconnectAndSend: () => reconnectStaleIdle(connection, idleCheckpoint),
            };
          }
        }
        await options.onResponse?.({ status: 200, headers: {} }, model);
        options.signal?.throwIfAborted();
        emit('start');
        for (;;) {
          let event;
          try {
            event = await connection.next();
          } catch (err) {
            if (idleRetryContext && !options.signal?.aborted && isRetryableSshDisconnect(err)) {
              const retry = idleRetryContext;
              idleRetryContext = undefined;
              await retry.reconnectAndSend();
              continue;
            }
            throw err;
          }
          idleRetryContext = undefined;
          options.signal?.throwIfAborted();
          await options.onProviderStreamEvent?.(event, model);
          options.signal?.throwIfAborted();
          if (event.type === 'plan' || event.type === 'tool_update' || event.type === 'usage_update') continue;
          if (event.type === 'thinking_level') {
            message.providerThinkingLevel = event.value;
          } else if (event.type === 'text' || event.type === 'thinking') {
            if (typeof event.text !== 'string' || !event.text) continue;
            if (kind !== event.type || blockMessageId !== event.messageId || event.standalone) {
              endBlock();
              kind = event.type;
              blockMessageId = event.messageId;
              index = message.content.length;
              message.content.push({ type: kind, [kind]: '' });
              emit(kind + '_start', { contentIndex: index });
            }
            message.content[index][kind] += event.text;
            emit(kind + '_delta', { contentIndex: index, delta: event.text });
            if (event.standalone) endBlock();
          } else if (event.type === 'tool') {
            const batch = await collectToolBatch(connection, event, options.signal);
            options.signal?.throwIfAborted();
            if (connection.error) throw connection.error;
            const emittedIds = [];
            for (let i = 0; i < batch.length; i++) {
              const toolEvent = batch[i];
              if (i > 0) {
                await options.onProviderStreamEvent?.(toolEvent, model);
                options.signal?.throwIfAborted();
              }
              if (!tools.some((t) => t.name === toolEvent.name)) {
                connection.send({
                  type: 'result',
                  id: toolEvent.id,
                  result: {
                    isError: true,
                    content: [{ type: 'text', text: 'Tool disabled in this Pi session.' }],
                  },
                });
                continue;
              }
              endBlock();
              const toolCall = {
                type: 'toolCall',
                id: toolEvent.id,
                name: toolEvent.name,
                arguments: toolEvent.args,
              };
              const contentIndex = message.content.length;
              message.content.push(toolCall);
              emit('toolcall_start', { contentIndex });
              emit('toolcall_delta', { contentIndex, delta: JSON.stringify(toolEvent.args) });
              emit('toolcall_end', { contentIndex, toolCall });
              emittedIds.push(toolEvent.id);
            }
            if (!emittedIds.length) continue;
            message.stopReason = 'toolUse';
            const digest = toolHistoryDigest([...messages, message], model);
            for (const id of emittedIds) {
              this.pending.set(id, {
                connection,
                history: digest,
                model: model.id,
                provider: model.provider,
                thinking: message.providerThinkingLevel,
                thinkingOverride,
                parameterOverrides,
                tools,
                system,
              });
            }
            keepOpen = true;
            break;
          } else if (event.type === 'done') {
            endBlock();
            if (Number.isSafeInteger(event.contextWindow) && event.contextWindow > 0) {
              const windows = this.contextWindows.get(profile) ?? new Map();
              windows.set(modelId, event.contextWindow);
              this.contextWindows.set(profile, windows);
            }
            setUsage(message, event.usage);
            calculateCost(model, message.usage);
            if (event.cost !== undefined) {
              message.usage.cost.total = event.cost;
              message.usage.cost.totalFromProvider = true;
            }
            message.rawStopReason = event.reason;
            if (event.warning) throw new Error(event.warning);
            if (event.reason === 'cancelled') {
              message.stopReason = 'aborted';
              message.errorMessage = 'Remote agent cancelled the prompt.';
              stream.push({ type: 'error', reason: 'aborted', error: message });
              return;
            }
            if (!['end_turn', 'max_tokens', 'max_turn_requests'].includes(event.reason))
              throw new Error('Remote agent stopped: ' + event.reason);
            message.stopReason = event.reason === 'end_turn' ? 'stop' : 'length';
            if (
              reusable &&
              ['stop', 'length'].includes(message.stopReason) &&
              !connection.modified &&
              connection.openSystem === system &&
              !connection.error &&
              !connection.retireAfterTurn
            ) {
              if (this.idle) this.close(this.idle.connection);
              this.idle = {
                connection,
                model: model.id,
                sessionId: options.sessionId,
                idleScope: connection.forked ? checkpointScope : idleScope,
                scope: checkpointScope,
                history: historyDigest([...messages, message]),
              };
              keepOpen = true;
            }
            break;
          } else throw new Error('Unexpected remote event: ' + event.type);
        }
        stream.push({ type: 'done', reason: message.stopReason, message });
      } catch (e) {
        endBlock();
        message.stopReason = options.signal?.aborted ? 'aborted' : 'error';
        message.errorMessage = e?.message ?? String(e);
        stream.push({ type: 'error', reason: message.stopReason, error: message });
      } finally {
        options.signal?.removeEventListener('abort', abort);
        if (connection && !keepOpen) this.close(connection);
        stream.end();
      }
    };
    void run();
    return stream;
  }
}
