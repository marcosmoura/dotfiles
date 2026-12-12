// The sidebar's Skills section: the skills of the session's folder, which ones the session loaded,
// and about what loading each costs.
import { Plugin } from '@opencode/plugin/tui';

import { registerSkillsSidebar } from './src/skills-view.js';

export default Plugin.define({
  id: 'dotfiles.extras.skills',
  setup: (context) => registerSkillsSidebar(context),
});
