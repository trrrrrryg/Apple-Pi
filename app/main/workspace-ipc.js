import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTaskWorktree, reviewHunk, revertToolEdit, acceptChangeFile, getChangeReview, revertChangeFile, undoRevert } from './change-review-service.js';

export function localIpc(ipc, contents, entry) {
  return {
    handle(name, callback) {
      ipc.handle(name, (event, ...args) => {
        const frame = event.senderFrame;
        if (!frame || event.sender !== contents() || event.sender.mainFrame !== frame ||
            !frame.url.startsWith('file:') || path.relative(entry, fileURLToPath(frame.url)) !== '') {
          throw new Error('仅本地主窗口可调用桌面接口');
        }
        return callback(event, ...args);
      });
    },
  };
}

export function registerWorkspaceIpc(ipc, service) {
  const reviewCwd = requested => {
    const cwd = service.getActiveRuntime()?.cwd;
    if (!cwd || (requested != null && (typeof requested !== 'string' || !path.isAbsolute(requested) || path.relative(cwd, requested)))) {
      throw new Error('请等待项目加载完成后刷新改动审查');
    }
    return cwd;
  };
  ipc.handle('changes:getReview', (_, { cwd }) => getChangeReview(reviewCwd(cwd), service.getActiveRuntime().taskId));
  ipc.handle('changes:worktree', (_, { cwd }) => createTaskWorktree(reviewCwd(cwd)));
  ipc.handle('changes:hunk', (_, { cwd, file, revision, index, action }) =>
    reviewHunk(reviewCwd(cwd), file, revision, index, action));
  ipc.handle('changes:toolEdit', (_, { cwd, id, index }) =>
    revertToolEdit(reviewCwd(cwd), service.getActiveRuntime().taskId, id, index));
  ipc.handle('changes:acceptFile', (_, { cwd, filePath, revision }) => acceptChangeFile(reviewCwd(cwd), filePath, revision));
  ipc.handle('changes:revertFile', (_, { cwd, filePath, revision }) => revertChangeFile(reviewCwd(cwd), filePath, revision));
  ipc.handle('changes:undoRevert', (_, { cwd, id }) => undoRevert(reviewCwd(cwd), id));
  ipc.handle('memory:get', (_, { cwd }) => service.projectMemory.load(cwd));
  ipc.handle('memory:save', (_, { cwd, record }) => service.projectMemory.save(cwd, record));
}
