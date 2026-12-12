// Server entry. It registers the quota RPC the sidebar section calls, so credentials stay in the
// server process; exporting "./tui" beside it makes OpenCode load the section too.
import { serverPlugin } from './src/server.js';

export default serverPlugin;
