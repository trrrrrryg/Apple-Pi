const icons = {
  打开: 'M9 4H4v16h16v-5 M13 4h7v7 M20 4 10 14',
  复制: 'M9 9h11v11H9z M15 6V4H4v11h2',
  下载: 'M12 3v12 M7 10l5 5 5-5 M4 16v4h16v-4',
};

let dismiss;
function showMenu(anchor, point, act) {
  dismiss?.();
  const menu = document.createElement('div');
  menu.className = 'artifact-context-menu chat-image-menu open';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '图片操作');
  const controller = new AbortController();
  const options = {capture:true, signal:controller.signal};
  const close = (restore = false) => {
    controller.abort();
    menu.remove();
    dismiss = null;
    if (restore) anchor.focus({preventScroll:true});
  };
  dismiss = close;
  for (const [label, path] of Object.entries(icons)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.innerHTML = `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>${label}`;
    button.onclick = () => { close(true); void act(label); };
    menu.append(button);
  }
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const x = point?.clientX || rect.left;
  const y = point?.clientY || rect.bottom;
  menu.style.left = Math.max(6, Math.min(x, innerWidth - menu.offsetWidth - 6)) + 'px';
  menu.style.top = Math.max(6, Math.min(y, innerHeight - menu.offsetHeight - 6)) + 'px';
  document.addEventListener('pointerdown', e => { if (!menu.contains(e.target)) close(); }, options);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.stopPropagation();
      if (e.key === 'Escape') e.preventDefault();
      close(true);
    } else if (['ArrowDown','ArrowUp','Home','End'].includes(e.key)) {
      e.preventDefault();
      const buttons = [...menu.children];
      const index = buttons.indexOf(document.activeElement);
      buttons[e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
        (index + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus();
    }
  }, options);
  window.addEventListener('resize', () => close(), options);
  window.addEventListener('blur', () => close(), {signal:controller.signal});
  document.querySelector('#chat')?.addEventListener('scroll', () => close(), {signal:controller.signal});
  menu.firstElementChild.focus({preventScroll:true});
}

// Keep decoded originals out of the transcript. A small, proportional preview
// suffices until the user asks to open, copy or save the image.
async function raster(source, limit = Infinity) {
  const image = new Image();
  image.src = source;
  await image.decode();
  const scale = Math.min(1, limit / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  if (canvas.width * canvas.height > 40000000) throw Error('图片过大');
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/png');
}

const readers = new WeakMap();
const visible = new IntersectionObserver(entries => {
  for (const {target, isIntersecting} of entries) {
    if (!isIntersecting) continue;
    visible.unobserve(target);
    const img = target.querySelector('img');
    readers.get(target)().then(src => {
      if (!src) throw Error('原图不可用');
      return raster(src, 320);
    }).then(src => {
      img.src = src;
      if (img.complete && img.naturalWidth > 0) target.classList.add('is-loaded');
    }).catch(() => { img.alt = '图片不可用'; });
  }
}, {rootMargin:'160px'});

export function createChatImages({open, notify, localSource}) {
  function thumbnail(attachment, task) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'message-attachment has-image';
    button.setAttribute('aria-label', '打开图片，右键查看更多操作');
    button.setAttribute('aria-haspopup', 'menu');
    const img = document.createElement('img');
    img.className = 'message-attachment-thumb';
    img.alt = '图片';
    img.decoding = 'async';
    img.addEventListener('load', () => button.classList.add('is-loaded'));
    button.append(img);
    const read = async () => {
      if (attachment.id && !attachment.path) return window.piAgent.getChatImage({
        taskId:task.id, sessionFile:task.sessionFile, id:attachment.id,
      });
      const src = localSource(attachment);
      if (!src?.startsWith('file:')) throw Error('原图不可用');
      return src;
    };
    readers.set(button, read);
    visible.observe(button);
    async function act(action) {
      try {
        let source = await readers.get(button)();
        if (!button.isConnected) return;
        if (!source) throw Error('原图不可用');
        if (action === '打开') return open(source);
        if (source.startsWith('file:')) {
          const response = await fetch(source);
          if (!response.ok) throw Error('原图不可用');
          const file = await response.blob();
          source = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
        }
        if (action === '下载') {
          const result = await window.piAgent.saveChatImage(source);
          if (result?.canceled) return;
          if (!result?.ok) throw Error('未保存');
          notify('图片已保存');
        } else {
          let result = await window.piAgent.copyChatImage(source);
          if (!result?.ok) result = await window.piAgent.copyChatImage(await raster(source));
          if (!result?.ok) throw Error('未复制');
          notify('图片已复制');
        }
      } catch {
        notify(`无法${action}图片，请检查原图是否可用。`);
      }
    }
    button.onclick = () => act('打开');
    button.oncontextmenu = e => {
      e.preventDefault();
      e.stopPropagation();
      showMenu(button, e, act);
    };
    button.onkeydown = e => {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        showMenu(button, null, act);
      }
    };
    return button;
  }

  // Once the SDK confirms a send, subsequent actions use the exact session
  // image, even if the file is edited or removed while the chat stays open.
  async function bindSent(row, parts, task) {
    const buttons = row.querySelectorAll('.message-attachment.has-image');
    await Promise.all(parts.map(async ({data}, i) => {
      const button = buttons[i];
      if (!button || !data) return;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
      const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      readers.set(button, () => window.piAgent.getChatImage({taskId:task.id,sessionFile:task.sessionFile,id}));
      if (!button.querySelector('img').src) visible.observe(button);
    }));
  }
  return {thumbnail, bindSent};
}
