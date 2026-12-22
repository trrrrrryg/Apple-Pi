import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replyLinkKind } from '../renderer/reply-prose.js';
import { canOpenReplyFile, botFileTarget } from '../renderer/reply-files.js';

test('document links can open, executable and source links only locate the file', () => {
  assert.equal(canOpenReplyFile('project/report.docx'), true);
  for (const file of ['guide.md.bat', 'setup.PS1', 'index.js', 'app.exe', 'other.cmd', 'page.html']) {
    assert.equal(canOpenReplyFile(file), false);
  }
});

test('relative Bot links belong to the recorded directory, never a different active project', () => {
  assert.equal(botFileTarget('README.md', 'D:/project B/'), 'D:/project B/README.md');
  assert.equal(botFileTarget('README.md'), null);
  assert.equal(botFileTarget('../README.md', 'D:/project B'), null);
  assert.equal(botFileTarget('D:/project B/README.md'), 'D:/project B/README.md');
});

test('reply links allow browser URLs and supported project document paths', () => {
  for (const ref of ['http://example.org', 'https://example.org/资料?x=1&y=2']) {
    assert.equal(replyLinkKind(ref), 'url');
  }
  for (const ref of ['说明.md', 'src/main.ts', 'docs/项目 对照表.xlsx', 'D:\\目录\\文档.docx']) {
    assert.equal(replyLinkKind(ref), 'file');
  }
});

test('unsupported protocols, remote shares and control characters stay literal', () => {
  for (const ref of ['data:text/html,hidden.js', 'javascript:alert(1)', 'file:///doc.md', '//host/secret.txt',
    'https://me:private@example.com/', 'https://', '\\\\remote\\path.txt', 'tool.exe', 'a\nfile.md']) {
    assert.equal(replyLinkKind(ref), null);
  }
});
