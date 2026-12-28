(function initPositionFundNatureRenderer(global) {
  'use strict';

  // v3.2.36：平盘对账重做 · 第二步「平盘资金性质校验」界面上自己的部分：主面板提示、缺表与缺买入方流水的处理、
  //   结果确认框的内容、配置里的「平盘资金性质校验」一栏、数据管理的栏目与文案。
  //   弹窗、任务、导入表格、渠道分工、账期与配置 / 数据管理的外壳由 renderer-position-reconciliation.js 提供，几个功能共用。
  //   判定都在主进程，这里只做交互；口径见 changes/v3.2.36/feat/position-fund-nature-check/spec.md。
  const LABEL = '平盘资金性质校验';
  // 每行流水的去向。前两种总是显示，其余没有时不显示。
  const OUTCOMES = Object.freeze([['changed', '已改'], ['pending', '待确认'], ['initiator', '由发起方回填'], ['missed', '未命中'], ['verified', '已核对'],
    ['none', '不判定'], ['kept', '保持原值']]);
  // 调整填在待确认表的哪张 sheet、没有调整时的结果叫什么。
  const ADJUST = Object.freeze({ sheet: '调整资金性质', autoResult: '自动判定的结果' });
  const ACCOUNT_KIND = 'account';
  const SKIP_TIPS = '勾选后，选中的 FundType 不做资金性质校验：普通值不改也不填，换汇值（带 &FX 的，以及 FX-buy、FX-sell）只回填换汇渠道。'
    + '调拨类（FundTransfer-in、FundTransfer-out）始终校验，不在选项里。\n'
    + '这个设置一直有效，直到改掉它；每次运行后会列出因此没有校验的行数。';
  const RULE_TIPS = '按对账单这一行自己的字段判定，日期按 2026-12-01 的写法比。同一组的条件全部满足才命中，满足任意一组即可；命中的几组结论相反时列入待确认。\n'
    + '只用于调拨单、订单、账户都没对上的流水；与它们的结论相反时以它们为准，并在结果里提示。对上了却判不出是否换汇的，列入待确认，规则的结论作为建议值。';
  const STALE_TEXT = '运行之后输入或设置变过（例如换了账户管理里的账户表，或删除了核对过归属的批次），或软件升级改了核对口径，之前的结果不能再用，请重新点击【开始运行】。';
  const NO_TABLE_HINT = `手上没有的，可以在【配置/数据管理】的「${LABEL}」里把对应的资金性质设为不校验。`;

  // 参数是 renderer-position-reconciliation.js 里的公共件；返回本功能的描述（各项的含义见那边的「各功能」）。
  function createFundNatureFeature({ api, sharedInputTips, state, succeeded, clone, escapeHtml, optionsHtml, labelTipsHtml, listHtml, mountDialog, confirmDialog, showMessage,
    openImportDialog, importInput, cancelImport, startRun, adjustFileHtml, noAdjustmentText }) {
    // 其他渠道或补导进来的、由我作为发起方回填的流水（outside）另计。
    const bothOf = (stats, outcome) => stats.counts[outcome] + stats.outside[outcome];
    const names = (list) => (list.length > 5 ? `${list.slice(0, 5).join('、')} 等 ${list.length} 个` : list.join('、'));
    // 各 FundType 的行数 [{ name, rows }]，如「outbound 2、Ach Return 1」。有几种列几种：要逐项核对、据此决定要不要设为不校验（spec I37）。
    const typesText = (types) => types.map((item) => `${item.name} ${item.rows}`).join('、');
    const needText = (rows, types) => `${rows} 行流水要用它核对（${typesText(types)}）`;
    const skippedText = ({ skipped }) => (skipped.length ? `按设置没有校验 ${skipped.reduce((total, item) => total + item.rows, 0)} 行：${typesText(skipped)}。` : '');

    // —— 主面板的提示 ——

    // 运行前还缺的按需的表：对账单里有要用它核对的流水，又没有设为不校验。
    const lackingInputs = (view) => [...view.inputs, view.accounts].filter((item) => !item.imported && item.neededRows > 0);
    function readyHint(view) {
      const lacking = lackingInputs(view);
      if (lacking.length) return `。运行前还要导入：${lacking.map((item) => `${item.label}，${needText(item.neededRows, item.neededTypes)}`).join('；')}。${NO_TABLE_HINT}`;
      return view.staleRun ? `。${STALE_TEXT}` : '';
    }
    function pendingHint(stats) {
      const shown = OUTCOMES.filter(([outcome], index) => index < 2 || stats.counts[outcome]).map(([outcome, label]) => `${label} ${stats.counts[outcome]} 行`);
      const { changed, pending } = stats.outside;
      return `我的渠道共 ${stats.total} 行流水：${shown.join('，')}。${changed || pending ? `另有其他渠道或补导进来的、由我作为发起方回填的流水：已改 ${changed} 行，待确认 ${pending} 行。` : ''}${stats.missing.count
        ? `有 ${stats.missing.count} 笔调拨缺买入方流水。` : ''}${skippedText(stats)}`;
    }
    function confirmedHint({ batchNo, stats }) {
      const left = bothOf(stats, 'pending');
      return `批次 ${batchNo} 已确认，改动 ${bothOf(stats, 'changed')} 行${left ? `；${left} 行待确认没有处理，列在「数据管理 → 未处理清单」里` : ''}${stats.missing.count
        ? `；${stats.missing.count} 笔调拨缺买入方流水，列在「数据管理 → 未处理清单」的导出文件里` : ''}。可点击【导出文件】导出改动的行，导回清结算系统。`;
    }
    // 渠道、规则方面要提醒的：运行完成时在主面板说一次，结果确认框里一直列着。
    function notices({ channels, ruleConflicts }) {
      return [
        channels.withoutMapping.length ? `换汇渠道 ${names(channels.withoutMapping)} 没有启用的清结算渠道映射，取不到对应的流水` : '',
        channels.withoutRows.length ? `${names(channels.withoutRows)} 在银行对账单里没有流水` : '',
        channels.conflicts.length ? `${names(channels.conflicts.map((item) => `${item.label}（${item.fxChannels.join(' / ')}）`))} 映射到不止一个换汇渠道，要填本渠道的流水都在待确认里（调拨入账填的是付款渠道的，不受影响）` : '',
        ruleConflicts.count ? `有 ${ruleConflicts.count} 行已核对的流水，自定义规则的结论与订单相反（以订单为准），如 BizId ${ruleConflicts.samples.slice(0, 3).join('、')}` : ''
      ].filter(Boolean).map((text) => `${text}。`);
    }

    // —— 运行前后要用户决定的 ——

    // 有流水要用、却没有导入的表。账户表在设置里导入，这里只说明。
    async function askMissingOrders({ missing }) {
      const detailLines = missing.map((item) => `${item.label}：${needText(item.rows, item.types)}`);
      if (missing.every((item) => item.kind === ACCOUNT_KIND)) {
        showMessage('无法运行', '有流水要用账户表核对，还没有导入，请先到「设置 → 账户管理」导入：', { tone: 'warning', detailLines, note: NO_TABLE_HINT });
        return;
      }
      const agreed = await confirmDialog({ title: '无法运行', message: '有流水要用以下的表核对，还没有导入：', detailLines, note: NO_TABLE_HINT, confirmText: '导入文件' });
      if (agreed) openImportDialog();
    }

    const missingTableHtml = ({ groups }) => `
        <div class="table-wrapper position-recon-table-wrap">
          <table class="data-table position-recon-summary-table">
            <thead><tr><th>收款渠道</th><th>情况</th><th>币种</th><th class="number">笔数</th><th class="number">金额</th></tr></thead>
            <tbody>${groups.map((group) => `
              <tr><td class="position-recon-wrap">${escapeHtml(group.channel)}</td><td class="position-recon-wrap">${escapeHtml(group.situation)}</td><td>${escapeHtml(group.currency)}</td>
                <td class="number">${escapeHtml(group.count)}</td><td class="number">${escapeHtml(group.amount)}</td></tr>`).join('')}</tbody>
          </table>
        </div>`;
    // 我发起的调拨找不到买入方流水：补导、跳过或取消。补导成功后接着运行，还缺的会再列一次。
    function openMissingBuyers({ missing }) {
      const countOf = (flag) => missing.groups.filter((group) => group[flag]).reduce((total, group) => total + group.count, 0);
      const mismatch = countOf('mismatch'); // 有单号相同的流水，但对不上
      const skipped = countOf('skipped'); // 有单号相同的流水，但 FundType 按设置不校验
      const absent = missing.count - mismatch - skipped;
      const which = (count) => (count === missing.count ? '这几笔' : `其中 ${count} 笔`);
      const modal = mountDialog({
        title: '缺买入方流水',
        titleTips: '只检查付款流水确实在本次银行对账单里的调拨单。补导的对账单只用来找买入方流水，可以分几次导，与之前补导的合并。',
        parent: null,
        className: 'position-recon-confirm-card',
        initialFocusSelector: absent ? '[data-action="import"]' : '[data-action="skip"]',
        canClose: () => !state.busy,
        contentHtml: `
        <div class="position-recon-dialog-body">
          <p class="position-recon-message">有 ${escapeHtml(missing.count)} 笔由我发起的调拨，${absent
  ? '在银行对账单里找不到买入方的入账流水，请导入这些渠道的银行对账单：' : '买入方的入账流水没有对上：'}</p>${missingTableHtml(missing)}${mismatch ? `
          <p class="position-recon-warning" data-role="mismatch">${which(mismatch)}在对账单里有单号相同的流水，只是金额、币种或方向不符。如果是后面还有几行没到，可以补导；不是的话再导入也对不上，请【跳过】，运行后在待确认表里核对处理。</p>` : ''}${skipped ? `
          <p class="position-recon-warning" data-role="skipped-type">${which(skipped)}在对账单里有单号相同的流水，但 FundType 按设置不校验，没有拿来核对。要核对请【取消】，到【配置/数据管理】改「${LABEL}」的设置再运行；也可以【跳过】，之后在「${ADJUST.sheet}」里按 BizId 填写。</p>` : ''}
          <p class="position-recon-note">也可以【跳过】先运行：没有对上的入账流水不回填，结果确认时会再列出来。</p>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="import">导入</button>
          <button class="secondary-btn small" type="button" data-action="skip">跳过</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `
      });
      if (!modal) return;
      const button = (action) => modal.dialog.querySelector(`[data-action="${action}"]`);
      // 导入期间主面板被弹窗挡住，由这里的按钮代为取消。
      const draw = () => {
        if (!modal.handle.isOpen()) return;
        const importing = state.busy === 'import';
        button('import').textContent = importing ? '取消导入' : '导入';
        button('import').disabled = importing ? state.cancelling : Boolean(state.busy);
        for (const action of ['skip', 'cancel']) button(action).disabled = Boolean(state.busy);
      };
      state.busyListeners.add(draw);
      modal.handle.closed.then(() => state.busyListeners.delete(draw));
      button('import').addEventListener('click', async () => {
        if (state.busy === 'import') { cancelImport(); return; }
        const outcome = await importInput('buyer');
        if (!outcome || !succeeded(outcome.result) || !modal.isCurrent()) return;
        modal.close();
        startRun();
      });
      button('skip').addEventListener('click', () => { modal.close(); startRun({ skipMissingBuyers: true }); });
      button('cancel').addEventListener('click', () => modal.close());
    }

    // —— 结果确认框 ——

    function summaryHtml(run) {
      const { stats, adjustments } = run;
      const columns = OUTCOMES.filter(([outcome], index) => index < 2 || bothOf(stats, outcome));
      const rowHtml = (label, counts) => `
              <tr><td>${label}</td><td class="number">${OUTCOMES.reduce((total, [outcome]) => total + counts[outcome], 0)}</td>${columns.map(([outcome]) => `<td class="number">${counts[outcome]}</td>`).join('')}</tr>`;
      const outside = OUTCOMES.some(([outcome]) => stats.outside[outcome]);
      const left = bothOf(stats, 'pending');
      const skipped = skippedText(stats);
      const warnings = [...notices(stats), ...(stats.channels.unmapped ? [`对账单里另有 ${stats.channels.unmapped} 行流水的渠道没有映射到换汇渠道，不在处理范围内。`] : [])];
      return `
        <p class="position-recon-message">账期 ${escapeHtml(run.period)}，${run.channels.length} 个换汇渠道。确认后，已改的 ${bothOf(stats, 'changed')} 行写进导出的结果${left ? `，待确认的 ${left} 行保持原样、不写进去` : ''}。</p>
        <div class="table-wrapper position-recon-table-wrap">
          <table class="data-table position-recon-summary-table">
            <thead><tr><th>流水</th><th class="number">合计</th>${columns.map(([, label]) => `<th class="number">${label}</th>`).join('')}</tr></thead>
            <tbody>${rowHtml('我的渠道', stats.counts)}${outside ? rowHtml('其他渠道、补导（由我回填）', stats.outside) : ''}</tbody>
          </table>
        </div>${skipped ? `
        <p class="position-recon-warning" data-role="skipped">${escapeHtml(`${skipped}要校验的话，请到【配置/数据管理】改「${LABEL}」的设置，再重新运行。`)}</p>` : ''}${left ? `
        <p class="position-recon-note">待确认的原因：</p>
        <div data-role="reasons">${listHtml(stats.reasons.map((item) => `${item.label}：${item.count} 行`))}</div>` : ''}${stats.missing.count ? `
        <p class="position-recon-warning" data-role="missing">有 ${stats.missing.count} 笔由我发起的调拨没有对上买入方流水，入账那一行没有回填：</p>${missingTableHtml(stats.missing)}` : ''}${warnings.length ? `
        <p class="position-recon-warning" data-role="notices">${escapeHtml(warnings.join(''))}</p>` : ''}${adjustFileHtml(run, ADJUST)}
        <p class="position-recon-note">${escapeHtml(adjustments
          ? `已读入调整「${adjustments.fileName}」共 ${adjustments.rows} 行：改值 ${adjustments.changed} 行，保持原值 ${adjustments.kept} 行，由发起方回填 ${adjustments.initiator} 行。`
          : noAdjustmentText(run))}</p>
        <p class="position-recon-warning">如有调整，请用【导出文件】导出待确认表，把要处理的行整行粘贴到「${ADJUST.sheet}」sheet，再点左下角【导入文件】。「处理方式」留空表示按这一行的 FundType、fxChannel 两列改，填「保持原值」表示不改（换汇值须已有换汇渠道），填「由发起方回填」表示留给发起方。</p>`;
    }

    // —— 配置：平盘资金性质校验 ——

    function ruleGroupHtml(group, index, options) {
      const last = group.conditions.length === 1;
      return `
          <div class="position-recon-rule-group" data-group="${index}">
            <div class="position-recon-subhead"><span>规则组 ${index + 1}</span><button class="text-action danger" type="button" data-action="remove-group">删除本组</button></div>
            ${group.conditions.map((condition, position) => `
            <div class="position-recon-rule-line" data-condition="${position}">
              <span>对账单</span>
              <select class="position-recon-input compact field" data-rule="field" aria-label="对账单字段">${optionsHtml(options.fields, condition.field, '字段')}</select>
              <select class="position-recon-input compact narrow" data-rule="operator" aria-label="比较方式">${optionsHtml(options.operators, condition.operator)}</select>
              <input class="position-recon-input compact wide" type="text" data-rule="value" maxlength="${options.valueMax}" placeholder="内容" aria-label="内容" value="${escapeHtml(condition.value)}" />
              <button class="text-action danger" type="button" data-action="remove-condition"${last ? ' disabled' : ''}>删除</button>
            </div>`).join('')}
            <button class="text-action" type="button" data-action="add-condition"${group.conditions.length >= options.maxConditions ? ' disabled' : ''}>新增条件</button>
            <div class="position-recon-rule-line">
              <span>全部满足时判为</span>
              <select class="position-recon-input compact" data-rule="conclusion" aria-label="结论">${optionsHtml(options.conclusions.map((item) => [item.value, item.label]), group.conclusion, '请选择')}</select>
            </div>
          </div>`;
    }
    const readRules = (container) => [...container.querySelectorAll('[data-group]')].map((group) => ({
      conditions: [...group.querySelectorAll('[data-condition]')].map((line) => Object.fromEntries(['field', 'operator', 'value'].map((name) => [name, line.querySelector(`[data-rule="${name}"]`).value]))),
      conclusion: group.querySelector('[data-rule="conclusion"]').value
    }));

    // page：配置 / 数据管理弹窗的外壳（renderer-position-reconciliation.js openManager）。
    async function drawConfig(page, version) {
      const { content, footer, modal } = page;
      footer.innerHTML = page.footerHtml('', page.saveButtonHtml);
      const loaded = await page.fetchOrError(() => api.getConfig());
      if (!page.current(version)) return;
      if (!succeeded(loaded)) { page.showLoadError(loaded.message); return; }
      const { options } = loaded;
      const { skipCheck } = loaded.config;
      let rules = clone(loaded.config.customRules);
      const newCondition = () => ({ field: '', operator: options.operators[0], value: '' });
      content.innerHTML = `
          <div class="position-recon-form wide">
            ${loaded.configError ? `<p class="position-recon-warning">已保存的配置无效，以下显示默认配置：${escapeHtml(loaded.configError)}</p>` : ''}
            <section class="position-recon-group">
              <h4>资金性质校验</h4>
              <div class="position-recon-skip-line">
                <label class="position-recon-check"><input type="checkbox" data-field="skip-enabled"${skipCheck.enabled ? ' checked' : ''} /><span>不开启换汇资金性质校验${labelTipsHtml(SKIP_TIPS)}</span></label>
                <span class="position-recon-skip-types" data-role="skip-types"></span>
              </div>
            </section>
            <section class="position-recon-group">
              <div class="position-recon-subhead"><h4>自定义命中规则${labelTipsHtml(RULE_TIPS)}</h4><button class="secondary-btn small" type="button" data-action="add-group">新增规则组</button></div>
              <div data-role="rules"></div>
            </section>
          </div>`;
      const enabled = content.querySelector('[data-field="skip-enabled"]');
      const form = content.querySelector('[data-role="rules"]');
      const addGroup = content.querySelector('[data-action="add-group"]');
      const types = global.__multiSelect.createMultiSelect({ host: content.querySelector('[data-role="skip-types"]'), overlay: modal.overlay, scroller: content, label: '不校验的 FundType',
        options: options.fundTypes, selected: skipCheck.types, placeholder: '请选择 FundType', panelClass: 'position-recon-floating', onChange: () => page.setDirty(true) });
      modal.handle.closed.then(types.close);
      types.setDisabled(!enabled.checked);
      enabled.addEventListener('change', () => {
        types.setDisabled(!enabled.checked);
        page.setDirty(true);
        if (enabled.checked && !types.values().length) types.open();
      });
      const drawRules = () => {
        form.innerHTML = rules.length ? rules.map((group, index) => ruleGroupHtml(group, index, options)).join('') : '<div class="position-recon-empty compact">还没有自定义命中规则</div>';
        addGroup.disabled = rules.length >= options.maxGroups;
      };
      // 增删都先把表单当前内容收回来，再整段重画。
      const change = (edit) => { rules = readRules(form); edit(); page.setDirty(true); drawRules(); };
      addGroup.addEventListener('click', () => change(() => rules.push({ conditions: [newCondition()], conclusion: '' })));
      form.addEventListener('click', (event) => {
        const button = event.target.closest('[data-action]');
        if (!button) return;
        const index = Number(button.closest('[data-group]').dataset.group);
        if (button.dataset.action === 'remove-group') change(() => rules.splice(index, 1));
        else if (button.dataset.action === 'add-condition') change(() => rules[index].conditions.push(newCondition()));
        else if (button.dataset.action === 'remove-condition') change(() => rules[index].conditions.splice(Number(button.closest('[data-condition]').dataset.condition), 1));
      });
      form.addEventListener('input', () => page.setDirty(true));
      form.addEventListener('change', () => page.setDirty(true));
      footer.querySelector('[data-action="save"]').addEventListener('click', () => page.saveConfig(() => {
        if (enabled.checked && !types.values().length) {
          showMessage('配置未填完', '已勾选「不开启换汇资金性质校验」，请在右侧选择 FundType；不需要的话请取消勾选。', { tone: 'warning' });
          return null;
        }
        return { skipCheck: { enabled: enabled.checked, types: types.values() }, customRules: readRules(form) };
      }));
      drawRules();
    }

    return Object.freeze({
      api,
      label: LABEL,
      importTips: `按需的表，在银行对账单里有对应的资金性质、又没有设为不校验时才用到。${sharedInputTips}仅支持 .xlsx，表头须与模板一致。`,
      keepOriginalsTips: '勾选后，导入的各张表与回导的待确认表各存一份原文件，可在「数据管理 → 原始文件」导出。换掉或删除后没有批次用到的会自动删除；取消勾选只影响之后的导入。',
      staleText: STALE_TEXT,
      readyHint,
      pendingHint,
      confirmedHint,
      runNote: (stats) => notices(stats).join(''),
      runBlocked: Object.freeze({ 'missing-orders': askMissingOrders, 'missing-buyers': openMissingBuyers }),
      configName: '平盘资金性质校验配置',
      autoResult: ADJUST.autoResult,
      confirmAgain: Object.freeze({ unresolved: ({ count, reasons }) => ({ title: '还有待确认的流水', message: `还有 ${count} 行待确认没有处理：`, detailLines: reasons.map((item) => `${item.label}：${item.count} 行`),
        warning: '仍然确认的话，这些行保持对账单上的原值，不写进导出的结果，列在「数据管理 → 未处理清单」里。' }) }),
      summaryHtml,
      importVerb: (item) => (item.kind === 'buyer' ? (item.imported ? '继续补导' : '补导') : ''),
      inputNote(item) {
        if (item.kind === 'buyer') {
          return item.imported ? '继续补导会与已有的合并，只增加流水；要换成更正过的，请先在【配置/数据管理】的「导入文件」里删除它' : '运行时提示缺买入方流水再补导，可以分几次导';
        }
        const skipped = item.skippedRows ? `${item.skippedRows} 行流水已设为不校验` : '';
        if (item.neededRows > 0) return `${needText(item.neededRows, item.neededTypes)}${skipped ? `，另有 ${skipped}` : ''}`;
        if (skipped) return `${skipped}，不用它核对`;
        return item.neededRows === 0 && !item.imported ? '当前的银行对账单用不到' : '';
      },
      clearedText(kind, view) {
        const buyer = view.inputs.find((item) => item.kind === 'buyer');
        return kind === 'bank' && buyer && buyer.imported ? `补导过的「${buyer.label}」会一并清空。` : '';
      },
      config: Object.freeze({ id: 'fund-nature', label: LABEL, draw: drawConfig }),
      data: Object.freeze({
        sections: Object.freeze({ result: '校验结果', unresolved: '未处理清单', transfers: '调拨平盘对账单' }),
        empty: '还没有校验结果。运行并确认后，数据按账期、批次保存在这里。',
        emptyRows: Object.freeze({ result: '没有改动的行', unresolved: '没有未处理的行', transfers: '没有付款、收款币种不同的调拨单' }),
        rowsText: (stats) => `改动 ${bothOf(stats, 'changed')} 行`,
        contents: '校验结果、未处理清单、调拨平盘对账单',
        batchNote: '这个批次记下的流水归属也一并删除：以后运行不再核对流水是不是已经归了它里面的调拨单；现有的待确认结果核对时用到了它的，要重新运行。'
      })
    });
  }

  global.__positionFundNature = Object.freeze({ createFundNatureFeature });
}(typeof window !== 'undefined' ? window : globalThis));
