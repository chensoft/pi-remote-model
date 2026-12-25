export const codexDriver = {
  id: 'codex',
  label: 'Codex (codex)',
  rebuildOnToolChange: true,
  auth: {
    mode: 'device_code',
    confirmTitle: 'Sign in to Codex?',
    confirmMessage: (host) =>
      'OpenAI sign-in is required on ' +
      host +
      '. Run "codex login --device-auth" on ' +
      host +
      ', or select Yes to get a device code to open on ' +
      host +
      '.',
    allowedOrigins: ['https://auth.openai.com', 'https://chatgpt.com'],
    deviceCodeInstructions: (host, code) =>
      'Open this URL on ' + host + ' to sign in to Codex with device code: ' + code,
    unexpectedUrlError: 'Expected a Codex device sign-in link from codex.',
    unexpectedDoneError: 'Expected codex to confirm sign-in.',
  },
  versionCacheKey() {
    return undefined;
  },
  prepareSystemInstructions(_message, system) {
    return { system };
  },
  async promptProfile(_ui, host) {
    return { host, driver: 'codex', command: 'codex', args: [] };
  },
};
