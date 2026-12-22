import assert from 'node:assert/strict';

export async function verifyStudio({project, send, evaluate, until, screenshot}) {
  const run = evaluate;
  assert.equal(await run("document.querySelectorAll('#pi-glass feDisplacementMap').length"), 1);
  const checkPreview = async () => {
    assert.ok(await run(`(() => {
      const box = selector => document.querySelector(selector).getBoundingClientRect();
      const sample = box('#theme-sample'), actions = box('.ts-actions');
      const controls = document.querySelector('.ts-controls');
      const original = controls.scrollTop;
      controls.scrollTop = controls.scrollHeight;
      const fixed = sample.top === box('#theme-sample').top;
      controls.scrollTop = original;
      return fixed && sample.top >= box('.set-head').bottom && sample.bottom <= actions.top &&
        box('[data-sample=composer]').bottom <= sample.bottom + 1 &&
        box('#theme-sample aside').bottom <= sample.bottom + 1 &&
        controls.scrollWidth <= controls.clientWidth + 1;
    })()`), 'preview stays fully visible while controls scroll');
  };
  await run(`document.querySelector('#btn-open-settings').click(); document.querySelector('[data-tab="appearance"]').click(); document.querySelector('[data-prism-setting="background"][data-prism-value="custom"]').click(); true`);
  await until(() => run(`document.querySelector('#theme-studio').getAttribute('aria-busy') === 'false'`));
  await run(`(async () => {
    const canvas = document.createElement('canvas'); canvas.width=800; canvas.height=400;
    const c=canvas.getContext('2d');
    const gradient=c.createLinearGradient(0,0,790,385);
    ['#e7daff','#8ba9ee','#c2e9fb','#e5ffe4'].forEach((color,i)=>gradient.addColorStop(i/3,color));
    c.fillStyle=gradient; c.fillRect(0,0,800,400);
    c.fillStyle='#182f5266';
    for(let x=0;x<800;x+=24) c.fillRect(x,0,9,400);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    const dt=new DataTransfer(); dt.items.add(new File([blob],'test.png',{type:'image/png'}));
    const input=document.querySelector('#ts-file'); input.files=dt.files; input.dispatchEvent(new Event('change',{bubbles:true}));
  })()`);
  await until(() => run(`!document.querySelector('#theme-sample-wallpaper').hidden && !document.querySelector('#theme-studio').inert`));
  await run(`(()=>{const x=document.querySelector('[data-field="x"]'); x.value='25'; x.dispatchEvent(new Event('input',{bubbles:true})); const z=document.querySelector('[data-field="zoom"]'); z.value='150'; z.dispatchEvent(new Event('input',{bubbles:true})); return true})()`);
  assert.equal(await run(`document.querySelector('[data-field="x"]').value`), '25');
  await run(`document.querySelector('[data-kind="glass"]').click();document.querySelector('#ts-copy').click();document.querySelector('#theme-sample').scrollIntoView({block:'center'});true`);
  await new Promise(resolve=>setTimeout(resolve,400));
  assert.equal(await run("getComputedStyle(document.querySelector('#theme-sample .ts-chat-surface')).backdropFilter"),'blur(16px) url("#pi-glass") saturate(1.35)');
  const choose = key => run(`(()=>{const p=document.querySelector('#ts-part');p.value='${key}';p.dispatchEvent(new Event('change'));return p.value})()`);
  const change = kind => run(`document.querySelector('[data-kind="${kind}"]').click();true`);
  const pixels = async (selector, name) => {
    await new Promise(resolve => setTimeout(resolve, 500));
    const clip = await run(`(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();
      return {x:r.x+32,y:r.y+40,width:Math.min(180,r.width-40),height:64,scale:1}})()`);
    await screenshot('region-' + name, clip);
    return (await send('Page.captureScreenshot',{format:'png',clip})).data;
  };
  assert.deepEqual(await run("Array.from(document.querySelector('#ts-part').options,o=>o.text)"),
    ['对话区与标题','侧栏与顶栏','助手回复','卡片、按钮与输入框','发送按钮','代码块']);
  await choose('sidenav');
  await change('acrylic');
  assert.equal(await run("getComputedStyle(document.querySelector('#theme-sample .ts-rail > div')).filter.includes('contrast')"),true);
  assert.equal(await run("getComputedStyle(document.querySelector('[data-sample=toolbar]')).backdropFilter.includes('pi-glass')"),true);
  await change('glass');
  await choose('workspace');
  const layout = await run(`(()=>{const s=document.querySelector('#theme-sample'), t=s.querySelector('[data-sample=titlebar]').getBoundingClientRect(), n=s.querySelector('[data-sample=sidenav]').getBoundingClientRect(), w=s.querySelector('[data-sample=workspace]').getBoundingClientRect(); return {clip:getComputedStyle(s,'::before').clipPath, joined:Math.abs(t.bottom-n.top)<1 && Math.abs(n.right-w.left)<1}})()`);
  assert.ok(layout.joined, 'preview title, sidebar and workspace should meet');
  assert.equal(layout.clip, 'none', 'no full-window clipped filters');
  assert.equal(await run("getComputedStyle(document.querySelector('#workspace > .ts-chat-surface')).backdropFilter"),"none");
  await run("document.querySelector('#theme-sample-wallpaper').decode().then(()=>true)");
  const point=await run("(()=>{const r=document.querySelector('#theme-sample').getBoundingClientRect();return {x:r.x+r.width*.6,y:r.y+r.height*.55}})()");
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",...point});
  await send("Input.dispatchMouseEvent",{type:"mousePressed",...point,button:"left",clickCount:1});
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:point.x-35,y:point.y,buttons:1});
  await new Promise(resolve=>setTimeout(resolve,80));
  await send("Input.dispatchMouseEvent",{type:"mouseReleased",x:point.x-35,y:point.y,button:"left"});
  const moved=await run("document.querySelector('[data-field=x]').value");
  assert.ok(Number(moved)>25);
  await new Promise(resolve=>setTimeout(resolve,250));
  await checkPreview();
  await screenshot('studio-preview');
  await run(`document.querySelector('#ts-save').click(); true`);
  await until(() => run(`document.querySelector('#theme-studio [role="status"]').textContent === '已保存'`));
  assert.ok(await run(`!document.querySelector('#theme-wallpaper').hidden && document.querySelector('#theme-wallpaper').src.startsWith('data:image/webp')`));
  assert.equal(await run("getComputedStyle(document.querySelector('#workspace > .ts-chat-surface')).backdropFilter"),'blur(16px) url("#pi-glass") saturate(1.35)');
  const finish = selector => run(`(() => {
    const s = getComputedStyle(document.querySelector('${selector}'));
    return [s.backgroundColor, s.backgroundImage, s.backdropFilter, s.borderRadius];
  })()`);
  const shared = await finish('.settings-modal');
  assert.equal(shared[2], 'blur(16px) url("#pi-glass") saturate(1.35)');
  assert.equal((await finish('.set-nav'))[0], 'rgba(0, 0, 0, 0)');
  assert.deepEqual(await finish('.ui-confirm-dialog'), shared);
  assert.deepEqual(await finish('.bot-global-card'), shared);
  await run("document.querySelector('#btn-close-settings').click(); true");
  await new Promise(resolve=>setTimeout(resolve,350));
  await screenshot('studio-applied');
  const hover = async selector => {
    const point = await run(`(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    await new Promise(resolve => setTimeout(resolve,220));
    assert.ok(await run(`document.querySelector('${selector}').matches(':hover')`),selector);
  };
  assert.ok(await run("document.querySelector('#btn-send').disabled"));
  assert.equal((await finish('#btn-send'))[2], 'none');
  // No session exists yet. Exercise a non-submitting enabled button in the same toolbar.
  await run(`(()=>{const b=document.createElement('button');b.id='test-send';b.type='button';b.className='send-btn';
    document.querySelector('#btn-send').after(b);return true})()`);
  await hover('#test-send');
  assert.equal((await finish('#test-send'))[2], shared[2]);
  await run("document.querySelector('#test-send').remove();true");
  for (const selector of ['#btn-composer-plus','#btn-execution-mode','#context-compression','#current-model-btn']) {
    await hover(selector);
    assert.equal((await finish(selector))[2], shared[2], selector);
  }
  await screenshot('composer-model-hover');
  await hover('.new-task-btn');
  assert.equal((await finish('.new-task-btn'))[2], shared[2]);
  await run("document.querySelector('#btn-conversation-menu').click();true");
  await hover('#conversation-menu-popover button');
  assert.doesNotMatch((await finish('#conversation-menu-popover button'))[0], /^rgb\(/);
  await run("document.querySelector('#btn-conversation-menu').click();true");
  await run("document.querySelector('#current-model-btn').click();true");
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:420,y:300});
  await until(() => run("document.querySelector('#current-model-btn').getAttribute('aria-expanded') === 'true'"));
  assert.equal((await finish('#current-model-btn'))[2], shared[2]);
  await run("document.querySelector('#current-model-btn').click();true");
  const editPoint=await run("(()=>{const r=document.querySelector('[data-window-menu=edit]').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()");
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',...editPoint});
  await until(async () => (await finish('[data-window-menu=edit]'))[2].includes('pi-glass'));
  await screenshot('studio-menu-hover');
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:420,y:300});
  await run("document.querySelector('#btn-mini-review').click();true");
  await until(async () => (await finish('#btn-mini-review'))[2].includes('pi-glass'));
  const checkReviewGlass = async () => {
    const shadows = await run(`(()=>{
      const panel = document.querySelector('#mini-review-panel');
      const original = panel.dataset.mode;
      const shadow = el => getComputedStyle(el).boxShadow;
      try {
        return [shadow(document.querySelector('#conversation-menu-popover')),
          ...['docked','popover'].map(mode => { panel.dataset.mode=mode; return shadow(panel); })];
      } finally { panel.dataset.mode=original; }
    })()`);
    assert.match(shadows[0], /inset/);
    assert.deepEqual(shadows.slice(1), [shadows[0], shadows[0]], 'review panel shares menu glass highlights');
  };
  await checkReviewGlass();
  await screenshot('studio-mini-active');
  await run("document.querySelector('#btn-mini-review').click();true");
  for (const [trigger, panel] of [['btn-conversation-menu','conversation-menu-popover'], ['context-compression','prism-context-popover']]) {
    await run(`document.getElementById('${trigger}').click(); true`);
    await until(() => run(`document.getElementById('${panel}').getBoundingClientRect().height > 0`));
    assert.equal((await finish('#' + trigger))[2], shared[2]);
    assert.deepEqual(await finish('#' + panel), shared);
    await run(`document.getElementById('${trigger}').click(); true`);
  }
  assert.ok(await run(`(() => {
    const el = id => document.querySelector(id);
    const workspace = el('#workspace'), rect = workspace.getBoundingClientRect();
    const css = getComputedStyle(workspace), header = getComputedStyle(el('.workspace-top-actions'));
    return getComputedStyle(el('#app'),'::before').clipPath === 'none' &&
      css.borderWidth === '0px' && css.boxShadow === 'none' && css.borderTopLeftRadius !== '0px' &&
      css.borderBottomRightRadius === '0px' && header.backdropFilter.includes('pi-glass') &&
      header.borderBottomWidth === '0px' && Math.abs(rect.top - el('#app-titlebar').getBoundingClientRect().bottom) < 1 &&
      Math.abs(rect.right - innerWidth) < 1 && Math.abs(rect.bottom - innerHeight) < 1;
  })()`), 'chat and title share a single borderless surface up to the window edges');
  await run("document.querySelector('#btn-open-settings').click();document.querySelector('[data-tab=appearance]').click();true");
  await run(`document.querySelector('[data-prism-setting="background"][data-prism-value="solid"]').click(); true`);
  assert.ok(await run(`document.querySelector('#theme-wallpaper').hidden`));
  assert.ok(await run("document.querySelector('#prism-options').hidden && document.querySelector('#theme-studio').hidden"));
  await run("document.querySelector('[data-prism-value=charcoal]').click();true");
  await run(`document.querySelector('[data-prism-setting="background"][data-prism-value="dynamic"]').click(); true`);
  await run("document.querySelector('[data-prism-value=crystal]').click();document.querySelector('[data-prism-value=iris]').click();true");
  assert.ok(await run("!document.querySelector('#prism-options').hidden && document.documentElement.dataset.accent==='iris'"));
  await run("document.querySelector('[data-prism-value=solid]').click();true");
  assert.ok(await run("document.documentElement.dataset.palette==='charcoal' && document.documentElement.dataset.accent==='mono'"));
  await run("document.querySelector('[data-prism-value=dynamic]').click();true");
  assert.ok(await run("document.documentElement.dataset.palette==='crystal' && document.documentElement.dataset.accent==='iris'"));
  assert.ok(await run(`document.querySelector('#theme-wallpaper').hidden`));
  await run(`document.querySelector('[data-prism-setting="background"][data-prism-value="custom"]').click(); true`);
  assert.ok(await run(`!document.querySelector('#theme-wallpaper').hidden`));
  const origin=await run('performance.timeOrigin');
  await send('Page.reload');
  await until(() => run(`performance.timeOrigin !== ${origin} && document.querySelector('#theme-wallpaper') && !document.querySelector('#theme-wallpaper').hidden`).catch(()=>false));
  await run(`document.querySelector('#btn-open-settings').click(); document.querySelector('[data-tab="appearance"]').click(); true`);
  await until(() => run(`document.querySelector('#theme-studio').getAttribute('aria-busy') === 'false'`));
  assert.equal(await run(`document.querySelector('[data-field="x"]').value`), moved);
  assert.equal(await run(`document.querySelector('[data-field="zoom"]').value`), '150');
  await send('Emulation.setDeviceMetricsOverride',{width:590,height:640,deviceScaleFactor:1,mobile:false});
  await run("document.querySelector('#theme-sample').scrollIntoView({block:'center'});true");
  await new Promise(resolve=>setTimeout(resolve,300));
  await checkPreview();
  await screenshot('studio-narrow');
  assert.ok(await run("document.querySelector('[data-pane=appearance]').scrollWidth <= document.querySelector('[data-pane=appearance]').clientWidth"));
  await send('Emulation.setDeviceMetricsOverride',{width:640,height:540,deviceScaleFactor:1,mobile:false});
  await checkPreview();
  await screenshot('studio-short');
  await send('Emulation.clearDeviceMetricsOverride');
  await change('gradient');
  assert.ok(await run("document.querySelector('[data-field=angle]').getClientRects().length > 0"));
  await change('blur');
  await run("document.querySelector('#ts-base').value='dark';document.querySelector('#ts-base').dispatchEvent(new Event('change'));true");
  assert.equal(await run("document.querySelector('[data-field=angle]').getClientRects().length"),0);
  await run(`(()=>{const b=document.querySelector('[data-field=blur]');b.value=22;b.dispatchEvent(new Event('input'));document.querySelector('#ts-copy').click();document.querySelector('#ts-save').click();return true})()`);
  await until(() => run(`document.querySelector('#theme-studio [role="status"]').textContent === '已保存'`));
  for (const target of ['#workspace > .ts-chat-surface', '#theme-sample .ts-chat-surface', '.settings-modal']) {
    assert.equal((await finish(target))[2], 'blur(22px)');
    assert.deepEqual(await run(`['::before','::after'].map(p=>getComputedStyle(document.querySelector('${target}'),p).maskImage)`), ['none','none']);
  }
  assert.equal(await run("getComputedStyle(document.querySelector('#app .ts-rail > div')).filter"), 'blur(22px) url("#pi-rail-edge")');
  assert.doesNotMatch(await run("getComputedStyle(document.querySelector('#mini-review-panel')).boxShadow"), /inset/);
  await screenshot('studio-uniform-blur');
  await run("document.querySelector('[data-tab=models]').click();true");
  await until(() => run("document.querySelector('.ms-results')?.clientHeight > 0"));
  for (const selector of ['.ms-toolbar','#provider-search']) {
    assert.equal((await finish(selector))[0],'rgba(0, 0, 0, 0)');
  }
  assert.ok(await run(`(()=>{
    const bar=document.querySelector('.ms-toolbar'), list=document.querySelector('.ms-results');
    const y=bar.getBoundingClientRect().bottom;
    list.scrollTop=180;
    return list.scrollTop>0 && bar.getBoundingClientRect().bottom===y && list.getBoundingClientRect().top>=y-1;
  })()`), 'model results scroll below the transparent toolbar');
  await screenshot('models-uniform-background');
  await run("document.querySelector('[data-tab=appearance]').click();true");
  await run(`document.querySelector('#ts-clear').click();document.querySelector('[data-kind=acrylic]').click();document.querySelector('#ts-copy').click();document.querySelector('#ts-save').click();true`);
  await until(() => run(`document.querySelector('#theme-studio [role="status"]').textContent === '已保存'`));
  assert.match((await finish('#workspace > .ts-chat-surface'))[1], /acrylic-noise/);
  await new Promise(resolve => setTimeout(resolve, 350));
  const native = await run("document.documentElement.hasAttribute('data-window-acrylic')");
  console.log('Native acrylic active:', native);
  if (native) {
    for (const target of ['html', 'body', '#app']) assert.equal((await finish(target))[0], 'rgba(0, 0, 0, 0)');
  }
  await screenshot('studio-acrylic');
  await send('Emulation.setEmulatedMedia',{features:[{name:'forced-colors',value:'active'}]});
  assert.equal((await finish('.settings-modal'))[2], 'none');
  await send('Emulation.setEmulatedMedia',{features:[]});
  await run("document.querySelector('#ts-reset').click();true");
  await run(`(async()=>{
    const canvas=document.createElement('canvas');canvas.width=800;canvas.height=400;
    const c=canvas.getContext('2d');
    for(let x=0;x<800;x+=16){c.fillStyle=x%32?'#db9b73':'#486899';c.fillRect(x,0,16,400)}
    const dt=new DataTransfer();dt.items.add(new File([await new Promise(r=>canvas.toBlob(r))],'stripes.png',{type:'image/png'}));
    const f=document.querySelector('#ts-file');f.files=dt.files;f.dispatchEvent(new Event('change'));
  })()`);
  await until(() => run("!document.querySelector('#theme-sample-wallpaper').hidden && !document.querySelector('#theme-studio').inert"));
  for (const [group, members] of Object.entries({
    workspace:['workspace','toolbar','workbench'], sidenav:['titlebar','sidenav'],
    card:['card','settings','popup','user','button','composer'], assistant:['assistant'],
    send:['send'],code:['code']
  })) {
    await choose(group);
    assert.deepEqual(await run("Array.from(document.querySelectorAll('#theme-sample .ts-selected'),el=>el.dataset.sample).sort()"), members.sort());
  }
  await run("document.querySelector('#ts-base').value='dark';document.querySelector('#ts-base').dispatchEvent(new Event('change'));true");
  await choose('card');
  await change('glass');
  for (const key of ['card','settings','popup','user','button','composer']) assert.match((await finish('[data-sample='+key+']'))[2], /pi-glass/);
  assert.equal((await finish('[data-sample=assistant]'))[2], 'none');
  await screenshot('studio-grouped-cards');
  await change('default');
  await choose('sidenav');
  const baseline = await pixels('[data-sample=workspace]', 'default');
  for (const kind of ['glass','acrylic','blur']) {
    await change(kind);
    assert.ok(await pixels('[data-sample=workspace]',kind) === baseline, kind + ' leaked into the preview workspace');
    assert.equal((await finish('[data-sample=titlebar]'))[2],(await finish('[data-sample=sidenav]'))[2]);
  }
  await change('glass');
  await screenshot('studio-isolated');
  await run("document.querySelector('#ts-save').click();true");
  await until(() => run(`document.querySelector('#theme-studio [role="status"]').textContent === '已保存'`));
  await run("document.querySelector('#btn-close-settings').click();true");
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.match(await run("getComputedStyle(document.querySelector('#app .ts-rail > div')).filter"), /pi-glass/);
  assert.ok(await run("getComputedStyle(document.querySelector('#app .ts-rail')).clipPath !== 'none'"));
  for (const selector of ['.workspace-top-actions','#workspace > .ts-chat-surface']) {
    assert.equal((await finish(selector))[2], 'none');
  }
  await screenshot('isolated-applied');
  // Sample the stripe contrast inside the actual popup, above the composer.
  const contrast = [];
  for (const blur of [0,32]) {
    await run("document.querySelector('#btn-open-settings').click();document.querySelector('[data-tab=appearance]').click();true");
    await choose('card');
    await change('glass');
    await run(`(()=>{const field=document.querySelector('[data-field=blur]');field.value='${blur}';
      field.dispatchEvent(new Event('input'));document.querySelector('#ts-save').click();return true})()`);
    await until(() => run(`document.querySelector('#theme-studio [role="status"]').textContent === '已保存'`));
    await run("document.querySelector('#btn-close-settings').click();true");
    await new Promise(resolve=>setTimeout(resolve,350));
    await run("document.querySelector('#current-model-btn').click();true");
    await until(()=>run("document.querySelector('#effort-quick-popover').getBoundingClientRect().height>0"));
    await new Promise(resolve=>setTimeout(resolve,400));
    const filter = (await finish('#effort-quick-popover'))[2];
    assert.ok(filter.startsWith('blur('+blur+'px)'),filter);
    assert.equal((await finish('#current-model-btn'))[2],filter);
    assert.equal((await finish('.composer-box'))[2],'none');
    assert.equal(await run("getComputedStyle(document.querySelector('.composer-box'),'::before').backdropFilter"),filter);
    await screenshot('effort-'+blur);
    const clip=await run(`(()=>{const r=document.querySelector('#effort-quick-popover').getBoundingClientRect();
      return {x:r.x+15,y:r.y+16,width:76,height:10,scale:1}})()`);
    const png=(await send('Page.captureScreenshot',{format:'png',clip})).data;
    contrast.push(await run(`(async()=>{
      const img=new Image();img.src='data:image/png;base64,${png}';await img.decode();
      const c=document.createElement('canvas').getContext('2d');c.drawImage(img,0,0);
      const reds=c.getImageData(0,4,76,1).data.filter((_,i)=>i%4===0);
      return Math.max(...reds)-Math.min(...reds);
    })()`));
    await run("document.querySelector('#current-model-btn').click();true");
  }
  console.log('Effort popup stripe contrast at 0px and 32px',contrast);
  assert.ok(contrast[0]>30 && contrast[1]<contrast[0]*.6);
  await run(`
    document.querySelector('#current-model-name').textContent='DeepSeek-Flash';
    document.querySelector('#current-effort-badge').textContent='Max';
    document.querySelector('#current-effort-badge').hidden=false; true`);
  await new Promise(resolve=>setTimeout(resolve,350));
  await hover('#current-model-btn');
  assert.match((await finish('#current-model-btn'))[2], /pi-glass/);
  await screenshot('composer-dark-fallback');
  await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:420,y:300});
  await until(async () => (await finish('#current-model-btn'))[2] === 'none');
  await run("document.querySelector('#btn-open-settings').click();document.querySelector('[data-tab=appearance]').click();true");
  await choose('workspace');
  await change('glass');
  await choose('card');
  await change('glass');
  await run("document.querySelector('#ts-save').click();true");
  await until(() => run(`document.querySelector('#theme-studio [role="status"]').textContent === '已保存'`));
  await run("document.querySelector('#btn-close-settings').click();true");
  await new Promise(resolve=>setTimeout(resolve,350));
  const openMenu = async (button, panel) => {
    await run(`document.querySelector('${button}').click();true`);
    await until(() => run(`document.querySelector('${panel}').getBoundingClientRect().height > 0`));
    await new Promise(resolve=>setTimeout(resolve,230));
    assert.match((await finish(panel))[2], /pi-glass/);
  };
  const rowAlpha = selector => run(`(()=>{
    const c=document.createElement('canvas').getContext('2d');
    c.fillStyle=getComputedStyle(document.querySelector('${selector}')).backgroundColor;
    c.fillRect(0,0,1,1);return c.getImageData(0,0,1,1).data[3]/255;
  })()`);
  await openMenu('#btn-composer-plus','#composer-plus-popover');
  await hover('#btn-skill-menu');
  const skillAlpha = await rowAlpha('#btn-skill-menu');
  assert.ok(skillAlpha>0 && skillAlpha<0.2,'Skill hover stays translucent');
  await screenshot('composer-skill-hover');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
  assert.ok(await run("document.activeElement.matches(':focus-visible') && getComputedStyle(document.activeElement).outlineStyle !== 'none'"));
  await run("document.querySelector('#btn-composer-plus').click();true");
  await openMenu('#btn-execution-mode','#execution-mode-menu');
  const selected = '#execution-mode-menu button.active';
  const other = '#execution-mode-menu button:not(.active)';
  await hover(other);
  const activeAlpha = await rowAlpha(selected);
  assert.ok(activeAlpha>0 && activeAlpha<await rowAlpha(other) && await rowAlpha(other)<0.2);
  assert.equal(await run(`getComputedStyle(document.querySelector('${selected}'),'::after').borderRightWidth`),'2px');
  await screenshot('composer-mode-hover');
  await run("document.querySelector('#btn-execution-mode').click();true");
  const checkTint = async selector => {
    const alpha = await rowAlpha(selector);
    assert.ok(alpha > 0 && alpha < .25, selector + ' tint alpha ' + alpha);
  };
  for (const [button,panel,row,name] of [
    ['#btn-conversation-menu','#conversation-menu-popover','#conversation-menu-popover button','conversation-hover'],
    ['#btn-mini-review','#mini-review-panel','[data-mr-create-output]','mini-review-hover'],
    ['#btn-change-review','#change-review-panel','.change-review-tab:not(.active)','workbench-hover']
  ]) {
    console.log('Checking',name);
    if (panel === '#change-review-panel') {
      const session = await run(`piAgent.createSession({taskId:'studio-review',cwd:${JSON.stringify(project)}})`);
      assert.ok(session.ok);
    }
    await openMenu(button,panel);
    if (panel === '#mini-review-panel') await checkReviewGlass();
    await hover(row);
    await checkTint(row);
    if (panel === '#change-review-panel') {
      await checkTint('.change-review-tab.active');
      await checkTint('#change-review-status');
      await until(() => run("document.querySelector('#change-review-status').textContent === '当前文件夹不是 Git 项目'"));
      const resize = async width => {
        if (width) await send('Emulation.setDeviceMetricsOverride',{width,height:738,deviceScaleFactor:1,mobile:false});
        else await send('Emulation.clearDeviceMetricsOverride');
        await new Promise(resolve=>setTimeout(resolve,450));
      };
      for (const width of [1024,820,640,1051]) {
        await resize(width);
        const [right,left,edge,sidebar,close,tabs] = await run(`(()=>{
          const box = q=>document.querySelector(q).getBoundingClientRect();
          const bar=document.querySelector('.change-review-tabs');
          return [box('#workspace').right,box('#change-review-panel').left,box('#change-review-panel').right,
            box('#sidenav').width,box('#change-review-panel .change-review-head button:last-child').right,
            bar.scrollWidth - bar.clientWidth];
        })()`);
        console.log('Workbench',width,{right,left,edge,sidebar,close,tabs});
        assert.ok(right <= left + 1 && Math.abs(width-edge)<1 && close<=width && tabs<=1);
        if (width<=1050) assert.equal(sidebar,0);
        if (width<820) assert.equal(left,0);
        else assert.ok(left>=360 && edge-left>=320);
        await screenshot('workbench-'+width);
      }
      await resize(1024);
      for (const action of ['#btn-close-change-review','#btn-change-review','#btn-close-change-review']) {
        const state = await run(`(()=>{
          const app=document.querySelector('#app'), panel=document.querySelector('#change-review-panel');
          document.querySelector('${action}').click();
          const transitions=[...app.getAnimations(),...panel.getAnimations()];
          const track=transitions.find(a=>a.transitionProperty==='grid-template-columns');
          const fade=transitions.find(a=>a.transitionProperty==='opacity');
          if (!track || !fade) return null;
          track.currentTime=fade.currentTime=track.effect.getTiming().duration/3;
          return [panel.getBoundingClientRect().left, Number(getComputedStyle(panel).opacity)];
        })()`);
        assert.ok(state && state[0]>553 && state[0]<1024 && state[1]>0 && state[1]<1,action);
        await new Promise(resolve=>setTimeout(resolve,450));
      }
      await until(()=>run("!document.querySelector('#app').classList.contains('workbench-open') && document.querySelector('#sidenav').offsetWidth>0"));
      await resize(0);
      await openMenu(button,panel);
    }
    await screenshot(name);
    await run(`document.querySelector('${button}').click();true`);
  }
  await run("document.querySelector('#btn-open-settings').click();document.querySelector('[data-tab=appearance]').click();true");
  for (const tab of ['general','models','extensions','usage','about','appearance']) {
    await run(`document.querySelector('[data-tab="${tab}"]').click();true`);
    await new Promise(resolve=>setTimeout(resolve,260));
    await checkTint('.set-tab.active');
    const audit = await run(`(()=> {
      const controls = [...document.querySelectorAll('.settings-modal :is(button,select,input,[role=option])')].filter(el=>el.getClientRects().length);
      const opaque = controls.filter(el=>!el.matches('[role=switch],input[type=range],#ts-save,.ms-primary') && /^rgb\\(/.test(getComputedStyle(el).backgroundColor));
      return [controls.length,...new Set(opaque.map(el=>(el.id||el.className||el.type)+' '+getComputedStyle(el).backgroundColor))];
    })()`);
    console.log(tab,audit);
    assert.deepEqual(audit.slice(1), [], tab + ' opaque neutral controls');
    if (tab === 'models') await screenshot('settings-models');
  }
  await run(`document.querySelector('#ts-reset').click(); document.querySelector('#ts-save').click(); true`);
  await until(() => run(`document.querySelector('#theme-studio [role="status"]').textContent === '已保存'`));
  assert.ok(await run(`document.querySelector('#theme-wallpaper').hidden`));
  assert.equal(await run("document.documentElement.hasAttribute('data-window-acrylic')"), false);
  console.log('Theme studio: image preview, save, reload, background isolation and reset passed');
}
