'use strict';
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');

const CODEX_DISABLE_FEATURES = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'hooks',
  'sleep_tool',
  'image_generation',
  'code_mode_host',
  'browser_use',
  'computer_use',
  'view_image',
  'multi_agent',
  'multi_agent_v2',
];

const WORKSPACE_TOOL_DIRECTIVE =
  'Use only the provided dynamic tools for workspace operations. Pi resolves relative paths in its project directory and absolute paths on the Pi client.';

function codexLaunchArgs(profile) {
  return [
    'app-server',
    ...CODEX_DISABLE_FEATURES.flatMap((flag) => ['-c', 'features.' + flag + '=false']),
    '-c',
    'web_search="disabled"',
    '-c',
    'approvals_reviewer="user"',
    ...(profile?.args || []),
  ];
}

function mapCodexModel(raw) {
  const id =
    typeof raw?.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : typeof raw?.model === 'string' && raw.model.trim()
        ? raw.model.trim()
        : '';
  if (!id) return undefined;
  const name =
    typeof raw.displayName === 'string' && raw.displayName.trim() ? raw.displayName.trim() : id;
  const model = { id, name };
  if (Array.isArray(raw.inputModalities) && raw.inputModalities.includes('image')) {
    model.image = true;
  }
  if (Array.isArray(raw.supportedReasoningEfforts) && raw.supportedReasoningEfforts.length) {
    const seen = new Set();
    const options = [];
    for (const item of raw.supportedReasoningEfforts) {
      const value = typeof item === 'string' ? item : item?.reasoningEffort;
      if (typeof value !== 'string' || !value.trim() || seen.has(value)) continue;
      seen.add(value);
      options.push({ value, name: value });
    }
    if (options.length) {
      const current = options.some((o) => o.value === raw.defaultReasoningEffort)
        ? raw.defaultReasoningEffort
        : options[0].value;
      model.thinking = { current, options };
    }
  }
  return model;
}

function mapDynamicTools(tools) {
  return (tools || []).map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description || '',
    inputSchema: tool.inputSchema || { type: 'object', properties: {} },
  }));
}

function mapPromptInput(blocks) {
  const items = [];
  for (const block of blocks || []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      items.push({ type: 'text', text: block.text, text_elements: [] });
    } else if (
      block?.type === 'image' &&
      typeof block.mimeType === 'string' &&
      typeof block.data === 'string'
    ) {
      items.push({
        type: 'image',
        url: 'data:' + block.mimeType + ';base64,' + block.data,
      });
    }
  }
  return items;
}

function mapToolContentItems(content, extraText) {
  const items = [];
  for (const block of content || []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      items.push({ type: 'inputText', text: block.text });
    } else if (
      block?.type === 'image' &&
      typeof block.mimeType === 'string' &&
      typeof block.data === 'string'
    ) {
      items.push({
        type: 'inputImage',
        imageUrl: 'data:' + block.mimeType + ';base64,' + block.data,
      });
    }
  }
  if (typeof extraText === 'string' && extraText) {
    items.push({ type: 'inputText', text: extraText });
  }
  if (!items.length) {
    items.push({ type: 'inputText', text: '' });
  }
  return items;
}

function mapTokenUsage(breakdown, baseline) {
  if (!breakdown || typeof breakdown !== 'object') return undefined;
  const pick = (key) => (Number.isSafeInteger(breakdown[key]) && breakdown[key] >= 0 ? breakdown[key] : 0);
  const base = (key) =>
    baseline && Number.isSafeInteger(baseline[key]) && baseline[key] >= 0 ? baseline[key] : 0;
  const fields = [
    'inputTokens',
    'cachedInputTokens',
    'cacheWriteInputTokens',
    'outputTokens',
    'reasoningOutputTokens',
    'totalTokens',
  ];
  const values = {};
  for (const field of fields) {
    const raw = pick(field);
    const start = base(field);
    if (baseline && raw < start) return undefined;
    values[field] = baseline ? raw - start : raw;
  }
  return {
    inputTokens: values.inputTokens,
    cachedReadTokens: values.cachedInputTokens,
    cachedWriteTokens: values.cacheWriteInputTokens,
    outputTokens: values.outputTokens,
    thoughtTokens: values.reasoningOutputTokens,
    totalTokens: values.totalTokens,
  };
}

function buildDeveloperInstructions(system, hasTools) {
  const parts = [];
  if (typeof system === 'string' && system.trim()) parts.push(system);
  if (hasTools) parts.push(WORKSPACE_TOOL_DIRECTIVE);
  return parts.length ? parts.join('\n\n') : undefined;
}

function authRequiredError(hostName, message) {
  const prefix = message ? message + ' ' : '';
  return Object.assign(
    new Error(prefix + 'Sign in to Codex on ' + hostName + ' using Pi /login or /remote-model.'),
    { code: 'AUTH_REQUIRED' },
  );
}

function createCodexAdapter() {
  return function attachCodex(host) {
    let child;
    let profile;
    let initialization;
    let opened = false;
    let threadId;
    let defaultModelId;
    let openTools = [];
    let openSystem;
    let toolNames = new Set();
    let catalog = [];
    let catalogById = new Map();
    let nextId = 0;
    let startingTurn = false;
    let activeTurn;
    let activeLoginId;
    let loginWaiter;
    let latestThreadTotal;
    let latestContextWindow;
    let pendingWorkspaceUpdate;
    let resultQueue = Promise.resolve();

    const calls = new Map();
    const toolsInFlight = new Map();
    const reasoningStartedItems = new Set();

    function writeRpc(data) {
      if (!child?.stdin || child.stdin.destroyed) return;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
    }

    function notify(method, params = {}) {
      writeRpc({ method, params });
    }

    function rpc(method, params, onResult) {
      if (host.isClosed()) return Promise.reject(new Error('Connection closed'));
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        calls.set(id, { resolve, reject, onResult });
        writeRpc({ id, method, params });
      });
    }

    function setTools(tools) {
      openTools = Array.isArray(tools) ? tools : [];
      toolNames = new Set(openTools.map((t) => t.name));
    }

    function cancelTool(id) {
      if (!toolsInFlight.has(id)) return;
      toolsInFlight.delete(id);
      host.send({ type: 'cancel_tool', id });
    }

    function handleServerRequest(message) {
      const { id, method, params } = message;
      if (method === 'item/tool/call') {
        const toolName = params?.tool;
        const turnMismatch =
          activeTurn?.turnId && params?.turnId && params.turnId !== activeTurn.turnId;
        if (
          !activeTurn ||
          params?.threadId !== threadId ||
          turnMismatch ||
          params?.namespace != null ||
          !toolNames.has(toolName)
        ) {
          writeRpc({
            id,
            result: {
              success: false,
              contentItems: [{ type: 'inputText', text: 'Tool unavailable in this Pi session.' }],
            },
          });
          return;
        }
        const toolCallId = 'pi-remote-model-' + randomUUID();
        toolsInFlight.set(toolCallId, { rpcId: id, callId: params.callId });
        const args =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? params.arguments
            : {};
        host.send({ type: 'tool', id: toolCallId, name: toolName, args });
        return;
      }
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval'
      ) {
        writeRpc({ id, result: { decision: 'decline' } });
        return;
      }
      if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        writeRpc({
          id,
          result: { decision: { denied: { rejection: WORKSPACE_TOOL_DIRECTIVE } } },
        });
        return;
      }
      if (method === 'item/permissions/requestApproval') {
        writeRpc({ id, result: { permissions: {}, scope: 'turn' } });
        return;
      }
      if (method === 'mcpServer/elicitation/request') {
        writeRpc({ id, result: { action: 'decline', content: null, _meta: null } });
        return;
      }
      if (method === 'item/tool/requestUserInput') {
        writeRpc({ id, result: { answers: {} } });
        return;
      }
      writeRpc({
        id,
        error: { code: -32601, message: WORKSPACE_TOOL_DIRECTIVE },
      });
    }

    function handleNotification(message) {
      const { method, params } = message;
      if (method === 'account/login/completed') {
        if (
          loginWaiter &&
          (!activeLoginId || !params?.loginId || params.loginId === activeLoginId)
        ) {
          const waiter = loginWaiter;
          loginWaiter = undefined;
          activeLoginId = undefined;
          if (params?.success) waiter.resolve();
          else
            waiter.reject(
              new Error(
                params?.error || 'Codex sign-in failed on ' + profile.host + '. Try signing in again.',
              ),
            );
        }
        return;
      }

      if (method === 'serverRequest/resolved') {
        for (const [toolCallId, pending] of toolsInFlight) {
          if (pending.rpcId === params?.requestId) cancelTool(toolCallId);
        }
        return;
      }

      if (params?.threadId && threadId && params.threadId !== threadId) return;

      const matchesActiveTurn = (turnId) =>
        Boolean(activeTurn) && (!activeTurn.turnId || !turnId || turnId === activeTurn.turnId);

      if (method === 'thread/tokenUsage/updated') {
        const usage = params?.tokenUsage;
        const forActiveTurn = matchesActiveTurn(params?.turnId);
        if (!activeTurn || forActiveTurn) {
          if (Number.isSafeInteger(usage?.modelContextWindow) && usage.modelContextWindow > 0) {
            latestContextWindow = usage.modelContextWindow;
          }
          if (usage?.total && typeof usage.total === 'object') {
            latestThreadTotal = usage.total;
          }
        }
        if (forActiveTurn) {
          if (usage?.last && typeof usage.last === 'object') {
            activeTurn.lastUsage = usage.last;
          }
          if (usage?.total && typeof usage.total === 'object') {
            activeTurn.endTotal = usage.total;
          }
          host.send({
            type: 'usage_update',
            used: usage?.last?.totalTokens,
            size: latestContextWindow,
          });
        }
        return;
      }

      if (!activeTurn) return;

      if (method === 'turn/started') {
        if (params?.turn?.id && !activeTurn.turnId) activeTurn.turnId = params.turn.id;
        return;
      }

      if (method === 'model/rerouted') {
        if (params?.toModel && params.toModel !== activeTurn.model && matchesActiveTurn(params.turnId)) {
          const turn = activeTurn;
          activeTurn = undefined;
          turn.reject(
            new Error(
              'Requested model "' +
                turn.model +
                '", but the remote agent rerouted to "' +
                params.toModel +
                '".',
            ),
          );
        }
        return;
      }

      if (method === 'error') {
        if (!params?.willRetry && params?.error && matchesActiveTurn(params.turnId)) {
          activeTurn.lastError = params.error;
        }
        return;
      }

      if (method === 'item/agentMessage/delta') {
        if (matchesActiveTurn(params?.turnId) && typeof params?.delta === 'string' && params.delta) {
          host.send({
            type: 'text',
            text: params.delta,
            messageId: params.itemId ?? undefined,
          });
        }
        return;
      }

      if (method === 'item/reasoning/summaryPartAdded') {
        if (
          matchesActiveTurn(params?.turnId) &&
          params?.itemId &&
          params.summaryIndex > 0 &&
          reasoningStartedItems.has(params.itemId)
        ) {
          host.send({
            type: 'thinking',
            text: '\n\n',
            messageId: params.itemId,
          });
        }
        return;
      }

      if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        if (matchesActiveTurn(params?.turnId) && typeof params?.delta === 'string' && params.delta) {
          if (params.itemId) reasoningStartedItems.add(params.itemId);
          host.send({
            type: 'thinking',
            text: params.delta,
            messageId: params.itemId ?? undefined,
          });
        }
        return;
      }

      if (method === 'turn/plan/updated') {
        if (matchesActiveTurn(params?.turnId) && Array.isArray(params?.plan)) {
          host.send({
            type: 'plan',
            entries: params.plan.map((entry) => ({
              content: entry.step,
              status: entry.status === 'inProgress' ? 'in_progress' : entry.status,
            })),
          });
        }
        return;
      }

      if (method === 'turn/completed') {
        const turn = params?.turn;
        if (activeTurn.turnId && turn?.id && turn.id !== activeTurn.turnId) return;
        const finished = activeTurn;
        activeTurn = undefined;
        for (const id of [...toolsInFlight.keys()]) cancelTool(id);
        if (turn?.status === 'failed') {
          const errInfo = turn.error ?? finished.lastError;
          const errMessage = errInfo?.message || 'Codex turn failed.';
          if (errInfo?.codexErrorInfo === 'unauthorized') {
            finished.reject(authRequiredError(profile.host, errMessage));
          } else {
            finished.reject(new Error(errMessage));
          }
          return;
        }
        const reason = turn?.status === 'interrupted' ? 'cancelled' : 'end_turn';
        const usage =
          (finished.endTotal && finished.startTotal
            ? mapTokenUsage(finished.endTotal, finished.startTotal)
            : undefined) ?? mapTokenUsage(finished.lastUsage);
        finished.resolve({
          reason,
          usage,
          contextWindow: latestContextWindow,
        });
      }
    }

    function onMessage(message) {
      if (!message || typeof message !== 'object') return;
      if (message.method === undefined) {
        const pending = calls.get(message.id);
        if (!pending) return;
        calls.delete(message.id);
        if (message.error) {
          const error = new Error(message.error.message || 'Codex app-server request failed');
          error.rpcCode = message.error.code;
          pending.reject(error);
        } else {
          try {
            pending.onResult?.(message.result);
            pending.resolve(message.result);
          } catch (error) {
            pending.reject(error);
          }
        }
        return;
      }
      if (message.id !== undefined) {
        handleServerRequest(message);
      } else {
        handleNotification(message);
      }
    }

    async function initialize(agentProfile) {
      profile = agentProfile;
      const args = codexLaunchArgs(profile);
      if (!host.isRemote && process.platform === 'win32') {
        host.resolveWindowsCommand(profile.command, args);
      }
      if (!host.isRemote) {
        host.ensureScratch();
      }
      child = await host.spawnChild(profile.command, args, {
        captureDiagnostics: true,
        onExit: ({ status, outputClosed, diagnostics }) => {
          const reason = outputClosed
            ? 'Codex app-server output closed.'
            : 'Agent exited (' + status + ')';
          host.close([reason, diagnostics].filter(Boolean).join(' '));
        },
      });
      if (!child || host.isClosed()) return;
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (!line.trim()) return;
        try {
          onMessage(JSON.parse(line));
        } catch (e) {
          host.close(
            e instanceof SyntaxError ? 'Invalid Codex app-server output: ' + e.message : e.message,
          );
        }
      });
      const init = await rpc('initialize', {
        clientInfo: { name: 'pi-remote-model', version: host.clientVersion },
        capabilities: { experimentalApi: true },
      });
      if (host.isClosed()) return;
      notify('initialized', {});
      return init;
    }

    async function listModels() {
      const models = [];
      const seen = new Set();
      let cursor;
      let defaultId;
      for (let page = 0; page < 20; page++) {
        const params = { includeHidden: false };
        if (cursor) params.cursor = cursor;
        const response = await rpc('model/list', params);
        if (host.isClosed()) return [];
        for (const raw of response?.data || []) {
          if (raw?.hidden === true) continue;
          const mapped = mapCodexModel(raw);
          if (!mapped || seen.has(mapped.id)) continue;
          seen.add(mapped.id);
          if (raw.isDefault && !defaultId) defaultId = mapped.id;
          models.push(mapped);
        }
        if (!response?.nextCursor) break;
        cursor = response.nextCursor;
      }
      if (!models.length) {
        throw new Error('The remote Codex agent returned an empty model catalog. Try refreshing again.');
      }
      defaultModelId = defaultId ?? models[0].id;
      catalog = models;
      catalogById = new Map(models.map((m) => [m.id, m]));
      return models;
    }

    async function readDisabledMcpConfig() {
      try {
        const cfg = await rpc('config/read', { includeLayers: false });
        if (host.isClosed()) return;
        const servers = cfg?.config?.mcp_servers;
        if (!servers || typeof servers !== 'object') return;
        const names = Object.keys(servers);
        if (!names.length) return;
        const disabled = {};
        for (const name of names) disabled[name] = { enabled: false };
        return { mcp_servers: disabled };
      } catch {
        return;
      }
    }

    async function ensureThread(forkFrom) {
      if (threadId) return { forked: false };
      const developerInstructions = buildDeveloperInstructions(openSystem, openTools.length > 0);
      const disabledConfig = await readDisabledMcpConfig();
      if (host.isClosed()) return { forked: false };
      let forked = false;
      if (forkFrom) {
        try {
          await rpc(
            'thread/fork',
            {
              threadId: forkFrom,
              cwd: host.root(),
              sandbox: 'read-only',
              approvalPolicy: 'untrusted',
              approvalsReviewer: 'user',
              ...(disabledConfig ? { config: disabledConfig } : {}),
              ...(developerInstructions ? { developerInstructions } : {}),
            },
            (res) => {
              if (!res?.thread?.id || res.thread.id === forkFrom) {
                throw new Error('The agent did not create an independent fork.');
              }
              threadId = res.thread.id;
              // Reset before any subsequent notification in the same stdout chunk runs.
              latestThreadTotal = undefined;
            },
          );
          if (host.isClosed()) return { forked: false };
          forked = true;
        } catch (error) {
          if (host.isClosed() || threadId) throw error;
        }
      }
      if (!forked) {
        await rpc(
          'thread/start',
          {
            model: defaultModelId,
            allowProviderModelFallback: false,
            cwd: host.root(),
            sandbox: 'read-only',
            approvalPolicy: 'untrusted',
            approvalsReviewer: 'user',
            environments: [],
            ...(disabledConfig ? { config: disabledConfig } : {}),
            ...(developerInstructions ? { developerInstructions } : {}),
            dynamicTools: mapDynamicTools(openTools),
          },
          (res) => {
            if (!res?.thread?.id) throw new Error('Codex app-server did not return a thread ID.');
            threadId = res.thread.id;
            latestThreadTotal = {
              inputTokens: 0,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: 0,
              reasoningOutputTokens: 0,
              totalTokens: 0,
            };
          },
        );
        if (host.isClosed()) return { forked: false };
      }
      return { forked };
    }

    async function handleResult(m) {
      if (host.isClosed()) return;
      if (m.tools) setTools(m.tools);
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
      const pending = toolsInFlight.get(m.id);
      toolsInFlight.delete(m.id);
      if (pending) {
        const extraText = pendingWorkspaceUpdate?.text;
        if (pendingWorkspaceUpdate) pendingWorkspaceUpdate = undefined;
        writeRpc({
          id: pending.rpcId,
          result: {
            success: !toolResult.isError,
            contentItems: mapToolContentItems(toolResult.content, extraText),
          },
        });
      }
    }

    return {
      async prepare(frame) {
        initialization = initialize(frame.profile);
        await initialization;
      },

      async login(frame) {
        await (initialization ?? initialize(frame.profile));
        if (host.isClosed()) return;
        try {
          const account = await rpc('account/read', { refreshToken: false });
          if (host.isClosed()) return;
          if (account?.requiresOpenaiAuth === false) {
            host.send({ type: 'login_done' });
            host.close();
            return;
          }
        } catch {
          // Proceed directly to device-code login even if cached auth tokens cannot be refreshed.
          if (host.isClosed()) return;
        }
        const completed = new Promise((resolve, reject) => {
          loginWaiter = { resolve, reject };
        });
        completed.catch(() => {});
        try {
          await rpc('account/login/start', { type: 'chatgptDeviceCode' }, (started) => {
            if (
              started?.type !== 'chatgptDeviceCode' ||
              typeof started.verificationUrl !== 'string' ||
              !started.verificationUrl.trim() ||
              typeof started.userCode !== 'string' ||
              !started.userCode.trim()
            ) {
              throw new Error('Expected a Codex device sign-in link from codex.');
            }
            activeLoginId = started.loginId;
            // Emit synchronously before any same-chunk account/login/completed notification runs.
            host.send({
              type: 'login_device_code',
              url: started.verificationUrl.trim(),
              code: started.userCode.trim(),
            });
          });
        } catch (error) {
          loginWaiter = undefined;
          activeLoginId = undefined;
          throw error;
        }
        if (host.isClosed()) return;
        await completed;
        if (host.isClosed()) return;
        host.send({ type: 'login_done' });
        host.close();
      },

      async open(frame) {
        await (initialization ?? initialize(frame.profile));
        if (host.isClosed()) return;
        if (opened) throw new Error('Session already opened');
        opened = true;
        setTools(frame.tools);
        openSystem = frame.system;

        let account;
        try {
          account = await rpc('account/read', { refreshToken: false });
        } catch (error) {
          if (host.isClosed()) return;
          if (
            error.rpcCode === -32603 ||
            /token|sign in|log out|auth|unauthori/i.test(error.message || '')
          ) {
            throw authRequiredError(profile.host, error.message);
          }
          throw error;
        }
        if (host.isClosed()) return;
        if (account?.requiresOpenaiAuth && !account?.account) {
          throw authRequiredError(profile.host);
        }

        const models = await listModels();
        if (host.isClosed()) return;

        let forked = false;
        // Pure catalog discovery / refresh does not need a persisted rollout thread on disk.
        if (!frame.discoverCapabilities && !frame.refreshCatalog) {
          ({ forked } = await ensureThread(frame.forkFrom));
          if (host.isClosed()) return;
        }

        host.send({
          type: 'ready',
          hostname: host.hostname(),
          models,
          agentDefault: false,
          systemApplied: Boolean(frame.system),
          forked,
          supportsSteering: true,
          forkSource: threadId,
        });
      },

      async prompt(m) {
        if (!opened || startingTurn || activeTurn) throw new Error('Invalid turn state');
        const modelInfo = catalogById.get(m.model);
        if (!modelInfo) {
          throw new Error('Model no longer available; refresh the connection in /remote-model.');
        }
        if (m.thinking !== undefined) {
          const valid = modelInfo.thinking?.options?.some((o) => o.value === m.thinking);
          if (!valid) {
            throw new Error(
              'Thinking level "' +
                m.thinking +
                '" is unavailable for this model. Refresh the connection in /remote-model.',
            );
          }
        }
        startingTurn = true;
        try {
          if (!threadId) {
            await ensureThread();
            if (host.isClosed()) return;
          }
          const effectiveEffort = m.thinking ?? modelInfo.thinking?.current;
          if (effectiveEffort !== undefined) {
            host.send({ type: 'thinking_level', value: effectiveEffort });
          }
          const blocks = Array.isArray(m.prompt) ? [...m.prompt] : [];
          if (pendingWorkspaceUpdate) {
            blocks.unshift(pendingWorkspaceUpdate);
            pendingWorkspaceUpdate = undefined;
          }
          const input = mapPromptInput(blocks);
          reasoningStartedItems.clear();

          const completed = new Promise((resolve, reject) => {
            activeTurn = {
              model: m.model,
              turnId: undefined,
              startTotal: latestThreadTotal ? { ...latestThreadTotal } : undefined,
              endTotal: undefined,
              lastUsage: undefined,
              lastError: undefined,
              resolve,
              reject,
            };
          });
          // Prevent UnhandledPromiseRejection if onClose/reroute rejects activeTurn while turn/start is in flight.
          completed.catch(() => {});
          startingTurn = false;

          try {
            await rpc(
              'turn/start',
              {
                threadId,
                input,
                model: m.model,
                approvalsReviewer: 'user',
                ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
              },
              (res) => {
                if (activeTurn && res?.turn?.id && !activeTurn.turnId) {
                  activeTurn.turnId = res.turn.id;
                }
              },
            );
          } catch (error) {
            activeTurn = undefined;
            throw error;
          }

          const outcome = await completed;
          if (host.isClosed()) return;
          host.send({
            type: 'done',
            reason: outcome.reason,
            usage: outcome.usage,
            contextWindow: outcome.contextWindow,
          });
        } finally {
          startingTurn = false;
        }
      },

      toolResult(m) {
        const task = resultQueue.then(() => handleResult(m));
        resultQueue = task.catch(() => {});
        return task;
      },

      admitTool(m) {
        host.send({
          type: 'tool_admission',
          id: m.id,
          allowed: Boolean(activeTurn && toolsInFlight.has(m.id)),
        });
      },

      async steer(m) {
        let injected = false;
        const expectedIds = new Set(Array.isArray(m.ids) && m.ids.length ? m.ids : [m.id]);
        const matchesInFlight = () =>
          Boolean(activeTurn && activeTurn.turnId) &&
          toolsInFlight.size === expectedIds.size &&
          [...expectedIds].every((id) => toolsInFlight.has(id));
        if (matchesInFlight()) {
          try {
            await rpc('turn/steer', {
              threadId,
              expectedTurnId: activeTurn.turnId,
              input: mapPromptInput(m.prompt),
            });
            injected = matchesInFlight();
          } catch {
            // Pi can continue from its transcript while the original tool call is paused.
          }
        }
        host.send({ type: 'steer_ack', id: m.id, injected });
      },

      onClose(message) {
        if (activeTurn?.turnId && threadId) {
          try {
            writeRpc({
              id: ++nextId,
              method: 'turn/interrupt',
              params: { threadId, turnId: activeTurn.turnId },
            });
          } catch {
            // Ignore write errors during shutdown.
          }
        }
        const err = new Error(message || 'Connection closed');
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = undefined;
          turn.reject(err);
        }
        if (loginWaiter) {
          const waiter = loginWaiter;
          loginWaiter = undefined;
          waiter.reject(err);
        }
        for (const call of calls.values()) call.reject(err);
        calls.clear();
        toolsInFlight.clear();
      },
    };
  };
}

module.exports = {
  codexLaunchArgs,
  createCodexAdapter,
  mapCodexModel,
  mapDynamicTools,
  mapPromptInput,
  mapTokenUsage,
  mapToolContentItems,
};
