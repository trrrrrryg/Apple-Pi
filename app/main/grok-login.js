import { createRequire } from 'node:module';

// The SDK uses global fetch for device grants, refresh and Responses.
// Route only the official xAI endpoints through Chromium's system proxy.
export function withXaiNetwork(original, systemFetch) {
  return (input, init) => {
    let url;
    try { url = new URL(input?.url ?? input); }
    catch { return original(input, init); }
    if (url.username || url.password || !(
      (url.origin === 'https://auth.x.ai' && ['/oauth2/device/code','/oauth2/token'].includes(url.pathname)) ||
      (url.origin === 'https://api.x.ai' && url.pathname.startsWith('/v1/'))
    )) return original(input, init);
    return systemFetch(input, {...init, credentials:'omit', redirect:'error'});
  };
}

if (process.type === 'browser' && process.versions.electron) {
  const {session} = createRequire(import.meta.url)('electron');
  globalThis.fetch = withXaiNetwork(globalThis.fetch, (input, init) =>
    session.fromPartition('apple-pi-xai').fetch(input, init));
}

// Login and token persistence belong to the SDK. Only the short-lived user
// code and the verified host are needed by the settings view.
export async function loginGrok(service, openBrowser) {
  if (service.grokLogin || service.grokSaving) throw Error('正在更改 Grok 连接，请稍候。');
  const controller = new AbortController();
  service.grokLogin = controller;
  const {signal} = controller;
  let browserFailed = false;
  try {
    const runtime = await service._ensureRuntime();
    signal.throwIfAborted();
    await runtime.models.login('xai', 'oauth', {
      signal,
      notify(event) {
        if (signal.aborted || event.type !== 'device_code') return;
        const url = new URL(event.verificationUri);
        if (url.protocol !== 'https:' || url.username || url.password || url.port ||
            !/^(?:[a-z0-9-]+\.)*(?:x\.ai|grok\.com)$/.test(url.hostname)) {
          throw Error('untrusted verification address');
        }
        service.sendToRenderer('agent:grokDevice', {
          code: event.userCode, host: url.hostname,
        });
        void openBrowser(url.href).catch(() => {
          browserFailed = true;
          controller.abort();
        });
      },
    });
    await runtime.removeRuntimeApiKey('xai', {allowNetwork:false});
    return {ok:true};
  } catch (error) {
    if (browserFailed) throw Error('无法打开默认浏览器，请检查浏览器设置后重试。');
    if (signal.aborted) return {ok:false,cancelled:true};
    if (/expired|timed out/i.test(error.message)) throw Error('Grok 授权码已过期，请重新登录。');
    if (/denied/i.test(error.message)) throw Error('Grok 授权已被拒绝。');
    const status = /HTTP (\d{3})/.exec(error.message)?.[1];
    if (status) throw Error(`Grok 授权服务返回 HTTP ${status}，请检查网络或稍后重试。`);
    if (/fetch failed|net::|timeout|ENOTFOUND|ECONN/i.test(error.message + ' ' + error.cause?.code))
      throw Error('无法连接 auth.x.ai，请检查网络和系统代理后重试。');
    throw Error('Grok 登录失败，请检查网络和账号权限后重试。');
  } finally {
    service.grokLogin = null;
  }
}
