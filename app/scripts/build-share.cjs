const stable = require('./channel-config.cjs')('stable', { APPLE_PI_STABLE_VERSION:process.env.APPLE_PI_STABLE_VERSION });
module.exports = {
  ...stable,
  nsis: { ...stable.nsis, include: 'scripts/share-install.nsh' },
  extraMetadata: { ...stable.extraMetadata, main: 'main/share-entry.cjs',
    applePiUpdateKey: require('node:fs').readFileSync(require('node:path').join(__dirname,'stable-public.txt'),'utf8') },
  files: [...stable.files, '!renderer/assets/fonts/{LemiMuHeYuanTi,PUTUI-Regular}.ttf',
    '!**/{.env*,*.pem,*.key,*.pfx,*.log,*.bak,custom-providers.json,task-index.json,auth.json}'],
  extraResources: [{ from: 'tools', to: 'tools', filter: ['**/*', '**/.*'] }],
  artifactName: 'ApplePi-Full-${version}-win-x64.${ext}',
  directories: {output: 'dist/share'},
};
