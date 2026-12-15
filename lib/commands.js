import { discover, loginAgy } from './connection.js';
import { hasProfileFiles, profileKey, profilesIn, removeProfile } from './profiles.js';
import { sshAliases } from './ssh-aliases.js';

export async function askProfile(ui) {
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

export function registerCommands(
  pi,
  {
    dir,
    turns,
    names,
    applyCatalog,
    selectRemoteModel,
    removeConnection,
    pickerHint,
  },
) {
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
            'Select model',
            'Test connection and refresh models',
            'Remove connection',
          ]);
          if (!action) return;
          if (action === 'Select model') {
            const { available } = await selectRemoteModel(ctx, profile);
            if (!available) {
              ui.notify('Test connection and refresh models to load this connection.', 'info');
            }
            return;
          }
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
        let connecting = true;
        const confirmHostKey = async (prompt, dialogSignal) => {
          ui.setStatus('remote-model', 'Confirm SSH host key for ' + profile.host + '…');
          try {
            return Boolean(await ui.confirm('Trust SSH host key?', prompt, { signal: dialogSignal }));
          } finally {
            if (connecting && !dialogSignal?.aborted) {
              ui.setStatus('remote-model', 'Connecting to ' + profile.host + '…');
            }
          }
        };
        ui.setStatus('remote-model', 'Connecting to ' + profile.host + '…');
        let checked;
        try {
          checked = await discover(profile, { confirmHostKey });
        } catch (error) {
          if (error.code !== 'AUTH_REQUIRED' || profile.driver !== 'agy') throw error;
          if (!(await ui.confirm('Sign in to agy?', 'Google sign-in is required on ' + profile.host + '.'))) return;
          await loginAgy(profile, {
            notify: ({ url }) => ui.notify(url, 'info'),
            prompt: ({ message, signal }) => ui.input(message, undefined, { signal }),
          });
          turns.signedIn(profile);
          checked = await discover(profile, { confirmHostKey });
        } finally {
          connecting = false;
        }
        const expected = revisions.get(profileKey(profile) + '.json') ?? null;
        ui.setStatus('remote-model', 'Select a model on ' + checked.hostname + '…');
        const applied = await applyCatalog(ctx, checked, expected);
        if (!applied) return;
        if (applied !== 'replaced') {
          const { selected } = await selectRemoteModel(ctx, checked);
          if (selected) return;
        }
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
        if (e.code === 'HOST_KEY_DECLINED') {
          ui.notify('SSH host key was not trusted.', 'info');
          return;
        }
        ui.notify('Remote models: ' + e.message, 'error');
      } finally {
        managing = false;
        ui.setStatus(
          'remote-model',
          hasProfileFiles(dir) ? undefined : 'Remote models: /remote-model to connect',
        );
      }
    },
  });
}
