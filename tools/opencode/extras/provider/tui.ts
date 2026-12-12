// The sidebar's Provider section: the provider behind the prompt's selected model, the speed of the
// session's latest answer and the provider's quota.
import { Plugin } from '@opencode/plugin/tui';

import { registerQuotaSidebar } from './src/quota-view.js';

export default Plugin.define({
  id: 'dotfiles.extras.provider',
  setup: (context) => registerQuotaSidebar(context),
});
