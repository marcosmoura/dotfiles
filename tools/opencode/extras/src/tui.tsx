// The terminal half: the sidebar's Provider section (the selected model's provider and its quota)
// and, below it, the Subagents section; and the times on the session transcript's messages.
import { Plugin } from '@opencode/plugin/tui';

import { registerQuotaSidebar } from './quota-view.js';
import { registerSubagentsSidebar } from './subagents.js';
import { registerTimestamps } from './timestamps-view.js';

export default Plugin.define({
  id: 'dotfiles.extras.tui',
  setup(context) {
    const unregisterQuota = registerQuotaSidebar(context);
    const unregisterSubagents = registerSubagentsSidebar(context);
    const unregisterTimestamps = registerTimestamps(context);
    return () => {
      unregisterQuota();
      unregisterSubagents();
      unregisterTimestamps();
    };
  },
});
