import { isDeepStrictEqual } from 'node:util';
import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
} from '@earendil-works/pi-ai';
import { Connection } from './connection.js';

const emptyCost = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

function generationParameters(model, options) {
  const level = clampThinkingLevel(model, options.reasoning ?? 'off');
  const params = { temperature: options.temperature };
  let budget = options.maxTokens;
  for (const layer of [model.samplingParams, model.samplingParamsByThinkingLevel?.[level], options.samplingParams]) {
    if (!layer) continue;
    const { max_output_tokens, max_tokens, max_completion_tokens, ...sampling } = layer;
    Object.assign(params, sampling);
    budget = max_output_tokens ?? max_tokens ?? max_completion_tokens ?? budget;
  }
  if (budget !== undefined) params.max_output_tokens = budget;
  return params;
}

function inputBlocks(message, model) {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }];
  return message.content.flatMap((block) => {
    if (block.type === 'text') return [block];
    if (block.type !== 'image') return [];
    return model.input.includes('image')
      ? [block]
      : [{ type: 'text', text: '[Image omitted because this model accepts text input only.]' }];
  });
}
function promptBlocks(messages, system, model, routed) {
  const firstCurrent = messages.findLastIndex((m) => m.role !== 'user') + 1;
  if (!routed && firstCurrent === messages.length)
    throw new Error('Start a new user turn to reconnect the remote agent.');
  const blocks = [];
  if (system) blocks.push({ type: 'text', text: 'Instructions from the Pi workspace:\n' + system });
  if (firstCurrent > 0) {
    const images = [];
    const previous = messages.slice(0, firstCurrent).map((m) => ({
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
    }));
    blocks.push(
      {
        type: 'text',
        text: 'Previous Pi conversation (completed history):\n' + JSON.stringify(previous),
      },
      ...images,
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
  const parsed = (key) => (Number.isFinite(usage[key]) ? Math.max(0, usage[key]) : 0);
  const input = parsed('inputTokens');
  const output = parsed('outputTokens');
  const cached = parsed('cachedReadTokens');
  const written = parsed('cachedWriteTokens');
  const total = parsed('totalTokens');
  // ACP agents differ on whether input includes cache reads and writes. Keep the
  // inclusive convention unless the total or the size of the cache rules it out.
  const cache = cached + written;
  const uncached = total === input + output + cache || cache > input ? input : input - cache;
  message.usage.input += uncached;
  message.usage.output += output;
  if (Number.isFinite(usage.thoughtTokens))
    message.usage.reasoning = (message.usage.reasoning ?? 0) + parsed('thoughtTokens');
  message.usage.cacheRead += cached;
  message.usage.cacheWrite += written;
  message.usage.totalTokens += total || uncached + output + cache;
}
// An MCP call pauses the *same* remote ACP prompt while Pi executes its normal local tool.
// The next provider invocation delivers that result back into the waiting MCP request.
export class RemoteTurns {
  pending = new Map();
  live = new Set();
  contextWindows = new Map();
  close(connection) {
    this.live.delete(connection);
    for (const [key, entry] of this.pending) if (entry.connection === connection) this.pending.delete(key);
    connection.close();
  }
  closeAll() {
    for (const c of this.live) this.close(c);
  }
  stream(profile, modelId, model, context, options = {}, mode) {
    const stream = createAssistantMessageEventStream();
    const message = assistant(model);
    const parameters = generationParameters(model, options);
    const thinking = model.reasoning ? model.thinkingLevelMap?.[options.reasoning ?? 'off'] : undefined;
    const emit = (type, data = {}) => stream.push({ type, partial: message, ...data });
    const run = async () => {
      let connection,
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
      try {
        options.signal?.addEventListener('abort', abort, { once: true });
        options.signal?.throwIfAborted();
        const messages = context.messages.filter((m) => m.role !== 'system');
        const system = getCurrentSystemPrompt(context.messages);
        const last = messages.at(-1);
        const tools =
          options.toolChoice === 'none'
            ? []
            : getCurrentTools(context.messages).map((t) => ({
                name: t.name,
                description: t.description,
                inputSchema: t.parameters,
              }));
        const previousIndex = messages.findLastIndex((m) => m.role === 'assistant');
        const resultIndex = messages.findLastIndex((m) => m.role === 'toolResult');
        const resultMessage = resultIndex > previousIndex ? messages[resultIndex] : undefined;
        const entry = resultMessage && this.pending.get(resultMessage.toolCallId);
        if (entry && entry.model === model.id && entry.provider === model.provider) {
          connection = entry.connection;
          message.providerThinkingLevel = entry.thinking;
          this.pending.delete(resultMessage.toolCallId);
          // ACP agents need not accept simultaneous prompts. Deliver the MCP result first,
          // then submit any steering as user input on this same session at its next idle boundary.
          connection.steering.push(
            ...messages
              .slice(resultIndex + 1)
              .filter((m) => m.role === 'user')
              .flatMap((m) => inputBlocks(m, model)),
          );
          const result = { isError: resultMessage.isError, content: inputBlocks(resultMessage, model) };
          if (system !== entry.system) result.workspaceInstructions = system;
          const amended = (await options.onPayload?.(result, model)) ?? result;
          options.signal?.throwIfAborted();
          connection.send({
            type: 'result',
            id: resultMessage.toolCallId,
            result: amended,
            parameters: isDeepStrictEqual(entry.parameters, parameters) ? undefined : parameters,
            thinking: thinking ?? undefined,
            tools: isDeepStrictEqual(entry.tools, tools) ? undefined : tools,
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
            // A router can hand a completed result to another physical model. A stale
            // or withdrawn remote call still belongs to its interrupted session.
            const live = entry?.connection.toolRequests.get(resultMessage.toolCallId);
            if (
              !switched ||
              !call ||
              (call.id.startsWith('pi-remote-model-') && (!live || live.controller.signal.aborted))
            ) {
              throw new Error(
                'The remote tool session ended. Send a new message to continue; the tool will not be repeated.',
              );
            }
            if (entry) this.close(entry.connection);
          }
          const payload = {
            type: 'prompt',
            model: modelId,
            thinking: thinking ?? undefined,
            mode,
            parameters,
            prompt: promptBlocks(messages, system, model, routed),
          };
          const amended = (await options.onPayload?.(payload, model)) ?? payload;
          options.signal?.throwIfAborted();
          connection = new Connection(profile, tools);
          this.live.add(connection);
          await connection.ready();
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
          if (event.type === 'plan') continue; // Available to Pi's provider_stream_event listeners.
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
            this.pending.set(event.id, {
              connection,
              model: model.id,
              provider: model.provider,
              thinking: message.providerThinkingLevel,
              parameters,
              tools,
              system,
            });
            keepOpen = true;
            message.stopReason = 'toolUse';
            break;
          } else if (event.type === 'done') {
            endBlock();
            if (Number.isSafeInteger(event.contextWindow) && event.contextWindow > 0) {
              const windows = this.contextWindows.get(profile) ?? new Map();
              windows.set(modelId, event.contextWindow);
              this.contextWindows.set(profile, windows);
            }
            setUsage(message, event.usage);
            if (event.cost !== undefined) {
              message.usage.cost.total += event.cost;
              message.usage.cost.totalFromProvider = true;
            }
            message.rawStopReason = event.reason;
            if (event.reason === 'cancelled') {
              message.stopReason = 'aborted';
              message.errorMessage = 'Remote agent cancelled the prompt.';
              stream.push({ type: 'error', reason: 'aborted', error: message });
              return;
            }
            if (!['end_turn', 'max_tokens', 'max_turn_requests'].includes(event.reason))
              throw new Error('Remote agent stopped: ' + event.reason);
            if (connection.steering.length) {
              const followUp = {
                type: 'prompt',
                model: modelId,
                mode,
                parameters,
                thinking: thinking ?? undefined,
                prompt: connection.steering.splice(0),
              };
              const amended = (await options.onPayload?.(followUp, model)) ?? followUp;
              options.signal?.throwIfAborted();
              connection.send(amended);
              continue;
            }
            message.stopReason = event.reason === 'end_turn' ? 'stop' : 'length';
            break;
          } else throw new Error('Unexpected remote event: ' + event.type);
        }
        stream.push({ type: 'done', reason: message.stopReason, message });
      } catch (e) {
        endBlock();
        message.stopReason = options.signal?.aborted ? 'aborted' : 'error';
        message.errorMessage = e.message;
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
