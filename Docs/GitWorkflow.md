# Git workflow

DrsClaudeTools follows [`Conventions/GitWorkflow.md`](../Conventions/GitWorkflow.md), and adds:

## Scopes

Each plugin's folder name in `plugins/` is its scope: `git`, `parked-items`, `prompt-drafter`, `unreal-mcp`.

## Plugin versions

- A PR that changes how a plugin works raises the `version` in its `.claude-plugin/plugin.json`, and its title ends with the new version: `feat(git): fold duplicate checkouts in the pane, release 1.7.0`.
- Each plugin has its own version, so the rule on breaking changes applies to each plugin separately.
