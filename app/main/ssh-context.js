// Match the complete blocks emitted by createSshContextPrompt, not arbitrary
// user-authored examples containing the tag.
export function removeLegacySshContext(text) {
  const start = text.lastIndexOf('\n\n<apple-pi-ssh-context>\n');
  if (start < 0) return text;
  const endTag = '</apple-pi-ssh-context>';
  const end = text.indexOf(endTag, start);
  if (end < 0) return text;
  const block = text.slice(start + 2, end + endTag.length);
  const rest = text.slice(end + endTag.length);
  if (rest && !/^\s*<(team_collaboration_mode|apple-pi-plan-required)>/.test(rest)) return text;
  // Names can span lines. Use the fixed instructions as boundaries instead of
  // assuming a single line per server. 1.2.x only included the saved count.
  const connected = /^<apple-pi-ssh-context>\n当前已通过 SSH 连接远程服务器：.+?，认证方式：(密钥登录|密码登录)。\n请直接调用 ssh_status \/ ssh_exec \/ ssh_read_file \/ ssh_write_file \/ ssh_transfer 工具查询、调试或部署这台远程服务器；不要使用本地 bash 去代替远程操作。\n(?:本机其他已保存服务器（可用 ssh_connect 或工具参数 server 切换）：\n- .+\n)?<\/apple-pi-ssh-context>$/s;
  const saved = /^<apple-pi-ssh-context>\n本机已保存 \d+ 台 SSH 服务器（当前未连接）：\n(?:- .+\n)?当用户要求查看、调试、部署或连接服务器时，请直接调用 ssh_connect（或在 ssh_exec \/ ssh_read_file \/ ssh_write_file \/ ssh_transfer 中直接调用，工具会按需自动连接唯一已保存服务器或按 server 参数匹配连接），不要让用户手动去设置页点击连接。\n<\/apple-pi-ssh-context>$/s;
  const countOnly = /^<apple-pi-ssh-context>\n本机已保存 \d+ 台 SSH 服务器（当前未连接）。如用户要求操作远程服务器，请先调用 ssh_status 查看列表，再调用 ssh_connect 连接目标服务器。\n<\/apple-pi-ssh-context>$/;
  return connected.test(block) || saved.test(block) || countOnly.test(block) ? text.slice(0, start) + rest : text;
}
