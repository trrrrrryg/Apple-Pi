const { releaseConfig } = require('../main/update-policy.cjs');
const pkg = require('../package.json');
function config(channel, env) {
  if (!['preview','stable'].includes(channel)) throw Error('未知版本渠道');
  const stable = channel === 'stable';
  const stableName = '苹果Pi（正式版）';
  const name = stable ? 'pi-desktop-agent-stable' : pkg.name;
  const version = stable ? (env.APPLE_PI_STABLE_VERSION || '1.1.1') : pkg.version;
  if (stable && !/^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(version)) throw Error('正式版版本号需要 x.y.z');
  const build = {
    ...pkg.build,
    appId: stable ? 'com.applepi.desktop.stable' : pkg.build.appId,
    productName: stable ? stableName : pkg.build.productName,
    artifactName: (stable ? stableName : '苹果Pi-内部预览版') + '-${version}-x64.${ext}',
    directories: { output: 'dist/' + channel },
    extraMetadata: {name, version, applePiChannel:channel},
    nsis: {...pkg.build.nsis, shortcutName: stable ? stableName : pkg.build.nsis.shortcutName},
  };
  // Never let the existing preview feed deliver a higher version to stable.
  return releaseConfig(build, stable ? {
    APPLE_PI_UPDATE_URL:env.APPLE_PI_STABLE_UPDATE_URL, APPLE_PI_PUBLISHER:env.APPLE_PI_STABLE_PUBLISHER
  } : env);
}
module.exports = config;
