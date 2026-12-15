# Changelog

## [1.0.0]

- Connect Pi to remote Antigravity (`agy`) and custom ACP v1 agents over SSH while keeping workspace files, tools, and policies local.
- Add `/remote-model` wizard with OpenSSH config alias discovery, interactive SSH host-key fingerprint confirmation via `SSH_ASKPASS`, Google sign-in support for `agy`, and automatic remote model selection after connecting or refreshing.
- Reuse live ACP sessions across thinking-level and sampling-parameter changes, batch parallel MCP tool calls within a single turn, and support steering, cancellation, and cross-restart session checkpoints.
- Manage remote agent process trees cleanly on POSIX and Windows (with cached Job Object supervision).
