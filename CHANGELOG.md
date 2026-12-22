# Changelog

## [1.3.1]

- Prompt interactively to trust unknown SSH host keys during active chat turns and remote sign-in (reusing the `SSH_ASKPASS` / `accept-new` flow from `/remote-model`) and automatically retry the turn once trusted.
- Automatically reconnect once when a reused idle or pre-warmed SSH connection drops before producing output (preserving checkpoint fork continuity when available).
- Replace raw `SSH connection ended (255)` errors with actionable diagnostics including the destination host and next steps for changed/revoked/unknown host keys (`ssh-keygen -R <host>`), authentication failures, unreachable hosts, and connection resets.

## [1.3.0]

- Add native **Pi** (`pi --mode rpc`) driver with full model discovery (`get_available_models`), thinking-level clamping (`set_thinking_level`), local tool bridging via a loopback HTTP extension (`pi-remote-bridge.mjs` over `node:http` with per-session Bearer auth, dynamic tool hot-reload, parallel tool execution, rich text/image results, and cancellation), mid-turn steering (`steer`), checkpoint session forking (`--session-dir` / `--fork`), multi-step usage + USD cost accounting, and strict remote isolation (`--no-builtin-tools --no-extensions -e <bridge> --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve`).
- Enforce strict LF-only JSONL framing across the SSH peer transport (`lib/connection.js`, `lib/peer/runtime.cjs`) with `\u2028`/`\u2029` escaping and explicit stream resume after bootstrap, plus symlink/ownership hardening for private session and working directories.
- Update `README.md` and package metadata for remote Pi support.

## [1.2.0]

- Add native **Claude Code** (`claude` `stream-json` bidirectional control protocol) driver with model discovery, reasoning effort and thinking-off switching (`apply_flag_settings` / `set_max_thinking_tokens`), in-process `pi_workspace` SDK MCP local tool execution (including parallel calls, image results, tool-name aliasing, and cancellation), chained checkpoint session forking (`--resume` / `--fork-session`) with a stable private working directory, `claude auth login` OAuth sign-in, and defense-in-depth isolation (`--tools=`, `--strict-mcp-config`, `--setting-sources=`, `--disable-slash-commands`, `--no-chrome`, `--permission-prompt-tool=stdio`).
- Harden multi-child peer runtime lifecycle on POSIX and Windows (per-spawn launch configs and `stdoutClosedMarker`, working-directory passthrough in the Windows Job Object supervisor, process-group reaping, and broken-pipe drain deferral).
- Improve `auth_code` sign-in cancellation feedback (`LOGIN_CANCELLED` info notice) and update `README.md` and package metadata for Claude Code support.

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
