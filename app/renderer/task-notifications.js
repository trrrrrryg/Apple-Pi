const KEY = 'pi.taskNotifications';
const defaults = { island:true, motion:true, windows:true, done:true, error:true, approval:true, volume:30, ignoreFocused:true, merge:true };
export function createTaskNotifications({ openTask, isViewing }) {
  let settings = { ...defaults };
  try { settings = { ...settings, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch {} document.documentElement.dataset.taskMotion = settings.motion ? 'on' : 'off'; };
  save();
  const group = document.createElement('section'); group.className = 'set-group task-notification-settings';
  group.innerHTML = '<div class="set-group-title">任务通知</div><div class="general-settings"></div>';
  const list = group.lastElementChild;
  const controls = [['island','顶部通知'],['motion','侧边栏动画'],['windows','Windows 通知'],['done','完成提示音'],['error','错误提示音'],['approval','确认提示音'],['ignoreFocused','查看当前任务时不提醒'],['merge','合并短时间内的通知']];
  for (const [key,label] of controls) {
    const row = document.createElement('div'); row.className = 'general-setting-row';
    const text = document.createElement('span'); text.className = 'general-setting-label'; text.textContent = label;
    const button = document.createElement('button'); button.type='button'; button.className='menu-settings-toggle'; button.setAttribute('role','switch'); button.setAttribute('aria-label',label); button.innerHTML='<span></span>';
    const sync = () => { button.setAttribute('aria-checked',String(!!settings[key])); button.classList.toggle('is-enabled',!!settings[key]); }; sync();
    button.addEventListener('click',()=>{ settings[key]=!settings[key]; sync(); save(); }); row.append(text);
    if (['done','error','approval'].includes(key)) {
      const preview = document.createElement('button');
      preview.type = 'button';
      preview.className = 'general-setting-btn';
      preview.textContent = '试听';
      preview.style.marginLeft = 'auto';
      preview.setAttribute('aria-label', '试听' + label);
      preview.onclick = () => tone(key);
      row.append(preview);
    }
    row.append(button); list.append(row);
  }
  const volumeRow=document.createElement('div'); volumeRow.className='general-setting-row task-notification-volume';
  volumeRow.innerHTML='<label class="general-setting-label" for="task-notification-volume">提示音音量 <output></output></label><input id="task-notification-volume" type="range" min="0" max="100" step="1">';
  const slider=volumeRow.querySelector('input'), output=volumeRow.querySelector('output'); slider.value=settings.volume; output.textContent=`${slider.value}%`;
  slider.addEventListener('input',()=>{settings.volume=Number(slider.value); output.textContent=`${slider.value}%`; save();});
  list.append(volumeRow);
  document.querySelector('[data-pane="general"]')?.append(group);
  const island=document.createElement('button'); island.type='button'; island.className='task-notification-island'; island.dataset.card=''; island.hidden=true; island.setAttribute('aria-live','polite'); document.body.append(island);
  let timer, activeTask, count=0, lastTime=0;
  island.addEventListener('click',()=>{ if(activeTask) openTask(activeTask); island.hidden=true; lastTime=0; clearTimeout(timer); });
  // Local renditions of the original chords. Opening a Web Audio device
  // synchronously here could stall the first completion event for >100ms.
  function tone(kind) {
    if (!settings.volume || !['done','error','approval'].includes(kind)) return;
    const sound = new Audio(new URL('./assets/task-' + kind + '.wav', import.meta.url).href);
    sound.volume = Math.min(1, Math.max(0, Number(settings.volume) || 0) / 100);
    sound.play().catch(() => {}); // Notifications still work without an audio device.
  }
  window.piAgent?.onNotificationTask?.(taskId => openTask(taskId));
  let nativeTimer;
  function notify({taskId,title,kind,durationMs,artifactCount}) {
    if (!taskId || (settings.ignoreFocused && document.hasFocus() && isViewing(taskId))) return;
    const now = Date.now();
    const merge = settings.merge && now - lastTime < 2000;
    count = merge ? count + 1 : 1;
    lastTime = now;
    if (settings[kind] && (!merge || kind !== 'done')) tone(kind);
    const labels={done:'已完成',error:'发生错误',approval:'等待确认'}; const label=labels[kind] || '任务更新';
    const details=[Number.isFinite(durationMs) ? `${Math.max(0,Math.round(durationMs/1000))} 秒` : '', Number.isFinite(artifactCount) ? `${artifactCount} 个产物` : ''].filter(Boolean).join(' · ');
    if (settings.island) {
      activeTask = taskId;
      const summary = document.createElement('strong');
      summary.textContent = label + ' · ' + (title || '任务');
      const meta = document.createElement('small');
      meta.textContent = [details, count > 1 ? count + ' 条通知' : ''].filter(Boolean).join(' · ');
      island.replaceChildren(summary, meta);
      island.title = summary.textContent + ' ' + meta.textContent;
      island.hidden = false;
      island.classList.add('is-visible');
      clearTimeout(timer);
      timer = setTimeout(() => { island.hidden = true; }, 4000);
    }
    if (settings.windows) {
      clearTimeout(nativeTimer);
      const body = [label, details, count > 1 ? count + ' 条通知' : ''].filter(Boolean).join(' · ');
      const send = () => {
        if (settings.windows) Promise.resolve(window.piAgent?.notifyTask?.({taskId,title:title || '任务',body})).catch(()=>{});
      };
      if (settings.merge) nativeTimer = setTimeout(send, 400);
      else send();
    }
  }
  return { notify };
}
