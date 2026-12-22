import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getAgentDir, ModelRuntime, parseArgs, resolveCliModel } from '@earendil-works/pi-coding-agent';
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { registerCommands } from './lib/commands.js';
import { loginRemote } from './lib/connection.js';
import { getDriver } from './lib/drivers/index.js';
import {
  API_PREFIX,
  CHECKPOINT_ENTRY,
  MISSING_PROVIDER,
  RELOAD_ENTRY,
  SELECTION_ENTRY,
  THINKING_LEVELS,
  THINKING_SUFFIX,
  TOOL_ID_PREFIX,
  apiFor,
} from './lib/constants.js';
import {
  connectionName,
  driverName,
  hasProfileFiles,
  profileKey,
  profilesIn,
  readProfile,
  saveProfile,
  withNameDb,
} from './lib/profiles.js';
import { RemoteTurns } from './lib/turn.js';
import { createProgressTracker } from './lib/ui-progress.js';

function thinkingMap(selector) {
  if (!selector) return;
  const map = Object.fromEntries(THINKING_LEVELS.map((level) => [level, null]));
  for (const { value, name } of selector.options) {
    for (const label of [value, name]) {
      const normalized = label?.toLowerCase().replace(/[ _-]+/g, '');
      const level =
        normalized === 'none' ? 'off' : ['extra', 'extrahigh'].includes(normalized) ? 'xhigh' : normalized;
      if (THINKING_LEVELS.includes(level)) {
        map[level] ??= value;
        break;
      }
    }
  }
  return Object.values(map).some((value) => value !== null) ? map : undefined;
}

export default async function remoteModel(pi) {
  const dir = join(getAgentDir(), 'remote-model', 'peers');
  const turns = new RemoteTurns();
  const { clearProgress } = createProgressTracker(pi);
  const registeredProfiles = new Map();
  const names = new Map();
  const invalid = [];
  const saved = profilesIn(dir, (name) => invalid.push(name));
  const drivers = new Map();
  const published = new Map();
  const aliases = new Map();
  let sessionManager, liveRegistry, intended, activeUi;
  let branchCache;
  let sessionActive = false;
  let sessionGen = 0;

  function currentBranch() {
    if (!sessionManager) return [];
    const leafId = typeof sessionManager.getLeafId === 'function' ? sessionManager.getLeafId() : undefined;
    if (leafId !== undefined && branchCache?.manager === sessionManager && branchCache.leafId === leafId) {
      return branchCache.branch;
    }
    const branch = sessionManager.getBranch();
    if (leafId !== undefined) branchCache = { manager: sessionManager, leafId, branch };
    return branch;
  }

  const cli = parseArgs(process.argv.slice(2));
  const cliThinking =
    cli.thinking || process.argv.some((arg) => arg.startsWith('--thinking=')) || THINKING_SUFFIX.test(cli.model ?? '');

  function connectionId(p, registry, db) {
    const key = profileKey(p);
    if (!names.has(key))
      names.set(
        key,
        connectionName(dir, p, (id) => Boolean(registry.getProvider(id)), db),
      );
    return names.get(key);
  }

  function availableDriverName(driver, registry, previousNames, db) {
    // Pi resolves provider names case-insensitively. An empty models.json override
    // alone doesn't claim a provider, so count actual models and registrations.
    const models = registry.getAll?.() ?? registry.getModels();
    const reserved = new Set(
      [...getBuiltinProviders(), ...registry.getRegisteredProviderIds(), ...models.map((m) => m.provider)].map((id) =>
        id.toLowerCase(),
      ),
    );
    return driverName(dir, driver, (id) => reserved.has(id), previousNames, db);
  }

  function ownsProvider(id) {
    return published.has(id) && liveRegistry.getRegisteredNativeProvider(id) === published.get(id);
  }

  function isRemote(model) {
    return model && model.api === apiFor(model.provider) && ownsProvider(model.provider);
  }

  function belongsTo(model, connection) {
    const profile = registeredProfiles.get(connection);
    return profile && isRemote(model) && model.provider === drivers.get(profile.driver) && model.id.endsWith(' ' + connection);
  }

  function findRoute(model) {
    if (!model) return;
    for (const [connection, profile] of registeredProfiles) {
      if (!belongsTo(model, connection)) continue;
      const remoteModel = profile.models.find((item) => item.id + ' ' + connection === model.id);
      return { connection, profile, model: remoteModel };
    }
  }

  function hostKeyConfirmer(host) {
    if (!activeUi || typeof activeUi.confirm !== 'function') return undefined;
    return async (prompt, dialogSignal) => {
      const ui = activeUi;
      if (!ui || typeof ui.confirm !== 'function') return false;
      ui.setStatus?.('remote-model', 'Confirm SSH host key for ' + host + '…');
      try {
        return Boolean(await ui.confirm('Trust SSH host key?', prompt, { signal: dialogSignal }));
      } finally {
        if (activeUi === ui) ui.setStatus?.('remote-model', undefined);
      }
    };
  }

  function makeProvider(provider, routes) {
    const api = apiFor(provider);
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
      const getCheckpoint = () =>
        currentBranch().findLast((entry) => entry.type === 'custom' && entry.customType === CHECKPOINT_ENTRY)?.data;
      return turns.stream(route.profile, route.model.id, model, context, options, getCheckpoint, {
        confirmHostKey: hostKeyConfirmer(route.profile.host),
      });
    };
    const peers = new Map([...routes.values()].map(({ profile }) => [profileKey(profile), profile]));
    const auth = {
      name: 'SSH',
      resolve: async () => {
        // Pi checks auth before appending a same-ID set_model, which emits no
        // model_select. If SSH still owns the name afterward, the choice is clear.
        const selection = intended;
        if (selection?.model.provider === provider)
          setImmediate(() => {
            if (intended !== selection || !ownsProvider(provider)) return;
            const change = currentBranch().findLast((e) => e.type === 'model_change');
            if (change?.provider === provider && change.modelId === selection.model.modelId)
              selection.change = change.id;
          });
        return { auth: { apiKey: 'ssh-agent' }, source: 'SSH' };
      },
    };
    if (getDriver(peers.values().next().value?.driver)?.auth)
      auth.login = async (interaction) => {
        let profile = peers.values().next().value;
        if (peers.size > 1) {
          const id = await interaction.prompt({
            type: 'select',
            message: 'Sign in on which SSH connection?',
            options: [...peers].map(([id, p]) => ({ id, label: names.get(id), description: p.host })),
          });
          profile = peers.get(id);
        }
        if (!profile) throw new Error('Sign-in cancelled.');
        await loginRemote(profile, {
          ...interaction,
          confirmHostKey: hostKeyConfirmer(profile.host),
        });
        turns.signedIn(profile);
        // Pi persists one provider credential. The actual remote auth tokens belong to the selected peer.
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

  function publishDriver(driver, db) {
    let provider = drivers.get(driver);
    const previous = provider;
    const routes = driverRoutes(driver);
    if (provider && !ownsProvider(provider)) {
      published.delete(provider);
      drivers.delete(driver);
      provider = undefined;
    }
    if (routes.size) {
      provider ??= availableDriverName(driver, liveRegistry, undefined, db);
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
      provider = undefined;
    }
    return provider;
  }

  function useRemoteDefault(model, ctx) {
    if (!model?.reasoning || cliThinking) return;
    const settings = pi.getSettings();
    if (settings.defaultThinkingLevel || settings.modelThinkingLevels?.[model.provider + '/' + model.id]) return;
    if (
      ctx.scopedModels.some(
        (item) => item.thinkingLevel && item.model.id === model.id && item.model.provider === model.provider,
      )
    )
      return;
    const entry = findRoute(model)?.model;
    const current = entry?.thinking?.current;
    const level = THINKING_LEVELS.find((key) => current !== undefined && model.thinkingLevelMap?.[key] === current);
    if (level) pi.setThinkingLevel(level);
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
    turns.retireProfiles((peer) => profileKey(peer) === key);
    registeredProfiles.delete(connection);
    names.delete(key);
    return publishDriver(profile.driver);
  }

  async function switchBeforeRemoval(ctx, connection) {
    if (!belongsTo(ctx.model, connection)) return true;
    const choices = ctx.modelRegistry.getAvailable().filter((model) => !belongsTo(model, connection));
    if (!choices.length) {
      ctx.ui.notify('This connection is in use. Configure another model before removing it.', 'warning');
      return false;
    }
    const choiceNames = choices.map((model) => model.provider + '/' + model.id);
    const selected = await ctx.ui.select('Switch models to remove this connection', choiceNames);
    if (!selected) return false;
    if (!(await pi.setModel(choices[choiceNames.indexOf(selected)]))) throw new Error('Could not switch models.');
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
    const remainingProvider = unregister(connection);
    if (remainingProvider) {
      await ctx.modelRegistry.refresh({ providers: [remainingProvider], allowNetwork: false });
    }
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
      const restoredProvider = previous ? register(previous, connection) : unregister(connection);
      if (restoredProvider) {
        await ctx.modelRegistry.refresh({ providers: [restoredProvider], allowNetwork: false });
      }
      if (previous && belongsTo(active, connection) && ctx.model !== active) {
        const restoredModel = (restoredProvider && ctx.modelRegistry.find(restoredProvider, active.id)) || active;
        if (!(await pi.setModel(restoredModel)))
          throw new Error(error.message + ' Could not restore the previous model.');
        pi.setThinkingLevel(previousLevel);
      }
      throw error;
    } finally {
      refreshScope(ctx);
    }
    return replacement ? 'replaced' : true;
  }

  async function selectRemoteModel(ctx, profile) {
    const key = profileKey(profile);
    const connection = names.get(key);
    const provider = drivers.get(profile.driver);
    if (!connection || !provider || !ownsProvider(provider)) return { selected: false, available: false };
    const entries = [];
    for (const item of profile.models) {
      const registered = ctx.modelRegistry.find(provider, item.id + ' ' + connection);
      if (isRemote(registered)) entries.push({ item, registered });
    }
    if (!entries.length) return { selected: false, available: false };
    const labels = [];
    const used = new Set();
    for (const { item, registered } of entries) {
      const base =
        item.name && item.name.toLowerCase() !== item.id.toLowerCase()
          ? item.name + ' (' + item.id + ')'
          : item.id;
      const current =
        ctx.model?.provider === registered.provider &&
        ctx.model?.id === registered.id &&
        ctx.model?.api === registered.api;
      let label = current ? base + ' (current)' : base;
      if (used.has(label)) {
        const fallback = item.id + (current ? ' (current)' : '');
        label = fallback;
        let suffix = 2;
        while (used.has(label)) label = fallback + ' [' + suffix++ + ']';
      }
      used.add(label);
      labels.push(label);
    }
    const picked = await ctx.ui.select('Select model · ' + connection, labels);
    if (picked === undefined) return { selected: false, available: true };
    if (!ownsProvider(provider)) throw new Error('The remote provider changed while selecting a model.');
    const chosenId = entries[labels.indexOf(picked)].registered.id;
    const chosen = ctx.modelRegistry.find(provider, chosenId);
    if (!isRemote(chosen)) throw new Error('The selected remote model is no longer available.');
    const same =
      ctx.model?.provider === chosen.provider &&
      ctx.model?.id === chosen.id &&
      ctx.model?.api === chosen.api;
    if (!same && !(await pi.setModel(chosen))) throw new Error('Could not select the remote model.');
    ctx.ui.notify(
      (same ? 'Using ' : 'Selected ') + chosen.provider + '/' + chosen.id + '.' + pickerHint(ctx),
      'info',
    );
    return { selected: true, available: true };
  }

  // Scope startupRegistry inside a helper so V8 can GC the throwaway ModelRuntime after load.
  const startupDrivers = new Map();
  const startupProviders = new Map();
  const visible = [];
  if (saved.length) {
    const startupRegistry = await ModelRuntime.create({ refreshOnCreate: false });
    withNameDb(dir, (db) => {
      for (const p of saved) registeredProfiles.set(connectionId(p, startupRegistry, db), p);
      // Other extensions are still loading. Advertise the cached catalog for CLI lookup
      // and scopes, but wait for the live registry before claiming a driver name.
      for (const driver of new Set(saved.map((p) => p.driver))) {
        const previousNames = new Set();
        const provider = availableDriverName(driver, startupRegistry, previousNames, db);
        // Databases from before alias tracking only contain the latest allocation.
        if (!registeredProfiles.has(driver)) startupDrivers.set(driver, driver);
        for (const name of previousNames) startupDrivers.set(name, driver);
        startupDrivers.set(provider, driver);
        startupProviders.set(driver, provider);
        const routes = driverRoutes(driver);
        startupRegistry.registerNativeProvider(makeProvider(provider, routes));
        visible.push(...startupRegistry.getModels(provider).filter((model) => routes.has(model.id)));
      }
    });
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
    return (
      registry.find(provider, id) ??
      registry.getAll().find((m) => m.provider.toLowerCase() === provider.toLowerCase() && m.id.toLowerCase() === id.toLowerCase())
    );
  }

  function driverCandidates(provider) {
    const current = startupProviders.get(startupDrivers.get(provider));
    return visible
      .filter((model) => model.provider === current)
      .map((model) => (current === provider ? model : { ...model, provider }));
  }

  function aliasRoutes({ profile, prefix }) {
    return new Map(profile.models.map((model) => [prefix + model.id, { profile, model }]));
  }

  function resolveLegacyCli(provider, registry) {
    const alias = aliases.get(provider);
    if (!alias && !startupDrivers.has(provider)) return;
    const candidates = alias ? makeProvider(provider, aliasRoutes(alias)).getModels() : driverCandidates(provider);
    // Pi resolves from the complete catalog and consults credentials only to break ties.
    // Let Pi apply its own longest-prefix, literal-ID, fuzzy and thinking-suffix rules.
    const catalog = [...(registry?.getAll() ?? []), ...candidates];
    const result = resolveCliModel({
      modelRuntime: {
        getModels: () => catalog,
        hasConfiguredAuth: (id) => id === provider || Boolean(registry?.hasConfiguredAuth({ provider: id })),
      },
      cliProvider: registry ? cli.provider : provider,
      cliModel: cli.model,
      cliThinking: cli.thinking,
      inlineApiKey: cli.apiKey,
    });
    if (result.model?.provider === provider && !result.warning) return result;
  }

  function qualifiedLegacySelection(registry, selected) {
    // Pi may have picked a fuzzy match under a different spelling of a
    // provider. Look up the original qualified ID before accepting that match.
    const text = cli.model.trim();
    if (!cli.provider && selected?.provider.includes('/') && text.toLowerCase().startsWith(selected.provider.toLowerCase() + '/'))
      return;
    const slash = text.indexOf('/');
    const name = cli.provider ?? (slash > 0 ? text.slice(0, slash).trim() : undefined);
    const key = name?.toLowerCase();
    if (startupDrivers.has(key) || aliases.has(key)) {
      const requested = cli.provider ? text : text.slice(slash + 1).trim();
      const suffix = requested.match(THINKING_SUFFIX);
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
    if (reference !== id && reference.replace(THINKING_SUFFIX, '') !== id) return;
    const resolved = resolveLegacyCli(provider, registry);
    if (resolved)
      return {
        target: exactModel(registry, provider, resolved.model.id) ?? legacyModel(registry, provider, resolved.model.id),
        thinkingLevel: resolved.thinkingLevel,
      };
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
    const rawId = reference.replace(THINKING_SUFFIX, '');
    const prefixHint = reference.includes('/') ? reference.split('/')[0].trim() : undefined;
    const namedProvider = explicitProvider ?? prefixHint;
    const namedMatch = !explicitProvider && resolveLegacyCli(prefixHint);
    // Until the public driver is bound, only the catalog itself has SSH auth.
    // A bare model ID must still tie with authenticated matches on other providers.
    for (const model of visible) {
      models.push(model.provider === namedProvider ? model : { ...model, provider: cliCatalog });
    }
    if (startupDrivers.has(namedProvider) && startupProviders.get(startupDrivers.get(namedProvider)) !== namedProvider) {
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
      const matches = peer
        .getModels()
        .filter((model) => qualified || model.id.toLowerCase().includes(rawId) || model.name.toLowerCase().includes(rawId));
      if (!matches.length) continue;
      advertise({ ...peer, getModels: () => matches, filterModels: () => [] });
      cliPeers.set(peerKey, provider);
    }
  }
  if (saved.length) {
    advertise({
      ...makeProvider(cliCatalog, new Map()),
      getModels: () => (cli.model ? models : visible),
      filterModels: () => visible,
    });
  }

  function prepareSelection(model, ctx) {
    if (ctx.mode !== 'tui') return;
    turns.prepare(findRoute(model)?.profile, model?.id);
  }

  async function bindDrivers(ctx, reload) {
    const registry = ctx.modelRegistry;
    for (const provider of temporary) {
      if (registry.getRegisteredNativeProvider(provider.id) === provider) pi.unregisterProvider(provider.id);
    }
    temporary.length = 0;
    const driversToBind = new Set([
      ...startupProviders.keys(),
      ...drivers.keys(),
      ...[...registeredProfiles.values()].map((p) => p.driver),
    ]);
    if (driversToBind.size) {
      withNameDb(dir, (db) => {
        for (const driver of driversToBind) publishDriver(driver, db);
      });
    }
    // Reload can unregister and re-register the same router. Wait for all
    // providers' availability snapshots before checking the saved selection.
    await registry.refresh({ providers: reload ? undefined : [...drivers.values()], allowNetwork: false });
    refreshScope(ctx);
  }

  function refreshScope(ctx) {
    // Pi cycles the objects it saved before session_start. Keep those entries
    // in sync with the bound driver, including after refresh and rollback.
    for (const item of ctx.scopedModels) {
      if (item.model.api !== apiFor(item.model.provider)) continue;
      const bound = legacyModel(ctx.modelRegistry, item.model.provider, item.model.id);
      if (isRemote(bound)) item.model = bound;
    }
  }

  function resolveStartupModel(registry, selected) {
    if (!selected) return;
    if (selected.provider === cliCatalog) {
      const model = visible.find((m) => m.id === selected.id);
      if (model) return legacyModel(registry, model.provider, model.id);
    } else if (cliPeers.has(selected.provider.toLowerCase())) {
      return legacyModel(registry, cliPeers.get(selected.provider.toLowerCase()), selected.id);
    } else if (selected.api === cliCatalog || visible.includes(selected)) {
      // A real provider's exact model has priority over a retired remote alias.
      return exactModel(registry, selected.provider, selected.id) ?? legacyModel(registry, selected.provider, selected.id);
    }
  }

  const unavailable = { provider: cliCatalog + '/unavailable', id: 'choose-model' };
  const isUnavailable = (model) =>
    /^ssh-[a-f0-9]{16}\/unavailable$/.test(model?.provider) && (model.modelId ?? model.model ?? model.id) === unavailable.id;
  let placeholder;
  function clearPlaceholder() {
    if (placeholder && liveRegistry?.find(unavailable.provider, unavailable.id) === placeholder)
      pi.unregisterVirtualModel(unavailable.provider, unavailable.id);
    placeholder = undefined;
  }

  async function requireSelection(ctx, level) {
    if (!placeholder) {
      pi.registerVirtualModel({
        ...unavailable,
        name: 'Choose a model to continue',
        thinkingLevels: THINKING_LEVELS,
        route() {
          throw new Error(MISSING_PROVIDER);
        },
      });
      placeholder = ctx.modelRegistry.find(unavailable.provider, unavailable.id);
    }
    if (!isUnavailable(ctx.model) && !(await pi.setModel(placeholder))) throw new Error(MISSING_PROVIDER);
    if (level !== undefined) pi.setThinkingLevel(level);
    turns.prepare(undefined);
  }

  const missingProviderPrefix = MISSING_PROVIDER.slice(0, MISSING_PROVIDER.indexOf(' or pass'));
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
        if (
          isUnavailable(message) ||
          (message.stopReason === 'error' && message.errorMessage?.startsWith(missingProviderPrefix))
        )
          continue;
        response = message;
      }
    }
    const savedChoice =
      choice &&
      branch.findLast(
        (e) =>
          e.type === 'custom' &&
          e.customType === SELECTION_ENTRY &&
          changes.has(e.data?.change) &&
          e.data.provider === choice.provider &&
          e.data.modelId === choice.modelId,
      )?.data;
    // A deliberate switch can change only the transport. Older duplicate
    // model_change entries without a marker still defer to the last reply.
    // Pi can record an aborted reply under a replacement provider before we block dispatch.
    if (savedChoice && (savedChoice.blocked || changes.get(savedChoice.change) || savedChoice.api === 'pi-virtual'))
      return savedChoice;
    if (!response) return savedChoice ?? choice;
    // A virtual choice survives physical responses. A new virtual registration
    // with the exact identity of the historical SSH reply cannot claim it.
    if (
      choice &&
      (choice.provider !== response.provider || choice.modelId !== response.model) &&
      (changes.get(choice.id) || registry.find(choice.provider, choice.modelId)?.api === 'pi-virtual')
    )
      return choice;
    // Names are local to a Pi installation. The same suffix elsewhere may
    // describe an unrelated peer, even when the API and model ID match.
    if (
      savedChoice &&
      savedChoice.provider === response.provider &&
      savedChoice.modelId === response.model &&
      savedChoice.api === response.api
    )
      return savedChoice;
    return { provider: response.provider, modelId: response.model, api: response.api };
  }

  function availableNative(registry, model) {
    // A virtual router can forward the conversation to SSH.
    return model && model.api !== 'pi-virtual' && !isRemote(model) && registry.hasConfiguredAuth(model);
  }

  function reloadSelection(branch, current) {
    const snapshot = branch.findLastIndex((e) => e.type === 'custom' && e.customType === RELOAD_ENTRY);
    if (snapshot < 0) return;
    // RPC can change the model or thinking level while extensions are binding.
    // Even a same-ID switch writes model_change, though Pi skips model_select.
    const updates = branch.slice(snapshot + 1);
    const change = updates.findLast((e) => e.type === 'model_change');
    if (current && change?.provider === current.provider && change.modelId === current.id)
      return { model: modelIdentity(current), level: pi.getThinkingLevel() };
    const savedReload = branch[snapshot].data;
    const thinking = updates.findLast((e) => e.type === 'thinking_level_change');
    return thinking ? { ...savedReload, level: thinking.thinkingLevel } : savedReload;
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
      const remote = selection.peer ? modelOnPeer(selection.peer, selection.remoteId) : legacyModel(registry, provider, modelId);
      const exact = exactModel(registry, provider, modelId);
      if (api === apiFor(provider)) {
        if (isRemote(remote) && registry.hasConfiguredAuth(remote)) return { target: remote, level };
        return { blocked: true, level };
      }
      // A router can enforce policy on each request. Its last physical
      // destination is not a substitute when the router is no longer present.
      if (api === 'pi-virtual') {
        if (exact?.api === api && registry.hasConfiguredAuth(exact)) return { target: exact, level };
        return { blocked: true, level };
      }
      if (api && !api.startsWith(API_PREFIX)) {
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
    const scoped = ctx.scopedModels.find((item) => item.model.provider === target.provider && item.model.id === target.id);
    if (!hasHistory && ctx.scopedModels.length && !scoped) return;
    const level = hasHistory
      ? projection.thinkingLevel
      : scoped?.thinkingLevel ??
        modelThinkingLevels?.[target.provider + '/' + target.id] ??
        modelThinkingLevels?.[defaultProvider + '/' + defaultModel];
    return { target, level };
  }

  function modelOnPeer(key, id) {
    const connection = names.get(key);
    const profile = registeredProfiles.get(connection);
    if (profile && profileKey(profile) === key) return liveRegistry.find(drivers.get(profile.driver), id + ' ' + connection);
  }

  function modelIdentity(model) {
    const identity = { provider: model.provider, modelId: model.id, api: model.api };
    const route = findRoute(model);
    if (route) {
      return { ...identity, peer: profileKey(route.profile), remoteId: model.id.slice(0, -route.connection.length - 1) };
    }
    return identity;
  }

  function rememberSelection(model, persist = false) {
    intended = undefined;
    if (!sessionManager || !model || isUnavailable(model)) return;
    const remote = isRemote(model);
    if (!remote && !persist) return;
    const branch = currentBranch();
    const change = branch.findLast((e) => e.type === 'model_change');
    if (remote) intended = { model: modelIdentity(model), change: change?.id };
    if (!persist || change?.provider !== model.provider || change.modelId !== model.id) return;
    if (branch.findLast((e) => e.type === 'custom' && e.customType === SELECTION_ENTRY)?.data?.change === change.id) return;
    pi.appendEntry(SELECTION_ENTRY, { change: change.id, ...(intended?.model ?? modelIdentity(model)) });
  }

  function stillSelected(selection) {
    return selection.change === currentBranch().findLast((e) => e.type === 'model_change')?.id;
  }

  // A same-ID change carries no transport. If the provider also changed
  // between observations, neither destination can safely inherit the branch.
  function unresolvedSwitch() {
    if (!intended || intended.displaced || ownsProvider(intended.model.provider)) return;
    const change = currentBranch().findLast((e) => e.type === 'model_change');
    if (change?.id === intended.change) {
      intended.displaced = true;
      return;
    }
    if (change?.provider !== intended.model.provider || change.modelId !== intended.model.modelId) return;
    const blocked = { provider: change.provider, modelId: change.modelId, change: change.id, blocked: true };
    pi.appendEntry(SELECTION_ENTRY, blocked);
    return blocked;
  }

  // Pi can process RPC input while an earlier extension's session_start
  // handler is running. Install the gate before any startup handlers run.
  let ready = Promise.withResolvers();
  let rebinding;
  async function reconcileDrivers(ctx) {
    if (ctx) activeUi = ctx.hasUI ? ctx.ui : undefined;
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
    sessionActive = true;
    sessionGen++;
    sessionManager = ctx.sessionManager;
    branchCache = undefined;
    liveRegistry = ctx.modelRegistry;
    activeUi = ctx.hasUI ? ctx.ui : undefined;
    turns.workspaceCwd = ctx.cwd;
    const selected = ctx.model;
    const initialLevel = pi.getThinkingLevel();
    const reload = event.reason === 'reload';
    if (temporary.length || startupProviders.size || registeredProfiles.size || drivers.size || reload) {
      await bindDrivers(ctx, reload);
    }
    const branch = currentBranch();
    const hasHistory = branch.some((e) => e.type === 'message');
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
          level ??= ctx.scopedModels.find(
            (item) => item.model.provider === target.provider && item.model.id === target.id,
          )?.thinkingLevel;
        }
        const current = ctx.model;
        const same = current?.provider === target.provider && current.id === target.id && current.api === target.api;
        const recorded = explicit && hasHistory && recordedSelection(branch, ctx.modelRegistry);
        const override =
          recorded &&
          (recorded.blocked ||
            recorded.provider !== target.provider ||
            recorded.modelId !== target.id ||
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
      if (!level && isRemote(ctx.model) && !hasHistory) useRemoteDefault(ctx.model, ctx);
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
    if (ctx.hasUI && !registeredProfiles.size && !hasProfileFiles(dir))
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
    ctx.ui.notify(MISSING_PROVIDER, 'error');
    return { action: 'handled' };
  });
  pi.on('model_select', ({ model, previousModel, source }, ctx) => {
    if (ctx) activeUi = ctx.hasUI ? ctx.ui : undefined;
    if (!isUnavailable(model)) clearPlaceholder();
    rememberSelection(model, source !== 'restore');
    prepareSelection(model, ctx);
    if (source !== 'restore' && (model.id !== previousModel?.id || model.provider !== previousModel?.provider))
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
        const model =
          intended && stillSelected(intended)
            ? intended.model
            : ctx.model && !isUnavailable(ctx.model)
              ? modelIdentity(ctx.model)
              : undefined;
        pi.appendEntry(RELOAD_ENTRY, { model: blocked ?? model, level: pi.getThinkingLevel() });
      }
      if (
        idle?.connection.forkSource &&
        ctx.sessionManager.getSessionFile() &&
        idle.sessionId === ctx.sessionManager.getSessionId()
      ) {
        // Only publish a source once we stop extending it. Resumed or parallel Pi sessions fork it.
        pi.appendEntry(CHECKPOINT_ENTRY, {
          source: idle.connection.forkSource,
          scope: idle.scope,
          history: idle.history,
        });
      }
    } finally {
      sessionActive = false;
      sessionGen++;
      intended = undefined;
      activeUi = undefined;
      branchCache = undefined;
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
    const gen = sessionGen;
    clearProgress(ctx);
    turns.closeAll(true);
    // A preceding agent_end handler may have replaced the active provider.
    // Rebind it before a usage update republishes the same catalog.
    await reconcileDrivers(ctx);
    if (!sessionActive || sessionGen !== gen) return;
    const observed = new Map(turns.contextWindows);
    turns.contextWindows.clear();
    for (const [profile, windows] of observed) {
      if (!sessionActive || sessionGen !== gen) return;
      const updatedModels = profile.models.map((model) => {
        const contextWindow = windows.get(model.id);
        return contextWindow && contextWindow !== model.contextWindow ? { ...model, contextWindow } : model;
      });
      if (updatedModels.every((model, i) => model === profile.models[i])) continue;
      const key = profileKey(profile);
      if (registeredProfiles.get(names.get(key)) !== profile) continue;
      const revisions = new Map();
      let savedProfile;
      try {
        savedProfile = readProfile(dir, key, revisions);
      } catch {
        continue;
      }
      if (!isDeepStrictEqual(savedProfile, profile)) continue;
      try {
        await applyCatalog(ctx, { ...profile, models: updatedModels }, revisions.get(key + '.json'));
      } catch {
        // Ignore transient profile lock or concurrent provider changes during background persistence.
      }
    }
    if (sessionActive && sessionGen === gen && !turns.idle && !turns.warm) prepareSelection(ctx.model, ctx);
  });
  pi.on('message_start', ({ message }, ctx) => {
    if (message.role === 'user' || (message.role === 'assistant' && message.api !== apiFor(message.provider)))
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
      if (event.toolCallId?.startsWith(TOOL_ID_PREFIX))
        return { block: true, reason: 'The remote tool session has ended.' };
      return;
    }
    const { connection } = entry;
    const signal = connection.toolRequests.get(event.toolCallId)?.controller.signal;
    const cancelled = { block: true, reason: 'The remote tool request was cancelled.' };
    if (!signal || signal.aborted || ctx.signal?.aborted) return cancelled;
    try {
      // Check that the peer still wants the tool before Pi starts local execution.
      if (!(await connection.admitTool(event.toolCallId, ctx.signal)) || signal.aborted || ctx.signal?.aborted)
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

  registerCommands(pi, {
    dir,
    turns,
    names,
    applyCatalog,
    selectRemoteModel,
    removeConnection,
    pickerHint,
  });
}
