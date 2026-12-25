import { deliverAuthLink } from './auth-ui.js';
import { discover, loginRemote } from './connection.js';
import { getDriver, listDrivers } from './drivers/index.js';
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
  const drivers = listDrivers();
  const labels = drivers.map((driver) => driver.label);
  const picked = await ui.select('Remote agent', labels);
  if (!picked) return;
  const driver = drivers[labels.indexOf(picked)];
  return driver?.promptProfile(ui, host);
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
            'Refresh models',
            'Remove connection',
          ]);
          if (!action) return;
          if (action === 'Select model') {
            const { available } = await selectRemoteModel(ctx, profile);
            if (!available) {
              ui.notify('Refresh models to load this connection.', 'info');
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
          const auth = getDriver(profile.driver)?.auth;
          if (error.code !== 'AUTH_REQUIRED' || !auth) throw error;
          if (!(await ui.confirm(auth.confirmTitle, auth.confirmMessage(profile.host)))) return;
          ui.setStatus('remote-model', 'Waiting for sign-in on ' + profile.host + '…');
          const loginAbort = new AbortController();
          const waitDialog = new AbortController();
          let cleanupAuthLink = () => {};
          let copiedAuthLink = false;
          try {
            await loginRemote(profile, {
              signal: loginAbort.signal,
              confirmHostKey,
              notify: ({ url, instructions, deviceCode }) => {
                cleanupAuthLink();
                const delivered = deliverAuthLink({ url, instructions, deviceCode });
                cleanupAuthLink = delivered.cleanup;
                copiedAuthLink = delivered.copied;
                if (delivered.message) ui.notify(delivered.message, 'info');
                if (deviceCode) {
                  void ui
                    .select('Waiting for sign-in on ' + profile.host + '…', ['Cancel sign-in'], {
                      signal: waitDialog.signal,
                    })
                    .then(() => {
                      if (!waitDialog.signal.aborted) loginAbort.abort();
                    })
                    .catch(() => {
                      if (!waitDialog.signal.aborted) loginAbort.abort();
                    });
                }
              },
              prompt: ({ message, signal }) =>
                ui.input(
                  copiedAuthLink
                    ? 'URL copied to clipboard — open on ' + profile.host + ', then ' + message.charAt(0).toLowerCase() + message.slice(1)
                    : message,
                  undefined,
                  { signal },
                ),
            });
          } catch (loginError) {
            if (loginAbort.signal.aborted || loginError?.code === 'LOGIN_CANCELLED') {
              ui.notify('Sign-in cancelled.', 'info');
              return;
            }
            throw loginError;
          } finally {
            cleanupAuthLink();
            waitDialog.abort();
          }
          turns.signedIn(profile);
          ui.setStatus('remote-model', 'Connecting to ' + profile.host + '…');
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
