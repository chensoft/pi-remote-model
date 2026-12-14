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
import { Connection } from './connection.js';
import { profileKey } from './profiles.js';

const emptyCost = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
const sameProfile = (a, b) =>
  Boolean(a && b && profileKey(a) === profileKey(b) && a.agentDefault === b.agentDefault);

function historyDigest(messages) {
  const hash = createHash('sha256');
  for (const m of messages) {
    // Pi adds accounting and timing metadata after the stream returns.
    hash.update(JSON.stringify([m.role, m.timestamp, m.provider, m.model, m.stopReason,
      m.content, m.toolCallId, m.toolName, m.isError, m.errorMessage]));
  }
  return hash.digest('hex');
}

function sessionInstructions(profile, message, system) {
  const sections = message?.sections;
  if (profile.driver !== 'agy' || !sections?.tools ||
      !sections.preamble?.startsWith('You are a coding assistant running inside pi,'))
    return { system };
  // agy 1.5.28 can reject Pi's stock harness description in systemPrompt.append with a 429.
  // Keep workspace and tool-use rules at system level and send the harness description once.
  const { preamble, tools, docs, ...instructions } = sections;
  return {
    system: getSystemMessageText({ ...message, sections: instructions }),
    harness: [preamble, tools, docs].filter(Boolean).join('\n\n'),
  };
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
  for (const message of messages) {
    const images = [];
    const history = historyMessage(message, model, images);
    hash.update(JSON.stringify([history, images]));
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
    const previous = messages.slice(0, firstCurrent).map(m => historyMessage(m, model, images));
    blocks.push(
      {
        type: 'text',
        text: 'Previous Pi conversation (completed history):\n' + JSON.stringify(previous),
      },
      ...images.map(image => ({ ...image })),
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
// An MCP call pauses the *same* remote ACP prompt while Pi executes its normal local tool.
// The next provider invocation delivers that result back into the waiting MCP request.
export class RemoteTurns {
  workspaceCwd = process.cwd();
  pending = new Map();
  live = new Set();
  contextWindows = new Map();
  prepare(profile, selectedId) {
    if (this.idle && this.idle.model === selectedId && sameProfile(this.idle.connection.profile, profile) && !this.idle.connection.error) {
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
    this.retireProfiles(peer => peer.host === profile.host && peer.driver === profile.driver);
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
  stream(profile, modelId, model, context, options = {}, mode, checkpoint) {
    const stream = createAssistantMessageEventStream();
    const message = assistant(model);
    const level = clampThinkingLevel(model, options.reasoning ?? 'off');
    const parameters = generationParameters(model, options, level);
    const thinking = model.reasoning ? model.thinkingLevelMap?.[level] : undefined;
    const emit = (type, data = {}) => stream.push({ type, partial: message, ...data });
    const run = async () => {
      let connection, parameterOverrides, thinkingOverride,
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
        const before = JSON.stringify(payload);
        const result = (await options.onPayload(payload, model)) ?? payload;
        if (JSON.stringify(result) !== before) connection.modified = true;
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
        const scope = reusable && createHash('sha256').update(JSON.stringify([
          this.workspaceCwd, profile.host, profile.driver, profile.command, profile.args,
          // A refresh can replace the agent's implicit default with a literal model named "default".
          modelId === 'default' ? [modelId, profile.agentDefault] : modelId,
          model.input, system, tools, mode, parameters, thinking,
        ])).digest('hex');
        const previousIndex = messages.findLastIndex((m) => m.role === 'assistant');
        const resultIndex = messages.findLastIndex((m) => m.role === 'toolResult');
        const resultMessage = resultIndex > previousIndex ? messages[resultIndex] : undefined;
        const entry = resultMessage && this.pending.get(resultMessage.toolCallId);
        if (entry) this.detachInterrupt(resultMessage.toolCallId, entry);
        const request = entry?.connection.toolRequests.get(resultMessage.toolCallId);
        const sameModel = entry && entry.model === model.id && entry.provider === model.provider;
        const historyChanged = sameModel && toolHistoryDigest(messages.slice(0, resultIndex), model) !== entry.history;
        // Pi delivers steering after tool execution, before the next model decision.
        // An ACP prompt paused on MCP could resume its old plan as soon as it gets the result.
        const steering = resultMessage ? messages.slice(resultIndex + 1).filter((m) => m.role === 'user') : [];
        const toolsChanged = entry && !isDeepStrictEqual(entry.tools, tools);
        // agy snapshots eager MCP declarations at session creation, even after a list_changed event.
        const refreshTools = sameModel && toolsChanged && profile.driver === 'agy' &&
          request && !request.controller.signal.aborted && !entry.connection.error;
        let restartForSteering = steering.length > 0;
        const restartForContext = historyChanged || refreshTools;
        if (sameModel && restartForSteering && !restartForContext && entry.connection.supportsSteering &&
            request && !request.controller.signal.aborted) {
          connection = entry.connection;
          const payload = await amend({
            type: 'prompt', model: modelId, prompt: steering.flatMap((m) => inputBlocks(m, model)),
          });
          options.signal?.throwIfAborted();
          restartForSteering = !(await connection.steer(resultMessage.toolCallId, payload.prompt));
          options.signal?.throwIfAborted();
          connection = undefined;
        }
        if (sameModel && !restartForContext && !restartForSteering) {
          connection = entry.connection;
          parameterOverrides = entry.parameterOverrides;
          thinkingOverride = entry.thinkingOverride;
          message.providerThinkingLevel = entry.thinking;
          this.pending.delete(resultMessage.toolCallId);
          const result = { isError: resultMessage.isError, content: inputBlocks(resultMessage, model) };
          if (system !== entry.system) result.workspaceInstructions = system;
          const amended = await amend(result);
          options.signal?.throwIfAborted();
          connection.send({
            type: 'result',
            id: resultMessage.toolCallId,
            result: amended,
            // An effort switch can reset even unchanged sampling selectors.
            parameters: { ...parameters, ...parameterOverrides },
            thinking: thinkingOverride ? thinkingOverride.value : thinking ?? undefined,
            tools: toolsChanged ? tools : undefined,
          });
        } else {
          const routed = Boolean(entry || last?.role === 'toolResult');
          if (routed) {
            const previous = messages[previousIndex];
            const switched =
              previous && (previous.model !== model.id || previous.provider !== model.provider);
            const call = previous?.content.find(
              (b) => b.type === 'toolCall' && b.id === resultMessage?.toolCallId,
            );
            // Explicit steering can continue from Pi's recorded outcome after withdrawal.
            // A router alone cannot revive a withdrawn call.
            if (
              !(switched || restartForContext || restartForSteering) ||
              (!call && !historyChanged) ||
              (resultMessage?.toolCallId.startsWith('pi-remote-model-') &&
                (!request || (request.controller.signal.aborted && !restartForSteering)))
            ) {
              if (entry) this.close(entry.connection);
              throw new Error(
                'The remote tool session ended. Send a new message to continue; the tool will not be repeated.',
              );
            }
            if (entry) this.close(entry.connection);
          }
          const prefix = messages.findLastIndex((m) => m.role !== 'user') + 1;
          const history = reusable && !routed && prefix > 0 && prefix < messages.length
            ? historyDigest(messages.slice(0, prefix)) : undefined;
          const idle = this.idle;
          if (reusable && idle) {
            if (history && idle.sessionId === options.sessionId && idle.scope === scope &&
                idle.history === history && !idle.connection.error) {
              connection = idle.connection;
              this.idle = undefined;
            } else this.close(idle.connection);
          }
          let continuing = Boolean(connection);
          if (!connection) {
            const forkFrom = history && checkpoint?.history === history && checkpoint.scope === scope
              ? checkpoint.source : undefined;
            const instructions = sessionInstructions(profile, systemMessage, system);
            const sessionOptions = { system: instructions.system, forkFrom };
            if (sameProfile(this.warm?.profile, profile) && !this.warm.error) {
              connection = this.warm;
              this.warm = undefined;
              connection.profile = profile;
              connection.openPrepared(tools, sessionOptions);
            } else {
              this.prepare(undefined);
              connection = new Connection(profile, tools, false, false, sessionOptions);
            }
            this.live.add(connection);
            const ready = await connection.ready();
            connection.systemApplied = ready.systemApplied;
            connection.harnessContext = instructions.harness;
            connection.forkSource = ready.forkSource;
            connection.openSystem = system;
            continuing = ready.forked;
          }
          const payload = {
            type: 'prompt',
            model: modelId,
            thinking: thinking ?? undefined,
            mode,
            parameters: { ...parameters },
            prompt: continuing ? messages.slice(prefix).flatMap((m) => inputBlocks(m, model)) :
              promptBlocks(messages, connection.systemApplied ? connection.harnessContext : system, model, routed),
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
          connection.send({ ...amended, type: 'prompt' });
        }
        await options.onResponse?.({ status: 200, headers: {} }, model);
        options.signal?.throwIfAborted();
        emit('start');
        for (;;) {
          const event = await connection.next();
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
            if (!tools.some((t) => t.name === event.name)) {
              connection.send({
                type: 'result',
                id: event.id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: 'Tool disabled in this Pi session.' }],
                },
              });
              continue;
            }
            endBlock();
            const toolCall = { type: 'toolCall', id: event.id, name: event.name, arguments: event.args };
            const contentIndex = message.content.length;
            message.content.push(toolCall);
            emit('toolcall_start', { contentIndex });
            emit('toolcall_delta', { contentIndex, delta: JSON.stringify(event.args) });
            emit('toolcall_end', { contentIndex, toolCall });
            message.stopReason = 'toolUse';
            this.pending.set(event.id, {
              connection,
              history: toolHistoryDigest([...messages, message], model),
              model: model.id,
              provider: model.provider,
              thinking: message.providerThinkingLevel,
              thinkingOverride,
              parameterOverrides,
              tools,
              system,
            });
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
            if (reusable && message.stopReason === 'stop' && !connection.modified &&
                connection.openSystem === system && !connection.error && !connection.retireAfterTurn) {
              if (this.idle) this.close(this.idle.connection);
              this.idle = { connection, model: model.id, sessionId: options.sessionId, scope, history: historyDigest([...messages, message]) };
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
