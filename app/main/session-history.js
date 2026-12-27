import { historyImages } from "./chat-images.js";

// Attachments are appended as separate lines. Preserve literal examples in
// the prompt and remove at most one trailing file marker per embedded image.
function withoutImageMarkers(text, count) {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && count; i--) {
    if (/^<file name="[^"]+\.(?:png|jpe?g|gif|webp)"><\/file>$/i.test(lines[i])) {
      lines[i] = "";
      count--;
    }
  }
  return lines.join("\n").trim();
}

function normalizeMessageHistory(messages, transformUserText = (text) => text) {
  return messages.flatMap((message) => {
    if (message?.role === "user") {
      const text = typeof message.content === "string"
        ? message.content
        : (message.content ?? []).filter((part) => part?.type === "text").map((part) => part.text).join("\n");
      const images = Array.isArray(message.content) ? message.content.filter((part) => part?.type === "image" && typeof part.data === "string") : [];
      const cleaned = transformUserText(text);
      const displayText = images.length ? withoutImageMarkers(cleaned, images.length) : cleaned;
      if (!displayText && !images.length) return [];
      const row = { role: "user", text: displayText };
      if (images.length) Object.defineProperty(row, historyImages, { value: images });
      return [row];
    }
    if (message?.role === "assistant") {
      const entries = [];
      const assistantImages = [];
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type === "thinking" && part.thinking) entries.push({ role: "thinking", text: part.thinking });
        else if (part?.type === "toolCall") entries.push({ id: part.id || `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, role: "toolCall", name: part.name, args: part.arguments ?? {} });
        else if (part?.type === "text" && part.text) entries.push({ role: "assistant", text: part.text });
        else if (part?.type === "image" && typeof part.data === "string" && part.data.length > 0) assistantImages.push(part);
      }
      if (assistantImages.length) {
        let targetRow = null;
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i].role === "assistant") { targetRow = entries[i]; break; }
        }
        if (!targetRow) {
          targetRow = { role: "assistant", text: "" };
          entries.push(targetRow);
        }
        Object.defineProperty(targetRow, historyImages, { value: assistantImages });
      }
      // Usage belongs to the whole SDK reply, even for tool-only and empty replies.
      if (!entries.length && (message.usage || message.stopReason)) entries.push({ role: "usage" });
      if (entries.length) {
        entries[0].usage = message.usage ?? null;
        if (message.stopReason) entries[0].stopReason = message.stopReason;
      }
      return entries;
    }
    if (message?.role === "toolResult") {
      const parts = Array.isArray(message.content) ? message.content : [];
      const text = parts.filter((part) => part?.type === "text").map((part) => part.text).join("\n");
      const toolImages = parts.filter((part) => part?.type === "image" && typeof part.data === "string" && part.data.length > 0);
      const row = {
        id: message.toolCallId ?? `t-${Date.now()}`,
        role: "toolResult",
        name: message.toolName ?? "tool",
        result: text,
        isError: message.isError ?? false,
        ...(typeof message.applePiExecuted === "boolean" ? { applePiExecuted: message.applePiExecuted } : {}),
      };
      if (toolImages.length) Object.defineProperty(row, historyImages, { value: toolImages });
      return [row];
    }
    return [];
  });
}

export function extractSessionEvents(raw) {
  const events = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index];
    if (start < 0) {
      if (/\s/.test(character)) continue;
      if (character === "{") {
        start = index;
        depth = 1;
      }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        try { events.push(JSON.parse(raw.slice(start, index + 1))); } catch { /* Ignore a partially written record. */ }
        start = -1;
      }
    }
  }
  return events;
}

export function historyFromSessionEvents(events, transformUserText) {
  const messages = events
    .filter((event) => event?.type === "message" && event.message)
    .map((event) => event.message);
  return normalizeMessageHistory(messages, transformUserText);
}

export function historyFromMessages(messages, transformUserText) {
  return normalizeMessageHistory(Array.isArray(messages) ? messages : [], transformUserText);
}
