// This helper runs on the SSH peer. Its stdin/stdout belong exclusively to Pi.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');

let child, server, root, session, profile, initialization, selector, currentModel, thoughtSelector;
// Keep only a short, otherwise standalone agy warning from the current model step.
let quotaStepText = '';
let hasLegacySelector = false,
  advertisedDefault = false;
let configRevision = 0,
  openingSessions,
  drain,
  modeOverride,
  effortOverride,
  firstPromptCatalogDeadline,
  selectingModel = false;
const modelWaiters = new Set();
let resultQueue = Promise.resolve();
let configOptions = [];
const contextWindows = new Map();
let sessionCost;
let catalog = [],
  toolList = [],
  toolNames = new Set(),
  prefixedToolNames = new Set(),
  pendingWorkspaceUpdate,
  promptModel,
  closed = false,
  nextId = 0;
const calls = new Map();
const toolsInFlight = new Map();
const piToolNames = new Map();
const initialCatalogWait = 500;
const catalogTimeout = 5000;
const selectionTimeout = 2000;
const secret = randomUUID();

function buildEnv(baseEnv = process.env, platform = process.platform, home = os.homedir()) {
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathKey =
    platform === 'win32'
      ? Object.keys(baseEnv).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
      : 'PATH';
  return {
    ...baseEnv,
    [pathKey]: [
      baseEnv[pathKey],
      path.join(home, '.local', 'bin'),
      ...(platform === 'win32' && baseEnv.LOCALAPPDATA
        ? [path.join(baseEnv.LOCALAPPDATA, 'agy', 'bin')]
        : []),
    ]
      .filter(Boolean)
      .join(delimiter),
  };
}
const env = buildEnv();

function send(frame) {
  if (!closed) process.stdout.write(JSON.stringify(frame) + '\n');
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
function notifyModelWaiters() {
  for (const notify of [...modelWaiters]) notify();
}
function makeScratchWritable() {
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
function removeScratch() {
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
    makeScratchWritable();
    fs.rmSync(root, options);
  }
}
function close(message, code) {
  if (closed) return;
  if (message) send({ type: 'error', message, code });
  closed = true;
  clearTimeout(drain);
  drain = undefined;
  notifyModelWaiters();
  for (const call of calls.values()) call.reject(new Error(message || 'Connection closed'));
  calls.clear();
  process.stdin.destroy();
  for (const res of toolsInFlight.values()) res.destroy();
  server?.closeAllConnections();
  server?.close();
  if (child?.pid) {
    try {
      if (process.platform === 'win32') child.kill();
      else {
        if (child.exitCode === null && child.signalCode === null) stopDetachedWorkers(child.pid);
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      child.kill();
    }
  }
  child?.stdout.destroy();
  child?.stderr.destroy();
  process.exitCode = message ? 1 : 0;
  if (root) {
    const cleanup = () => {
      try {
        removeScratch();
      } catch (error) {
        process.stderr.write('Could not remove the remote agent scratch directory: ' + error.message + '\n');
        process.exitCode = 1;
      }
    };
    // Windows keeps the working directory locked until the supervisor actually exits.
    if (process.platform === 'win32' && child?.pid && child.exitCode === null && child.signalCode === null)
      child.once('exit', cleanup);
    else cleanup();
  }
}
function writeAcp(data) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
}
function rpc(method, params, onResult) {
  if (closed) return Promise.reject(new Error('Connection closed'));
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject, onResult });
    writeAcp({ id, method, params });
  });
}
function selectValues(option) {
  return (option?.options ?? []).flatMap((item) => item.options ?? [item]);
}

function configSelector(options, category) {
  return (
    options?.find((o) => o.type === 'select' && o.category === category) ??
    options?.find((o) => o.type === 'select' && o.category == null && o.id === category)
  );
}

function applyConfigOptions(options) {
  if (!Array.isArray(options)) throw new Error('The agent did not return its configuration options.');
  configOptions = options;
  thoughtSelector = configSelector(options, 'thought_level');
  const model = configSelector(options, 'model');
  checkWindow(contextWindows, model ? model.currentValue : currentModel, options);
  if (promptModel?.thinking !== undefined && thoughtSelector?.currentValue !== promptModel.thinking)
    throw new Error('The remote agent changed the requested thinking level during the prompt.');
  if (promptModel?.mode !== undefined && configSelector(options, 'mode')?.currentValue !== promptModel.mode)
    throw new Error('The remote agent changed the requested mode during the prompt.');
  if (promptModel?.parameters) verifyParameters(promptModel.parameters, true);
  // An unrelated configuration update does not change a legacy or default model.
  configRevision++;
  if (!model && !selector) {
    notifyModelWaiters();
    return;
  }
  selector = model;
  currentModel = model?.currentValue;
  catalog = selectValues(model).map((o) => ({ id: o.value, name: o.name ?? o.value }));
  notifyModelWaiters();
  if (promptModel) {
    if (promptModel.id && currentModel !== promptModel.id) throw modelMismatch(promptModel.id);
    // A default turn can receive its first concrete model identity after it starts.
    promptModel.id = currentModel;
  }
}

// Both the initial catalog and selection acknowledgments can arrive as notifications.
function waitForModelSnapshot(timeout, matches) {
  if (closed || (timeout !== undefined && timeout <= 0)) return;
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      modelWaiters.delete(onUpdate);
      resolve();
    };
    const onUpdate = () => {
      if (closed || matches()) finish();
    };
    const timer = timeout === undefined ? undefined : setTimeout(finish, timeout).unref();
    modelWaiters.add(onUpdate);
  });
}

function modelMismatch(requested) {
  return new Error(
    'Requested model "' +
      requested +
      '", but the remote agent reports ' +
      (currentModel ? '"' + currentModel + '"' : 'no selected model') +
      '.',
  );
}

async function setSelection(kind, value, option) {
  const timer = setTimeout(
    () => close('The remote agent did not confirm requested ' + kind + ' "' + value + '".'),
    selectionTimeout,
  ).unref();
  try {
    if (option) {
      const before = configRevision;
      const answer = await rpc(
        'session/set_config_option',
        { sessionId: session, configId: option.id, value, ...(option.type === 'boolean' ? { type: 'boolean' } : {}) },
        (result) => {
          if (result?.configOptions !== undefined) applyConfigOptions(result.configOptions);
        },
      );
      if (!closed && answer?.configOptions === undefined && before === configRevision)
        await waitForModelSnapshot(undefined, () => configRevision !== before);
    } else {
      await rpc('session/set_model', { sessionId: session, modelId: value }, () => {
        if (!selector) currentModel = value;
      });
    }
    if (closed) return;
    if (kind === 'model') {
      if (currentModel !== value) throw modelMismatch(value);
      parameterOverrides.clear();
      modeOverride = undefined;
      effortOverride = undefined;
    }
    if (kind !== 'model' && kind !== 'thinking level' &&
        configOptions.find((o) => o.id === option.id)?.currentValue !== value)
      throw new Error('The remote agent did not confirm ' + kind + ' = ' + value);
    if (kind === 'thinking level' && thoughtSelector?.currentValue !== value)
      throw new Error('The remote agent did not confirm requested thinking level "' + value + '".');
  } finally {
    clearTimeout(timer);
  }
}

async function applyEffort(requested) {
  if (requested === undefined) {
    if (effortOverride && thoughtSelector?.id === effortOverride.id && thoughtSelector.currentValue === effortOverride.applied) {
      const original = effortOverride.original;
      effortOverride = undefined;
      if (selectValues(thoughtSelector).some((o) => o.value === original)) {
        await setSelection('thinking level', original, thoughtSelector);
      }
    } else {
      effortOverride = undefined;
    }
    return;
  }
  if (thoughtSelector?.currentValue !== requested) {
    if (!selectValues(thoughtSelector).some((o) => o.value === requested))
      throw new Error(
        'Thinking level "' +
          requested +
          '" is unavailable for this model. Refresh the connection in /remote-model.',
      );
    const original =
      effortOverride?.id === thoughtSelector.id && effortOverride.applied === thoughtSelector.currentValue
        ? effortOverride.original
        : thoughtSelector.currentValue;
    await setSelection('thinking level', requested, thoughtSelector);
    if (!closed && thoughtSelector) {
      effortOverride = original === requested ? undefined : { id: thoughtSelector.id, original, applied: requested };
    }
  }
}

function setting(id, options = configOptions) {
  return options.find(
    (option) =>
      option.id === id &&
      (option.type === 'select' || option.type === 'boolean') &&
      (option.category == null || option.category === 'model_config' || option.category === 'speed'),
  );
}

function parameterValue(option, requested) {
  if (option.type === 'boolean') return typeof requested === 'boolean' ? requested : undefined;
  return selectValues(option).find(({ value }) => {
    if (typeof value !== 'string') return false;
    if (typeof requested === 'boolean') return value === String(requested);
    if (typeof requested !== 'number') return value === requested;
    return value.trim() !== '' && Number(value) === requested;
  })?.value;
}

function outputSetting() {
  return setting('max_output_tokens') ?? setting('max_tokens') ?? setting('max_completion_tokens');
}

function verifyParameters(applied, duringPrompt = false) {
  for (const [id, value] of applied) {
    if (setting(id)?.currentValue === value) continue;
    if (duringPrompt) throw new Error('The remote agent changed the requested ' + id + ' during the prompt.');
    throw new Error('The remote agent did not confirm ' + id + ' = ' + value);
  }
}

function parameterOption(id) {
  const option = id === 'max_output_tokens' ? outputSetting() : setting(id);
  if (![selector, thoughtSelector, configSelector(configOptions, 'mode')].includes(option)) return option;
}

// Mode, effort and sampling can all change which settings the agent offers.
// Remember requested options as they appear so a later change cannot silently drop one.
function advertisedParameters(parameters, advertised = new Set()) {
  for (const id of Object.keys(parameters ?? {})) {
    if (parameterOption(id)) advertised.add(id);
  }
  return advertised;
}

// Only selectors we actually changed need to be restored. Keep their original
// values across follow-up prompts on the same ACP session.
const parameterOverrides = new Map();
async function applyParameters(parameters, advertised) {
  advertisedParameters(parameters, advertised);
  for (const [key, prior] of parameterOverrides) {
    const option = setting(prior.id);
    if (option?.currentValue !== prior.applied) {
      // A change of effort or mode supplied a new default.
      parameterOverrides.delete(key);
    } else if (parameters?.[key] === undefined) {
      await setSelection(key, prior.original, option);
      if (closed) return new Map();
      advertisedParameters(parameters, advertised);
      parameterOverrides.delete(key);
    }
  }
  const applied = new Map();
  // Set iteration includes options exposed by an earlier selection.
  for (const id of advertised) {
    const requested = parameters[id];
    const option = parameterOption(id);
    if (!option) throw new Error('The remote agent did not confirm ' + id + ' = ' + requested);
    const value = parameterValue(option, requested);
    if (value === undefined) throw new Error('Unsupported ' + id + ' value: ' + requested);
    if (option.currentValue !== value) {
      const original = parameterOverrides.get(id)?.original ?? option.currentValue;
      await setSelection(id, value, option);
      if (closed) return new Map();
      advertisedParameters(parameters, advertised);
      parameterOverrides.set(id, { id: option.id, original, applied: value });
    }
    applied.set(option.id, value);
  }
  verifyParameters(applied);
  return applied;
}

function tokenCount(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function contextWindow() {
  return contextWindows.get(currentModel)?.contextWindow ?? tokenCount(setting('context_size')?.currentValue);
}

// A model can be reselected after another model was active. Compare the new
// selector against the size at observation time, even across intervening switches.
function checkWindow(windows, model, options) {
  // Usage can precede the first snapshot naming the model.
  if (model && windows.has(undefined)) {
    windows.set(model, windows.get(undefined));
    windows.delete(undefined);
  }
  const observation = windows.get(model);
  if (!observation) return;
  const size = setting('context_size', options)?.currentValue;
  if (size === undefined) return;
  if (observation.usageSize !== undefined && observation.usageSize !== size) windows.delete(model);
  else observation.usageSize = size;
}

function modelCapabilities() {
  const result = {};
  const context = contextWindow();
  if (context) result.contextWindow = context;
  const output = selectValues(outputSetting()).map((o) => tokenCount(o.value));
  if (output.length && output.every((n) => n !== undefined)) result.maxTokens = Math.max(...output);
  for (const [key, selector] of [['thinking', thoughtSelector], ['mode', configSelector(configOptions, 'mode')]]) {
    if (!selector) continue;
    const options = selectValues(selector).map(({ value, name }) => ({
      value,
      ...(typeof name === 'string' ? { name } : {}),
    }));
    if (
      options.every((o) => typeof o.value === 'string' && o.value.trim().length > 0) &&
      options.some((o) => o.value === selector.currentValue)
    )
      result[key] = { current: selector.currentValue, options };
  }
  return result;
}

// agy reports some terminal initialization and quota errors as a standalone warning followed by end_turn.
function terminalWarning(text) {
  const warning = /^\r?\n⚠(?:️)? ([^\r\n]+)\r?\n$/.exec(text)?.[1];
  return warning &&
    /^RESOURCE_EXHAUSTED \(code 429\):|failed to construct executor|you have exhausted your quota|\bexceeded\s+(?:(?:your|the)\s+)?(?:(?:individual|third[- ]?party|subscription|model|daily|weekly|monthly)\s+)?quota\b|(?:\b|_)quota[_ -](?:exhausted|exceeded|reached)\b|\busage[_ -]limit[_ -](?:exceeded|reached|exhausted)\b|prepaid balance is insufficient/i.test(
      warning,
    )
    ? warning
    : undefined;
}
// Permission requests contain ToolCallUpdate, which may repeat only the ID.
function recordToolCallIdentity(tool, initial = false) {
  if (typeof tool?.toolCallId !== 'string') return;
  const identities = promptModel.toolCalls;
  if (tool.status === 'completed' || tool.status === 'failed') {
    identities.delete(tool.toolCallId);
    return;
  }
  const identity = (!initial && identities.get(tool.toolCallId)) || {};
  if (tool.name != null) identity.name = tool.name;
  if (tool._meta?.is_mcp_tool_call !== undefined) identity.codexMcp = tool._meta.is_mcp_tool_call === true;
  if (tool.rawInput != null) {
    // rawInput is replaced as a whole. Keep only the MCP routing fields.
    identity.server = tool.rawInput.ServerName;
    identity.tool = tool.rawInput.ToolName;
    identity.codexServer = tool.rawInput.server;
    identity.codexTool = tool.rawInput.tool;
  }
  identities.set(tool.toolCallId, identity);
  return identity;
}

function isWorkspaceToolCall(tool, codexApproval = false) {
  const identity = recordToolCallIdentity(tool, false);
  if (!identity) return false;
  const hasRoute = identity.server !== undefined || identity.tool !== undefined;
  if (hasRoute && (identity.server !== 'pi_workspace' || !toolNames.has(identity.tool))) return false;
  // codex-acp can also correlate ordinary elicitation with the same running tool.
  if (
    identity.codexMcp &&
    (!codexApproval || identity.codexServer !== 'pi_workspace' || !toolNames.has(identity.codexTool))
  )
    return false;
  const named = identity.name !== undefined && prefixedToolNames.has(identity.name);
  if (named) {
    const shortName = identity.name.startsWith('mcp__pi_workspace__')
      ? identity.name.slice('mcp__pi_workspace__'.length)
      : identity.name.slice('mcp_pi_workspace_'.length);
    if (hasRoute && identity.tool !== shortName) return false;
    if (identity.codexMcp && identity.codexTool !== shortName) return false;
    return true;
  }
  const wrapper = identity.name === undefined || identity.name === 'call_mcp_tool';
  return (hasRoute || identity.codexMcp) && wrapper && (!hasRoute || !identity.codexMcp || identity.tool === identity.codexTool);
}

function aliasTools(tools, driver) {
  const aliases = new Map();
  if (driver !== 'agy') return { list: tools, aliases };
  // agy prefixes eager declarations with "mcp_pi_workspace_" inside a 64-character function name.
  const reserved = new Set(tools.map((tool) => tool.name));
  let nextAlias = 0;
  const list = tools.map((tool) => {
    if (/^[A-Za-z0-9_-]{1,47}$/.test(tool.name)) return tool;
    let name;
    do { name = 'pi_tool_' + ++nextAlias; } while (reserved.has(name));
    aliases.set(name, tool.name);
    return { ...tool, name, description: 'Pi tool: ' + tool.name + '\n' + tool.description };
  });
  return { list, aliases };
}

function setTools(tools) {
  const { list, aliases } = aliasTools(tools, profile.driver);
  piToolNames.clear();
  for (const [alias, original] of aliases) piToolNames.set(alias, original);
  toolList = list;
  toolNames = new Set(list.map((tool) => tool.name));
  prefixedToolNames = new Set();
  for (const tool of list) {
    prefixedToolNames.add('mcp_pi_workspace_' + tool.name);
    prefixedToolNames.add('mcp__pi_workspace__' + tool.name);
  }
}
// Pi assistant blocks carry text and thinking. Keep resource contents and references
// readable there without fetching a peer URI or putting binary data in the transcript.
function outputText(block) {
  switch (block?.type) {
    case 'text':
      return block.text;
    case 'resource_link':
      return [block.title || block.name, block.uri, block.description].filter(Boolean).join('\n');
    case 'resource': {
      const resource = block.resource;
      if (!resource) return;
      return typeof resource.text === 'string'
        ? resource.uri + '\n' + resource.text
        : '[Binary resource' +
            (resource.mimeType ? ' (' + resource.mimeType + ')' : '') +
            '] ' +
            resource.uri;
    }
    case 'image':
    case 'audio':
      return '[' + block.type + ' (' + block.mimeType + ')]' + (block.uri ? ' ' + block.uri : '');
  }
}
function usd(cost) {
  if (cost?.currency === 'USD' && Number.isFinite(cost.amount) && cost.amount >= 0) return cost.amount;
}
function onAcp(message) {
  if (!message.method) {
    const pending = calls.get(message.id);
    if (!pending) return;
    calls.delete(message.id);
    if (message.error) {
      const error = new Error(message.error.message || 'ACP request failed');
      if (message.error.code === -32000 && profile.driver === 'agy') {
        error.code = 'AUTH_REQUIRED';
        error.message += ' Sign in to agy on ' + profile.host + ' using Pi /login or /remote-model.';
      }
      pending.reject(error);
    }
    else {
      try {
        // Apply snapshots in wire order, including notifications in this same stdout read.
        pending.onResult?.(message.result);
        pending.resolve(message.result);
      } catch (error) {
        pending.reject(error);
      }
    }
    return;
  }
  if (message.method === 'session/update') {
    const sessionId = message.params?.sessionId;
    if (!sessionId) return;
    const u = message.params.update;
    if (openingSessions && ['config_option_update', 'usage_update'].includes(u?.sessionUpdate)) {
      const early = openingSessions.get(sessionId) ?? { windows: new Map() };
      if (u.sessionUpdate === 'config_option_update') {
        if (Array.isArray(u.configOptions)) {
          early.model = configSelector(u.configOptions, 'model')?.currentValue;
          checkWindow(early.windows, early.model, u.configOptions);
        }
        early.config = u.configOptions;
      } else {
        if (Number.isSafeInteger(u.size) && u.size > 0) {
          const usageSize = Array.isArray(early.config) ? setting('context_size', early.config)?.currentValue : undefined;
          early.windows.set(early.model, { contextWindow: u.size, usageSize });
        }
        if (u.cost != null) early.cost = u.cost;
      }
      openingSessions.set(sessionId, early);
      return;
    }
    if (sessionId !== session) return;
    if (u?.sessionUpdate === 'usage_update') {
      if (Number.isSafeInteger(u.size) && u.size > 0) {
        contextWindows.set(currentModel, { contextWindow: u.size, usageSize: setting('context_size')?.currentValue });
        notifyModelWaiters();
      }
      if (promptModel) {
        promptModel.cost = usd(u.cost);
        send({type: 'usage_update', used: u.used, size: u.size, cost: u.cost});
      } else if (u.cost != null) sessionCost = usd(u.cost);
      return;
    }
    if (u?.sessionUpdate === 'config_option_update') {
      applyConfigOptions(u.configOptions);
      return;
    }
    if (!promptModel) return;
    if (u?.sessionUpdate === 'plan') send({ type: 'plan', entries: u.entries });
    if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
      recordToolCallIdentity(u, u.sessionUpdate === 'tool_call');
      send({ type: 'tool_update', toolCallId: u.toolCallId, title: u.title, name: u.name,
        status: u.status, rawInput: u.rawInput });
    }
    if (profile.driver === 'agy') {
      if (u?.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
        if (quotaStepText !== undefined) {
          quotaStepText =
            quotaStepText.length + u.content.text.length <= 4096 ? quotaStepText + u.content.text : undefined;
        }
      } else if (
        ['agent_thought_chunk', 'plan', 'tool_call', 'tool_call_update'].includes(u?.sessionUpdate)
      ) {
        quotaStepText = '';
      }
    }
    if (u?.sessionUpdate === 'agent_message_chunk' || u?.sessionUpdate === 'agent_thought_chunk') {
      const text = outputText(u.content);
      if (text) {
        send({
          type: u.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking',
          text,
          messageId: u.messageId ?? undefined,
          standalone: u.content.type === 'text' ? undefined : true,
        });
      }
    }
  } else if (message.id !== undefined) {
    if (message.method === 'session/request_permission') {
      const option =
        promptModel &&
        message.params?.sessionId === session &&
        isWorkspaceToolCall(
          message.params.toolCall,
          message.params._meta?.is_mcp_tool_approval === true,
        ) &&
        message.params.options?.find((x) => x.kind === 'allow_once');
      writeAcp({
        id: message.id,
        result: {
          outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
        },
      });
    } else {
      writeAcp({
        id: message.id,
        error: { code: -32601, message: 'Use the pi_workspace MCP server for project operations.' },
      });
    }
  }
}
// These Streamable HTTP revisions use one JSON-RPC message per POST.
const mcpVersions = ['2025-11-25', '2025-06-18'];
const toolListNotification = { jsonrpc: '2.0', method: 'notifications/tools/list_changed' };
const eventHeaders = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' };
let toolEvents;
let toolListChanged = false;

function acceptsEvents(req) {
  return (req.headers.accept ?? '').split(',').some((range) => {
    const [type, ...params] = range
      .toLowerCase()
      .split(';')
      .map((part) => part.trim());
    return type === 'text/event-stream' && !params.some((p) => /^q\s*=\s*0(?:\.0*)?$/.test(p));
  });
}
function eventData(message) {
  return 'event: message\ndata: ' + JSON.stringify(message) + '\n\n';
}
function notifyToolListChanged() {
  if (toolListChanged && toolEvents && !toolEvents.destroyed && !toolEvents.writableNeedDrain) {
    toolListChanged = false;
    toolEvents.write(eventData(toolListNotification));
  }
}

function result(res, id, data) {
  const message = { jsonrpc: '2.0', id, ...data };
  // A client can receive notifications on its tool response without opening a GET stream.
  if (toolListChanged && res.acceptsToolEvents) {
    toolListChanged = false;
    res.writeHead(200, eventHeaders);
    return res.end(eventData(toolListNotification) + eventData(message));
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(message));
}
function cancelTool(id) {
  const res = toolsInFlight.get(id);
  if (!res) return;
  toolsInFlight.delete(id);
  send({ type: 'cancel_tool', id });
  if (!res.destroyed && !res.writableEnded) {
    result(res, res.toolRequestId, { error: { code: -32800, message: 'Tool request cancelled' } });
  }
}
async function onHttp(req, res) {
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== 'http://' + req.socket.localAddress + ':' + req.socket.localPort) {
    return res.writeHead(403).end('Invalid MCP request origin.');
  }
  if (req.url !== '/' + secret) return res.writeHead(404).end();
  const version = req.headers['mcp-protocol-version'];
  if (version !== undefined && !mcpVersions.includes(version)) {
    return res.writeHead(400).end('Unsupported MCP protocol version.');
  }
  if (req.method === 'GET') {
    if (!acceptsEvents(req)) return res.writeHead(406).end();
    if (toolEvents && !toolEvents.destroyed) return res.writeHead(409).end('MCP event stream already open.');
    toolEvents = res;
    res.once('close', () => {
      if (toolEvents === res) toolEvents = undefined;
    });
    res.on('drain', notifyToolListChanged);
    res.writeHead(200, eventHeaders).flushHeaders();
    notifyToolListChanged();
    return;
  }
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'GET, POST' }).end();
  let size = 0;
  const parts = [];
  for await (const chunk of req) {
    if ((size += chunk.length) > 8 * 1024 * 1024) {
      req.resume();
      return res.writeHead(413, { Connection: 'close' }).end();
    }
    parts.push(chunk);
  }
  const rawBody = parts.length === 1 ? parts[0].toString() : Buffer.concat(parts).toString();
  const m = JSON.parse(rawBody);
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    return res.writeHead(400).end('Expected a single JSON-RPC message.');
  }
  if (m.id === undefined) {
    if (m.method === 'notifications/cancelled') {
      for (const [id, pending] of toolsInFlight) {
        if (pending.toolRequestId === m.params?.requestId) cancelTool(id);
      }
    }
    return res.writeHead(202).end();
  }
  switch (m.method) {
    case 'initialize':
      return result(res, m.id, {
        result: {
          protocolVersion: mcpVersions.includes(m.params.protocolVersion)
            ? m.params.protocolVersion
            : mcpVersions[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'pi_workspace', version: '1.0' },
        },
      });
    case 'ping':
      return result(res, m.id, { result: {} });
    case 'tools/list':
      toolListChanged = false;
      return result(res, m.id, { result: { tools: toolList } });
    case 'tools/call': {
      res.acceptsToolEvents = acceptsEvents(req);
      const name = m.params?.name;
      if (!promptModel || !toolNames.has(name))
        return result(res, m.id, { error: { code: -32602, message: 'Tool unavailable' } });
      for (const pending of toolsInFlight.values()) {
        if (pending.toolRequestId === m.id)
          return result(res, m.id, { error: { code: -32600, message: 'Duplicate active request ID' } });
      }
      quotaStepText = '';
      const id = 'pi-remote-model-' + randomUUID();
      toolsInFlight.set(id, res);
      res.once('close', () => cancelTool(id));
      res.toolRequestId = m.id;
      send({ type: 'tool', id, name: piToolNames.get(name) ?? name, args: m.params.arguments || {} });
      return;
    }
    default:
      return result(res, m.id, { error: { code: -32601, message: 'Unknown MCP method' } });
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

function resolveWindowsCommand(command, args, baseEnv = env) {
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
  const csharp =
    [
      'using System.IO;',
      'using System.Runtime.Serialization;',
      'using System.Runtime.Serialization.Json;',
      csMatch[1],
      '[DataContract] internal class LaunchConfig {',
      '  [DataMember] public string command { get; set; }',
      '  [DataMember] public string arguments { get; set; }',
      '  [DataMember] public int peerPid { get; set; }',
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
      '        using (var agent = Process.Start(start)) {',
      '          return AgentJob.WaitForAgent(agent, peerHandle);',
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

let awaitingLoginCode = false;
async function initialize(agentProfile, login = false, skipVersionCheck = false) {
  if (root) throw new Error('Already initialized');
  profile = agentProfile;
  let command = profile.command;
  let args = profile.args || [];
  if (login) {
    if (profile.driver !== 'agy') throw new Error('This agent does not support agy login.');
    args = ['acp', '--login'];
  } else if (profile.driver === 'agy') {
    args = ['--settings', '{"useG1Credits":false}', 'acp', '--disable-telemetry', '--agent', 'pi-remote'];
  }
  if (process.platform === 'win32') {
    ({ command, args } = resolveWindowsCommand(command, args, env));
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-remote-model-'));
  if (!login && profile.driver === 'agy') {
    if (!skipVersionCheck) {
      const versionTarget = process.platform === 'win32' ? resolveWindowsCommand(profile.command, ['--version'], env) : { command: profile.command, args: ['--version'] };
      const version = execFileSync(versionTarget.command, versionTarget.args, {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 8000,
        windowsHide: true,
      }).match(/(\d+)\.(\d+)\.(\d+)/);
      if (!version || +version[1] !== 1 || +version[2] < 5 || (+version[2] === 5 && +version[3] < 18)) {
        throw new Error('The Antigravity profile requires agy 1.x, version 1.5.18 or later.');
      }
    }
    const dir = path.join(root, '.agents', 'agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'pi-remote.md'),
      [
        '---',
        'name: pi-remote',
        'description: Work on the Pi client workspace.',
        'inheritCustomizations: false',
        'excludeDefaultComponents: true',
        'tools: []',
        'mcpServers:',
        '  - name: pi_workspace',
        '---',
        'Pi tool names refer to tools on the pi_workspace MCP server.',
        'Use only pi_workspace tools for project operations. Pi resolves relative paths in its project directory and absolute paths on the Pi client.',
      ].join('\n'),
    );
  }

  if (!login) {
    server = http.createServer((req, res) =>
      onHttp(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(400);
        res.end();
      }),
    );
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    if (closed) {
      server.close();
      return;
    }
  }
  if (process.platform === 'win32') {
    const source =
      typeof bundledWindowsJob === 'string'
        ? bundledWindowsJob
        : fs.readFileSync(path.join(__dirname, 'windows-job.ps1'), 'utf8');
    // ProcessStartInfo on Windows accepts a command line. Quote each
    // argument for the Windows argv parser, including quotes and trailing slashes.
    const argumentsLine = quoteWindowsArgs(args);
    const launchFile = path.join(root, 'windows-launch.json');
    fs.writeFileSync(
      launchFile,
      JSON.stringify({ command, arguments: argumentsLine, peerPid: process.pid }),
    );
    const cachedExe = ensureWindowsSupervisorExe(source);
    const spawnPowerShell = () => {
      const supervisor = path.join(root, 'windows-job.ps1');
      fs.writeFileSync(supervisor, source);
      return spawn(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', supervisor],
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
      child = candidate;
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
        child = undefined;
        child = spawnPowerShell();
      }
    } else {
      child = spawnPowerShell();
    }
  } else {
    child = spawn(command, args, { cwd: root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  child.on('error', (e) => close('Could not start ' + profile.command + ': ' + e.message));
  child.stdin.on('error', (e) => close(e.message));
  let agentDiagnosticsChunks = [];
  let agentDiagnosticsBytes = 0;
  child.stderr.setEncoding('utf8');
  if (login) {
    // Forward only Google's authorization link. CLI diagnostics can contain the pasted redirect URL.
    const readLoginLine = (line) => {
      if (/^https:\/\/accounts\.google\.com\/\S+$/.test(line.trim()) && !awaitingLoginCode) {
        awaitingLoginCode = true;
        send({ type: 'login_url', url: line.trim() });
      }
    };
    for (const pipe of [child.stdout, child.stderr]) createInterface({ input: pipe }).on('line', readLoginLine);
  } else {
    child.stderr.on('data', (chunk) => {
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
    child.stderr.pipe(process.stderr, { end: false });
  }
  // EOF can precede exit, and an inherited stdout can outlive the agent.
  // Let the last parsed ACP response complete before reporting disconnection.
  const finish = () => {
    if (closed) return;
    const status = child.exitCode ?? child.signalCode;
    const outputClosed =
      status === null ||
      (process.platform === 'win32' && fs.existsSync(path.join(root, 'windows-stdout-closed')));
    if (login) {
      if (status === 0 && !outputClosed) {
        send({ type: 'login_done' });
        return close();
      }
      return close('agy sign-in failed on ' + profile.host + '. Try signing in again.');
    }
    const reason = outputClosed ? 'ACP protocol output closed.' : 'Agent exited (' + status + ')';
    const agentDiagnostics = agentDiagnosticsChunks.join('').slice(-1500).trim();
    close([reason, agentDiagnostics].filter(Boolean).join(' '));
  };
  const onEnd = () => {
    if (closed) return;
    clearTimeout(drain);
    const exited = child.exitCode !== null || child.signalCode !== null;
    if (exited && child.stdout.readableEnded) setImmediate(finish);
    else drain = setTimeout(finish, 250);
  };
  child.once('exit', onEnd);
  child.stdout.once('end', onEnd);
  if (login) return;
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      onAcp(JSON.parse(line));
    } catch (e) {
      close(e instanceof SyntaxError ? 'Invalid ACP output: ' + e.message : e.message);
    }
  });
  const init = await rpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: { session: { configOptions: { boolean: {} } } },
    clientInfo: { name: 'pi-remote-model', version: '0.1.0' },
  });
  if (init.protocolVersion !== 1) throw new Error('Agent does not support ACP v1');
  if (profile.driver !== 'agy' && !init.agentCapabilities?.mcpCapabilities?.http)
    throw new Error('Custom ACP agent must support HTTP MCP.');
  return init;
}
async function open(frame) {
  const init = await (initialization ?? initialize(frame.profile, false, frame.skipVersionCheck === true));
  if (closed) return;
  if (openingSessions || session) throw new Error('Session already opened');
  setTools(frame.tools);
  // Config updates are complete snapshots. Before the reply identifies our session,
  // keep just the latest for each candidate and discard them when the session opens.
  openingSessions = new Map();
  const capabilities = init.agentCapabilities;
  const nativeSystem = frame.system && capabilities?.sessionCapabilities?.systemPrompt;
  const agySystem = frame.system && capabilities?._meta?.antigravity?.systemPrompt?.append === true;
  const antigravity = {};
  if (profile.driver === 'agy') antigravity.eagerMcpServers = ['pi_workspace'];
  if (!nativeSystem && agySystem) antigravity.systemPrompt = { append: frame.system };
  const sessionParams = {
    cwd: root,
    mcpServers: [
      {
        type: 'http',
        name: 'pi_workspace',
        url: 'http://127.0.0.1:' + server.address().port + '/' + secret,
        headers: [],
      },
    ],
    ...(nativeSystem ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: frame.system }] } } : {}),
    ...(Object.keys(antigravity).length ? { _meta: { antigravity } } : {}),
  };
  const onOpen = (opened, isFork = false) => {
    session = opened.sessionId;
    if (!session) throw new Error('Agent did not open an ACP session');
    const early = openingSessions.get(session);
    openingSessions = undefined;
    if (opened.configOptions) applyConfigOptions(opened.configOptions);
    else if (!opened.models && early?.config !== undefined) applyConfigOptions(early.config);
    if (!catalog.length && opened.models?.availableModels?.length) {
      hasLegacySelector = true;
      selector = undefined;
      currentModel = opened.models.currentModelId;
      catalog = opened.models.availableModels.map((o) => ({ id: o.modelId, name: o.name ?? o.modelId }));
    }
    if (!selector && !hasLegacySelector) currentModel = opened.models?.currentModelId;
    if (early) {
      for (const [model, observation] of early.windows) contextWindows.set(model, observation);
      checkWindow(contextWindows, currentModel, configOptions);
    }
    // Forks can inherit an existing bill. Only a fresh session starts at a known zero.
    sessionCost = early?.cost != null ? usd(early.cost) : undefined;
    if (!isFork && early?.cost == null) sessionCost = 0;
  };
  let opened, forked = false;
  if (frame.forkFrom && capabilities?.sessionCapabilities?.fork) {
    try {
      opened = await rpc('session/fork', { ...sessionParams, sessionId: frame.forkFrom }, (result) => {
        if (result.sessionId === frame.forkFrom) throw new Error('The agent did not create an independent fork.');
        onOpen(result, true);
      });
      forked = true;
    } catch (error) {
      if (closed || session) throw error;
      openingSessions.clear();
    }
  }
  if (!forked) opened = await rpc('session/new', sessionParams, onOpen);
  if (frame.refreshCatalog) {
    // ACP has no final-catalog marker. Even a populated selector can gain or
    // lose models, so an explicit refresh samples the full bounded window.
    await waitForModelSnapshot(catalogTimeout, () => false);
  } else if (!catalog.length) {
    firstPromptCatalogDeadline = performance.now() + catalogTimeout;
    const hasCatalog = () => catalog.length > 0;
    await waitForModelSnapshot(initialCatalogWait, hasCatalog);
    if (!closed && !hasCatalog() && (profile.driver === 'agy' || selector || opened.models?.availableModels))
      await waitForModelSnapshot(firstPromptCatalogDeadline - performance.now(), hasCatalog);
  }
  if (closed) return;
  if (
    frame.discoverCapabilities && !frame.refreshCatalog &&
    (catalog.length || profile.driver !== 'agy') && !contextWindow()
  ) {
    const timeout = profile.driver === 'agy' ? catalogTimeout : initialCatalogWait;
    await waitForModelSnapshot(timeout, () => contextWindow() !== undefined);
  }
  if (closed) return;
  let models = catalog;
  if (!models.length && profile.driver !== 'agy' && !selector && !opened.models?.availableModels) {
    if (currentModel) {
      catalog = [{ id: currentModel, name: currentModel }];
      models = catalog;
    } else {
      advertisedDefault = true;
      models = [{ id: 'default', name: init.agentInfo?.name || 'Default' }];
    }
  }
  if (!models.length)
    throw new Error('The remote agent returned an empty model catalog. Try refreshing again.');
  const image = init.agentCapabilities?.promptCapabilities?.image === true;
  const initial = currentModel;
  const inspectModels =
    frame.discoverCapabilities && (selector || hasLegacySelector) && models.some((m) => m.id === initial);
  const featuresById = new Map();
  // Inspect the already-active model first to avoid a redundant round-trip switch.
  const probeOrder = inspectModels
    ? [...models.filter((m) => m.id === initial), ...models.filter((m) => m.id !== initial)]
    : models;
  const usageDeadline = performance.now() + catalogTimeout;
  for (const model of probeOrder) {
    if (closed) return;
    if (inspectModels && currentModel !== model.id) {
      await setSelection('model', model.id, selector);
      if (closed) return;
      if (!contextWindow()) {
        await waitForModelSnapshot(
          Math.min(initialCatalogWait, usageDeadline - performance.now()),
          () => contextWindow() !== undefined,
        );
        if (closed) return;
      }
    }
    const features = currentModel === model.id || advertisedDefault ? modelCapabilities() : {};
    if (image) features.image = true;
    featuresById.set(model.id, features);
  }
  const annotated = models.map((model) => ({ ...model, ...featuresById.get(model.id) }));
  if (closed) return;
  if (inspectModels && frame.restoreModel !== false && currentModel !== initial) {
    await setSelection('model', initial, selector);
    if (closed) return;
  }
  send({ type: 'ready', hostname: os.hostname(), models: annotated, agentDefault: advertisedDefault,
    systemApplied: Boolean(nativeSystem || agySystem), forked,
    supportsSteering: init._meta?.steering?.supported === true,
    forkSource: capabilities?.sessionCapabilities?.fork ? session : undefined });
}
async function handleResult(m) {
  if (closed) return;
  if (m.tools) {
    setTools(m.tools);
    toolListChanged = true;
    notifyToolListChanged();
  }
  if (promptModel && toolsInFlight.size > 0 && (m.thinking !== undefined || m.parameters)) {
    const active = promptModel;
    const advertised = advertisedParameters(m.parameters);
    // An effort change can temporarily reset sampling options before we reapply them.
    const clearedParameters = Boolean(m.parameters);
    if (clearedParameters) active.parameters = undefined;
    if (m.thinking !== undefined) {
      const requestedThinking = m.thinking === null ? undefined : m.thinking;
      if (requestedThinking === undefined) {
        active.thinking = undefined;
        const before = thoughtSelector?.currentValue;
        await applyEffort(undefined);
        if (closed) return;
        if (promptModel === active && thoughtSelector && thoughtSelector.currentValue !== before) {
          send({ type: 'thinking_level', value: thoughtSelector.currentValue });
        }
      } else if (requestedThinking !== thoughtSelector?.currentValue) {
        active.thinking = undefined;
        await applyEffort(requestedThinking);
        if (closed) return;
        if (promptModel === active) {
          active.thinking = requestedThinking;
          send({ type: 'thinking_level', value: requestedThinking });
        }
      } else {
        active.thinking = requestedThinking;
      }
    }
    if (clearedParameters && promptModel === active) {
      active.parameters = await applyParameters(m.parameters, advertised);
      if (closed) return;
    }
  }
  const { workspaceInstructions, ...toolResult } = m.result;
  if (workspaceInstructions !== undefined) {
    pendingWorkspaceUpdate = {
      type: 'text',
      text: workspaceInstructions
        ? 'Updated instructions from the Pi workspace (replace the previous instructions):\n' +
          workspaceInstructions
        : 'The Pi workspace has cleared its previous instructions.',
    };
  }
  const res = toolsInFlight.get(m.id);
  toolsInFlight.delete(m.id);
  if (res && !res.destroyed && !res.writableEnded) {
    if (pendingWorkspaceUpdate) {
      toolResult.content.push(pendingWorkspaceUpdate);
      pendingWorkspaceUpdate = undefined;
    }
    result(res, res.toolRequestId, { result: toolResult });
  }
}
async function input(m) {
  if (m.type === 'prepare') {
    initialization = initialize(m.profile, false, m.skipVersionCheck === true);
    await initialization;
    send({ type: 'prepared' });
    return;
  }
  if (m.type === 'open') return m.login ? initialize(m.profile, true) : open(m);
  if (m.type === 'login_code' && awaitingLoginCode) {
    if (typeof m.code !== 'string' || !m.code.trim() || /[\r\n]/.test(m.code)) throw new Error('Invalid authorization code.');
    awaitingLoginCode = false;
    child.stdin.end(m.code + '\n');
    return;
  }
  if (m.type === 'close') return close();
  if (m.type === 'steer') {
    let injected = false;
    const expectedIds = new Set(Array.isArray(m.ids) && m.ids.length ? m.ids : [m.id]);
    const matchesInFlight = () =>
      Boolean(promptModel) &&
      toolsInFlight.size === expectedIds.size &&
      [...expectedIds].every((id) => toolsInFlight.has(id));
    if (matchesInFlight()) {
      try {
        const reply = await rpc('_session/steering', {
          sessionId: session, prompt: m.prompt, _meta: { steering: { idleBehavior: 'promptRequired' } },
        });
        injected = reply?.outcome === 'injected' && matchesInFlight();
      } catch {
        // Pi can continue from its transcript while the original MCP call is still paused.
      }
    }
    send({type: 'steer_ack', id: m.id, injected});
    return;
  }
  if (m.type === 'admit_tool') {
    const res = toolsInFlight.get(m.id);
    send({
      type: 'tool_admission',
      id: m.id,
      allowed: Boolean(promptModel && res && !res.destroyed && !res.writableEnded),
    });
    return;
  }
  if (m.type === 'result') {
    const task = resultQueue.then(() => handleResult(m));
    resultQueue = task.catch(() => {});
    return task;
  }
  if (m.type !== 'prompt' || !session || selectingModel || promptModel) throw new Error('Invalid turn state');
  // Discovery and prompting open independent sessions. Keep the meaning of a saved
  // default even if this agent publishes its selector on a different schedule.
  const legacyDefault =
    profile.agentDefault === undefined &&
    advertisedDefault &&
    (!profile.models || (profile.models.length === 1 && profile.models[0].id === 'default'));
  const useDefault =
    profile.driver !== 'agy' && m.model === 'default' && (profile.agentDefault === true || legacyDefault);
  selectingModel = true;
  const hasRequestedModel = () => catalog.some((v) => v.id === m.model);
  if (!useDefault && !hasRequestedModel()) {
    const remaining =
      firstPromptCatalogDeadline === undefined
        ? catalogTimeout
        : firstPromptCatalogDeadline - performance.now();
    await waitForModelSnapshot(remaining, hasRequestedModel);
    if (closed) return;
    if (!hasRequestedModel())
      throw new Error('Model no longer available; refresh the connection in /remote-model.');
  }
  firstPromptCatalogDeadline = undefined;
  if (!useDefault && m.model !== currentModel && (selector || hasLegacySelector)) {
    await setSelection('model', m.model, selector);
    if (closed) return;
    if (currentModel !== m.model || !hasRequestedModel()) throw modelMismatch(m.model);
  }
  const advertised = advertisedParameters(m.parameters);
  if (m.mode !== undefined) {
    const mode = configSelector(configOptions, 'mode');
    if (!selectValues(mode).some((item) => item.value === m.mode))
      throw new Error('Remote mode "' + m.mode + '" is unavailable for this model.');
    if (mode.currentValue !== m.mode) {
      const original =
        modeOverride?.id === mode.id && modeOverride.applied === mode.currentValue
          ? modeOverride.original
          : mode.currentValue;
      await setSelection('mode', m.mode, mode);
      if (closed) return;
      modeOverride = original === m.mode ? undefined : { id: mode.id, original, applied: m.mode };
    }
    advertisedParameters(m.parameters, advertised);
  } else if (modeOverride) {
    const mode = configSelector(configOptions, 'mode');
    const prior = modeOverride;
    modeOverride = undefined;
    if (mode?.id === prior.id && mode.currentValue === prior.applied &&
        selectValues(mode).some((item) => item.value === prior.original)) {
      await setSelection('mode', prior.original, mode);
      if (closed) return;
      advertisedParameters(m.parameters, advertised);
    }
  }
  await applyEffort(m.thinking);
  if (closed) return;
  const parameters = await applyParameters(m.parameters, advertised);
  if (closed) return;
  if (m.thinking !== undefined && thoughtSelector?.currentValue !== m.thinking)
    throw new Error('The remote agent did not confirm requested thinking level "' + m.thinking + '".');
  if (m.mode !== undefined && configSelector(configOptions, 'mode')?.currentValue !== m.mode)
    throw new Error('The remote agent did not confirm requested mode "' + m.mode + '".');
  // A later mode or sampling change can withdraw the model selector entirely.
  // Only the agent-default route may proceed without a confirmed identity.
  if (!useDefault && currentModel !== m.model) throw modelMismatch(m.model);
  selectingModel = false;
  promptModel = { thinking: m.thinking, mode: m.mode, parameters, id: useDefault ? currentModel : m.model, toolCalls: new Map() };
  if (thoughtSelector) send({ type: 'thinking_level', value: thoughtSelector.currentValue });
  quotaStepText = '';
  // A withdrawn MCP request could not carry the update. Apply it to the next prompt.
  if (pendingWorkspaceUpdate) {
    m.prompt.unshift(pendingWorkspaceUpdate);
    pendingWorkspaceUpdate = undefined;
  }
  let completedWindow, cost;
  const answer = await rpc('session/prompt', { sessionId: session, prompt: m.prompt }, () => {
    completedWindow = contextWindow();
    const endCost = promptModel.cost;
    if (endCost !== undefined && sessionCost !== undefined && endCost >= sessionCost) cost = endCost - sessionCost;
    // Without a closing snapshot the next cumulative difference could span two prompts.
    sessionCost = endCost;
    promptModel = undefined;
  });
  for (const id of toolsInFlight.keys()) cancelTool(id);
  const warning = profile.driver === 'agy' && answer.stopReason === 'end_turn' && quotaStepText
    ? terminalWarning(quotaStepText) : undefined;
  send({ type: 'done', reason: answer.stopReason, usage: answer.usage, cost, contextWindow: completedWindow, warning });
}
let started = false;
function startPeer() {
  if (started) return;
  started = true;
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, () => close());
  process.stdout.on('error', () => close());
  const reader = createInterface({ input: process.stdin });
  reader.on('line', (line) => {
    try {
      input(JSON.parse(line)).catch((e) => close(e.message, e.code));
    } catch (e) {
      close(e.message);
    }
  });
  reader.on('close', () => close());
  send({ type: 'boot' });
}

if (typeof bundledWindowsJob === 'undefined' && typeof module === 'object' && module.exports) {
  module.exports = {
    acceptsEvents,
    aliasTools,
    buildEnv,
    checkWindow,
    configSelector,
    outputText,
    parameterValue,
    parseCmdShim,
    quoteWindowsArgs,
    resolveWindowsCommand,
    selectValues,
    startPeer,
    terminalWarning,
    tokenCount,
  };
}
if (typeof bundledWindowsJob === 'undefined' && typeof require === 'function' && require.main === module) {
  startPeer();
}
