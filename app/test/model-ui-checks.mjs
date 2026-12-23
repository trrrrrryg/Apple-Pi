// Runs inside the application renderer. Only the IPC facade is replaced.
export function installModelChecks() {
  const trace = window.modelFixture;
  const $ = selector => document.querySelector(selector);
  const all = selector => [...document.querySelectorAll(selector)];
  const visible = element => Boolean(element?.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  async function until(predicate, message) {
    const deadline = performance.now() + 5500;
    do {
      if (predicate()) return;
      await frame();
    } while (performance.now() < deadline);
    throw new Error(`${message} (焦点 ${document.activeElement?.id || document.activeElement?.tagName}) ${trace.errors.join(' / ')}`);
  }
  async function settle() {
    await document.fonts.ready;
    await frame();
    await Promise.allSettled(document.getAnimations().filter(animation => {
      const end = animation.effect?.getComputedTiming()?.endTime;
      return animation.playState === 'running' && end < 800;
    }).map(animation => animation.finished));
    await frame();
  }
  function click(selector) {
    const el = typeof selector === 'string' ? $(selector) : selector;
    check(el && !el.disabled, `按钮不可用 ${selector}`);
    el.click();
  }
  function type(selector, value) {
    const input = $(selector);
    check(visible(input) && !input.disabled, `输入框不可用 ${selector}`);
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function key(key) {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }
  async function bounds(selector, containers = []) {
    await settle();
    const element = $(selector);
    check(visible(element), `${selector} 未显示`);
    const { left, top, right, bottom, width, height } = element.getBoundingClientRect();
    const box = [left, top, width, height].map(Math.round);
    check(left >= -1 && top >= -1 && right <= innerWidth + 1 && bottom <= innerHeight + 1,
      `${selector} 超出视口 ${box.join(',')}`);
    for (const query of [selector, ...containers]) {
      for (const el of all(query).filter(visible)) {
        check(el.scrollWidth <= el.clientWidth + 1, `${query} 水平溢出 ${el.scrollWidth}/${el.clientWidth}`);
      }
    }
    check(document.documentElement.scrollWidth <= innerWidth + 1, '文档水平溢出');
    return { box };
  }
  const ref = index => 'magpie/' + trace.models[index].id;
  const options = () => all('#mp-list [data-select]').filter(visible);
  const item = index => options().find(el => el.dataset.select === ref(index));
  const picker = '#model-picker-dialog';
  const selected = index => item(index)?.matches('.current[aria-pressed=true]');
  const showPicker = async index => {
    click('#current-model-btn');
    if ($('#effort-quick-popover.open')) click('#eqp-open-picker');
    await until(() => $('#model-picker.open') && selected(index), '当前模型未选中 ' + ref(index));
    await until(() => document.activeElement === $('#mp-search'), '搜索框未自动聚焦');
  };
  const cards = () => all('#provider-list [data-provider-id]').filter(visible);
  const card = id => cards().find(el => el.dataset.providerId === id);
  const modal = '.provider-model-config-dialog';
  const dialogLimits = ['#provider-model-config-content', '.pmd-list', '.pmd-tools', '.pmd-foot'];
  async function configure(id) {
    const trigger = `[data-action="configure-provider-models"][data-provider="${id}"]`;
    if (!visible($(trigger))) click(card(id)?.querySelector('[data-action="toggle"]'));
    await until(() => visible($(trigger)), '配置入口未显示 ' + id);
    click(trigger);
    await until(() => visible($('#pmd-search')), '配置面板未显示 ' + id);
  }
  const fetched = () => all('[data-fetched-id]').filter(visible);
  const createForm = '#custom-provider-form';
  window.modelChecks = {
    async picker() {
      await until(() => $('#current-model-name').textContent === trace.models[0].name, '启动模型名称错误');
      check(document.documentElement.dataset.theme === trace.theme, '主题与测试配置不符');
      check(innerWidth === trace.width, `实际宽度 ${innerWidth}`);
      await showPicker(0);
      check(!$('#model-picker input[type=checkbox], [data-model-context], .mp-context-toggle'), '仍有 1M 复选框');
      await until(() => item(0)?.querySelector('.mp-capacity')?.textContent === '1M', '未获取上下文容量');
      const capacities = trace.models.map((model, i) => {
        const row = item(i);
        check(row?.querySelector('.mp-item-name')?.textContent.trim() === model.name, '显示名错误 ' + model.id);
        check(row.title.includes(model.id), '提示未保留模型 ID ' + model.id);
        check(row.title.includes(['服务商返回', '内置模型目录', '沿用旧设置', '服务商未声明'][i]), '未标注来源 ' + model.id);
        return row.querySelector('.mp-capacity')?.textContent.trim();
      });
      check(capacities.join('/') === '1M/128K/≈256K/未知', '上下文容量错误 ' + capacities.join('/'));
      const effort = $('#mp-effort-levels');
      await until(() => visible(effort) && effort.value === '2' && effort.getAttribute('aria-valuetext') === '中', '推理强度未恢复');
      check(effort.type === 'range' && effort.max === '3', '滑块档位与模型不匹配');
      const saved = trace.levels.length;
      type('#mp-effort-levels', '1');
      check($('#mp-effort-value').textContent === '低' && trace.levels.length === saved, '拖动预览提前保存');
      type('#mp-effort-levels', '3');
      effort.dispatchEvent(new Event('change', { bubbles: true }));
      await until(() => trace.levels.at(-1) === 'high' && localStorage.getItem('pi_thinking_level') === 'high', '推理强度未保存');
      check(trace.levels.length === saved + 1 && effort.getAttribute('aria-valuetext') === '高', '滑块应只提交最终档位');
      return { ...await bounds(picker, ['#mp-list', '.mp-item']), capacities };
    },
    async settings() {
      type('#mp-search', 'missing-model');
      await until(() => options().length === 0 && visible($('#mp-list .mp-empty')), '未显示搜索空状态');
      type('#mp-search', 'MAGPIE');
      await until(() => options().length === 4, '厂商搜索失败');
      type('#mp-search', 'gpt-6.2 Luna');
      await until(() => options().length === 1 && item(1), '按模型名称搜索失败');
      type('#mp-search', 'labs/preview/auto');
      await until(() => options().length === 1 && item(3), '按模型 ID 搜索失败');
      click(item(3));
      await until(() => trace.sets.at(-1) === ref(3) && $('#model-picker').getAttribute('aria-hidden') === 'true',
        '多段路径的模型未正确选中');
      await showPicker(3);
      await until(() => $('#mp-effort-levels').closest('.mp-effort').hidden, '不支持推理时仍显示强度');
      type('#mp-search', ref(1));
      await until(() => options().length === 1 && item(1), '按完整引用搜索失败');
      key('ArrowDown');
      check(document.activeElement === item(1), '键盘未聚焦匹配项');
      key('ArrowUp');
      key('Enter');
      await until(() => trace.sets.at(-1) === ref(1) && localStorage.getItem('pi_current_model') === ref(1)
        && $('#model-picker').getAttribute('aria-hidden') === 'true', '选择未保留完整 ID 或未关闭');
      check($('#current-model-name').textContent === trace.models[1].name, '切换后名称错误');
      await showPicker(1);
      check($('#mp-effort-levels').value === '3' && $('#mp-effort-value').textContent === '高', '重新打开后推理强度错误');
      key('Escape');
      await until(() => document.activeElement === $('#current-model-btn'), 'Esc 焦点未回到按钮');
      await showPicker(1);
      click('#mp-manage');
      await until(() => visible($('#provider-search')) && card('magpie') && card('anthropic'), '厂商列表未显示');
      const ids = cards().map(el => el.dataset.providerId);
      const configured = trace.builtin ? ['magpie', 'deepseek'] : ['magpie'];
      check(configured.every(id => ids.slice(0, configured.length).includes(id)), '已配置厂商未置顶 ' + ids.slice(0, 3));
      return { ...await bounds('.settings-modal', ['#provider-list']), providers: ids.length };
    },
    async grok() {
      type('#provider-search','Grok');
      const button = '[data-action="login-grok"]';
      click(card('xai').querySelector('[data-action="toggle"]'));
      check(visible($(button)) && !!card('xai').querySelector('input[type=password]'),'Grok 连接方式缺失');
      click(button);
      await until(()=>$('.ms-grok-status').textContent.includes('SAMPLE'),'未显示设备码');
      click('[data-action="cancel-grok"]');
      await until(()=>!$(button).disabled && !$('.ms-grok-status').textContent.includes('SAMPLE'),'取消失败');
      click(button);
      await until(()=>$('.ms-grok-status').textContent.includes('SAMPLE'),'重试失败');
      trace.finishGrok(true);
      await until(()=>card('xai')?.querySelector('.ms-manage') && !$(button).disabled,'登录后未刷新');
      return bounds(button,['#provider-list']);
    },
    async builtin() {
      type('#provider-search', 'deepseek');
      await until(() => card('deepseek') && !card('anthropic'), '内置厂商搜索失败');
      await configure('deepseek');
      await until(() => all('[data-action="toggle-model-visibility"]').length > 10, '内置长列表未加载');
      return bounds(modal, dialogLimits);
    },
    async custom() {
      if (trace.builtin) {
        type('#pmd-search', 'preview-21');
        const match = '[data-action="toggle-model-visibility"]';
        await until(() => all(match).filter(visible).length === 1, '内置模型过滤失败');
        click(all(match).find(visible));
        await until(() => trace.visibility.length === 1, '内置模型可见性未立即更新');
        await until(() => !$('.pmd-editor')?.inert, '内置模型写入未完成');
        check(trace.visibility[0].join('/') === 'deepseek/deepseek-v4-preview-21/false', '内置模型索引错误');
        click('#btn-close-provider-model-config');
      }
      type('#provider-search', 'Anthropic');
      await until(() => card('anthropic') && !card('magpie'), '未配置内置厂商搜索失败');
      type('#provider-search', 'MaGpIe');
      await until(() => card('magpie') && cards().length === 1, '自定义厂商搜索失败');
      await configure('magpie');
      await until(() => all('[data-custom-model-id]').length === 4, '自定义模型数量错误');
      check(all('[data-custom-model-id]').every((input, i) => input.value === trace.models[i].id), '模型 ID 未完整显示');
      const current = $('.pmd-current')?.closest('.pmd-row');
      check(current?.querySelector('[data-custom-model-id]')?.readOnly && current.querySelector('.pmd-remove')?.disabled,
        '当前模型未保护');
      return bounds(modal, dialogLimits);
    },
    async fetch() {
      const first = '.pmd-row[data-index="0"]';
      type(`${first} [data-custom-model-id]`, 'other/model');
      check($(`${first} .pmd-context`).textContent === '待匹配', '修改 ID 后沿用了旧容量');
      check($(`${first} [data-field=multimodal]`).checked && $(`${first} [data-field=visible]`).checked,
        '修改 ID 后能力开关丢失');
      type(`${first} [data-custom-model-id]`, trace.models[0].id);
      check($(`${first} .pmd-context`).textContent.startsWith('1M'), '还原 ID 后容量未恢复');
      type('[data-custom-model-name]', 'GPT-6.2 Sol Pro');
      click('#btn-close-provider-model-config');
      check(visible($('.pmd-discard')), '未保存的编辑未提示确认');
      click('[data-action="keep-editing"]');
      check($('[data-custom-model-name]').value === 'GPT-6.2 Sol Pro', '继续编辑后草稿丢失');
      click('[data-action="fetch-configured-custom-models"]');
      await until(() => fetched().length === 3, '获取模型列表失败');
      type('#pmd-search', 'nova');
      await until(() => fetched().length === 2, '获取列表检索失败');
      click(fetched()[0]);
      click(fetched()[1]);
      check(trace.saves.length === 0, '尚未保存即写入模型配置');
      return bounds(modal, dialogLimits);
    },
    async save() {
      click('[data-action="add-fetched-dialog-model"]');
      await until(() => all('[data-custom-model-id]').length === 6, '多选模型未进入草稿');
      check(trace.saves.length === 0, '添加到草稿时提前写入');
      click('[data-action="save-custom-dialog-models"]');
      await until(() => trace.saves.length === 1 && !visible($(modal)), '未保存或未关闭');
      const { id, draft } = trace.saves[0];
      check(id === 'magpie' && draft.length === 6 && draft[0].name === 'GPT-6.2 Sol Pro', '配置保存丢失编辑内容');
      for (const model of [...trace.models, ...trace.fetched.slice(0, 2)]) {
        const saved = draft.find(row => row.id === model.id);
        check(saved?.contextWindow === model.contextWindow && saved.contextSource === model.contextSource,
          '编辑后丢失容量或来源 ' + model.id);
      }
      return { saved: draft.length };
    },
    async create() {
      type('#provider-search', '');
      click('#btn-open-custom-provider');
      await until(() => visible($(createForm)), '新增厂商页面未显示');
      type(`${createForm} input[name=name]`, 'Nova Studio');
      type(`${createForm} input[name=baseUrl]`, 'https://nova.example.invalid/v1');
      type(`${createForm} input[name=apiKey]`, 'fixture-only');
      click('#btn-fetch-custom-models');
      await until(() => all('[data-add-model]').length === 3, '新增厂商获取列表失败');
      click(all('[data-add-model]')[0]);
      click(all('[data-add-model]')[1]);
      return bounds('.settings-modal', [createForm]);
    },
    async complete() {
      click(`${createForm} button[type=submit]`);
      await until(() => trace.created.length === 1 && !visible($(createForm)), '新厂商未能提交');
      const { models, name } = trace.created[0];
      check(name === 'Nova Studio' && models.length === 2, '新增厂商多选失败');
      for (const added of trace.fetched.slice(0, 2)) {
        const row = models.find(m => m.id === added.id);
        check(row?.contextWindow === added.contextWindow && row.contextSource === added.contextSource,
          '新增厂商丢失容量或来源 ' + added.id);
      }
      await settle();
      check(!trace.errors.length && !trace.unexpected.length, JSON.stringify([trace.errors, trace.unexpected]));
      return { created: models.length, selected: trace.sets.at(-1), effort: trace.levels.at(-1) };
    },
  };
}
