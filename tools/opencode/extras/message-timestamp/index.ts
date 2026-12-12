// Server entry, which OpenCode requires of a plugin listed in opencode.jsonc. It does nothing:
// the plugin is its terminal half (./tui.ts), which draws in the TUI only.
import type { Plugin } from '@opencode/plugin';

const plugin: Plugin.Plugin = {
  id: 'dotfiles.extras.message-timestamp',
  setup() {},
};

export default plugin;
