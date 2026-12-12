// Server entry, which OpenCode requires of a plugin listed in opencode.jsonc. It does nothing:
// the plugin is its terminal half (./tui.ts), listed there for its place in the sidebar.
import type { Plugin } from '@opencode/plugin';

const plugin: Plugin.Plugin = {
  id: 'dotfiles.extras.subagents',
  setup() {},
};

export default plugin;
