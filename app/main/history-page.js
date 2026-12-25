import { createHash } from 'node:crypto';
import { imageReferences } from './chat-images.js';

function boundary(session, history, offset) {
  const message = history[offset];
  return createHash('sha256').update(JSON.stringify([session, offset, message?.role, message?.text])).digest('hex');
}

// Earlier pages are anchored to an existing user message, not a distance from
// the growing end of the conversation. No extra copy survives in the main process.
export function historyPage(session, history, cursor = null) {
  const end = cursor ? cursor.before : history.length;
  if (cursor && (!Number.isSafeInteger(end) || end <= 0 || end >= history.length ||
    history[end].role !== 'user' || boundary(session, history, end) !== cursor.anchor)) {
    throw new Error('对话历史已变化，请重新打开此会话');
  }
  let start = Math.max(0, end - 50);
  while (start > 0 && history[start].role !== 'user') start--;
  let omittedTurns = 0;
  let priorUsage;
  for (let i = 0; i < start; i++) {
    if (history[i].role === 'user') omittedTurns++;
    if (omittedTurns && Object.hasOwn(history[i], 'usage')) priorUsage = history[i].usage;
  }
  return {
    messages: history.slice(start, end).map(imageReferences), omittedTurns, priorUsage, hasMore: start > 0,
    cursor: start > 0 ? { before: start, anchor: boundary(session, history, start) } : null,
  };
}
