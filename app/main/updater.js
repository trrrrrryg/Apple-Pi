/**
 * UpdateService —— 软件自动更新服务
 *
 * 正式整合包验证内置发布公钥签名。其他渠道仍使用签名的 HTTPS 更新源。
 * 仅在正式安装版 (app.isPackaged) 下启用，开发版跳过所有更新逻辑。
 *
 * 策略：启动时自动检查 → 用户确认 → 下载 → 空闲时确认安装
 */
import { createRequire } from "node:module";
import { app, dialog } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import policy from './update-policy.cjs';

const require = createRequire(import.meta.url);
import { GithubUpdater, releasesUrl } from './github-update.js';

const STARTUP_CHECK_DELAY_MS = 3000;
const PREFERENCES_FILE = "update-preferences.json";

function compareVersions(left, right) {
  const parse = (value) => {
    const normalized = String(value ?? "").trim().replace(/^v/i, "").split("+", 1)[0];
    const [main, prerelease = ""] = normalized.split("-", 2);
    const parts = main.split(".").map((part) => /^\d+$/.test(part) ? Number(part) : 0);
    return { parts, prerelease };
  };
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.parts.length, b.parts.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (a.parts[index] ?? 0) - (b.parts[index] ?? 0);
    if (delta !== 0) return Math.sign(delta);
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease, undefined, { numeric: true });
}

function isNewerVersion(candidate, current) {
  return Boolean(candidate && current) && compareVersions(candidate, current) > 0;
}

/** releaseNotes 中包含此标记的版本为"必要更新"，用户不可跳过 */
const MANDATORY_UPDATE_MARKER = /\[必要更新\]|#必要更新#/;

/**
 * @param {(channel: string, payload: unknown) => void} sendToRenderer
 * @param {{ isBusy?: () => boolean, confirmBusyRestart?: () => Promise<boolean>, stopAllWork?: () => Promise<void> }} [opts]
 */
export class UpdateService {
  constructor(sendToRenderer, opts = {}) {
    this.sendToRenderer = sendToRenderer;
    this.feedUrl = null;
    this.isBusy = opts.isBusy ?? (() => false);
    this.confirmBusyRestart = typeof opts.confirmBusyRestart === 'function' ? opts.confirmBusyRestart : null;
    this.stopAllWork = typeof opts.stopAllWork === 'function' ? opts.stopAllWork : null;
    this.downloadReady = false;
    this.installOnQuit = false;
    this.releaseNotes = '';
    this.releaseDate = null;
    this.progress = null;
    this.error = null;
    this.downloading = false;
    this.githubOptions = opts.githubOptions;
    this._enabled = false;
    this._disabledReason = null;
    this._checking = false;
    this.checked = false;
    this._latestVersion = null;
    this._latestIsMandatory = false;
    this._notificationsDisabled = false;
    this._pendingUpdateVersion = null;
    this._installPromptOpen = false;
    this._busyRestartPromptOpen = false;
    this._installRequested = false;
    this._prefsLoaded = false;
  }

  registerIpc(ipc) {
    ipc.handle('updater:check', () => this.checkForUpdates());
    ipc.handle('updater:download', () => this.downloadUpdate());
    ipc.handle('updater:install', (_, mode) => mode === 'on-quit' ? this.deferInstall() : this.requestInstallNow());
    ipc.handle('updater:getStatus', async () => { await this.initializing; return this.getStatus(); });
    ipc.handle('updater:getPreferences', async () => { await this.initializing; return this.getPreferences(); });
    ipc.handle('updater:setNotificationsDisabled', (_, { disabled }) => this.setNotificationsDisabled(disabled));
  }

  _preferencesPath() {
    return path.join(app.getPath("userData"), PREFERENCES_FILE);
  }

  /** 加载更新偏好 */
  async _loadPreferences() {
    if (this._prefsLoaded) return;
    this._prefsLoaded = true;
    try {
      const saved = JSON.parse(await fs.readFile(this._preferencesPath(), "utf8"));
      this._notificationsDisabled = saved?.notificationsDisabled === true;
      this._pendingUpdateVersion = typeof saved?.pendingUpdateVersion === "string"
        ? saved.pendingUpdateVersion
        : null;
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn("[UpdateService] 读取偏好失败：", error?.message ?? error);
      this._notificationsDisabled = false;
    }
  }

  /** 持久化更新偏好 */
  async _savePreferences() {
    const targetPath = this._preferencesPath();
    const tmp = `${targetPath}.${process.pid}.tmp`;
    const write = async () => {
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({
        notificationsDisabled: this._notificationsDisabled,
        pendingUpdateVersion: this._pendingUpdateVersion,
      }, null, 2), 'utf8');
      await fs.rename(tmp, targetPath);
    };
    this.pendingSave = (this.pendingSave || Promise.resolve()).catch(() => {}).then(write);
    return this.pendingSave;
  }

  /** 判断是否为必要更新 */
  _isMandatoryUpdate(releaseNotes) {
    if (typeof releaseNotes === "string" && MANDATORY_UPDATE_MARKER.test(releaseNotes)) {
      return true;
    }
    // 也支持在 version 字段前检查（部分发布流程可能在 version 描述中标记）
    return false;
  }

  /**
   * 初始化自动更新服务。
   * - 开发版 (!app.isPackaged) 直接跳过
   * - 安装版注册事件监听，启动后延迟自动检查
   * - 与 NSIS 签名校验共用同一份打包配置
   */
  init() {
    return this.initializing ??= this._initialize();
  }

  async _initialize() {
    if (!app.isPackaged) {
      this._disabledReason = "开发版不检查自动更新";
      console.log("[UpdateService] 开发版，跳过自动更新。");
      return;
    }

    try {
      await this._loadPreferences();
      const pkg = require('../package.json');
      const publicKey = pkg.name === 'pi-desktop-agent-stable' && pkg.applePiChannel === 'stable' && pkg.applePiUpdateKey;
      if (publicKey || this.githubOptions) {
        this.feedUrl = releasesUrl;
        this.backend = new GithubUpdater({
          current:app.getVersion(), publicKey,
          directory:path.join(app.getPath('userData'),'verified-updates'),
          request:(url, options) => require('electron').net.fetch(url, options),
          ...this.githubOptions,
        });
        this.backend.pruneStaleInstallers?.().catch(() => {});
      } else {
        await fs.access(path.join(process.resourcesPath, 'app-update.yml'));
        this.backend = require('electron-updater').autoUpdater;
        this.feedUrl = policy.trustedFeed(await this.backend.configOnDisk.value);
      }
      if (this._pendingUpdateVersion) {
        // A previous process's preference is not proof that this updater has a verified installer.
        this._pendingUpdateVersion = null;
        await this._savePreferences();
      }

      // 配置 autoUpdater
      this.backend.autoDownload = false;
      this.backend.autoInstallOnAppQuit = false;
      this.backend.allowDowngrade = false;

      this._enabled = true;
      this._disabledReason = null;
      this._registerEvents();

      setTimeout(() => {
        this.checkForUpdates().catch(() => {});
      }, STARTUP_CHECK_DELAY_MS).unref();

      console.log("[UpdateService] 已初始化" +
        (this.feedUrl ? `，更新地址：${this.feedUrl}` : "（使用打包内 app-update.yml 配置）") +
        (this._notificationsDisabled ? "，通知已关闭" : ""));
    } catch (error) {
      console.error("[UpdateService] 初始化失败，已禁用自动更新：", error?.message ?? error);
      this._enabled = false;
      this._disabledReason = error.code === 'ENOENT' ? '此安装包未配置已签名的自动更新源' : String(error?.message ?? error);
    }
  }

  /** 注册 autoUpdater 事件监听，通过 sendToRenderer 转发到渲染进程 */
  _registerEvents() {
    this.backend.on("checking-for-update", () => {
      this.error = null;
      this._checking = true;
      this.sendToRenderer("updater:checking", {});
    });

    this.backend.on("update-available", (info) => {
      this._checking = false;
      const version = info.version ?? null;
      if (!isNewerVersion(version, app.getVersion())) {
        console.log("[UpdateService] Ignore stale update metadata:", version, "current:", app.getVersion());
        this._latestVersion = null;
        this._latestIsMandatory = false;
        this.sendToRenderer("updater:not-available", {});
        return;
      }
      this._latestVersion = version;
      this.releaseNotes = info.releaseNotes || "";
      this.releaseDate = info.releaseDate || null;
      const isMandatory = this._isMandatoryUpdate(info.releaseNotes ?? info.releaseName ?? "");
      this._latestIsMandatory = isMandatory;

      // 关闭通知时，设置页仍可通过 getStatus 读取更新详情。
      if (!isMandatory && this._notificationsDisabled) {
        console.log("[UpdateService] 发现更新 v" + (info.version ?? "?") + "，但通知已关闭（非必要更新），静默跳过。");
        return;
      }

      this.sendToRenderer("updater:available", {
        version: info.version ?? null,
        releaseNotes: info.releaseNotes ?? null,
        releaseDate: info.releaseDate ?? null,
        isMandatory,
      });
    });

    this.backend.on("update-not-available", () => {
      this.checked = true;
      this.releaseNotes = "";
      this.releaseDate = null;
      this._checking = false;
      this._latestVersion = null;
      this._latestIsMandatory = false;
      this.sendToRenderer("updater:not-available", {});
    });

    this.backend.on("download-progress", (progress) => {
      this.progress = progress;
      this.sendToRenderer("updater:download-progress", {
        percent: progress.percent ?? 0,
        bytesPerSecond: progress.bytesPerSecond ?? 0,
        transferred: progress.transferred ?? 0,
        total: progress.total ?? 0,
      });
    });

    this.backend.on("update-downloaded", (info) => {
      const version = info.version ?? this._latestVersion;
      if (!isNewerVersion(version, app.getVersion())) {
        console.log("[UpdateService] Ignore stale downloaded update:", version, "current:", app.getVersion());
        return;
      }
      this._latestVersion = version;
      this._pendingUpdateVersion = this._latestVersion;
      this.downloading = false;
      this.downloadReady = true;
      this.sendToRenderer("updater:downloaded", {
        version: info.version ?? this._latestVersion ?? null,
      });
      void this._savePreferences().catch((error) => {
        console.warn("[UpdateService] Failed to save pending update state:", error?.message ?? error);
      });
      void this._promptForDownloadedUpdate(this._pendingUpdateVersion).catch(error => {
        console.error("更新提示失败", error.message);
        if (!this._installRequested) this.deferInstall();
      });
    });

    this.backend.on("error", (error) => {
      this._checking = false;
      const message = String(error?.message ?? error ?? "更新检查失败");
      // 网络错误、服务器未配置等场景下静默处理，不向用户弹错误
      console.warn("[UpdateService] 更新错误：", message);
      this.error = message;
      this.downloading = false;
      this.sendToRenderer("updater:error", {
        message,
        isNetwork: /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ERR_INTERNET|network|offline/i.test(message),
      });
    });
  }

  async _promptForDownloadedUpdate(version) {
    if (!version || this._installPromptOpen || this._installRequested) return;
    this._installPromptOpen = true;
    try {
      const result = await dialog.showMessageBox({
        type: "info",
        buttons: ["立即重启更新", "退出后安装"],
        defaultId: this.isBusy() ? 1 : 0,
        cancelId: 1,
        noLink: true,
        message: "更新已下载并通过验证",
        detail: "版本 " + version + " 已就绪。退出后安装会等到完全退出应用，收起到托盘不会触发安装。任务运行期间将延后安装。",
      });

      if (result.response === 0) {
        if (!this.isBusy()) {
          this.quitAndInstall();
        } else if (this.confirmBusyRestart) {
          const res = await this.requestInstallNow();
          if (res?.cancelled && !this._installRequested) this.deferInstall();
        } else {
          this.deferInstall();
        }
      } else {
        this.deferInstall();
      }
    } finally {
      this._installPromptOpen = false;
    }
  }

  /** 手动触发更新检查 */
  async checkForUpdates() {
    if (!this._enabled) {
      return { enabled: false, reason: this._disabledReason || '正在检查更新配置' };
    }
    try {
      const result = await this.backend.checkForUpdates();
      const version = result?.updateInfo?.version ?? null;
      return {
        enabled: true,
        releaseNotes:this.releaseNotes, releaseDate:this.releaseDate, isMandatory:this._latestIsMandatory,
        updateAvailable: isNewerVersion(version, app.getVersion()),
        version,
      };
    } catch (error) {
      const message = String(error?.message ?? error);
      if (/ERR_INTERNET|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|offline/i.test(message)) {
        return { enabled: true, updateAvailable: false, error: "网络连接失败，请稍后重试" };
      }
      return { enabled: true, updateAvailable: false, error: message };
    }
  }

  /** 下载已发现的更新 */
  async downloadUpdate() {
    if (!this._enabled) {
      throw new Error("当前为开发版或未配置更新服务器");
    }
    if (this.downloading || this.downloadReady || this._checking || !this._latestVersion) throw Error("请先检查可用更新");
    this.downloading = true;
    this.progress = null;
    this.error = null;
    try {
      await this.backend.downloadUpdate();
      return { ok: true };
    } catch (error) {
      this.downloading = false;
      throw new Error(`下载更新失败：${error?.message ?? error}`);
    }
  }

  deferInstall() {
    if (!this.downloadReady || this._installRequested) throw Error("没有可延后安装的更新");
    this.installOnQuit = true;
    if (!this.backend.installAfterExit) this.backend.autoInstallOnAppQuit = true;
    this.sendToRenderer("updater:install-deferred", {version:this._pendingUpdateVersion,installOnQuit:true});
    return {ok:true};
  }

  onFinalQuit() {
    if ((!this.installOnQuit && !this._installRequested) || !this.backend?.installAfterExit || this.handedOff) return;
    this.handedOff = true;
    this.installOnQuit = false;
    if (!this.backend.installAfterExit(this._installRequested)) dialog.showErrorBox('苹果Pi', '无法启动安装程序，请重新下载。');
  }

  /** 响应用户点击立即重启安装：若正在运行任务且已配置确认弹窗，先弹窗询问是否终止任务并重启 */
  async requestInstallNow() {
    if (!this._enabled) {
      throw new Error("当前为开发版或未配置更新服务器");
    }
    if (!this.downloadReady) throw new Error('请先下载通过验证的新版本');
    if (!this.isBusy() || !this.confirmBusyRestart) return this.quitAndInstall();
    if (this._busyRestartPromptOpen) return { ok: false, cancelled: true };
    this._busyRestartPromptOpen = true;
    try {
      const confirmed = await this.confirmBusyRestart();
      if (!confirmed) return { ok: false, cancelled: true };
      if (this.stopAllWork) {
        try { await this.stopAllWork(); } catch {}
      }
      return this.quitAndInstall({ force: true });
    } finally {
      this._busyRestartPromptOpen = false;
    }
  }

  /** 退出并安装已下载的更新 */
  quitAndInstall({ force = false } = {}) {
    if (!this._enabled) {
      throw new Error("当前为开发版或未配置更新服务器");
    }
    if (!this.downloadReady) throw new Error('请先下载通过验证的新版本');
    if (!force && this.isBusy()) throw new Error('请等待任务和终端命令结束后安装');
    if (this._installRequested) return { ok: true };
    this.installOnQuit = false;
    this._installRequested = true;
    this.sendToRenderer('updater:installing', { version: this._pendingUpdateVersion });
    setImmediate(() => this.backend.installAfterExit ? app.quit() : this.backend.quitAndInstall(false, true));
    return { ok: true };
  }

  /** 更新安装已请求时，主进程应避免被长时间的普通退出清理阻塞。 */
  isInstallRequested() {
    return this._installRequested;
  }

  /** 返回当前更新服务状态 */
  getStatus() {
    return {
      enabled: this._enabled,
      disabledReason: this._disabledReason,
      feedUrl: this.feedUrl,
      checking: this._checking, checked:this.checked,
      releaseNotes:this.releaseNotes, releaseDate:this.releaseDate, downloading:this.downloading,
      progress:this.progress, installOnQuit:this.installOnQuit, error:this.error,
      latestVersion: this._latestVersion,
      latestIsMandatory: this._latestIsMandatory,
      notificationsDisabled: this._notificationsDisabled,
      pendingUpdateVersion: this._pendingUpdateVersion,
      currentVersion: app.getVersion(),
    };
  }

  /** 返回更新偏好 */
  getPreferences() {
    return {
      notificationsDisabled: this._notificationsDisabled,
    };
  }

  /** 设置是否关闭更新通知 */
  async setNotificationsDisabled(disabled) {
    this._notificationsDisabled = disabled === true;
    await this._savePreferences();
    // 推送最新偏好到渲染进程
    this.sendToRenderer("updater:preferences", this.getPreferences());
    return this.getPreferences();
  }
}
