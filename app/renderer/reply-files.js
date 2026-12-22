// Shared with the main process. Only ordinary document/media formats may
// launch their default application. Source files can still be located or edited.
export function canOpenReplyFile(file) {
  return /\.(?:txt|md|markdown|log|json|csv|pdf|docx?|xlsx?|pptx?|rtf|png|jpe?g|gif|webp|mp3|mp4|wav)$/i.test(file);
}

export function botFileTarget(target, cwd) {
  if (/^[A-Za-z]:[\\/]/.test(target)) return target;
  if (!cwd || !/^[A-Za-z]:[\\/]/.test(cwd) || /^[\\/]/.test(target)) return null;
  const parts = target.split(/[\\/]/);
  if (parts.some(part => part.trim() === '..' || /[. ]$/.test(part) && part !== '.')) return null;
  return `${cwd.replace(/[\\/]+$/, '')}/${parts.filter(part => part && part !== '.').join('/')}`;
}
