// The sidebar's Subagents section: the session's subagents, running ones first, with a timeline.
import { Plugin } from '@opencode/plugin/tui';

import { registerSubagentsSidebar } from './src/subagents.js';

export default Plugin.define({
  id: 'dotfiles.extras.subagents',
  setup: (context) => registerSubagentsSidebar(context),
});
