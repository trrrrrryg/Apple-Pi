import { app, clipboard, dialog, nativeImage } from "electron";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getTokenUsage } from "./token-usage.js";
import { getEnvironmentStatus } from "./environment-service.js";
import { historyPage } from './history-page.js';
import { extractSessionEvents, historyFromSessionEvents } from "./session-history.js";
import { removeLegacyStyle } from "./reply-style.js";
import { createImageHistoryReader, findHistoryImage, parseChatImage } from "./chat-images.js";

const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
const PASTED_IMAGE_EXTENSIONS = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"],
  ["image/bmp", ".png"],
]);
const ALLOWED_CLIPBOARD_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

function formatPasteTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseImageDataUrl(dataUrl) {
  const raw = String(dataUrl ?? "");
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/i.exec(raw);
  if (!match) return null;
  const mimeType = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], "base64");
  return { mimeType, buffer };
}

function readClipboardWindowsFilePath() {
  if (process.platform !== "win32") return null;
  try {
    const raw = clipboard.readBuffer("FileNameW");
    if (!raw || raw.length < 4) return null;
    const decoded = raw.toString("ucs2").replace(/\0+$/, "").trim();
    if (!decoded) return null;
    const ext = path.extname(decoded).toLowerCase();
    return ALLOWED_CLIPBOARD_IMAGE_EXTS.has(ext) ? decoded : null;
  } catch {
    return null;
  }
}

export async function savePastedImageBuffer(buffer, mimeType = "image/png", preferredName = "", baseDir = null) {
  let targetMime = String(mimeType || "image/png").toLowerCase();
  let outputBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (!outputBuffer.length) throw new Error("剪贴板图片内容为空");
  if (outputBuffer.length > MAX_PASTED_IMAGE_BYTES) {
    throw new Error("粘贴的图片过大，最大支持 10 MB");
  }

  let ext = PASTED_IMAGE_EXTENSIONS.get(targetMime);
  if (!ext || targetMime === "image/bmp") {
    const converted = nativeImage.createFromBuffer(outputBuffer);
    if (converted.isEmpty()) throw new Error(`不支持的图片格式：${targetMime}`);
    outputBuffer = converted.toPNG();
    if (outputBuffer.length > MAX_PASTED_IMAGE_BYTES) {
      throw new Error("转换后的图片过大，最大支持 10 MB");
    }
    ext = ".png";
  }

  const rootDir = baseDir || path.join(app.getPath("userData"), "pasted-images");
  await fs.mkdir(rootDir, { recursive: true });
  const rawBase = path.basename(String(preferredName || ""), path.extname(String(preferredName || "")))
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .trim();
  const useCustomBase = rawBase && !/^image$/i.test(rawBase) && rawBase.length <= 48;
  const stem = useCustomBase
    ? `${rawBase}-${randomBytes(2).toString("hex")}`
    : `粘贴图片-${formatPasteTimestamp()}-${randomBytes(2).toString("hex")}`;
  const targetPath = path.join(rootDir, `${stem}${ext}`);
  await fs.writeFile(targetPath, outputBuffer);
  return targetPath;
}

function stripPreviewPromptSuffixes(text) {
  return removeLegacyStyle(String(text ?? ""))
    .replace(/\n*<pi-mermaid-tool-requirement>[\s\S]*?<\/pi-mermaid-tool-requirement>/g, "")
    .replace(/\n*<pi-mermaid-code-requirement>[\s\S]*?<\/pi-mermaid-code-requirement>/g, "")
    .replace(/\n*<apple-pi-plan-required>[\s\S]*?<\/apple-pi-plan-required>/g, "")
    .replace(/\n*<apple-pi-selected-skills>[\s\S]*?<\/apple-pi-selected-skills>/g, "")
    .replace(/\n*<apple-pi-cua-active>[\s\S]*?<\/apple-pi-cua-active>/g, "")
    .replace(/\n*<team_collaboration_mode>[\s\S]*?<\/team_collaboration_mode>/g, "")
    .trim();
}

export function registerSessionIpc({ ipcMain, handleAgent, taskIndexService, getWindow, getAttachmentMetadata,
  send, runTerminalCommand, stopTerminalCommand, getAppVersionInfo }) {
  ipcMain.handle("stats:getTokenUsage", () => getTokenUsage(path.join(app.getPath("userData"), "sessions")));
  ipcMain.handle("tasks:loadIndex", async () => taskIndexService.load());
  ipcMain.handle("tasks:saveIndex", async (_event, index) => taskIndexService.save(index));
  ipcMain.handle("tasks:recoverMissingSessions", async () => taskIndexService.recoverMissingSessions());
  ipcMain.handle("tasks:previewHistory", async (_event, { sessionFile, page } = {}) => {
    if (typeof sessionFile !== "string" || !sessionFile.trim()) return null;
    const sessionsRoot = path.resolve(app.getPath("userData"), "sessions");
    const target = path.resolve(sessionFile);
    const rel = path.relative(sessionsRoot, target);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !target.toLowerCase().endsWith(".jsonl")) return null;
    try {
      const raw = await fs.readFile(target, "utf8");
      const history = historyFromSessionEvents(extractSessionEvents(raw), stripPreviewPromptSuffixes);
      return page ? historyPage(["preview", target], history, page.cursor) : history;
    } catch {
      return null;
    }
  });

  handleAgent("agent:createSession", async (agentService, _e, opts) => {
    const session = await agentService.createSession(opts);
    const rt = agentService.getRuntime(opts?.taskId);
    return { ok: true, ...agentService.getSessionInfo(session),
      resumable: Boolean(rt && !rt.isBusy() && agentService.turnJournal?.record(rt).data.checkpoint) };
  });

  handleAgent("agent:deleteSessionFile", async (agentService, _e, { sessionFile }) => {
    return agentService.deleteSessionFile(sessionFile);
  });
  handleAgent("agent:restoreDeletedSessionFile", async (agentService, _e, { trashPath, sessionFile }) => {
    return agentService.restoreDeletedSessionFile(trashPath, sessionFile);
  });

  ipcMain.handle("dialog:selectProjectFolder", async () => {
    const result = await dialog.showOpenDialog(getWindow(), {
      title: "选择项目文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  ipcMain.handle("dialog:selectAttachments", async () => {
    const result = await dialog.showOpenDialog(getWindow(), {
      title: "选择附件",
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled) return [];
    const attachments = await Promise.all(result.filePaths.map((filePath) => getAttachmentMetadata(filePath)));
    return attachments.filter(Boolean);
  });

  ipcMain.handle("attachments:savePastedImage", async (_event, { dataUrl, mimeType, name } = {}) => {
    const parsed = parseImageDataUrl(dataUrl);
    if (!parsed) throw new Error("无法识别粘贴的图片数据");
    const savedPath = await savePastedImageBuffer(parsed.buffer, mimeType || parsed.mimeType, name);
    return getAttachmentMetadata(savedPath);
  });

  ipcMain.handle("attachments:readClipboardImage", async () => {
    const image = clipboard.readImage();
    if (image && !image.isEmpty()) {
      const pngBuffer = image.toPNG();
      if (pngBuffer.length > 0) {
        const savedPath = await savePastedImageBuffer(pngBuffer, "image/png", "");
        const meta = await getAttachmentMetadata(savedPath);
        return meta ? [meta] : [];
      }
    }
    const copiedFilePath = readClipboardWindowsFilePath();
    if (copiedFilePath) {
      try {
        const meta = await getAttachmentMetadata(copiedFilePath);
        if (meta) return [meta];
      } catch { /* Ignore unavailable clipboard path. */ }
    }
    return [];
  });

  ipcMain.handle("attachments:resolvePaths", async (_event, { filePaths } = {}) => {
    const paths = Array.isArray(filePaths) ? filePaths.filter((item) => typeof item === "string" && item.trim()) : [];
    const attachments = await Promise.all(paths.slice(0, 20).map(async (filePath) => {
      try {
        return await getAttachmentMetadata(filePath);
      } catch {
        return null;
      }
    }));
    return attachments.filter(Boolean);
  });

  const reportAgentError = (taskId, error) => {
    const message = String(error?.message ?? error);
    send("agent:error", taskId ? { taskId, message } : message);
  };

  function task(service,id) {
    const rt = id && service.getRuntime(id);
    if (!rt?.session || rt.taskId !== id || rt.disposal) throw Error("请先打开对应任务");
    return rt;
  }
  handleAgent("agent:review", (s,_e,id) => s.turnJournal.review(task(s,id)));
  handleAgent("agent:preview", (s,_e,id,fileId) => s.turnJournal.preview(task(s,id),fileId));
  handleAgent("agent:restore", (s,_e,id,fileId) => s.turnJournal.restore(task(s,id),fileId));
  handleAgent("agent:recover", (s,_e,id) => {
    const rt = task(s,id);
    const {checkpoint: cp,timeline} = s.turnJournal.record(rt).data;
    if (!cp || rt.isBusy()) throw Error("此任务当前不可继续");
    const steps = timeline.filter(e=>e.time>=cp.started).slice(0,12).reverse().map(e=>[e.label,e.detail,e.status].filter(Boolean).join(" · "));
    const instruction = [
      "从上次中断处继续，先核对会话记录和文件现状。以下记录仅供核对，工具开始不代表完成。不要重复已完成的写入或外部操作，结果不确定时先询问。",
      ...(cp.plan || []).map(row=>row.status+" · "+row.text), ...steps, "原任务要求：", cp.text
    ].join("\n");
    s.prompt(instruction,cp.paths,{taskId:id, originalIntentText:cp.text, recoveryPoint:{...cp,resuming:true},
      mcpServerIds:cp.mcpServerIds,skillIds:cp.skillIds,teamCollab:cp.teamCollab === true})
      .catch(error=>reportAgentError(id,error));
    return {ok:true};
  });

  handleAgent("agent:prompt", async (agentService, _e, { text, filePaths, executionScope, taskId } = {}) => {
    const targetTaskId = taskId ?? executionScope?.taskId ?? agentService.activeTaskId;
    // Admission failures reject this invocation; an accepted turn completes through task events.
    agentService.prompt(text, filePaths, { ...executionScope, recoveryPoint: null, taskId: targetTaskId })
      .catch((error) => reportAgentError(targetTaskId, error));
    return { ok: true };
  });

  handleAgent("agent:control", async (service, _, { taskId, action, text, filePaths }) => {
    const runtime = service.getRuntime(taskId);
    if (!taskId || runtime?.taskId !== taskId || runtime.status !== "running" || runtime.abortRequested)
      throw new Error("本轮已结束或尚未开始");
    if (action === "steer") {
      const cleanText = typeof text === "string" ? text.trim() : "";
      const paths = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === "string" && p.trim()) : [];
      if ((!cleanText && !paths.length) || cleanText.length > 16000 || !runtime.session.isStreaming) {
        throw new Error(paths.length ? "仅可向运行中的任务追加文字或附件（文字不超过 16000 字）" : "仅可向运行中的任务追加 1–16000 字");
      }
      if (paths.length) {
        const { fileText, images } = await service._prepareAttachments(paths);
        if (runtime.status !== "running" || runtime.abortRequested || !runtime.session?.isStreaming) {
          throw new Error("本轮已结束或尚未开始");
        }
        const steerText = [cleanText, fileText].filter(Boolean).join("\n\n") || "请查看所附图片。";
        await runtime.session.steer(steerText, images.length ? images : undefined);
      } else {
        await runtime.session.steer(cleanText);
      }
    } else if (action === "pause" && !runtime.pauseGate) {
      runtime.pauseGate = new Promise(resolve => {
        runtime.resumeTurn = () => {
          runtime.pauseGate = runtime.resumeTurn = null;
          resolve();
        };
      });
    } else if (action === "resume") runtime.resumeTurn?.();
    return { paused: Boolean(runtime.pauseGate) };
  });

  handleAgent("agent:abort", async (agentService, _e, { taskId } = {}) => {
    const rt = agentService.getRuntime(taskId);
    if (rt) rt.manualStop = true;
    const result = await agentService.abort(taskId ?? null);
    return { ok: true, cancelledQueue: result?.cancelledQueue === true };
  });

  handleAgent("agent:continue", async (agentService, _e, { taskId } = {}) => {
    const targetTaskId = taskId ?? agentService.activeTaskId;
    agentService.continue(targetTaskId).catch((error) => reportAgentError(targetTaskId, error));
    return { ok: true };
  });

  handleAgent("agent:getState", async (agentService, _e, { taskId } = {}) => {
    return agentService.getState(taskId);
  });
  handleAgent("agent:prewarmConnection", async (agentService) => {
    return agentService.prewarmActiveModelConnection();
  });

  handleAgent("agent:getHistory", async (agentService, _e, { taskId, page } = {}) => {
    const history = agentService.getHistory(taskId);
    if (!page) return history;
    const runtime = agentService.getRuntime(taskId);
    return historyPage([taskId, runtime?.sessionFile, runtime?.createdAt], history, page.cursor);
  });
  handleAgent("agent:getHistoryForSession", async (agentService, _event, { sessionFile } = {}) => {
    return agentService.getHistoryForSessionFile(sessionFile);
  });
  const readImageHistory = createImageHistoryReader();
  handleAgent("agent:getChatImage", async (agentService, _event, { taskId, sessionFile, id } = {}) => {
    if (!/^[a-f0-9]{64}$/.test(id || "")) throw new Error("无效的图片标识");
    const runtime = typeof taskId === "string" && taskId ? agentService.getRuntime(taskId) : null;
    const found = runtime && runtime.taskId === taskId ? findHistoryImage(agentService.getHistory(taskId), id) : null;
    if (found) return found;
    if (typeof sessionFile !== "string" || !sessionFile.trim()) return null;
    const history = await readImageHistory(sessionFile, file => agentService.getHistoryForSessionFile(file));
    return findHistoryImage(history, id);
  });
  ipcMain.handle("chat:saveImage", async (_event, dataUrl) => {
    const image = parseChatImage(dataUrl);
    const result = await dialog.showSaveDialog(getWindow(), {
      title: "保存图片", defaultPath: `图片.${image.extension}`,
      filters: [{ name: image.mimeType, extensions: [image.extension] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    await fs.writeFile(result.filePath, image.buffer);
    return { ok: true };
  });
  ipcMain.handle("chat:copyImage", async (_event, dataUrl) => {
    const image = parseChatImage(dataUrl);
    const native = nativeImage.createFromBuffer(image.buffer);
    if (native.isEmpty()) return { ok: false };
    clipboard.writeImage(native);
    return { ok: true };
  });

  handleAgent("agent:getConversationInfo", async (agentService) => agentService.getConversationInfo());
  ipcMain.handle("terminal:run", (event, payload) => runTerminalCommand(event, payload));
  ipcMain.handle("terminal:stop", (_event, { requestId } = {}) => stopTerminalCommand(requestId));
  ipcMain.handle("app:getVersion", async () => getAppVersionInfo());
  ipcMain.handle("app:getEnvironmentStatus", async () => getEnvironmentStatus({
    appVersion: app.getVersion(),
    appPath: app.getAppPath(),
  }));
  handleAgent("agent:compactConversation", async (agentService, _e, { taskId } = {}) => agentService.compactConversation(taskId ?? null));
  handleAgent("agent:copyConversation", async (agentService, _event, { scope } = {}) => {
    clipboard.writeText(agentService.getConversationText(scope));
    return { ok: true };
  });
  handleAgent("agent:exportConversation", async (agentService, _event, { format, title } = {}) => {
    const exported = agentService.getConversationExport(format);
    const extension = exported.format === "json" ? "json" : "md";
    const baseName = String(title || "Pi 对话").replace(/[\\/:*?\"<>|]/g, "_").trim().slice(0, 80) || "Pi 对话";
    const result = await dialog.showSaveDialog(getWindow(), {
      title: "导出对话",
      defaultPath: `${baseName}.${extension}`,
      filters: [{ name: exported.format === "json" ? "JSON 文件" : "Markdown 文件", extensions: [extension] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    await fs.writeFile(result.filePath, exported.content, "utf8");
    return { ok: true, filePath: result.filePath };
  });

}

