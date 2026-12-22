import { createUpdateInstall } from './update-install.js';

export function initializeUpdates(api, openPage) {
  const byId = id => document.getElementById(id);
  const badge = byId('update-banner');
  const check = byId('btn-check-update');
  const download = byId('btn-update-download');
  const status = byId('update-status');
  const progress = byId('update-progress-bar');
  const percent = byId('update-progress-text');
  const toggle = byId('toggle-update-notifications');
  const installer = createUpdateInstall({status,download,install:()=>api.installUpdate()});
  let state = {};
  let revision = 0;
  function render(change) {
    revision++;
    state = {...state,...change};
    const {currentVersion,latestVersion,notificationsDisabled,latestIsMandatory,downloading,checking,error} = state;
    const visible = !!latestVersion && (!notificationsDisabled || latestIsMandatory);
    badge.classList.toggle('hidden', !visible);
    badge.setAttribute('aria-hidden', String(!visible));
    badge.title = latestVersion ? '查看新版本 v' + latestVersion : '';
    toggle.classList.toggle('is-enabled', !!notificationsDisabled);
    toggle.setAttribute('aria-checked',String(!!notificationsDisabled));
    byId('update-current').textContent = currentVersion ? 'v' + currentVersion : '—';
    byId('update-latest').textContent = latestVersion ? 'v' + latestVersion :
      state.checked && currentVersion && !error ? 'v' + currentVersion : '—';
    const date = Date.parse(state.releaseDate);
    byId('update-release-date').textContent = Number.isFinite(date) ? new Date(date).toLocaleDateString('zh-CN') : '';
    byId('update-release-notes').textContent = state.releaseNotes || (latestVersion ? '此版本没有附加说明。' : '暂无新版本说明');
    const value = Math.min(100, Math.max(0, state.progress?.percent || 0));
    progress.classList.toggle('hidden', !downloading);
    percent.classList.toggle('hidden', !downloading);
    progress.value = value;
    percent.textContent = Math.floor(value) + '%';
    if (state.pendingUpdateVersion) {
      check.classList.add('hidden');
      if (!installer.ready) installer.downloaded(state.pendingUpdateVersion,latestIsMandatory);
      if (state.installOnQuit) status.textContent = '将在完全退出苹果Pi后安装。收起到托盘不会触发安装。';
      return;
    }
    check.disabled = !state.enabled || !!checking || !!downloading;
    download.classList.toggle('hidden', !latestVersion || !!downloading);
    download.disabled = check.disabled;
    download.textContent = error ? '重新下载' : '下载安装';
    status.textContent = !state.enabled ? state.disabledReason || '此版本未开启自动更新' :
      checking ? '正在检查更新…' : downloading ? value === 100 ? '正在验证安装包…' : '正在下载更新…' :
      error ? String(error).slice(0,220) : latestVersion ? '发现新版本 v' + latestVersion :
      state.checked ? '已是最新版本' : '启动后会自动检查更新';
  }
  async function refresh() {
    const before = revision;
    try {
      const snapshot = await api.getUpdateStatus();
      if (before === revision) render(snapshot);
      else if (!state.currentVersion && snapshot.currentVersion) render({currentVersion:snapshot.currentVersion});
    } catch { status.textContent = '获取更新状态失败，请稍后重试'; }
  }
  badge.onclick = byId('btn-open-updates').onclick = openPage;
  const checking = () => render({checking:true,error:null});
  const available = info => render({enabled:true,checked:true,checking:false,error:null,
    latestVersion:info.version,releaseNotes:info.releaseNotes,releaseDate:info.releaseDate,latestIsMandatory:!!info.isMandatory});
  const current = () => render({checked:true,checking:false,latestVersion:null,releaseNotes:'',releaseDate:null,error:null});
  const failed = e => render({checking:false,downloading:false,error:e?.message || '更新失败，请稍后重试'});
  api.onUpdateChecking(checking);
  api.onUpdateAvailable(available);
  api.onUpdateNotAvailable(current);
  api.onUpdateDownloadProgress(progress=>render({downloading:true,progress}));
  api.onUpdateDownloaded(info=>render({downloading:false,pendingUpdateVersion:info.version,latestVersion:info.version}));
  api.onUpdateInstallDeferred?.(()=>render({installOnQuit:true}));
  api.onUpdateError(failed);
  api.onUpdatePreferences(prefs => { render(prefs); void refresh(); });
  check.onclick = async () => {
    checking();
    try {
      const result = await api.checkForUpdates();
      if (!result.enabled) render({enabled:false,disabledReason:result.reason,checking:false});
      else if (result.error) failed({message:result.error});
      else if (result.updateAvailable) available(result);
      else current();
    } catch (e) { failed(e); }
  };
  download.onclick = async () => {
    if (installer.ready) return installer.restart();
    render({downloading:true,progress:null,error:null});
    try { await api.downloadUpdate(); }
    catch (e) { failed({message:e.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,'')}); }
  };
  toggle.onclick = async () => {
    toggle.disabled = true;
    try { render(await api.setUpdateNotificationsDisabled(!state.notificationsDisabled)); await refresh(); }
    catch { status.textContent = '更新通知偏好保存失败'; }
    finally { toggle.disabled = false; }
  };
  refresh();
  return refresh;
}
