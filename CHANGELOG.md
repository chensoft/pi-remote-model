# Changelog

## [1.1.0]

- Add native **Codex** (`codex app-server` v2) driver with paginated model discovery, reasoning effort mapping, `dynamicTools` local Pi tool execution (including parallel calls and image outputs), steering (`turn/steer`), thread forking (`thread/fork`), cancellable `chatgptDeviceCode` sign-in, and defense-in-depth lockdown (disabling built-in remote tools/MCP servers and forcing manual approval rejection).
- Refactor local and remote peer architecture into a clean driver registry (`lib/drivers/*`) and modular peer runtime + protocol adapters (`lib/peer/*`) bundled over SSH stdin.
- Harden auth URL and device-code validation, SSH `stderr` diagnostic draining, runtime-added driver rebinding and model registry refresh on rollback/removal, and cross-platform `PATH` construction in `buildEnv`.
- Rewrite `README.md` into a concise Quick Start guide.

## [1.0.0]

- Connect Pi to remote Antigravity (`agy`) and custom ACP v1 agents over SSH while keeping workspace files, tools, and policies local.
- Add `/remote-model` wizard with OpenSSH config alias discovery, interactive SSH host-key fingerprint confirmation via `SSH_ASKPASS`, Google sign-in support for `agy`, and automatic remote model selection after connecting or refreshing.
- Reuse live ACP sessions across thinking-level and sampling-parameter changes, batch parallel MCP tool calls within a single turn, and support steering, cancellation, and cross-restart session checkpoints.
- Manage remote agent process trees cleanly on POSIX and Windows (with cached Job Object supervision).
