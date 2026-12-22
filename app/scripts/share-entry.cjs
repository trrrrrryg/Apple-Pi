// Private tools for this process and its children only.
const path = require('node:path');
const tools = path.join(process.resourcesPath, 'tools');
process.env.PATH = [tools, path.join(tools, 'git', 'cmd'), path.join(tools, 'git', 'bin'), process.env.PATH].filter(Boolean).join(path.delimiter);
import('./index.js').catch(error => {
  console.error(error);
  require('electron').app.exit(1);
});
