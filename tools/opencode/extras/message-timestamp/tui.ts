// Times on the session transcript's messages: above each sent prompt, and at the end of each
// finished answer's footer.
import { Plugin } from '@opencode/plugin/tui';

import { registerTimestamps } from './src/timestamps-view.js';

export default Plugin.define({
  id: 'dotfiles.extras.message-timestamp',
  setup: (context) => registerTimestamps(context),
});
