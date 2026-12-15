# pi-remote-model

Run remote coding agents (**Pi**, **Claude Code**, **Codex**, **Antigravity**, **ACP**) over SSH as native [Pi](https://pi.dev) models—while keeping your workspace files, tools, MCP servers, and security policies on your local machine.

- **Zero server setup**: No daemon to install, no ports to expose—everything tunnels over your existing OpenSSH connection.
- **Native Pi workflow**: Works with `/model`, `/thinking`, local tools, permissions, steering, and session history just like any built-in model.
- **Interactive onboarding**: `/remote-model` reads `~/.ssh/config`, prompts with SSH host-key fingerprints on first connect, and opens a model picker immediately.

---

## Quick Start

### 1. Install

```bash
pi install npm:pi-remote-model
```

Then start Pi or run `/reload`.

### 2. Connect a remote host

In Pi, run:

```text
/remote-model
```

1. Choose a host from your `~/.ssh/config` or enter `user@host`.
2. Select the remote agent driver (**Pi (`pi`)**, **Claude Code (`claude`)**, **Codex (`codex`)**, **Antigravity (`agy`)**, or **Custom ACP agent**).
3. If prompted, confirm the SSH host-key fingerprint (saved to `~/.ssh/known_hosts`) and complete sign-in if the agent requires it.
4. Pick a model from the popup to switch immediately (press `Esc` to keep your current model).

---

## Requirements

| Machine | Requirements |
| --- | --- |
| **Local (Pi)** | Pi `1.9+`, Node.js `22.19+`, OpenSSH client (`ssh`) with key-based auth |
| **Remote (Agent)** | Node.js `22.19+`, and **Pi** (`pi` `1.9+`), **Claude Code** (`claude`), **Codex CLI** (`codex`), **Antigravity** (`agy` `1.5.18+`), or any **ACP v1** agent with HTTP MCP support |

Verify SSH key auth works without a password prompt:

```bash
ssh buildbox node --version
```

> OpenSSH aliases, custom ports, `IdentityFile`, and `ProxyJump` are all respected automatically.

---

## Commands

| Command | What it does |
| --- | --- |
| `/remote-model` | Add a host, switch models on a saved host (**Select model**), refresh its catalog (**Refresh models**), or remove it |
| `/model` | Switch between local and remote models (shown as `<model> <host> [pi\|claude\|codex\|agy\|acp]`) |
| `/thinking` | Set reasoning effort for models that advertise thinking levels |

---

## How It Works

```text
Local Pi (workspace, files, shell, MCP tools, policies)
        │
        └── SSH (stdin/stdout, no exposed ports) ──► Temporary peer helper
                                                           │
                                               MCP / Dynamic Tools
                                                           ▼
                                                     Remote Agent
```

- **Local execution**: All tool calls (built-in, extension, and MCP tools—including image outputs) execute locally through Pi's normal tool pipeline and permission policies.
- **Session reuse**: Live remote sessions are reused across turns and thinking-level changes (with parameter updates on ACP agents); parallel tool calls batch within a single Pi turn.
- **Clean teardown**: Process trees and temporary scratch directories are cleaned up automatically on disconnect (process group cleanup on POSIX; Job Object supervision on Windows).
- **Storage**: Saved connections and cached model catalogs live in `~/.pi/agent/remote-model/peers/`. SSH keys and `known_hosts` stay in OpenSSH.

---

## License

[MIT](./LICENSE)
