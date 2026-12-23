import { beginToolEdit, finishToolEdit } from "./change-review-service.js";

import { fileIdentity, serialWrite } from "./write-lane.js";

async function checkpoint(runtime, signal) {
  while (runtime.pauseGate && !runtime.abortRequested && !signal?.aborted) {
    let wake;
    const abort = new Promise(resolve => { wake = () => resolve(); });
    signal?.addEventListener("abort", wake, { once: true });
    try { await Promise.race([runtime.pauseGate, abort]); }
    finally { signal?.removeEventListener("abort", wake); }
  }
  if (runtime.abortRequested || signal?.aborted) throw new Error("用户已停止当前轮执行");
}

export function installTurnControls(session, runtime, getJournal = () => null) {
  const agent = session.agent;
  const original = agent.transformContext;
  agent.transformContext = async (messages, signal) => {
    await checkpoint(runtime, signal);
    return original ? original.call(agent, messages, signal) : messages;
  };
  const previous = agent.beforeToolCall;
  const wrapped = new WeakSet();
  function protectTools() {
    for (const tool of agent.state?.tools ?? []) {
      if (wrapped.has(tool.execute) || !["edit", "write", "bash", "ssh_exec"].includes(tool.name)) continue;
      const execute = tool.execute;
      tool.execute = async function(id, args, signal, ...rest) {
        if ((tool.name === "bash" || tool.name === "ssh_exec") && runtime.forbidCommands) throw new Error("用户禁止执行命令");
        const targetPath = tool.name === "ssh_exec" ? null : args?.path;
        const key = tool.name === "bash" || tool.name === "ssh_exec" || !targetPath ? null : await fileIdentity(runtime.cwd, targetPath);
        const paused = Symbol();
        const run = async () => {
          if (runtime.pauseGate) return paused;
          if (runtime.abortRequested || signal?.aborted) throw new Error("任务已停止");
          const isLocalEdit = tool.name !== "bash" && tool.name !== "ssh_exec";
          const point = isLocalEdit && targetPath && runtime.runTiming
            ? await beginToolEdit(runtime, targetPath).catch(() => null) : null;
          if (runtime.abortRequested || signal?.aborted) throw new Error("用户已停止当前轮执行");
          const journal = getJournal();
          const event = { id, name: tool.name, args };
          if (isLocalEdit) await journal?.beforeTool(runtime, event);
          let result;
          try { result = await execute.call(this, id, args, signal, ...rest); }
          catch (error) {
            if (isLocalEdit) await journal?.afterTool(runtime, { ...event, error });
            throw error;
          }
          if (isLocalEdit) await journal?.afterTool(runtime, { ...event, result });
          if (point) await finishToolEdit(point).catch(() => {});
          return result;
        };
        for (;;) {
          await checkpoint(runtime, signal);
          const result = await serialWrite(run, key, signal);
          if (result !== paused) return result;
        }
      };
      wrapped.add(tool.execute);
    }
  }
  protectTools();
  agent.beforeToolCall = async (ctx, signal) => {
    protectTools();
    await checkpoint(runtime, signal);
    if (runtime.forbidCommands && ["bash", "ssh_exec"].includes(ctx?.toolCall?.name)) return { block: true, reason: "用户禁止执行命令" };
    return previous?.call(agent, ctx, signal);
  };
}
