export const acpDriver = {
  id: 'acp',
  label: 'Custom ACP agent',
  rebuildOnToolChange: false,
  auth: null,
  versionCacheKey() {
    return undefined;
  },
  prepareSystemInstructions(_message, system) {
    return { system };
  },
  async promptProfile(ui, host) {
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
    if (!Array.isArray(args) || !args.every((x) => typeof x === 'string' && !x.includes('\0'))) {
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
  },
};
