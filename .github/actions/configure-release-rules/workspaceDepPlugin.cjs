const fs = require('node:fs');

module.exports = {
  analyzeCommits(pluginConfig, context) {
    const entry = lookupWorkspace(pluginConfig, context);
    return entry ? entry.release : null;
  },
  generateNotes(pluginConfig, context) {
    const entry = lookupWorkspace(pluginConfig, context);
    if (!entry?.files?.length) return '';
    const bullets = entry.files.map((file) => `* **${file}:** updated`).join('\n');
    return `### Dependencies\n\n${bullets}`;
  },
};

function lookupWorkspace(pluginConfig, context) {
  if (!context?.cwd) return undefined;
  const key = fs.existsSync(context.cwd) ? fs.realpathSync(context.cwd) : context.cwd;
  return pluginConfig?.byDir?.[key];
}
