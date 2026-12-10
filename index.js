import { join } from 'node:path';
import { sshAliases } from './lib/ssh-aliases.js';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { discover } from './lib/connection.js';
import { profileKey, profilesIn, removeProfile, saveProfile } from './lib/profiles.js';
import { RemoteTurns } from './lib/turn.js';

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

export default function remoteModel(pi) {
  const dir = join(getAgentDir(), 'remote-model', 'peers');
  const turns = new RemoteTurns();
  const registeredProfiles = new Map();
  const providerId = (p) => 'remote-' + profileKey(p);
  function register(p) {
    const provider = providerId(p);
    const prefix = p.hostname + '/';
    const label = p.host + ' · ' + p.driver + ' ' + JSON.stringify([p.command, ...p.args]);
    pi.registerProvider(provider, {
      name: 'Remote · ' + p.hostname + ' · ' + p.command,
      api: 'pi-remote-model-' + profileKey(p),
      baseUrl: 'ssh://' + p.host,
      apiKey: 'ssh-agent',
      models: p.models.map((m) => ({
        id: prefix + m.id,
        name: p.hostname + ' · ' + m.name,
        label,
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 65536,
        maxTokens: 8192,
      })),
      streamSimple: (model, context, options) =>
        turns.stream(p, model.id.slice(prefix.length), model, context, options),
    });
    registeredProfiles.set(provider, p);
  }
  function unregister(provider) {
    pi.unregisterProvider(provider);
    registeredProfiles.delete(provider);
  }
  async function switchBeforeRemoval(ctx, provider) {
    if (ctx.model?.provider !== provider) return true;
    const choices = ctx.modelRegistry.getAvailable().filter((model) => model.provider !== provider);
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

  async function removeConnection(ctx, provider, removeFile) {
    const original = ctx.model;
    try {
      if (!(await switchBeforeRemoval(ctx, provider))) return;
      removeFile();
    } catch (error) {
      if (original?.provider === provider && ctx.model?.provider !== provider) {
        if (!(await pi.setModel(original))) {
          throw new Error(error.message + ' Could not restore the previous model.');
        }
      }
      throw error;
    }
    unregister(provider);
    ctx.ui.notify('Connection removed.' + pickerHint(ctx), 'info');
  }

  async function applyCatalog(ctx, checked, expected) {
    const provider = providerId(checked);
    const previous = registeredProfiles.get(provider);
    const active = ctx.model;
    let replacement;
    if (
      active?.provider === provider &&
      !checked.models.some((m) => checked.hostname + '/' + m.id === active.id)
    ) {
      // A hostname change preserves the underlying agent and its selected model.
      const same = previous?.models.find((m) => previous.hostname + '/' + m.id === active.id);
      replacement = checked.models.find((m) => m.id === same?.id)?.id;
      if (!replacement) {
        replacement = await ctx.ui.select(
          'Select a replacement for the active remote model',
          checked.models.map((m) => m.id),
        );
        if (!replacement) return false;
      }
    }
    register(checked);
    try {
      if (replacement) {
        const model = ctx.modelRegistry.find(provider, checked.hostname + '/' + replacement);
        if (!model || !(await pi.setModel(model)))
          throw new Error('Could not switch to the refreshed model.');
      }
      saveProfile(dir, checked, expected);
    } catch (error) {
      if (previous) register(previous);
      else unregister(provider);
      if (replacement && previous && ctx.model?.id !== active.id && !(await pi.setModel(active))) {
        throw new Error(error.message + ' Could not restore the previous model.');
      }
      throw error;
    }
    return true;
  }
  const invalid = [];
  for (const p of profilesIn(dir, (name) => invalid.push(name))) register(p);
  pi.on('session_start', (_event, ctx) => {
    if (invalid.length)
      ctx.ui.notify(
        'Skipped invalid remote connections: ' + invalid.join(', ') + '. Open /remote-model to manage them.',
        'warning',
      );
    if (ctx.hasUI && !profilesIn(dir).length)
      ctx.ui.setStatus('remote-model', 'Remote models: /remote-model to connect');
  });
  pi.on('session_shutdown', () => turns.closeAll());
  pi.on('agent_end', () => turns.closeAll());
  pi.on('message_start', ({ message }) => {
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
      if (['bash', 'powershell', 'write', 'edit'].includes(event.toolName)) {
        if (!ctx.hasUI)
          return { block: true, reason: 'This remote operation needs approval in interactive Pi.' };
        const approved = await ctx.ui.confirm(
          'Remote agent requests local ' + event.toolName,
          JSON.stringify(event.input, null, 2),
          {
            signal: ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal,
          },
        );
        if (signal.aborted || ctx.signal?.aborted) return cancelled;
        if (!approved) return { block: true, reason: 'Local user declined the operation.' };
      }
      // Recheck on the peer after the dialog: cancellation may still be crossing the SSH link.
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
            `${p.hostname} · ${p.host} · ${p.driver} ${JSON.stringify([p.command, ...p.args])} (${p.models.length} models)`,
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
            await removeConnection(ctx, 'remote-' + key, () =>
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
            await removeConnection(ctx, providerId(profile), () =>
              removeProfile(dir, profile, revisions.get(name) ?? null),
            );
            return;
          }
        }
        if (!profile) return;
        ui.setStatus('remote-model', 'Connecting to ' + profile.host + '…');
        const checked = await discover(profile);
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
