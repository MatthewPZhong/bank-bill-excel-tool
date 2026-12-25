(function initPositionConfigFormRenderer(global) {
  'use strict';

  // v3.2.38：平盘对账各功能匹配配置表单共用的部分：「通用 / 按换汇渠道专属」的外壳，以及特征值表格。
  //   「平盘订单销账处理」「平盘对账数据匹配」各自的字段、规则由它们自己画（renderer-position-reconciliation.js、renderer-position-data-matching.js）。
  const GENERAL = '';

  // 参数是 renderer-position-reconciliation.js 里的公共件。
  function createPositionConfigForm({ escapeHtml, optionsHtml, clone, showMessage, succeeded }) {
    let featureSeq = 0;
    const numberText = (value) => (value === null || value === undefined ? '' : escapeHtml(value));
    const numberOf = (input) => (input.value.trim() === '' ? null : Number(input.value));

    // 数字框里填了一半的数字（如只有“-”“1e”）：浏览器给出的值是空的，不能当成“留空”——留空各有各的意思。
    function unfinishedNumberInput(container) {
      return [...container.querySelectorAll('input[type="number"]')].find((input) => !input.disabled && input.validity && input.validity.badInput) || null;
    }

    // —— 特征值 ——

    function featureRowHtml(feature, options) {
      const partial = feature.separator === options.partialSeparator;
      return `
        <tr data-feature-row data-id="${escapeHtml(feature.id)}">
          <td><input class="position-recon-input compact" type="text" data-fv="name" maxlength="30" value="${escapeHtml(feature.name)}" aria-label="特征值名" /></td>
          <td><select class="position-recon-input compact" data-fv="sourceField" aria-label="取值字段">${optionsHtml(options.fields, feature.sourceField, '请选择')}</select></td>
          <td><select class="position-recon-input compact" data-fv="separator" aria-label="取值方式">${optionsHtml(Object.entries(options.separators), feature.separator)}</select></td>
          <td><input class="position-recon-input compact narrow" type="number" min="1" max="${options.partialStartMax}" step="1" data-fv="partialStart" value="${numberText(feature.partialStart)}" aria-label="起始位"${partial ? '' : ' disabled'} /></td>
          <td><input class="position-recon-input compact narrow" type="number" min="1" step="1" data-fv="length" value="${numberText(feature.length)}" aria-label="特征长度"${partial ? ' disabled' : ''} /></td>
          <td><input class="position-recon-input compact narrow" type="number" min="0" step="1" data-fv="letterPrefixCount" value="${numberText(feature.letterPrefixCount)}" aria-label="前几位英文"${partial ? ' disabled' : ''} /></td>
          <td class="position-recon-center"><input type="checkbox" data-fv="digitsOnly" aria-label="纯数字"${feature.digitsOnly ? ' checked' : ''}${partial ? ' disabled' : ''} /></td>
          <td class="position-recon-row-actions"><button class="text-action danger" type="button" data-action="remove-feature">删除</button></td>
        </tr>`;
    }
    const featureTableHtml = (features, options) => (features.length ? `
            <div class="table-wrapper position-recon-table-wrap">
              <table class="data-table position-recon-feature-table">
                <thead><tr><th>特征值名</th><th>取值字段</th><th>取值方式</th><th>起始位</th><th>特征长度</th><th>前几位英文</th><th class="position-recon-center">纯数字</th><th>操作</th></tr></thead>
                <tbody>${features.map((feature) => featureRowHtml(feature, options)).join('')}</tbody>
              </table>
            </div>` : '<div class="position-recon-empty compact">还没有特征值</div>');
    const newFeature = () => {
      featureSeq += 1;
      return { id: `fv-${Date.now().toString(36)}-${featureSeq}`, name: '', sourceField: '', separator: '', partialStart: null, length: null, letterPrefixCount: null, digitsOnly: false, sample: '' };
    };
    const readFeatures = (container, options) => [...container.querySelectorAll('[data-feature-row]')].map((row) => {
      const field = (name) => row.querySelector(`[data-fv="${name}"]`);
      const separator = field('separator').value;
      const partial = separator === options.partialSeparator;
      return { id: row.dataset.id, name: field('name').value.trim(), sourceField: field('sourceField').value, separator,
        partialStart: partial ? numberOf(field('partialStart')) : null, length: partial ? null : numberOf(field('length')),
        letterPrefixCount: partial ? null : numberOf(field('letterPrefixCount')), digitsOnly: !partial && field('digitsOnly').checked, sample: '' };
    });
    // 特征值表格里改了一格：就地更新，不重画表单（重画会丢焦点）。取值方式决定哪些输入框可用；改了名的同步到引用它的下拉。
    // referencesOf(id)：表单里指着这个特征值的 option 元素。返回改的是不是特征值表格。
    function handleFeatureChange(target, options, referencesOf) {
      const row = target.closest('[data-feature-row]');
      if (!row) return false;
      if (target.matches('[data-fv="separator"]')) {
        const partial = target.value === options.partialSeparator;
        row.querySelector('[data-fv="partialStart"]').disabled = !partial;
        for (const name of ['length', 'letterPrefixCount', 'digitsOnly']) row.querySelector(`[data-fv="${name}"]`).disabled = partial;
      } else if (target.matches('[data-fv="name"]')) {
        for (const option of referencesOf(row.dataset.id)) option.textContent = target.value.trim() || '（未命名）';
      }
      return true;
    }

    // —— 通用 / 渠道专属 ——

    // 按换汇渠道配置，默认“通用”；渠道勾选「使用通用配置」时没有专属配置。page：配置 / 数据管理弹窗的外壳（renderer-position-reconciliation.js openManager）。
    //   html(profile, options)：一套配置的表单；read(form, options)：把表单读回一套配置；changed(target, options, form)：某个控件改了；
    //   act(action, { button, profile, options })：点了表单里带 data-action 的按钮，改 profile，返回 false 表示不认识这个动作。
    async function drawProfiles(page, version, { api, html, read, changed = () => {}, act }) {
      const { content, footer, toolbar, setDirty } = page;
      footer.innerHTML = page.footerHtml('', page.saveButtonHtml);
      const loaded = await page.fetchOrError(() => api.getConfig());
      if (!page.current(version)) return;
      if (!succeeded(loaded)) { page.showLoadError(loaded.message); return; }
      const { options } = loaded;
      const draft = clone(loaded.config);
      const channels = [...new Set([...loaded.channels, ...Object.keys(draft.channels)])];
      let channel = GENERAL;
      toolbar.innerHTML = `<label class="position-recon-toolbar-field"><span>换汇渠道</span>
          <select class="position-recon-input compact" data-field="config-channel">${optionsHtml([[GENERAL, '通用'], ...channels.map((name) => [name, Object.hasOwn(draft.channels, name) ? `${name}（专属）` : name])], GENERAL)}</select></label>`;
      content.innerHTML = `
          <div class="position-recon-form wide">
            ${loaded.configError ? `<p class="position-recon-warning">已保存的配置无效，以下显示默认配置：${escapeHtml(loaded.configError)}</p>` : ''}
            <label class="position-recon-check" data-role="inherit-row" hidden><input type="checkbox" data-field="inherit" /><span>使用通用配置</span></label>
            <div data-role="profile"></div>
          </div>`;
      const channelSelect = toolbar.querySelector('[data-field="config-channel"]');
      const inheritRow = content.querySelector('[data-role="inherit-row"]');
      const inherit = content.querySelector('[data-field="inherit"]');
      const form = content.querySelector('[data-role="profile"]');
      // 勾选「使用通用配置」时收起来的专属配置：保存前取消勾选要原样放回，不能换成通用配置的副本（会改变结果）。
      const shelved = new Map();
      const inherited = () => channel !== GENERAL && !Object.hasOwn(draft.channels, channel);
      const profile = () => (channel === GENERAL || inherited() ? draft.general : draft.channels[channel]);
      // 把表单当前内容收进草稿（渠道沿用通用配置时表单只读，不收）。数字框没填完时不收，返回 false，调用方停下。
      const commit = () => {
        if (inherited() || !form.firstElementChild) return true;
        const unfinished = unfinishedNumberInput(form);
        if (unfinished) {
          showMessage('配置未填完', '有数字框里填的不是完整的数字（比如只填了“-”或“1e”），请改正或清空后再继续。', { tone: 'warning' });
          return false;
        }
        const next = read(form, options);
        if (channel === GENERAL) draft.general = next; else draft.channels[channel] = next;
        return true;
      };
      const drawProfile = () => {
        inheritRow.hidden = channel === GENERAL;
        inherit.checked = inherited();
        form.innerHTML = html(profile(), options);
        form.classList.toggle('is-readonly', inherited());
        form.querySelectorAll('input, select, button').forEach((control) => { if (inherited()) control.disabled = true; });
      };
      channelSelect.addEventListener('change', () => {
        if (!commit()) { channelSelect.value = channel; return; }
        channel = channelSelect.value; drawProfile();
      });
      inherit.addEventListener('change', () => {
        if (inherit.checked) {
          if (!commit()) { inherit.checked = false; return; }
          shelved.set(channel, draft.channels[channel]);
          delete draft.channels[channel];
        } else {
          draft.channels[channel] = shelved.get(channel) || clone(draft.general);
          shelved.delete(channel);
        }
        const option = [...channelSelect.options].find((item) => item.value === channel);
        if (option) option.textContent = inherited() ? channel : `${channel}（专属）`;
        setDirty(true);
        drawProfile();
      });
      form.addEventListener('input', () => setDirty(true));
      form.addEventListener('change', (event) => { setDirty(true); changed(event.target, options, form); });
      form.addEventListener('click', (event) => {
        const button = event.target.closest('[data-action]');
        if (!button || inherited() || !commit()) return;
        if (act(button.dataset.action, { button, profile: profile(), options }) === false) return;
        setDirty(true);
        drawProfile();
      });
      footer.querySelector('[data-action="save"]').addEventListener('click', () => page.saveConfig(() => (commit() ? draft : null)));
      drawProfile();
    }

    return Object.freeze({ numberText, numberOf, featureTableHtml, newFeature, readFeatures, handleFeatureChange, drawProfiles });
  }

  global.__positionConfigForm = Object.freeze({ createPositionConfigForm });
}(typeof window !== 'undefined' ? window : globalThis));
