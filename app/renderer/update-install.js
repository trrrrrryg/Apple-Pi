export function createUpdateInstall({ bannerText, status, download, check, install }) {
  let ready = false;
  const buttons = [download, check].filter(Boolean);
  const message = (text) => {
    for (const label of [status, bannerText]) if (label) label.textContent = text;
  };
  function downloaded(version, required) {
    ready = true;
    message(`${required ? "【必要更新】" : ""}${version ? `v${version}` : "更新"} 已下载，重启后生效`);
    for (const button of buttons) {
      button.disabled = false;
      button.classList.remove("hidden");
      button.textContent = "重启安装";
    }
  }
  async function restart() {
    if (!ready || buttons.some((button) => button.disabled)) return;
    buttons.forEach((button) => { button.disabled = true; });
    try {
      const result = await install();
      if (result?.cancelled) {
        buttons.forEach((button) => { button.disabled = false; });
        return;
      }
      if (!result?.ok) throw new Error(result?.message || "重启安装请求未成功");
      message("正在重启安装…");
    } catch (error) {
      message(String(error?.message || error).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, ""));
      buttons.forEach((button) => { button.disabled = false; });
    }
  }
  return { downloaded, restart, get ready() { return ready; } };
}
