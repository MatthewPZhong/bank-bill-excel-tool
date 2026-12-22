'use strict';

// 线下调拨单制作：模板命名、模板管理、字段变更、映射关系管理、账户映射、调拨策略表六个弹窗。
//   口径见 changes/v3.2.33/feat/offline-allocation/spec.md 与 changes/v3.2.34/feat/offline-allocation-strategy/spec.md；
//   校验与落库都在主进程，这里只做交互。
//   kit：控制器提供的弹窗骨架与提示（src/renderer-offline-allocation.js）；
//   ui：网银账单映射弹窗里可复用的子弹窗与小工具（configuration.js 导出，renderer.js 逐个注入）。
(function installOfflineAllocationDialogs(global) {
  const MODE_OPTIONS = Object.freeze([
    { mode: 'logic', label: '逻辑取值' },
    { mode: 'concat', label: '需要拼接字段' },
    { mode: 'feature', label: '字段筛选特征值' },
    { mode: 'fixed', label: '固定值' },
    // 只有付款账户、收款账户两列能选：用对方账户到模板的【调拨策略表】里查。
    { mode: 'strategy', label: '取调拨策略表', kind: 'account' }
  ]);
  const MODE_LABELS = new Map(MODE_OPTIONS.map((item) => [item.mode, item.label]));
  // 下拉框的取值带前缀，账单里恰好有一列叫「固定值」时也分得开。
  const modeValue = (mode) => `mode:${mode}`;
  const columnValue = (header) => `column:${header}`;
  const FIXED_VALUE_PLACEHOLDERS = Object.freeze({ date: '如 2026-12-18', amount: '如 1000.50', currency: '如 USD' });
  const PREVIEW_MAX_LENGTH = 80;
  // 调拨单的账户在导入账单时就定下来，之后改设置不影响已生成的行。
  const reimportNote = (changed) => `已生成的调拨单不会跟着改，要按新的${changed}生成，请重新导入账单。`;

  function createOfflineAllocationDialogs({ api, modalBridge, ui, kit }) {
    if (!api || !modalBridge || !ui || !kit) throw new TypeError('线下调拨单制作弹窗缺少依赖');
    const { escapeHtml, openValueDialog, mountDialog, confirmDialog, showMessage, failureText, succeeded, cancelled, track } = kit;

    const errorResult = (error) => ({ status: 'failed', message: error && error.message ? error.message : String(error) });
    const invoke = (call) => track(Promise.resolve().then(call)).catch(errorResult);
    const uniqueHeaders = (headers) => [...new Set((headers || []).map((header) => String(header ?? '')).filter(Boolean))];
    const ellipsis = (text) => (text.length > PREVIEW_MAX_LENGTH ? `${text.slice(0, PREVIEW_MAX_LENGTH)}……` : text);

    // 写入期间弹窗内的控件全部不可用、弹窗不能关闭；结束后恢复原样。
    //   onRelease：恢复之后调用。写入期间内容可能变过（如列表这时才读完），由调用方按当前状态重设自己的按钮。
    function createWriteLock(dialog, { onRelease = () => {} } = {}) {
      let busy = false;
      return {
        isBusy: () => busy,
        async run(task) {
          if (busy) return null;
          busy = true;
          const before = Array.from(dialog.querySelectorAll('button, input, select')).map((element) => [element, element.disabled]);
          before.forEach(([element]) => { element.disabled = true; });
          try {
            return await task();
          } finally {
            busy = false;
            before.forEach(([element, disabled]) => { element.disabled = disabled; });
            onRelease();
          }
        }
      };
    }

    // —— 模板命名（导入模板、重命名共用）：名称不合格时弹窗保留，原因写在输入框下方 ——
    function openNameDialog({ title, fileName = '', initialName = '', confirmText, submit }) {
      let lock = null;
      return openValueDialog({
        title,
        initialFocusSelector: '[data-field="template-name"]',
        canClose: () => !(lock && lock.isBusy()),
        contentHtml: `
        <div class="offline-allocation-dialog-body">
          ${fileName ? `<div class="offline-allocation-form-row"><span>账单文件</span><span class="offline-allocation-file-name">${escapeHtml(fileName)}</span></div>` : ''}
          <label class="offline-allocation-form-row">
            <span>模板名称</span>
            <input class="offline-allocation-input" type="text" data-field="template-name" maxlength="60" autocomplete="off" spellcheck="false" value="${escapeHtml(initialName)}" />
          </label>
          <p class="offline-allocation-field-error" data-role="error" hidden></p>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm">${escapeHtml(confirmText)}</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      }, (modal) => {
        lock = createWriteLock(modal.dialog);
        const input = modal.dialog.querySelector('[data-field="template-name"]');
        const error = modal.dialog.querySelector('[data-role="error"]');
        const done = async () => {
          if (lock.isBusy()) return;
          const result = await lock.run(() => submit(input.value));
          if (!modal.isCurrent()) return;
          if (succeeded(result)) {
            modal.submit(result);
            return;
          }
          error.textContent = failureText(result, '保存未完成');
          error.hidden = false;
          input.focus();
        };
        modal.dialog.querySelector('[data-action="confirm"]').addEventListener('click', done);
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
        input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) done(); });
        input.addEventListener('input', () => { error.hidden = true; });
        input.select();
      });
    }

    // 【导入模板】：选一份银行账单 → 命名 → 新建模板。成功返回结果，取消返回 null。
    async function importTemplate({ isLive, onFailure }) {
      const prepared = await invoke(() => api.prepareTemplateImport());
      if (cancelled(prepared)) return null;
      const discard = () => { Promise.resolve(api.discardTemplateImport(prepared.importToken)).catch(() => {}); };
      if (!isLive()) {
        if (succeeded(prepared)) discard();
        return null;
      }
      if (!succeeded(prepared)) {
        onFailure('导入模板失败', prepared, '读取模板文件失败');
        return null;
      }
      const created = await openNameDialog({
        title: '导入模板',
        fileName: prepared.fileName,
        initialName: prepared.suggestedName,
        confirmText: '导入',
        submit: (name) => invoke(() => api.commitTemplateImport({ importToken: prepared.importToken, name }))
      });
      if (!created) discard();
      return created;
    }

    const headerChipsHtml = (headers, className, sign) => (headers.length
      ? `<div class="offline-allocation-chips">${headers.map((header) => `<span class="offline-allocation-chip ${className}">${sign} ${escapeHtml(header || '（空白列）')}</span>`).join('')}</div>`
      : '<span class="offline-allocation-none">无</span>');

    const staleLine = (item) => `${item.label}：${item.missing.join('、')}`;

    // 【更新】：用新格式的账单替换模板字段，映射关系保留。得到 true 表示确认更新。
    function confirmHeaderUpdate(prepared) {
      const stale = prepared.staleReferences || [];
      return openValueDialog({
        title: '字段变更',
        className: 'offline-allocation-update-card',
        initialFocusSelector: prepared.identical ? '[data-action="cancel"]' : '[data-action="confirm"]',
        contentHtml: `
        <div class="offline-allocation-dialog-body">
          <p class="offline-allocation-note">模板「${escapeHtml(prepared.templateName)}」← 文件「${escapeHtml(prepared.fileName)}」</p>
          ${prepared.identical ? '<p class="notice-box offline-allocation-notice">所选文件的表头与当前模板一致，无需更新。</p>' : `
          <div class="offline-allocation-change-row"><span>新增字段（${prepared.added.length}）</span>${headerChipsHtml(prepared.added, 'is-added', '+')}</div>
          <div class="offline-allocation-change-row"><span>删除字段（${prepared.removed.length}）</span>${headerChipsHtml(prepared.removed, 'is-removed', '−')}</div>
          ${!prepared.added.length && !prepared.removed.length ? '<div class="offline-allocation-change-row"><span>字段顺序</span><span>有调整</span></div>' : ''}
          ${stale.length ? `
          <div class="offline-allocation-change-row"><span>受影响的映射（${stale.length}）</span><ul class="offline-allocation-detail-list">${stale.map((item) => `<li>${escapeHtml(staleLine(item))}</li>`).join('')}</ul></div>
          <p class="notice-box offline-allocation-notice" data-tone="warning">更新后这些映射原样保留，改为新的字段之前，用到该模板的账单不能导入。</p>` : ''}`}
        </div>
        <div class="dialog-actions right">
          ${prepared.identical ? '' : '<button class="primary-btn small" type="button" data-action="confirm">更新模板</button>'}
          <button class="secondary-btn small" type="button" data-action="cancel">返回</button>
        </div>
      `
      }, (modal) => {
        modal.dialog.querySelector('[data-action="confirm"]')?.addEventListener('click', () => modal.submit(true));
        modal.dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => modal.close());
      }).then((value) => value === true);
    }

    // —— 模板管理 ——
    function openTemplateManager({ onChange }) {
      let listed = { fields: [], templates: [] };
      let lock = null;
      let changed = false;
      const modal = mountDialog({
        title: '模板管理',
        parent: null,
        className: 'offline-allocation-template-card',
        initialFocusSelector: '[data-action="return"]',
        canClose: () => !(lock && lock.isBusy()),
        onClose: () => { if (changed) onChange(); },
        contentHtml: `
        <div class="offline-allocation-dialog-body offline-allocation-view-body" data-role="template-list" aria-busy="true"></div>
        <div class="dialog-actions split">
          <button class="secondary-btn small" type="button" data-action="strategies">调拨策略表</button>
          <div class="template-manager-bundle-right">
            <button class="secondary-btn small" type="button" data-action="import-file">导入模板配置</button>
            <button class="secondary-btn small" type="button" data-action="export-file">导出模板配置</button>
            <button class="secondary-btn small" type="button" data-action="return">返回</button>
          </div>
        </div>
      `
      });
      if (!modal) return null;
      const { dialog } = modal;
      const content = dialog.querySelector('[data-role="template-list"]');
      const exportButton = dialog.querySelector('[data-action="export-file"]');
      const strategyButton = dialog.querySelector('[data-action="strategies"]');
      // 列表读完且有模板时，【导出模板配置】【调拨策略表】才可用。
      let loaded = false;
      const syncTemplateActions = () => { [exportButton, strategyButton].forEach((button) => { button.disabled = !loaded || !listed.templates.length; }); };
      lock = createWriteLock(dialog, { onRelease: syncTemplateActions });

      function accept(result) {
        // 已保存、但主进程没能重新读出模板列表：在这里重新读。
        if (!Array.isArray(result.templates)) { reload(); return; }
        listed = { fields: result.fields, templates: result.templates };
        renderList();
      }

      function renderList() {
        content.setAttribute('aria-busy', 'false');
        loaded = true;
        syncTemplateActions();
        if (!listed.templates.length) {
          content.innerHTML = '<div class="offline-allocation-empty">还没有模板</div>';
          return;
        }
        content.innerHTML = `
          <div class="table-wrapper offline-allocation-table-wrap">
            <table class="data-table offline-allocation-template-table">
              <thead><tr><th>模板名称</th><th>执行操作</th></tr></thead>
              <tbody>${listed.templates.map((template) => `
                <tr data-template-id="${escapeHtml(template.id)}">
                  <td class="offline-allocation-file-name">${escapeHtml(template.name)}${template.staleReferences.length
    ? `<div class="offline-allocation-stale" title="${escapeHtml(template.staleReferences.map(staleLine).join('\n'))}">${template.staleReferences.length} 处映射的列已不在表头里，请点【修改】重新选择</div>` : ''}</td>
                  <td class="offline-allocation-row-actions">
                    <button class="text-action" type="button" data-template-action="edit">修改</button>
                    <button class="text-action" type="button" data-template-action="update">更新</button>
                    <button class="text-action" type="button" data-template-action="rename">重命名</button>
                    <button class="text-action danger" type="button" data-template-action="delete">删除</button>
                  </td>
                </tr>`).join('')}
              </tbody>
            </table>
          </div>
        `;
      }

      async function reload() {
        content.setAttribute('aria-busy', 'true');
        content.innerHTML = '<div class="offline-allocation-loading">正在读取…</div>';
        loaded = false;
        syncTemplateActions();
        const result = await invoke(() => api.listTemplates());
        if (!modal.isCurrent()) return;
        if (succeeded(result)) {
          accept(result);
          return;
        }
        content.setAttribute('aria-busy', 'false');
        content.innerHTML = `
          <div class="offline-allocation-load-error">
            <p>${escapeHtml(failureText(result, '读取模板失败'))}</p>
            <button class="secondary-btn small" type="button" data-action="retry">重试</button>
          </div>
        `;
        content.querySelector('[data-action="retry"]').addEventListener('click', reload);
      }

      const acceptChange = (result) => {
        changed = true;
        accept(result);
      };

      async function updateTemplate(template) {
        const prepared = await lock.run(() => invoke(() => api.prepareTemplateUpdate({ templateId: template.id })));
        if (!prepared || cancelled(prepared) || !modal.isCurrent()) return;
        if (!succeeded(prepared)) {
          showMessage('更新模板失败', failureText(prepared, '读取模板文件失败'), 'error');
          return;
        }
        const agreed = await confirmHeaderUpdate(prepared);
        if (!agreed) {
          Promise.resolve(api.discardTemplateImport(prepared.importToken)).catch(() => {});
          return;
        }
        if (!modal.isCurrent()) return;
        const result = await lock.run(() => invoke(() => api.commitTemplateUpdate({ importToken: prepared.importToken })));
        if (!modal.isCurrent()) return;
        if (!succeeded(result)) {
          showMessage('更新模板失败', failureText(result, '更新未完成'), 'error');
          return;
        }
        acceptChange(result);
      }

      async function renameTemplate(template) {
        const result = await openNameDialog({
          title: '重命名',
          initialName: template.name,
          confirmText: '保存',
          submit: (name) => invoke(() => api.renameTemplate({ templateId: template.id, name }))
        });
        if (result && modal.isCurrent()) acceptChange(result);
      }

      async function deleteTemplate(template) {
        const agreed = await confirmDialog({
          title: '删除模板',
          message: `确认删除模板「${template.name}」？`,
          detailLines: ['映射关系、特征值、账户映射与调拨策略表一并删除；已生成的调拨单和原始账单保留。'],
          warning: '删除后不可恢复。',
          confirmText: '删除',
          danger: true
        });
        if (!agreed || !modal.isCurrent()) return;
        const result = await lock.run(() => invoke(() => api.deleteTemplate({ templateId: template.id })));
        if (!modal.isCurrent()) return;
        if (!succeeded(result)) {
          showMessage('删除失败', failureText(result, '删除未完成'), 'error');
          return;
        }
        acceptChange(result);
      }

      content.addEventListener('click', (event) => {
        const button = event.target.closest('[data-template-action]');
        if (!button || lock.isBusy()) return;
        const { templateId } = button.closest('tr').dataset;
        const template = listed.templates.find((item) => String(item.id) === templateId);
        if (!template) return;
        const action = button.dataset.templateAction;
        if (action === 'edit') openMappingEditor({ fields: listed.fields, template, onSaved: acceptChange });
        else if (action === 'update') updateTemplate(template);
        else if (action === 'rename') renameTemplate(template);
        else deleteTemplate(template);
      });

      dialog.querySelector('[data-action="import-file"]').addEventListener('click', async () => {
        const prepared = await lock.run(() => invoke(() => api.prepareTemplateFileImport()));
        if (!prepared || cancelled(prepared) || !modal.isCurrent()) return;
        if (!succeeded(prepared)) {
          showMessage('导入模板配置失败', failureText(prepared, '导入未完成'), 'error');
          return;
        }
        const replaced = prepared.replacedNames || [];
        // 旧版本导出的文件（hasStrategies 为 false）没有调拨策略表：现有的不受影响，有内容的逐个写明。
        const kept = prepared.strategyKeptNames || [];
        const agreed = await confirmDialog({
          title: '导入模板配置',
          message: `文件里有 ${prepared.templateCount} 个模板：`,
          detailLines: [
            ...prepared.addedNames.map((name) => `新增：${name}`),
            ...replaced.map((name) => `覆盖：${name}${kept.includes(name) ? '（文件由旧版本导出，没有调拨策略表，保留现有的）' : ''}`)
          ],
          warning: replaced.length ? `同名模板的表头、映射关系${prepared.hasStrategies
            ? '、账户映射与调拨策略表会被文件里的内容覆盖。' : '与账户映射会被文件里的内容覆盖，调拨策略表不变。'}` : '',
          confirmText: '导入'
        });
        if (!agreed) {
          Promise.resolve(api.discardTemplateImport(prepared.importToken)).catch(() => {});
          return;
        }
        if (!modal.isCurrent()) return;
        const result = await lock.run(() => invoke(() => api.commitTemplateFileImport({ importToken: prepared.importToken })));
        if (!modal.isCurrent()) return;
        if (!succeeded(result)) {
          showMessage('导入模板配置失败', failureText(result, '导入未完成'), 'error');
          return;
        }
        acceptChange(result);
        showMessage('导入完成', [`已导入 ${result.importedCount} 个模板`, replaced.length ? reimportNote('设置') : ''].join('\n'), 'success');
      });
      exportButton.addEventListener('click', async () => {
        const result = await lock.run(() => invoke(() => api.exportTemplateFile()));
        if (!result || cancelled(result) || !modal.isCurrent()) return;
        if (!succeeded(result)) showMessage('导出失败', failureText(result, '导出未完成'), 'error');
        else showMessage('导出完成', `已导出 ${result.templateCount} 个模板：${result.fileName}`, 'success');
      });
      strategyButton.addEventListener('click', () => {
        if (!lock.isBusy() && listed.templates.length) openAllocationStrategies({ templates: listed.templates, onSaved: acceptChange });
      });
      dialog.querySelector('[data-action="return"]').addEventListener('click', () => modal.close());
      reload();
      return modal;
    }

    // —— 映射关系管理 ——
    //   每一行各种取值方式的内容分别暂存，切走再切回还在；只提交当前所选方式的内容。
    function openMappingEditor({ fields, template, onSaved }) {
      const headers = uniqueHeaders(template.headers);
      const headerSet = new Set(headers);
      let featureFilters = template.featureFilters;
      let featureResultUncertain = false;
      let dateFormat = template.dateFormat || 'auto';
      let rowFilter = { enabled: template.rowFilter.enabled === true, rules: template.rowFilter.rules || [] };
      // 特征值点【保存】即写入：关闭时据此把最新的模板列表带回模板管理。
      let featureFiltersWritten = false;
      let lock = null;
      const savedMappings = new Map(template.mappings.map((mapping) => [mapping.field, mapping]));
      const rows = fields.map((field) => {
        const mapping = savedMappings.get(field.key) || { mode: '', sources: [], value: '' };
        const of = (mode) => (mapping.mode === mode ? mapping.sources.slice() : []);
        return {
          field,
          mode: mapping.mode,
          column: mapping.mode === 'column' ? String(mapping.sources[0] || '') : '',
          logic: of('logic'),
          concat: of('concat'),
          feature: mapping.mode === 'feature' ? String(mapping.sources[0] || '') : '',
          fixed: mapping.mode === 'fixed' ? mapping.value : '',
          option: field.options ? mapping.value : ''
        };
      });

      const modal = mountDialog({
        title: `映射关系管理 - ${template.name}`,
        className: 'mapping-card offline-allocation-mapping-card',
        initialFocusSelector: '.mapping-select',
        canClose: () => !(lock && lock.isBusy()),
        contentHtml: `
        <div class="table-wrapper mapping-wrapper">
          <table class="data-table">
            <thead><tr><th>模板字段</th><th>映射字段</th></tr></thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (!modal) return null;
      const { dialog, overlay } = modal;
      const tbody = dialog.querySelector('tbody');
      lock = createWriteLock(dialog);

      const pushTool = (factory) => modalBridge.pushModal(overlay, factory);
      const backToEditor = () => modalBridge.returnToModal(overlay);

      const option = (value, text, selected) => `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(text)}</option>`;
      const isStaleColumn = (header) => Boolean(header) && !headerSet.has(header);

      function fieldOptionsHtml(row) {
        if (row.field.options) return row.field.options.map((value) => option(value, value, value === row.option)).join('');
        const modes = MODE_OPTIONS.filter((item) => !item.kind || item.kind === row.field.kind).map((item) => option(modeValue(item.mode), item.label, item.mode === row.mode));
        const columns = headers.map((header) => option(
          columnValue(header),
          [...MODE_LABELS.values()].includes(header) ? `${header}（账单的列）` : header,
          row.mode === 'column' && header === row.column
        ));
        // 模板【更新】后已不在表头里的列：保留并标红，保存时由主进程拒绝。
        if (row.mode === 'column' && isStaleColumn(row.column)) columns.push(option(columnValue(row.column), `${row.column}（已删除）`, true));
        return ['<option value=""></option>', ...modes, ...columns].join('');
      }

      function previewText(row) {
        if (row.mode === 'logic') {
          return row.logic.length
            ? row.logic.map((source, index) => `${index + 1}. ${ui.describeLogicValueCandidate(source, featureFilters)}`).join(' → ')
            : '未设置候补字段';
        }
        return row.concat.length ? row.concat.join(' ') : '';
      }

      function syncRow(row) {
        const { element } = row;
        const select = element.querySelector('.mapping-select');
        select.classList.toggle('is-stale', row.mode === 'column' && isStaleColumn(row.column));
        if (row.field.options) return;
        element.querySelectorAll('[data-mode-editor]').forEach((editor) => { editor.hidden = editor.dataset.modeEditor !== row.mode; });
        if (row.mode === 'logic') {
          const text = previewText(row);
          const preview = element.querySelector('.mapping-logic-value-preview');
          const stale = row.logic.some((source) => {
            const featureId = ui.parseLogicValueFeatureCandidate(source);
            return featureId === null ? isStaleColumn(source) : !ui.findFeatureFilterById(featureFilters, featureId);
          });
          preview.textContent = ellipsis(text);
          preview.title = text;
          preview.classList.toggle('is-empty', !row.logic.length);
          preview.classList.toggle('is-stale', stale);
        } else if (row.mode === 'concat') {
          const text = previewText(row);
          const preview = element.querySelector('.concat-preview');
          preview.textContent = ellipsis(text);
          preview.title = text;
        } else if (row.mode === 'feature') {
          const featureSelect = element.querySelector('.mapping-feature-value-select');
          ui.renderFeatureFilterOptions(featureSelect, featureFilters, row.feature);
          row.feature = featureSelect.value;
        }
      }

      function renderConcatPanel(row) {
        const panel = row.element.querySelector('.concat-picker-panel');
        const stale = row.concat.filter(isStaleColumn);
        panel.replaceChildren(...[...headers, ...stale].map((header) => {
          const item = document.createElement('div');
          item.className = isStaleColumn(header) ? 'concat-picker-option is-stale' : 'concat-picker-option';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = row.concat.includes(header);
          const index = document.createElement('span');
          index.className = 'concat-picker-index';
          index.textContent = checkbox.checked ? `${row.concat.indexOf(header) + 1}.` : '';
          const name = document.createElement('span');
          name.textContent = isStaleColumn(header) ? `${header}（已删除）` : header;
          item.append(checkbox, index, name);
          item.addEventListener('click', () => {
            row.concat = row.concat.includes(header) ? row.concat.filter((source) => source !== header) : [...row.concat, header];
            renderConcatPanel(row);
            syncRow(row);
          });
          return item;
        }));
      }

      function mountFieldRow(row) {
        const element = document.createElement('tr');
        element.dataset.field = row.field.key;
        row.element = element;
        element.innerHTML = `
          <td>${escapeHtml(row.field.label)}</td>
          <td>
            <div class="mapping-field-editor">
              <select class="mapping-select" aria-label="${escapeHtml(row.field.label)}">${fieldOptionsHtml(row)}</select>
              ${row.field.options ? '' : `
              <span class="mapping-feature-value-group" data-mode-editor="feature" hidden>
                <span class="mapping-feature-value-label">选择特征值</span>
                <select class="mapping-select mapping-feature-value-select" aria-label="${escapeHtml(row.field.label)}的特征值"></select>
              </span>
              <button class="secondary-btn small mapping-logic-value-btn" type="button" data-mode-editor="logic" hidden>设置</button>
              <span class="mapping-logic-value-preview" data-mode-editor="logic" hidden></span>
              <input class="mapping-text-input offline-allocation-fixed-value" type="text" data-mode-editor="fixed" maxlength="500" spellcheck="false"
                placeholder="${escapeHtml(FIXED_VALUE_PLACEHOLDERS[row.field.kind] || '请输入')}" aria-label="${escapeHtml(row.field.label)}的固定值" value="${escapeHtml(row.fixed)}" hidden />
              <div class="concat-field-picker" data-mode-editor="concat" hidden>
                <button class="concat-picker-trigger secondary-btn small" type="button">选择字段</button>
                <div class="concat-picker-panel" hidden></div>
                <div class="concat-preview-wrapper"><span class="concat-order-label">当前拼接顺序：</span><span class="concat-preview"></span></div>
              </div>`}
            </div>
          </td>
        `;
        const select = element.querySelector('.mapping-select');
        select.addEventListener('change', () => {
          if (row.field.options) {
            row.option = select.value;
            return;
          }
          const value = select.value;
          if (value.startsWith('mode:')) row.mode = value.slice('mode:'.length);
          else if (value) {
            row.mode = 'column';
            row.column = value.slice('column:'.length);
          } else row.mode = '';
          syncRow(row);
          if (row.mode === 'fixed') element.querySelector('.offline-allocation-fixed-value').focus();
        });
        if (!row.field.options) {
          element.querySelector('.mapping-feature-value-select').addEventListener('change', (event) => {
            row.feature = event.target.value;
            syncRow(row);
          });
          element.querySelector('.offline-allocation-fixed-value').addEventListener('input', (event) => { row.fixed = event.target.value; });
          element.querySelector('.mapping-logic-value-btn').addEventListener('click', () => pushTool(() => ui.createLogicValueDialog({
            targetField: row.field.label,
            headers,
            featureFilters,
            initialFields: row.logic,
            onDone: (sources) => {
              row.logic = sources.slice();
              syncRow(row);
              backToEditor();
            },
            onCancel: backToEditor
          })));
          element.querySelector('.concat-picker-trigger').addEventListener('click', () => {
            const panel = element.querySelector('.concat-picker-panel');
            panel.hidden = !panel.hidden;
            if (!panel.hidden) renderConcatPanel(row);
          });
        }
        tbody.appendChild(element);
        syncRow(row);
      }

      function mountSectionRow(title, { enableHead = false } = {}) {
        const element = document.createElement('tr');
        element.className = `mapping-section-row${enableHead ? ' mapping-enable-span' : ''}`;
        element.innerHTML = `<td colspan="2"><strong>${escapeHtml(title)}</strong>${enableHead ? '<span class="mapping-enable-head">启用</span>' : ''}</td>`;
        tbody.appendChild(element);
      }

      // 勾选后右侧出现【…设置】；取消设置弹窗时，从没设置过的恢复为不勾选。
      function mountToggleRow({ role, label, tips = '', checked, buttonLabel, preview = () => '', onToggle, openSetting }) {
        const element = document.createElement('tr');
        element.className = 'mapping-toggle-row mapping-enable-span';
        element.dataset.role = role;
        element.innerHTML = `
          <td>
            <label class="mapping-toggle-label">
              <span class="mapping-toggle-text">${escapeHtml(label)}</span>${tips ? ui.titleTipsHtml(tips, { inline: true, floating: true }) : ''}
              <input class="mapping-toggle-checkbox" type="checkbox"${checked ? ' checked' : ''} />
            </label>
          </td>
          <td><div class="mapping-field-editor"><button class="secondary-btn small" type="button">${escapeHtml(buttonLabel)}</button><span class="mapping-date-format-preview"></span></div></td>
        `;
        const checkbox = element.querySelector('input');
        const button = element.querySelector('button');
        const previewElement = element.querySelector('.mapping-date-format-preview');
        const sync = () => {
          button.hidden = !checkbox.checked;
          previewElement.textContent = checkbox.checked ? preview() : '';
        };
        const control = { sync, setChecked(value) { checkbox.checked = value; sync(); } };
        checkbox.addEventListener('change', () => {
          sync();
          onToggle(checkbox.checked);
          if (checkbox.checked) openSetting(control);
        });
        button.addEventListener('click', () => openSetting(control));
        tbody.appendChild(element);
        sync();
      }

      const featureUsage = () => {
        const usage = new Map();
        const add = (id, label) => {
          if (id) usage.set(String(id), [...(usage.get(String(id)) || []), label]);
        };
        rows.forEach((row) => {
          if (row.mode === 'feature') add(row.feature, row.field.label);
          if (row.mode === 'logic') row.logic.forEach((source) => add(ui.parseLogicValueFeatureCandidate(source), `${row.field.label}（逻辑取值）`));
        });
        return usage;
      };

      function openFeatureFilterManager() {
        pushTool(() => ui.createFeatureFilterManagerDialog({
          templateId: template.id,
          headers,
          featureFilters,
          resultUncertain: featureResultUncertain,
          saveFeatureFilters: (payload) => invoke(() => api.saveFeatureFilters(payload)),
          getUsage: featureUsage,
          onResultUncertain: () => { featureResultUncertain = true; },
          onChange: (next) => {
            featureFilters = next;
            featureResultUncertain = false;
            // 没在用的暂存候补里，去掉已删除的特征值：之后新建的特征值可能沿用同一编号。
            rows.forEach((row) => {
              if (row.mode !== 'logic') {
                row.logic = row.logic.filter((source) => {
                  const id = ui.parseLogicValueFeatureCandidate(source);
                  return id === null || Boolean(ui.findFeatureFilterById(featureFilters, id));
                });
              }
              if (row.mode !== 'feature' && !ui.findFeatureFilterById(featureFilters, row.feature)) row.feature = '';
              syncRow(row);
            });
            featureFiltersWritten = true;
          },
          onClose: backToEditor
        }));
      }

      rows.forEach(mountFieldRow);
      mountSectionRow('账单预处理', { enableHead: true });
      mountToggleRow({
        role: 'row-filter',
        label: '过滤账单',
        checked: rowFilter.enabled,
        buttonLabel: '规则设置',
        onToggle: (checked) => { rowFilter = { ...rowFilter, enabled: checked }; },
        openSetting: (control) => pushTool(() => ui.createRowFilterRulesDialog({
          headers,
          initialRules: rowFilter.rules,
          tooltip: `同一规则内的条件需全部满足；满足任一规则的账单行生成调拨单，其余账单行不生成。${ui.rowFilterFieldCompareHint}`,
          onDone: (rules) => {
            rowFilter = { enabled: true, rules };
            backToEditor();
          },
          onCancel: () => {
            if (!rowFilter.rules.length) {
              rowFilter = { enabled: false, rules: [] };
              control.setChecked(false);
            }
            backToEditor();
          }
        }))
      });
      mountSectionRow('个性化映射设置');
      const settingRow = document.createElement('tr');
      settingRow.className = 'mapping-setting-row';
      settingRow.dataset.role = 'feature-filter-setting';
      settingRow.innerHTML = `
        <td>特征值设置</td>
        <td><div class="mapping-field-editor"><button class="secondary-btn small" type="button">管理</button></div></td>
      `;
      settingRow.querySelector('button').addEventListener('click', openFeatureFilterManager);
      tbody.appendChild(settingRow);
      mountToggleRow({
        role: 'date-format',
        label: '存在特殊日期格式',
        tips: ui.templateDateFormatRowTips,
        checked: dateFormat !== 'auto',
        buttonLabel: '设置',
        preview: () => ui.describeTemplateDateFormat(dateFormat),
        onToggle: (checked) => { if (!checked) dateFormat = 'auto'; },
        openSetting: (control) => pushTool(() => ui.createDateFormatDialog({
          initialValue: dateFormat === 'auto' ? 'MDY' : dateFormat,
          onDone: (value) => {
            dateFormat = value;
            control.sync();
            backToEditor();
          },
          onCancel: () => {
            if (dateFormat === 'auto') control.setChecked(false);
            backToEditor();
          }
        }))
      });
      const floatingTips = ui.bindFloatingTips({ overlay, root: tbody, scroller: dialog.querySelector('.mapping-wrapper') });
      const { ownerDocument } = overlay;
      ownerDocument.addEventListener('keydown', floatingTips.hide, true);

      // 各行是弹窗打开之后才挂上的，这里补上初始焦点。
      tbody.querySelector('.mapping-select').focus();

      const toMapping = (row) => {
        const { key, options } = row.field;
        if (options) return { field: key, mode: 'option', sources: [], value: row.option };
        const sources = { column: [row.column], logic: row.logic, concat: row.concat, feature: [row.feature] }[row.mode] || [];
        return { field: key, mode: row.mode, sources, value: row.mode === 'fixed' ? row.fixed : '' };
      };

      dialog.querySelector('[data-action="save"]').addEventListener('click', async () => {
        const result = await lock.run(() => invoke(() => api.saveMappings({
          templateId: template.id, mappings: rows.map(toMapping), rowFilter, dateFormat
        })));
        if (!result || !modal.isCurrent()) return;
        if (!succeeded(result)) {
          showMessage('保存失败', failureText(result, '保存未完成'), 'error');
          return;
        }
        featureFiltersWritten = false;
        modal.submit();
        onSaved(result);
      });
      dialog.querySelector('[data-action="return"]').addEventListener('click', () => modal.close());
      modal.handle.closed.then(async () => {
        ownerDocument.removeEventListener('keydown', floatingTips.hide, true);
        if (!featureFiltersWritten) return;
        const result = await invoke(() => api.listTemplates());
        // 特征值已经写进去了：读不到最新列表时也交给模板管理重新读（读不到就停在重试），不能留着旧的特征值再改、再存回去。
        onSaved(succeeded(result) ? result : { status: 'success' });
      });
      return modal;
    }

    // —— 按模板维护的两列对照表：账户映射、调拨策略表共用 ——
    //   columns：两列的 { key, label }；itemName：一行叫什么，savedNote：另起一行的说明，都用在保存结果里；listKey：模板里存放这份列表的字段；save：保存当前模板的整份列表；
    //   confirmDiscard：有没保存的修改时，关闭前先确认；
    //   templateInHeader：「模板」下拉放在标题右侧，用「设置 → 余额管理」里「渠道」那种下拉框；否则在正文上方单独一行。
    function openTemplatePairDialog({
      title, itemName = title, savedNote = '', columns, listKey, templates: initialTemplates, save, onSaved = () => {}, parent, templateInHeader = false,
      confirmDiscard = false
    }) {
      let templates = initialTemplates;
      let activeId = String(templates[0].id);
      let lock = null;
      let discarding = false;
      const templateOptionsHtml = templates.map((template) => `<option value="${escapeHtml(template.id)}">${escapeHtml(template.name)}</option>`).join('');
      const modal = mountDialog({
        title,
        parent,
        className: `offline-allocation-account-card${templateInHeader ? ' has-header-template' : ''}`,
        initialFocusSelector: '[data-role="template-select"]',
        canClose: (reason) => {
          if (lock && lock.isBusy()) return false;
          // 只拦用户自己点的关闭。宿主在检查期间不能再开弹窗，检查完再问。
          if (!confirmDiscard || discarding || !['cancel', 'escape', 'backdrop'].includes(reason) || !isDirty()) return true;
          Promise.resolve().then(askDiscard);
          return false;
        },
        headerHtml: templateInHeader ? `
          <label class="account-mapping-template-select-wrapper">
            模板 <select data-role="template-select" aria-label="模板">${templateOptionsHtml}</select>
          </label>` : '',
        contentHtml: `${templateInHeader ? '' : `
        <div class="offline-allocation-account-toolbar">
          <label>模板<select class="mapping-select" data-role="template-select">${templateOptionsHtml}</select></label>
        </div>`}
        <div class="offline-allocation-dialog-body offline-allocation-view-body">
          <div class="table-wrapper offline-allocation-table-wrap">
            <table class="data-table offline-allocation-account-table">
              <thead><tr>${columns.map(({ label }) => `<th>${escapeHtml(label)}</th>`).join('')}<th>执行操作</th></tr></thead>
              <tbody></tbody>
            </table>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="return">返回</button>
        </div>
      `
      });
      if (!modal) return null;
      const { dialog } = modal;
      const tbody = dialog.querySelector('tbody');
      const select = dialog.querySelector('[data-role="template-select"]');
      lock = createWriteLock(dialog);

      function mountAccountRow(item = {}, { editing = false } = {}) {
        const element = document.createElement('tr');
        element.dataset.role = 'account-row';
        element.innerHTML = `
          ${columns.map(({ key, label }) => `<td><span class="offline-allocation-account-text"></span><input class="mapping-text-input" type="text" data-field="${escapeHtml(key)}" spellcheck="false" aria-label="${escapeHtml(label)}" /></td>`).join('')}
          <td class="offline-allocation-row-actions">
            <button class="text-action" type="button" data-account-action="edit"></button>
            <button class="text-action danger" type="button" data-account-action="delete">删除</button>
          </td>
        `;
        const inputs = Array.from(element.querySelectorAll('input'));
        inputs.forEach((input) => { input.value = item[input.dataset.field] || ''; });
        const setEditing = (next) => {
          element.dataset.editing = String(next);
          inputs.forEach((input) => {
            input.hidden = !next;
            input.previousElementSibling.hidden = next;
            input.previousElementSibling.textContent = input.value;
          });
          element.querySelector('[data-account-action="edit"]').textContent = next ? '完成' : '编辑';
        };
        element.querySelector('[data-account-action="edit"]').addEventListener('click', () => {
          const next = element.dataset.editing !== 'true';
          setEditing(next);
          if (next) inputs[0].focus();
        });
        element.querySelector('[data-account-action="delete"]').addEventListener('click', () => element.remove());
        setEditing(editing);
        tbody.insertBefore(element, tbody.lastElementChild);
        return inputs[0];
      }

      const draft = () => Array.from(tbody.querySelectorAll('[data-role="account-row"]')).map((element) => (
        Object.fromEntries(columns.map(({ key }) => [key, element.querySelector(`[data-field="${key}"]`).value.trim()]))
      ));
      const savedList = () => (templates.find((template) => String(template.id) === activeId) || { [listKey]: [] })[listKey];
      const isDirty = () => JSON.stringify(draft().filter((item) => columns.some(({ key }) => item[key])))
        !== JSON.stringify(savedList().map((item) => Object.fromEntries(columns.map(({ key }) => [key, item[key]]))));

      async function askDiscard() {
        const agreed = await confirmDialog({
          title: `关闭${title}`, message: `当前模板的${title}有修改还没保存，关闭后会丢失。`, confirmText: '放弃修改并关闭'
        });
        if (!agreed || !modal.isCurrent()) return;
        discarding = true;
        modal.close();
      }

      function renderRows() {
        // 标题右侧的下拉框窄，长模板名会省略：悬停显示当前模板的完整名称。
        if (templateInHeader) select.title = select.selectedOptions[0].textContent;
        tbody.innerHTML = '<tr class="add-row"><td><button class="text-action" type="button" data-account-action="add">新增</button></td><td></td><td></td></tr>';
        tbody.querySelector('[data-account-action="add"]').addEventListener('click', () => mountAccountRow({}, { editing: true }).focus());
        savedList().forEach((item) => mountAccountRow(item));
      }

      select.addEventListener('change', async () => {
        const nextId = select.value;
        if (isDirty()) {
          select.value = activeId;
          const agreed = await confirmDialog({
            title: '切换模板', message: `当前模板的${title}有修改还没保存，切换后会丢失。`, confirmText: '放弃修改并切换'
          });
          if (!agreed || !modal.isCurrent()) return;
          select.value = nextId;
        }
        activeId = nextId;
        renderRows();
      });
      dialog.querySelector('[data-action="save"]').addEventListener('click', async () => {
        const result = await lock.run(() => invoke(() => save({ templateId: Number(activeId), [listKey]: draft() })));
        if (!result || !modal.isCurrent()) return;
        if (!succeeded(result)) {
          showMessage('保存失败', failureText(result, '保存未完成'), 'error');
          return;
        }
        if (!Array.isArray(result.templates)) {
          // 已经写进去了，只是没能重新读出来：不能留着弹窗说“还没保存”。
          discarding = true;
          modal.close();
          onSaved(result);
          showMessage('保存完成', [`${title}已保存，但重新读取失败，请重新打开核对`, savedNote].filter(Boolean).join('\n'), 'warning');
          return;
        }
        templates = result.templates;
        renderRows();
        onSaved(result);
        showMessage('保存完成', [`已保存 ${savedList().length} 条${itemName}`, savedNote].join('\n'), 'success');
      });
      dialog.querySelector('[data-action="return"]').addEventListener('click', () => modal.close());
      renderRows();
      return modal;
    }

    // —— 账户映射：每个模板一份「网银账单账户号 → 中台账户号」 ——
    async function openAccountMappings({ isLive, onFailure }) {
      const listed = await invoke(() => api.listTemplates());
      if (!isLive()) return null;
      if (!succeeded(listed)) {
        onFailure('读取失败', listed, '读取账户映射失败');
        return null;
      }
      if (!listed.templates.length) {
        showMessage('账户映射', '还没有模板，请先点【导入模板】', 'info');
        return null;
      }
      return openTemplatePairDialog({
        title: '账户映射',
        columns: [{ key: 'billAccount', label: '网银账单账户号' }, { key: 'officeAccount', label: '中台账户号' }],
        listKey: 'accountMappings',
        templates: listed.templates,
        save: (payload) => api.saveAccountMappings(payload),
        parent: null
      });
    }

    // —— 调拨策略表：每个模板一份「付款账户 ↔ 收款账户」，填调拨单里最终写出的账户号 ——
    function openAllocationStrategies({ templates, onSaved }) {
      return openTemplatePairDialog({
        title: '调拨策略表',
        itemName: '调拨策略',
        savedNote: reimportNote('策略表'),
        columns: [{ key: 'payerAccount', label: '付款账户（卡号）' }, { key: 'payeeAccount', label: '收款账户（卡号）' }],
        listKey: 'allocationStrategies',
        templates,
        save: (payload) => api.saveAllocationStrategies(payload),
        onSaved,
        templateInHeader: true,
        confirmDiscard: true
      });
    }

    return Object.freeze({ importTemplate, openTemplateManager, openAccountMappings });
  }

  const exports = Object.freeze({ createOfflineAllocationDialogs });
  global.__offlineAllocationDialogs = exports;
  if (typeof module !== 'undefined' && module.exports) module.exports = exports;
})(typeof window !== 'undefined' ? window : globalThis);
