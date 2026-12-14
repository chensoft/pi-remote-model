import { createHash } from 'node:crypto';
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
  const published = new Map();
  const aliases = new Map();
  let sessionManager, liveRegistry, intended;
  const missingProvider = 'The saved provider is unavailable. Choose a model in /model or pass --model before continuing.';
  const modeEntry = 'remote-model-mode';
  const checkpointEntry = 'remote-model-session';
  const selectionEntry = 'remote-model-selection';
  const reloadEntry = 'remote-model-reload';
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
  function availableDriverName(driver, registry, previousNames) {
    // Pi resolves provider names case-insensitively. An empty models.json override
    // alone doesn't claim a provider, so count actual models and registrations.
    const models = registry.getAll?.() ?? registry.getModels();
    const reserved = new Set([
      ...getBuiltinProviders(), ...registry.getRegisteredProviderIds(), ...models.map(m => m.provider),
    ].map(id => id.toLowerCase()));
    return driverName(dir, driver, id => reserved.has(id), previousNames);
  }
  function ownsProvider(id) {
    return published.has(id) && liveRegistry.getRegisteredNativeProvider(id) === published.get(id);
  }
  function isRemote(model) {
    return model && model.api === 'pi-remote-model-' + model.provider && ownsProvider(model.provider);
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
    const auth = {
      name: 'SSH',
      resolve: async () => {
        // Pi checks auth before appending a same-ID set_model, which emits no
        // model_select. If SSH still owns the name afterward, the choice is clear.
        const selection = intended;
        if (selection?.model.provider === provider) setImmediate(() => {
          if (intended !== selection || !ownsProvider(provider)) return;
          const change = sessionManager.getBranch().findLast(e => e.type === 'model_change');
          if (change?.provider === provider && change.modelId === selection.model.modelId)
            selection.change = change.id;
        });
        return { auth: { apiKey: 'ssh-agent' }, source: 'SSH' };
      },
    };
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
  function driverRoutes(driver) {
    const routes = new Map();
    for (const [connection, profile] of registeredProfiles) {
      if (profile.driver !== driver) continue;
      for (const model of profile.models) routes.set(model.id + ' ' + connection, { profile, model });
    }
    return routes;
  }
  function publishDriver(driver) {
    let provider = drivers.get(driver);
    const previous = provider;
    const routes = driverRoutes(driver);
    if (provider && !ownsProvider(provider)) {
      published.delete(provider);
      drivers.delete(driver);
      provider = undefined;
    }
    if (routes.size) {
      provider ??= availableDriverName(driver, liveRegistry);
      const registration = makeProvider(provider, routes);
      pi.registerProvider(registration);
      drivers.set(driver, provider);
      startupDrivers.set(provider, driver);
      published.set(provider, registration);
      // Renaming a driver does not change the peer waiting for a tool result.
      if (previous && previous !== provider) {
        for (const entry of turns.pending.values()) {
          if (entry.provider === previous) entry.provider = provider;
        }
      }
    } else if (provider) {
      pi.unregisterProvider(provider);
      drivers.delete(driver);
      published.delete(provider);
    }
    return provider;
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
    const same = previous?.provider === model.provider && previous.id === model.id && previous.api === model.api;
    const level = pi.getThinkingLevel();
    // Registration already refreshed the active object. A redundant setModel
    // writes a user-looking model_change even though Pi emits no model_select.
    if (!same && !(await pi.setModel(model))) throw new Error('Could not select the updated remote model.');
    if (!same) return;
    if (previous.reasoning) pi.setThinkingLevel(level);
    else useRemoteDefault(model, ctx);
  }
  function register(profile, connection) {
    registeredProfiles.set(connection, profile);
    return publishDriver(profile.driver);
  }
  function unregister(connection) {
    const profile = registeredProfiles.get(connection);
    if (!profile) return;
    const key = profileKey(profile);
    turns.retireProfiles(peer => profileKey(peer) === key);
    registeredProfiles.delete(connection);
    names.delete(key);
    publishDriver(profile.driver);
  }
  function belongsTo(model, connection) {
    const profile = registeredProfiles.get(connection);
    return profile && isRemote(model) && model.provider === drivers.get(profile.driver) &&
      model.id.endsWith(' ' + connection);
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
    refreshScope(ctx);
    ctx.ui.notify('Connection removed.' + pickerHint(ctx), 'info');
  }

  async function applyCatalog(ctx, checked, expected) {
    const connection = connectionId(checked, ctx.modelRegistry);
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
      const provider = register(checked, connection);
      await ctx.modelRegistry.refresh({ providers: [provider], allowNetwork: false });
      if (!ownsProvider(provider)) throw new Error('The remote provider changed during refresh.');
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
    } finally {
      refreshScope(ctx);
    }
    return true;
  }
  for (const p of saved) registeredProfiles.set(connectionId(p, startupRegistry), p);
  // Other extensions are still loading. Advertise the cached catalog for CLI lookup
  // and scopes, but wait for the live registry before claiming a driver name.
  const startupDrivers = new Map();
  const startupProviders = new Map();
  const visible = [];
  for (const driver of new Set(saved.map((p) => p.driver))) {
    const previousNames = new Set();
    const provider = availableDriverName(driver, startupRegistry, previousNames);
    // Databases from before alias tracking only contain the latest allocation.
    if (!registeredProfiles.has(driver)) startupDrivers.set(driver, driver);
    for (const name of previousNames) startupDrivers.set(name, driver);
    startupDrivers.set(provider, driver);
    startupProviders.set(driver, provider);
    const routes = driverRoutes(driver);
    startupRegistry.registerNativeProvider(makeProvider(provider, routes));
    visible.push(...startupRegistry.getModels(provider).filter(model => routes.has(model.id)));
  }
  // Keep legacy selections as lookups. A connection name can also be another extension's provider.
  for (const [connection, profile] of registeredProfiles) {
    aliases.set(connection, { connection, profile, prefix: '' });
    aliases.set('remote-' + profileKey(profile), { connection, profile, prefix: profile.hostname + '/' });
  }
  function legacyModel(registry, provider, id) {
    provider = provider.toLowerCase();
    const driver = startupDrivers.get(provider);
    if (driver) return registry.find(drivers.get(driver), id);
    const alias = aliases.get(provider);
    if (!alias || !id?.startsWith(alias.prefix)) return;
    return registry.find(drivers.get(alias.profile.driver), id.slice(alias.prefix.length) + ' ' + alias.connection);
  }
  function exactModel(registry, provider, id) {
    return registry.find(provider, id) ?? registry.getAll().find(m =>
      m.provider.toLowerCase() === provider.toLowerCase() && m.id.toLowerCase() === id.toLowerCase());
  }
  function driverCandidates(provider) {
    const current = startupProviders.get(startupDrivers.get(provider));
    return visible.filter(model => model.provider === current)
      .map(model => current === provider ? model : { ...model, provider });
  }
  function resolveLegacyCli(provider, registry) {
    const alias = aliases.get(provider);
    if (!alias && !startupDrivers.has(provider)) return;
    const candidates = alias ? makeProvider(provider, aliasRoutes(alias)).getModels()
      : driverCandidates(provider);
    // Pi resolves from the complete catalog and consults credentials only to break ties.
    // Let Pi apply its own longest-prefix, literal-ID, fuzzy and thinking-suffix rules.
    const catalog = [...(registry?.getAll() ?? []), ...candidates];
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
    // Pi may have picked a fuzzy match under a different spelling of a
    // provider. Look up the original qualified ID before accepting that match.
    const text = cli.model.trim();
    if (!cli.provider && selected?.provider.includes('/') &&
        text.toLowerCase().startsWith(selected.provider.toLowerCase() + '/')) return;
    const slash = text.indexOf('/');
    const name = cli.provider ?? (slash > 0 ? text.slice(0, slash).trim() : undefined);
    const key = name?.toLowerCase();
    if (startupDrivers.has(key) || aliases.has(key)) {
      const requested = cli.provider ? text : text.slice(slash + 1).trim();
      const suffix = requested.match(/:(off|minimal|low|medium|high|xhigh|max)$/);
      const exact = exactModel(registry, name, requested);
      if (exact) return { target: exact };
      if (suffix) {
        const target = exactModel(registry, name, requested.slice(0, suffix.index));
        if (target) return { target, thinkingLevel: suffix[1] };
      }
    }
    // A gateway can advertise the entire CLI reference as its literal model ID. Pi cannot
    // check SSH authentication under the old name because only the driver owns credentials.
    if (cli.provider || !cli.model?.includes('/') || !selected) return;
    const provider = cli.model.split('/')[0].trim().toLowerCase();
    if (selected.provider.toLowerCase() === provider) return;
    const reference = cli.model.trim().toLowerCase();
    const id = selected.id.toLowerCase();
    if (reference !== id && reference.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '') !== id) return;
    const resolved = resolveLegacyCli(provider, registry);
    if (resolved) return { target: exactModel(registry, provider, resolved.model.id) ??
      legacyModel(registry, provider, resolved.model.id), thinkingLevel: resolved.thinkingLevel };
  }
  function aliasRoutes({ profile, prefix }) {
    return new Map(profile.models.map(model => [prefix + model.id, { profile, model }]));
  }
  // The CLI needs independent authenticated providers to detect ambiguous bare IDs.
  // Keep their names stable for copyable diagnostics, private to this Pi installation.
  const cliCatalog = 'ssh-' + createHash('sha256').update(dir).digest('hex').slice(0, 16);
  const models = [];
  const cliPeers = new Map();
  const temporary = [];
  function advertise(provider) {
    pi.registerProvider(provider);
    temporary.push(provider);
  }
  if (cli.model && aliases.size) {
    const explicitProvider = cli.provider?.toLowerCase();
    const reference = cli.model.trim().toLowerCase();
    const rawId = reference.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, '');
    const prefixHint = reference.includes('/') ? reference.split('/')[0].trim() : undefined;
    const namedProvider = explicitProvider ?? prefixHint;
    const namedMatch = !explicitProvider && resolveLegacyCli(prefixHint);
    // Until the public driver is bound, only the catalog itself has SSH auth.
    // A bare model ID must still tie with authenticated matches on other providers.
    for (const model of visible) {
      models.push(model.provider === namedProvider ? model : { ...model, provider: cliCatalog });
    }
    if (startupDrivers.has(namedProvider) &&
        startupProviders.get(startupDrivers.get(namedProvider)) !== namedProvider) {
      for (const model of driverCandidates(namedProvider)) models.push({ ...model, api: cliCatalog });
    }
    for (const [provider, alias] of aliases) {
      const { profile, prefix } = alias;
      const routes = aliasRoutes(alias);
      if (provider === namedProvider) {
        for (const model of makeProvider(provider, routes).getModels()) models.push({ ...model, api: cliCatalog });
      }
      const peerId = cliCatalog + '/' + (prefix ? provider : 'remote-' + profileKey(profile) + '/' + profile.hostname);
      const peerKey = peerId.toLowerCase();
      const qualified = explicitProvider === peerKey || (!explicitProvider && reference.startsWith(peerKey + '/'));
      if (!qualified && (explicitProvider || namedMatch)) continue;
      // Each legacy provider is an independently authenticated candidate for a bare ID.
      // Pi can then report ambiguity before any provider receives the prompt.
      const peer = makeProvider(peerId, routes);
      const matches = peer.getModels().filter(model =>
        qualified || model.id.toLowerCase().includes(rawId) || model.name.toLowerCase().includes(rawId));
      if (!matches.length) continue;
      advertise({ ...peer, getModels: () => matches, filterModels: () => [] });
      cliPeers.set(peerKey, provider);
    }
  }
  if (saved.length) {
    advertise({
      ...makeProvider(cliCatalog, new Map()),
      getModels: () => cli.model ? models : visible,
      filterModels: () => visible,
    });
  }
  function prepareSelection(model, ctx) {
    if (ctx.mode !== 'tui') return;
    const selection = [...registeredProfiles].find(([name]) => belongsTo(model, name));
    turns.prepare(selection?.[1], model?.id);
  }
  async function bindDrivers(ctx, reload) {
    const registry = ctx.modelRegistry;
    for (const provider of temporary) {
      if (registry.getRegisteredNativeProvider(provider.id) === provider) pi.unregisterProvider(provider.id);
    }
    temporary.length = 0;
    for (const driver of startupProviders.keys()) publishDriver(driver);
    // Reload can unregister and re-register the same router. Wait for all
    // providers' availability snapshots before checking the saved selection.
    await registry.refresh({ providers: reload ? undefined : [...drivers.values()], allowNetwork: false });
    refreshScope(ctx);
  }
  function refreshScope(ctx) {
    // Pi cycles the objects it saved before session_start. Keep those entries
    // in sync with the bound driver, including after refresh and rollback.
    for (const item of ctx.scopedModels) {
      if (item.model.api !== 'pi-remote-model-' + item.model.provider) continue;
      const bound = legacyModel(ctx.modelRegistry, item.model.provider, item.model.id);
      if (isRemote(bound)) item.model = bound;
    }
  }
  function resolveStartupModel(registry, selected) {
    if (!selected) return;
    if (selected.provider === cliCatalog) {
      const model = visible.find(m => m.id === selected.id);
      if (model) return legacyModel(registry, model.provider, model.id);
    } else if (cliPeers.has(selected.provider.toLowerCase())) {
      return legacyModel(registry, cliPeers.get(selected.provider.toLowerCase()), selected.id);
    } else if (selected.api === cliCatalog || visible.includes(selected)) {
      // A real provider's exact model has priority regardless of extension load order.
      return exactModel(registry, selected.provider, selected.id) ?? legacyModel(registry, selected.provider, selected.id);
    }
  }
  // Use a non-routing selection while the saved destination is missing. Pi can
  // then distinguish picking the only real model from refreshing its catalog.
  const unavailable = { provider: cliCatalog + '/unavailable', id: 'choose-model' };
  const isUnavailable = model => /^ssh-[a-f0-9]{16}\/unavailable$/.test(model?.provider) &&
    (model.modelId ?? model.model ?? model.id) === unavailable.id;
  let placeholder;
  function clearPlaceholder() {
    if (placeholder && liveRegistry.find(unavailable.provider, unavailable.id) === placeholder)
      pi.unregisterVirtualModel(unavailable.provider, unavailable.id);
    placeholder = undefined;
  }
  async function requireSelection(ctx, level) {
    if (!placeholder) {
      pi.registerVirtualModel({
        ...unavailable, name: 'Choose a model to continue', thinkingLevels,
        route() { throw new Error(missingProvider); },
      });
      placeholder = ctx.modelRegistry.find(unavailable.provider, unavailable.id);
    }
    if (!isUnavailable(ctx.model) && !(await pi.setModel(placeholder))) throw new Error(missingProvider);
    if (level !== undefined) pi.setThinkingLevel(level);
    turns.prepare(undefined);
  }
  function recordedSelection(branch, registry) {
    // Skip temporary selections and their errors, including blocked requests
    // written by older versions. They say nothing about the model that answered.
    let choice, response;
    // A same-ID set_model can repeat a selection without a new marker.
    // Track matching changes across replies and which ones came after the last reply.
    const changes = new Map();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === 'model_change') {
        if (isUnavailable(entry)) {
          if (choice) break;
          continue;
        }
        choice ??= entry;
        if (entry.provider !== choice.provider || entry.modelId !== choice.modelId) break;
        changes.set(entry.id, !response);
      } else if (!response && entry.type === 'message' && entry.message.role === 'assistant') {
        const message = entry.message;
        if (isUnavailable(message) || (message.stopReason === 'error' &&
            message.errorMessage?.startsWith('The saved provider is unavailable. Choose a model in /model'))) continue;
        response = message;
      }
    }
    const saved = choice && branch.findLast(e => e.type === 'custom' && e.customType === selectionEntry &&
      changes.has(e.data?.change) && e.data.provider === choice.provider && e.data.modelId === choice.modelId)?.data;
    // A deliberate switch can change only the transport. Older duplicate
    // model_change entries without a marker still defer to the last reply.
    // Pi can record an aborted reply under a replacement provider before we block dispatch.
    if (saved && (saved.blocked || changes.get(saved.change) || saved.api === 'pi-virtual')) return saved;
    if (!response) return saved ?? choice;
    // A virtual choice survives physical responses. A new virtual registration
    // with the exact identity of the historical SSH reply cannot claim it.
    if (choice && (choice.provider !== response.provider || choice.modelId !== response.model) &&
        (changes.get(choice.id) || registry.find(choice.provider, choice.modelId)?.api === 'pi-virtual')) return choice;
    // Names are local to a Pi installation. The same suffix elsewhere may
    // describe an unrelated peer, even when the API and model ID match.
    if (saved && saved.provider === response.provider && saved.modelId === response.model &&
        saved.api === response.api) return saved;
    return { provider: response.provider, modelId: response.model, api: response.api };
  }
  function availableNative(registry, model) {
    // A virtual router can forward the conversation to SSH.
    return model && model.api !== 'pi-virtual' && !isRemote(model) && registry.hasConfiguredAuth(model);
  }
  function reloadSelection(branch, current) {
    const snapshot = branch.findLastIndex(e => e.type === 'custom' && e.customType === reloadEntry);
    if (snapshot < 0) return;
    // RPC can change the model or thinking level while extensions are binding.
    // Even a same-ID switch writes model_change, though Pi skips model_select.
    const updates = branch.slice(snapshot + 1);
    const change = updates.findLast(e => e.type === 'model_change');
    if (current && change?.provider === current.provider && change.modelId === current.id)
      return { model: modelIdentity(current), level: pi.getThinkingLevel() };
    const saved = branch[snapshot].data;
    const thinking = updates.findLast(e => e.type === 'thinking_level_change');
    return thinking ? { ...saved, level: thinking.thinkingLevel } : saved;
  }
  function savedSelection(ctx, branch, hasHistory, reload) {
    const registry = ctx.modelRegistry;
    const projection = hasHistory || reload ? ctx.sessionManager.buildSessionProjection() : undefined;
    const active = reload && reloadSelection(branch, ctx.model);
    const selection = active?.model ?? (projection && recordedSelection(branch, registry));
    if (selection) {
      const { provider, modelId, api } = selection;
      const level = active?.level ?? projection.thinkingLevel;
      if (selection.blocked) return { blocked: true, level };
      const remote = selection.peer ? modelOnPeer(selection.peer, selection.remoteId)
        : legacyModel(registry, provider, modelId);
      const exact = exactModel(registry, provider, modelId);
      if (api === 'pi-remote-model-' + provider) {
        if (isRemote(remote) && registry.hasConfiguredAuth(remote)) return { target: remote, level };
        return { blocked: true, level };
      }
      // A router can enforce policy on each request. Its last physical
      // destination is not a substitute when the router is no longer present.
      if (api === 'pi-virtual') {
        if (exact?.api === api && registry.hasConfiguredAuth(exact)) return { target: exact, level };
        return { blocked: true, level };
      }
      if (api && !api.startsWith('pi-remote-model-')) {
        if (availableNative(registry, exact)) return { target: exact, level };
        // Respect Pi's native fallback. Never let an implicit SSH default
        // receive a native conversation, even when the old ID has disappeared.
        return { missingNative: true, level };
      }
      const target = exact ?? remote;
      if (target && registry.hasConfiguredAuth(target)) return { target, level };
      // A legacy model_change without a response has no transport information.
      // A missing destination is not permission to send the branch over SSH.
      if (!api) return { missingNative: true, level };
    }
    if (reload) return;
    const { defaultProvider, defaultModel, modelThinkingLevels } = pi.getSettings();
    if (!defaultProvider || !defaultModel) return;
    const remote = legacyModel(registry, defaultProvider, defaultModel);
    if (!remote) return;
    const target = exactModel(registry, defaultProvider, defaultModel) ?? remote;
    if (!registry.hasConfiguredAuth(target)) return;
    const scoped = ctx.scopedModels.find(item => item.model.provider === target.provider && item.model.id === target.id);
    if (!hasHistory && ctx.scopedModels.length && !scoped) return;
    const level = hasHistory ? projection.thinkingLevel
      : scoped?.thinkingLevel ?? modelThinkingLevels?.[target.provider + '/' + target.id] ??
        modelThinkingLevels?.[defaultProvider + '/' + defaultModel];
    return { target, level };
  }
  function modelOnPeer(key, id) {
    const connection = names.get(key);
    const profile = registeredProfiles.get(connection);
    if (profile && profileKey(profile) === key)
      return liveRegistry.find(drivers.get(profile.driver), id + ' ' + connection);
  }
  function modelIdentity(model) {
    const identity = { provider: model.provider, modelId: model.id, api: model.api };
    for (const [name, profile] of registeredProfiles) {
      if (!belongsTo(model, name)) continue;
      return { ...identity, peer: profileKey(profile), remoteId: model.id.slice(0, -name.length - 1) };
    }
    return identity;
  }
  function rememberSelection(model, persist = false) {
    intended = undefined;
    if (!sessionManager || !model || isUnavailable(model)) return;
    const remote = isRemote(model);
    if (!remote && !persist) return;
    const branch = sessionManager.getBranch();
    const change = branch.findLast(e => e.type === 'model_change');
    if (remote) intended = { model: modelIdentity(model), change: change?.id };
    if (!persist || change?.provider !== model.provider || change.modelId !== model.id) return;
    if (branch.findLast(e => e.type === 'custom' && e.customType === selectionEntry)?.data?.change === change.id) return;
    pi.appendEntry(selectionEntry, { change: change.id, ...(intended?.model ?? modelIdentity(model)) });
  }
  function stillSelected(selection) {
    return selection.change === sessionManager.getBranch().findLast(e => e.type === 'model_change')?.id;
  }
  // A same-ID change carries no transport. If the provider also changed
  // between observations, neither destination can safely inherit the branch.
  function unresolvedSwitch() {
    if (!intended || intended.displaced || ownsProvider(intended.model.provider)) return;
    const change = sessionManager.getBranch().findLast(e => e.type === 'model_change');
    if (change?.id === intended.change) {
      intended.displaced = true;
      return;
    }
    if (change?.provider !== intended.model.provider || change.modelId !== intended.model.modelId) return;
    const blocked = { provider: change.provider, modelId: change.modelId, change: change.id, blocked: true };
    pi.appendEntry(selectionEntry, blocked);
    return blocked;
  }
  // Pi can process RPC input while an earlier extension's session_start
  // handler is running. Install the gate before any startup handlers run.
  let ready = Promise.withResolvers();
  let rebinding;
  async function reconcileDrivers(ctx) {
    while (!ready.settled) await ready.promise;
    // An RPC prompt can arrive during resources_discover, after the new
    // provider is published but before the active selection is restored.
    while (rebinding) await rebinding;
    // Pi records a same-ID set_model without emitting model_select. Remember
    // the new branch entry while the model still belongs to our provider.
    if (intended && isRemote(ctx.model) && !stillSelected(intended)) rememberSelection(ctx.model, true);
    const lost = [...drivers].filter(([, provider]) => !ownsProvider(provider));
    if (!lost.length) return;
    rebinding = rebindDrivers(ctx, lost);
    try {
      await rebinding;
    } finally {
      rebinding = undefined;
    }
  }
  async function rebindDrivers(ctx, lost) {
    const previous = intended;
    const blocked = unresolvedSwitch();
    const providers = lost.map(([driver]) => publishDriver(driver));
    await ctx.modelRegistry.refresh({ providers, allowNetwork: false });
    refreshScope(ctx);
    // Provider registration can silently replace Pi's active model. An explicit
    // setModel, including a same-ID selection, writes a branch entry instead.
    if (blocked && previous === intended) {
      await requireSelection(ctx, pi.getThinkingLevel());
    } else if (previous && lost.some(([, id]) => id === previous.model.provider) && stillSelected(previous)) {
      const level = pi.getThinkingLevel();
      const target = modelOnPeer(previous.model.peer, previous.model.remoteId);
      if (!isRemote(target) || !(await pi.setModel(target))) await requireSelection(ctx, level);
      else pi.setThinkingLevel(level);
    }
    rememberSelection(ctx.model, Boolean(previous));
  }
  pi.on('session_start', async (event, ctx) => {
    const gate = ready.settled ? (ready = Promise.withResolvers()) : ready;
    try {
      await startSession(event, ctx);
    } finally {
      gate.settled = true;
      gate.resolve();
    }
  });
  async function startSession(event, ctx) {
    sessionManager = ctx.sessionManager;
    liveRegistry = ctx.modelRegistry;
    turns.workspaceCwd = ctx.cwd;
    const selected = ctx.model;
    const initialLevel = pi.getThinkingLevel();
    const reload = event.reason === 'reload';
    if (saved.length || reload) await bindDrivers(ctx, reload);
    const branch = ctx.sessionManager.getBranch();
    const hasHistory = branch.some(e => e.type === 'message');
    const explicit = event.reason === 'startup' && cli.model;
    const restored = !explicit ? savedSelection(ctx, branch, hasHistory, reload) : undefined;
    const startup = resolveStartupModel(ctx.modelRegistry, selected);
    const fallback = startup ?? ctx.model;
    if (restored?.blocked || (restored?.missingNative && !availableNative(ctx.modelRegistry, fallback))) {
      await requireSelection(ctx, restored.level);
    } else if (reload && !restored?.target && !isUnavailable(ctx.model)) {
      const current = ctx.model;
      if (isRemote(current)) {
        const registered = ctx.modelRegistry.find(current.provider, current.id);
        if (registered && current !== registered) await updateActiveModel(registered, ctx);
      }
    } else if (saved.length || restored?.target || (explicit && hasHistory)) {
      const named = explicit ? qualifiedLegacySelection(ctx.modelRegistry, selected) : undefined;
      const target = restored?.target ?? named?.target ?? startup ?? (explicit && hasHistory ? selected : undefined);
      // The temporary catalog's clamped default is not a user preference. Let Pi
      // choose the canonical model's settings unless a more specific choice exists.
      let level = (event.reason === 'startup' ? cli.thinking : undefined) ?? named?.thinkingLevel ?? restored?.level;
      if (event.reason === 'startup' && (cliThinking || (explicit && hasHistory))) level ??= initialLevel;
      if (target) {
        if (!explicit && !hasHistory) {
          level ??= ctx.scopedModels.find(item => item.model.provider === target.provider &&
            item.model.id === target.id)?.thinkingLevel;
        }
        const current = ctx.model;
        const same = current?.provider === target.provider && current.id === target.id && current.api === target.api;
        const recorded = explicit && hasHistory && recordedSelection(branch, ctx.modelRegistry);
        const override = recorded && (recorded.blocked || recorded.provider !== target.provider || recorded.modelId !== target.id ||
          (recorded.api && recorded.api !== target.api) ||
          (recorded.peer && recorded.peer !== modelIdentity(target).peer));
        if ((!same || override) && !(await pi.setModel(target)))
          throw new Error('Could not select ' + target.provider + '/' + target.id);
        if (explicit && selected && isRemote(target) && !hasHistory) {
          const levels = pi.getSettings().modelThinkingLevels;
          const alias = cliPeers.get(selected.provider.toLowerCase()) ?? selected.provider;
          level ??= levels?.[target.provider + '/' + target.id] ?? levels?.[alias + '/' + selected.id];
        }
        if (level !== undefined) pi.setThinkingLevel(level);
      }
      if (!level && isRemote(ctx.model) && !hasHistory)
        useRemoteDefault(ctx.model, ctx);
    }
    if (!isUnavailable(ctx.model)) clearPlaceholder();
    rememberSelection(ctx.model, reload || explicit || isRemote(ctx.model) || ctx.model?.api === 'pi-virtual');
    prepareSelection(ctx.model, ctx);
    if (invalid.length) {
      ctx.ui.notify(
        'Skipped invalid remote connections: ' + invalid.join(', ') + '. Open /remote-model to manage them.',
        'warning',
      );
      invalid.length = 0;
    }
    if (ctx.hasUI && !profilesIn(dir).length)
      ctx.ui.setStatus('remote-model', 'Remote models: /remote-model to connect');
  }
  pi.on('resources_discover', (_event, ctx) => reconcileDrivers(ctx));
  // Pi reads the active model after turn_start for both initial requests and
  // tool continuations. Other extensions can register providers in between.
  pi.on('turn_start', (_event, ctx) => reconcileDrivers(ctx));
  pi.on('message_end', ({ message }, ctx) => {
    if (message.role === 'user') return reconcileDrivers(ctx);
  });
  pi.on('context_with_system', (_event, ctx) => {
    // Pi has already chosen a provider for this request. If a later callback
    // displaced it, withhold the transcript and rebind at agent_end for retry.
    if (!intended || ownsProvider(intended.model.provider)) return;
    ctx.abort();
    ctx.ui.notify('The SSH provider changed during the request. Retry the prompt.', 'error');
    return { messages: [{ role: 'system', content: '', timestamp: 0 }] };
  });
  pi.on('input', async (_event, ctx) => {
    await reconcileDrivers(ctx);
    if (!ctx.hasUI || !isUnavailable(ctx.model)) return;
    ctx.ui.notify(missingProvider, 'error');
    return { action: 'handled' };
  });
  pi.on('model_select', ({ model, previousModel, source }, ctx) => {
    if (!isUnavailable(model)) clearPlaceholder();
    rememberSelection(model, source !== 'restore');
    prepareSelection(model, ctx);
    if (
      source !== 'restore' &&
      (model.id !== previousModel?.id || model.provider !== previousModel?.provider)
    )
      useRemoteDefault(model, ctx);
  });
  pi.on('agent_settled', () => {
    // Observe replacements made by later agent_end handlers before an idle
    // user explicitly selects the new provider under the same ID.
    if (intended && !ownsProvider(intended.model.provider) && stillSelected(intended)) intended.displaced = true;
  });
  pi.on('session_shutdown', (event, ctx) => {
    clearProgress(ctx);
    const idle = turns.idle;
    try {
      // A same-ID switch to a replacement provider can be the last RPC
      // command. Record it even if no further input triggers reconciliation.
      const blocked = unresolvedSwitch();
      if (!blocked && intended && !ownsProvider(intended.model.provider) && !stillSelected(intended))
        rememberSelection(ctx.model, true);
      // Reload keeps the live selection, which may differ from both the last
      // response and the original CLI flags. Capture it before Pi rebinds APIs.
      if (event.reason === 'reload') {
        // A reload command can run immediately after another extension
        // replaces the provider, before the next input or turn_start.
        const model = intended && stillSelected(intended) ? intended.model
          : ctx.model && !isUnavailable(ctx.model) ? modelIdentity(ctx.model) : undefined;
        pi.appendEntry(reloadEntry, { model: blocked ?? model, level: pi.getThinkingLevel() });
      }
      if (idle?.connection.forkSource && ctx.sessionManager.getSessionFile() &&
          idle.sessionId === ctx.sessionManager.getSessionId()) {
        // Only publish a source once we stop extending it. Resumed or parallel Pi sessions fork it.
        pi.appendEntry(checkpointEntry, { source: idle.connection.forkSource, scope: idle.scope, history: idle.history });
      }
    } finally {
      intended = undefined;
      turns.closeAll();
      clearPlaceholder();
      // Reload reuses Pi's registry. Leave any replacement registered by another extension intact.
      if (event.reason === 'reload') {
        for (const [id, provider] of published) {
          if (ctx.modelRegistry.getRegisteredNativeProvider(id) === provider) pi.unregisterProvider(id);
        }
      }
    }
  });
  pi.on('agent_end', async (_event, ctx) => {
    clearProgress(ctx);
    turns.closeAll(true);
    // A preceding agent_end handler may have replaced the active provider.
    // Rebind it before a usage update republishes the same catalog.
    await reconcileDrivers(ctx);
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
      try {
        await applyCatalog(ctx, { ...profile, models }, revisions.get(key + '.json'));
      } catch {
        // Ignore transient profile lock or concurrent provider changes during background persistence.
      }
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
    turns.detachInterrupt(event.toolCallId);
  });
  pi.on('tool_result', (event) => {
    turns.detachInterrupt(event.toolCallId);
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
