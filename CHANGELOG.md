# Changelog

## [1.4.0]

- **Zero remote Node.js dependency**: run all 5 peer adapters (`pi`, `claude`, `codex`, `agy`, `acp`) locally in-process over a shell-agnostic `ssh` + `bash` transport (`lib/ssh-host.js`), compatible with `fish`, `zsh`, `bash`, `sh`, `tcsh`, and macOS Bash 3.2—remote hosts now only require `sshd`, `bash`, and the target agent CLI.
- Use OpenSSH `-R 127.0.0.1:0:127.0.0.1:<localPort>` reverse port forwarding (with `ExitOnForwardFailure=yes` and `LogLevel=INFO`) only for HTTP-bridged drivers (`acp`, `agy`, `pi`), keeping `codex` and `claude` on pure SSH stdio; upgrade the remote Pi bridge extension to load live workspace config via authenticated `GET /config` over the tunnel.
- Improve remote sign-in URL delivery in `/remote-model` (`lib/auth-ui.js`): automatically copy unbroken single-line OAuth URLs to the clipboard (`clip.exe` first on WSL, `pbcopy`/`clip`/`wl-copy`/`xclip`/`xsel`, plus OSC 52), save an auto-cleaned `0600` single-line URL file, never open a local browser, and give clear remote-host login instructions.
- Stamp `message.timestamp` right on prompt/tool-result dispatch (`lib/turn.js`) so TTFT metrics exclude SSH connection and session initialization time.
- Add `test/no-remote-node.test.js` verifying all 5 drivers under real `fish` with a poisoned remote `node` shim, plus `SSH_FORWARD_FAILED` diagnostics and unit tests for `deliverAuthLink`.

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
