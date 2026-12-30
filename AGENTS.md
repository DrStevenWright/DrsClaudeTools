# AGENTS.md

Guidance for AI assistants working in this repository, a marketplace of Claude Code plugins. The READMEs are for people: the root [`README.md`](README.md) lists the plugins, and each plugin's own README describes what it does.

- Each plugin is a folder in `plugins/`, with its version in `.claude-plugin/plugin.json`. `.claude-plugin/marketplace.json` lists them all.
- When a change alters what a plugin does, update its README in the same change.

## Conventions

The shared conventions are [DevConventions](https://github.com/DrStevenWright/DevConventions), a submodule at `Conventions/`.

- **Git:** [`ProjectRules/GitWorkflow.md`](ProjectRules/GitWorkflow.md), which builds on [`Conventions/GitWorkflow.md`](Conventions/GitWorkflow.md). In short: Conventional Commits with the plugin as the scope, no AI attribution, squash merges, and a new plugin version with every change to how a plugin works.
