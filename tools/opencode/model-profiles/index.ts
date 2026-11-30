// Server entry. It registers the quota RPC the sidebar calls; exporting
// "./tui" beside this file makes OpenCode load the terminal plugin too, so a
// single line in `plugins` loads both halves.
import { serverPlugin } from './src/server.js';

export default serverPlugin;
