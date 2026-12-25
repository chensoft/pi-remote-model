export const agyDriver = {
  id: 'agy',
  label: 'Antigravity (agy)',
  rebuildOnToolChange: true,
  auth: {
    mode: 'auth_code',
    confirmTitle: 'Sign in to agy?',
    confirmMessage: (host) =>
      'Google sign-in is required on ' +
      host +
      '. Run "agy acp --login" on ' +
      host +
      ', or select Yes to get a sign-in link to open on ' +
      host +
      '.',
    allowedOrigins: ['https://accounts.google.com'],
    urlInstructions: (host) => 'Open this URL on ' + host + ' to sign in to agy, then paste the code here.',
    codePrompt: 'Paste the authorization code or redirect URL',
    unexpectedUrlError: 'Expected a Google authorization link from agy.',
    unexpectedDoneError: 'Expected agy to confirm sign-in.',
  },
  versionCacheKey(profile) {
    return JSON.stringify([profile.host, profile.command]);
  },
  prepareSystemInstructions(message, system, renderSystemMessage) {
    const sections = message?.sections;
    if (
      !sections?.tools ||
      !sections.preamble?.startsWith('You are a coding assistant running inside pi,')
    )
      return { system };
    // agy 1.5.28 can reject Pi's stock harness description in systemPrompt.append with a 429.
    // Keep workspace and tool-use rules at system level and send the harness description once.
    const { preamble, tools, docs, ...instructions } = sections;
    return {
      system: renderSystemMessage
        ? renderSystemMessage({ ...message, sections: instructions })
        : system,
      harness: [preamble, tools, docs].filter(Boolean).join('\n\n'),
    };
  },
  async promptProfile(_ui, host) {
    return { host, driver: 'agy', command: 'agy', args: [] };
  },
};
