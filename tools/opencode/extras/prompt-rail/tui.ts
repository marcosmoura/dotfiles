// The sidebar's Prompts section: a rail of the session's prompts that follows the transcript and
// takes it to a prompt on a click.
import { Plugin } from '@opencode/plugin/tui';

import { registerPromptsSidebar } from './src/prompts-view.js';

export default Plugin.define({
  id: 'dotfiles.extras.prompt-rail',
  setup: (context) => registerPromptsSidebar(context),
});
