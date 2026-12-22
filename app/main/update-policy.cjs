function trustedFeed(config) {
  const owners = [config?.publisherName].flat();
  if (!owners.length || owners.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('缺少更新签名发布者，自动更新已停用');
  }
  let url;
  try { url = new URL(config.url); } catch { throw new Error('更新地址无效'); }
  if (config.provider !== 'generic' || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('更新源必须使用不含凭证的 HTTPS 目录地址');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

function releaseConfig(build, environment) {
  const url = environment.APPLE_PI_UPDATE_URL?.trim();
  const publisherName = environment.APPLE_PI_PUBLISHER?.trim();
  if (!publisherName && !url) return { ...build, publish: null };
  const provider = 'generic';
  return {
    ...build,
    forceCodeSigning: true,
    win: { ...build.win, verifyUpdateCodeSignature: true, signtoolOptions: { publisherName } },
    publish: { provider, url: trustedFeed({ provider, url, publisherName }) },
  };
}

module.exports = { trustedFeed, releaseConfig };
