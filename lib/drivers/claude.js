export const claudeDriver = {
  id: 'claude',
  label: 'Claude Code (claude)',
  rebuildOnToolChange: true,
  auth: {
    mode: 'auth_code',
    confirmTitle: 'Sign in to Claude Code?',
    confirmMessage: (host) =>
      'Anthropic sign-in is required on ' +
      host +
      '. Run "claude auth login" on ' +
      host +
      ', or select Yes to get a sign-in link to open on ' +
      host +
      '.',
    allowedOrigins: [
      'https://claude.ai',
      'https://claude.com',
      'https://platform.claude.com',
      'https://console.anthropic.com',
    ],
    urlInstructions: (host) =>
      'Open this URL on ' + host + ' to sign in to Claude Code, then paste the code here.',
    codePrompt: 'Paste the authorization code',
    unexpectedUrlError: 'Expected an Anthropic authorization link from claude.',
    unexpectedDoneError: 'Expected claude to confirm sign-in.',
  },
  versionCacheKey() {
    return undefined;
  },
  prepareSystemInstructions(_message, system) {
    return { system };
  },
  async promptProfile(_ui, host) {
    return { host, driver: 'claude', command: 'claude', args: [] };
  },
};
