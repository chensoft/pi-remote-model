// This helper runs on the SSH peer. Its stdin/stdout belong exclusively to Pi.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');

let child, server, root, session, profile, selector, currentModel;
// Keep only a short, otherwise standalone agy warning from the current model step.
let quotaStepText = '';
let hasLegacySelector = false,
  advertisedDefault = false;
let modelRevision = 0,
  openingConfigs,
  finishModelWait,
  firstPromptCatalogDeadline,
  selectingModel = false;
let catalog = [],
  toolList = [],
  pendingWorkspaceUpdate,
  promptModel,
  closed = false,
  nextId = 0;
const calls = new Map();
const toolsInFlight = new Map();
const initialCatalogWait = 500;
const catalogTimeout = 5000;
const selectionTimeout = 2000;
const secret = randomUUID();
const env = {
  ...process.env,
  PATH: [
    process.env.PATH,
    path.join(os.homedir(), '.local', 'bin'),
    ...(process.platform === 'win32' && process.env.LOCALAPPDATA
      ? [path.join(process.env.LOCALAPPDATA, 'agy', 'bin')]
      : []),
  ].join(path.delimiter),
};

function send(frame) {
  if (!closed) process.stdout.write(JSON.stringify(frame) + '\n');
}
// Detached workers can leave the agent's process group while remaining its children.
// Capture the parent links before killing the agent, while those links still exist.
function stopDetachedWorkers(agentPid) {
  let listing;
  try {
    listing = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 500,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return; // The process-group cleanup still works when ps is unavailable.
  }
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
function removeScratch() {
  const options = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };
  try {
    fs.rmSync(root, options);
  } catch (error) {
    if (process.platform === 'win32' || !['EACCES', 'EPERM'].includes(error.code)) throw error;
    // Agents can leave read-only directory trees. Only directories need new
    // permissions for unlinking their entries. Leave files and symlinks alone.
    const uid = process.geteuid();
    const directories = [root];
    while (directories.length) {
      const directory = directories.pop();
      const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.uid !== uid) continue;
      if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(directory, (stat.mode & 0o7777) | 0o700);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) directories.push(path.join(directory, entry.name));
      }
    }
    fs.rmSync(root, options);
  }
}
function close(message) {
  if (closed) return;
  if (message) send({ type: 'error', message });
  closed = true;
  finishModelWait?.();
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
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject, onResult });
    writeAcp({ id, method, params });
  });
}
function applyConfigOptions(options) {
  if (!Array.isArray(options)) throw new Error('The agent did not return its configuration options.');
  const model =
    options.find((o) => o.type === 'select' && o.category === 'model') ??
    options.find((o) => o.type === 'select' && o.category == null && o.id === 'model');
  // An unrelated configuration update does not change a legacy or default model.
  if (!model && !selector) return;
  selector = model;
  currentModel = model?.currentValue;
  catalog = (model?.options ?? [])
    .flatMap((o) => o.options ?? [o])
    .map((o) => ({ id: o.value, name: o.name ?? o.value }));
  modelRevision++;
  finishModelWait?.();
  if (promptModel) {
    if (promptModel.id && currentModel !== promptModel.id) throw modelMismatch(promptModel.id);
    // A default turn can receive its first concrete model identity after it starts.
    promptModel.id = currentModel;
  }
}

// Both the initial catalog and selection acknowledgments can arrive as notifications.
function waitForModelSnapshot(timeout, matches = () => true) {
  if (timeout !== undefined && timeout <= 0) return;
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      finishModelWait = undefined;
      resolve();
    };
    const timer = timeout === undefined ? undefined : setTimeout(finish, timeout).unref();
    finishModelWait = () => {
      if (closed || matches()) finish();
    };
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

async function selectModel(modelId) {
  // One deadline covers the RPC reply and any separate confirmation notification.
  const timer = setTimeout(() => {
    close('The remote agent did not confirm requested model "' + modelId + '".');
  }, selectionTimeout).unref();
  try {
    if (selector) {
      const beforeSelection = modelRevision;
      const answer = await rpc(
        'session/set_config_option',
        { sessionId: session, configId: selector.id, value: modelId },
        (result) => {
          if (result?.configOptions !== undefined) applyConfigOptions(result.configOptions);
        },
      );
      if (!closed && answer?.configOptions === undefined && beforeSelection === modelRevision)
        await waitForModelSnapshot();
    } else {
      await rpc('session/set_model', { sessionId: session, modelId }, () => {
        if (!selector) currentModel = modelId;
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

// agy reports some terminal quota errors as a standalone warning followed by end_turn.
function terminalQuotaWarning(text) {
  const warning = /^\r?\n⚠(?:️)? ([^\r\n]+)\r?\n$/.exec(text)?.[1];
  return warning &&
    /you have exhausted your quota|\bexceeded\s+(?:(?:your|the)\s+)?(?:(?:individual|third[- ]?party|subscription|model|daily|weekly|monthly)\s+)?quota\b|(?:\b|_)quota[_ -](?:exhausted|exceeded|reached)\b|\busage[_ -]limit[_ -](?:exceeded|reached|exhausted)\b|prepaid balance is insufficient/i.test(
      warning,
    )
    ? warning
    : undefined;
}
// Permission requests contain ToolCallUpdate, which may repeat only the ID.
function workspaceToolCall(tool, initial = false, codexApproval = false) {
  if (typeof tool?.toolCallId !== 'string') return false;
  const identities = promptModel.toolCalls;
  if (tool.status === 'completed' || tool.status === 'failed') {
    identities.delete(tool.toolCallId);
    return false;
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
  return toolList.some((t) => {
    const named =
      identity.name === 'mcp_pi_workspace_' + t.name || identity.name === 'mcp__pi_workspace__' + t.name;
    const hasRoute = identity.server !== undefined || identity.tool !== undefined;
    if (hasRoute && (identity.server !== 'pi_workspace' || identity.tool !== t.name)) return false;
    // codex-acp can also correlate ordinary elicitation with the same running tool.
    if (
      identity.codexMcp &&
      (!codexApproval || identity.codexServer !== 'pi_workspace' || identity.codexTool !== t.name)
    )
      return false;
    const wrapper = identity.name === undefined || identity.name === 'call_mcp_tool';
    return named || ((hasRoute || identity.codexMcp) && wrapper);
  });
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
function onAcp(message) {
  if (!message.method) {
    const pending = calls.get(message.id);
    if (!pending) return;
    calls.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message || 'ACP request failed'));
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
    if (openingConfigs && u?.sessionUpdate === 'config_option_update') {
      openingConfigs.set(sessionId, u.configOptions);
      return;
    }
    if (sessionId !== session) return;
    if (u?.sessionUpdate === 'config_option_update') {
      applyConfigOptions(u.configOptions);
      return;
    }
    if (!promptModel) return;
    if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update')
      workspaceToolCall(u, u.sessionUpdate === 'tool_call');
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
        workspaceToolCall(
          message.params.toolCall,
          false,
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
    if ((size += chunk.length) > 8 * 1024 * 1024) return res.writeHead(413).end();
    parts.push(chunk);
  }
  const m = JSON.parse(Buffer.concat(parts).toString());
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
      if (!promptModel || !toolList.some((t) => t.name === name))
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
      send({ type: 'tool', id, name, args: m.params.arguments || {} });
      return;
    }
    default:
      return result(res, m.id, { error: { code: -32601, message: 'Unknown MCP method' } });
  }
}
async function open(frame) {
  if (root) throw new Error('Already initialized');
  profile = frame.profile;
  toolList = frame.tools;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-remote-model-'));
  let args = profile.args || [];
  if (profile.driver === 'agy') {
    const version = execFileSync(profile.command, ['--version'], {
      env,
      encoding: 'utf8',
      timeout: 8000,
    }).match(/(\d+)\.(\d+)\.(\d+)/);
    if (!version || +version[1] !== 1 || +version[2] < 5 || (+version[2] === 5 && +version[3] < 18)) {
      throw new Error('The Antigravity profile requires agy 1.x, version 1.5.18 or later.');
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
        'tools:',
        '  - search_web',
        'mcpServers:',
        '  - name: pi_workspace',
        '---',
        'The project is on the Pi client. Use only pi_workspace tools for project operations. Use paths relative to its workspace.',
      ].join('\n'),
    );
    args = ['--settings', '{"useG1Credits":false}', 'acp', '--disable-telemetry', '--agent', 'pi-remote'];
  }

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
  if (process.platform === 'win32') {
    const supervisor = path.join(root, 'windows-job.ps1');
    const source =
      typeof bundledWindowsJob === 'string'
        ? bundledWindowsJob
        : fs.readFileSync(path.join(__dirname, 'windows-job.ps1'), 'utf8');
    fs.writeFileSync(supervisor, source);
    // ProcessStartInfo on Windows PowerShell accepts a command line. Quote each
    // argument for the Windows argv parser, including quotes and trailing slashes.
    const argumentsLine = args
      .map((arg) => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"')
      .join(' ');
    fs.writeFileSync(
      path.join(root, 'windows-launch.json'),
      JSON.stringify({ command: profile.command, arguments: argumentsLine, peerPid: process.pid }),
    );
    child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', supervisor],
      { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
  } else {
    child = spawn(profile.command, args, { cwd: root, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  }
  child.on('error', (e) => close('Could not start ' + profile.command + ': ' + e.message));
  child.stdin.on('error', (e) => close(e.message));
  let agentDiagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    agentDiagnostics = (agentDiagnostics + chunk).slice(-1500);
  });
  child.stderr.pipe(process.stderr, { end: false });
  // EOF can precede exit, and an inherited stdout can outlive the agent.
  // Let the last parsed ACP response complete before reporting disconnection.
  let drain;
  const finish = () => {
    const status = child.exitCode ?? child.signalCode;
    const outputClosed =
      status === null ||
      (process.platform === 'win32' && fs.existsSync(path.join(root, 'windows-stdout-closed')));
    const reason = outputClosed ? 'ACP protocol output closed.' : 'Agent exited (' + status + ')';
    close([reason, agentDiagnostics.trim()].filter(Boolean).join(' '));
  };
  const onEnd = () => {
    clearTimeout(drain);
    const exited = child.exitCode !== null || child.signalCode !== null;
    if (exited && child.stdout.readableEnded) setImmediate(finish);
    else drain = setTimeout(finish, 250);
  };
  child.once('exit', onEnd);
  child.stdout.once('end', onEnd);
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      onAcp(JSON.parse(line));
    } catch (e) {
      close(e instanceof SyntaxError ? 'Invalid ACP output: ' + e.message : e.message);
    }
  });
  const init = await rpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'pi-remote-model', version: '0.1.0' },
  });
  if (init.protocolVersion !== 1) throw new Error('Agent does not support ACP v1');
  if (profile.driver !== 'agy' && !init.agentCapabilities?.mcpCapabilities?.http)
    throw new Error('Custom ACP agent must support HTTP MCP.');
  // Config updates are complete snapshots. Before the reply identifies our session,
  // keep just the latest for each candidate and discard them when the session opens.
  openingConfigs = new Map();
  const opened = await rpc(
    'session/new',
    {
      cwd: root,
      mcpServers: [
        {
          type: 'http',
          name: 'pi_workspace',
          url: 'http://127.0.0.1:' + server.address().port + '/' + secret,
          headers: [],
        },
      ],
      ...(profile.driver === 'agy' ? { _meta: { antigravity: { eagerMcpServers: ['pi_workspace'] } } } : {}),
    },
    (opened) => {
      session = opened.sessionId;
      if (!session) throw new Error('Agent did not open an ACP session');
      const earlyConfig = openingConfigs.get(session);
      openingConfigs = undefined;
      if (opened.configOptions) applyConfigOptions(opened.configOptions);
      else if (!opened.models && earlyConfig !== undefined) applyConfigOptions(earlyConfig);
      if (!catalog.length && opened.models?.availableModels?.length) {
        hasLegacySelector = true;
        selector = undefined;
        currentModel = opened.models.currentModelId;
        catalog = opened.models.availableModels.map((o) => ({ id: o.modelId, name: o.name ?? o.modelId }));
      }
      if (!selector && !hasLegacySelector) currentModel = opened.models?.currentModelId;
    },
  );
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
  send({ type: 'ready', hostname: os.hostname(), models, agentDefault: advertisedDefault });
}
async function input(m) {
  if (m.type === 'open') return open(m);
  if (m.type === 'close') return close();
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
    if (m.tools) {
      toolList = m.tools;
      toolListChanged = true;
      notifyToolListChanged();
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
    return;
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
    const remaining = firstPromptCatalogDeadline === undefined
      ? catalogTimeout
      : firstPromptCatalogDeadline - performance.now();
    await waitForModelSnapshot(remaining, hasRequestedModel);
    if (closed) return;
    if (!hasRequestedModel())
      throw new Error('Model no longer available; refresh the connection in /remote-model.');
  }
  firstPromptCatalogDeadline = undefined;
  if (!useDefault && m.model !== currentModel && (selector || hasLegacySelector)) {
    await selectModel(m.model);
    if (closed) return;
    if (currentModel !== m.model || !hasRequestedModel()) throw modelMismatch(m.model);
  }
  selectingModel = false;
  promptModel = { id: useDefault ? currentModel : m.model, toolCalls: new Map() };
  quotaStepText = '';
  // A withdrawn MCP request could not carry the update. Apply it to steering
  // if the agent takes no further workspace tool results before its next prompt.
  if (pendingWorkspaceUpdate) {
    m.prompt.unshift(pendingWorkspaceUpdate);
    pendingWorkspaceUpdate = undefined;
  }
  const answer = await rpc('session/prompt', { sessionId: session, prompt: m.prompt }, () => {
    promptModel = undefined;
  });
  for (const id of toolsInFlight.keys()) cancelTool(id);
  if (profile.driver === 'agy' && answer.stopReason === 'end_turn' && quotaStepText) {
    const warning = terminalQuotaWarning(quotaStepText);
    if (warning) throw new Error(warning);
  }
  send({ type: 'done', reason: answer.stopReason, usage: answer.usage });
}
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, () => close());
process.stdout.on('error', () => close());
const reader = createInterface({ input: process.stdin });
reader.on('line', (line) => {
  try {
    input(JSON.parse(line)).catch((e) => close(e.message));
  } catch (e) {
    close(e.message);
  }
});
reader.on('close', () => close());
send({ type: 'boot' });
