// This helper runs on the SSH peer. Its stdin/stdout belong exclusively to Pi.
'use strict';
const {
  buildEnv,
  createPeerRuntime,
  parseCmdShim,
  quoteWindowsArgs,
  resolveWindowsCommand,
} = require('./peer/runtime.cjs');
const {
  acceptsEvents,
  checkWindow,
  configSelector,
  createAcpAdapter,
  outputText,
  parameterValue,
  selectValues,
  tokenCount,
} = require('./peer/acp.cjs');
const { aliasTools, createAgyHooks, terminalWarning } = require('./peer/agy.cjs');
const {
  codexLaunchArgs,
  createCodexAdapter,
  mapCodexModel,
  mapDynamicTools,
  mapPromptInput,
  mapTokenUsage,
  mapToolContentItems,
} = require('./peer/codex.cjs');
const {
  aliasClaudeTools,
  claudeLaunchArgs,
  createClaudeAdapter,
  extractClaudeLoginUrl,
  extractContextWindow,
  isAllowedClaudeTool,
  isClaudeAuthenticated,
  isSafeSessionId,
  mapClaudeModel,
  mapClaudePromptContent,
  mapClaudeUsage,
  resolveClaudeWorkingDir,
} = require('./peer/claude.cjs');

const { startPeer } = createPeerRuntime(
  {
    acp: (host) => createAcpAdapter()(host),
    agy: (host) => createAcpAdapter(createAgyHooks())(host),
    claude: (host) => createClaudeAdapter()(host),
    codex: (host) => createCodexAdapter()(host),
  },
  {
    bundledVersion: typeof bundledVersion === 'string' ? bundledVersion : undefined,
    bundledWindowsJob: typeof bundledWindowsJob === 'string' ? bundledWindowsJob : undefined,
  },
);

if (typeof module === 'object' && module.exports) {
  module.exports = {
    acceptsEvents,
    aliasClaudeTools,
    aliasTools,
    buildEnv,
    checkWindow,
    claudeLaunchArgs,
    codexLaunchArgs,
    configSelector,
    extractClaudeLoginUrl,
    extractContextWindow,
    isAllowedClaudeTool,
    isClaudeAuthenticated,
    isSafeSessionId,
    mapClaudeModel,
    mapClaudePromptContent,
    mapClaudeUsage,
    mapCodexModel,
    mapDynamicTools,
    mapPromptInput,
    mapTokenUsage,
    mapToolContentItems,
    outputText,
    parameterValue,
    parseCmdShim,
    quoteWindowsArgs,
    resolveClaudeWorkingDir,
    resolveWindowsCommand,
    selectValues,
    startPeer,
    terminalWarning,
    tokenCount,
  };
}

if (typeof bundledWindowsJob === 'undefined' && typeof require === 'function' && require.main === module) {
  startPeer();
}
