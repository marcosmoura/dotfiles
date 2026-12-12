// The terminal half: the sidebar's Provider section (the selected model's provider and its quota),
// Prompts section (a rail of the session's prompts) and Subagents section; and the times on the
// session transcript's messages.
import { Plugin } from '@opencode/plugin/tui';

import { registerPromptsSidebar } from './prompts-view.js';
import { registerQuotaSidebar } from './quota-view.js';
import { registerSubagentsSidebar } from './subagents.js';
import { registerTimestamps } from './timestamps-view.js';

export default Plugin.define({
  id: 'dotfiles.extras.tui',
  setup(context) {
    const unregisterQuota = registerQuotaSidebar(context);
    const unregisterPrompts = registerPromptsSidebar(context);
    const unregisterSubagents = registerSubagentsSidebar(context);
    const unregisterTimestamps = registerTimestamps(context);
    return () => {
      unregisterQuota();
      unregisterPrompts();
      unregisterSubagents();
      unregisterTimestamps();
    };
  },
});
