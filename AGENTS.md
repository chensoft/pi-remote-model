## Global rules

### Language

- All code and configuration in this repository MUST be written in English — including comments, identifiers, config files, documentation, and commit messages. No other language is allowed anywhere in the codebase. The only exception is i18n resources (user-facing translated strings).

### Commit Messages

- Regular commits: `<scope>: <description>`
- Main branch commits: `<type>(<scope>): <description> (#PR)`
- The description MUST be 30 words or fewer: distill WHAT changed and why it matters, nothing else.
- NEVER describe the process — how the change was made, steps taken, or intermediate attempts must not appear in the message.

### API Compatibility

- Before writing code, verify that every API used is compatible with the dependency versions declared by this repository.
- Strongly prefer the configured documentation MCP servers when verifying current, version-appropriate APIs and recommended usage.
