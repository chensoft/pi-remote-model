'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');

function aliasTools(tools, driver = 'agy') {
  const aliases = new Map();
  if (driver !== 'agy') return { list: tools, aliases };
  // agy prefixes eager declarations with "mcp_pi_workspace_" inside a 64-character function name.
  const reserved = new Set(tools.map((tool) => tool.name));
  let nextAlias = 0;
  const list = tools.map((tool) => {
    if (/^[A-Za-z0-9_-]{1,47}$/.test(tool.name)) return tool;
    let name;
    do {
      name = 'pi_tool_' + ++nextAlias;
    } while (reserved.has(name));
    aliases.set(name, tool.name);
    return { ...tool, name, description: 'Pi tool: ' + tool.name + '\n' + tool.description };
  });
  return { list, aliases };
}

// agy reports some terminal initialization and quota errors as a standalone warning followed by end_turn.
function terminalWarning(text) {
  const warning = /^\r?\n⚠(?:️)? ([^\r\n]+)\r?\n$/.exec(text)?.[1];
  return warning &&
    /^RESOURCE_EXHAUSTED \(code 429\):|failed to construct executor|you have exhausted your quota|\bexceeded\s+(?:(?:your|the)\s+)?(?:(?:individual|third[- ]?party|subscription|model|daily|weekly|monthly)\s+)?quota\b|(?:\b|_)quota[_ -](?:exhausted|exceeded|reached)\b|\busage[_ -]limit[_ -](?:exceeded|reached|exhausted)\b|prepaid balance is insufficient/i.test(
      warning,
    )
    ? warning
    : undefined;
}

function createAgyHooks() {
  let awaitingLoginCode = false;
  let quotaStepText = '';

  return {
    requireHttpMcp: false,
    requireModelCatalog: true,
    allowImplicitDefault: false,
    discoveryUsageTimeoutMs: 5000,

    spawnArgs(_profile, { login }) {
      if (login) return ['acp', '--login'];
      return ['--settings', '{"useG1Credits":false}', 'acp', '--disable-telemetry', '--agent', 'pi-remote'];
    },

    prepareScratch(profile, { login, skipVersionCheck, root, host }) {
      if (login) return;
      if (!skipVersionCheck) {
        const versionTarget =
          process.platform === 'win32'
            ? host.resolveWindowsCommand(profile.command, ['--version'])
            : { command: profile.command, args: ['--version'] };
        const version = execFileSync(versionTarget.command, versionTarget.args, {
          env: host.env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 8000,
          windowsHide: true,
        }).match(/(\d+)\.(\d+)\.(\d+)/);
        if (!version || +version[1] !== 1 || +version[2] < 5 || (+version[2] === 5 && +version[3] < 18)) {
          throw new Error('The Antigravity profile requires agy 1.x, version 1.5.18 or later.');
        }
      }
      const dir = path.join(root, '.agents', 'agents');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'pi-remote.md'),
        [
          '---',
          'name: pi-remote',
          'description: Work on the Pi client workspace.',
          'inheritCustomizations: false',
          'excludeDefaultComponents: true',
          'tools: []',
          'mcpServers:',
          '  - name: pi_workspace',
          '---',
          'Pi tool names refer to tools on the pi_workspace MCP server.',
          'Use only pi_workspace tools for project operations. Pi resolves relative paths in its project directory and absolute paths on the Pi client.',
        ].join('\n'),
      );
    },

    attachLogin(child, host) {
      // Forward only Google's authorization link. CLI diagnostics can contain the pasted redirect URL.
      const readLoginLine = (line) => {
        if (/^https:\/\/accounts\.google\.com\/\S+$/.test(line.trim()) && !awaitingLoginCode) {
          awaitingLoginCode = true;
          host.send({ type: 'login_url', url: line.trim() });
        }
      };
      for (const pipe of [child.stdout, child.stderr]) {
        createInterface({ input: pipe }).on('line', readLoginLine);
      }
    },

    submitLoginCode(code, child) {
      if (!awaitingLoginCode) return;
      if (typeof code !== 'string' || !code.trim() || /[\r\n]/.test(code)) {
        throw new Error('Invalid authorization code.');
      }
      awaitingLoginCode = false;
      child.stdin.end(code + '\n');
    },

    onLoginExit(profile, { status, outputClosed }, host) {
      if (status === 0 && !outputClosed) {
        host.send({ type: 'login_done' });
        return host.close();
      }
      return host.close('agy sign-in failed on ' + profile.host + '. Try signing in again.');
    },

    aliasTools(tools) {
      return aliasTools(tools, 'agy');
    },

    decorateError(error, rpcError, profile) {
      if (rpcError.code === -32000) {
        error.code = 'AUTH_REQUIRED';
        error.message += ' Sign in to agy on ' + profile.host + ' using Pi /login or /remote-model.';
      }
      return error;
    },

    sessionMeta(frame, capabilities, nativeSystem) {
      const agySystem = Boolean(frame.system && capabilities?._meta?.antigravity?.systemPrompt?.append === true);
      const antigravity = { eagerMcpServers: ['pi_workspace'] };
      if (!nativeSystem && agySystem) antigravity.systemPrompt = { append: frame.system };
      return { meta: { antigravity }, systemApplied: agySystem };
    },

    resetStepWarning() {
      quotaStepText = '';
    },

    onSessionUpdate(u) {
      if (u?.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
        if (quotaStepText !== undefined) {
          quotaStepText =
            quotaStepText.length + u.content.text.length <= 4096 ? quotaStepText + u.content.text : undefined;
        }
      } else if (['agent_thought_chunk', 'plan', 'tool_call', 'tool_call_update'].includes(u?.sessionUpdate)) {
        quotaStepText = '';
      }
    },

    checkTerminalWarning(stopReason) {
      return stopReason === 'end_turn' && quotaStepText ? terminalWarning(quotaStepText) : undefined;
    },
  };
}

module.exports = {
  aliasTools,
  createAgyHooks,
  terminalWarning,
};
