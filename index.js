import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { sshAliases } from './lib/ssh-aliases.js';
import { getAgentDir, ModelRuntime, parseArgs, resolveCliModel } from '@earendil-works/pi-coding-agent';
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { discover, loginAgy } from './lib/connection.js';
import { connectionName, driverName, profileKey, profilesIn, removeProfile, saveProfile } from './lib/profiles.js';
import { RemoteTurns } from './lib/turn.js';

const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const planMarks = new Map([['pending', '[ ]'], ['in_progress', '[>]'], ['completed', '[x]']]);
function displayLine(value) {
  return typeof value === 'string' ? stripVTControlCharacters(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim() : '';
}
function thinkingMap(selector) {
  if (!selector) return;
  const map = Object.fromEntries(thinkingLevels.map((level) => [level, null]));
  for (const { value, name } of selector.options) {
    for (const label of [value, name]) {
      const normalized = label?.toLowerCase().replace(/[ _-]+/g, '');
      const level =
        normalized === 'none' ? 'off' : ['extra', 'extrahigh'].includes(normalized) ? 'xhigh' : normalized;
      if (thinkingLevels.includes(level)) {
        map[level] ??= value;
        break;
      }
    }
  }
  return Object.values(map).some((value) => value !== null) ? map : undefined;
}

async function askProfile(ui) {
  const manual = 'Enter hostname or SSH alias…';
  const aliases = sshAliases();
  const choice = aliases.length ? await ui.select('SSH peer', [manual, ...aliases]) : manual;
  const host =
    choice === manual
      ? (await ui.input('SSH destination', 'user@hostname or SSH config alias'))?.trim()
      : choice;
  if (!host) return;
  const engine = await ui.select('Remote agent', ['Antigravity (agy)', 'Custom ACP agent']);
  if (!engine) return;
  if (engine.startsWith('Antigravity')) return { host, driver: 'agy', command: 'agy', args: [] };
  const command = (
    await ui.input('Remote ACP executable', 'Absolute path or program on the SSH PATH')
  )?.trim();
  if (!command) return;
  const raw = await ui.input('Arguments as a JSON array (empty for none)', '["--acp"]');
  if (raw === undefined) return;
  let args;
  try {
    args = raw.trim() ? JSON.parse(raw) : [];
  } catch {
    throw new Error('Arguments must be a JSON array of strings.');
  }
  if (
    !(await ui.confirm(
      'Use this ACP profile?',
      'Configure this agent on the peer to disable its native file and shell tools and use the pi_workspace HTTP MCP server. Continue with this profile?',
    ))
  )
    return;
  return { host, driver: 'acp', command, args };
}

export default async function remoteModel(pi) {
  const dir = join(getAgentDir(), 'remote-model', 'peers');
  const turns = new RemoteTurns();
  let planVisible = false, preview;
  function clearProgress(ctx) {
    if (planVisible) ctx.ui.setWidget('remote-model-plan', undefined);
    if (preview) ctx.ui.setStatus('remote-model-tool', undefined);
    planVisible = false;
    preview = undefined;
  }
  pi.on('provider_stream_event', ({ api, provider, data }, ctx) => {
    if (!ctx.hasUI || api !== 'pi-remote-model-' + provider) return;
    if (data?.type === 'plan' && Array.isArray(data.entries)) {
      const lines = [];
      for (const entry of data.entries) {
        const content = displayLine(entry?.content);
        if (content) lines.push((planMarks.get(entry.status) ?? '[-]') + ' ' + content);
      }
      ctx.ui.setWidget('remote-model-plan', lines.length ? lines : undefined);
      planVisible = lines.length > 0;
    } else if (data?.type === 'tool_update' && typeof data.toolCallId === 'string' &&
        data.status !== 'completed' && data.status !== 'failed') {
      const prior = preview?.id === data.toolCallId ? preview : undefined;
      const summary = displayLine(data.rawInput?.toolSummary);
      const label = summary || displayLine(data.title) || displayLine(data.name) || prior?.label;
      if (label) {
        let args = prior?.args;
        if (data.rawInput != null) args = summary ? '' : displayLine(JSON.stringify(data.rawInput)).slice(0, 160);
        if (!prior || prior.label !== label || prior.args !== args)
          ctx.ui.setStatus('remote-model-tool', args ? label + ' ' + args : label);
        preview = { id: data.toolCallId, label, args };
      }
    } else if (preview && (data?.type === 'tool' ||
        (data?.type === 'tool_update' && data.toolCallId === preview.id))) {
      ctx.ui.setStatus('remote-model-tool', undefined);
      preview = undefined;
    }
  });
  const registeredProfiles = new Map();
  const names = new Map();
  const invalid = [];
  const saved = profilesIn(dir, (name) => invalid.push(name));
  // CLI model selection runs before session_start supplies the live model registry.
  const startupRegistry = saved.length ? await ModelRuntime.create({ refreshOnCreate: false }) : undefined;
  const drivers = new Map();
  const aliases = new Map();
  let sessionManager;
  const modeEntry = 'remote-model-mode';
  const checkpointEntry = 'remote-model-session';
  function selectedMode(profile, modelId) {
    const key = profileKey(profile);
    const saved = sessionManager?.getBranch().findLast((entry) =>
      entry.type === 'custom' && entry.customType === modeEntry &&
      entry.data?.peer === key && entry.data.model === modelId);
    return saved?.data.mode;
  }
  const cli = parseArgs(process.argv.slice(2));
  const cliThinking = cli.thinking || process.argv.some(arg => arg.startsWith('--thinking=')) ||
    /:(off|minimal|low|medium|high|xhigh|max)$/.test(cli.model ?? '');

  function connectionId(p, registry) {
    const key = profileKey(p);
    if (!names.has(key))
      names.set(
        key,
        connectionName(dir, p, (id) => Boolean(registry.getProvider(id))),
      );
    return names.get(key);
  }
  function driverProvider(driver, registry) {
    if (!drivers.has(driver)) {
      const name = driverName(dir, driver, (id) => {
        const provider = registry.getProvider(id);
        if (!provider) return false;
        // A models.json override alone creates an empty provider until this extension registers it.
        return getBuiltinProviders().includes(id) || registry.getRegisteredProviderIds().includes(id) ||
          (provider.getAllModels?.() ?? provider.getModels()).length > 0;
      });
      drivers.set(driver, name);
    }
    return drivers.get(driver);
  }
  function makeProvider(provider, routes) {
    const api = 'pi-remote-model-' + provider;
    const models = Array.from(routes, ([id, { profile, model }]) => {
      const thinkingLevelMap = thinkingMap(model.thinking);
      return {
        id,
        name: model.name,
        provider,
        api,
        baseUrl: 'ssh://' + profile.host,
        reasoning: Boolean(thinkingLevelMap),
        thinkingLevelMap,
        input: model.image ? ['text', 'image'] : ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        // Pi uses 128000 for custom-model compaction and 0 for an unknown output limit.
        contextWindow: model.contextWindow ?? 128000,
        maxTokens: model.maxTokens ?? 0,
      };
    });
    const stream = (model, context, options) => {
      const route = routes.get(model.id);
      if (!route) throw new Error('Remote model is no longer available: ' + model.id);
      const mode = selectedMode(route.profile, route.model.id);
      const checkpoint = sessionManager?.getBranch().findLast((entry) =>
        entry.type === 'custom' && entry.customType === checkpointEntry)?.data;
      return turns.stream(route.profile, route.model.id, model, context, options, mode, checkpoint);
    };
    const peers = new Map([...routes.values()].map(({ profile }) => [profileKey(profile), profile]));
    const auth = { name: 'SSH', resolve: async () => ({ auth: { apiKey: 'ssh-agent' }, source: 'SSH' }) };
    if (peers.values().next().value?.driver === 'agy') auth.login = async (interaction) => {
      let profile = peers.values().next().value;
      if (peers.size > 1) {
        const id = await interaction.prompt({ type: 'select', message: 'Sign in on which SSH connection?',
          options: [...peers].map(([id, p]) => ({ id, label: names.get(id), description: p.host })) });
        profile = peers.get(id);
      }
      if (!profile) throw new Error('Sign-in cancelled.');
      await loginAgy(profile, interaction);
      turns.signedIn(profile);
      // Pi persists one provider credential. The actual Google tokens belong to the selected peer.
      return { type: 'api_key', key: 'ssh-agent' };
    };
    return {
      id: provider,
      name: provider,
      auth: { apiKey: auth },
      getModels: () => models,
      stream,
      streamSimple: stream,
    };
  }
  // Pi renders the model ID followed by [provider]. The connection suffix also
  // distinguishes identical catalog IDs on different SSH peers.
  function publishDriver(driver) {
    const provider = drivers.get(driver);
    const routes = new Map();
    for (const [connection, profile] of registeredProfiles) {
      if (profile.driver !== driver) continue;
      for (const model of profile.models) routes.set(model.id + ' ' + connection, { profile, model });
    }
    if (routes.size) pi.registerProvider(makeProvider(provider, routes));
    else pi.unregisterProvider(provider);
  }
  function useRemoteDefault(model, ctx) {
    if (!model?.reasoning || cliThinking) return;
    const settings = pi.getSettings();
    if (settings.defaultThinkingLevel || settings.modelThinkingLevels?.[model.provider + '/' + model.id])
      return;
    if (
      ctx.scopedModels.some(
        (item) => item.thinkingLevel && item.model.id === model.id && item.model.provider === model.provider,
      )
    )
      return;
    for (const [connection, profile] of registeredProfiles) {
      if (!belongsTo(model, connection)) continue;
      const entry = profile.models.find((m) => m.id + ' ' + connection === model.id);
      const current = entry?.thinking?.current;
      const level = thinkingLevels.find(
        (key) => current !== undefined && model.thinkingLevelMap?.[key] === current,
      );
      if (level) pi.setThinkingLevel(level);
      return;
    }
  }
  async function updateActiveModel(model, ctx) {
    const previous = ctx.model;
    const same = previous?.provider === model.provider && previous.id === model.id;
    const level = pi.getThinkingLevel();
    if (!(await pi.setModel(model))) throw new Error('Could not select the updated remote model.');
    if (!same) return;
    if (previous.reasoning) pi.setThinkingLevel(level);
    else useRemoteDefault(model, ctx);
  }
  function register(profile, connection) {
    registeredProfiles.set(connection, profile);
    publishDriver(profile.driver);
  }
  function unregister(connection) {
    const profile = registeredProfiles.get(connection);
    if (!profile) return;
    registeredProfiles.delete(connection);
    names.delete(profileKey(profile));
    publishDriver(profile.driver);
  }
  function belongsTo(model, connection) {
    const profile = registeredProfiles.get(connection);
    return profile && model?.provider === drivers.get(profile.driver) && model.id.endsWith(' ' + connection);
  }
  async function switchBeforeRemoval(ctx, connection) {
    if (!belongsTo(ctx.model, connection)) return true;
    const choices = ctx.modelRegistry.getAvailable().filter((model) => !belongsTo(model, connection));
    if (!choices.length) {
      ctx.ui.notify('This connection is in use. Configure another model before removing it.', 'warning');
      return false;
    }
    const names = choices.map((model) => model.provider + '/' + model.id);
    const selected = await ctx.ui.select('Switch models to remove this connection', names);
    if (!selected) return false;
    if (!(await pi.setModel(choices[names.indexOf(selected)]))) throw new Error('Could not switch models.');
    return true;
  }

  function pickerHint(ctx) {
    return ctx.scopedModels.length ? ' In /model, switch the scope to all to see the current catalog.' : '';
  }

  async function removeConnection(ctx, connection, removeFile) {
    const original = ctx.model;
    const originalLevel = pi.getThinkingLevel();
    try {
      if (!(await switchBeforeRemoval(ctx, connection))) return;
      removeFile();
    } catch (error) {
      if (belongsTo(original, connection) && !belongsTo(ctx.model, connection)) {
        if (!(await pi.setModel(original))) {
          throw new Error(error.message + ' Could not restore the previous model.');
        }
        pi.setThinkingLevel(originalLevel);
      }
      throw error;
    }
    unregister(connection);
    ctx.ui.notify('Connection removed.' + pickerHint(ctx), 'info');
  }

  async function applyCatalog(ctx, checked, expected) {
    const connection = connectionId(checked, ctx.modelRegistry);
    const provider = driverProvider(checked.driver, ctx.modelRegistry);
    const previous = registeredProfiles.get(connection);
    const active = ctx.model;
    const previousLevel = pi.getThinkingLevel();
    let replacement;
    if (belongsTo(active, connection) && !checked.models.some((m) => m.id + ' ' + connection === active.id)) {
      replacement = await ctx.ui.select(
        'Select a replacement for the active remote model',
        checked.models.map((m) => m.id),
      );
      if (!replacement) return false;
    }
    try {
      register(checked, connection);
      await ctx.modelRegistry.refresh({ providers: [provider], allowNetwork: false });
      if (belongsTo(active, connection)) {
        const model = ctx.modelRegistry.find(
          provider,
          replacement ? replacement + ' ' + connection : active.id,
        );
        if (!model) throw new Error('Could not find the refreshed model.');
        await updateActiveModel(model, ctx);
      }
      saveProfile(dir, checked, expected);
    } catch (error) {
      if (previous) register(previous, connection);
      else unregister(connection);
      if (previous && belongsTo(active, connection) && ctx.model !== active) {
        if (!(await pi.setModel(active)))
          throw new Error(error.message + ' Could not restore the previous model.');
        pi.setThinkingLevel(previousLevel);
      }
      throw error;
    }
    return true;
  }
  for (const p of saved) registeredProfiles.set(connectionId(p, startupRegistry), p);
  for (const driver of new Set(saved.map((p) => p.driver))) {
    driverProvider(driver, startupRegistry);
    publishDriver(driver);
  }
  // Keep legacy selections as lookups. A connection name can also be another extension's provider.
  for (const [connection, profile] of registeredProfiles) {
    aliases.set(connection, { connection, profile, prefix: '' });
    aliases.set('remote-' + profileKey(profile), { connection, profile, prefix: profile.hostname + '/' });
  }
  function legacyModel(registry, provider, id) {
    const alias = aliases.get(provider);
    if (!alias || !id?.startsWith(alias.prefix)) return;
    return registry.find(drivers.get(alias.profile.driver), id.slice(alias.prefix.length) + ' ' + alias.connection);
  }
  function resolveLegacyCli(provider, registry) {
    const alias = aliases.get(provider);
    if (!alias) return;
    const routes = new Map(alias.profile.models.map(model => [alias.prefix + model.id, { profile: alias.profile, model }]));
    const legacy = makeProvider(provider, routes);
    // Pi resolves from the complete catalog and consults credentials only to break ties.
    // Let Pi apply its own longest-prefix, literal-ID, fuzzy and thinking-suffix rules.
    const catalog = [...(registry?.getAll() ?? []), ...legacy.getModels()];
    const result = resolveCliModel({
      modelRuntime: {
        getModels: () => catalog,
        hasConfiguredAuth: id => id === provider || Boolean(registry?.hasConfiguredAuth({ provider: id })),
      },
      cliProvider: registry ? cli.provider : provider, cliModel: cli.model, cliThinking: cli.thinking,
      inlineApiKey: cli.apiKey,
    });
    if (result.model?.provider === provider && !result.warning) return result;
  }
  function qualifiedLegacySelection(registry, selected) {
    // A gateway can advertise the entire CLI reference as its literal model ID. Pi cannot
    // check SSH authentication under the old name because only the driver owns credentials.
    if (cli.provider || !cli.model?.includes('/') || !selected) return;
    const provider = cli.model.split('/')[0].trim().toLowerCase();
    const alias = aliases.get(provider);
    if (!alias || selected.provider.toLowerCase() === provider) return;
    const reference = cli.model.trim().toLowerCase();
    const id = selected.id.toLowerCase();
    if (reference !== id && reference.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '') !== id) return;
    const resolved = resolveLegacyCli(provider, registry);
    if (resolved) return { target: registry.find(provider, resolved.model.id) ??
      legacyModel(registry, provider, resolved.model.id), thinkingLevel: resolved.thinkingLevel };
  }
  // Pi resolves CLI references from the complete catalog before session_start. A private,
  // lookup-only catalog can advertise the old provider/id pairs without owning those providers.
  // The available catalog (including --list-models and scopes) contains only runnable models.
  let cliCatalog;
  const cliPeers = new Map();
  if (cli.model && aliases.size) {
    cliCatalog = 'pi-remote-model-lookup-' + randomUUID();
    const models = [];
    const explicitProvider = cli.provider?.toLowerCase();
    const reference = cli.model.trim().toLowerCase();
    const rawId = reference.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '');
    const prefixHint = reference.includes('/') ? reference.split('/')[0].trim() : undefined;
    const namedProvider = explicitProvider ?? prefixHint;
    const namedMatch = !explicitProvider && resolveLegacyCli(prefixHint);
    for (const [provider, { profile, prefix }] of aliases) {
      if (explicitProvider && provider !== explicitProvider) continue;
      const routes = new Map(profile.models.map(model => [prefix + model.id, { profile, model }]));
      if (provider === namedProvider) {
        for (const model of makeProvider(provider, routes).getModels()) models.push({ ...model, api: cliCatalog });
      }
      if (explicitProvider || namedMatch) continue;
      // Each legacy provider is an independently authenticated candidate for a bare ID.
      // Pi can then report ambiguity before any provider receives the prompt.
      const peerId = cliCatalog + '-' + provider;
      const peer = makeProvider(peerId, routes);
      const matches = peer.getModels().filter(model =>
        model.id.toLowerCase().includes(rawId) || model.name.toLowerCase().includes(rawId));
      if (!matches.length) continue;
      pi.registerProvider({ ...peer, getModels: () => matches, filterModels: () => [] });
      cliPeers.set(peerId, provider);
    }
    pi.registerProvider({
      ...makeProvider(cliCatalog, new Map()),
      getModels: () => models,
      filterModels: () => [],
    });
  }
  function prepareSelection(model, ctx) {
    if (ctx.mode !== 'tui') return;
    const selection = [...registeredProfiles].find(([name]) => belongsTo(model, name));
    turns.prepare(selection?.[1], model?.id);
  }
  pi.on('session_start', async (event, ctx) => {
    sessionManager = ctx.sessionManager;
    turns.workspaceCwd = ctx.cwd;
    const selected = ctx.model;
    let target, level = pi.getThinkingLevel();
    if (cliCatalog) {
      pi.unregisterProvider(cliCatalog);
      for (const provider of cliPeers.keys()) pi.unregisterProvider(provider);
      if (cliPeers.has(selected?.provider)) {
        target = legacyModel(ctx.modelRegistry, cliPeers.get(selected.provider), selected.id);
      } else if (selected?.api === cliCatalog) {
        // A real provider's exact model has priority regardless of extension load order.
        target = ctx.modelRegistry.getAll().find(m =>
          m.provider.toLowerCase() === selected.provider.toLowerCase() && m.id.toLowerCase() === selected.id.toLowerCase()
        ) ?? legacyModel(ctx.modelRegistry, selected.provider, selected.id);
      } else if (event.reason !== 'reload') {
        const named = qualifiedLegacySelection(ctx.modelRegistry, selected);
        if (named) {
          target = named.target;
          level = named.thinkingLevel ?? level;
        }
      }
      cliCatalog = undefined;
    }
    if (aliases.size && !cli.model && event.reason !== 'reload') {
      const branch = ctx.sessionManager.getBranch();
      const hasHistory = branch.some(e => e.type === 'message');
      let restored;
      if (hasHistory) {
        const saved = ctx.sessionManager.buildSessionProjection();
        // A saved virtual selection survives its physical responses. A virtual fallback
        // has no such selection on the saved branch.
        const change = branch.findLast(e => e.type === 'model_change');
        const selection = change && ctx.modelRegistry.find(change.provider, change.modelId)?.api === 'pi-virtual'
          ? change : saved.model;
        if (selection) {
          const savedModel = ctx.modelRegistry.find(selection.provider, selection.modelId);
          if (savedModel) restored = ctx.modelRegistry.hasConfiguredAuth(savedModel);
          else target = legacyModel(ctx.modelRegistry, selection.provider, selection.modelId);
        }
        level = saved.thinkingLevel;
      }
      if (!target && !restored && (hasHistory || !ctx.scopedModels.length)) {
        const { defaultProvider, defaultModel, modelThinkingLevels, defaultThinkingLevel } = pi.getSettings();
        if (defaultProvider && !ctx.modelRegistry.find(defaultProvider, defaultModel)) {
          target = legacyModel(ctx.modelRegistry, defaultProvider, defaultModel);
          if (!hasHistory) level = modelThinkingLevels?.[defaultProvider + '/' + defaultModel] ?? defaultThinkingLevel;
        }
      }
    }
    if (target && target !== selected) {
      await pi.setModel(target);
      level = cli.thinking ?? level;
      if (target.thinkingLevelMap?.[level] != null) pi.setThinkingLevel(level);
    }
    const current = ctx.model;
    if (current && [...drivers.values()].includes(current.provider)) {
      const registered = ctx.modelRegistry.find(current.provider, current.id);
      if (registered && current !== registered && event.reason === 'reload')
        await updateActiveModel(registered, ctx);
      if (event.reason !== 'reload' && !ctx.sessionManager.getBranch().some((e) => e.type === 'message'))
        useRemoteDefault(ctx.model, ctx);
    }
    prepareSelection(ctx.model, ctx);
    if (invalid.length)
      ctx.ui.notify(
        'Skipped invalid remote connections: ' + invalid.join(', ') + '. Open /remote-model to manage them.',
        'warning',
      );
    if (ctx.hasUI && !profilesIn(dir).length)
      ctx.ui.setStatus('remote-model', 'Remote models: /remote-model to connect');
  });
  pi.on('model_select', ({ model, previousModel, source }, ctx) => {
    prepareSelection(model, ctx);
    if (
      source !== 'restore' &&
      (model.id !== previousModel?.id || model.provider !== previousModel?.provider)
    )
      useRemoteDefault(model, ctx);
  });
  pi.on('session_shutdown', (_event, ctx) => {
    clearProgress(ctx);
    const idle = turns.idle;
    try {
      if (idle?.connection.forkSource && ctx.sessionManager.getSessionFile() &&
          idle.sessionId === ctx.sessionManager.getSessionId()) {
        // Only publish a source once we stop extending it. Resumed or parallel Pi sessions fork it.
        pi.appendEntry(checkpointEntry, { source: idle.connection.forkSource, scope: idle.scope, history: idle.history });
      }
    } finally {
      turns.closeAll();
    }
  });
  pi.on('agent_end', async (_event, ctx) => {
    clearProgress(ctx);
    turns.closeAll(true);
    const observed = new Map(turns.contextWindows);
    turns.contextWindows.clear();
    for (const [profile, windows] of observed) {
      const models = profile.models.map((model) => {
        const contextWindow = windows.get(model.id);
        return contextWindow && contextWindow !== model.contextWindow ? { ...model, contextWindow } : model;
      });
      if (models.every((model, i) => model === profile.models[i])) continue;
      const key = profileKey(profile);
      if (registeredProfiles.get(names.get(key)) !== profile) continue;
      const revisions = new Map();
      const saved = profilesIn(dir, undefined, revisions).find((candidate) => profileKey(candidate) === key);
      if (!isDeepStrictEqual(saved, profile)) continue;
      await applyCatalog(ctx, { ...profile, models }, revisions.get(key + '.json'));
    }
  });
  pi.on('message_start', ({ message }, ctx) => {
    if (message.role === 'user' || (message.role === 'assistant' && message.api !== 'pi-remote-model-' + message.provider))
      clearProgress(ctx);
    if (message.role !== 'assistant') return;
    // A router can send the continuation to a provider outside this extension.
    for (const entry of turns.pending.values()) {
      if (entry.provider !== message.provider || entry.model !== message.model) turns.close(entry.connection);
    }
  });
  pi.on('tool_call', async (event, ctx) => {
    const entry = turns.pending.get(event.toolCallId);
    if (!entry) {
      if (event.toolCallId?.startsWith('pi-remote-model-'))
        return { block: true, reason: 'The remote tool session has ended.' };
      return;
    }
    const { connection } = entry;
    const signal = connection.toolRequests.get(event.toolCallId)?.controller.signal;
    const cancelled = { block: true, reason: 'The remote tool request was cancelled.' };
    if (!signal || signal.aborted || ctx.signal?.aborted) return cancelled;
    try {
      // Check that the peer still wants the tool before Pi starts local execution.
      if (
        !(await connection.admitTool(event.toolCallId, ctx.signal)) ||
        signal.aborted ||
        ctx.signal?.aborted
      )
        return cancelled;
    } catch {
      return { block: true, reason: 'Could not confirm that the remote tool request is still active.' };
    }
    // Pi exposes the session abort signal to built-in tools. If a running command loses
    // its remote caller, interrupt it through that same signal.
    entry.interrupt = () => ctx.abort();
    signal.addEventListener('abort', entry.interrupt, { once: true });
  });
  pi.on('tool_execution_end', (event) => {
    const entry = turns.pending.get(event.toolCallId);
    if (entry?.interrupt)
      entry.connection.toolRequests
        .get(event.toolCallId)
        ?.controller.signal.removeEventListener('abort', entry.interrupt);
  });

  pi.registerCommand('remote-mode', {
    description: 'Choose the active remote model’s session mode, or use --reset to follow the agent default',
    handler: async (args, ctx) => {
      const ui = ctx.ui;
      if (!ctx.isIdle()) return ui.notify('Finish the active turn before changing mode.', 'warning');
      const active = ctx.model;
      for (const [connection, profile] of registeredProfiles) {
        if (!belongsTo(active, connection)) continue;
        const model = profile.models.find((item) => item.id + ' ' + connection === active.id);
        if (!model) continue;
        try {
          let mode = args.trim();
          if (mode !== '--reset') {
            const selector = model.mode ??
              (await discover(profile)).models.find((item) => item.id === model.id)?.mode;
            if (!selector) return ui.notify('This model does not advertise a session mode.', 'info');
            if (!mode) {
              const current = selectedMode(profile, model.id);
              const labels = selector.options.map(({ name, value }) =>
                name && name.toLowerCase() !== value.toLowerCase() ? name + ' (' + value + ')' : value);
              const choices = ['Use agent default (' + selector.current + ')', ...labels];
              const picked = await ui.select('Remote mode · ' + (current ?? selector.current), choices);
              if (picked === undefined) return;
              const i = choices.indexOf(picked);
              mode = i === 0 ? '--reset' : selector.options[i - 1].value;
            }
            if (mode !== '--reset' && !selector.options.some((o) => o.value === mode))
              return ui.notify('Available remote modes: ' + selector.options.map((o) => o.value).join(', '), 'warning');
          }
          const reset = mode === '--reset';
          pi.appendEntry(modeEntry, { peer: profileKey(profile), model: model.id, mode: reset ? undefined : mode });
          return ui.notify(reset ? 'Using the remote agent default.' : 'Remote mode for the next prompt: ' + mode, 'info');
        } catch (error) {
          return ui.notify('Remote mode: ' + error.message, 'error');
        }
      }
      ui.notify('Select a remote model in /model first.', 'info');
    },
  });

  let managing = false;
  pi.registerCommand('remote-model', {
    description: 'Connect an SSH agent, manage remote models, or refresh the model picker',
    handler: async (_args, ctx) => {
      const ui = ctx.ui;
      if (!ctx.hasUI) return ui.notify('Open interactive Pi to configure remote models.', 'warning');
      if (!ctx.isIdle()) return ui.notify('Finish the active turn before changing connections.', 'warning');
      if (managing) return ui.notify('Finish the open connection dialog first.', 'warning');
      managing = true;
      try {
        const damaged = [];
        const revisions = new Map();
        const peers = profilesIn(dir, (name) => damaged.push(name), revisions);
        const add = 'Add connection…';
        const labels = peers.map(
          (p) =>
            `${names.get(profileKey(p)) || p.hostname} · ${p.host} · ${p.driver} ${JSON.stringify([p.command, ...p.args])} (${p.models.length} models)`,
        );
        const damagedLabels = damaged.map((name) => 'Invalid connection · ' + name);
        const selection =
          peers.length || damaged.length
            ? await ui.select('Remote models', [add, ...labels, ...damagedLabels])
            : add;
        if (!selection) return;
        if (damagedLabels.includes(selection)) {
          const name = damaged[damagedLabels.indexOf(selection)];
          if (await ui.confirm('Remove invalid connection?', name)) {
            const key = name.slice(0, -'.json'.length);
            await removeConnection(ctx, names.get(key), () =>
              removeProfile(dir, key, revisions.get(name) ?? null),
            );
          }
          return;
        }
        let profile;
        if (selection === add) profile = await askProfile(ui);
        else {
          profile = peers[labels.indexOf(selection)];
          const action = await ui.select(profile.hostname + ' · ' + profile.host, [
            'Test connection and refresh models',
            'Remove connection',
          ]);
          if (!action) return;
          if (action === 'Remove connection') {
            if (
              !(await ui.confirm(
                'Remove connection?',
                profile.host + ' will be removed from this Pi model list.',
              ))
            )
              return;
            const name = profileKey(profile) + '.json';
            await removeConnection(ctx, names.get(profileKey(profile)), () =>
              removeProfile(dir, profile, revisions.get(name) ?? null),
            );
            return;
          }
        }
        if (!profile) return;
        ui.setStatus('remote-model', 'Connecting to ' + profile.host + '…');
        let checked;
        try {
          checked = await discover(profile);
        } catch (error) {
          if (error.code !== 'AUTH_REQUIRED' || profile.driver !== 'agy') throw error;
          if (!(await ui.confirm('Sign in to agy?', 'Google sign-in is required on ' + profile.host + '.'))) return;
          await loginAgy(profile, {
            notify: ({ url }) => ui.notify(url, 'info'),
            prompt: ({ message, signal }) => ui.input(message, undefined, { signal }),
          });
          turns.signedIn(profile);
          checked = await discover(profile);
        }
        const expected = revisions.get(profileKey(profile) + '.json') ?? null;
        if (!(await applyCatalog(ctx, checked, expected))) return;
        ui.notify(
          'Connected to ' +
            checked.hostname +
            '. ' +
            checked.models.length +
            ' models available in /model.' +
            pickerHint(ctx),
          'info',
        );
      } catch (e) {
        ui.notify('Remote models: ' + e.message, 'error');
      } finally {
        managing = false;
        ui.setStatus(
          'remote-model',
          profilesIn(dir).length ? undefined : 'Remote models: /remote-model to connect',
        );
      }
    },
  });
}
