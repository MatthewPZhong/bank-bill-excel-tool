(function installConfigurationDialogs(global) {
  'use strict';
  function buildBalanceSeedConfirmationRequest(contextId) { return { contextId, confirmOverwrite: true }; }
  function createConfigurationDialogs({ services, api, modalBridge, ui, constants }) {
    const { BALANCE_DISABLED_OPTION, BALANCE_CALCULATED_OPTION, MERCHANT_ID_SELF_INPUT_OPTION, MERCHANT_ID_CURRENCY_ONLY_OPTION = '原始账单仅有币种无账户号', ADVANCED_MAPPING_FIELDS, CONCAT_FIELDS_MAPPING_FIELD, FEATURE_FILTER_MAPPING_FIELD = '字段筛选特征值', LOGIC_VALUE_MAPPING_FIELD = '逻辑取值', AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD, AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION } = constants;
    const { createOverlay, escapeHtml, createAlertDialog, createConfirmDialog, pushAlert, setStatus, applyStatementResult, applyManualBalancePromptStatus, createPendingBillSettingsDialog, createPendingBillRecordsDialog } = ui;
    const { openModal, closeModal, pushModal, replaceModal, registerModal, returnToModal } = modalBridge;
    const refreshTemplates = services.refreshTemplates;
    const REGEX_LITERAL_PATTERN_RENDERER = /^\/(.+)\/([gimsu]*)$/;
    // v3.2.19：逻辑取值至少 2 个候补字段（与 main.js LOGIC_VALUE_MIN_FIELDS 一致）
    const LOGIC_VALUE_MIN_FIELDS = 2;
    // v3.2.21：逻辑取值候补可以是特征值，存为 `\u0000__FEATURE_FILTER__:<id>`（与 file-service/common.js
    //   LOGIC_VALUE_FEATURE_CANDIDATE_PREFIX 一致）。以 NUL 开头，旧版本形如 `__FEATURE_FILTER__:1` 的源列名候补不受影响；
    //   NUL 经 innerHTML 解析会被替换，下拉框中特征值选项的 value 须用 DOM 属性赋值。
    const LOGIC_VALUE_FEATURE_CANDIDATE_PREFIX = '\u0000__FEATURE_FILTER__:';
    // v3.2.21：模板日期格式（templates.date_format；与 main.js TEMPLATE_DATE_FORMAT_LABELS 一致，日、月先后与跨 Sheet 回填
    //   「来源日期格式」同口径）。映射关系管理「个性化映射设置 → 日期格式」不勾选为 auto，勾选后在【日期格式】弹窗选日期顺序。
    const TEMPLATE_DATE_FORMAT_LABEL = '日期格式';
    // v3.2.28（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §4.1）：映射关系管理里这一行显示为
    //   「存在特殊日期格式」，文字右上角带 Tips；【设置】弹出的窗口标题仍为「日期格式」，存储不变（模板 date_format）。
    const TEMPLATE_DATE_FORMAT_ROW_LABEL = '存在特殊日期格式';
    const TEMPLATE_DATE_FORMAT_ROW_TIPS = '原始账单里带分隔符的文本日期是月在前（mm/dd/yyyy，如 09/10/2026 表示 9 月 10 日）时勾选，并在弹出的窗口里选择日期顺序。不勾选时按日在前读取，读不出有效日期时再按月在前。Excel 日期单元格、8 位数字日期（如 20260910）、年份在前的日期和英文月份不受影响。';
    // v3.2.38：网银模板的日期顺序另有「年月日时分秒」（线下调拨单共用上面的说明与弹窗，没有这一项）
    const STATEMENT_DATE_FORMAT_ROW_TIPS = `${TEMPLATE_DATE_FORMAT_ROW_TIPS}日期写成 14 位数字的年月日时分秒（如 20261228181230）时也要勾选，并选「年月日时分秒」，不勾选时读不出这种日期。`;
    // v3.2.28（spec §4.2）：「个性化映射设置 → 发生额存在负数」的 Tips（用户原文）
    const NEGATIVE_AMOUNT_CONVERSION_TIPS = '网银原始账单里作为Credit Amount和Debit Amount的映射字段的值存在负数，且可支持发生额转换。如：一笔退票，对应网银原始账单的Debit Amount=-100，实际应为Credit Amount=100，存在类似情况即可启用该功能，不然网银账单制作可能会报错。';
    // v3.2.30（spec：changes/v3.2.30/fix/big-account-exact-match/spec.md §4.2）：「个性化映射设置 → 采用双向子串识别账户号」的 Tips
    const BIDIRECTIONAL_ACCOUNT_MATCH_TIPS = '提取大账号时，默认只认与大账号或账户映射里的网银账单账户号完全相同的单元格。账单里账号与其他文字写在同一格、带分隔符或写不全（只显示尾号、存成数字丢了前导 0）时勾选：完全相同的仍优先，找不到时改为单元格与账号互相包含即算识别到，可能把交易笔数等短数字误认成账号，提取后请逐个核对。';
    // v3.2.37：个性化映射设置「只识读文件名」（与 main.js FILE_NAME_ONLY_RECOGNITION_MAPPING_FIELD 一致）
    const FILE_NAME_ONLY_RECOGNITION_TIPS = '账户和币种只按文件名确定，不看 Sheet 名，也不与账单内容核对：账单里写的账户、币种与文件名不同时，仍以文件名为准。文件名写错会直接记到错误的账户和币种，Billflow 自动制作时没有人工确认，勾选前请确认文件名准确。只在 MerchantId 为「取清结算系统银行账户信息表」时生效。文件名识别不出、或一份文件里有多段账单时，界面弹出确认页，Billflow 报失败。与「优先识读文件名/sheet名」只能勾选一个。';
    // v3.2.37：个性化映射设置「模板表头字段不固定」（与 file-service/variable-headers.js 一致），设置存模板，不是映射行
    const VARIABLE_HEADER_LABEL = '模板表头字段不固定';
    const VARIABLE_HEADER_SLOT_COUNT = 9;
    const VARIABLE_HEADER_MIN_FIXED_COUNT = 2;
    const VARIABLE_HEADER_TIPS = '银行每次给的账单，个别列的表头文字会变、列数和列的位置不变时勾选，再点【字段配置】把这些列设为「变动」。变动列按列的位置取数，不核对表头文字：银行如果把两个变动列的位置互换（如收入与支出），软件看不出来，收支会记反，收到换了表头的账单后请先核对结果。列数或固定列的位置变了的账单不会导入。';
    // v3.2.38：个性化映射设置「需要币种映射」（与 file-service/currency-value-mapping.js 一致），设置存模板，不是映射行
    const CURRENCY_VALUE_MAPPING_LABEL = '需要币种映射';
    const CURRENCY_VALUE_MAPPING_TIPS = '原始账单的币种列写的不是币种代码时勾选（如 US 表示 USD、MX 表示 MXN），再点【映射设置】逐行填写。勾选后，账单里没有填写、也不是币种代码的写法会使整份账单不生成，并列出写法和行号；余额校验只把这样的行记为无法校验。MerchantId 为「取清结算系统银行账户信息表」时币种由大账号决定，要按账单里的币种记账，请同时勾选「币种取自账单内容」；拆分行另选了币种列、软件又能直接认出大账号时，这一行仍按账单里的写法换算和核对。映射币种填错会直接记错币种，保存后请对照原始账单核对第一份输出。';
    const CURRENCY_VALUE_MAPPING_DIALOG_TIPS = '账单币种填原始账单币种列里的写法（如 US），整格比对，不分大小写，数字不看前面的 0（01 与 1 算同一种）；映射币种填币种代码（如 USD）。账单里已经是币种代码的不用填。MerchantId 为「原始账单仅有币种无账户号」时，这里填账单里的写法，【映射管理】里填映射后的币种与大账号。';
    // 「个性化映射设置 → 币种取自账单内容」的 Tips（spec changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md §3.1）
    const ROW_CURRENCY_FROM_CONTENT_TIPS = 'MerchantId 为「取清结算系统银行账户信息表」、一份原始账单里有多个币种时勾选：文件名识别或手动选择只决定账户号，币种取原始账单每一行的币种，再按账户号 + 币种找清结算系统银行账号（账户映射里可以按币种分别维护）。有交易找不到账号时不生成账单。Currency 须映射到原始账单的币种列。';
    // v3.2.37「个性化映射设置 → 需要生成自有及其他账户账单」的 Tips（spec changes/v3.2.37/feat/statement-range-all-accounts/spec.md §3.1）
    const ALL_ACCOUNTS_TIPS = '默认只有银行账户信息表里状态为“正常”、参与对账的客资账户和银行内部户可以制作账单。勾选后，状态为“正常”的客资、自有账户和银行内部户都可以，不看是否参与对账。可选的账户变多后，账单里没有写账号、或账号有多个币种时需要手动选择大账号；Billflow 任务无法手动选择，会失败，可同时勾选「优先识读文件名/sheet名」，由文件名确定账号和币种。只对 MerchantId 为「取清结算系统银行账户信息表」或勾选了共用地区的模板有影响。';
    // v3.2.38「个性化映射设置 → 原始账单为CP932 编码」的 Tips（spec changes/v3.2.38/feat/statement-cp932-source/spec.md）
    const SOURCE_CP932_TIPS = '日本的银行导出的 csv 多为 CP932（Shift-JIS）编码，不勾选时日文会读成乱码，过滤规则等也对不上。勾选后，先按 CP932 读取该模板 csv 账单的文字，再制作账单；原文件不改动，xlsx、xls 不受影响。只给 CP932 编码的账单勾选：有一个字读不出，整份就不导入。勾选前导入的模板，列名已经是乱码，保存后请按提示选一份原始账单改正列名。';
    const TEMPLATE_DATE_FORMAT_OPTIONS = [
      { value: 'DMY', label: '日在前（dd/mm/yyyy）' },
      { value: 'MDY', label: '月在前（mm/dd/yyyy）' }
    ];
    const STATEMENT_DATE_FORMAT_OPTIONS = [...TEMPLATE_DATE_FORMAT_OPTIONS, { value: 'YMDHMS', label: '年月日时分秒（yyyymmddhhmmss）' }];
    // 「日期顺序」的 Tips，一条一行
    const TEMPLATE_DATE_FORMAT_HINTS = Object.freeze([
      '日在前、月在前只影响带分隔符（/ - .）的文本日期中日、月的先后，如 09/10/2026、09-10-26；不带分隔符的 8 位数字（20260910 按年/月/日、09102026 按日/月/年读取）、四位年份在前的日期（如 2026-09-10）、英文月份和 Excel 日期单元格不受影响。',
      '日在前（不勾选时相同）：按日/月/年读取，这样读不是有效日期时（如 09/13/2026）按月/日/年读取；月在前则相反。',
      '原始账单为 mm/dd/yyyy 时请选月在前，否则日不大于 12 的日期（如 09/10/2026）会读成 10 月 9 日。'
    ]);
    const STATEMENT_DATE_FORMAT_HINTS = Object.freeze([
      ...TEMPLATE_DATE_FORMAT_HINTS,
      '年月日时分秒：另认 14 位数字的日期时间（如 20261228181230），只取年月日；月、日、时、分、秒不合理的按无效日期处理。其他写法的日期与不勾选时读法相同。'
    ]);

    // 配置写入的共同生命周期：同步锁定一次提交，关闭后仍完成后台链，界面返回绑定原句柄。
    function createDialogWriteScope(overlay, dialog) {
      let busy = false;
      let disabledBefore = [];
      registerModal(overlay, { canClose: () => !busy });
      return {
        begin() {
          const handle = modalBridge.host.getHandle(overlay);
          if (busy || !handle?.isTop()) return null;
          busy = true;
          disabledBefore = Array.from(dialog.querySelectorAll('button, input, select, textarea')).map(element => [element, element.disabled]);
          disabledBefore.forEach(([element]) => { element.disabled = true; });
          return handle;
        },
        finish(handle) {
          busy = false;
          if (handle?.isOpen()) disabledBefore.forEach(([element, disabled]) => { element.disabled = disabled; });
          disabledBefore = [];
        },
        isCurrent: handle => Boolean(handle?.isOpen() && handle.isTop())
      };
    }

    // v3.2.18 模板【更新】后映射仍引用已删除的字段：补一个「（已删除）」选项保持选中并标红，
    // 保存时由主进程校验明确拒绝（映射字段不存在），而不是在界面上显示为空、再被静默保存为空。
    // 与主进程引用收集同口径，只跳过内部存储值：固定值前缀（所有字段），按币种取大账号标记（仅 MerchantId）；
    // 以 __ 开头的普通列名、其他字段上与标记同名的真实列名照常按源字段处理。
    const INTERNAL_MAPPING_VALUE_PREFIX = '__FIXED__:';
    const MERCHANT_ID_CURRENCY_ONLY_MARKER = '__CURRENCY_ONLY_BIG_ACCOUNT__';
    // literal：值一定是源列名（如特征值的筛选字段），不按内部存储值跳过（v3.2.22）
    function ensureStaleFieldOption(select, value, targetField, { literal = false } = {}) {
      const normalized = String(value ?? '').trim();
      if (!select || !normalized) return false;
      if (!literal && normalized.startsWith(INTERNAL_MAPPING_VALUE_PREFIX)) return false;
      if (!literal && targetField === 'MerchantId' && normalized === MERCHANT_ID_CURRENCY_ONLY_MARKER) return false;
      if (Array.from(select.options).some((option) => option.value === normalized)) return false;
      const option = document.createElement('option');
      option.value = normalized;
      option.textContent = `${normalized}（已删除）`;
      option.dataset.stale = 'true';
      select.appendChild(option);
      select.value = normalized;
      select.classList.add('is-stale');
      select.addEventListener('change', () => {
        select.classList.toggle('is-stale', select.selectedOptions[0]?.dataset.stale === 'true');
      });
      return true;
    }

    // 拼接字段面板的可选项：当前表头 + 已选但不在表头中的字段（标为已删除，可取消勾选）。
    function listConcatPanelFields(headers, selectedFields) {
      const current = Array.isArray(headers) ? headers : [];
      const stale = (selectedFields || []).filter((field) => field && !current.includes(field));
      return current.map((field) => ({ field, stale: false })).concat(stale.map((field) => ({ field, stale: true })));
    }

    // 「Tips」悬停说明的图案与浮动气泡见 src/renderer/tips.js；这里只补上弹窗关闭时收起。
    function titleTipsHtml(text, options) {
      return window.__rendererTips.titleTipsHtml(text, options);
    }

    function labelTipsHtml(text) {
      return window.__rendererTips.labelTipsHtml(text);
    }

    function bindFloatingTips(options) {
      const tips = window.__rendererTips.bindFloatingTips(options);
      registerModal(options.overlay, { onDispose: tips.hide });
      return tips;
    }


    function looksLikeRegexLiteral(input) {
      if (typeof input !== 'string') {
        return false;
      }
      return REGEX_LITERAL_PATTERN_RENDERER.test(input);
    }

    function parseRegexLiteral(input) {
      const match = REGEX_LITERAL_PATTERN_RENDERER.exec(String(input || ''));
      if (!match) {
        return null;
      }
      try {
        return new RegExp(match[1], match[2]);
      } catch (_error) {
        return null;
      }
    }


    // onResult：调用方接管导出结果（账单页按直接导出的同一口径处理）；未提供时由本弹窗反馈。
    function createExportScopeDialog(kind, { onResult } = {}) {
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      const fieldLabel = kind === 'detail' ? '明细' : '余额';
      dialog.className = 'modal-card alert-card export-scope-card';
      // v3.2.18：右上角关闭；提示文字与图标垂直居中；两个范围按钮并排居中（当前批次在左）。
      dialog.innerHTML = `
        <button class="icon-close export-scope-close" type="button" data-action="close" title="关闭" aria-label="关闭">×</button>
        <div class="alert-body">
          <div class="alert-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="28" height="28"><defs><linearGradient id="exportScopeIconG" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#4285F4"/><stop offset="100%" stop-color="#9B72F2"/></linearGradient></defs><circle cx="12" cy="12" r="10" fill="none" stroke="url(#exportScopeIconG)" stroke-width="2"/><path d="M12 7v6M12 16v1" stroke="url(#exportScopeIconG)" stroke-width="2" stroke-linecap="round"/></svg>
          </div>
          <div class="alert-message">请选择要导出的范围</div>
        </div>
        <div class="dialog-actions center">
          <button class="secondary-btn small" type="button" data-scope="current">导出当前批次文件的${fieldLabel}</button>
          <button class="secondary-btn small" type="button" data-scope="all">导出所有批次文件的${fieldLabel}</button>
        </div>
      `;

      let exporting = false;
      // 初始焦点仍在「导出当前批次」，不落在右上角关闭按钮上。
      registerModal(overlay, { canClose: () => !exporting, initialFocus: () => dialog.querySelector('[data-scope="current"]') });
      // 导出进行中由 canClose 拦截；关闭不导出、不改状态栏。
      dialog.querySelector('[data-action="close"]').addEventListener('click', () => {
        closeModal(overlay);
      });
      async function runExport(scope) {
        const handle = modalBridge.host.getHandle(overlay);
        if (exporting || !handle?.isOpen()) return;
        exporting = true;
        let result;
        try {
          result = kind === 'detail'
            ? await api.files.exportDetail(scope)
            : await api.files.exportBalance(scope);
        } finally {
          exporting = false;
        }
        if (!handle.isOpen()) return;

        if (result.status === 'select-export-scope') {
          return;
        }
        closeModal(overlay, { status: 'submitted' });
        if (result.status === 'cancelled') {
          return;
        }
        if (typeof onResult === 'function') {
          onResult(result);
          return;
        }

        if (kind === 'balance' && (result.manualBalancePromptReady || result.status === 'manual-balance-required')) {
          applyManualBalancePromptStatus(result);
          if (['gap', 'mismatch', 'seed-replace'].includes(result.manualBalancePrompt?.reason)) {
            openModal(() => createManualBalanceSeedDialog(result.manualBalancePrompt));
          }
          return;
        }

        setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
          errorReportReady: Boolean(result.errorReportReady)
        });
      }

      dialog.querySelector('[data-scope="current"]').addEventListener('click', () => {
        runExport('current').catch((error) => {
          console.error(error);
          setStatus(`导出${fieldLabel}账单失败，请查看控制台`, 'error');
        });
      });
      dialog.querySelector('[data-scope="all"]').addEventListener('click', () => {
        runExport('all').catch((error) => {
          console.error(error);
          setStatus(`导出${fieldLabel}账单失败，请查看控制台`, 'error');
        });
      });
      overlay.appendChild(dialog);
      return overlay;
    }

    // v1.5.3 R1 (T1.7)：导出月度余额账单模式下点"导出余额"弹出的模板 + 年月选择对话框（PRD §5.1.2）
    // 完成按钮调 api.monthlyBalance.assemble → ready 关窗 + 主页面状态栏提示；
    // empty/error 保留弹窗等用户修改（createAlertDialog 弹错后通过 onConfirm 重开本弹窗）
    //
    // 参数：
    //   onAssembleReady(summary) —— 装配成功后由调用方（handleExportBalance 分流）接收 summary 更新 state
    //   onAssembleFailed(result) —— 装配未成功（出错、无数据或本地校验未通过 status='invalid'）时调用，调用方据此更新状态框：
    //     出错时报错文件可导出，其余情况清掉上一次尝试的报错状态（Codex 第十、十三轮）
    function createMonthlyBalanceExportDialog({ onAssembleReady, onAssembleFailed } = {}) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card alert-card monthly-balance-export-card';

      const now = new Date();
      const currentYear = now.getFullYear();
      // PRD Q13：近 10 年 ~ 今年+1（2026 当下可选 2016~2027）
      const yearOptions = [];
      for (let y = currentYear - 9; y <= currentYear + 1; y += 1) {
        yearOptions.push(y);
      }

      // PRD Q5 "普通模板"：排除子模板、主模板、虚拟 ID（虚拟 ID 本就不在 services.getTemplates() 里）
      const regularTemplates = (services.getTemplates() || []).filter((template) => {
        if (!template) return false;
        // v3.2.15（A7）：属于渠道的模板不在月度余额导出范围内（与主进程 isRegularTemplate 一致）。
        if (template.channelId) return false;
        return true;
      });

      const templateOptionsHtml = [
        '<option value="__ALL_BANKS__" selected>全部银行渠道</option>',
        ...regularTemplates.map((template) => {
          const label = escapeHtml(String(template.name || ''));
          return `<option value="${label}">${label}</option>`;
        })
      ].join('');

      const yearOptionsHtml = yearOptions
        .map((y) => `<option value="${y}">${y} 年</option>`)
        .join('');
      const monthOptionsHtml = Array.from({ length: 12 }, (_, i) => i + 1)
        .map((m) => `<option value="${m}">${m} 月</option>`)
        .join('');

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">请选择需要导出月度余额账单的银行渠道</div>
          <button class="icon-close" type="button" data-action="close">×</button>
        </div>
        <div class="monthly-balance-form">
          <label class="monthly-balance-row">
            <span class="monthly-balance-label">模板</span>
            <select class="monthly-balance-template-select mapping-text-input" data-role="template">
              ${templateOptionsHtml}
            </select>
          </label>
          <label class="monthly-balance-row">
            <span class="monthly-balance-label">时间</span>
            <div class="monthly-balance-time-picker">
              <select class="monthly-balance-year-select mapping-text-input" data-role="year">
                <option value="" selected>-- 选择年份 --</option>
                ${yearOptionsHtml}
              </select>
              <select class="monthly-balance-month-select mapping-text-input" data-role="month">
                <option value="" selected>-- 选择月份 --</option>
                ${monthOptionsHtml}
              </select>
            </div>
          </label>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="done">完成</button>
        </div>
      `;

      const templateSel = dialog.querySelector('[data-role="template"]');
      const yearSel = dialog.querySelector('[data-role="year"]');
      const monthSel = dialog.querySelector('[data-role="month"]');
      const doneButton = dialog.querySelector('[data-action="done"]');
      let assembling = false;
      let disposed = false;
      registerModal(overlay, { canClose: () => !assembling, dispose: () => { disposed = true; } });

      function currentDraft() {
        return {
          templateValue: templateSel.value || '',
          year: yearSel.value ? Number(yearSel.value) : null,
          month: monthSel.value ? Number(monthSel.value) : null
        };
      }

      dialog.querySelector('[data-action="close"]').addEventListener('click', () => {
        closeModal(overlay);
      });

      doneButton.addEventListener('click', async () => {
        if (assembling || disposed || !modalBridge.host.getHandle(overlay)?.isOpen()) return;
        const draft = currentDraft();
        const hasTemplate = draft.templateValue !== '' && draft.templateValue !== null && draft.templateValue !== undefined;
        const hasTime = Number.isInteger(draft.year) && Number.isInteger(draft.month);

        // E1 / E2 / E3：本地校验，弹 createAlertDialog 后重开本弹窗保留已填值。未通过时同样同步状态框、关闭上一次尝试的
        //   报错导出：同一弹窗内装配失败后改成未选月份再点完成，关窗后状态框不留上一次的报错（v3.2.22 B113，Codex 第十三轮）
        const localProblem = !hasTemplate && !hasTime ? '请选择模板和时间' : (!hasTemplate ? '请选择模板' : (!hasTime ? '请选择时间' : ''));
        if (localProblem) {
          if (typeof onAssembleFailed === 'function') onAssembleFailed({ status: 'invalid', message: localProblem, errorReportReady: false });
          pushAlert(overlay, () => createAlertDialog(localProblem, {
            onConfirm: null
          }));
          return;
        }

        // 后端装配
        const useAll = draft.templateValue === '__ALL_BANKS__';
        const payload = {
          templateScope: useAll ? 'all' : 'single',
          templateName: useAll ? '' : draft.templateValue,
          year: draft.year,
          month: draft.month
        };

        let result;
        assembling = true;
        doneButton.disabled = true;
        try {
          result = await api.monthlyBalance.assemble(payload);
        } catch (error) {
          // 请求本身失败（IPC 被拒绝等）同样同步状态框、关闭上一次尝试的报错导出（主进程已清除待导出引用，Codex 第十一轮）
          if (typeof onAssembleFailed === 'function') {
            onAssembleFailed({ status: 'error', message: `装配月度余额账单失败：${error?.message || error}`, errorReportReady: false });
          }
          if (!disposed && modalBridge.host.getHandle(overlay)?.isOpen()) {
            pushAlert(overlay, () => createAlertDialog(`装配月度余额账单失败：${error?.message || error}`, {
              onConfirm: null
            }));
          }
          return;
        } finally {
          assembling = false;
          if (!disposed) doneButton.disabled = false;
        }
        if (disposed || !modalBridge.host.getHandle(overlay)?.isOpen()) return;

        if (result && result.status === 'ready') {
          closeModal(overlay, { status: 'submitted' });
          if (typeof onAssembleReady === 'function') {
            onAssembleReady(result.summary);
          }
          return;
        }
        if (result && result.status === 'empty') {
          if (typeof onAssembleFailed === 'function') onAssembleFailed(result);
          pushAlert(overlay, () => createAlertDialog(result.message || '该模板 / 月份范围内无余额数据', {
            onConfirm: null
          }));
          return;
        }
        // status === 'error' 或其它失败；业务校验错误（如记录含无法写入 Excel 的字符）一并列出逐处位置（v3.2.22 B113）。
        //   状态框同步失败结果：主进程已生成报错文件时，关掉弹窗后点击状态框可导出（Codex 第六轮）
        if (typeof onAssembleFailed === 'function') onAssembleFailed(result || {});
        const lines = [result?.message || '装配月度余额账单失败']
          .concat(Array.isArray(result?.detailLines) ? result.detailLines : []);
        const text = lines.map((line) => String(line).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch])).join('<br/>');
        pushAlert(overlay, () => createAlertDialog(text, {
          onConfirm: null
        }));
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    function formatBalanceGapRange(gap) {
      return gap.missingFrom === gap.missingTo ? gap.missingFrom : `${gap.missingFrom} ~ ${gap.missingTo}`;
    }

    // 补录 / 断档 / 不一致确认的保存被准入拒绝（busy，如数据库空闲整理尚未退出）：任务未开始、
    //   未写入任何种子，主进程待补录提示不变。调用方须在 applyStatementResult 之前拦下并保留弹窗。
    function balanceSeedBusyMessage(result) {
      return `余额尚未保存：${result?.message || '当前暂时不能开始新的任务'}。请稍后再试，已填写的内容已保留。`;
    }

    function alertBalanceSeedBusy(overlay, result) {
      pushAlert(overlay, () => createAlertDialog(escapeHtml(balanceSeedBusyMessage(result)), { onConfirm: null }));
    }

    // 发生额计算余额的日期断档：先确认补录或不补录，补录时转入补录弹窗。
    function createBalanceGapConfirmDialog(prompt) {
      const { applyStatementResult } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manual-balance-card balance-gap-card';
      const gaps = Array.isArray(prompt?.gaps) ? prompt.gaps : [];
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">账单日期不连续</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="balance-gap-body">
          <p class="balance-gap-intro">以下账户的账单日期有缺失，共 ${gaps.length} 处：</p>
          <ul class="balance-gap-list">
            ${gaps.map((gap) => `
              <li class="balance-gap-item">
                <span class="balance-gap-account">银行账号 ${escapeHtml(gap.merchantId)}（${escapeHtml(gap.currency || '(空)')}）</span>
                <span class="balance-gap-detail">${escapeHtml(gap.anchorDate)} 之后下一个账单日是 ${escapeHtml(gap.targetBillDate)}，缺 ${escapeHtml(formatBalanceGapRange(gap))}</span>
              </li>
            `).join('')}
          </ul>
          <p class="balance-gap-question">是否补录断档前一日的期末余额？</p>
          <p class="balance-gap-warning">不补录的话，断档后的余额会直接接着断档前的余额计算，可能是错的，之后导入的余额也会接着这个结果计算。</p>
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="skip-all">不补录，继续生成</button>
          <button class="primary-btn small" type="button" data-action="fill">补录期末余额</button>
        </div>
      `;

      const skipBtn = dialog.querySelector('[data-action="skip-all"]');
      const fillBtn = dialog.querySelector('[data-action="fill"]');
      let saveInProgress = false;
      registerModal(overlay, { canClose: () => !saveInProgress });

      dialog.querySelector('.icon-close').addEventListener('click', () => closeModal(overlay));
      fillBtn.addEventListener('click', () => {
        const handle = modalBridge.host.getHandle(overlay);
        if (saveInProgress || !handle?.isOpen()) return;
        replaceModal(handle, () => createManualBalanceSeedDialog(prompt, {}, { gapConfirmed: true }));
      });
      skipBtn.addEventListener('click', async () => {
        const handle = modalBridge.host.getHandle(overlay);
        if (saveInProgress || !handle?.isOpen()) return;
        saveInProgress = true;
        skipBtn.disabled = true;
        fillBtn.disabled = true;
        let result = null;
        try {
          result = await api.files.saveBalanceSeed({ skipBalanceGapKeys: gaps.map((gap) => gap.key) });
          if (!result || typeof result !== 'object') throw new Error('余额生成未返回有效结果');
        } catch (error) {
          if (handle.isOpen()) {
            pushAlert(overlay, () => createAlertDialog(`余额生成失败：${escapeHtml(error?.message || String(error || '未知错误'))}`, {
              onConfirm: null
            }));
          }
          return;
        } finally {
          saveInProgress = false;
          if (handle.isOpen()) {
            skipBtn.disabled = false;
            fillBtn.disabled = false;
          }
        }

        if (result.status === 'busy') {
          if (handle.isOpen()) alertBalanceSeedBusy(overlay, result);
          return;
        }
        applyStatementResult(result);
        if (!handle.isOpen()) return;
        if (result.manualBalancePromptReady && result.manualBalancePrompt) {
          replaceModal(handle, () => createManualBalanceSeedDialog(result.manualBalancePrompt));
          return;
        }
        if (['error', 'failed'].includes(result.status)) {
          // 已弹窗列出明细的终态错误（主进程已清除待补录提示）：关闭这个已失效的窗口，不再弹摘要
          if (statementErrorDetailsAlerted(result)) {
            closeModal(overlay, { status: 'submitted', value: result });
            return;
          }
          pushAlert(overlay, () => createAlertDialog(result.message || '余额生成失败'));
          return;
        }
        closeModal(overlay, { status: 'submitted', value: result });
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    function formatBalanceAmount(value, signed = false) {
      const numericValue = Number(value);
      if (!Number.isFinite(numericValue)) return '(空)';
      const text = numericValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 12 });
      return signed && numericValue > 0 ? `+${text}` : text;
    }

    function formatBalanceMismatchDetail(mismatch) {
      const anchorLabel = mismatch.anchorSource === 'seed'
        ? `余额种子 ${mismatch.anchorDate}`
        : `上一账单日 ${mismatch.anchorDate}`;
      const missing = mismatch.missingFrom
        ? `；中间缺 ${mismatch.missingFrom === mismatch.missingTo ? mismatch.missingFrom : `${mismatch.missingFrom} ~ ${mismatch.missingTo}`}`
        : '';
      return `${mismatch.billDate}：上一日余额 ${formatBalanceAmount(mismatch.anchorBalance)}（${anchorLabel}）`
        + ` + 收入 ${formatBalanceAmount(mismatch.creditAmount)} − 支出 ${formatBalanceAmount(mismatch.debitAmount)}`
        + ` = 预期 ${formatBalanceAmount(mismatch.expectedBalance)}，账单余额 ${formatBalanceAmount(mismatch.statementBalance)}`
        + `，差额 ${formatBalanceAmount(mismatch.difference, true)}${missing}`;
    }

    // 核对说明里的金额片段：渲染时单独标黑（正文色），其余文字沿用提示的棕色（v3.2.18）。
    function seedMismatchAmount(value) {
      return { text: formatBalanceAmount(value), amount: Number.isFinite(Number(value)) };
    }

    // 标签模板：插值为片段或片段数组时原样保留（金额不与文字合并），其余按文字拼接，相邻文字合并。
    function seedMismatchParts(strings, ...values) {
      const parts = [];
      const push = (item) => {
        if (Array.isArray(item)) {
          item.forEach(push);
          return;
        }
        if (item?.amount) {
          parts.push(item);
          return;
        }
        const text = item && typeof item === 'object' ? item.text : String(item);
        if (!text) return;
        const last = parts[parts.length - 1];
        if (last && !last.amount) last.text += text;
        else parts.push({ text });
      };
      strings.forEach((text, index) => {
        push(text);
        if (index < values.length) push(values[index]);
      });
      return parts;
    }

    // 账单当日余额较多（每笔交易一个余额）时只列前后各 3 个并注明总数，避免说明撑满弹窗（v3.2.17 D1）。
    const SEED_MISMATCH_BALANCE_PREVIEW_EACH_SIDE = 3;
    // 返回「与账单当日余额」之后的部分：不超过 6 个时与 v3.2.16 相同（空格后全部列出）。
    function formatSeedMismatchStatementBalances(values) {
      const balances = Array.isArray(values) ? values : [];
      if (!balances.length) return ' (空)';
      const join = (items) => items.flatMap((value, index) => (index ? ['、', seedMismatchAmount(value)] : [seedMismatchAmount(value)]));
      if (balances.length <= SEED_MISMATCH_BALANCE_PREVIEW_EACH_SIDE * 2) return seedMismatchParts` ${join(balances)}`;
      return seedMismatchParts`（共 ${balances.length} 个）${join(balances.slice(0, SEED_MISMATCH_BALANCE_PREVIEW_EACH_SIDE))} … ${
        join(balances.slice(-SEED_MISMATCH_BALANCE_PREVIEW_EACH_SIDE))}`;
    }

    // 已有种子但首日多个余额都对不上：写明已有余额、当日收支与账单当日余额，提示核对后重填（v3.2.16 D7）。
    // 种子日期与首日之间缺日期时写明缺的日期，引导补录首日前一天的期末余额（v3.2.17 D3）。
    // 返回片段列表（金额单独成片），由 renderBalanceSeedMismatchDetail 分行渲染。
    function formatBalanceSeedMismatchDetail(seedMismatch) {
      const seedAmount = formatBalanceAmount(seedMismatch.seedBalance);
      const anchorAmount = formatBalanceAmount(seedMismatch.anchorBalance);
      const anchorNote = anchorAmount === seedAmount
        ? ''
        : seedMismatchParts`（扣回余额附加值后为 ${seedMismatchAmount(seedMismatch.anchorBalance)}）`;
      const summary = [
        seedMismatchParts`已有 ${seedMismatch.seedDate} 的余额 ${seedMismatchAmount(seedMismatch.seedBalance)}（${
          seedMismatch.seedGenerationMethod || '人工录入'}）${anchorNote}，`,
        seedMismatchParts`加上 ${seedMismatch.billDate} 收入 ${seedMismatchAmount(seedMismatch.creditAmount)}、`,
        seedMismatchParts`支出 ${seedMismatchAmount(seedMismatch.debitAmount)} 后应为 ${seedMismatchAmount(seedMismatch.expectedBalance)}，`,
        seedMismatchParts`与账单当日余额${formatSeedMismatchStatementBalances(seedMismatch.statementBalances)} 都对不上。`
      ];
      if (!seedMismatch.missingFrom) {
        return seedMismatchParts`${summary}请核对上一账单日余额（可参考账单上的期初余额）后重新填写。`;
      }
      const singleDay = seedMismatch.missingFrom === seedMismatch.missingTo;
      const missing = singleDay ? seedMismatch.missingFrom : `${seedMismatch.missingFrom} ~ ${seedMismatch.missingTo}`;
      return seedMismatchParts`${summary}${[
        seedMismatchParts`${seedMismatch.seedDate} 与 ${seedMismatch.billDate} 之间缺 ${missing} 的账单，`,
        seedMismatchParts`请先核对是否漏导了${singleDay ? '这天' : '这几天'}的账单；`,
        seedMismatchParts`也可以直接填写 ${seedMismatch.suggestedSeedDate} 的期末余额（可参考账单上的期初余额）。`
      ]}`;
    }

    // 遇「。」换行（句号留在行尾），金额包一层标黑；行间不留空白，textContent 与整段文字一致（v3.2.18）。
    function renderBalanceSeedMismatchDetail(seedMismatch) {
      const lines = [[]];
      formatBalanceSeedMismatchDetail(seedMismatch).forEach((part) => {
        if (part.amount) {
          lines[lines.length - 1].push(`<span class="manual-balance-seed-mismatch-amount">${escapeHtml(part.text)}</span>`);
          return;
        }
        part.text.split(/(?<=。)/).forEach((piece) => {
          if (!piece) return;
          lines[lines.length - 1].push(escapeHtml(piece));
          if (piece.endsWith('。')) lines.push([]);
        });
      });
      return lines.filter((line) => line.length)
        .map((line) => `<span class="manual-balance-seed-mismatch-line">${line.join('')}</span>`)
        .join('');
    }

    function formatSeedMismatchAmountInput(value) {
      const numericValue = Number(value);
      return Number.isFinite(numericValue) ? String(numericValue) : '';
    }

    // 账单里的余额逐日校验不一致：返回核查，或确认按账单余额生成（v3.2.16）。
    function createBalanceMismatchConfirmDialog(prompt) {
      const { applyStatementResult } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manual-balance-card balance-gap-card balance-mismatch-card';
      const mismatches = Array.isArray(prompt?.mismatches) ? prompt.mismatches : [];
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">余额校验不一致</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="balance-gap-body">
          <p class="balance-gap-intro">以下账户的账单余额与「上一日余额 + 当日收入 − 当日支出」对不上，共 ${mismatches.length} 处：</p>
          <ul class="balance-gap-list">
            ${mismatches.map((mismatch) => `
              <li class="balance-gap-item">
                <span class="balance-gap-account">银行账号 ${escapeHtml(mismatch.merchantId)}（${escapeHtml(mismatch.currency || '(空)')}）</span>
                <span class="balance-gap-detail">${escapeHtml(formatBalanceMismatchDetail(mismatch))}</span>
              </li>
            `).join('')}
          </ul>
          <p class="balance-gap-question">可能有漏单、重复入账，或上一日余额（余额种子）有误。请先核查账单。</p>
          <p class="balance-gap-warning">确认继续的话，余额账单按账单余额生成，并作为之后导入的起点；导入提示和报错文件会列出以上差异。</p>
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="review">返回核查</button>
          <button class="primary-btn small" type="button" data-action="confirm">确认继续生成</button>
        </div>
      `;

      const reviewBtn = dialog.querySelector('[data-action="review"]');
      const confirmBtn = dialog.querySelector('[data-action="confirm"]');
      let saveInProgress = false;
      registerModal(overlay, { canClose: () => !saveInProgress });

      dialog.querySelector('.icon-close').addEventListener('click', () => closeModal(overlay));
      reviewBtn.addEventListener('click', () => closeModal(overlay));
      confirmBtn.addEventListener('click', async () => {
        const handle = modalBridge.host.getHandle(overlay);
        if (saveInProgress || !handle?.isOpen()) return;
        saveInProgress = true;
        reviewBtn.disabled = true;
        confirmBtn.disabled = true;
        let result = null;
        try {
          result = await api.files.saveBalanceSeed({
            confirmBalanceMismatchKeys: mismatches.map((mismatch) => mismatch.key)
          });
          if (!result || typeof result !== 'object') throw new Error('余额生成未返回有效结果');
        } catch (error) {
          if (handle.isOpen()) {
            pushAlert(overlay, () => createAlertDialog(`余额生成失败：${escapeHtml(error?.message || String(error || '未知错误'))}`, {
              onConfirm: null
            }));
          }
          return;
        } finally {
          saveInProgress = false;
          if (handle.isOpen()) {
            reviewBtn.disabled = false;
            confirmBtn.disabled = false;
          }
        }

        if (result.status === 'busy') {
          if (handle.isOpen()) alertBalanceSeedBusy(overlay, result);
          return;
        }
        applyStatementResult(result);
        if (!handle.isOpen()) return;
        if (result.manualBalancePromptReady && result.manualBalancePrompt) {
          replaceModal(handle, () => createManualBalanceSeedDialog(result.manualBalancePrompt));
          return;
        }
        if (['error', 'failed'].includes(result.status)) {
          // 已弹窗列出明细的终态错误（主进程已清除待补录提示）：关闭这个已失效的窗口，不再弹摘要
          if (statementErrorDetailsAlerted(result)) {
            closeModal(overlay, { status: 'submitted', value: result });
            return;
          }
          pushAlert(overlay, () => createAlertDialog(result.message || '余额生成失败'));
          return;
        }
        closeModal(overlay, { status: 'submitted', value: result });
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // 同一账单日人工补录的期末余额与本次余额不一致：返回核查，或确认替换并生成（v3.2.16）。
    function createBalanceSeedReplaceConfirmDialog(prompt) {
      const { applyStatementResult } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manual-balance-card balance-gap-card balance-seed-replace-card';
      const replacements = Array.isArray(prompt?.replacements) ? prompt.replacements : [];
      const balanceLabel = (item) => (item.balanceSource === 'calculated' ? '计算余额' : '账单余额');
      // v3.2.24：被替换的记录可能是「余额校验」从余额账单补入的（生成方式「余额账单」），不是人工补录：按来源说明
      const fromStatement = (item) => item.generationMethod === '余额账单';
      const sourceLabel = (item) => (fromStatement(item) ? '余额账单补入' : '人工补录');
      const allSources = replacements.every(fromStatement)
        ? '余额账单补入'
        : (replacements.some(fromStatement) ? '人工补录或余额账单补入' : '人工补录');
      const detail = (item) => {
        const adjustment = Number(item.adjustment) || 0;
        const written = adjustment
          ? `（另加余额附加值 ${formatBalanceAmount(adjustment)} 后写入 ${formatBalanceAmount(item.writtenBalance)}）`
          : '';
        return `${item.billDate}：${sourceLabel(item)}余额 ${formatBalanceAmount(item.manualBalance)}，`
          + `${balanceLabel(item)} ${formatBalanceAmount(item.balance)}${written}，差额 ${formatBalanceAmount(item.difference, true)}`;
      };
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${allSources}余额将被替换</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="balance-gap-body">
          <p class="balance-gap-intro">以下账单日已有${allSources}的期末余额，与本次生成的余额不一致，共 ${replacements.length} 处：</p>
          <ul class="balance-gap-list">
            ${replacements.map((item) => `
              <li class="balance-gap-item">
                <span class="balance-gap-account">银行账号 ${escapeHtml(item.merchantId)}（${escapeHtml(item.currency || '(空)')}）</span>
                <span class="balance-gap-detail">${escapeHtml(detail(item))}</span>
              </li>
            `).join('')}
          </ul>
          <p class="balance-gap-question">请先核查哪一个余额是对的。</p>
          <p class="balance-gap-warning">确认替换的话，余额账单按本次余额生成，并用它覆盖${allSources}的余额，之后导入从它接着计算；不替换请返回核查，余额账单不会生成。</p>
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="review">返回核查</button>
          <button class="primary-btn small" type="button" data-action="confirm">确认替换并生成</button>
        </div>
      `;

      const reviewBtn = dialog.querySelector('[data-action="review"]');
      const confirmBtn = dialog.querySelector('[data-action="confirm"]');
      let saveInProgress = false;
      registerModal(overlay, { canClose: () => !saveInProgress });

      dialog.querySelector('.icon-close').addEventListener('click', () => closeModal(overlay));
      reviewBtn.addEventListener('click', () => closeModal(overlay));
      confirmBtn.addEventListener('click', async () => {
        const handle = modalBridge.host.getHandle(overlay);
        if (saveInProgress || !handle?.isOpen()) return;
        saveInProgress = true;
        reviewBtn.disabled = true;
        confirmBtn.disabled = true;
        let result = null;
        try {
          result = await api.files.saveBalanceSeed({
            confirmBalanceSeedReplaceKeys: replacements.map((item) => item.key)
          });
          if (!result || typeof result !== 'object') throw new Error('余额生成未返回有效结果');
        } catch (error) {
          if (handle.isOpen()) {
            pushAlert(overlay, () => createAlertDialog(`余额生成失败：${escapeHtml(error?.message || String(error || '未知错误'))}`, {
              onConfirm: null
            }));
          }
          return;
        } finally {
          saveInProgress = false;
          if (handle.isOpen()) {
            reviewBtn.disabled = false;
            confirmBtn.disabled = false;
          }
        }

        if (result.status === 'busy') {
          if (handle.isOpen()) alertBalanceSeedBusy(overlay, result);
          return;
        }
        applyStatementResult(result);
        if (!handle.isOpen()) return;
        if (result.manualBalancePromptReady && result.manualBalancePrompt) {
          replaceModal(handle, () => createManualBalanceSeedDialog(result.manualBalancePrompt));
          return;
        }
        if (['error', 'failed'].includes(result.status)) {
          // 已弹窗列出明细的终态错误（主进程已清除待补录提示）：关闭这个已失效的窗口，不再弹摘要
          if (statementErrorDetailsAlerted(result)) {
            closeModal(overlay, { status: 'submitted', value: result });
            return;
          }
          pushAlert(overlay, () => createAlertDialog(result.message || '余额生成失败'));
          return;
        }
        closeModal(overlay, { status: 'submitted', value: result });
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.17：补录余额「导入余额文件」——待补录账号键（银行账号 + 币种），与主进程 balanceAccountKey 同口径：
    //   各部分的 @ 先转义再以 @@ 连接（release 审查：原样拼接时 X@@Y / USD 与 X / Y@@USD 同键，确认清单中后一行覆盖前一行，
    //   连续补录会把后一行的余额按前一个账户提交）
    function manualBalanceAccountKey(account) {
      const part = (value) => String(value ?? '').trim().replace(/@/g, '@a');
      return `${part(account?.merchantId)}@@${part(account?.currency)}`;
    }

    // 缺种子的普通补录与「核对上一账单日余额」（v3.2.22 D1）prompt 可导入余额文件、可被确认后连续保存
    //   （断档、余额不一致、人工补录替换确认都不行）。
    function isImportableManualBalancePrompt(prompt) {
      return Boolean(prompt) && !prompt.reason;
    }

    // 预填余额用普通小数：String 会把 1e-7 这类小额写成指数，主进程补录校验不接受指数写法。保留 12 位小数（余额链路口径）。
    function formatImportedBalanceInput(value) {
      if (value === null || value === undefined) return '';
      if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
      const text = String(value);
      if (!/e/i.test(text)) return text;
      return value.toFixed(12).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
    }

    // 补录请求带上界面所示的账号与输出名称，主进程与当前待补录提示核对，不一致即拒绝（不写到别的账号或银行）。
    function manualBalanceAccountBinding(prompt) {
      if (!prompt || typeof prompt.merchantId !== 'string' || !prompt.merchantId) return {};
      return {
        merchantId: prompt.merchantId,
        currency: typeof prompt.currency === 'string' ? prompt.currency : '',
        ...(typeof prompt.templateName === 'string' && prompt.templateName ? { templateName: prompt.templateName } : {})
      };
    }

    function manualBalanceGroupName(prompt) {
      return String(prompt?.templateName ?? '').trim();
    }

    // v3.2.22：导入余额文件时同一账号同一账单日有多个不同的期末余额（D4）——逐账号列出该日全部行供单选，
    //   附「余额来源」「余额获取方式」供参考；这三列紧跟「选择」，窗口放大时不必横向滚动就能比较。onConfirm(selections) 收到 Map（账号键 → 所选行）；取消或关闭即放弃本次导入。
    let balanceFileChoiceSeq = 0;
    function createBalanceFileChoiceDialog({ accounts, fileName, onConfirm }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manual-balance-card balance-file-choice-card';
      const choiceAccounts = (Array.isArray(accounts) ? accounts : [])
        .filter((account) => account?.source === 'choice' && Array.isArray(account.choices) && account.choices.length);
      const radioPrefix = `balance-file-choice-${balanceFileChoiceSeq += 1}`;
      const cell = (value) => escapeHtml(String(value ?? '') || '-');
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">选择余额</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="balance-gap-body balance-file-choice-body">
          <p class="balance-gap-intro">${escapeHtml(fileName || '余额文件')} 中以下 ${choiceAccounts.length} 个账号在同一账单日有多个不同的期末余额，请为每个账号选择一条作为上一账单日余额：</p>
          ${choiceAccounts.map((account, groupIndex) => `
          <section class="balance-file-choice-group" data-group-index="${groupIndex}">
            <div class="balance-file-choice-title">银行账号 ${escapeHtml(String(account.merchantId || ''))}（${escapeHtml(String(account.currency || '(空)'))}）· 当前账单日期 ${escapeHtml(String(account.targetBillDate || ''))}</div>
            <div class="table-wrapper balance-file-choice-table-wrap">
              <table class="data-table balance-file-choice-table">
                <thead>
                  <tr>
                    <th>选择</th>
                    <th>期末余额</th>
                    <th>余额来源</th>
                    <th>余额获取方式</th>
                    <th>账单日期</th>
                    <th>银行名</th>
                    <th>开户地</th>
                    <th>币种</th>
                    <th>银行账户号</th>
                    <th>行号</th>
                  </tr>
                </thead>
                <tbody>
                  ${account.choices.map((choice, choiceIndex) => `
                  <tr class="balance-file-choice-row" data-choice-index="${choiceIndex}">
                    <td><input class="balance-file-choice-radio" type="radio" name="${radioPrefix}-${groupIndex}" value="${choiceIndex}" aria-label="选择文件第 ${escapeHtml(String(choice.rowNumber ?? ''))} 行" /></td>
                    <td class="balance-file-choice-amount">${cell(formatImportedBalanceInput(choice.endBalance))}</td>
                    <td class="balance-file-choice-text">${cell(choice.balanceSource)}</td>
                    <td class="balance-file-choice-text">${cell(choice.balanceMethod)}</td>
                    <td>${cell(choice.billDate)}</td>
                    <td class="balance-file-choice-text">${cell(choice.bankName)}</td>
                    <td class="balance-file-choice-text">${cell(choice.location)}</td>
                    <td>${cell(choice.currency)}</td>
                    <td class="manual-balance-context-account">${cell(choice.merchantId)}</td>
                    <td>${cell(choice.rowNumber)}</td>
                  </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </section>`).join('')}
        </div>
        <div class="dialog-actions right balance-file-choice-actions">
          <p class="balance-gap-warning balance-file-choice-message" data-role="choice-message" role="alert" hidden></p>
          <button class="secondary-btn small" type="button" data-action="choice-cancel">取消</button>
          <button class="primary-btn small" type="button" data-action="choice-confirm">确认</button>
        </div>
      `;
      const message = dialog.querySelector('[data-role="choice-message"]');
      const cancel = () => closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
      dialog.querySelector('.icon-close').addEventListener('click', cancel);
      dialog.querySelector('[data-action="choice-cancel"]').addEventListener('click', cancel);
      // 已提示过未选账号时，选择变化后同步重算剩余数；都选好后隐藏提示。
      const refreshMissingMessage = () => {
        if (message.hidden) return;
        const missing = [...dialog.querySelectorAll('.balance-file-choice-group')]
          .filter((group) => !group.querySelector('.balance-file-choice-radio:checked')).length;
        if (missing) message.textContent = `还有 ${missing} 个账号未选择余额（已标红）`;
        else message.hidden = true;
      };
      // 点整行即选中该行（单选）；键盘切换单选同样清除该组红框。
      dialog.querySelectorAll('.balance-file-choice-row').forEach((row) => {
        const radio = row.querySelector('.balance-file-choice-radio');
        const markChosen = () => {
          row.closest('.balance-file-choice-group')?.classList.remove('is-invalid');
          refreshMissingMessage();
        };
        row.addEventListener('click', (event) => {
          if (event.target !== radio) radio.checked = true;
          markChosen();
        });
        radio.addEventListener('change', markChosen);
      });
      dialog.querySelector('[data-action="choice-confirm"]').addEventListener('click', () => {
        const selections = new Map();
        let missing = 0;
        dialog.querySelectorAll('.balance-file-choice-group').forEach((group) => {
          const account = choiceAccounts[Number(group.dataset.groupIndex)];
          const checked = group.querySelector('.balance-file-choice-radio:checked');
          group.classList.toggle('is-invalid', !checked);
          if (!checked) {
            missing += 1;
            return;
          }
          selections.set(manualBalanceAccountKey(account), account.choices[Number(checked.value)]);
        });
        if (missing) {
          // 提示在常驻的按钮栏里；正文滚到第一个未选的账号并聚焦，账号多或窗口放大时也看得到漏选的是哪个
          message.textContent = `还有 ${missing} 个账号未选择余额（已标红）`;
          message.hidden = false;
          const firstInvalid = dialog.querySelector('.balance-file-choice-group.is-invalid');
          if (firstInvalid && typeof firstInvalid.scrollIntoView === 'function') firstInvalid.scrollIntoView({ block: 'start' });
          firstInvalid?.querySelector('.balance-file-choice-radio')?.focus({ preventScroll: true });
          return;
        }
        onConfirm(selections);
        closeModal(overlay, { status: 'submitted', value: selections.size });
      });
      overlay.appendChild(dialog);
      return overlay;
    }

    // 把选择余额弹窗的结果填回导入结果：所选行的日期与余额作为预填值，来源标为「已选择」并写明所选行。
    function applyBalanceFileChoices(importResult, selections) {
      const accounts = (Array.isArray(importResult?.accounts) ? importResult.accounts : []).map((account) => {
        if (account?.source !== 'choice') return account;
        const choice = selections.get(manualBalanceAccountKey(account));
        if (!choice) return account;
        const total = Array.isArray(account.choices) ? account.choices.length : 0;
        return {
          ...account,
          billDate: String(choice.billDate || ''),
          endBalance: choice.endBalance,
          source: 'chosen',
          reason: `已从同日 ${total} 条中选择第 ${choice.rowNumber} 行${choice.balanceSource ? `（余额来源：${choice.balanceSource}）` : ''}`
        };
      });
      return { ...importResult, accounts };
    }

    function createManualBalanceSeedDialog(prompt, draft = {}, queueState = null) {
      // 余额不一致、人工补录替换只有确认框，不进入补录。
      if (prompt?.reason === 'mismatch') {
        return createBalanceMismatchConfirmDialog(prompt);
      }
      if (prompt?.reason === 'seed-replace') {
        return createBalanceSeedReplaceConfirmDialog(prompt);
      }
      const isGapPrompt = prompt?.reason === 'gap';
      // 断档 prompt 未经确认时（导入后自动弹出、点击状态框）先显示确认框。
      if (isGapPrompt && queueState?.gapConfirmed !== true) {
        return createBalanceGapConfirmDialog(prompt);
      }
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manual-balance-card';
      const promptQueueIndex = Number.isInteger(prompt?.queueIndex) && prompt.queueIndex > 0 ? prompt.queueIndex : 0;
      const promptQueueTotal = Number.isInteger(prompt?.queueTotal) && prompt.queueTotal > 0 ? prompt.queueTotal : 0;
      const currentQueue = queueState || { index: promptQueueIndex || 1, total: promptQueueTotal || 0 };
      const queueIndex = promptQueueIndex || currentQueue.index || 1;
      const queueTotal = promptQueueTotal || currentQueue.total || 0;
      const merchantId = prompt?.merchantId || 'N/A';
      const currency = prompt?.currency || '(空)';
      const targetBillDate = prompt?.targetBillDate || 'N/A';
      const remainingGapCount = isGapPrompt && Array.isArray(prompt.gaps) ? prompt.gaps.length : 0;
      const progressText = isGapPrompt
        ? `账单日期断档，还有 ${remainingGapCount} 处待处理`
        : `第 ${queueIndex} 个账号${queueTotal ? `，共 ${queueTotal} 个` : ''}`;
      const gapRange = isGapPrompt ? formatBalanceGapRange(prompt) : '';
      // 已有种子但首日对不上（v3.2.16 D7）：说明对不上的明细，预填已有种子的日期与金额供修改。
      const seedMismatch = !isGapPrompt && prompt?.seedMismatch && typeof prompt.seedMismatch === 'object'
        ? prompt.seedMismatch
        : null;
      const manualTitle = isGapPrompt
        ? '补录断档前一日余额'
        : (seedMismatch ? '核对上一账单日余额' : '补录上一账单日余额');
      // v3.2.17：普通缺种子补录可从余额文件批量提取待补录账号的余额，转到「余额确认」视图；
      //   v3.2.22：核对上一账单日余额也可导入（清单为当前核对账号与本组缺种子账号）。
      const canImportBalanceFile = isImportableManualBalancePrompt(prompt)
        && (Boolean(seedMismatch) || (Array.isArray(prompt.pendingAccounts) && prompt.pendingAccounts.length > 0))
        && typeof api.files?.importBalanceSeedFile === 'function';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${manualTitle}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="manual-balance-view" data-view="manual">
          <div class="manual-balance-context">
            <div class="manual-balance-progress">${progressText}</div>
            <div class="manual-balance-context-grid">
              <div class="manual-balance-context-row">
                <span class="manual-balance-context-label">银行账号</span>
                <span class="manual-balance-context-value manual-balance-context-account" title="${escapeHtml(merchantId)}">${escapeHtml(merchantId)}</span>
              </div>
              <div class="manual-balance-context-row">
                <span class="manual-balance-context-label">币种</span>
                <span class="manual-balance-context-tag" title="${escapeHtml(currency)}">${escapeHtml(currency)}</span>
              </div>
              <div class="manual-balance-context-row">
                <span class="manual-balance-context-label">${isGapPrompt ? '断档后首个账单日' : '当前账单日期'}</span>
                <span class="manual-balance-context-value" title="${escapeHtml(targetBillDate)}">${escapeHtml(targetBillDate)}</span>
              </div>
              ${isGapPrompt ? `
              <div class="manual-balance-context-row">
                <span class="manual-balance-context-label">缺失日期</span>
                <span class="manual-balance-context-value" title="${escapeHtml(gapRange)}">${escapeHtml(gapRange)}</span>
              </div>` : ''}
            </div>
            ${seedMismatch ? `
            <div class="balance-gap-warning manual-balance-seed-mismatch">
              ${renderBalanceSeedMismatchDetail(seedMismatch)}
            </div>` : ''}
          </div>
          <div class="manual-balance-form">
            <label class="manual-balance-row">
              <span class="manual-balance-label">${isGapPrompt ? '请选择补录日期' : '请选择上一账单日日期'}</span>
              <input class="mapping-text-input manual-balance-input manual-balance-date-input" type="text" value="" />
            </label>
            <label class="manual-balance-row">
              <span class="manual-balance-label">${isGapPrompt ? '请输入该日期期末余额' : '请输入上一账单日余额'}</span>
              <input class="mapping-text-input manual-balance-input manual-balance-amount-input" type="text" spellcheck="false" value="" />
            </label>
          </div>
          ${canImportBalanceFile ? `
          <div class="dialog-actions left-right">
            <div class="dialog-actions-left">
              <button class="secondary-btn small" type="button" data-action="import-balance-file">导入余额文件</button>
            </div>
            <div class="dialog-actions-right">
              <button class="primary-btn small" type="button" data-action="done">完成</button>
            </div>
          </div>` : `
          <div class="dialog-actions right">
            ${isGapPrompt ? '<button class="secondary-btn small" type="button" data-action="skip-gap">不补录此处</button>' : ''}
            <button class="primary-btn small" type="button" data-action="done">完成</button>
          </div>`}
        </div>
        ${canImportBalanceFile ? `
        <div class="manual-balance-view manual-balance-confirm-view" data-view="confirm" hidden>
          <div class="balance-gap-body manual-balance-confirm-body">
            <p class="manual-balance-confirm-summary" data-role="confirm-summary"></p>
            <p class="notice-box">标为「需手工录入」的账号请补全上一账单日日期与余额；从文件提取的余额也可修改。</p>
            <div class="table-wrapper manual-balance-confirm-table-wrap">
              <table class="data-table manual-balance-confirm-table">
                <thead>
                  <tr>
                    <th>银行账号</th>
                    <th>币种</th>
                    <th>当前账单日期</th>
                    <th>上一账单日日期</th>
                    <th>上一账单日余额${labelTipsHtml('余额按人工补录的原值保存（不含余额附加值）。')}</th>
                    <th>来源</th>
                  </tr>
                </thead>
                <tbody></tbody>
              </table>
            </div>
            <p class="balance-gap-warning manual-balance-confirm-message" data-role="confirm-message" hidden></p>
          </div>
          <div class="dialog-actions right">
            <button class="secondary-btn small" type="button" data-action="confirm-back">返回</button>
            <button class="primary-btn small" type="button" data-action="confirm-save">确认</button>
          </div>
        </div>` : ''}
      `;

      const titleEl = dialog.querySelector('.dialog-title');
      const manualView = dialog.querySelector('[data-view="manual"]');
      const confirmView = dialog.querySelector('[data-view="confirm"]');
      if (confirmView) bindFloatingTips({ overlay, root: confirmView, scroller: confirmView.querySelector('.table-wrapper') });
      const dateInput = dialog.querySelector('.manual-balance-date-input');
      const amountInput = dialog.querySelector('.manual-balance-amount-input');
      // 核对弹窗：不缺日期时预填已有种子的日期与金额；种子日期与首日之间缺日期时预填首日前一天、金额留空（v3.2.17 D3）。
      const seedMismatchGap = Boolean(seedMismatch?.missingFrom);
      dateInput.value = draft.billDate || (isGapPrompt
        ? prompt.suggestedSeedDate || ''
        : (seedMismatch?.suggestedSeedDate || seedMismatch?.seedDate || ''));
      dateInput.type = dateInput.value ? 'date' : 'text';
      amountInput.value = draft.endBalance
        || (seedMismatch && !seedMismatchGap ? formatSeedMismatchAmountInput(seedMismatch.anchorBalance) : '');

      dateInput.addEventListener('focus', () => {
        if (dateInput.type !== 'date') {
          dateInput.type = 'date';
        }

        dateInput.showPicker?.();
      });
      dateInput.addEventListener('blur', () => {
        if (!dateInput.value) {
          dateInput.type = 'text';
        }
      });
      const doneBtn = dialog.querySelector('[data-action="done"]');
      const skipGapBtn = dialog.querySelector('[data-action="skip-gap"]');
      const importBtn = dialog.querySelector('[data-action="import-balance-file"]');
      const confirmBackBtn = dialog.querySelector('[data-action="confirm-back"]');
      const confirmSaveBtn = dialog.querySelector('[data-action="confirm-save"]');
      const confirmTbody = confirmView ? confirmView.querySelector('tbody') : null;
      const confirmSummary = confirmView ? confirmView.querySelector('[data-role="confirm-summary"]') : null;
      const confirmMessage = confirmView ? confirmView.querySelector('[data-role="confirm-message"]') : null;
      // 保存、导入、确认后连续保存期间统一锁定：不能关闭、不能再次点击。
      let saveInProgress = false;
      registerModal(overlay, { canClose: () => !saveInProgress });

      function setControlsBusy(busy) {
        dialog.querySelectorAll('[data-action]').forEach((button) => { button.disabled = busy; });
        if (confirmTbody) {
          // 已保存成功的行保持只读：不会再提交，改了也不生效。
          confirmTbody.querySelectorAll('tr').forEach((row) => {
            const locked = busy || row.classList.contains('is-saved');
            row.querySelectorAll('input').forEach((input) => { input.disabled = locked; });
          });
        }
      }

      async function runExclusive(task) {
        const handle = modalBridge.host.getHandle(overlay);
        if (saveInProgress || !handle?.isOpen()) return null;
        saveInProgress = true;
        setControlsBusy(true);
        try {
          return await task();
        } finally {
          saveInProgress = false;
          if (handle.isOpen()) setControlsBusy(false);
        }
      }

      function currentDraft() {
        return { billDate: dateInput.value, endBalance: amountInput.value };
      }

      function showBalanceSeedSaveFailure(error) {
        const message = escapeHtml(error?.message || String(error || '未知错误'));

        pushAlert(overlay, () => createAlertDialog(`余额补录失败：${message}`, {
          onConfirm: null
        }));
      }

      // lockHeld：调用方已通过 runExclusive 持有锁（余额确认后的连续保存），这里不再加锁、解锁。
      async function saveBalanceSeedWithFeedback(request, { lockHeld = false } = {}) {
        const handle = modalBridge.host.getHandle(overlay);
        if (!lockHeld && (saveInProgress || !handle?.isOpen())) return null;
        if (!lockHeld) {
          saveInProgress = true;
          setControlsBusy(true);
        }
        try {
          const result = await api.files.saveBalanceSeed(request);
          if (!result || typeof result !== 'object') {
            throw new Error('余额补录未返回有效结果');
          }
          return result;
        } catch (error) {
          showBalanceSeedSaveFailure(error);
          return null;
        } finally {
          if (!lockHeld) {
            saveInProgress = false;
            if (handle.isOpen()) setControlsBusy(false);
          }
        }
      }

      function handleSaveResult(result, invalidDraft = currentDraft()) {
        const handle = modalBridge.host.getHandle(overlay);
        // 准入拒绝（busy）：任务未开始、种子未写入、主进程待补录提示未变。保留弹窗、当前视图与全部草稿，
        //   不交给 applyStatementResult（会清掉待补录状态），提示稍后重试。
        if (result.status === 'busy') {
          if (!handle?.isOpen()) return;
          setConfirmMessage(balanceSeedBusyMessage(result));
          alertBalanceSeedBusy(overlay, result);
          return;
        }
        if (result.status === 'manual-balance-invalid') {
          applyManualBalancePromptStatus(result);
          if (!handle?.isOpen()) return;
          // 待补录账号已变化：按主进程当前提示重新打开，不带入原账号的草稿。
          const nextDraft = result.errorCode === 'BALANCE_SEED_ACCOUNT_CHANGED' ? {} : invalidDraft;
          replaceModal(handle, () => createManualBalanceSeedDialog(
            result.manualBalancePrompt,
            nextDraft,
            currentQueue
          ));
          return;
        }

        applyStatementResult(result);

        if (result.manualBalancePromptReady && result.manualBalancePrompt) {
          if (!handle?.isOpen()) return;
          // 已在断档补录流程中：下一处断档直接进补录弹窗，不再重复确认；
          // 从首次补录转入断档时仍先弹统一确认框。
          replaceModal(handle, () => createManualBalanceSeedDialog(
            result.manualBalancePrompt,
            {},
            { index: queueIndex + 1, total: queueTotal, gapConfirmed: isGapPrompt }
          ));
          return;
        }

        if (['error', 'failed'].includes(result.status) && !result.manualBalancePromptReady) {
          // 已弹窗列出明细的终态错误（主进程已清除待补录提示）：关闭这个已失效的补录窗口，不再弹摘要
          if (statementErrorDetailsAlerted(result)) {
            closeModal(overlay, { status: 'submitted', value: result });
            return;
          }
          pushAlert(overlay, () => createAlertDialog(result.message || '余额补录失败'));
          return;
        }
        closeModal(overlay, { status: 'submitted', value: result });
      }

      // 已存在同日余额时先确认覆盖，再按原逻辑处理结果。
      function handleSubmitResult(result, invalidDraft) {
        if (result.status === 'confirm-overwrite') {
          pushModal(overlay, () => createConfirmDialog({
              message: '该日期的余额已存在，确认覆盖吗？',
              confirmText: '确认覆盖',
              cancelText: '取消',
              onConfirm: async () => {
                const overwriteResult = await saveBalanceSeedWithFeedback(
                  buildBalanceSeedConfirmationRequest(result.contextId)
                );
                if (!overwriteResult) return;
                handleSaveResult(overwriteResult, invalidDraft);
              }
            })
          );
          return;
        }
        handleSaveResult(result, invalidDraft);
      }

      // ---- v3.2.17 余额确认视图 ----
      let importedFileName = '';
      // 连续保存最近一次确认的主进程提示；中途 IPC 异常后再点【确认】从这里接着保存
      //   （主进程若其实已前进到下一个账号，会按请求账号核对拒绝，不会写错账号）。
      let chainPrompt = prompt;
      // 已保存成功的账号（跨重试保留），不再自动提交；导入清单只属于本弹窗的分组（输出名称），跨分组即停。
      const savedAccountKeys = new Set();
      const importGroupName = manualBalanceGroupName(prompt);

      function showView(view) {
        const showConfirm = view === 'confirm';
        manualView.hidden = showConfirm;
        if (confirmView) confirmView.hidden = !showConfirm;
        dialog.classList.toggle('manual-balance-card--confirm', showConfirm);
        titleEl.textContent = showConfirm ? '余额确认' : manualTitle;
      }

      function setConfirmMessage(message) {
        if (!confirmMessage) return;
        confirmMessage.textContent = message || '';
        confirmMessage.hidden = !message;
      }

      function renderConfirmRows(importResult) {
        const accounts = Array.isArray(importResult.accounts) ? importResult.accounts : [];
        const matchedCount = accounts.filter((account) => account.source === 'file').length;
        const chosenCount = accounts.filter((account) => account.source === 'chosen').length;
        const manualCount = accounts.length - matchedCount - chosenCount;
        importedFileName = String(importResult.fileName || '');
        confirmSummary.textContent = `已从 ${importedFileName || '余额文件'} 提取 ${matchedCount + chosenCount} 个账号的余额`
          + (chosenCount ? `（其中 ${chosenCount} 个从同日多个余额中选择）` : '')
          + (manualCount ? `，${manualCount} 个需手工录入` : '')
          + (importResult.skippedRowCount ? `；文件中 ${importResult.skippedRowCount} 行因银行账户号、账单日期或期末余额无效被跳过` : '');
        confirmTbody.innerHTML = accounts.map((account) => {
          const chosen = account.source === 'chosen';
          const fromFile = account.source === 'file' || chosen;
          const sourceText = chosen ? '已选择' : (fromFile ? '来自文件' : '需手工录入');
          const accountText = String(account.merchantId || '');
          const currencyText = String(account.currency || '');
          // 核对上一账单日余额的账号：早于已有余额日期的余额不会用于本次核对（主进程同样拒绝）
          const minDate = String(account.minBillDate || '');
          return `
            <tr class="manual-balance-confirm-row${fromFile ? '' : ' is-manual'}"
              data-merchant-id="${escapeHtml(accountText)}"
              data-currency="${escapeHtml(currencyText)}"
              data-target-bill-date="${escapeHtml(String(account.targetBillDate || ''))}"
              data-min-bill-date="${escapeHtml(minDate)}">
              <td class="manual-balance-context-account">${escapeHtml(accountText)}</td>
              <td>${escapeHtml(currencyText || '(空)')}</td>
              <td>${escapeHtml(String(account.targetBillDate || ''))}</td>
              <td>
                <input class="mapping-text-input manual-balance-confirm-date" type="date" aria-label="上一账单日日期" value="${escapeHtml(String(account.billDate || ''))}"${minDate ? ` min="${escapeHtml(minDate)}"` : ''} />
                ${minDate ? `<div class="manual-balance-source-reason manual-balance-confirm-date-hint">不早于已有余额日期 ${escapeHtml(minDate)}</div>` : ''}
              </td>
              <td><input class="mapping-text-input manual-balance-confirm-amount" type="text" spellcheck="false" aria-label="上一账单日余额" value="${escapeHtml(formatImportedBalanceInput(account.endBalance))}" /></td>
              <td>
                <span class="manual-balance-source-tag ${chosen ? 'is-chosen' : (fromFile ? 'is-file' : 'is-manual')}">${sourceText}</span>
                ${(chosen || !fromFile) && account.reason ? `<div class="manual-balance-source-reason">${escapeHtml(String(account.reason))}</div>` : ''}
              </td>
            </tr>`;
        }).join('');
        confirmTbody.querySelectorAll('tr').forEach((row) => {
          if (savedAccountKeys.has(confirmRowKey(row))) markRowSaved(row);
        });
        setConfirmMessage('');
      }

      function confirmRowKey(row) {
        return manualBalanceAccountKey({ merchantId: row.dataset.merchantId || '', currency: row.dataset.currency || '' });
      }

      // 保存成功的行标为「已保存」并只读；重试只提交其余账号。
      function markRowSaved(row) {
        if (!row) return;
        row.classList.remove('is-manual', 'is-invalid');
        row.classList.add('is-saved');
        row.title = '';
        row.querySelectorAll('input').forEach((input) => { input.disabled = true; });
        const sourceCell = row.cells[row.cells.length - 1];
        if (sourceCell) sourceCell.innerHTML = '<span class="manual-balance-source-tag is-saved">已保存</span>';
      }

      // 轻量校验：日期与余额必填、日期早于当前账单日期；数值合法性仍以主进程为准。
      function collectConfirmedEntries() {
        const entries = new Map();
        let invalidCount = 0;
        confirmTbody.querySelectorAll('tr').forEach((row) => {
          if (row.classList.contains('is-saved')) return;
          const billDate = row.querySelector('.manual-balance-confirm-date').value.trim();
          const endBalance = row.querySelector('.manual-balance-confirm-amount').value.trim();
          const targetDate = row.dataset.targetBillDate || '';
          const minDate = row.dataset.minBillDate || '';
          let problem = '';
          if (!billDate || !endBalance) problem = '请填写上一账单日日期与余额';
          else if (targetDate && billDate >= targetDate) problem = '上一账单日日期必须早于当前账单日期';
          else if (minDate && billDate < minDate) problem = `上一账单日日期不能早于已有余额的日期 ${minDate}`;
          row.classList.toggle('is-invalid', Boolean(problem));
          row.title = problem;
          if (problem) {
            invalidCount += 1;
            return;
          }
          const account = { merchantId: row.dataset.merchantId || '', currency: row.dataset.currency || '' };
          entries.set(manualBalanceAccountKey(account), { ...account, billDate, endBalance });
        });
        return { entries, invalidCount };
      }

      // 确认后逐个账号沿用现有补录保存：主进程每次只接受当前提示的账号并重算，返回下一个提示；
      //   下一个仍是清单内的普通缺种子账号就继续，否则停下交给原有处理（断档、不一致、覆盖确认、报错或完成）。
      // 本弹窗分组内、清单里、尚未保存成功的普通缺种子账号才自动保存。
      function canAutoSave(nextPrompt, entries) {
        if (!isImportableManualBalancePrompt(nextPrompt)) return false;
        if (manualBalanceGroupName(nextPrompt) !== importGroupName) return false;
        const key = manualBalanceAccountKey(nextPrompt);
        return entries.has(key) && !savedAccountKeys.has(key);
      }

      async function saveConfirmedEntries(entries) {
        const total = entries.size;
        let savedThisRun = 0;
        let activePrompt = chainPrompt;
        let lastResult = null;
        let lastEntry = null;
        while (canAutoSave(activePrompt, entries)) {
          const key = manualBalanceAccountKey(activePrompt);
          const entry = entries.get(key);
          setConfirmMessage(`正在保存第 ${savedThisRun + 1} / ${total} 个账号的余额…`);
          const result = await saveBalanceSeedWithFeedback({
            billDate: entry.billDate,
            endBalance: entry.endBalance,
            ...manualBalanceAccountBinding(activePrompt)
          }, { lockHeld: true });
          if (!result) {
            setConfirmMessage('');
            return null;
          }
          lastResult = result;
          lastEntry = entry;
          // busy（如数据库空闲整理尚未退出）、cancelled 时任务未开始，种子没有写入，不能标为已保存。
          if (['manual-balance-invalid', 'confirm-overwrite', 'error', 'failed', 'busy', 'cancelled'].includes(result.status)) break;
          savedAccountKeys.add(key);
          savedThisRun += 1;
          markRowSaved([...confirmTbody.querySelectorAll('tr')].find((row) => confirmRowKey(row) === key));
          const nextPrompt = result.manualBalancePromptReady ? result.manualBalancePrompt : null;
          if (!canAutoSave(nextPrompt, entries)) break;
          applyStatementResult(result);
          activePrompt = nextPrompt;
          chainPrompt = nextPrompt;
        }
        setConfirmMessage('');
        return lastResult ? { result: lastResult, entry: lastEntry } : null;
      }

      dialog.querySelector('.icon-close').addEventListener('click', closeModal);
      skipGapBtn?.addEventListener('click', async () => {
        const result = await saveBalanceSeedWithFeedback({ skipBalanceGapKeys: [prompt.gapKey] });
        if (!result) return;
        handleSaveResult(result);
      });
      doneBtn.addEventListener('click', async () => {
        const payload = {
          billDate: dateInput.value,
          endBalance: amountInput.value,
          ...manualBalanceAccountBinding(prompt)
        };
        const result = await saveBalanceSeedWithFeedback(payload);
        if (!result) return;
        handleSubmitResult(result, currentDraft());
      });
      importBtn?.addEventListener('click', async () => {
        const result = await runExclusive(async () => {
          try {
            return await api.files.importBalanceSeedFile();
          } catch (error) {
            return { status: 'error', message: error?.message || String(error || '未知错误') };
          }
        });
        if (!result || result.status === 'cancelled') return;
        if (result.status !== 'success') {
          const detail = Array.isArray(result.detailLines) && result.detailLines.length
            ? `<br>${result.detailLines.map((line) => escapeHtml(String(line))).join('<br>')}`
            : '';
          pushAlert(overlay, () => createAlertDialog(`导入余额文件失败：${escapeHtml(result.message || '未知错误')}${detail}`, {
            onConfirm: null
          }));
          return;
        }
        const handle = modalBridge.host.getHandle(overlay);
        if (!handle?.isOpen()) return;
        // v3.2.22：同日多个不同余额先弹「选择余额」，选定后再进入余额确认；取消即放弃本次导入，留在原视图。
        const needsChoice = (Array.isArray(result.accounts) ? result.accounts : []).some((account) => account?.source === 'choice');
        if (needsChoice) {
          pushModal(overlay, () => createBalanceFileChoiceDialog({
            accounts: result.accounts,
            fileName: result.fileName,
            onConfirm: (selections) => {
              if (!modalBridge.host.getHandle(overlay)?.isOpen()) return;
              renderConfirmRows(applyBalanceFileChoices(result, selections));
              showView('confirm');
            }
          }));
          return;
        }
        renderConfirmRows(result);
        showView('confirm');
      });
      confirmBackBtn?.addEventListener('click', () => {
        if (saveInProgress) return;
        // 已有账号保存成功、主进程提示已前进：按当前提示重建补录弹窗，不回到旧账号的表单。
        if (chainPrompt !== prompt) {
          const handle = modalBridge.host.getHandle(overlay);
          if (!handle?.isOpen()) return;
          replaceModal(handle, () => createManualBalanceSeedDialog(chainPrompt, {}, currentQueue));
          return;
        }
        showView('manual');
      });
      confirmSaveBtn?.addEventListener('click', async () => {
        if (saveInProgress) return;
        const { entries, invalidCount } = collectConfirmedEntries();
        if (invalidCount) {
          setConfirmMessage(`有 ${invalidCount} 个账号的日期或余额需要补全或修正（已标红）`);
          return;
        }
        const outcome = await runExclusive(() => saveConfirmedEntries(entries));
        if (!outcome) return;
        handleSubmitResult(outcome.result, {
          billDate: outcome.entry.billDate,
          endBalance: outcome.entry.endBalance
        });
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    function cloneBigAccountItems(bigAccounts = []) {
      return bigAccounts.map((item) => {
        // v1.5.3 R2：保留 accountNature（'client' / 'own'），缺省 'client'
        const rawNature = typeof item.accountNature === 'string' ? item.accountNature.trim() : '';
        return {
          merchantId: String(item.merchantId || ''),
          currencies: Array.isArray(item.currencies) ? item.currencies.slice() : [],
          isMultiCurrency: Boolean(item.isMultiCurrency),
          accountNature: rawNature === 'own' ? 'own' : 'client'
        };
      });
    }

    // v3.2.16：MerchantId「原始账单仅有币种无账户号」的 币种 → 大账号 草稿
    function cloneCurrencyBigAccountPairs(pairs = []) {
      return (Array.isArray(pairs) ? pairs : []).map((pair) => ({
        currency: String((pair && pair.currency) || '').trim().toUpperCase(),
        merchantId: String((pair && pair.merchantId) || '').trim()
      }));
    }

    // v3.2.38：「需要币种映射」的 账单币种 → 映射币种 草稿
    function cloneCurrencyValuePairs(pairs = []) {
      return (Array.isArray(pairs) ? pairs : []).map((pair) => ({
        source: String((pair && pair.source) || '').trim(),
        currency: String((pair && pair.currency) || '').trim().toUpperCase()
      }));
    }

    function formatBigAccountCurrencySummary(currencies) {
      const uniqueCurrencies = Array.from(new Set((currencies || []).filter((value) => value)));

      if (!uniqueCurrencies.length) {
        return '';
      }

      if (uniqueCurrencies.length === 1) {
        return uniqueCurrencies[0];
      }

      if (uniqueCurrencies.length <= 3) {
        return uniqueCurrencies.join('、');
      }

      return `${uniqueCurrencies.length}个币种`;
    }

    function getBigAccountCurrencyTitle(currencies) {
      return Array.from(new Set((currencies || []).filter((value) => value))).join('、');
    }

    function normalizeCurrencyOptionEntry(option) {
      if (typeof option === 'string') {
        const code = option.trim();
        return code
          ? {
              code,
              name: '',
              label: code
            }
          : null;
      }

      if (!option || typeof option !== 'object') {
        return null;
      }

      const code = String(option.code || option.englishCode || '').trim();

      if (!code) {
        return null;
      }

      const name = String(option.name || option.displayName || option.chineseName || '').trim();
      return {
        code,
        name,
        label: String(option.label || '').trim() || (name ? `${code} ${name}` : code)
      };
    }

    function getCurrencyOptionEntries() {
      const optionMap = new Map();

      (services.getCurrencyOptions() || []).forEach((option) => {
        const normalized = normalizeCurrencyOptionEntry(option);

        if (!normalized || optionMap.has(normalized.code)) {
          return;
        }

        optionMap.set(normalized.code, normalized);
      });

      return Array.from(optionMap.values());
    }

    function getCurrencyOptionLabel(code) {
      const normalizedCode = String(code || '').trim();
      const matchedOption = getCurrencyOptionEntries().find((option) => option.code === normalizedCode);
      return matchedOption?.label || normalizedCode;
    }

    function getCurrencySuggestion(value, allowedCodes = []) {
      const query = String(value || '').trim().toUpperCase();

      if (!query) {
        return '';
      }

      const allowedCodeSet = allowedCodes.length
        ? new Set(allowedCodes.map((code) => String(code || '').trim()).filter(Boolean))
        : null;
      const matchedOption = getCurrencyOptionEntries().find((option) => {
        if (allowedCodeSet && !allowedCodeSet.has(option.code)) {
          return false;
        }

        return option.code.toUpperCase().startsWith(query);
      });

      return matchedOption?.code || '';
    }

    // ==================== v3.2.16「字段筛选特征值」/ v3.2.18 多特征值 ====================
    // 匹配与名称口径与 src/backend/file-service/feature-filter.js 一致（后端为准，保存时再次校验）。
    // v3.2.18：模板可有多个特征值 [{ id, name, ...rule }]；映射行 mappedFields[0] 为所选特征值 id。
    // v3.2.35：部分值模式——不拆段，从左往右第 partialStart 位取到末尾；只有该模式的特征值带 partialStart。
    const FEATURE_FILTER_PARTIAL_SEPARATOR = 'partial';
    const FEATURE_FILTER_PARTIAL_START_MAX = 200;
    // 校验提示含用户输入的样例（可能是真实流水号、卡号），活动日志只记这句固定文案
    const FEATURE_FILTER_INVALID_LOG = '特征值管理：特征值设置未通过校验，未写库';
    const FEATURE_FILTER_SEPARATOR_OPTIONS = [
      { value: '', label: '不拆分（整格匹配）' },
      { value: 'space', label: '空格' },
      { value: 'slash', label: '/' },
      { value: 'comma', label: ',' },
      { value: 'dot', label: '.' },
      { value: 'backslash', label: '\\' },
      // v3.2.22：新增 - _ $
      { value: 'hyphen', label: '-' },
      { value: 'underscore', label: '_' },
      { value: 'dollar', label: '$' },
      { value: FEATURE_FILTER_PARTIAL_SEPARATOR, label: '取筛选字段的部分值作为特征值' }
    ];
    const FEATURE_FILTER_MAX_LENGTH = 200;
    const FEATURE_FILTER_NAME_MAX_LENGTH = 30;
    const FEATURE_FILTER_SPLIT_USAGE_SUFFIX = '（拆分/合并映射）';

    function cloneFeatureFilters(list) {
      return Array.isArray(list)
        ? list
          .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
          .map((item) => ({ ...item, id: String(item.id ?? ''), name: String(item.name ?? '') }))
        : [];
    }

    function findFeatureFilterById(list, id) {
      const key = String(id ?? '');
      return key ? (list || []).find((item) => String(item.id) === key) || null : null;
    }

    function getFeatureFilterRef(mapping) {
      return String((mapping && Array.isArray(mapping.mappedFields) ? mapping.mappedFields[0] : '') ?? '').trim();
    }

    function splitFeatureFilterText(text, separator) {
      const value = String(text ?? '').trim();
      if (!value) return [];
      const splitter = {
        space: /\s+/u, slash: '/', comma: ',', dot: '.', backslash: '\\', hyphen: '-', underscore: '_', dollar: '$'
      }[separator];
      if (!splitter) return [value];
      return value.split(splitter).map((part) => part.trim()).filter((part) => part !== '');
    }

    function matchesFeatureFilterRule(token, rule) {
      const chars = Array.from(String(token ?? ''));
      if (!chars.length) return false;
      if (rule.length !== null && chars.length !== rule.length) return false;
      const prefixCount = rule.letterPrefixCount || 0;
      if (prefixCount > 0 && (chars.length < prefixCount || !chars.slice(0, prefixCount).every((c) => /^[A-Za-z]$/.test(c)))) {
        return false;
      }
      if (rule.digitsOnly) {
        const rest = chars.slice(prefixCount);
        if (!rest.length || !rest.every((c) => /^[0-9]$/.test(c))) return false;
      }
      return true;
    }

    // 部分值：去首尾空格后从左往右第 start 位（含，按字符计）取到末尾，再去首尾空格。
    function sliceFeatureFilterPartial(text, start) {
      return Array.from(String(text ?? '').trim()).slice(start - 1).join('').trim();
    }

    // 起始位：界面为文本、库中为数字，都须为 1–200 的整数；无效时记错误并返回 null。
    function parseFeatureFilterPartialStart(rawValue, errors = []) {
      const text = String(rawValue ?? '').trim();
      if (text === '') {
        errors.push('请填写选取的起始位');
        return null;
      }
      const start = /^\d+$/.test(text) ? Number(text) : NaN;
      if (!Number.isInteger(start) || start < 1 || start > FEATURE_FILTER_PARTIAL_START_MAX) {
        errors.push(`起始位须为 1–${FEATURE_FILTER_PARTIAL_START_MAX} 的整数`);
        return null;
      }
      return start;
    }

    // 输入特征值（样例）后推导：长度、开头连续英文位数、其余是否全为数字。
    function deriveFeatureFilterFromSample(sample) {
      const chars = Array.from(String(sample ?? '').trim());
      if (!chars.length) return null;
      let prefixCount = 0;
      while (prefixCount < chars.length && /^[A-Za-z]$/.test(chars[prefixCount])) prefixCount += 1;
      const rest = chars.slice(prefixCount);
      return {
        length: chars.length,
        letterPrefixCount: prefixCount > 0 ? prefixCount : null,
        digitsOnly: rest.length > 0 && rest.every((c) => /^[0-9]$/.test(c))
      };
    }

    function describeFeatureFilter(rule) {
      if (!rule) return '尚未选择特征值';
      if (rule.separator === FEATURE_FILTER_PARTIAL_SEPARATOR) {
        return `筛选字段：${rule.sourceField}；取第 ${rule.partialStart} 位开始往后的值`;
      }
      const separator = FEATURE_FILTER_SEPARATOR_OPTIONS.find((option) => option.value === rule.separator);
      const parts = [`筛选字段：${rule.sourceField}`, `分隔符：${separator ? separator.label : '不拆分'}`];
      if (rule.length !== null && rule.length !== undefined) parts.push(`长度 ${rule.length}`);
      if (rule.letterPrefixCount) parts.push(`前 ${rule.letterPrefixCount} 位英文`);
      if (rule.digitsOnly) parts.push(rule.letterPrefixCount ? '其余为纯数字' : '纯数字');
      return parts.join('；');
    }

    function parseFeatureFilterCount(rawValue, label, errors, { allowZero = false } = {}) {
      const text = String(rawValue ?? '').trim();
      if (text === '') return null;
      if (!/^\d+$/.test(text)) {
        errors.push(`${label}须为整数`);
        return null;
      }
      const count = Number(text);
      if (count === 0 && allowZero) return null;
      if (count < 1 || count > FEATURE_FILTER_MAX_LENGTH) {
        errors.push(`${label}须在 1–${FEATURE_FILTER_MAX_LENGTH} 之间`);
        return null;
      }
      return count;
    }

    // 校验弹窗草稿，返回 { errors, rule }；错误文案与后端一致。others：本模板其他特征值（名称不能重复）。
    function validateFeatureFilterDraft(draft, headers, others = []) {
      const nameErrors = [];
      const name = String(draft.name || '').trim();
      if (!name) {
        nameErrors.push('请输入特征值名');
      } else if (Array.from(name).length > FEATURE_FILTER_NAME_MAX_LENGTH) {
        nameErrors.push(`特征值名「${name}」超过 ${FEATURE_FILTER_NAME_MAX_LENGTH} 个字`);
      } else if ((others || []).some((item) => String(item.name || '').trim() === name)) {
        nameErrors.push(`特征值名「${name}」已存在`);
      }
      const errors = [];
      const sourceField = String(draft.sourceField || '').trim();
      const headerSet = new Set((headers || []).map((header) => String(header ?? '').trim()).filter(Boolean));
      if (!sourceField) {
        errors.push('请选择筛选字段');
      } else if (!headerSet.has(sourceField)) {
        errors.push(`筛选字段不存在：${sourceField}`);
      }
      const separator = String(draft.separator || '');
      if (separator === FEATURE_FILTER_PARTIAL_SEPARATOR) {
        // 只按位置截取，三项条件不存；输入特征值只用于预览，填了须不少于起始位
        const partialStart = parseFeatureFilterPartialStart(draft.partialStart, errors);
        const sample = String(draft.sample || '').trim();
        if (!errors.length && sample && Array.from(sample).length < partialStart) {
          errors.push(`输入特征值「${sample}」不足 ${partialStart} 位，取不到特征值`);
        }
        return {
          errors: nameErrors.concat(errors),
          rule: { name, sourceField, separator, length: null, letterPrefixCount: null, digitsOnly: false, sample, partialStart }
        };
      }
      const length = parseFeatureFilterCount(draft.length, '特征长度', errors);
      const letterPrefixCount = parseFeatureFilterCount(draft.letterPrefixCount, '前几位英文', errors, { allowZero: true });
      const digitsOnly = draft.digitsOnly === true;
      if (!errors.length) {
        if (length === null && letterPrefixCount === null && !digitsOnly) {
          errors.push('特征长度、前几位英文、纯数字至少设置一项');
        } else if (length !== null && letterPrefixCount !== null && letterPrefixCount > length) {
          errors.push('前几位英文不能大于特征长度');
        } else if (length !== null && letterPrefixCount !== null && digitsOnly && letterPrefixCount === length) {
          errors.push('勾选纯数字时，特征长度须大于前几位英文');
        }
      }
      const rule = { name, sourceField, separator, length, letterPrefixCount, digitsOnly, sample: String(draft.sample || '').trim() };
      if (!errors.length && rule.sample) {
        const sampleTokens = splitFeatureFilterText(rule.sample, separator);
        if (sampleTokens.length !== 1 || sampleTokens[0] !== rule.sample) {
          errors.push(`输入特征值「${rule.sample}」不能包含所选分隔符`);
        } else if (!matchesFeatureFilterRule(rule.sample, rule)) {
          errors.push(`输入特征值「${rule.sample}」不符合当前筛选条件`);
        }
      }
      return { errors: nameErrors.concat(errors), rule };
    }

    // 「选择特征值」/「特征值」下拉框：空白 + 全部特征值；selectedId 不在列表中时回到空白。
    function renderFeatureFilterOptions(selectElement, featureFilters, selectedId) {
      if (!selectElement) return;
      selectElement.replaceChildren();
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = '';
      selectElement.appendChild(blank);
      (featureFilters || []).forEach((item) => {
        const option = document.createElement('option');
        option.value = String(item.id);
        option.textContent = item.name;
        selectElement.appendChild(option);
      });
      selectElement.value = findFeatureFilterById(featureFilters, selectedId) ? String(selectedId) : '';
      selectElement.title = describeFeatureFilter(findFeatureFilterById(featureFilters, selectElement.value));
    }

    // v3.2.21：逻辑取值候补是特征值时返回其 id，否则返回 null（源字段候补）。
    function parseLogicValueFeatureCandidate(field) {
      const value = String(field ?? '');
      return value.startsWith(LOGIC_VALUE_FEATURE_CANDIDATE_PREFIX)
        ? value.slice(LOGIC_VALUE_FEATURE_CANDIDATE_PREFIX.length).trim()
        : null;
    }

    function buildLogicValueFeatureCandidate(id) {
      return `${LOGIC_VALUE_FEATURE_CANDIDATE_PREFIX}${String(id ?? '').trim()}`;
    }

    // v3.2.37「模板表头字段不固定」：设为变动的列，在映射关系管理和它的子弹窗里显示为「变动N（原列名）」，选项的值与保存的映射仍是
    //   原列名。按 template.headers 这个数组登记（子弹窗收到的是同一个数组），不影响其他弹窗里同名的列
    const variableHeaderLabels = new WeakMap();
    function setVariableHeaderLabels(headers, fields) {
      variableHeaderLabels.set(headers, new Map(fields.map((field) => [field.header, `变动${field.slot}（${field.header}）`])));
    }

    function templateFieldLabel(headers, field) {
      const name = String(field ?? '');
      return variableHeaderLabels.get(headers)?.get(name.trim()) || name;
    }

    // v3.2.21：候补的显示文字——源字段显示列名，特征值显示「名称（特征值）」，找不到的特征值标明已删除。
    function describeLogicValueCandidate(field, featureFilters, headers = null) {
      const id = parseLogicValueFeatureCandidate(field);
      if (id === null) return templateFieldLabel(headers, field);
      const item = findFeatureFilterById(featureFilters, id);
      return item ? `${item.name}（特征值）` : '特征值（已删除）';
    }

    // v3.2.18：草稿中选用各特征值的字段 Map(id → [字段标签])，删除前检查（已保存映射另由后端拦截）。
    // v3.2.21：「逻辑取值」候补里的特征值同样计入，标签为「字段（逻辑取值）」。
    function collectFeatureFilterUsage(mappings, suffix = '', usage = new Map()) {
      const addUsage = (id, label) => {
        if (!id) return;
        const labels = usage.get(id) || [];
        if (!labels.includes(label)) labels.push(label);
        usage.set(id, labels);
      };
      (mappings || []).forEach((mapping) => {
        if (!mapping) return;
        if (mapping.mappedField === LOGIC_VALUE_MAPPING_FIELD) {
          (Array.isArray(mapping.mappedFields) ? mapping.mappedFields : []).forEach((field) => {
            addUsage(parseLogicValueFeatureCandidate(field), `${mapping.templateField}（${LOGIC_VALUE_MAPPING_FIELD}）${suffix}`);
          });
          return;
        }
        if (mapping.mappedField !== FEATURE_FILTER_MAPPING_FIELD) return;
        addUsage(getFeatureFilterRef(mapping), `${mapping.templateField}${suffix}`);
      });
      return usage;
    }

    // v3.2.35：「存在Pending账单」的识别字段与判定规则用到的特征值（含未勾选时保留的草稿，与主进程的占用检查一致）
    function collectPendingBillFeatureUsage(config, usage = new Map()) {
      if (!config) return usage;
      const conditions = Object.values(config.rules || {}).flat().flatMap((rule) => rule.conditions || []);
      const refs = (config.identityFields || []).concat(conditions.map((item) => item.field), conditions
        .filter((item) => ROW_FILTER_FIELD_COMPARE_OP_SET.has(item.op)).map((item) => item.value));
      const label = '存在Pending账单';
      refs.map(parseLogicValueFeatureCandidate).filter(Boolean).forEach((id) => {
        const labels = usage.get(id) || [];
        if (!labels.includes(label)) usage.set(id, labels.concat(label));
      });
      return usage;
    }

    // v3.2.18「特征值管理」（原「筛选特征值」）：新增、选中修改、删除特征值；【保存】与确认删除立即写入模板（spec D7）。
    //   getUsage()：各弹窗草稿中选用各特征值的字段；onChange(list)：保存或删除成功后回传最新列表；onClose()：弹窗关闭。
    //   saveFeatureFilters：写入接口，默认写网银账单模板；线下调拨单制作传入自己的接口。
    function createFeatureFilterManagerDialog({
      templateId, headers = [], featureFilters = [], getUsage, onChange, onClose,
      saveFeatureFilters = (payload) => api.templates.saveFeatureFilters(payload),
      resultUncertain: initialResultUncertain = false, onResultUncertain
    }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card feature-filter-card';
      let currentList = cloneFeatureFilters(featureFilters);
      // null：设置区隐藏；''：新增；其他：正在修改的特征值 id
      let editingId = null;
      const isAddingFirst = () => editingId === '' && !currentList.length;
      const sourceOptions = ['<option value=""></option>']
        .concat((headers || [])
          .filter((header) => String(header ?? '').trim() !== '')
          .map((header) => `<option value="${escapeHtml(String(header).trim())}">${escapeHtml(templateFieldLabel(headers, header).trim())}</option>`))
        .join('');
      const separatorOptions = FEATURE_FILTER_SEPARATOR_OPTIONS
        .map((option) => `<option value="${option.value}">${escapeHtml(option.label)}</option>`)
        .join('');

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">特征值管理${titleTipsHtml(`每个特征值是一套筛选条件：按分隔符把筛选字段拆成多段，取第一个满足条件的片段；或选「取筛选字段的部分值作为特征值」，从左往右数第 N 位开始取到末尾。取不到时留空。选择「${FEATURE_FILTER_MAPPING_FIELD}」的字段在「选择特征值」中选用；保存与删除立即生效。`)}</div>
          <div class="feature-filter-toolbar">
            <button class="secondary-btn small" type="button" data-action="add">新增</button>
            <label class="feature-filter-toolbar-label" for="feature-filter-pick">特征值</label>
            <select id="feature-filter-pick" class="mapping-select feature-filter-pick"></select>
            <button class="secondary-btn small" type="button" data-action="delete">删除</button>
          </div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="feature-filter-body" hidden>
          <div class="feature-filter-grid refund-fv-grid">
            <label class="feature-filter-label" for="feature-filter-name">特征值名</label>
            <input id="feature-filter-name" class="mapping-text-input feature-filter-name" type="text" maxlength="${FEATURE_FILTER_NAME_MAX_LENGTH}" placeholder="如 流水号" spellcheck="false" />
            <label class="feature-filter-label" for="feature-filter-source">筛选字段</label>
            <select id="feature-filter-source" class="mapping-select feature-filter-source">${sourceOptions}</select>
            <label class="feature-filter-label" for="feature-filter-sample">输入特征值</label>
            <input id="feature-filter-sample" class="mapping-text-input feature-filter-sample" type="text" spellcheck="false" />
            <label class="feature-filter-label" for="feature-filter-separator">分隔符</label>
            <select id="feature-filter-separator" class="mapping-select feature-filter-separator">${separatorOptions}</select>
            <div class="refund-fv-partial-row" data-role="partial-row" hidden>
              <span class="refund-fv-partial-text">选取从左往右数第</span>
              <input id="feature-filter-partial-start" class="mapping-text-input refund-fv-partial-start" type="text" inputmode="numeric" aria-label="选取的起始位" spellcheck="false" />
              <span class="refund-fv-partial-text">位开始往后的值作为特征值</span>
              <span class="refund-fv-partial-text refund-fv-partial-sample-label">选取特征值样例</span>
              <span class="refund-fv-partial-preview" data-role="partial-preview"></span>
            </div>
            <label class="feature-filter-label" data-role="condition" for="feature-filter-length">特征长度</label>
            <input id="feature-filter-length" class="mapping-text-input feature-filter-length" data-role="condition" type="text" inputmode="numeric" placeholder="不限" spellcheck="false" />
            <label class="feature-filter-label" data-role="condition" for="feature-filter-prefix">前几位是英文字母</label>
            <input id="feature-filter-prefix" class="mapping-text-input feature-filter-prefix" data-role="condition" type="text" inputmode="numeric" placeholder="不限" spellcheck="false" />
            <span class="feature-filter-label" data-role="condition">纯数字</span>
            <label class="feature-filter-check" data-role="condition">
              <input class="feature-filter-digits" type="checkbox" />
              <span class="feature-filter-digits-label"></span>
            </label>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">返回</button>
        </div>
      `;

      const pickSelect = dialog.querySelector('.feature-filter-pick');
      const body = dialog.querySelector('.feature-filter-body');
      const nameInput = dialog.querySelector('.feature-filter-name');
      const sourceSelect = dialog.querySelector('.feature-filter-source');
      const separatorSelect = dialog.querySelector('.feature-filter-separator');
      const lengthInput = dialog.querySelector('.feature-filter-length');
      const prefixInput = dialog.querySelector('.feature-filter-prefix');
      const digitsInput = dialog.querySelector('.feature-filter-digits');
      const digitsLabel = dialog.querySelector('.feature-filter-digits-label');
      const sampleInput = dialog.querySelector('.feature-filter-sample');
      const partialRow = dialog.querySelector('[data-role="partial-row"]');
      const partialStartInput = dialog.querySelector('.refund-fv-partial-start');
      const partialPreview = dialog.querySelector('[data-role="partial-preview"]');
      const conditionNodes = Array.from(dialog.querySelectorAll('[data-role="condition"]'));
      const writeScope = createDialogWriteScope(overlay, dialog);
      // v3.2.35：没有特征值时打开即为新增，光标落在「特征值名」；已有特征值时按默认规则落焦
      registerModal(overlay, { initialFocus: () => (isAddingFirst() ? nameInput : null) });

      function isPartialMode() {
        return separatorSelect.value === FEATURE_FILTER_PARTIAL_SEPARATOR;
      }

      // 「选取特征值样例」右侧：样例与起始位都有效时显示截取结果，取不到时显示「（取不到值）」
      function syncPartialPreview() {
        const sample = String(sampleInput.value || '').trim();
        const start = parseFeatureFilterPartialStart(partialStartInput.value);
        const text = sample && start !== null ? (sliceFeatureFilterPartial(sample, start) || '（取不到值）') : '';
        partialPreview.textContent = text;
        partialPreview.title = text;
      }

      function syncSeparatorMode() {
        const partial = isPartialMode();
        partialRow.hidden = !partial;
        conditionNodes.forEach((node) => { node.hidden = partial; });
        sampleInput.placeholder = partial
          ? '如 FT24123456，用于预览选取结果'
          : '如 FT24123456，输入后自动填写下面的条件';
        syncPartialPreview();
      }

      function syncDigitsLabel() {
        const prefixText = String(prefixInput.value || '').trim();
        digitsLabel.textContent = /^[1-9]\d*$/.test(prefixText)
          ? `前 ${prefixText} 位之后全是数字`
          : '整段都是数字';
      }

      // v3.2.22：设置区控件的当前值（原样，不做规范化）；回显已有特征值后记为快照，用来判断用户是否改动
      //   v3.2.35：没有特征值时自动显示的新增区同样记快照，什么都没填时【保存】只关闭；点【新增】打开的不记，照常校验
      let formSnapshot = null;
      // v3.2.22：任一次保存或删除失败后，库中结果不确定（如已写库、同步模板库文件失败），之后的【保存】一律提交，
      //   不再按快照跳过（切换特征值再选回会重建快照，不能靠作废快照）。失败后关闭再从同一主弹窗重开时由主弹窗带入；
      //   保存或删除成功后列表以后端回包为准，恢复按快照判断。
      let resultUncertain = Boolean(initialResultUncertain);
      function markResultUncertain() {
        resultUncertain = true;
        if (typeof onResultUncertain === 'function') onResultUncertain();
      }
      function readDraft() {
        return {
          name: nameInput.value,
          sourceField: sourceSelect.value,
          separator: separatorSelect.value,
          length: lengthInput.value,
          letterPrefixCount: prefixInput.value,
          digitsOnly: digitsInput.checked,
          sample: sampleInput.value,
          partialStart: partialStartInput.value
        };
      }

      function showForm(item) {
        nameInput.value = item ? String(item.name || '') : '';
        // 模板【更新】后筛选字段可能已不在表头：显示为「X（已删除）」并标红，改动后保存前须重新选择
        //   筛选字段一定是源列名，以 __FIXED__: 开头的列名同样标出
        sourceSelect.querySelectorAll('option[data-stale="true"]').forEach((option) => option.remove());
        sourceSelect.classList.remove('is-stale');
        const sourceField = item ? String(item.sourceField || '').trim() : '';
        sourceSelect.value = sourceField;
        if (sourceField && sourceSelect.value !== sourceField) ensureStaleFieldOption(sourceSelect, sourceField, '', { literal: true });
        separatorSelect.value = item ? String(item.separator || '') : 'space';
        lengthInput.value = item && item.length ? String(item.length) : '';
        prefixInput.value = item && item.letterPrefixCount ? String(item.letterPrefixCount) : '';
        digitsInput.checked = Boolean(item && item.digitsOnly);
        sampleInput.value = item ? String(item.sample || '') : '';
        partialStartInput.value = item ? String(item.partialStart ?? '') : '';
        syncDigitsLabel();
        syncSeparatorMode();
        body.hidden = false;
        formSnapshot = item ? readDraft() : null;
      }

      function hideForm() {
        editingId = null;
        formSnapshot = null;
        body.hidden = true;
      }

      function renderPick(selectedId) {
        renderFeatureFilterOptions(pickSelect, currentList, selectedId);
      }

      // v3.2.22：已有特征值时默认选中最早新增的一个并回显（列表即新增顺序：新增追加在末尾，保存保序）
      // v3.2.35：没有特征值时（打开时，或删掉最后一个后）直接显示新增区，不用再点【新增】
      function applyDefaultSelection() {
        const first = currentList[0] || null;
        renderPick(first ? first.id : '');
        if (!first) {
          editingId = '';
          showForm(null);
          formSnapshot = readDraft();
          return;
        }
        editingId = String(first.id);
        showForm(first);
      }

      // v3.2.22：正在修改的已有特征值，设置区与回显时的快照一致（如打开后默认选中即点【保存】）视为未改动。
      //   按控件值比较：单行输入框会去掉模板包带入的换行、无法回显的值显示为空，与库中原文比较会误判为改动。
      //   v3.2.35：只比较当前分隔符用得到的控件，切换分隔符后已隐藏的输入不算改动。
      function isDraftUnchanged(draft) {
        if (!formSnapshot) return false;
        const unused = draft.separator === FEATURE_FILTER_PARTIAL_SEPARATOR ? ['length', 'letterPrefixCount', 'digitsOnly'] : ['partialStart'];
        return Object.keys(formSnapshot).every((key) => unused.includes(key) || formSnapshot[key] === draft[key]);
      }

      applyDefaultSelection();

      pickSelect.addEventListener('change', () => {
        const item = findFeatureFilterById(currentList, pickSelect.value);
        pickSelect.title = describeFeatureFilter(item);
        if (!item) {
          hideForm();
          return;
        }
        editingId = String(item.id);
        showForm(item);
      });

      dialog.querySelector('[data-action="add"]').addEventListener('click', () => {
        renderPick('');
        editingId = '';
        showForm(null);
        nameInput.focus();
      });

      prefixInput.addEventListener('input', syncDigitsLabel);
      separatorSelect.addEventListener('change', syncSeparatorMode);
      partialStartInput.addEventListener('input', syncPartialPreview);
      sampleInput.addEventListener('input', () => {
        // 部分值模式下输入特征值只用于预览，不反推条件
        if (isPartialMode()) {
          syncPartialPreview();
          return;
        }
        const derived = deriveFeatureFilterFromSample(sampleInput.value);
        if (!derived) return;
        lengthInput.value = String(derived.length);
        prefixInput.value = derived.letterPrefixCount ? String(derived.letterPrefixCount) : '';
        digitsInput.checked = derived.digitsOnly;
        syncDigitsLabel();
      });

      function alertOn(parent, message) {
        pushAlert(parent, () => createAlertDialog(escapeHtml(message || '保存失败'), { onConfirm: null }));
      }

      dialog.querySelector('[data-action="delete"]').addEventListener('click', () => {
        const target = findFeatureFilterById(currentList, pickSelect.value);
        if (!target) {
          alertOn(overlay, '请选择要删除的特征值');
          return;
        }
        const usage = typeof getUsage === 'function' ? getUsage() : new Map();
        const usedBy = (usage && usage.get(String(target.id))) || [];
        if (usedBy.length) {
          alertOn(overlay, `特征值「${target.name}」正被 ${usedBy.join('、')} 使用，请先改选其他特征值后再删除`);
          return;
        }
        pushModal(overlay, () => {
          let confirmScope;
          const confirmation = createConfirmDialog({
            message: `确定删除特征值「${escapeHtml(target.name)}」？`,
            confirmText: '确定删除',
            cancelText: '取消',
            onConfirm: async () => {
              const handle = confirmScope.begin();
              if (!handle) return;
              const nextList = currentList.filter((item) => String(item.id) !== String(target.id));
              let result;
              try {
                result = await saveFeatureFilters({ templateId, featureFilters: nextList });
              } catch (error) {
                result = { status: 'error', message: error.message || '删除特征值失败' };
              } finally { confirmScope.finish(handle); }
              if (!confirmScope.isCurrent(handle)) return;
              if (result?.status !== 'success') {
                markResultUncertain();
                alertOn(confirmation, result?.message || '删除特征值失败');
                return;
              }
              const closed = closeModal(handle, { status: 'submitted' });
              if (closed.status !== 'closed') return;
              currentList = cloneFeatureFilters(result.featureFilters);
              resultUncertain = false;
              applyDefaultSelection();
              if (isAddingFirst()) nameInput.focus();
              if (typeof onChange === 'function') onChange(cloneFeatureFilters(currentList));
            }
          });
          confirmScope = createDialogWriteScope(confirmation, confirmation);
          return confirmation;
        });
      });

      function closeManager(status) {
        const closed = closeModal(overlay, status === 'cancelled' ? { status, reason: 'cancel' } : { status });
        if (closed.status === 'closed' && typeof onClose === 'function') onClose();
      }

      dialog.querySelector('.icon-close').addEventListener('click', () => closeManager('cancelled'));
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => closeManager('cancelled'));
      dialog.querySelector('[data-action="save"]').addEventListener('click', async () => {
        // 空选（设置区隐藏）、已有特征值未改动或自动显示的新增区没填任何内容：结果确定时直接关闭、不写库
        const draft = editingId === null ? null : readDraft();
        const unchanged = editingId === null || isDraftUnchanged(draft);
        if (unchanged && !resultUncertain) {
          closeManager('submitted');
          return;
        }
        let nextList;
        if (unchanged) {
          // 结果不确定时按界面所示的列表原样提交：由后端对照库中现值校验，不按前端表头拦下已删除的筛选字段，
          //   也不经单行输入框改写名称、样例中的换行
          nextList = cloneFeatureFilters(currentList);
        } else {
          // 名称未编辑时沿用库中原名（单行输入框回显时会去掉其中的换行）；快照在失败后保留，重试时同样沿用
          const original = editingId ? findFeatureFilterById(currentList, editingId) : null;
          if (original && formSnapshot && draft.name === formSnapshot.name) draft.name = String(original.name ?? '');
          const others = currentList.filter((item) => String(item.id) !== editingId);
          const { errors, rule } = validateFeatureFilterDraft(draft, headers, others);
          if (errors.length) {
            pushAlert(overlay, () => createAlertDialog(errors.map((error) => escapeHtml(error)).join('<br/>'),
              { onConfirm: null, logMessage: FEATURE_FILTER_INVALID_LOG }));
            return;
          }
          nextList = editingId
            ? currentList.map((item) => (String(item.id) === editingId ? { ...rule, id: editingId } : item))
            : currentList.concat([{ ...rule }]);
        }
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = await saveFeatureFilters({ templateId, featureFilters: nextList });
        } catch (error) {
          result = { status: 'error', message: error.message || '保存特征值失败' };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result?.status !== 'success') {
          // 失败时库中结果不确定（如已写库、同步模板库文件失败）：之后的【保存】一律提交
          markResultUncertain();
          alertOn(overlay, result?.message || '保存特征值失败');
          return;
        }
        currentList = cloneFeatureFilters(result.featureFilters);
        if (typeof onChange === 'function') onChange(cloneFeatureFilters(currentList));
        closeManager('submitted');
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // 选了「字段筛选特征值」但未选特征值、或所选特征值已不存在时，返回提示文案；否则返回 ''。
    function findFeatureFilterMissingMessage(mappings, featureFilters) {
      const featureRows = (mappings || []).filter((mapping) => mapping && mapping.mappedField === FEATURE_FILTER_MAPPING_FIELD);
      const unselected = featureRows.filter((mapping) => !getFeatureFilterRef(mapping)).map((mapping) => mapping.templateField);
      if (unselected.length) {
        return `${unselected.join('、')} 选择了「${FEATURE_FILTER_MAPPING_FIELD}」，请选择特征值`;
      }
      const missing = featureRows
        .filter((mapping) => !findFeatureFilterById(featureFilters, getFeatureFilterRef(mapping)))
        .map((mapping) => mapping.templateField);
      return missing.length ? `${missing.join('、')} 选择的特征值不存在，请重新选择` : '';
    }

    // v3.2.19：选了「逻辑取值」但候补字段不足 2 个时返回提示文案；否则返回 ''。
    // headers：模板表头；savedMappings：打开弹窗时已保存的映射。表头里真有一列叫「逻辑取值」、且该行原本就保存为直接取该列
    //   （旧版本的映射，没有候补字段）时，仍未设置候补字段即保持直接取该列（与主进程一致），不提示；新选「逻辑取值」须设置候补字段。
    function findLogicValueMissingMessage(mappings, headers = [], savedMappings = []) {
      const hasLogicValueColumn = (Array.isArray(headers) ? headers : [])
        .some((header) => String(header ?? '').trim() === LOGIC_VALUE_MAPPING_FIELD);
      const hasNoCandidates = (mapping) => (Array.isArray(mapping?.mappedFields) ? mapping.mappedFields : [])
        .every((field) => !field || field === LOGIC_VALUE_MAPPING_FIELD);
      const savedDirectFields = new Set((Array.isArray(savedMappings) ? savedMappings : [])
        .filter((mapping) => mapping && mapping.mappedField === LOGIC_VALUE_MAPPING_FIELD && hasNoCandidates(mapping))
        .map((mapping) => mapping.templateField));
      const missing = (mappings || [])
        .filter((mapping) => mapping && mapping.mappedField === LOGIC_VALUE_MAPPING_FIELD)
        .filter((mapping) => {
          const fields = (Array.isArray(mapping.mappedFields) ? mapping.mappedFields : []).filter(Boolean);
          const directColumn = hasLogicValueColumn && hasNoCandidates(mapping) && savedDirectFields.has(mapping.templateField);
          return fields.length < LOGIC_VALUE_MIN_FIELDS && !directColumn;
        })
        .map((mapping) => mapping.templateField);
      return missing.length
        ? `${missing.join('、')} 选择了「${LOGIC_VALUE_MAPPING_FIELD}」，请点击【设置】选择至少 ${LOGIC_VALUE_MIN_FIELDS} 个候补字段`
        : '';
    }

    function parseLogicValueFieldsDataset(value) {
      if (!value) return [];
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.map((field) => String(field ?? '')).filter(Boolean) : [];
      } catch (_error) {
        return [];
      }
    }

    function getSelectValues(selectElement) {
      if (!selectElement) {
        return [];
      }

      if (selectElement.multiple) {
        return Array.from(selectElement.selectedOptions)
          .map((option) => option.value)
          .filter((value) => value !== '');
      }

      return selectElement.value ? [selectElement.value] : [];
    }

    function collectMappingDraftFromTable(tableBody) {
      return Array.from(tableBody.querySelectorAll('tr[data-template-field]')).map((row) => {
        // v3.2.19：是 / 否 类映射行为勾选框，按勾选状态取存储值
        const toggle = row.querySelector('.mapping-toggle-checkbox');
        if (toggle) {
          return {
            templateField: row.dataset.templateField,
            mappedField: toggle.checked ? toggle.dataset.checkedValue : toggle.dataset.uncheckedValue,
            mappedFields: [],
            customValue: '',
            isMultiBigAccount: false
          };
        }

        const select = row.querySelector('.mapping-select');
        const mappedFields = getSelectValues(select);
        const firstValue = mappedFields[0] || '';
        const isConcatMode = firstValue === CONCAT_FIELDS_MAPPING_FIELD;

        if (isConcatMode) {
          const concatFields = row.dataset.concatFields ? JSON.parse(row.dataset.concatFields) : [];
          return {
            templateField: row.dataset.templateField,
            mappedField: CONCAT_FIELDS_MAPPING_FIELD,
            mappedFields: concatFields,
            customValue: '',
            isMultiBigAccount: false
          };
        }

        // v3.2.19：逻辑取值带出【设置】中暂存的有序候补字段（未设置为空数组，由保存前检查提示）
        if (firstValue === LOGIC_VALUE_MAPPING_FIELD) {
          return {
            templateField: row.dataset.templateField,
            mappedField: LOGIC_VALUE_MAPPING_FIELD,
            mappedFields: parseLogicValueFieldsDataset(row.dataset.logicValueFields),
            customValue: '',
            isMultiBigAccount: false
          };
        }

        // v3.2.18：字段筛选特征值带出「选择特征值」所选 id（未选为空数组，由保存前检查提示）
        if (firstValue === FEATURE_FILTER_MAPPING_FIELD) {
          const featureValueSelect = row.querySelector('.mapping-feature-value-select');
          const featureFilterRef = featureValueSelect ? String(featureValueSelect.value || '') : '';
          return {
            templateField: row.dataset.templateField,
            mappedField: FEATURE_FILTER_MAPPING_FIELD,
            mappedFields: featureFilterRef ? [featureFilterRef] : [],
            customValue: '',
            isMultiBigAccount: false
          };
        }

        // Preserve legacy concat config on fields that no longer support concat
        // UI (e.g. Currency). If the user hasn't explicitly picked a new value
        // (select is empty), restore the original concat mapping instead of
        // silently wiping it.
        if (!firstValue && row.dataset.legacyConcatMode === 'true') {
          const legacyFields = row.dataset.legacyConcatFields
            ? JSON.parse(row.dataset.legacyConcatFields)
            : [];
          return {
            templateField: row.dataset.templateField,
            mappedField: CONCAT_FIELDS_MAPPING_FIELD,
            mappedFields: legacyFields,
            customValue: '',
            isMultiBigAccount: false
          };
        }

        return {
          templateField: row.dataset.templateField,
          mappedField: firstValue,
          mappedFields: [],
          customValue: '',
          isMultiBigAccount: false
        };
      });
    }

    // v3.2.31：银行渠道名、地区下拉，选项取自「设置 → 账户管理」的银行账户信息表（[{ bankName, locations }]），地区随银行联动
    function createBankRegionPicker(bankSelect, regionSelect) {
      const keyOf = (value) => String(value || '').normalize('NFC').trim().toLowerCase();
      let options = [];
      const fill = (select, values, selected) => {
        select.replaceChildren(new Option('', ''), ...values.map((value) => new Option(value, value)));
        select.value = values.find((value) => keyOf(value) === keyOf(selected)) || '';
      };
      const syncRegions = (selected = '') => {
        const bank = options.find((option) => option.bankName === bankSelect.value);
        const locations = bank ? bank.locations : [];
        fill(regionSelect, locations, locations.length === 1 ? locations[0] : selected);
      };
      bankSelect.addEventListener('change', () => syncRegions());
      return {
        // name：当前名称（银行渠道名-地区），账户表里有时预先选中
        setOptions(bankOptions, name = '') {
          options = Array.isArray(bankOptions) ? bankOptions : [];
          const [bankName = '', region = ''] = String(name).split('-');
          fill(bankSelect, options.map((option) => option.bankName), bankName);
          syncRegions(region);
        },
        missingLabels: () => [[bankSelect, '银行渠道名'], [regionSelect, '地区']]
          .filter(([select]) => !select.value).map(([, label]) => label),
        value: () => ({ bankName: bankSelect.value, region: regionSelect.value })
      };
    }

    // 重命名模板 / 渠道。v3.2.31：普通模板与渠道按账户表选银行渠道名、地区；渠道的子模板不决定输出名称，仍输入文字。
    function createOutputRenameDialog({ title, tips, currentLabel, textLabel = '', currentName, currentDisplayName, managerOptions, rename, failureMessage }) {
      const { setStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manual-balance-card output-rename-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${title}${tips ? titleTipsHtml(tips) : ''}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="manual-balance-form">
          <label class="manual-balance-row">
            <span class="manual-balance-label">${currentLabel}</span>
            <input class="mapping-text-input manual-balance-input" type="text" value="${escapeHtml(currentDisplayName)}" disabled />
          </label>
          ${textLabel ? `<label class="manual-balance-row">
            <span class="manual-balance-label">${textLabel}</span>
            <input class="mapping-text-input manual-balance-input rename-template-input" type="text" spellcheck="false" value="${escapeHtml(currentName)}" />
          </label>` : `<label class="manual-balance-row">
            <span class="manual-balance-label">新银行渠道名</span>
            <select class="mapping-select manual-balance-input" data-field="bankName" disabled></select>
          </label>
          <label class="manual-balance-row">
            <span class="manual-balance-label">新地区</span>
            <select class="mapping-select manual-balance-input" data-field="region" disabled></select>
          </label>`}
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="done"${textLabel ? '' : ' disabled'}>保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;

      const textInput = dialog.querySelector('.rename-template-input');
      const selects = Array.from(dialog.querySelectorAll('select'));
      const saveButton = dialog.querySelector('[data-action="done"]');
      const picker = textLabel ? null : createBankRegionPicker(...selects);
      const writeScope = createDialogWriteScope(overlay, dialog);
      const back = () => replaceModal(overlay, () => createTemplateManagerDialog(managerOptions));
      dialog.querySelector('.icon-close').addEventListener('click', back);
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', back);

      async function loadBankOptions(handle) {
        let result;
        try {
          result = await api.statementChannels.listAccountBanks();
        } catch (error) {
          result = { status: 'error', message: error.message || '读取银行账户信息表失败' };
        }
        if (!handle.isOpen()) return;
        if (result.status !== 'success' || !result.bankOptions.length) {
          pushAlert(overlay, () => createAlertDialog(escapeHtml(result.message), { onConfirm: null }));
          return;
        }
        picker.setOptions(result.bankOptions, currentName);
        [...selects, saveButton].forEach((element) => { element.disabled = false; });
      }
      if (picker) registerModal(overlay, { onMount: (handle) => { loadBankOptions(handle); } });

      saveButton.addEventListener('click', async () => {
        const missing = picker ? picker.missingLabels() : [];
        if (missing.length) {
          pushAlert(overlay, () => createAlertDialog(`请选择${missing.join('和')}`, { onConfirm: null }));
          return;
        }
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = await rename(picker ? picker.value() : { name: textInput.value });
          setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
            errorReportReady: Boolean(result.errorReportReady)
          });
          if (result.status === 'success') await refreshTemplates();
        } catch (error) {
          result = { status: 'error', message: error.message || failureMessage };
          setStatus(result.message, 'error');
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result.status === 'success') replaceModal(handle, () => createTemplateManagerDialog(managerOptions));
        else pushAlert(overlay, () => createAlertDialog(escapeHtml(result.message)));
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    const RENAME_IDENTITY_TIPS = '名称取自「设置 → 账户管理」的银行账户信息表（银行/通道简称、开户地）。改名后，Channel 列、余额账单的银行名称与所在地、导出文件名随之改变；换了银行渠道名时，余额种子与余额附加值改按新名称读取，原来的余额不会跟着搬过去。';

    function createTemplateRenameDialog(template) {
      return createOutputRenameDialog({
        title: '重命名模板',
        tips: template.channelId ? '' : RENAME_IDENTITY_TIPS,
        currentLabel: '当前模板名称',
        textLabel: template.channelId ? '新模板名称' : '',
        currentName: template.name,
        currentDisplayName: template.displayName || template.name,
        managerOptions: { expandChannelId: template.channelId || null },
        rename: (value) => api.templates.rename({ templateId: template.id, ...value }),
        failureMessage: '重命名模板失败'
      });
    }

    // v3.2.18【导入模板】命名（spec：changes/v3.2.18/feat/template-import-naming/spec.md）：
    //   选中的文件识别为新模板后选择银行渠道名、地区（v3.2.31 起取自账户管理的银行账户信息表），模板名 = 银行渠道名-地区。
    //   重名判断以 Main 为准。onSubmit 返回 { close, message }，close 为 false 时弹框保留并提示，供改名重试。
    //   弹框以任何方式关闭且未成功提交时调用 onCancel。
    function createTemplateImportNameDialog({ sourceFileName = '', bankOptions = [], onSubmit, onCancel } = {}) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manual-balance-card template-import-name-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">导入模板${titleTipsHtml('模板名为「银行渠道名-地区」，选项取自「设置 → 账户管理」的银行账户信息表（银行/通道简称、开户地）。没有要找的银行时，请先在账户管理里【导入银行账户信息】。同一渠道的另一种格式，请在模板管理的渠道行点【导入子模板】。')}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="manual-balance-form">
          <label class="manual-balance-row">
            <span class="manual-balance-label">模板文件</span>
            <input class="mapping-text-input manual-balance-input" type="text" data-role="template-import-file" value="${escapeHtml(sourceFileName)}" disabled />
          </label>
          <label class="manual-balance-row">
            <span class="manual-balance-label">银行渠道名</span>
            <select class="mapping-select manual-balance-input" data-field="bankName"></select>
          </label>
          <label class="manual-balance-row">
            <span class="manual-balance-label">地区</span>
            <select class="mapping-select manual-balance-input" data-field="region"></select>
          </label>
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
          <button class="primary-btn small" type="button" data-action="confirm">确认</button>
        </div>
      `;

      const bankSelect = dialog.querySelector('[data-field="bankName"]');
      const picker = createBankRegionPicker(bankSelect, dialog.querySelector('[data-field="region"]'));
      picker.setOptions(bankOptions);
      const writeScope = createDialogWriteScope(overlay, dialog);
      let submitted = false;

      async function submit() {
        const missing = picker.missingLabels();
        if (missing.length) {
          pushAlert(overlay, () => createAlertDialog(`请选择${missing.join('和')}`, { onConfirm: null }));
          return;
        }
        const handle = writeScope.begin();
        if (!handle) return;
        let outcome;
        try {
          outcome = await onSubmit(picker.value());
        } catch (error) {
          outcome = { close: false, message: (error && error.message) || '导入模板失败' };
        } finally { writeScope.finish(handle); }
        if (!handle.isOpen()) return;
        if (outcome && outcome.close === false) {
          if (outcome.message) pushAlert(overlay, () => createAlertDialog(escapeHtml(outcome.message), { onConfirm: null }));
          return;
        }
        submitted = true;
        closeModal(overlay, { status: 'submitted' });
      }

      const cancel = () => closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
      dialog.querySelector('.icon-close').addEventListener('click', cancel);
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', cancel);
      dialog.querySelector('[data-action="confirm"]').addEventListener('click', submit);
      registerModal(overlay, {
        onMount: () => { bankSelect.focus(); },
        onDispose: () => {
          if (!submitted && typeof onCancel === 'function') onCancel();
        }
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.15（§4.6、A6）：渠道重命名；渠道名决定输出身份，改名后按新名称的银行段读取种子与余额调整。
    function createChannelRenameDialog(channel) {
      return createOutputRenameDialog({
        title: '重命名渠道',
        tips: `渠道下子模板的账单按渠道名输出，已有子模板不会随之改名。${RENAME_IDENTITY_TIPS}`,
        currentLabel: '当前渠道名称',
        currentName: channel.name,
        currentDisplayName: channel.displayName || channel.name,
        managerOptions: { expandChannelId: channel.id },
        rename: (value) => api.statementChannels.rename({ channelId: channel.id, ...value }),
        failureMessage: '重命名渠道失败'
      });
    }

    // ==================== v3.2.19 原始账单预处理「重复账单过滤」：重复账单提醒 ====================
    // 导入预检发现重复账单时由主进程返回 duplicate-review（spec §8.3）。【确认】用原导入通道续跑，
    // 主进程按确认摘要只保留每组第一行再生成；【取消】/ × 清除待确认状态并返回主页面，不生成、不改导入会话。
    // v3.2.19：没有开始生成就被拒绝的结果（续跑前核对失败、源文件确认期间变化、任务未能开始等）：主进程的会话、导出与补录入口
    //   都没变，界面只提示原因，不按失败的导入处理（applyStatementResult 会禁用导出、清空补录入口，且没有恢复它们的 IPC）。
    const NOT_STARTED_ERROR_CODES = new Set([
      'DUPLICATE_REVIEW_MISSING', 'DUPLICATE_REVIEW_CONFIG_CHANGED', 'DUPLICATE_KEEPER_REPLACEMENT',
      'BANK_STATEMENT_SOURCE_CHANGED_DURING_CONFIRMATION', 'BIG_ACCOUNT_SELECTION_MISSING', 'IMPORT_IN_PROGRESS'
    ]);
    // v3.2.21：applyStatementResult 已弹窗列出提示与明细的错误（与网银账单页 hasAlertableErrorDetails 同口径），
    //   补录、断档、余额不一致与种子替换窗口不再重复弹出摘要，并关闭已失效的窗口（主进程已清除待补录提示）
    function statementErrorDetailsAlerted(result) {
      const code = String(result && result.errorCode || '');
      return (code.startsWith('CURRENCY_BIG_ACCOUNT_') || code === 'CHANNEL_BALANCE_MODE_MISMATCH' || code === 'CHANNEL_BALANCE_ROWS_INCOMPLETE'
        || code === 'ROW_CURRENCY_NOT_MAINTAINED' || code === 'STATEMENT_ACCOUNT_TABLE_UNAVAILABLE'
        || code === 'ROW_CURRENCY_FROM_CONTENT_MIXED_SELECTION' || code === 'CURRENCY_VALUE_UNMAPPED' || code === 'BILL_MERGE_CURRENCY_MISMATCH')
        && Array.isArray(result.detailLines)
        && result.detailLines.length > 0;
    }

    function isNotStartedImportResult(result) {
      if (!result) return false;
      if (result.status === 'failed' || result.status === 'busy') return true;
      return result.status === 'error' && !result.manualBalancePromptReady
        && (Boolean(result.preservesSession) || NOT_STARTED_ERROR_CODES.has(String(result.errorCode || result.code || '')));
    }

    // 未开始的拒绝只弹提示。v3.2.21：渠道同一账户命中余额方式不同的子模板（完成大账号选择时才确定账号）时一并逐账户列出；
    //   明细含账号，此时不写入活动日志
    function createNotStartedImportAlert(result) {
      const lines = result && ['CHANNEL_BALANCE_MODE_MISMATCH', 'BILL_MERGE_CURRENCY_MISMATCH'].includes(result.errorCode) && Array.isArray(result.detailLines)
        ? result.detailLines
        : [];
      const html = [result && result.message || '本次导入未开始，请重新导入文件', ...lines]
        .map((line) => escapeHtml(String(line)))
        .join('<br/>');
      return createAlertDialog(html, lines.length ? { skipLogReport: true } : {});
    }

    // 续跑请求（重复账单【确认】、完成大账号选择）IPC 本身抛错：可能是启动前被拒绝（如 Recovery Hold），也可能是已执行后
    //   归档终态写入失败。主进程只在开始执行时取走待处理上下文，因此按 contextId 释放成功即可证明没有开始生成（按未开始处理，
    //   保留上一批状态）；释放不到时无法确认是否已生成，按普通导入失败处理（不保留上一批的导出与补录入口），提示核对结果。
    async function resolveContinuationIpcRejection(contextId, error, fallbackMessage) {
      let released = null;
      try {
        released = await api.files.cancelBigAccountSelection(contextId);
      } catch (_releaseError) {
        released = null;
      }
      return released && released.status === 'success'
        ? { status: 'failed', message: error?.message || '本次导入未开始，请重新导入文件' }
        : { status: 'error', message: `${error?.message || fallbackMessage}；无法确认本次是否已生成，请核对生成结果，必要时重新导入文件` };
    }

    function createDuplicateRowsReviewDialog(result = {}) {
      const { applyStatementResult } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card duplicate-rows-review-card';
      const contextId = String(result.contextId || '');
      const reviewKind = result.reviewKind === 'big-account' ? 'big-account' : 'file-import';
      const groups = Array.isArray(result.groups) ? result.groups : [];
      const droppedRowCount = Number(result.droppedRowCount) || 0;
      const totalGroups = Number(result.totalGroups) || groups.length;
      const displayedRowCount = groups.reduce((sum, group) => sum + (Array.isArray(group.rows) ? group.rows.length : 0), 0);
      const totalRowCount = Number(result.totalRowCount) || displayedRowCount;
      const dropPlanLines = result.truncated && Array.isArray(result.dropPlanLines) ? result.dropPlanLines.map(String) : [];
      const bodyRows = groups.map((group) => {
        const rows = Array.isArray(group.rows) ? group.rows : [];
        const hiddenRowCount = Number(group.hiddenRowCount) || 0;
        const span = rows.length + (hiddenRowCount > 0 ? 1 : 0);
        return rows.map((row, index) => `
          <tr class="${row.kept ? 'is-kept' : 'is-dropped'}" data-group-seq="${Number(group.seq) || ''}">
            ${index === 0 ? `<td rowspan="${span}">#${Number(group.seq) || ''}</td>` : ''}
            <td>${escapeHtml(row.fileName)}</td>
            <td>${Number(row.sourceRowNumber) || ''}</td>
            ${index === 0 ? `<td rowspan="${span}">${escapeHtml(group.accountLabel)}</td>` : ''}
            ${index === 0 ? `<td rowspan="${span}">${escapeHtml(group.billDate || '（空）')}</td>` : ''}
            <td class="duplicate-rows-review-action">${row.kept ? '保留' : '去除'}</td>
          </tr>
        `).join('') + (hiddenRowCount > 0
          ? `<tr class="is-dropped duplicate-rows-review-hidden"><td colspan="2">该组其余 ${hiddenRowCount} 行未列出</td><td class="duplicate-rows-review-action">去除</td></tr>`
          : '');
      }).join('');
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">重复账单提醒${titleTipsHtml('同一模板或同一渠道内，整行内容完全相同，且账户号、币种、账期也相同的明细行，算作一组重复。点击【取消】返回主页面，不生成账单。')}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="dialog-body duplicate-rows-review-body">
          <p class="duplicate-rows-review-summary">共 ${totalGroups} 组重复。点击【确认】后每组只保留第一行，其余 ${droppedRowCount} 行不参与生成原始账单加工表与网银账单。</p>
          ${result.truncated ? `<p class="duplicate-rows-review-truncated">仅列出前 ${displayedRowCount} 行，共 ${totalGroups} 组 ${totalRowCount} 行；全部去除的行号见表格下方清单。</p>` : ''}
          <div class="table-wrapper duplicate-rows-review-table-wrapper">
            <table class="data-table duplicate-rows-review-table">
              <thead>
                <tr><th>重复组</th><th>文件</th><th>行号</th><th>账户号</th><th>账期</th><th>处理</th></tr>
              </thead>
              <tbody>${bodyRows}</tbody>
            </table>
          </div>
          ${dropPlanLines.length ? `<div class="duplicate-rows-review-drop-plan"><div class="duplicate-rows-review-drop-plan-title">全部去除的行号</div>${dropPlanLines.map((line) => `<div>${escapeHtml(line)}</div>`).join('')}</div>` : ''}
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm">确认</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;
      const confirmButton = dialog.querySelector('[data-action="confirm"]');
      const cancelButton = dialog.querySelector('[data-action="cancel"]');
      const closeButton = dialog.querySelector('.icon-close');
      // 【确认】提交中整窗锁定：普通关闭、导航与替换都被拒绝；结果只由仍在顶层的原窗口续接（同大账号选择窗口）
      const writeScope = createDialogWriteScope(overlay, dialog);
      let closed = false;
      // 已交给主进程处理（【确认】已提交或已发出取消）后不再释放；其余方式关闭（导航、根弹窗替换、卸载）时
      //   同【取消】释放主进程中待确认的整批预映射数据，避免它一直占用到下一次导入。
      let settled = false;
      const releasePending = () => {
        if (settled) return;
        settled = true;
        Promise.resolve(api.files.cancelBigAccountSelection(contextId)).catch(() => {});
      };
      registerModal(overlay, { onDispose: releasePending });

      // 【取消】/ ×：清除待确认上下文并返回主页面。不改状态框与会话（同大账号选择窗口的 ×），上一批的导出与补录入口保持可用。
      function cancelReview() {
        if (closed || !modalBridge.host.getHandle(overlay)?.isTop()) return;
        if (closeModal(overlay, { status: 'cancelled', reason: 'cancel' })?.status === 'blocked') return;
        closed = true;
        releasePending();
      }

      async function confirmReview() {
        if (closed) return;
        const handle = writeScope.begin();
        if (!handle) return;
        settled = true;
        let next;
        try {
          next = reviewKind === 'big-account'
            ? await api.files.completeBigAccountSelection({ duplicateReviewContextId: contextId })
            : await api.files.importFile({ duplicateReviewContextId: contextId });
        } catch (error) {
          next = await resolveContinuationIpcRejection(contextId, error, '生成网银账单失败');
        } finally {
          writeScope.finish(handle);
        }
        closed = true;
        // 确认未进入执行（如源文件在等待期间被移动、任务准入失败）时主进程仍持有待确认数据：提醒窗口随后关闭、
        //   不能重试，按 contextId 释放（已执行或已换成新提醒时主进程里已没有这个上下文，释放为空操作）。
        if (!next || !['success', 'warning', 'duplicate-review'].includes(next.status)) {
          Promise.resolve(api.files.cancelBigAccountSelection(contextId)).catch(() => {});
        }
        if (!next || next.status === 'cancelled') {
          if (writeScope.isCurrent(handle)) closeModal(handle, { status: 'cancelled', reason: 'cancel' });
          return;
        }
        // 确认后再次需要确认（如重新扫描的重复不同）时换成新的提醒
        if (next.status === 'duplicate-review') {
          if (writeScope.isCurrent(handle)) replaceModal(handle, () => createDuplicateRowsReviewDialog(next));
          return;
        }
        if (isNotStartedImportResult(next)) {
          if (writeScope.isCurrent(handle)) replaceModal(handle, () => createNotStartedImportAlert(next));
          return;
        }
        applyStatementResult(next);
        if (!writeScope.isCurrent(handle)) return;
        // v3.2.21：applyStatementResult 已弹窗列出提示与明细的错误，只关闭确认窗口，不再弹出摘要
        if (next.status === 'error' && !next.manualBalancePromptReady && statementErrorDetailsAlerted(next)) {
          closeModal(handle, { status: 'submitted', value: next });
        } else if (next.status === 'error' && !next.manualBalancePromptReady) {
          replaceModal(handle, () => createAlertDialog(escapeHtml(next.message || '生成网银账单失败')));
        } else if (['gap', 'mismatch', 'seed-replace'].includes(next.manualBalancePrompt?.reason)) {
          replaceModal(handle, () => createManualBalanceSeedDialog(next.manualBalancePrompt));
        } else {
          closeModal(handle, { status: 'submitted', value: next });
        }
      }

      confirmButton.addEventListener('click', confirmReview);
      cancelButton.addEventListener('click', cancelReview);
      closeButton.addEventListener('click', cancelReview);
      overlay.appendChild(dialog);
      return overlay;
    }

    function createBigAccountSelectionDialog(payload) {
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      if (Array.isArray(payload)) {
        const overlay = createOverlay();
        const dialog = document.createElement('div');
        dialog.className = 'modal-card manual-balance-card';
        dialog.innerHTML = `
          <div class="dialog-header">
            <div class="dialog-title">请选择本次使用的大账号 / 币种</div>
            <button class="icon-close" type="button">×</button>
          </div>
          <div class="big-account-selection-list"></div>
          <div class="dialog-actions right">
            <button class="primary-btn small" type="button" data-action="done">完成</button>
          </div>
        `;

        const list = dialog.querySelector('.big-account-selection-list');
        const radioName = `big-account-selection-${Date.now()}`;

        payload.forEach((option, index) => {
          const label = document.createElement('label');
          label.className = 'big-account-selection-item';
          label.innerHTML = `
            <input class="new-account-checkbox" type="radio" name="${radioName}" value="${index}" />
            <span>${escapeHtml(option.label)}</span>
          `;
          list.appendChild(label);
        });

        const writeScope = createDialogWriteScope(overlay, dialog);
        dialog.querySelector('.icon-close').addEventListener('click', () => closeModal(overlay));
        dialog.querySelector('[data-action="done"]').addEventListener('click', async () => {
          const checked = list.querySelector(`input[name="${radioName}"]:checked`);

          if (!checked) {
            setStatus('请选择本次使用的大账号 / 币种', 'error');
            return;
          }

          const handle = writeScope.begin();
          if (!handle) return;
          const selectedOption = payload[Number(checked.value)];
          let result;
          try { result = await api.files.completeBigAccountSelection({
            assignments: [
              {
                rowIndex: 0,
                merchantId: selectedOption.merchantId,
                currency: selectedOption.currency
              }
            ],
            fixed: false
          }); } catch (error) {
            result = { status: 'error', message: error.message || '大账号选择失败' };
          } finally { writeScope.finish(handle); }
          // v3.2.19：重复账单过滤发现重复——换成重复账单提醒
          if (result.status === 'duplicate-review') {
            if (writeScope.isCurrent(handle)) replaceModal(handle, () => createDuplicateRowsReviewDialog(result));
            return;
          }
          applyStatementResult(result);
          if (!writeScope.isCurrent(handle)) return;
          if (result.status === 'error' && !result.manualBalancePromptReady) {
            replaceModal(handle, () => createAlertDialog(result.message));
          } else if (['gap', 'mismatch', 'seed-replace'].includes(result.manualBalancePrompt?.reason)) {
            replaceModal(handle, () => createManualBalanceSeedDialog(result.manualBalancePrompt));
          } else closeModal(handle, { status: 'submitted', value: result });
        });

        overlay.appendChild(dialog);
        return overlay;
      }

      const rows = Array.isArray(payload?.rows) ? payload.rows : [];
      const expandedOptions = Array.isArray(payload?.expandedBigAccountOptions) ? payload.expandedBigAccountOptions : [];
      const templateId = payload?.templateId;
      // 「币种取自账单内容」：每个大账号一项（币种为空），只选账号；币种按原始账单每行取值
      const rowCurrencyFromContent = payload?.rowCurrencyFromContent === true;
      const formatBigAccountLabel = (merchantId, currency) => (
        rowCurrencyFromContent ? `${merchantId}（币种取自账单）` : `${merchantId} ${currency}`
      );

      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card big-account-selection-card big-account-selection-split';

      // v3.2.22：去掉「账号顺序固定」，每次都按不含无交易空段的账号块手动选择
      const currentFileRows = rows;
      let checkedOrder = [];
      let searchMatchIndex = -1;
      let searchMatches = [];
      let lastSearchQuery = '';

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">网银账单解析大账号确认</div>
          <div class="big-account-selection-toolbar">
            <button class="icon-close" type="button">×</button>
          </div>
        </div>
        <div class="big-account-split-body">
          <div class="ba-scroll-container">
            <div class="big-account-split-left">
              <div class="big-account-split-header">文件顺序：</div>
              <div class="big-account-file-list"></div>
            </div>
            <div class="big-account-split-right">
              <div class="big-account-split-header">大账号顺序：</div>
              <div class="big-account-order-list"></div>
            </div>
          </div>
        </div>
        <div class="dialog-actions big-account-selection-footer">
          <button class="secondary-btn small extract-order-btn" type="button" data-action="extract-order">提取大账号顺序</button>
          <!-- v1.5.2 需求 2：多对一工具条（block 粒度，决策 ①B）-->
          <label class="ba-multi-mode-label">
            <input class="new-account-checkbox ba-multi-mode-checkbox" type="checkbox" />
            <span>单个账号匹多个文件</span>
          </label>
          <button class="secondary-btn small ba-multi-toggle-btn is-hidden" type="button">编辑</button>
          <span class="big-account-search-label">定位大账号</span>
          <input class="mapping-text-input big-account-search-input" type="text" spellcheck="false" />
          <button class="primary-btn small" type="button" data-action="done">完成</button>
        </div>
      `;

      const fileListContainer = dialog.querySelector('.big-account-file-list');
      const orderListContainer = dialog.querySelector('.big-account-order-list');
      const searchInput = dialog.querySelector('.big-account-search-input');
      const extractOrderBtn = dialog.querySelector('[data-action="extract-order"]');
      const doneBtn = dialog.querySelector('[data-action="done"]');
      // v1.5.2 需求 2：多对一工具条 DOM 引用
      const multiModeCheckbox = dialog.querySelector('.ba-multi-mode-checkbox');
      const multiToggleBtn = dialog.querySelector('.ba-multi-toggle-btn');

      let selectionBusy = false;
      let selectionTerminating = false;
      let selectionClosed = false;
      let searchFlashTimer = null;
      registerModal(overlay, { onDispose: () => clearTimeout(searchFlashTimer) });
      registerModal(overlay, { canClose: () => !selectionBusy && !selectionTerminating,
        onDispose: () => { selectionClosed = true; } });
      function syncSelectionActionButtons() {
        const blocked = selectionBusy || selectionTerminating || selectionClosed;
        extractOrderBtn.disabled = blocked;
        doneBtn.disabled = blocked;
        dialog.inert = blocked;
      }

      function showUnmaintainedBigAccountAlert(result, cancellationError = '') {
        selectionTerminating = true;
        syncSelectionActionButtons();
        const groups = new Map();
        (result.unmaintainedAccounts || []).forEach((account) => {
          if (!groups.has(account.merchantId)) groups.set(account.merchantId, []);
          groups.get(account.merchantId).push(account);
        });
        const lines = [...groups].map(([merchantId, accounts]) => {
          const locations = accounts.map((account) => (
            `文件 ${Number(account.fileOrdinal) + 1}：${escapeHtml(account.fileName)}，分段 ${Number(account.blockOrdinal) + 1}（定位行 ${Number(account.sourceRowNumber)}）`
          )).join('<br/>');
          return `大账号「${escapeHtml(merchantId)}」不在账户管理的可用账户里，请在 设置 → 账户管理 更新银行账户信息后重新导入。<br/>${locations}`;
        }).join('<br/><br/>');
        const message = (cancellationError ? `取消失败：${escapeHtml(cancellationError)}。请重试取消。<br/><br/>` : '')
          + `点击【${cancellationError ? '重试取消' : '确认'}】后将结束本次整批导入。<br/><br/>${lines || escapeHtml(result.message)}`;
        const alertOverlay = createAlertDialog(message, {
          confirmText: cancellationError ? '重试取消' : '确认',
          onConfirm: () => cancelUnmaintainedImport(result)
        });
        alertOverlay.querySelector('.alert-card').classList.add('big-account-unmaintained-alert');
        const parent = modalBridge.host.getHandle(overlay);
        if (!parent?.isOpen()) return;
        if (parent.isTop()) pushModal(parent, alertOverlay);
        else replaceModal(modalBridge.host.getTop(), alertOverlay);
      }

      async function cancelUnmaintainedImport(result) {
        if (selectionBusy || selectionClosed) return;
        selectionBusy = true;
        syncSelectionActionButtons();
        const progressOverlay = createAlertDialog('正在取消本次导入…', { skipLogReport: true });
        progressOverlay.querySelector('button').disabled = true;
        pushModal(overlay, progressOverlay);
        try {
          const cancelled = await api.files.cancelBigAccountSelection(payload.contextId);
          if (!cancelled || !['success', 'not-active'].includes(cancelled.status)) {
            throw new Error(cancelled?.message || '取消导入失败');
          }
          selectionBusy = false;
          selectionTerminating = false;
          selectionClosed = true;
          if (modalBridge.host.getHandle(progressOverlay)?.isOpen()) {
            closeModal(overlay, { status: 'submitted', value: cancelled });
            setStatus('本次整批导入已终止：有大账号不在账户管理的可用账户里，请更新银行账户信息后重新导入。', 'error');
          }
        } catch (error) {
          if (modalBridge.host.getHandle(progressOverlay)?.isOpen()) {
            showUnmaintainedBigAccountAlert(result, error?.message || '取消导入失败');
          }
        } finally {
          selectionBusy = false;
          syncSelectionActionButtons();
        }
      }

      // v1.5.2 需求 2（决策 ①B）：多对一状态机
      //   - multiMode：是否启用"单个账号匹多个文件"；默认 false（不勾选）
      //   - multiEditing：是否处于编辑态；默认 false
      let multiMode = false;
      let multiEditing = false;
      let multiGroups = [];
      let pendingGroup = null;

      // 左右面板同步滚动
      let mainSyncingScroll = false;
      fileListContainer.addEventListener('scroll', () => {
        if (mainSyncingScroll) return;
        mainSyncingScroll = true;
        orderListContainer.scrollTop = fileListContainer.scrollTop;
        mainSyncingScroll = false;
      });
      orderListContainer.addEventListener('scroll', () => {
        if (mainSyncingScroll) return;
        mainSyncingScroll = true;
        fileListContainer.scrollTop = orderListContainer.scrollTop;
        mainSyncingScroll = false;
      });

      function truncateFileName(fileName, maxLen) {
        if (!fileName || fileName.length <= maxLen) return fileName || '';
        const keepStart = 6;
        const keepEnd = 10;
        if (fileName.length <= keepStart + keepEnd + 3) return fileName;
        return fileName.slice(0, keepStart) + '...' + fileName.slice(-keepEnd);
      }

      // 获取某 rowIndex 对应的组字母；无组则返回空串
      function getGroupLetter(rowIndex) {
        const closedIdx = multiGroups.findIndex((g) => g.leftBlockRowIndices.includes(rowIndex));
        if (closedIdx >= 0) return String.fromCharCode(97 + closedIdx);
        if (pendingGroup && pendingGroup.leftBlockRowIndices.includes(rowIndex)) {
          return String.fromCharCode(97 + multiGroups.length);
        }
        return '';
      }

      function renderFileList() {
        fileListContainer.innerHTML = '';

        // v1.5.2：构建显示行列表
        let displayRows = currentFileRows.map((row, index) => ({
          row,
          originalIndex: index,
          rowIndex: Number.isInteger(row.index) ? row.index : index,
          covered: multiMode && isRowIndexCovered(Number.isInteger(row.index) ? row.index : index)
        }));
        // 编辑态：保持原始顺序，不移动 block
        // 完成态：uncovered 在前（原序），covered 在后（按组 a→z 排，组内按原文件顺序）
        if (multiMode && !multiEditing && multiGroups.length > 0) {
          const uncovered = displayRows.filter((r) => !r.covered);
          const covered = displayRows.filter((r) => r.covered);
          covered.sort((a, b) => {
            const gA = multiGroups.findIndex((g) => g.leftBlockRowIndices.includes(a.rowIndex));
            const gB = multiGroups.findIndex((g) => g.leftBlockRowIndices.includes(b.rowIndex));
            if (gA !== gB) return gA - gB; // 组间 a→z
            return a.originalIndex - b.originalIndex; // 组内原文件顺序
          });
          displayRows = uncovered.concat(covered);
        }

        let uncoveredSeq = 0;
        displayRows.forEach((entry) => {
          const { row, rowIndex, covered } = entry;
          const item = document.createElement('div');
          item.className = 'big-account-file-item ba-file-row';
          item.dataset.rowIndex = String(rowIndex);
          if (Number.isInteger(row.fileIndex)) {
            item.dataset.fileIndex = String(row.fileIndex);
          }
          const fullName = row.fileName || '';
          const rowSuffix = row.sourceRowNumber ? ` 第${row.sourceRowNumber}行` : '';
          // v2.1.7 round 2 R6a 方案 B（防御性）：multi 模式下文件名 maxLen 14（grid 3 列 + meta 列宽收缩；spec §8.7.4）
          //   - 非 multi 模式（普通态）：保持 20（grid 2 子项不挤压，向下兼容）
          //   - rowSuffix（如 " 第9行"）不算入 truncateFileName 长度，单独拼接
          const truncateMaxLen = multiMode ? 14 : 20;
          const displayName = truncateFileName(fullName, truncateMaxLen) + rowSuffix;
          const fullMeta = fullName + rowSuffix;

          if (multiMode && multiEditing) {
            // 编辑态：勾选框 + 字母列 + 文件名
            item.classList.add('ba-multi-editing');
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'ba-left-block-checkbox';
            checkbox.dataset.rowIndex = String(rowIndex);
            checkbox.checked = isRowIndexCovered(rowIndex);
            checkbox.addEventListener('change', () => {
              onLeftBlockChecked(rowIndex, checkbox.checked);
            });
            const letterSpan = document.createElement('span');
            letterSpan.className = 'big-account-order-index ba-left-letter';
            const letter = getGroupLetter(rowIndex);
            letterSpan.textContent = letter ? `${letter}.` : '';
            if (letter) letterSpan.classList.add('big-account-order-index--alpha');
            const meta = document.createElement('span');
            meta.className = 'big-account-file-meta ba-file-name';
            meta.title = fullMeta;
            meta.textContent = displayName;
            item.append(checkbox, letterSpan, meta);
          } else if (multiMode && !multiEditing && covered) {
            // 闭合态已入组 block：显示 "✓ a. 文件名 → 大账号"
            // v2.1.7 round 4 B2（spec §10.4.2 路径 A 真根因 fix）：
            //   isRowIndexCovered 同时认 pendingGroup + closed 组；本分支也会命中 pending case
            //   findGroupByRowIndex 命中 pending 时返回 { source: 'pending', groupIndex: -1 }
            //   → multiGroups[-1] = undefined → letterSpan.textContent = '' + meta 不带 "→ 大账号" 后缀
            //   修复：显式判 source === 'closed' && groupIndex >= 0 才渲染字母 + 大账号；pending 边界 case 给 '?.' 占位 + warn
            //
            //   代码证据：findGroupByRowIndex L1191-1198 pendingGroup → { source:'pending', groupIndex: -1 }
            //            multiGroups[-1] === undefined → 原 group ternary fallback 空串
            item.classList.add('ba-multi-grouped');
            const groupInfo = findGroupByRowIndex(rowIndex);
            const isClosedGroup = !!(groupInfo && groupInfo.source === 'closed' && groupInfo.groupIndex >= 0);
            const group = isClosedGroup ? multiGroups[groupInfo.groupIndex] : null;
            let letterText = '';
            if (isClosedGroup) {
              letterText = `${String.fromCharCode(97 + groupInfo.groupIndex)}.`;
            } else if (groupInfo) {
              // 完成态命中 pending（边界 case）→ console 警告 + '?' 占位避免字母列完全空白
              // eslint-disable-next-line no-console
              console.warn(`B2 round 4: ba-multi-grouped 分支命中 pendingGroup row ${rowIndex}，字母用 '?.' 占位`);
              letterText = '?.';
            }
            const markerSpan = document.createElement('span');
            markerSpan.className = 'ba-multi-group-marker';
            markerSpan.textContent = '✓';
            const letterSpan = document.createElement('span');
            letterSpan.className = 'big-account-order-index ba-left-letter big-account-order-index--alpha';
            letterSpan.textContent = letterText;
            const meta = document.createElement('span');
            meta.className = 'big-account-file-meta ba-file-name';
            meta.title = fullMeta;
            meta.textContent = group ? `${displayName} → ${formatBigAccountLabel(group.rightAccount.merchantId, group.rightAccount.currency)}` : displayName;
            item.append(markerSpan, letterSpan, meta);
          } else if (multiMode) {
            // multiMode 但未入组：字母列留空 + 数字序号
            uncoveredSeq += 1;
            const letterSpan = document.createElement('span');
            letterSpan.className = 'big-account-order-index ba-left-letter';
            letterSpan.textContent = '';
            item.innerHTML = '';
            const indexSpan = document.createElement('span');
            indexSpan.className = 'big-account-file-index ba-file-idx';
            indexSpan.textContent = `${uncoveredSeq}.`;
            const meta = document.createElement('span');
            meta.className = 'big-account-file-meta ba-file-name';
            meta.title = fullMeta;
            meta.textContent = escapeHtml(displayName);
            item.append(letterSpan, indexSpan, meta);
          } else {
            uncoveredSeq += 1;
            item.innerHTML = `<span class="big-account-file-index ba-file-idx">${uncoveredSeq}.</span><span class="big-account-file-meta ba-file-name" title="${escapeHtml(fullMeta)}">${escapeHtml(displayName)}</span>`;
          }
          fileListContainer.appendChild(item);
        });
      }

      function renderOrderList() {
        orderListContainer.innerHTML = '';
        if (!expandedOptions.length) {
          orderListContainer.innerHTML = '<div class="big-account-order-empty">暂无可选大账号，请先在 设置 → 账户管理 导入银行账户信息</div>';
          return;
        }
        expandedOptions.forEach((option, index) => {
          const item = document.createElement('div');
          item.className = 'big-account-order-item ba-order-row';
          item.dataset.merchantId = option.merchantId;
          item.dataset.currency = option.currency;
          const label = formatBigAccountLabel(option.merchantId, option.currency);
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.className = 'new-account-checkbox big-account-order-checkbox';
          const indexSpan = document.createElement('span');
          indexSpan.className = 'concat-picker-index big-account-order-index ba-order-badge';
          indexSpan.textContent = '';
          const textSpan = document.createElement('span');
          textSpan.className = 'big-account-order-text ba-order-content';
          textSpan.title = label;
          textSpan.textContent = label;

          checkbox.addEventListener('change', () => {
            const key = bigAccountKey(option.merchantId, option.currency);
            // v1.5.2 需求 2：编辑态下走多对一状态机，非编辑态走原 1:1 逻辑
            if (multiMode && multiEditing) {
              onRightAccountChecked({ merchantId: option.merchantId, currency: option.currency }, checkbox.checked);
              return;
            }
            if (checkbox.checked) {
              if (checkedOrder.length >= getUncoveredBlockCount()) {
                checkbox.checked = false;
                return;
              }
              checkedOrder.push({ merchantId: option.merchantId, currency: option.currency, key });
            } else {
              checkedOrder = checkedOrder.filter((item) => item.key !== key);
            }
            syncOrderIndices();
            syncCheckboxDisabled();
          });

          item.append(checkbox, indexSpan, textSpan);
          orderListContainer.appendChild(item);
        });
        syncOrderIndices();
        syncCheckboxDisabled();
      }

      function syncOrderIndices() {
        // v1.5.2 需求 2：编辑态下右侧序号渲染为字母（a.b.c...），按组在 multiGroups 中的位置 + pendingGroup
        if (multiMode && multiEditing) {
          renderAlphaIndex();
          return;
        }
        orderListContainer.querySelectorAll('.big-account-order-item').forEach((item) => {
          const key = bigAccountKey(item.dataset.merchantId, item.dataset.currency);
          const orderIdx = checkedOrder.findIndex((o) => o.key === key);
          const indexSpan = item.querySelector('.big-account-order-index');
          if (!indexSpan) return;
          indexSpan.classList.remove('big-account-order-index--alpha');
          indexSpan.textContent = orderIdx >= 0 ? `${orderIdx + 1}.` : '';
        });
      }

      // M:1 完成后还需要 1:1 分配的 block 数量
      function getUncoveredBlockCount() {
        if (!multiMode || !multiGroups.length) return currentFileRows.length;
        let covered = 0;
        for (const g of multiGroups) {
          covered += g.leftBlockRowIndices.length;
        }
        return Math.max(0, currentFileRows.length - covered);
      }

      function syncCheckboxDisabled() {
        // v1.5.2 需求 2：编辑态下不限制勾选上限
        if (multiMode && multiEditing) {
          orderListContainer.querySelectorAll('.big-account-order-checkbox').forEach((cb) => {
            cb.disabled = false;
          });
          return;
        }
        // 上限 = 未被 M:1 覆盖的 block 数量（非 multiMode 时 = currentFileRows.length）
        const maxSlots = getUncoveredBlockCount();
        const maxReached = checkedOrder.length >= maxSlots;
        orderListContainer.querySelectorAll('.big-account-order-item').forEach((item) => {
          const cb = item.querySelector('.big-account-order-checkbox');
          if (!cb) return;
          // v1.5.2：非编辑态下，已入组大账号保持 disabled（只能点"编辑"才能解绑）
          if (multiMode && !multiEditing) {
            const account = { merchantId: item.dataset.merchantId, currency: item.dataset.currency };
            const isGrouped = multiGroups.some((g) => sameAccount(g.rightAccount, account));
            if (isGrouped) {
              cb.disabled = true;
              return;
            }
          }
          cb.disabled = maxReached && !cb.checked;
        });
      }

      // ===== v1.5.2 需求 2：多对一状态机 helper =====
      function sameAccount(a, b) {
        return a && b && a.merchantId === b.merchantId && a.currency === b.currency;
      }
      // B132：大账号 + 币种的勾选 / 预填 / 顺序键用结构化键，账号或币种本身含 @@ 时不同账户不同键
      function bigAccountKey(merchantId, currency) {
        return JSON.stringify([String(merchantId ?? ''), String(currency ?? '')]);
      }
      // 判断某 rowIndex 是否已被 pendingGroup 或任何已闭合组覆盖（仅供 renderFileList 初始化勾选态使用）
      function isRowIndexCovered(rowIndex) {
        if (pendingGroup && pendingGroup.leftBlockRowIndices.includes(rowIndex)) return true;
        return multiGroups.some((g) => g.leftBlockRowIndices.includes(rowIndex));
      }
      // 查找某大账号属于 pendingGroup 或哪个已闭合组；返回 {source:'pending'|'closed', index}
      function findGroupByAccount(account) {
        if (pendingGroup && pendingGroup.rightAccount && sameAccount(pendingGroup.rightAccount, account)) {
          return { source: 'pending', index: -1 };
        }
        const idx = multiGroups.findIndex((g) => sameAccount(g.rightAccount, account));
        if (idx >= 0) return { source: 'closed', index: idx };
        return null;
      }
      // 查找某 rowIndex 属于 pendingGroup 或哪个已闭合组；返回 {source, groupIndex}
      function findGroupByRowIndex(rowIndex) {
        if (pendingGroup && pendingGroup.leftBlockRowIndices.includes(rowIndex)) {
          return { source: 'pending', groupIndex: -1 };
        }
        const idx = multiGroups.findIndex((g) => g.leftBlockRowIndices.includes(rowIndex));
        if (idx >= 0) return { source: 'closed', groupIndex: idx };
        return null;
      }
      // 左侧 block 勾选/取消
      function onLeftBlockChecked(rowIndex, checked) {
        if (!multiMode || !multiEditing) return;
        if (checked) {
          // 已在任一组内 → 保持原状（不允许同一 block 属于多组）
          if (findGroupByRowIndex(rowIndex)) return;
          if (!pendingGroup) {
            pendingGroup = { leftBlockRowIndices: [rowIndex], rightAccount: null, startedBy: 'left' };
          } else {
            // 若 pendingGroup 已有右侧大账号且也有左侧 → 追加本 block 到当前组
            // （决策 §6.2.1：同组内 N 个 block 共享一个大账号，可随时追加）
            if (!pendingGroup.leftBlockRowIndices.includes(rowIndex)) {
              pendingGroup.leftBlockRowIndices.push(rowIndex);
            }
          }
        } else {
          // 取消：若在 pendingGroup 中 → 移除；若 pendingGroup 因此变空（无 left 无 right）→ 置 null
          // 若在已闭合组中 → 从该组移除；若该组变空 → 整组移除
          if (pendingGroup && pendingGroup.leftBlockRowIndices.includes(rowIndex)) {
            pendingGroup.leftBlockRowIndices = pendingGroup.leftBlockRowIndices.filter((r) => r !== rowIndex);
            if (pendingGroup.leftBlockRowIndices.length === 0 && !pendingGroup.rightAccount) {
              pendingGroup = null;
            }
          } else {
            for (let i = multiGroups.length - 1; i >= 0; i -= 1) {
              const g = multiGroups[i];
              if (g.leftBlockRowIndices.includes(rowIndex)) {
                g.leftBlockRowIndices = g.leftBlockRowIndices.filter((r) => r !== rowIndex);
                if (g.leftBlockRowIndices.length === 0) {
                  multiGroups.splice(i, 1);
                }
                break;
              }
            }
          }
        }
        // 渲染：刷新左侧（勾选态/字母位置）+ 右侧字母
        renderFileList();
        renderAlphaIndex();
      }
      // 右侧大账号勾选/取消
      function onRightAccountChecked(account, checked) {
        if (!multiMode || !multiEditing) return;
        if (checked) {
          // 同一大账号最多只能属于一组；若已在某组 → 忽略（checkbox 让 DOM 自动保持勾选态）
          if (findGroupByAccount(account)) return;
          if (!pendingGroup) {
            pendingGroup = { leftBlockRowIndices: [], rightAccount: { ...account }, startedBy: 'right' };
          } else if (!pendingGroup.rightAccount) {
            pendingGroup.rightAccount = { ...account };
          } else {
            // pendingGroup 已绑右侧 → 触发闭合，开始新组
            closeCurrentGroup();
            pendingGroup = { leftBlockRowIndices: [], rightAccount: { ...account }, startedBy: 'right' };
          }
        } else {
          // 取消：若在 pendingGroup → 清 rightAccount；若因此变空 → 置 null
          // 若在已闭合组 → 整组移除
          if (pendingGroup && pendingGroup.rightAccount && sameAccount(pendingGroup.rightAccount, account)) {
            pendingGroup.rightAccount = null;
            if (pendingGroup.leftBlockRowIndices.length === 0) {
              pendingGroup = null;
            }
          } else {
            const idx = multiGroups.findIndex((g) => sameAccount(g.rightAccount, account));
            if (idx >= 0) {
              multiGroups.splice(idx, 1);
            }
          }
        }
        // 渲染：左侧（勾选态/标记）+ 右侧字母
        renderFileList();
        renderAlphaIndex();
      }
      // 闭合当前 pendingGroup（若有效：同时存在至少 1 个 left 且 1 个 right）
      function closeCurrentGroup() {
        if (!pendingGroup) return;
        if (pendingGroup.leftBlockRowIndices.length > 0 && pendingGroup.rightAccount) {
          multiGroups.push({
            leftBlockRowIndices: pendingGroup.leftBlockRowIndices.slice(),
            rightAccount: { ...pendingGroup.rightAccount }
          });
        }
        pendingGroup = null;
      }
      // 字母序号渲染：按 (multiGroups index) 作为字母基位；pendingGroup 追加在尾部
      function renderAlphaIndex() {
        orderListContainer.querySelectorAll('.big-account-order-item').forEach((item) => {
          const account = { merchantId: item.dataset.merchantId, currency: item.dataset.currency };
          const indexSpan = item.querySelector('.big-account-order-index');
          if (!indexSpan) return;
          let letter = '';
          const closedIdx = multiGroups.findIndex((g) => sameAccount(g.rightAccount, account));
          if (closedIdx >= 0) {
            letter = String.fromCharCode(97 + closedIdx);
          } else if (pendingGroup && pendingGroup.rightAccount && sameAccount(pendingGroup.rightAccount, account)) {
            // pendingGroup 使用"下一个可用字母"：= multiGroups.length
            letter = String.fromCharCode(97 + multiGroups.length);
          }
          if (letter) {
            indexSpan.classList.add('big-account-order-index--alpha');
            indexSpan.textContent = `${letter}.`;
          } else {
            indexSpan.classList.remove('big-account-order-index--alpha');
            indexSpan.textContent = '';
          }
          // 同步 checkbox 勾选态（保证取消/闭合/编辑切换后视觉一致）
          const cb = item.querySelector('.big-account-order-checkbox');
          if (cb) {
            const coveredByClosed = closedIdx >= 0;
            const coveredByPending = pendingGroup && pendingGroup.rightAccount && sameAccount(pendingGroup.rightAccount, account);
            cb.checked = Boolean(coveredByClosed || coveredByPending);
          }
        });
      }
      // 退出编辑态时恢复显示（左侧数字序号 + 右侧数字序号 + checkedOrder 由 closeCurrentGroup 后的 multiGroups 展开不负责回填，交给主 doneBtn 的展开逻辑）
      // 本函数主要保证 UI 回到"非编辑态"：左侧恢复数字序号（含已入组 block 的"已配对"标记）+ 右侧已入组的 checkbox 保留勾选且 disabled（不允许取消，除非"编辑"重开）；未入组的 checkbox 开放 1:1 勾选
      function rerenderAfterMultiDone() {
        renderFileList();
        orderListContainer.querySelectorAll('.big-account-order-item').forEach((item) => {
          const indexSpan = item.querySelector('.big-account-order-index');
          if (indexSpan) {
            indexSpan.classList.remove('big-account-order-index--alpha');
            indexSpan.textContent = '';
          }
          const cb = item.querySelector('.big-account-order-checkbox');
          if (!cb) return;
          const account = { merchantId: item.dataset.merchantId, currency: item.dataset.currency };
          const isGrouped = multiGroups.some((g) => sameAccount(g.rightAccount, account));
          if (isGrouped) {
            cb.checked = true;
            cb.disabled = true;
          } else {
            cb.checked = false;
            cb.disabled = false;
          }
        });
        // 同步 1:1 数字序号（checkedOrder 目前为空）+ disable 上限检查
        syncOrderIndices();
        syncCheckboxDisabled();
      }
      // toggle 按钮同步（编辑↔完成）；用 visibility 而非 hidden 避免文本平移
      function syncMultiToolbar() {
        if (!multiMode) {
          multiToggleBtn.classList.add('is-hidden');
          return;
        }
        multiToggleBtn.classList.remove('is-hidden');
        multiToggleBtn.textContent = multiEditing ? '完成' : '编辑';
      }

      function initializeState() {
        if (selectionClosed) return;
        renderFileList();
        renderOrderList();
        syncOrderIndices();
        syncCheckboxDisabled();
        syncMultiToolbar();
      }

      // ===== v1.5.2 需求 2：多对一工具条事件 =====
      // "单个账号匹多个文件" 勾选框：开/关切换
      multiModeCheckbox.addEventListener('change', () => {
        multiMode = multiModeCheckbox.checked;
        if (multiMode) {
          // 进入多对一模式：默认编辑态；清空 checkedOrder 避免旧 1:1 选择错配给未覆盖 block
          multiEditing = true;
          multiGroups = [];
          pendingGroup = null;
          checkedOrder = [];
          orderListContainer.querySelectorAll('.big-account-order-checkbox').forEach((cb) => {
            cb.checked = false;
          });
        } else {
          // 关闭多对一模式：清空 multiGroups + pendingGroup；回到旧 1:1 UI（数字序号 + checkedOrder）
          multiGroups = [];
          pendingGroup = null;
          multiEditing = false;
          // 已勾选的大账号勾选态需回到 checkedOrder 语义，此处简单重置为空以避免跨模式脏数据
          checkedOrder = [];
          orderListContainer.querySelectorAll('.big-account-order-checkbox').forEach((cb) => {
            cb.checked = false;
          });
        }
        renderFileList();
        syncOrderIndices();
        syncCheckboxDisabled();
        syncMultiToolbar();
      });

      // toggle 按钮：编辑↔完成 切换
      multiToggleBtn.addEventListener('click', () => {
        if (!multiMode) return;
        if (multiEditing) {
          // 完成：闭合 pendingGroup + 退出编辑态
          closeCurrentGroup();
          multiEditing = false;
          rerenderAfterMultiDone();
        } else {
          // 编辑：重新进入编辑态；保留已有 multiGroups 供用户修改
          // 清空 checkedOrder（重编辑可能改变覆盖范围，旧 1:1 选择不再有效）
          multiEditing = true;
          pendingGroup = null;
          checkedOrder = [];
          renderFileList();
          syncOrderIndices();
          syncCheckboxDisabled();
        }
        syncMultiToolbar();
      });

      searchInput.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        const query = searchInput.value.trim().toLowerCase();
        if (!query) return;

        orderListContainer.querySelectorAll('.big-account-order-item.is-search-highlight').forEach((el) => {
          el.classList.remove('is-search-highlight');
        });

        searchMatches = Array.from(orderListContainer.querySelectorAll('.big-account-order-item')).filter((item) => {
          const text = (item.dataset.merchantId || '').toLowerCase();
          return text.includes(query);
        });

        if (!searchMatches.length) {
          searchInput.classList.add('is-flash-error');
          clearTimeout(searchFlashTimer);
          searchFlashTimer = setTimeout(() => {
            if (!selectionClosed) searchInput.classList.remove('is-flash-error');
          }, 500);
          lastSearchQuery = query;
          return;
        }

        if (query !== lastSearchQuery) {
          searchMatchIndex = 0;
          lastSearchQuery = query;
        } else {
          searchMatchIndex = (searchMatchIndex + 1) % searchMatches.length;
        }
        const target = searchMatches[searchMatchIndex];
        target.classList.add('is-search-highlight');
        target.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });

      extractOrderBtn.addEventListener('click', async () => {
        if (selectionBusy || selectionTerminating || selectionClosed) return;
        selectionBusy = true;
        syncSelectionActionButtons();
        try {
        // v1.5.2：已被"单个账号匹多个文件"映射的 block 不参与提取
        const extractableRows = multiMode
          ? currentFileRows.filter((row, i) => {
              const ri = Number.isInteger(row.index) ? row.index : i;
              return !isRowIndexCovered(ri);
            })
          : currentFileRows;
        const result = await api.files.extractBigAccountOrder({
          contextId: payload.contextId,
          rowIndexes: extractableRows.map((row, index) => (
            Number.isInteger(row.index) ? row.index : index
          ))
        });

        if (result.errorCode === 'BIG_ACCOUNT_NOT_MAINTAINED') {
          showUnmaintainedBigAccountAlert(result);
          return;
        }

        if (result.status === 'error') {
          const failedLines = (result.failedRows || [])
            .map((r) => `第 ${r.index + 1} 行（${escapeHtml(r.fileName || '')}）提取不到大账号信息`)
            .join('<br/>');
          pushAlert(overlay, () => createAlertDialog(failedLines || escapeHtml(result.message || '提取大账号信息失败'), {
            onConfirm: null
          }));
          return;
        }

        const extractedAccounts = result.accounts || [];
        const ambiguousFiles = result.ambiguousCurrencyFiles || [];

        function applyExtractedOrder() {
          checkedOrder = [];
          orderListContainer.querySelectorAll('.big-account-order-checkbox').forEach((cb) => { cb.checked = false; });

          extractedAccounts.forEach((account) => {
            const key = bigAccountKey(account.merchantId, account.currency);
            const item = Array.from(orderListContainer.querySelectorAll('.big-account-order-item')).find(
              (el) => el.dataset.merchantId === account.merchantId && el.dataset.currency === account.currency
            );
            if (item && checkedOrder.length < currentFileRows.length) {
              item.querySelector('.big-account-order-checkbox').checked = true;
              checkedOrder.push({ merchantId: account.merchantId, currency: account.currency, key });
            }
          });
          syncOrderIndices();
          syncCheckboxDisabled();

          // 右侧大账号顺序按数字序号从小到大排序（已勾选排前面，未勾选排后面）
          const allItems = Array.from(orderListContainer.querySelectorAll('.big-account-order-item'));
          const checkedItems = [];
          const uncheckedItems = [];
          allItems.forEach((item) => {
            const key = bigAccountKey(item.dataset.merchantId, item.dataset.currency);
            const orderIdx = checkedOrder.findIndex((o) => o.key === key);
            if (orderIdx >= 0) {
              checkedItems.push({ item, order: orderIdx });
            } else {
              uncheckedItems.push(item);
            }
          });
          checkedItems.sort((a, b) => a.order - b.order);
          orderListContainer.innerHTML = '';
          checkedItems.forEach(({ item }) => orderListContainer.appendChild(item));
          uncheckedItems.forEach((item) => orderListContainer.appendChild(item));
        }

        function showExtractDialog() {
          const extractOverlay = createOverlay();
          const extractDialog = document.createElement('div');
          extractDialog.className = 'modal-card extract-order-card';
          // v2.1.7 round 3 B3（spec §9.4.2 用户拍板方案 A）：单 grid + 每行 2 cell + 外层单 overflow
          //   - col-header 跨 grid 第 1 / 2 列（sticky 在顶部）
          //   - max(N, M) 循环；每对 [leftCell, rightCell] append 到 .extract-order-body
          //   - 左右 cell 按本 row max height 自动对齐（grid auto row）
          //   - .extract-order-list 不再使用（删除 list 套娃 + 子层 overflow）
          extractDialog.innerHTML = `
            <div class="dialog-header">
              <div class="dialog-title">确认大账号顺序</div>
              <button class="icon-close extract-close-btn" type="button" style="margin-left:auto;">×</button>
            </div>
            <div class="extract-order-body">
              <div class="extract-order-col-header">文件顺序</div>
              <div class="extract-order-col-header">大账号信息</div>
              <!-- 每行 = 一对 [leftCell, rightCell]，JS 循环 append -->
            </div>
            <div class="dialog-actions right">
              <button class="primary-btn small" type="button" data-action="extract-done">完成</button>
            </div>
          `;

          const extractBody = extractDialog.querySelector('.extract-order-body');

          // v1.5.2：确认大账号顺序弹窗只显示未被"单个账号匹多个文件"映射的 block
          // v2.1.7 round 3 B3：max(N, M) 循环（文件数 vs 大账号数不等时补空 cell）
          const maxRows = Math.max(extractableRows.length, extractedAccounts.length);
          for (let i = 0; i < maxRows; i++) {
            const fileRow = extractableRows[i];
            const accountRow = extractedAccounts[i];

            // ===== 左 cell：文件顺序 =====
            const leftCell = document.createElement('div');
            leftCell.className = 'extract-order-row';
            if (fileRow) {
              const fullName = fileRow.fileName || '';
              const rowSuffix = fileRow.sourceRowNumber ? ` 第${fileRow.sourceRowNumber}行` : '';
              const displayName = truncateFileName(fullName, 20) + rowSuffix;
              const fullMeta = fullName + rowSuffix;
              leftCell.innerHTML = `<span class="eo-idx">${i + 1}.</span><span class="eo-name" title="${escapeHtml(fullMeta)}">${escapeHtml(displayName)}</span><span></span>`;
            } else {
              // 补空 cell（占位，行高自动）
              leftCell.classList.add('extract-order-row--empty');
            }
            extractBody.appendChild(leftCell);

            // ===== 右 cell：大账号信息（含编辑按钮）=====
            const rightCell = document.createElement('div');
            rightCell.className = 'extract-order-row';
            if (accountRow) {
              rightCell.dataset.index = i;
              rightCell.dataset.merchantId = accountRow.merchantId;
              rightCell.dataset.currency = accountRow.currency;

              const indexSpan = document.createElement('span');
              indexSpan.className = 'eo-idx';
              indexSpan.textContent = `${i + 1}.`;

              const textSpan = document.createElement('span');
              textSpan.className = 'eo-name';
              textSpan.textContent = formatBigAccountLabel(accountRow.merchantId, accountRow.currency);

              const editBtn = document.createElement('button');
              editBtn.className = 'text-action eo-edit';
              editBtn.type = 'button';
              editBtn.textContent = '编辑';

              const editContainer = document.createElement('div');
              editContainer.className = 'extract-edit-container';
              editContainer.hidden = true;
              editContainer.innerHTML = `
                <input class="mapping-text-input extract-edit-input extract-edit-merchant" type="text" placeholder="账户号" value="${escapeHtml(accountRow.merchantId)}" />
                <input class="mapping-text-input extract-edit-input extract-edit-currency" type="text" placeholder="币种" value="${escapeHtml(accountRow.currency)}"${rowCurrencyFromContent ? ' hidden' : ''} />
                <button class="secondary-btn small extract-edit-done" type="button">完成</button>
              `;

              editBtn.addEventListener('click', () => {
                textSpan.hidden = true;
                editBtn.hidden = true;
                editContainer.hidden = false;
              });

              editContainer.querySelector('.extract-edit-done').addEventListener('click', () => {
                const newMerchantId = editContainer.querySelector('.extract-edit-merchant').value.trim();
                const newCurrency = editContainer.querySelector('.extract-edit-currency').value.trim();
                const matched = expandedOptions.find(
                  (o) => o.merchantId === newMerchantId && o.currency === newCurrency
                );
                if (!matched) {
                  pushAlert(extractOverlay, () => createAlertDialog('大账号信息不存在，请重新输入。', {
                    onConfirm: null
                  }));
                  return;
                }
                rightCell.dataset.merchantId = newMerchantId;
                rightCell.dataset.currency = newCurrency;
                extractedAccounts[i] = { merchantId: newMerchantId, currency: newCurrency, matchType: 'exact' };
                textSpan.textContent = formatBigAccountLabel(newMerchantId, newCurrency);
                textSpan.hidden = false;
                editBtn.hidden = false;
                editContainer.hidden = true;
              });

              rightCell.append(indexSpan, textSpan, editBtn, editContainer);
            } else {
              rightCell.classList.add('extract-order-row--empty');
            }
            extractBody.appendChild(rightCell);
          }

          extractDialog.querySelector('.extract-close-btn').addEventListener('click', () => {
            returnToModal(overlay);
          });

          extractDialog.querySelector('[data-action="extract-done"]').addEventListener('click', () => {
            if (checkedOrder.length > 0) {
              pushModal(extractOverlay, () => createConfirmDialog({
                message: '当前已有已勾选的大账号，确认覆盖吗？',
                confirmText: '确认覆盖',
                cancelText: '取消',
                onConfirm: () => {
                  applyExtractedOrder();
                  returnToModal(overlay);
                }
              }));
            } else {
              applyExtractedOrder();
              returnToModal(overlay);
            }
          });

          extractOverlay.appendChild(extractDialog);
          pushModal(overlay, extractOverlay);
        }

        if (ambiguousFiles.length > 0) {
          const fileList = ambiguousFiles.map((f) => escapeHtml(f)).join('<br/>');
          pushAlert(overlay, () => createAlertDialog(`以下文件的大账号币种可能不准确，请检查并编辑：<br/>${fileList}`, {
            onConfirm: () => { showExtractDialog(); }
          }));
        } else {
          showExtractDialog();
        }
        } catch (error) {
          pushAlert(overlay, () => createAlertDialog(escapeHtml(error?.message || '提取大账号信息失败，请重试'), {
            onConfirm: null
          }));
        } finally {
          selectionBusy = false;
          syncSelectionActionButtons();
        }
      });

      dialog.querySelector('.icon-close').addEventListener('click', () => {
        if (selectionBusy || selectionTerminating || selectionClosed) return;
        selectionClosed = true;
        api.files.cancelBigAccountSelection(payload.contextId);
        closeModal();
      });
      doneBtn.addEventListener('click', async () => {
        if (selectionBusy || selectionTerminating || selectionClosed) return;
        // v1.5.2 需求 2（决策 ①B）：按 block 粒度展开 assignments
        //   - multiMode 下：
        //     1) 若处于编辑态（用户未点"完成"组闭合按钮），尝试闭合最后一组；这样单组用户直接点主完成也能生效
        //     2) 展开 multiGroups：每个被勾选的 block 产生 1 条 assignment，key = rowIndex（row.index）
        //     3) coveredRowIndices 记录已被 M:1 覆盖的 rowIndex
        //     4) 未入组的 block 按 currentFileRows 顺序，用 checkedOrder 依次补齐 1:1（决策 D4）
        //   - 非 multiMode 下：沿用 v1.5.1 1:1 逻辑
        let finalAssignments;
        if (multiMode) {
          // 编辑态下主完成 → 尝试闭合当前组（P0-4 单组场景不强制用户先点组"完成"再点主"完成"）
          if (multiEditing) {
            closeCurrentGroup();
            multiEditing = false;
          }
          finalAssignments = [];
          const coveredRowIndices = new Set();
          multiGroups.forEach((group) => {
            group.leftBlockRowIndices.forEach((rowIndex) => {
              finalAssignments.push({
                rowIndex,
                merchantId: group.rightAccount.merchantId,
                currency: group.rightAccount.currency
              });
              coveredRowIndices.add(rowIndex);
            });
          });
          // 未入组 block 按 checkedOrder 顺序补齐（checkedOrder 只在非编辑态累积）
          // 按 currentFileRows 顺序，跳过已被 M:1 覆盖的 rowIndex
          let orderCursor = 0;
          for (const row of currentFileRows) {
            const rowIdx = Number.isInteger(row.index) ? row.index : null;
            if (rowIdx === null) continue;
            if (coveredRowIndices.has(rowIdx)) continue;
            const item = checkedOrder[orderCursor];
            if (!item) break; // checkedOrder 不够 → 交给长度校验
            finalAssignments.push({
              rowIndex: rowIdx,
              merchantId: item.merchantId,
              currency: item.currency
            });
            orderCursor += 1;
          }
          // 按 rowIndex 升序排序（后端按 rowIndex 匹配 globalBlockIndex）
          finalAssignments.sort((a, b) => a.rowIndex - b.rowIndex);
        } else {
          // 非多对一模式：保持 v1.5.1 1:1 行为（rowIndex = 数组下标）
          finalAssignments = checkedOrder.map((item, index) => ({
            rowIndex: index,
            merchantId: item.merchantId,
            currency: item.currency
          }));
        }

        if (finalAssignments.length !== currentFileRows.length) {
          setStatus(`请勾选 ${currentFileRows.length} 个大账号（当前已选 ${finalAssignments.length} 个）`, 'error');
          return;
        }

        selectionBusy = true;
        syncSelectionActionButtons();
        try {
        let result;
        try {
          result = await api.files.completeBigAccountSelection({
            contextId: payload.contextId,
            assignments: finalAssignments
          });
        } catch (error) {
          // IPC 本身抛错：按能否释放本次选择区分未开始与无法确认（见 resolveContinuationIpcRejection）
          result = await resolveContinuationIpcRejection(payload.contextId, error, '选择大账号失败');
        }

        // v3.2.19：重复账单过滤发现重复——关闭选择窗口（不取消大账号选择，确认后续用），弹出重复账单提醒
        if (result.status === 'duplicate-review') {
          selectionBusy = false;
          selectionClosed = true;
          closeModal(overlay, { status: 'submitted', value: result });
          openModal(() => createDuplicateRowsReviewDialog(result));
          return;
        }
        // v3.2.19：未开始生成（任务未获准入、源文件在等待选择期间被移走、配置已修改等）：释放本次大账号选择，只提示原因，
        //   保留上一批的导出与补录入口
        if (isNotStartedImportResult(result)) {
          selectionBusy = false;
          selectionClosed = true;
          closeModal(overlay, { status: 'submitted', value: result });
          Promise.resolve(api.files.cancelBigAccountSelection(payload.contextId)).catch(() => {});
          openModal(() => createNotStartedImportAlert(result));
          return;
        }

        if (result.status === 'error' && !result.manualBalancePromptReady) {
          if (result.errorCode === 'BIG_ACCOUNT_SELECTION_INVALID') {
            setStatus(result.message || '选择大账号失败，请重新设定', 'error');
            return;
          }
          selectionBusy = false;
          selectionClosed = true;
          closeModal(overlay, { status: 'submitted', value: result });
          // v3.2.19：未开始生成（如等待选择期间模板配置已修改）：只提示，保留上一批的导出与补录入口
          if (!isNotStartedImportResult(result)) applyStatementResult(result);
          // v3.2.21：applyStatementResult 已弹窗列出提示与明细的错误不再弹出摘要
          if (!statementErrorDetailsAlerted(result)) openModal(() => createAlertDialog(escapeHtml(result.message || '')));
          return;
        }

        selectionBusy = false;
        selectionClosed = true;
        closeModal(overlay, { status: 'submitted', value: result });
        applyStatementResult(result);
        if (['gap', 'mismatch', 'seed-replace'].includes(result.manualBalancePrompt?.reason)) {
          openModal(() => createManualBalanceSeedDialog(result.manualBalancePrompt));
        }
        } catch (error) {
          setStatus(error?.message || '选择大账号失败，请重试', 'error');
        } finally {
          selectionBusy = false;
          syncSelectionActionButtons();
        }
      });

      registerModal(overlay, { onMount: initializeState });

      overlay.appendChild(dialog);
      return overlay;
    }

    function createBigAccountManagerDialog({ bigAccounts, templateId, templateName, onDone, onCancel }) {
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card big-account-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">维护大账号</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>大账号</th>
                <th>币种</th>
                <th class="manager-action-header"><span class="manager-action-header-label">执行操作</span></th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions split big-account-footer-actions">
          <div class="big-account-footer-left">
            <button class="secondary-btn small" type="button" data-action="add">新增</button>
            <button class="secondary-btn small" type="button" data-action="import-bank-info">导入银行账号信息</button>
          </div>
          <button class="primary-btn small" type="button" data-action="done">完成</button>
        </div>
      `;

      const tbody = dialog.querySelector('tbody');
      const tableWrapper = dialog.querySelector('.table-wrapper');
      const floatingPanel = document.createElement('div');
      floatingPanel.className = 'new-account-currency-dropdown-panel big-account-currency-floating-panel';
      floatingPanel.hidden = true;
      const currencyOptionEntries = getCurrencyOptionEntries();
      const currencySelectOptions = [
        '<option value=""></option>',
        ...currencyOptionEntries.map((currencyOption) => (
          `<option value="${escapeHtml(currencyOption.code)}">${escapeHtml(currencyOption.label)}</option>`
        ))
      ].join('');
      let activeFloatingDropdown = null;

      function cleanupFloatingDropdown() {
        if (activeFloatingDropdown?.button) {
          activeFloatingDropdown.button.classList.remove('is-open');
          activeFloatingDropdown.button.setAttribute('aria-expanded', 'false');
        }

        activeFloatingDropdown = null;
        floatingPanel.hidden = true;
        floatingPanel.replaceChildren();
      }

      function updateCurrencyDropdownLabel(button, currencies) {
        const selectedCurrencies = Array.from(new Set((currencies || []).filter((value) => value)));
        button.textContent = formatBigAccountCurrencySummary(selectedCurrencies) || '\u00A0';
        button.title = getBigAccountCurrencyTitle(selectedCurrencies);
        button.disabled = currencyOptionEntries.length === 0;
      }

      function renderCurrencyDropdownOptions(selectedCurrencies, onChange) {
        floatingPanel.replaceChildren();
        if (!currencyOptionEntries.length) {
          const emptyState = document.createElement('div');
          emptyState.className = 'new-account-currency-option';
          emptyState.innerHTML = '<span class="new-account-currency-option-text">未读取到币种选项</span>';
          floatingPanel.appendChild(emptyState);
          return;
        }

        currencyOptionEntries.forEach((currencyOption) => {
          const option = document.createElement('label');
          option.className = 'new-account-currency-option';

          const text = document.createElement('span');
          text.className = 'new-account-currency-option-text';
          text.textContent = currencyOption.label;

          const checkbox = document.createElement('input');
          checkbox.className = 'new-account-checkbox';
          checkbox.type = 'checkbox';
          checkbox.value = currencyOption.code;
          checkbox.checked = selectedCurrencies.includes(currencyOption.code);
          checkbox.addEventListener('change', () => {
            onChange(
              Array.from(floatingPanel.querySelectorAll('input[type="checkbox"]:checked')).map((selectedCheckbox) => selectedCheckbox.value)
            );
          });

          option.append(text, checkbox);
          floatingPanel.appendChild(option);
        });
      }

      function positionFloatingDropdown(button) {
        const buttonRect = button.getBoundingClientRect();
        const margin = 12;
        const availableWidth = Math.max(220, Math.min(260, window.innerWidth - margin * 2));

        floatingPanel.style.position = 'fixed';
        floatingPanel.style.minWidth = `${Math.max(buttonRect.width, 188)}px`;
        floatingPanel.style.maxWidth = `${availableWidth}px`;
        floatingPanel.style.visibility = 'hidden';
        floatingPanel.hidden = false;

        const panelWidth = floatingPanel.offsetWidth || Math.max(buttonRect.width, 188);
        const panelHeight = floatingPanel.offsetHeight || 216;
        const left = Math.min(
          Math.max(margin, buttonRect.left),
          Math.max(margin, window.innerWidth - panelWidth - margin)
        );
        const top = buttonRect.bottom + 6 + panelHeight > window.innerHeight - margin
          ? Math.max(margin, buttonRect.top - panelHeight - 6)
          : buttonRect.bottom + 6;

        floatingPanel.style.left = `${left}px`;
        floatingPanel.style.top = `${top}px`;
        floatingPanel.style.visibility = 'visible';
      }

      function openFloatingDropdown({ button, selectedCurrencies, onChange }) {
        const sameButton = activeFloatingDropdown?.button === button;
        cleanupFloatingDropdown();

        if (sameButton) {
          return;
        }

        renderCurrencyDropdownOptions(selectedCurrencies, onChange);
        activeFloatingDropdown = { button };
        button.classList.add('is-open');
        button.setAttribute('aria-expanded', 'true');
        positionFloatingDropdown(button);
      }

      function createBigAccountRow(item = {}, initialMode = 'view') {
        const row = document.createElement('tr');
        row.dataset.bigAccountRow = 'true';
        row.dataset.mode = initialMode;
        // v1.5.3 R2：记录账号性质（'client' / 'own'），缺省 'client'；完成按钮收集 nextBigAccounts 时读取
        // view 模式下自有行在大账号前缀显示 [自有]；编辑态不显示（避免写进输入框值）
        const rawNature = typeof item.accountNature === 'string' ? item.accountNature.trim() : '';
        row.dataset.accountNature = rawNature === 'own' ? 'own' : 'client';
        row.innerHTML = `
          <td>
            <input class="mapping-text-input big-account-merchant-input" type="text" spellcheck="false" value="${escapeHtml(item.merchantId || '')}" />
            <span class="big-account-view-text big-account-merchant-view" hidden></span>
          </td>
          <td>
            <div class="big-account-currency-editor">
              <div class="enum-input-shell big-account-currency-input-shell">
                <input class="new-account-input enum-ghost-input big-account-currency-ghost" type="text" tabindex="-1" disabled />
                <input class="new-account-input enum-active-input big-account-currency-input" type="text" spellcheck="false" />
              </div>
              <div class="new-account-currency-dropdown-wrap big-account-currency-dropdown-wrap" hidden>
                <button class="new-account-input new-account-currency-dropdown-btn big-account-currency-dropdown-btn" type="button" aria-expanded="false"></button>
              </div>
              <label class="new-account-checkbox-label big-account-multi-label">
                <input class="new-account-checkbox big-account-multi-checkbox" type="checkbox" />
                <span>多币种</span>
              </label>
            </div>
            <span class="big-account-view-text big-account-currency-view" hidden></span>
          </td>
          <td class="manager-action-cell big-account-action-cell">
            <div class="big-account-row-actions">
              <button class="text-action" type="button" data-action="toggle-complete"></button>
              <button class="text-action danger" type="button" data-action="delete">删除</button>
            </div>
          </td>
        `;

        const merchantInput = row.querySelector('.big-account-merchant-input');
        const merchantView = row.querySelector('.big-account-merchant-view');
        // v1.5.3 R2：自有行 view 态在大账号前加 [自有] 前缀，便于用户区分（不写进输入框值）
        function setMerchantViewText(merchantId) {
          const prefix = row.dataset.accountNature === 'own' ? '[自有] ' : '';
          const textValue = String(merchantId || '');
          merchantView.textContent = prefix + textValue;
          merchantView.title = prefix + textValue;
        }
        const currencyInput = row.querySelector('.big-account-currency-input');
        const currencyGhost = row.querySelector('.big-account-currency-ghost');
        const currencyInputShell = row.querySelector('.big-account-currency-input-shell');
        const dropdownWrap = row.querySelector('.big-account-currency-dropdown-wrap');
        const dropdownButton = row.querySelector('.big-account-currency-dropdown-btn');
        const multiCheckbox = row.querySelector('.big-account-multi-checkbox');
        const currencyEditor = row.querySelector('.big-account-currency-editor');
        const currencyView = row.querySelector('.big-account-currency-view');
        const toggleCompleteBtn = row.querySelector('[data-action="toggle-complete"]');
        let selectedCurrencies = Array.isArray(item.currencies) ? item.currencies.slice() : [];

        function renderCurrencyInputSuggestion() {
          const suggestion = getCurrencySuggestion(currencyInput.value);
          currencyGhost.value = suggestion;
          return suggestion;
        }

        multiCheckbox.checked = Boolean(item.isMultiCurrency);
        if (!multiCheckbox.checked) {
          currencyInput.value = selectedCurrencies[0] || '';
          renderCurrencyInputSuggestion();
        }

        function getRowDraft() {
          return {
            merchantId: merchantInput.value.trim(),
            isMultiCurrency: multiCheckbox.checked,
            currencies: multiCheckbox.checked
              ? Array.from(new Set(selectedCurrencies.filter((value) => value)))
              : [currencyInput.value.trim()].filter((value) => value !== '')
          };
        }

        function validateRowDraft() {
          const draft = getRowDraft();

          if (!draft.merchantId) {
            return '请填写大账号';
          }

          if (!draft.currencies.length) {
            return '请选择币种';
          }

          const knownCurrencyCodes = new Set(getCurrencyOptionEntries().map((entry) => entry.code));
          const invalidCurrency = draft.currencies.find((code) => !knownCurrencyCodes.has(code));
          if (invalidCurrency) {
            return `币种「${invalidCurrency}」不是有效的币种代码`;
          }

          return '';
        }

        function syncCurrencyMode() {
          const isMultiCurrency = multiCheckbox.checked;
          currencyInputShell.hidden = isMultiCurrency;
          dropdownWrap.hidden = !isMultiCurrency;

          if (!isMultiCurrency) {
            if (activeFloatingDropdown?.button === dropdownButton) {
              cleanupFloatingDropdown();
            }
            renderCurrencyInputSuggestion();
            return;
          }

          updateCurrencyDropdownLabel(dropdownButton, selectedCurrencies);
        }

        dropdownButton.addEventListener('click', () => {
          if (dropdownWrap.hidden) {
            return;
          }

          openFloatingDropdown({
            button: dropdownButton,
            selectedCurrencies,
            onChange: (nextSelectedCurrencies) => {
              selectedCurrencies = nextSelectedCurrencies;
              updateCurrencyDropdownLabel(dropdownButton, selectedCurrencies);
            }
          });
        });
        multiCheckbox.addEventListener('change', syncCurrencyMode);
        currencyInput.addEventListener('input', () => {
          renderCurrencyInputSuggestion();
          if (row.dataset.mode === 'view') {
            return;
          }
          currencyView.textContent = currencyInput.value.trim();
          currencyView.title = currencyInput.value.trim();
        });
        currencyInput.addEventListener('keydown', (event) => {
          if (event.key === 'ArrowRight') {
            const suggestion = renderCurrencyInputSuggestion();
            const currentValue = String(currencyInput.value || '');
            if (suggestion && suggestion !== currentValue && suggestion.toUpperCase().startsWith(currentValue.trim().toUpperCase())) {
              currencyInput.value = suggestion;
              renderCurrencyInputSuggestion();
              event.preventDefault();
            }
          }
        });
        merchantInput.addEventListener('input', () => {
          if (row.dataset.mode === 'view') {
            return;
          }

          setMerchantViewText(merchantInput.value.trim());
        });
        toggleCompleteBtn.addEventListener('click', () => {
          if (row.dataset.mode === 'edit') {
            if (!multiCheckbox.checked && currencyInput) {
              currencyInput.value = currencyInput.value.trim().toUpperCase();
              renderCurrencyInputSuggestion();
            }
            const validationMessage = validateRowDraft();

            if (validationMessage) {
              pushAlert(overlay, () => createAlertDialog(validationMessage, {
                onConfirm: null
              }));
              return;
            }

            const draft = getRowDraft();
            setMerchantViewText(draft.merchantId);
            currencyView.textContent = formatBigAccountCurrencySummary(draft.currencies);
            currencyView.title = getBigAccountCurrencyTitle(draft.currencies);
            merchantInput.hidden = true;
            currencyEditor.hidden = true;
            merchantView.hidden = false;
            currencyView.hidden = false;
            row.dataset.mode = 'view';
            toggleCompleteBtn.textContent = '修改';
            if (activeFloatingDropdown?.button === dropdownButton) {
              cleanupFloatingDropdown();
            }
            return;
          }

          row.dataset.mode = 'edit';
          merchantInput.hidden = false;
          currencyEditor.hidden = false;
          merchantView.hidden = true;
          currencyView.hidden = true;
          toggleCompleteBtn.textContent = '完成';
          syncCurrencyMode();
        });
        row.querySelector('[data-action="delete"]').addEventListener('click', () => {
          if (activeFloatingDropdown?.button === dropdownButton) {
            cleanupFloatingDropdown();
          }
          row.remove();
        });

        syncCurrencyMode();

        if (initialMode === 'view') {
          const initialDraft = getRowDraft();
          setMerchantViewText(initialDraft.merchantId);
          currencyView.textContent = formatBigAccountCurrencySummary(initialDraft.currencies);
          currencyView.title = getBigAccountCurrencyTitle(initialDraft.currencies);
          merchantInput.hidden = true;
          currencyEditor.hidden = true;
          merchantView.hidden = false;
          currencyView.hidden = false;
          toggleCompleteBtn.textContent = '修改';
        } else {
          merchantInput.hidden = false;
          currencyEditor.hidden = false;
          merchantView.hidden = true;
          currencyView.hidden = true;
          toggleCompleteBtn.textContent = '完成';
        }

        return row;
      }

      const initialBigAccounts = bigAccounts.length
        ? bigAccounts
        : [{ merchantId: '', currencies: [], isMultiCurrency: false }];
      initialBigAccounts.forEach((item) => {
        tbody.appendChild(createBigAccountRow(item, bigAccounts.length ? 'view' : 'edit'));
      });

      const handleKeydown = (event) => {
        if (event.key === 'Escape' && !floatingPanel.hidden) {
          cleanupFloatingDropdown();
        }
      };

      registerModal(overlay, {
        onMount: () => document.addEventListener('keydown', handleKeydown),
        onDispose: () => { document.removeEventListener('keydown', handleKeydown); cleanupFloatingDropdown(); }
      });
      overlay.addEventListener('mousedown', (event) => {
        if (
          activeFloatingDropdown &&
          !floatingPanel.contains(event.target) &&
          !activeFloatingDropdown.button.contains(event.target)
        ) {
          cleanupFloatingDropdown();
        }
      });
      tableWrapper.addEventListener('scroll', cleanupFloatingDropdown);

      function cleanupAndCancel() {
        cleanupFloatingDropdown();
        document.removeEventListener('keydown', handleKeydown);
        onCancel();
      }

      dialog.querySelector('.icon-close').addEventListener('click', cleanupAndCancel);
      dialog.querySelector('[data-action="add"]').addEventListener('click', () => {
        cleanupFloatingDropdown();
        tbody.appendChild(createBigAccountRow({}, 'edit'));
      });
      dialog.querySelector('[data-action="import-bank-info"]').addEventListener('click', async () => {
        cleanupFloatingDropdown();
        if (!templateId) {
          setStatus('请先选择模板', 'error');
          return;
        }
        const result = await api.bigAccount.importBankInfo(templateId);
        if (result.status === 'cancelled') return;
        if (result.status === 'error') {
          setStatus(result.message, 'error');
          return;
        }
        // v1.5.3 R2：客资 + 自有账号统一进 tbody（行带 accountNature 区分），由 saveMappings 统一写回
        tbody.innerHTML = '';
        const clientAccounts = result.clientAccounts || [];
        const ownAccounts = result.ownAccounts || [];
        // v1.5.3 R2 round 5 (Codex Finding 8)：dedupe by (merchantId, currency)
        // 脏 Excel 可能在 client + own 同时含同 merchantId+currency；直接 concat → saveMappings 撞 UNIQUE 约束 (template_id, merchant_id, currency) → 整个 save 报错
        // 冲突规则：保留 client（与 PRD §3.1 一致：自有账户仅在 R1 月度余额放行；UI 默认按 client 行为对齐）；丢弃的 own 行打 warn 让用户感知
        const mergedAccounts = [];
        const seenByPair = new Set();
        const droppedOwnPairs = [];
        clientAccounts.forEach((item) => {
          const merchantId = String(item.merchantId || '').trim();
          const currencies = Array.isArray(item.currencies) ? item.currencies : [];
          mergedAccounts.push({ ...item, accountNature: 'client' });
          currencies.forEach((c) => {
            const key = `${merchantId}::${String(c || '').trim()}`;
            seenByPair.add(key);
          });
        });
        ownAccounts.forEach((item) => {
          const merchantId = String(item.merchantId || '').trim();
          const currencies = Array.isArray(item.currencies) ? item.currencies : [];
          // 整体冲突 = own 行的所有 currency 都已被 client 占用 → 丢弃
          // 部分冲突 = 混合（部分 currency 被占用，部分未占用）→ 仅保留未占用的 currency；如剩 0 则丢弃
          const remainingCurrencies = currencies.filter((c) => !seenByPair.has(`${merchantId}::${String(c || '').trim()}`));
          if (remainingCurrencies.length === 0) {
            droppedOwnPairs.push(`${merchantId}（${currencies.join('/')}）`);
            return;
          }
          if (remainingCurrencies.length < currencies.length) {
            const droppedCurrencies = currencies.filter((c) => seenByPair.has(`${merchantId}::${String(c || '').trim()}`));
            droppedOwnPairs.push(`${merchantId}（${droppedCurrencies.join('/')}, 部分冲突）`);
          }
          mergedAccounts.push({
            ...item,
            currencies: remainingCurrencies,
            isMultiCurrency: remainingCurrencies.length > 1,
            accountNature: 'own'
          });
          remainingCurrencies.forEach((c) => seenByPair.add(`${merchantId}::${String(c || '').trim()}`));
        });
        // v1.5.3 R2 round 6 self-review (C1)：dedupe 丢弃的 own 升级为状态栏 warning（含具体丢失明细），
        // 避免 console.warn 静默 — 让用户在保存前能感知并修正 Excel 源
        if (droppedOwnPairs.length > 0) {
          console.warn(`[v1.5.3] import-bank-info dedupe: 自有账号与客资重复，已保留客资，丢弃 own 项: ${droppedOwnPairs.join('; ')}`);
        }
        if (mergedAccounts.length === 0) {
          tbody.appendChild(createBigAccountRow({}, 'edit'));
        } else {
          mergedAccounts.forEach((item) => {
            tbody.appendChild(createBigAccountRow(item, 'view'));
          });
        }
        if (droppedOwnPairs.length > 0) {
          // 状态栏告警：保留 import-bank-info 的 success message + 追加 dedupe 提示
          // 用户在 DevTools / 状态栏都能感知（控制台不行就靠 toast）
          setStatus(
            `${result.message}；⚠ 检测到 ${droppedOwnPairs.length} 个自有账号与客资重复，已保留客资并丢弃 own：${droppedOwnPairs.join('；')}。请核对 Excel 源数据是否分类正确`,
            'error'
          );
        } else {
          setStatus(result.message, 'success');
        }
      });
      dialog.querySelector('[data-action="done"]').addEventListener('click', () => {
        const rows = Array.from(tbody.querySelectorAll('tr[data-big-account-row]'));

        if (rows.some((row) => row.dataset.mode === 'edit')) {
          setStatus('请先完成或删除当前编辑行', 'error');
          return;
        }

        const nextBigAccounts = rows.map((row) => {
          const merchantId = row.querySelector('.big-account-merchant-input').value.trim();
          const isMultiCurrency = row.querySelector('.big-account-multi-checkbox').checked;
          const currencies = isMultiCurrency
            ? Array.from(new Set(row.querySelector('.big-account-currency-view').title.split('、').filter((value) => value)))
            : [row.querySelector('.big-account-currency-input').value.trim()].filter((value) => value !== '');

          return {
            merchantId,
            currencies,
            isMultiCurrency,
            // v1.5.3 R2：从 row.dataset 读取账号性质（import-bank-info / initialBigAccounts 回显时已设置）
            accountNature: row.dataset.accountNature === 'own' ? 'own' : 'client'
          };
        }).filter((item) => item.merchantId !== '' && item.currencies.length > 0);

        cleanupFloatingDropdown();
        document.removeEventListener('keydown', handleKeydown);
        onDone(nextBigAccounts);
      });

      overlay.appendChild(dialog);
      overlay.appendChild(floatingPanel);
      return overlay;
    }

    // 打开模板的映射关系管理：读取映射后替换 replaceTarget（及其上层）；anchor 为发起请求的弹窗，
    // 请求返回时 anchor 已不在栈顶或 replaceTarget 已关闭（或 isCurrent 判定过期）则放弃显示。
    async function openTemplateMappingEditor({ templateId, replaceTarget, anchor = replaceTarget, isCurrent = () => true }) {
      const result = await api.templates.getMappings(templateId);
      if (!anchor?.isOpen() || !anchor.isTop() || !replaceTarget?.isOpen() || !isCurrent()) return { status: 'stale' };
      if (result.status !== 'success') {
        setStatus(result.message, 'error', { errorReportReady: Boolean(result.errorReportReady) });
        pushModal(anchor, () => createAlertDialog(result.message));
        return result;
      }
      replaceModal(replaceTarget, () => createMappingDialog(result));
      return result;
    }

    function headerChipsHtml(values, className, sign) {
      return values.length
        ? `<div class="template-import-diff">${values.map((value) => `<span class="${className}">${sign} ${escapeHtml(value)}</span>`).join('')}</div>`
        : '<span class="template-header-update-none">无</span>';
    }

    // 模板管理【更新】：选择文件 → 字段变更弹窗（叠在模板管理上）；取消选择文件不弹窗。保存映射后的列名改正提示（v3.2.38）也走这里。
    //   isCurrent：等待选文件期间又点了别的入口时，放弃这次结果
    async function runTemplateHeaderUpdate(manager, { templateId, channelId = null, isCurrent = () => true }) {
      const { setStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      let result;
      try {
        result = await api.templates.previewHeaderUpdate(templateId);
      } catch (error) {
        result = { status: 'error', message: error.message || '读取模板文件失败' };
      }
      if (!manager.isOpen() || !manager.isTop() || !isCurrent()) return;
      if (!result || result.status === 'cancelled') return;
      const ctx = { managerHandle: manager, templateId, expandChannelId: channelId };
      if (result.status !== 'success') {
        setStatus(result.message, 'error', { errorReportReady: Boolean(result.errorReportReady) });
        pushModal(manager, () => createTemplateHeaderUpdateResultDialog(result, ctx));
        return;
      }
      pushModal(manager, () => createTemplateHeaderUpdateDialog(result, ctx));
    }

    // v3.2.38：勾选「原始账单为CP932 编码」并保存后，模板的列名还是乱码时的提示（叠在模板管理上）。
    //   doubtfulHeaders 有值时列名只是可能是乱码（Ҳ、±），也可能本来就是这样，列出来由用户判断
    function createHeaderEncodingFixPromptDialog(manager, { templateId, templateName, channelId = null, doubtfulHeaders = [] }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card alert-card template-header-update-result-card';
      dialog.innerHTML = `
        <div class="alert-body">
          <div class="alert-message">
            <div data-role="message">${doubtfulHeaders.length
    ? `模板「${escapeHtml(templateName)}」的列名${doubtfulHeaders.map((header) => `「${escapeHtml(header)}」`).join('')}可能是乱码`
    : `模板「${escapeHtml(templateName)}」的列名还是乱码，改正后才能导入账单`}</div>
            <div class="template-header-update-result-label">${doubtfulHeaders.length ? '账单里的列名本来就是这样的，不用处理。是乱码的，' : ''}请选一份该银行的原始 csv 账单。软件会按列的位置对出正确的列名，确认后映射、过滤规则等一起改好，不用重新配置。也可以稍后在模板管理点【更新】处理。</div>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="select-file">选择原始账单</button>
          <button class="secondary-btn small" type="button" data-action="later">稍后处理</button>
        </div>
      `;
      dialog.querySelector('[data-action="later"]').addEventListener('click', () => closeModal(overlay));
      dialog.querySelector('[data-action="select-file"]').addEventListener('click', () => {
        if (closeModal(overlay).status === 'closed') runTemplateHeaderUpdate(manager, { templateId, channelId });
      });
      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.38：列名改正（乱码列名 → 正确列名）的各行，代替新增 / 删除字段与字段顺序
    function headerRenameRowsHtml(renames) {
      return `
          <div class="template-header-update-row" data-role="renames">
            <span class="template-header-update-label">列名改正（${renames.length}）</span>
            <table class="template-header-rename-table">
              <thead><tr><th>列</th><th>原来的列名</th><th>改正后</th></tr></thead>
              <tbody>${renames.map(({ from, to, column }) => `<tr><td>${escapeHtml(column)}</td><td>${escapeHtml(from)}</td><td>${escapeHtml(to)}</td></tr>`).join('')}</tbody>
            </table>
          </div>`;
    }

    // v3.2.18 模板管理【更新】：展示新旧模板的字段变更（分组汇总），确认后只替换表头，映射关系保留。
    // v3.2.38：preview.encodingFix 有值时是改正乱码列名，确认后引用这些列名的映射、规则一起改
    // ctx：{ managerHandle, templateId, expandChannelId }
    function createTemplateHeaderUpdateDialog(preview, ctx) {
      const { setStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card template-header-update-card';
      const diff = preview.diff || {};
      const added = Array.isArray(diff.added) ? diff.added : [];
      const removed = Array.isArray(diff.removed) ? diff.removed : [];
      const affected = Array.isArray(preview.affectedMappings) ? preview.affectedMappings : [];
      const identical = Boolean(diff.identical);
      const encodingFix = preview.encodingFix || null;
      const fixNotes = encodingFix && Array.isArray(encodingFix.notes) ? encodingFix.notes : [];
      const affectedHtml = affected.length
        ? `<ul class="template-header-update-mappings">${affected.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
          <div class="template-header-update-note notice-box" data-tone="warning">更新后这些映射原样保留，请点击【修改映射关系】改为新的字段；修改前用该模板生成账单会提示映射字段不存在。</div>`
        : '<span class="template-header-update-none">无</span>';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${encodingFix
    ? `列名改正${titleTipsHtml('这个模板的列名是按乱码保存的，这里按列的位置对出正确的列名。确认后，模板列名和引用它们的映射、过滤规则、拆分规则、特征值等一起改，其余设置不变。')}`
    : `字段变更${titleTipsHtml('更新只替换模板字段，映射关系、大账号、字段筛选与拆分规则均保留。')}`}</div>
          <button class="icon-close" type="button" data-action="close" title="关闭" aria-label="关闭">×</button>
        </div>
        <div class="template-header-update-body">
          <div class="template-header-update-source">模板「${escapeHtml(preview.templateName || '')}」← 文件「${escapeHtml(preview.sourceFileName || '')}」</div>
          ${identical ? '<div class="template-header-update-identical notice-box">所选文件的表头与当前模板一致，字段无变化。</div>' : ''}
          ${preview.encodingFixMissingNote ? `<div class="template-header-update-note notice-box" data-tone="warning" data-role="encoding-fix-missing">${escapeHtml(preview.encodingFixMissingNote)}</div>` : ''}
          ${encodingFix ? headerRenameRowsHtml(encodingFix.renames) : `<div class="template-header-update-row" data-role="added">
            <span class="template-header-update-label">新增字段（${added.length}）</span>
            ${headerChipsHtml(added, 'is-added', '+')}
          </div>
          <div class="template-header-update-row" data-role="removed">
            <span class="template-header-update-label">删除字段（${removed.length}）</span>
            ${headerChipsHtml(removed, 'is-removed', '−')}
          </div>
          <div class="template-header-update-row" data-role="order">
            <span class="template-header-update-label">字段顺序</span>
            <span>${diff.orderChanged ? '有调整' : '无变化'}</span>
          </div>`}
          <div class="template-header-update-row" data-role="affected">
            <span class="template-header-update-label">${encodingFix ? '仍要改选的映射' : '受影响的映射'}（${affected.length}）</span>
            <div class="template-header-update-affected">${affectedHtml}</div>
          </div>
          ${encodingFix ? `<div class="template-header-update-row" data-role="fix-notes">
            <span class="template-header-update-label">需要核对（${fixNotes.length}）</span>
            ${fixNotes.length
    ? `<ul class="template-header-update-mappings">${fixNotes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul>`
    : '<span class="template-header-update-none">无</span>'}
          </div>` : ''}
          ${preview.variableHeaderNote ? `<div class="template-header-update-note notice-box" data-tone="warning" data-role="variable-header-note">${escapeHtml(preview.variableHeaderNote)}</div>` : ''}
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="submit"${identical ? ' disabled' : ''}>${encodingFix ? '改正列名' : '更新模板'}</button>
          <button class="secondary-btn small" type="button" data-action="back">返回</button>
        </div>
      `;
      const writeScope = createDialogWriteScope(overlay, dialog);
      const goBack = () => closeModal(overlay);
      dialog.querySelector('[data-action="close"]').addEventListener('click', goBack);
      dialog.querySelector('[data-action="back"]').addEventListener('click', goBack);
      dialog.querySelector('[data-action="submit"]').addEventListener('click', async () => {
        if (identical) return;
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = await api.templates.updateHeaders({
            templateId: preview.templateId,
            expectedHeaders: preview.expectedHeaders,
            headers: preview.headers,
            sourceFileName: preview.sourceFileName,
            ...(encodingFix ? { encodingFix: true } : {})
          });
          setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
            errorReportReady: Boolean(result.errorReportReady)
          });
        } catch (error) {
          result = { status: 'error', message: error.message || '模板更新失败' };
          setStatus(result.message, 'error');
        }
        // 更新已成功时，列表刷新失败不改变「已更新」的结果（失效映射与【修改映射关系】入口保留），只单独提示。
        if (result.status === 'success') {
          try {
            await refreshTemplates();
          } catch (_error) {
            result = { ...result, refreshFailed: true };
          }
        }
        writeScope.finish(handle);
        if (!writeScope.isCurrent(handle)) return;
        replaceModal(handle, () => createTemplateHeaderUpdateResultDialog(result, ctx));
      });
      overlay.appendChild(dialog);
      return overlay;
    }

    // 【更新】结果：成功时可直接【修改映射关系】，失败只有【返回】；返回均回到刷新后的模板管理。
    function createTemplateHeaderUpdateResultDialog(result, ctx) {
      const { setStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      const succeeded = result?.status === 'success';
      const staleMappings = succeeded && Array.isArray(result.staleMappings) ? result.staleMappings : [];
      const fixNotes = succeeded && Array.isArray(result.encodingFixNotes) ? result.encodingFixNotes : [];
      // 失败或成功后列表刷新失败时，返回前需重新读取模板列表。
      const needsRefresh = !succeeded || Boolean(result?.refreshFailed);
      dialog.className = 'modal-card alert-card template-header-update-result-card';
      dialog.innerHTML = `
        <div class="alert-body">
          <div class="alert-message">
            <div data-role="message">${escapeHtml(result?.message || (succeeded ? '模板已更新' : '模板更新失败'))}</div>
            ${succeeded && result.refreshFailed ? '<div class="template-header-update-result-label" data-role="refresh-failed">模板列表刷新失败，返回时会重新读取。</div>' : ''}
            ${staleMappings.length ? `<div class="template-header-update-result-label">引用已删除字段的映射（${staleMappings.length}）：</div>
              <ul class="template-header-update-mappings">${staleMappings.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : ''}
            ${fixNotes.length ? `<div class="template-header-update-result-label">需要核对（${fixNotes.length}）：</div>
              <ul class="template-header-update-mappings" data-role="fix-notes">${fixNotes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul>` : ''}
            ${succeeded && result.variableHeaderNote ? `<div class="template-header-update-result-label" data-role="variable-header-note">${escapeHtml(result.variableHeaderNote)}</div>` : ''}
          </div>
        </div>
        <div class="dialog-actions right">
          ${succeeded ? '<button class="primary-btn small" type="button" data-action="edit-mappings">修改映射关系</button>' : ''}
          <button class="secondary-btn small" type="button" data-action="back">返回</button>
        </div>
      `;
      // opening 只防重复点击；不能拦截关闭，否则读取映射后替换模板管理（含本弹窗）会被拦下。
      let opening = false;
      dialog.querySelector('[data-action="back"]').addEventListener('click', async () => {
        const self = modalBridge.host.getHandle(overlay);
        if (opening || !self?.isTop()) return;
        // 失败时（如确认期间模板被删除或修改）模板列表可能已过期，先重新读取再返回；成功时提交后已刷新。
        if (needsRefresh) {
          opening = true;
          let refreshError = null;
          try {
            await refreshTemplates();
          } catch (error) {
            refreshError = error;
          } finally {
            opening = false;
          }
          // 迟到的结果（本弹窗已关闭或不在栈顶）不再反馈，也不替换新弹窗。
          if (!self.isOpen() || !self.isTop()) return;
          if (refreshError) setStatus(refreshError.message || '刷新模板列表失败', 'error');
        }
        const manager = ctx?.managerHandle;
        if (manager?.isOpen()) {
          replaceModal(manager, () => createTemplateManagerDialog({ expandChannelId: ctx.expandChannelId || null }));
        } else {
          closeModal(overlay);
        }
      });
      dialog.querySelector('[data-action="edit-mappings"]')?.addEventListener('click', async () => {
        const self = modalBridge.host.getHandle(overlay);
        const manager = ctx?.managerHandle;
        if (opening || !self?.isTop() || !manager?.isOpen()) return;
        opening = true;
        try {
          await openTemplateMappingEditor({ templateId: ctx.templateId, replaceTarget: manager, anchor: self });
        } catch (error) {
          if (self.isOpen() && self.isTop()) setStatus(error.message || '读取映射关系失败', 'error');
        } finally {
          opening = false;
        }
      });
      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.24：模板类型标签；v3.2.27：新增「明细+余额账单」（模板管理与导出模板配置共用）
    const TEMPLATE_TYPE_LABELS = Object.freeze({ detail: '明细账单', balance: '余额账单', 'detail-balance': '明细+余额账单' });
    function resolveTemplateTypeValue(template) {
      return Object.prototype.hasOwnProperty.call(TEMPLATE_TYPE_LABELS, template && template.templateType)
        ? template.templateType
        : 'detail';
    }

    // v3.2.15（§4.3）：渠道（含空渠道；渠道列表里没有、但有模板指向的渠道补在后面）与各自的子模板（按 id 排序），以及普通模板。
    //   模板管理与导出模板配置（v3.2.28）共用。
    function groupTemplatesByChannel() {
      const allTemplates = services.getTemplates();
      const childrenByChannel = new Map();
      allTemplates.forEach((t) => {
        if (!t.channelId) return;
        if (!childrenByChannel.has(t.channelId)) childrenByChannel.set(t.channelId, []);
        childrenByChannel.get(t.channelId).push(t);
      });
      const channels = services.getStatementChannels();
      const knownChannelIds = new Set(channels.map((channel) => channel.id));
      childrenByChannel.forEach((children, channelId) => {
        if (!knownChannelIds.has(channelId)) {
          channels.push({ id: channelId, name: children[0].channelName || '', templateCount: children.length });
        }
      });
      return {
        channelGroups: channels.map((channel) => ({
          channel,
          children: (childrenByChannel.get(channel.id) || []).slice().sort((left, right) => left.id - right.id)
        })),
        normalTemplates: allTemplates.filter((t) => !t.channelId)
      };
    }

    function renderTemplateTableRows(tableBody, { expandChannelId = null } = {}) {
      let mappingRequest = 0;
      let headerUpdating = false;
      tableBody.innerHTML = '';

      if (!services.getTemplates().length && !services.getStatementChannels().length) {
        const emptyRow = document.createElement('tr');
        emptyRow.innerHTML = `
          <td class="empty-cell">暂无模板</td>
          <td class="empty-cell">-</td>
          <td class="empty-cell">-</td>
        `;
        tableBody.appendChild(emptyRow);
        return;
      }

      function createTemplateRow(template, options = {}) {
        const { isChild = false } = options;
        // v3.2.24：「大账号」列改为「模板类型」（明细账单 / 余额账单）；大账号在【修改】→【维护大账号】【映射管理】中查看
        // v3.2.27：新增「明细+余额账单」
        const templateTypeValue = resolveTemplateTypeValue(template);
        const templateTypeLabel = TEMPLATE_TYPE_LABELS[templateTypeValue];
        const row = document.createElement('tr');
        if (isChild) {
          row.className = 'template-child-row';
        }
        const namePrefix = isChild ? '<span class="child-indent">\u00A0\u00A0└ </span>' : '';
        row.innerHTML = `
          <td>${namePrefix}${escapeHtml(template.displayName || template.name)}</td>
          <td class="manager-template-type-cell" data-template-type="${templateTypeValue}">${templateTypeLabel}</td>
          <td class="manager-action-cell">
            <div class="manager-row-actions template-manager-row-actions">
              <span class="manager-row-lead-actions">
                <button class="text-action" type="button" data-action="manage">修改</button>
                <button class="text-action" type="button" data-action="update-headers" title="选择新的模板文件更新字段，映射关系保留">更新</button>
              </span>
              <button class="text-action" type="button" data-action="rename">重命名</button>
              <button class="text-action danger" type="button" data-action="delete">删除</button>
            </div>
          </td>
        `;

        row.querySelector('[data-action="manage"]').addEventListener('click', async () => {
          const handle = modalBridge.host.getHandle(tableBody.closest('.modal-overlay'));
          if (!handle?.isTop()) return;
          const request = ++mappingRequest;
          await openTemplateMappingEditor({
            templateId: template.id,
            replaceTarget: handle,
            isCurrent: () => request === mappingRequest
          });
        });
        // v3.2.18【更新】：选择新模板文件 → 字段变更弹窗（叠在模板管理上）；取消选择文件不弹窗。
        row.querySelector('[data-action="update-headers"]').addEventListener('click', async () => {
          const manager = modalBridge.host.getHandle(tableBody.closest('.modal-overlay'));
          if (!manager?.isTop() || headerUpdating) return;
          headerUpdating = true;
          const request = ++mappingRequest;
          try {
            await runTemplateHeaderUpdate(manager, {
              templateId: template.id, channelId: template.channelId || null, isCurrent: () => request === mappingRequest
            });
          } finally {
            headerUpdating = false;
          }
        });
        row.querySelector('[data-action="rename"]').addEventListener('click', () => {
          openModal(() => createTemplateRenameDialog(template));
        });
        row.querySelector('[data-action="delete"]').addEventListener('click', () => {
          const manager = modalBridge.host.getHandle(tableBody.closest('.modal-overlay'));
          if (!manager?.isTop()) return;
          pushModal(manager, () => {
            let writeScope;
            const confirmation = createConfirmDialog({
              message: '确认删除', confirmText: '确认删除', cancelText: '否',
              onConfirm: async () => {
                const handle = writeScope.begin();
                if (!handle) return;
                let succeeded = false;
                try {
                  await api.templates.deleteTemplate(template.id);
                  await refreshTemplates();
                  succeeded = true;
                } catch (error) {
                  pushAlert(confirmation, () => createAlertDialog(error.message || '删除模板失败'));
                } finally { writeScope.finish(handle); }
                if (!succeeded || !writeScope.isCurrent(handle)) return;
                const closed = closeModal(handle, { status: 'submitted' });
                if (closed.status === 'closed' && manager.isTop()) {
                  replaceModal(manager, () => createTemplateManagerDialog({ expandChannelId: template.channelId || null }));
                }
              }
            });
            writeScope = createDialogWriteScope(confirmation, confirmation);
            return confirmation;
          });
        });

        return row;
      }

      // v3.2.15（§4.3）：渠道行沿用原主模板行的展开/折叠样式，子模板在折叠栏中；普通模板在后。
      async function runChannelWrite(manager, action) {
        let result;
        try {
          result = await action();
          if (result.status === 'cancelled') return result;
          setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
            errorReportReady: Boolean(result.errorReportReady)
          });
          if (result.status === 'success') {
            await refreshTemplates();
          } else if (manager.isOpen() && manager.isTop()) {
            pushAlert(tableBody.closest('.modal-overlay'), () => createAlertDialog(result.message));
          }
        } catch (error) {
          result = { status: 'error', message: error.message || '操作失败' };
          setStatus(result.message, 'error');
          if (manager.isOpen() && manager.isTop()) {
            pushAlert(tableBody.closest('.modal-overlay'), () => createAlertDialog(result.message));
          }
        }
        return result;
      }

      function createChannelRow(channel, children) {
        const row = document.createElement('tr');
        row.className = 'template-channel-row';
        row.dataset.channelId = String(channel.id);
        row.innerHTML = `
          <td>${escapeHtml(channel.displayName || channel.name)}</td>
          <td class="manager-template-type-cell"></td>
          <td class="manager-action-cell">
            <div class="manager-row-actions template-manager-row-actions">
              <span class="manager-row-lead-actions">
                <button class="text-action" type="button" data-action="import-child">导入子模板</button>
              </span>
              <button class="text-action" type="button" data-action="rename">重命名</button>
              <button class="text-action danger" type="button" data-action="delete">删除</button>
            </div>
          </td>
        `;
        let importing = false;
        row.querySelector('[data-action="import-child"]').addEventListener('click', async () => {
          const manager = modalBridge.host.getHandle(tableBody.closest('.modal-overlay'));
          if (!manager?.isTop() || importing) return;
          importing = true;
          try {
            const result = await runChannelWrite(manager, () => api.templates.importChild(channel.id));
            if (result.status === 'success' && manager.isOpen() && manager.isTop()) {
              replaceModal(manager, () => createTemplateManagerDialog({ expandChannelId: channel.id }));
            }
          } finally {
            importing = false;
          }
        });
        row.querySelector('[data-action="rename"]').addEventListener('click', () => {
          openModal(() => createChannelRenameDialog(channel));
        });
        row.querySelector('[data-action="delete"]').addEventListener('click', () => {
          const manager = modalBridge.host.getHandle(tableBody.closest('.modal-overlay'));
          if (!manager?.isTop()) return;
          pushModal(manager, () => {
            let writeScope;
            const confirmation = createConfirmDialog({
              message: `确认删除渠道「${channel.name}」？删除后渠道下的 ${children.length} 个子模板恢复为普通模板，子模板及其映射不会删除，渠道的账户映射会复制给每个子模板。`
                + (channel.sharedLocations?.length
                  ? (children.length === 1
                    ? `渠道共用的地区（${channel.sharedLocations.join('、')}）在子模板「${children[0].name}」的名称是「银行渠道名-地区」时随它保留，否则须重新勾选。`
                    : `渠道共用的地区（${channel.sharedLocations.join('、')}）不会保留，这些地区的账单须重新勾选「不同地区共用该模板」后再制作。`) : ''),
              confirmText: '确认删除', cancelText: '否',
              onConfirm: async () => {
                const handle = writeScope.begin();
                if (!handle) return;
                let result;
                try {
                  result = await api.statementChannels.delete(channel.id);
                  setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
                    errorReportReady: Boolean(result.errorReportReady)
                  });
                  if (result.status === 'success') await refreshTemplates();
                } catch (error) {
                  result = { status: 'error', message: error.message || '删除渠道失败' };
                  setStatus(result.message, 'error');
                } finally { writeScope.finish(handle); }
                if (!writeScope.isCurrent(handle)) return;
                if (result.status !== 'success') {
                  pushAlert(confirmation, () => createAlertDialog(result.message));
                  return;
                }
                const closed = closeModal(handle, { status: 'submitted' });
                if (closed.status === 'closed' && manager.isTop()) replaceModal(manager, () => createTemplateManagerDialog());
              }
            });
            writeScope = createDialogWriteScope(confirmation, confirmation);
            return confirmation;
          });
        });
        return row;
      }

      const { channelGroups, normalTemplates } = groupTemplatesByChannel();

      channelGroups.forEach(({ channel, children }) => {
        const channelRow = createChannelRow(channel, children);
        const nameCell = channelRow.querySelector('td');
        const toggleBtn = document.createElement('span');
        toggleBtn.className = 'template-toggle-btn';
        toggleBtn.style.cursor = 'pointer';
        nameCell.insertBefore(toggleBtn, nameCell.firstChild);
        tableBody.appendChild(channelRow);

        if (children.length > 0) {
          const childRows = children.map((child) => createTemplateRow(child, { isChild: true }));
          let expanded = Number(expandChannelId) === Number(channel.id);
          const applyExpanded = () => {
            toggleBtn.textContent = expanded ? '▼ ' : '▶ ';
            childRows.forEach((cr) => {
              cr.style.display = expanded ? '' : 'none';
            });
          };
          toggleBtn.addEventListener('click', () => {
            expanded = !expanded;
            applyExpanded();
          });
          childRows.forEach((cr) => tableBody.appendChild(cr));
          applyExpanded();
        } else {
          toggleBtn.textContent = '▶ ';
          toggleBtn.style.opacity = '0.3';
        }
      });

      // 渲染普通模板
      normalTemplates.forEach((template) => {
        tableBody.appendChild(createTemplateRow(template));
      });
    }

    // v3.2.28（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §4.3、D6）：
    //   模板管理【导出模板配置】先选导出范围。渠道行勾选整个渠道（部分子模板勾选时为半选），子模板、普通模板可单独勾选，
    //   表头勾选框全选；默认全选、渠道收起，没有勾选时【导出】不可用。取消保存窗口时保留本窗口，导出成功后关闭。
    //   提交 { templateIds：勾选的模板, channelIds：整组勾选的渠道（含空渠道） }，主进程导出所选模板及其所属渠道。
    function createTemplateBundleExportDialog() {
      const { setStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card template-bundle-export-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">导出模板配置</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper">
          <table class="data-table template-bundle-export-table">
            <thead>
              <tr>
                <th class="template-bundle-export-check-cell"><input type="checkbox" class="new-account-checkbox" data-role="select-all" aria-label="全选" /></th>
                <th>渠道 / 模板名称</th>
                <th>模板类型</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="confirm-export">导出</button>
          <button class="secondary-btn small" type="button" data-action="cancel-export">取消</button>
        </div>
      `;
      const tableBody = dialog.querySelector('tbody');
      const selectAll = dialog.querySelector('[data-role="select-all"]');
      const exportBtn = dialog.querySelector('[data-action="confirm-export"]');
      // 每个渠道：{ id, checkbox, children: [子模板勾选框] }；普通模板勾选框另列
      const channelEntries = [];
      const normalCheckboxes = [];

      const createCheckbox = (role, id, name) => {
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'new-account-checkbox';
        checkbox.dataset.role = role;
        checkbox.dataset.id = String(id);
        checkbox.checked = true;
        checkbox.setAttribute('aria-label', name);
        return checkbox;
      };
      const createRow = ({ className = '', checkbox, nameHtml, typeLabel = '' }) => {
        const row = document.createElement('tr');
        if (className) row.className = className;
        row.innerHTML = `
          <td class="template-bundle-export-check-cell"></td>
          <td class="template-bundle-export-name-cell">${nameHtml}</td>
          <td class="manager-template-type-cell">${escapeHtml(typeLabel)}</td>
        `;
        row.querySelector('td').appendChild(checkbox);
        tableBody.appendChild(row);
        return row;
      };

      const { channelGroups, normalTemplates } = groupTemplatesByChannel();
      channelGroups.forEach(({ channel, children }) => {
        const checkbox = createCheckbox('channel', channel.id, channel.name);
        // 有子模板的渠道用原生按钮展开 / 收起（代码审查第 4 轮 P2：只用键盘时也能 Tab 到箭头、按 Enter 或空格展开，再选单个子模板）；
        //   空渠道没有可展开的内容，箭头只作占位
        const row = createRow({
          className: 'template-channel-row',
          checkbox,
          nameHtml: children.length
            ? `<button type="button" class="template-toggle-btn template-bundle-export-toggle" aria-expanded="false"></button>${escapeHtml(channel.displayName || channel.name)}`
            : `<span class="template-toggle-btn"></span>${escapeHtml(channel.displayName || channel.name)}`
        });
        const toggleBtn = row.querySelector('.template-toggle-btn');
        const childCheckboxes = children.map((child) => {
          const childCheckbox = createCheckbox('template', child.id, child.name);
          const childRow = createRow({
            className: 'template-child-row',
            checkbox: childCheckbox,
            nameHtml: `<span class="child-indent">  └ </span>${escapeHtml(child.name)}`,
            typeLabel: TEMPLATE_TYPE_LABELS[resolveTemplateTypeValue(child)]
          });
          childRow.style.display = 'none';
          return { checkbox: childCheckbox, row: childRow };
        });
        if (childCheckboxes.length) {
          let expanded = false;
          const applyExpanded = () => {
            toggleBtn.textContent = expanded ? '▼ ' : '▶ ';
            toggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            toggleBtn.setAttribute('aria-label', `${expanded ? '收起' : '展开'}渠道 ${channel.name}`);
            childCheckboxes.forEach((child) => { child.row.style.display = expanded ? '' : 'none'; });
          };
          toggleBtn.addEventListener('click', () => {
            expanded = !expanded;
            applyExpanded();
          });
          applyExpanded();
        } else {
          toggleBtn.textContent = '▶ ';
          toggleBtn.style.opacity = '0.3';
        }
        channelEntries.push({ id: channel.id, checkbox, children: childCheckboxes.map((child) => child.checkbox) });
      });
      normalTemplates.forEach((template) => {
        const checkbox = createCheckbox('template', template.id, template.name);
        createRow({
          checkbox,
          nameHtml: escapeHtml(template.displayName || template.name),
          typeLabel: TEMPLATE_TYPE_LABELS[resolveTemplateTypeValue(template)]
        });
        normalCheckboxes.push(checkbox);
      });
      if (!channelEntries.length && !normalCheckboxes.length) {
        const emptyRow = document.createElement('tr');
        emptyRow.innerHTML = '<td class="empty-cell" colspan="3">暂无模板</td>';
        tableBody.appendChild(emptyRow);
      }

      // 可单独勾选的项：各子模板、普通模板与空渠道（有子模板的渠道由子模板决定）
      const leafCheckboxes = () => [
        ...channelEntries.flatMap((entry) => (entry.children.length ? entry.children : [entry.checkbox])),
        ...normalCheckboxes
      ];
      const applyTriState = (checkbox, children) => {
        const checkedCount = children.filter((child) => child.checked).length;
        checkbox.checked = children.length > 0 && checkedCount === children.length;
        checkbox.indeterminate = checkedCount > 0 && checkedCount < children.length;
      };
      const collectSelection = () => ({
        templateIds: [
          ...channelEntries.flatMap((entry) => entry.children),
          ...normalCheckboxes
        ].filter((checkbox) => checkbox.checked).map((checkbox) => Number(checkbox.dataset.id)),
        channelIds: channelEntries
          .filter((entry) => entry.checkbox.checked && !entry.checkbox.indeterminate)
          .map((entry) => Number(entry.id))
      });
      const syncSelectionState = () => {
        channelEntries.forEach((entry) => {
          if (entry.children.length) applyTriState(entry.checkbox, entry.children);
        });
        applyTriState(selectAll, leafCheckboxes());
        const selection = collectSelection();
        exportBtn.disabled = !selection.templateIds.length && !selection.channelIds.length;
      };

      selectAll.addEventListener('change', () => {
        leafCheckboxes().forEach((checkbox) => { checkbox.checked = selectAll.checked; });
        syncSelectionState();
      });
      channelEntries.forEach((entry) => {
        entry.checkbox.addEventListener('change', () => {
          entry.children.forEach((checkbox) => { checkbox.checked = entry.checkbox.checked; });
          syncSelectionState();
        });
        entry.children.forEach((checkbox) => checkbox.addEventListener('change', syncSelectionState));
      });
      normalCheckboxes.forEach((checkbox) => checkbox.addEventListener('change', syncSelectionState));
      syncSelectionState();

      const writeScope = createDialogWriteScope(overlay, dialog);
      dialog.querySelector('.icon-close').addEventListener('click', () => closeModal(overlay));
      dialog.querySelector('[data-action="cancel-export"]').addEventListener('click', () => closeModal(overlay));
      exportBtn.addEventListener('click', async () => {
        const selection = collectSelection();
        if (!selection.templateIds.length && !selection.channelIds.length) return;
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = await api.templates.exportBundle(selection);
        } catch (error) {
          result = { status: 'error', message: error.message || '模板配置导出失败' };
        } finally { writeScope.finish(handle); }
        // 取消保存窗口：保留本窗口与勾选，可以重新选择
        if (!result || result.status === 'cancelled') return;
        setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
          errorReportReady: Boolean(result.errorReportReady)
        });
        if (!writeScope.isCurrent(handle)) return;
        if (result.status === 'success') closeModal(handle, { status: 'submitted' });
        else pushAlert(overlay, () => createAlertDialog(result.message));
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    function createTemplateManagerDialog({ expandChannelId = null } = {}) {
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">模板管理</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>模板名称</th>
                <th>模板类型</th>
                <th class="manager-action-header"><span class="manager-action-header-label">执行操作</span></th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions split template-manager-bundle-actions">
          <button class="secondary-btn small" type="button" data-action="balance-seed-management">余额管理</button>
          <div class="template-manager-bundle-right">
            <button class="secondary-btn small" type="button" data-action="import-bundle">导入模板配置</button>
            <button class="secondary-btn small" type="button" data-action="export-bundle">导出模板配置</button>
            <button class="secondary-btn small" type="button" data-action="back">返回</button>
          </div>
        </div>
      `;

      const writeScope = createDialogWriteScope(overlay, dialog);
      dialog.querySelector('.icon-close').addEventListener('click', () => closeModal(overlay));
      dialog.querySelector('[data-action="back"]').addEventListener('click', () => closeModal(overlay));
      // v3.2.24：余额管理已移到设置页；这里保留为快捷入口，在模板管理之上打开「设置 → 余额管理」。
      dialog.querySelector('[data-action="balance-seed-management"]').addEventListener('click', () => {
        if (typeof ui.openBalanceManagement === 'function') ui.openBalanceManagement(overlay);
      });
      async function runBundleImport() {
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = await api.templates.importBundle();
          if (result.status === 'cancelled') return;
          setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
            errorReportReady: Boolean(result.errorReportReady)
          });
          if (result.status === 'success') await refreshTemplates();
        } catch (error) {
          result = { status: 'error', message: error.message || '模板配置操作失败' };
          setStatus(result.message, 'error');
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result.status === 'success') replaceModal(handle, () => createTemplateManagerDialog());
        else pushAlert(overlay, () => createAlertDialog(result.message));
      }
      dialog.querySelector('[data-action="import-bundle"]').addEventListener('click', runBundleImport);
      // v3.2.28：【导出模板配置】先在叠加的窗口里选择渠道与模板
      dialog.querySelector('[data-action="export-bundle"]').addEventListener('click', () => {
        pushModal(overlay, () => createTemplateBundleExportDialog());
      });
      renderTemplateTableRows(dialog.querySelector('tbody'), { expandChannelId });
      overlay.appendChild(dialog);
      return overlay;
    }

    // 两列成对、逐行编辑的币种弹窗，「币种映射账号管理」与「币种映射设置」共用。每行最左侧【新增】在该行下方插入空行，
    //   行尾【删除】（只剩一行时清空），右下角【保存】在【返回】左侧。
    // columns 为左右两列 { key, label, isCurrency }：isCurrency 的列填币种代码，带灰字补全、转大写，须在币种映射表里。
    //   两列都要填；左列不能重复（不分大小写），uniqueHint 说明原因。
    // 【保存】只校验并把各行带回映射关系管理（在映射关系管理点【保存】时写入模板）；【返回】/ × 放弃本次编辑。
    function createCurrencyPairDialog({ title, tips = '', columns, pairs, emptyMessage, uniqueHint, onDone, onCancel }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card currency-big-account-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(title)}${tips ? titleTipsHtml(tips) : ''}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper">
          <table class="data-table currency-big-account-table">
            <colgroup>
              <col class="currency-big-account-insert-col" />
              <col />
              <col />
              <col class="currency-big-account-delete-col" />
            </colgroup>
            <thead>
              <tr>
                <th></th>
                ${columns.map((column) => `<th>${escapeHtml(column.label)}</th>`).join('')}
                <th></th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions right currency-big-account-footer-actions">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="back">返回</button>
        </div>
      `;

      const tbody = dialog.querySelector('tbody');
      const pairRows = () => Array.from(tbody.querySelectorAll('tr[data-currency-pair-row]'));
      const inputOf = (row, column) => row.querySelector(`[data-pair-key="${column.key}"]`);

      function bindCurrencyInput(input) {
        const ghost = input.parentElement.querySelector('.big-account-currency-ghost');
        const renderSuggestion = () => {
          ghost.value = getCurrencySuggestion(input.value);
          return ghost.value;
        };
        input.addEventListener('input', renderSuggestion);
        input.addEventListener('keydown', (event) => {
          if (event.key !== 'ArrowRight') return;
          const suggestion = renderSuggestion();
          const currentValue = String(input.value || '');
          if (suggestion && suggestion !== currentValue && suggestion.toUpperCase().startsWith(currentValue.trim().toUpperCase())) {
            input.value = suggestion;
            renderSuggestion();
            event.preventDefault();
          }
        });
        input.addEventListener('blur', () => {
          input.value = input.value.trim().toUpperCase();
          renderSuggestion();
        });
        renderSuggestion();
      }

      function createPairRow(pair = {}) {
        const row = document.createElement('tr');
        row.dataset.currencyPairRow = 'true';
        row.innerHTML = `
          <td class="currency-big-account-insert-cell">
            <button class="text-action" type="button" data-action="insert-below">新增</button>
          </td>
          ${columns.map((column) => `<td>${column.isCurrency ? `
            <div class="enum-input-shell big-account-currency-input-shell">
              <input class="new-account-input enum-ghost-input big-account-currency-ghost" type="text" tabindex="-1" disabled />
              <input class="new-account-input enum-active-input big-account-currency-input" type="text" spellcheck="false"
                data-pair-key="${column.key}" aria-label="${escapeHtml(column.label)}" />
            </div>` : `
            <input class="mapping-text-input" type="text" spellcheck="false" data-pair-key="${column.key}" aria-label="${escapeHtml(column.label)}" />`}
          </td>`).join('')}
          <td class="currency-big-account-delete-cell">
            <button class="text-action danger" type="button" data-action="delete">删除</button>
          </td>
        `;
        columns.forEach((column) => {
          const input = inputOf(row, column);
          input.value = String(pair[column.key] || '');
          if (column.isCurrency) bindCurrencyInput(input);
        });
        row.querySelector('[data-action="insert-below"]').addEventListener('click', () => {
          const nextRow = createPairRow();
          row.after(nextRow);
          inputOf(nextRow, columns[0]).focus();
        });
        row.querySelector('[data-action="delete"]').addEventListener('click', () => {
          if (pairRows().length > 1) {
            row.remove();
            return;
          }
          columns.forEach((column) => {
            const input = inputOf(row, column);
            input.value = '';
            input.dispatchEvent(new Event('input'));
          });
        });
        return row;
      }

      (pairs.length ? pairs : [{}]).forEach((pair) => tbody.appendChild(createPairRow(pair)));

      // 两列都为空的行不算
      function collectRows() {
        return pairRows().map((row, index) => {
          const item = { rowNumber: index + 1 };
          columns.forEach((column) => {
            const input = inputOf(row, column);
            input.value = column.isCurrency ? input.value.trim().toUpperCase() : input.value.trim();
            item[column.key] = input.value;
          });
          return item;
        }).filter((item) => columns.some((column) => item[column.key]));
      }

      function validateRows(filledRows) {
        if (!filledRows.length) return [emptyMessage];
        const errors = [];
        const knownCodes = new Set(getCurrencyOptionEntries().map((entry) => String(entry.code || '').trim().toUpperCase()));
        if (!knownCodes.size) errors.push('未读取到币种选项，无法校验币种');
        filledRows.forEach((item) => columns.forEach((column) => {
          const value = item[column.key];
          if (!value) {
            errors.push(`第 ${item.rowNumber} 行：请填写${column.label}`);
          } else if (column.isCurrency && knownCodes.size && !knownCodes.has(value)) {
            errors.push(`第 ${item.rowNumber} 行：${column.label}「${value}」不在币种映射表中`);
          }
        }));
        // 数字不看前面的 0，与 file-service/currency-value-mapping.js 的 keyOf 同一口径；左列是币种代码时没有影响
        const [uniqueColumn] = columns;
        const rowsByValue = new Map();
        filledRows.filter((item) => item[uniqueColumn.key]).forEach((item) => {
          const value = item[uniqueColumn.key].toUpperCase().replace(/^0+(?=\d+$)/, '');
          rowsByValue.set(value, (rowsByValue.get(value) || []).concat(item));
        });
        rowsByValue.forEach((sameRows) => {
          if (sameRows.length < 2) return;
          errors.push(`${uniqueColumn.label}「${sameRows[0][uniqueColumn.key]}」重复（第 ${sameRows.map((item) => item.rowNumber).join('、')} 行），${uniqueHint}`);
        });
        return errors;
      }

      dialog.querySelector('[data-action="save"]').addEventListener('click', () => {
        const filledRows = collectRows();
        const errors = validateRows(filledRows);
        if (errors.length) {
          pushAlert(overlay, () => createAlertDialog(errors.map((line) => escapeHtml(line)).join('<br>'), { onConfirm: null }));
          return;
        }
        onDone(filledRows.map((item) => Object.fromEntries(columns.map((column) => [column.key, item[column.key]]))));
      });
      dialog.querySelector('[data-action="back"]').addEventListener('click', () => onCancel());
      dialog.querySelector('.icon-close').addEventListener('click', () => onCancel());

      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.16（spec §4.2、D2）：MerchantId「原始账单仅有币种无账户号」的【映射管理】，左列币种、右列大账号。
    // v3.2.19：弹窗标题为「币种映射账号管理」，入口按钮仍为【映射管理】。
    function createCurrencyBigAccountMappingDialog({ pairs = [], onDone, onCancel }) {
      return createCurrencyPairDialog({
        title: '币种映射账号管理',
        columns: [{ key: 'currency', label: '币种', isCurrency: true }, { key: 'merchantId', label: '大账号' }],
        pairs: cloneCurrencyBigAccountPairs(pairs),
        emptyMessage: '请至少维护 1 组币种与大账号',
        uniqueHint: '一个币种只能对应一个大账号',
        onDone,
        onCancel
      });
    }

    // v3.2.38（spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §5.1）：「需要币种映射」的【映射设置】，
    //   左列账单里的写法、右列币种代码；与主进程 currency-value-mapping.js 的 validateCurrencyValueMappingConfig 同口径。
    function createCurrencyValueMappingDialog({ pairs = [], onDone, onCancel }) {
      return createCurrencyPairDialog({
        title: '币种映射设置',
        tips: CURRENCY_VALUE_MAPPING_DIALOG_TIPS,
        columns: [{ key: 'source', label: '账单币种' }, { key: 'currency', label: '映射币种', isCurrency: true }],
        pairs: cloneCurrencyValuePairs(pairs),
        emptyMessage: '请至少填写 1 行账单币种与映射币种',
        uniqueHint: '一种写法只能对应一个币种；数字不看前面的 0，01 与 1 算同一种',
        onDone,
        onCancel
      });
    }

    function createMappingDialog(payload) {
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      const advancedMappingFields = Array.isArray(payload.advancedMappingFields) && payload.advancedMappingFields.length
        ? payload.advancedMappingFields
        : ADVANCED_MAPPING_FIELDS;
      const billSplitGroupFields = Array.isArray(payload.billSplitGroupFields) && payload.billSplitGroupFields.length
        ? payload.billSplitGroupFields
        : ['是否拆分/合并明细账单', '根据字段值过滤账单', '复用模块字段的映射关系'];
      // v3.2.19：「原始账单预处理」分组（位于「个性化映射设置」之前）
      const PREPROCESS_ROW_FILTER_FIELD = '过滤账单';
      // v3.2.19：「重复账单过滤」只有勾选框，没有按钮
      const DUPLICATE_ROW_FILTER_FIELD = '重复账单过滤';
      // v3.2.21：「跨 Sheet 回填」勾选后显示【规则设置】
      const CROSS_SHEET_BACKFILL_FIELD = '跨 Sheet 回填';
      // v3.2.25：「个性化映射设置 → 优先识读文件名/sheet名」只有勾选框（与 main.js 同名常量一致）
      const FILE_NAME_ACCOUNT_RECOGNITION_FIELD = '优先识读文件名/sheet名';
      // v3.2.37：「个性化映射设置 → 只识读文件名」只有勾选框，带 Tips；与上一项互斥
      const FILE_NAME_ONLY_RECOGNITION_FIELD = '只识读文件名';
      // v3.2.28（spec §4.2）：「个性化映射设置 → 发生额存在负数」只有勾选框，带 Tips（与 main.js NEGATIVE_AMOUNT_CONVERSION_MAPPING_FIELD 一致）
      const NEGATIVE_AMOUNT_CONVERSION_FIELD = '发生额存在负数';
      // v3.2.30：「个性化映射设置 → 采用双向子串识别账户号」只有勾选框，带 Tips（与 main.js BIDIRECTIONAL_ACCOUNT_MATCH_MAPPING_FIELD 一致）
      const BIDIRECTIONAL_ACCOUNT_MATCH_FIELD = '采用双向子串识别账户号';
      // 「个性化映射设置 → 币种取自账单内容」只有勾选框，带 Tips（与 main.js ROW_CURRENCY_FROM_CONTENT_MAPPING_FIELD 一致）
      const ROW_CURRENCY_FROM_CONTENT_FIELD = '币种取自账单内容';
      // v3.2.37：「个性化映射设置 → 需要生成自有及其他账户账单」只有勾选框，带 Tips（与 main.js ALL_ACCOUNTS_MAPPING_FIELD 一致）
      const ALL_ACCOUNTS_FIELD = '需要生成自有及其他账户账单';
      // v3.2.38：「个性化映射设置 → 原始账单为CP932 编码」只有勾选框，带 Tips（与 main.js SOURCE_CP932_MAPPING_FIELD 一致）
      const SOURCE_CP932_FIELD = '原始账单为CP932 编码';
      // v3.2.35：「个性化映射设置 → 存在Pending账单」（与 main.js PENDING_BILL_MAPPING_FIELD 一致），勾选后显示【设置】【Pending账单记录】
      const PENDING_BILL_FIELD = '存在Pending账单';
      // v3.2.22：「个性化映射设置」中打开特征值管理的行（不是映射行）
      const FEATURE_FILTER_SETTING_LABEL = '特征值设置';
      const preprocessFields = Array.isArray(payload.preprocessFields) && payload.preprocessFields.length
        ? payload.preprocessFields
        : [PREPROCESS_ROW_FILTER_FIELD, DUPLICATE_ROW_FILTER_FIELD, CROSS_SHEET_BACKFILL_FIELD];
      const BILL_SPLIT_MERGE_FIELD = '是否拆分/合并明细账单';
      const REUSE_MODULE_FIELD = '复用模块字段的映射关系';
      const BILL_SPLIT_ROW_FILTER_FIELD = '根据字段值过滤账单';
      // v3.2.31：MerchantId 取银行账户信息表时大账号不在这里维护；原样带回，主进程不改动库里原来维护的列表
      const currentBigAccounts = cloneBigAccountItems(payload.bigAccounts || []);
      // v3.2.16：MerchantId「原始账单仅有币种无账户号」的 币种 → 大账号（【映射管理】带回的草稿，点【保存】时保存）
      let currentCurrencyBigAccounts = cloneCurrencyBigAccountPairs(payload.currencyBigAccounts);
      const currentFixedAssignments = Array.isArray(payload.fixedAssignments)
        ? payload.fixedAssignments.map((item) => ({
            merchantId: String(item.merchantId || ''),
            currency: String(item.currency || ''),
            rowIndex: Number(item.rowIndex || 0)
          }))
        : [];
      let currentAmountSplitRules = Array.isArray(payload.amountSplitRules)
        ? payload.amountSplitRules.map((rule) => ({
            targetField: String(rule.targetField || ''),
            conditionField: String(rule.conditionField || ''),
            conditionValue: String(rule.conditionValue || ''),
            mappedField: String(rule.mappedField || ''),
            rowIndex: Number(rule.rowIndex || 0)
          }))
        : [];
      let currentBillSplitMappings = Array.isArray(payload.billSplitMappings)
        ? payload.billSplitMappings.map((m) => ({
            templateField: String(m.templateField || ''),
            mappedField: String(m.mappedField || ''),
            mappedFields: Array.isArray(m.mappedFields) ? m.mappedFields.slice() : [],
            rowIndex: Number(m.rowIndex || 0)
          }))
        : [];
      let currentBillSplitRows = Array.isArray(payload.billSplitRows)
        ? payload.billSplitRows.map((r) => ({ ...r }))
        : [];
      let currentBillSplitAmountRules = Array.isArray(payload.billSplitAmountRules)
        ? payload.billSplitAmountRules.map((rule) => ({ ...rule }))
        : [];
      let currentBillSplitMeta = payload.billSplitMeta && typeof payload.billSplitMeta === 'object'
        ? { signedAmountSourceField: String(payload.billSplitMeta.signedAmountSourceField || '') }
        : { signedAmountSourceField: '' };
      // v3.2.19：根据字段值过滤账单的过滤规则（【过滤规则设置】带回的草稿，点【保存】时随映射保存）
      let currentBillSplitRowFilterRules = cloneRowFilterRules(payload.billSplitMeta && payload.billSplitMeta.rowFilterRules);
      // v3.2.19：原始账单预处理「过滤账单」的过滤规则（【规则设置】带回的草稿，点【保存】时随映射保存）
      let currentPreprocessRowFilterRules = cloneRowFilterRules(payload.template && payload.template.preprocessRowFilterRules);
      // v3.2.35：「存在Pending账单」的设置，随映射【保存】提交；未勾选时保留草稿
      let currentPendingBillConfig = payload.pendingBillConfig || (payload.template && payload.template.pendingBillConfig) || null;
      // v3.2.26：「单一日期文件过滤原始账单」（【规则设置】带回的草稿，点【保存】时随映射保存）
      let currentPreprocessSingleDateFilter = Boolean(payload.template && payload.template.preprocessSingleDateFilter === true);
      // v3.2.21：原始账单预处理「跨 Sheet 回填」规则（【规则设置】带回的草稿，点【保存】时随映射保存；未设置为 null）
      let currentCrossSheetBackfillRule = cloneCrossSheetBackfillRule(payload.template && payload.template.crossSheetBackfillRule);
      // v3.2.18：模板的特征值列表（【特征值管理】保存/删除即时落库后回写）；各行在「选择特征值」中选用。
      let currentFeatureFilters = cloneFeatureFilters(payload.template && payload.template.featureFilters);
      // v3.2.22：特征值管理保存或删除失败后库中结果不确定；关闭后从本弹窗重开【管理】时带入，成功后清除
      let featureFilterResultUncertain = false;
      // v3.2.21：模板日期格式草稿（「个性化映射设置 → 日期格式」，点【保存】时随映射提交）；不认识的值按 auto
      let currentDateFormat = STATEMENT_DATE_FORMAT_OPTIONS.some((option) => option.value === payload.dateFormat)
        ? payload.dateFormat
        : 'auto';
      // 载荷没有「个性化映射设置」分组（旧载荷）时不渲染该行，保存时也不提交日期格式（保持原值）
      let dateFormatRow = null;
      // v3.2.37：「模板表头字段不固定」的变动字段草稿，随映射【保存】提交；取消勾选时保留。没有渲染该行时同样不提交
      let currentVariableHeaderFields = ((payload.template.variableHeaderConfig && payload.template.variableHeaderConfig.fields) || [])
        .map((field) => ({ header: String(field.header || ''), slot: Number(field.slot) }));
      let variableHeaderRow = null;
      // v3.2.38：「需要币种映射」的 账单币种 → 映射币种 草稿，随映射【保存】提交；取消勾选时保留。没有渲染该行时同样不提交
      let currentCurrencyValuePairs = cloneCurrencyValuePairs(payload.template.currencyValueMappingConfig && payload.template.currencyValueMappingConfig.pairs);
      let currencyValueMappingRow = null;
      dialog.className = 'modal-card mapping-card';
      // v3.2.15（§4.2）：【渠道存在多个子模板】新建同名渠道；【子模板】（v3.2.26 及更早叫【设为子模板】）选择渠道；两者互斥。
      //   打开属于渠道的模板时，【子模板】为勾选状态并选中所属渠道。
      // v3.2.24（spec：changes/v3.2.24/feat/balance-check/spec.md §3.1）：勾选【子模板】后，【渠道存在多个子模板】的位置
      //   换成【设为余额账单模板】；勾选它时字段表只保留 Balance / BillDate / MerchantId / Currency，其余行不保存。
      const templateChannelId = Number(payload.template.channelId || 0) || null;
      const BALANCE_TEMPLATE_FIELDS = ['Balance', 'BillDate', 'MerchantId', 'Currency'];
      // v3.2.27（spec：changes/v3.2.27/feat/statement-dual-template-check/spec.md §3.2）：头部顺序改为
      //   未勾选 `子模板 渠道存在多个子模板`，勾选后 `子模板 渠道[▾] 模板类型[▾]`；【设为余额账单模板】勾选框由
      //   模板类型下拉（明细账单 / 余额账单 / 明细+余额账单，默认明细账单）取代。明细+余额账单显示全部字段，Balance 行改称
      //   「Balance（制作账单）」，其下多一行「Balance（余额校验）」（只列账单的列，随【保存】提交 balanceCheckField）。
      const TEMPLATE_TYPE_OPTIONS = [['detail', '明细账单'], ['balance', '余额账单'], ['detail-balance', '明细+余额账单']];
      const initialTemplateType = templateChannelId && TEMPLATE_TYPE_OPTIONS.some(([value]) => value === payload.template.templateType)
        ? payload.template.templateType
        : 'detail';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">映射关系管理</div>
          <div class="dialog-header-checkboxes">
            <label class="dialog-checkbox-label"><input type="checkbox" data-role="is-child" ${templateChannelId ? 'checked' : ''}>子模板</label>
            <label class="dialog-checkbox-label" data-slot="create-channel" ${templateChannelId ? 'style="display:none"' : ''}><input type="checkbox" data-role="create-channel">渠道存在多个子模板</label>
            <span class="dialog-child-parent-select-wrapper" ${templateChannelId ? '' : 'style="display:none"'}>
              渠道 <select data-role="channel-select"></select>
            </span>
            <span class="dialog-child-parent-select-wrapper" data-slot="template-type" ${templateChannelId ? '' : 'style="display:none"'}>
              模板类型 <select data-role="template-type">${TEMPLATE_TYPE_OPTIONS.map(([value, label]) => `<option value="${value}"${value === initialTemplateType ? ' selected' : ''}>${label}</option>`).join('')}</select>
            </span>
            <span class="shared-location-group" data-slot="share-locations">
              <label class="dialog-checkbox-label"><input type="checkbox" data-role="share-locations">不同地区共用该模板</label>
              <span class="shared-location-picker" data-slot="shared-location-picker" hidden>
                <button class="shared-location-trigger" type="button" aria-haspopup="true" aria-expanded="false"></button>
                <span class="shared-location-panel" hidden></span>
              </span>
            </span>
          </div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper mapping-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>模板字段</th>
                <th>映射字段</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="done">保存</button>
          <button class="secondary-btn small" type="button" data-action="back">返回</button>
        </div>
      `;

      const createChannelCheckbox = dialog.querySelector('[data-role="create-channel"]');
      const isChildCheckbox = dialog.querySelector('[data-role="is-child"]');
      const templateTypeSelect = dialog.querySelector('[data-role="template-type"]');
      const createChannelSlot = dialog.querySelector('[data-slot="create-channel"]');
      const templateTypeSlot = dialog.querySelector('[data-slot="template-type"]');
      // 「Balance（余额校验）」行（渲染 Balance 行之后创建）
      let balanceCheckRow = null;
      const channelSelectWrapper = dialog.querySelector('.dialog-child-parent-select-wrapper');
      const channelSelect = dialog.querySelector('[data-role="channel-select"]');
      let mappingWriteEpoch = 0;
      let billSplitRowsOpenRequest = 0;
      const mappingWriteScope = createDialogWriteScope(overlay, dialog);
      const writeScope = { ...mappingWriteScope, begin() {
        const handle = mappingWriteScope.begin();
        if (handle) ++mappingWriteEpoch;
        return handle;
      } };

      // 填充渠道下拉框（全部渠道）
      const channelOptions = services.getStatementChannels() || [];
      if (templateChannelId && !channelOptions.some((channel) => Number(channel.id) === templateChannelId)) {
        channelOptions.push({ id: templateChannelId, name: payload.template.channelName || '' });
      }
      channelOptions.forEach((channel) => {
        const opt = document.createElement('option');
        opt.value = String(channel.id);
        opt.textContent = channel.displayName || channel.name;
        if (templateChannelId && Number(channel.id) === templateChannelId) {
          opt.selected = true;
        }
        channelSelect.appendChild(opt);
      });
      if (!templateChannelId) channelSelect.selectedIndex = channelOptions.length ? 0 : -1;

      createChannelCheckbox.addEventListener('change', () => {
        if (createChannelCheckbox.checked) {
          isChildCheckbox.checked = false;
          channelSelectWrapper.style.display = 'none';
        }
        renderSharedLocations();
      });

      // v3.2.31「不同地区共用该模板」：设置跟随输出归属——普通模板（含本次新建的渠道）取模板的，子模板取所选渠道的。选项是
      //   银行账户信息表里同一银行的其他地区；已勾选而账户表里没有的地区也列出，便于取消。草稿按归属分别保留，随【保存】提交。
      const shareSlot = dialog.querySelector('[data-slot="share-locations"]');
      const shareCheckbox = dialog.querySelector('[data-role="share-locations"]');
      const sharedPicker = dialog.querySelector('[data-slot="shared-location-picker"]');
      const sharedTrigger = sharedPicker.querySelector('.shared-location-trigger');
      const sharedPanel = sharedPicker.querySelector('.shared-location-panel');
      const sharedDrafts = new Map();
      function currentSharedOwner() {
        if (!isChildCheckbox.checked) {
          return { key: 'template', name: payload.template.name, locations: templateChannelId ? [] : payload.template.sharedLocations };
        }
        const channel = channelOptions.find((item) => Number(item.id) === Number(channelSelect.value));
        return channel ? { key: `channel:${channel.id}`, name: channel.name, locations: channel.sharedLocations } : null;
      }
      function currentSharedDraft() {
        const owner = currentSharedOwner();
        if (!owner) return null;
        if (!sharedDrafts.has(owner.key)) {
          const locations = Array.isArray(owner.locations) ? owner.locations.slice() : [];
          sharedDrafts.set(owner.key, { checked: locations.length > 0, locations });
        }
        const draft = sharedDrafts.get(owner.key);
        const keyOf = (value) => String(value || '').normalize('NFC').trim().toLowerCase();
        const [bankName = '', location = ''] = owner.name.split('-');
        const bank = (payload.accountBankOptions || []).find((option) => keyOf(option.bankName) === keyOf(bankName));
        const options = (bank ? bank.locations : []).filter((item) => keyOf(item) !== keyOf(location));
        draft.locations.forEach((item) => {
          if (!options.some((option) => keyOf(option) === keyOf(item))) options.push(item);
        });
        return { draft, bankName, options: location ? options : [], isSelected: (item) => draft.locations.some((selected) => keyOf(selected) === keyOf(item)), keyOf };
      }
      function setSharedPanelOpen(open) {
        sharedPanel.hidden = !open;
        sharedTrigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
      function syncSharedTrigger({ draft, bankName }) {
        // 按钮上用与显示名一致的简写（ZXC-EU/AU），悬停显示完整的名称
        sharedTrigger.textContent = draft.locations.length ? `${bankName}-${draft.locations.join('/')}` : '请选择地区';
        sharedTrigger.title = draft.locations.map((item) => `${bankName}-${item}`).join('、');
      }
      function renderSharedLocations() {
        const current = currentSharedDraft();
        setSharedPanelOpen(false);
        dialog.querySelector('.dialog-header').classList.toggle('is-child-template', isChildCheckbox.checked);
        shareSlot.hidden = !current;
        shareCheckbox.checked = Boolean(current && current.draft.checked);
        sharedPicker.hidden = !shareCheckbox.checked;
        if (!current) return;
        shareCheckbox.disabled = !current.options.length;
        shareSlot.title = current.options.length ? '' : '「设置 → 账户管理」的银行账户信息表里，该银行渠道没有其他地区';
        sharedPanel.replaceChildren(...current.options.map((item) => {
          const label = document.createElement('label');
          label.className = 'shared-location-option';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.value = item;
          checkbox.checked = current.isSelected(item);
          checkbox.addEventListener('change', () => {
            const others = current.draft.locations.filter((selected) => current.keyOf(selected) !== current.keyOf(item));
            current.draft.locations = checkbox.checked ? [...others, item] : others;
            syncSharedTrigger(current);
          });
          label.append(checkbox, `${current.bankName}-${item}`);
          return label;
        }));
        syncSharedTrigger(current);
      }
      shareCheckbox.addEventListener('change', () => {
        const current = currentSharedDraft();
        if (!current) return;
        current.draft.checked = shareCheckbox.checked;
        renderSharedLocations();
        if (shareCheckbox.checked && !current.draft.locations.length) setSharedPanelOpen(true);
      });
      sharedTrigger.addEventListener('click', () => setSharedPanelOpen(sharedPanel.hidden));
      channelSelect.addEventListener('change', renderSharedLocations);

      const selectedTemplateType = () => (isChildCheckbox.checked ? templateTypeSelect.value : 'detail');
      const isBalanceTemplateSelected = () => selectedTemplateType() === 'balance';
      const isDetailBalanceTemplateSelected = () => selectedTemplateType() === 'detail-balance';
      // 余额账单模板只显示四个字段的行、「日期格式」行与「需要币种映射」行；其余行（含分组标题、预处理、个性化映射、拆分合并）隐藏，保存时不提交。
      //   日期格式（模板 date_format）余额校验读取账单日期时同样使用：隐藏后 09/10/2026 按默认顺序读成另一个合法日期，
      //   用户无法在保存前核对（Codex 审查第 9 轮）。v3.2.38：余额账单的币种列同样按「需要币种映射」换成币种代码
      const BALANCE_TEMPLATE_SETTING_ROLES = ['date-format', 'currency-value-mapping'];
      function syncBalanceTemplateRows() {
        const balanceOnly = isBalanceTemplateSelected();
        Array.from(tbody.children).forEach((row) => {
          const keep = BALANCE_TEMPLATE_FIELDS.includes(row.dataset.templateField || '') || BALANCE_TEMPLATE_SETTING_ROLES.includes(row.dataset.role || '');
          row.classList.toggle('mapping-row-balance-hidden', balanceOnly && !keep);
        });
        // v3.2.37：余额账单模板不提供「模板表头字段不固定」，字段按原列名显示
        refreshVariableHeaderLabels();
        // 「拆分/合并明细账单」开启时 Currency 行被互斥清空并禁用；余额账单模板不用拆分（该行已隐藏），Currency 要能选。
        //   切回明细账单时按仍在的拆分设置重新互斥。
        if (balanceOnly) applyBillSplitMergeMutualExclusion(false, { onlyFields: ['Currency'] });
        else if (isBillSplitMainMappingMutexActive()) applyBillSplitMergeMutualExclusion(true);
        // v3.2.27：明细+余额账单才显示「Balance（余额校验）」行，Balance 行相应改称「Balance（制作账单）」
        const detailBalance = isDetailBalanceTemplateSelected();
        if (balanceCheckRow) balanceCheckRow.classList.toggle('mapping-row-balance-hidden', !detailBalance);
        const balanceLabelCell = rowByField.get('Balance')?.firstElementChild;
        if (balanceLabelCell) balanceLabelCell.textContent = detailBalance ? 'Balance（制作账单）' : 'Balance';
      }

      isChildCheckbox.addEventListener('change', () => {
        if (isChildCheckbox.checked) {
          createChannelCheckbox.checked = false;
          channelSelectWrapper.style.display = '';
        } else {
          channelSelectWrapper.style.display = 'none';
          templateTypeSelect.value = 'detail';
        }
        createChannelSlot.style.display = isChildCheckbox.checked ? 'none' : '';
        templateTypeSlot.style.display = isChildCheckbox.checked ? '' : 'none';
        renderSharedLocations();
        syncBalanceTemplateRows();
      });
      templateTypeSelect.addEventListener('change', syncBalanceTemplateRows);
      renderSharedLocations();

      // 保存时随映射提交的渠道归属；缺省（不改归属）返回 null。
      function buildChannelAssignment() {
        if (createChannelCheckbox.checked) return { mode: 'create' };
        if (isChildCheckbox.checked) {
          const selectedChannelId = Number(channelSelect.value || 0);
          if (!selectedChannelId) return { error: '请选择渠道' };
          if (selectedChannelId === templateChannelId) return null;
          return { mode: 'join', channelId: selectedChannelId };
        }
        return templateChannelId ? { mode: 'none' } : null;
      }

      const tbody = dialog.querySelector('tbody');
      // v3.2.28：勾选行文字右上角的 Tips（「存在特殊日期格式」「发生额存在负数」）用浮动说明
      bindFloatingTips({ overlay, root: tbody, scroller: dialog.querySelector('.mapping-wrapper') });
      const rowByField = new Map();
      // v3.2.19：各行按当前映射值显示 / 隐藏编辑器（【设置】、拼接选择等）的同步函数；程序清空映射值（如拆分/合并互斥）时调用
      const editorSyncByRow = new Map();
      // v3.2.21：各行逻辑取值候补的同步函数（特征值增删改后去掉已不存在的特征值候补并刷新预览）
      const logicValuePreviewUpdaters = [];
      const concatPreviewUpdaters = [];
      const savedMap = new Map(payload.mappings.map((item) => [item.templateField, item]));
      // data-header-index：变动字段改了以后按下标重写显示名（见 refreshVariableHeaderLabels）
      const headerOptions = payload.template.headers.map((header, index) => {
        const escapedHeader = escapeHtml(header || '(空白字段)');
        const value = escapeHtml(header);
        return `<option value="${value}" data-header-index="${index}">${escapedHeader}</option>`;
      });

      // v3.2.28（spec §4.4）：「个性化映射设置」各行按名称字数从少到多自上而下排列（每个字符算 1 个字，英文字母、符号也算；
      //   字数相同保持原先后）。「存在特殊日期格式」「特征值设置」不是映射字段，用占位参与排序；整组放在第一个高级字段的位置。
      //   载荷里没有高级字段（旧载荷）时原样返回：不渲染这一组、日期行和「特征值设置」（同此前）。
      //   v3.2.30：「采用双向子串识别账户号」不按字数排，固定在勾选行的最后（紧跟「优先识读文件名/sheet名」，两行都管账号识别）。
      //   v3.2.35：三个下拉框行（按正负号拆分的发生额、根据发生额做映射的户名 / 账户号）固定在它下方，相对顺序不变。
      //   v3.2.37：「只识读文件名」不按字数排，固定在「优先识读文件名/sheet名」正上方；「模板表头字段不固定」不是映射字段，同样用占位。
      //   v3.2.38：「需要币种映射」同样用占位。
      const PERSONALIZED_DATE_FORMAT_ITEM = Symbol(TEMPLATE_DATE_FORMAT_ROW_LABEL);
      const PERSONALIZED_VARIABLE_HEADER_ITEM = Symbol(VARIABLE_HEADER_LABEL);
      const PERSONALIZED_CURRENCY_VALUE_ITEM = Symbol(CURRENCY_VALUE_MAPPING_LABEL);
      const PERSONALIZED_FEATURE_SETTING_ITEM = Symbol(FEATURE_FILTER_SETTING_LABEL);
      const PERSONALIZED_SELECT_FIELDS = ['按正负号拆分的发生额', '根据发生额做映射的户名', '根据发生额做映射的账户号'];
      function orderPersonalizedMappingFields(targetFields) {
        const isAdvanced = (field) => advancedMappingFields.includes(field);
        const firstIndex = targetFields.findIndex(isAdvanced);
        if (firstIndex < 0) return { fields: targetFields.slice(), head: null };
        const items = [
          { key: PERSONALIZED_DATE_FORMAT_ITEM, label: TEMPLATE_DATE_FORMAT_ROW_LABEL },
          { key: PERSONALIZED_VARIABLE_HEADER_ITEM, label: VARIABLE_HEADER_LABEL },
          { key: PERSONALIZED_CURRENCY_VALUE_ITEM, label: CURRENCY_VALUE_MAPPING_LABEL }
        ];
        targetFields.filter(isAdvanced).forEach((field) => {
          items.push({ key: field, label: field });
          // 「特征值设置」只在载荷有「按字段区分发生额」时渲染（v3.2.22 起同此条件）
          if (field === AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD) {
            items.push({ key: PERSONALIZED_FEATURE_SETTING_ITEM, label: FEATURE_FILTER_SETTING_LABEL });
          }
        });
        const pinnedFields = [
          FILE_NAME_ONLY_RECOGNITION_FIELD, FILE_NAME_ACCOUNT_RECOGNITION_FIELD, BIDIRECTIONAL_ACCOUNT_MATCH_FIELD, ...PERSONALIZED_SELECT_FIELDS
        ];
        const pinnedLast = pinnedFields.filter((field) => items.some((item) => item.key === field));
        const ordered = items
          .filter((item) => !pinnedFields.includes(item.key))
          .map((item, index) => ({ key: item.key, index, length: Array.from(item.label).length }))
          .sort((left, right) => left.length - right.length || left.index - right.index)
          .map((item) => item.key)
          .concat(pinnedLast);
        const rest = targetFields.filter((field) => !isAdvanced(field));
        return { fields: [...rest.slice(0, firstIndex), ...ordered, ...rest.slice(firstIndex)], head: ordered[0] };
      }
      const personalizedMappingOrder = orderPersonalizedMappingFields(payload.targetFields);

      personalizedMappingOrder.fields.forEach((fieldName) => {
        if (fieldName === preprocessFields[0]) {
          const sectionRow = document.createElement('tr');
          sectionRow.className = 'mapping-section-row';
          // v3.2.21：标题行右侧「启用」列头（几何见 styles-gemini-extra.css「启用」列）
          sectionRow.dataset.enableHead = 'true';
          sectionRow.innerHTML = '<td colspan="2"><strong>原始账单预处理</strong><span class="mapping-enable-head">启用</span></td>';
          tbody.appendChild(sectionRow);
        }

        if (preprocessFields.includes(fieldName)) {
          renderPreprocessRow(fieldName);
          return;
        }

        if (fieldName === personalizedMappingOrder.head) {
          const sectionRow = document.createElement('tr');
          sectionRow.className = 'mapping-section-row';
          sectionRow.innerHTML = '<td colspan="2"><strong>个性化映射设置</strong></td>';
          tbody.appendChild(sectionRow);
        }

        if (fieldName === PERSONALIZED_DATE_FORMAT_ITEM) {
          renderDateFormatRow();
          return;
        }

        if (fieldName === PERSONALIZED_VARIABLE_HEADER_ITEM) {
          renderVariableHeaderRow();
          return;
        }

        if (fieldName === PERSONALIZED_CURRENCY_VALUE_ITEM) {
          renderCurrencyValueMappingRow();
          return;
        }

        if (fieldName === PERSONALIZED_FEATURE_SETTING_ITEM) {
          renderFeatureFilterSettingRow();
          return;
        }

        if (fieldName === billSplitGroupFields[0]) {
          const sectionRow = document.createElement('tr');
          sectionRow.className = 'mapping-section-row';
          sectionRow.innerHTML = '<td colspan="2"><strong>账单拆分合并设置</strong></td>';
          tbody.appendChild(sectionRow);
        }

        if (billSplitGroupFields.includes(fieldName)) {
          renderBillSplitGroupRow(fieldName);
          return;
        }

        if (fieldName === AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD) {
          renderAmountSplitToggleRow(fieldName);
          return;
        }

        if (fieldName === FILE_NAME_ACCOUNT_RECOGNITION_FIELD || fieldName === FILE_NAME_ONLY_RECOGNITION_FIELD) {
          const fileNameOnly = fieldName === FILE_NAME_ONLY_RECOGNITION_FIELD;
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            tips: fileNameOnly ? FILE_NAME_ONLY_RECOGNITION_TIPS : '',
            checked: String(savedMap.get(fieldName)?.mappedField || '') === '是',
            checkedValue: '是',
            uncheckedValue: '',
            // v3.2.37：两项互斥，勾选一项时取消另一项（主进程保存时以「只识读文件名」为准）
            onToggle: (checked) => {
              const other = getRowToggle(rowByField.get(fileNameOnly ? FILE_NAME_ACCOUNT_RECOGNITION_FIELD : FILE_NAME_ONLY_RECOGNITION_FIELD));
              if (checked && other) other.checked = false;
            }
          });
          return;
        }

        if (fieldName === NEGATIVE_AMOUNT_CONVERSION_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            tips: NEGATIVE_AMOUNT_CONVERSION_TIPS,
            checked: String(savedMap.get(fieldName)?.mappedField || '') === '是',
            checkedValue: '是',
            uncheckedValue: ''
          });
          return;
        }

        if (fieldName === PENDING_BILL_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            checked: String(savedMap.get(fieldName)?.mappedField || '') === '是',
            checkedValue: '是',
            uncheckedValue: '',
            buttonClass: 'pending-bill-settings-btn',
            buttonLabel: '设置',
            showButtonWhenChecked: true,
            onButtonClick: () => openPendingBillSettings(),
            extraButton: { buttonClass: 'pending-bill-records-btn', buttonLabel: 'Pending账单记录', onButtonClick: () => openPendingBillRecords() }
          });
          return;
        }

        if (fieldName === BIDIRECTIONAL_ACCOUNT_MATCH_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            tips: BIDIRECTIONAL_ACCOUNT_MATCH_TIPS,
            checked: String(savedMap.get(fieldName)?.mappedField || '') === '是',
            checkedValue: '是',
            uncheckedValue: ''
          });
          return;
        }

        if (fieldName === ALL_ACCOUNTS_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            tips: ALL_ACCOUNTS_TIPS,
            checked: String(savedMap.get(fieldName)?.mappedField || '') === '是',
            checkedValue: '是',
            uncheckedValue: ''
          });
          return;
        }

        if (fieldName === SOURCE_CP932_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            tips: SOURCE_CP932_TIPS,
            checked: String(savedMap.get(fieldName)?.mappedField || '') === '是',
            checkedValue: '是',
            uncheckedValue: ''
          });
          return;
        }

        if (fieldName === ROW_CURRENCY_FROM_CONTENT_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            tips: ROW_CURRENCY_FROM_CONTENT_TIPS,
            checked: String(savedMap.get(fieldName)?.mappedField || '') === '是',
            checkedValue: '是',
            uncheckedValue: ''
          });
          return;
        }

        const row = document.createElement('tr');
        row.dataset.templateField = fieldName;
        const isBalanceField = fieldName === 'Balance';
        const isMerchantIdField = fieldName === 'MerchantId';
        const isAdvancedField = advancedMappingFields.includes(fieldName);
        const supportsSelfInputOption = isMerchantIdField;
        const isCurrencyField = fieldName === 'Currency';
        const supportsMultiSelect = !isBalanceField && !supportsSelfInputOption && !isAdvancedField && !isCurrencyField;
        const savedMapping = savedMap.get(fieldName) || {
          mappedField: isBalanceField ? BALANCE_DISABLED_OPTION : '',
          mappedFields: [],
          customValue: '',
          isMultiBigAccount: false
        };
        const selectOptions = [isBalanceField ? `<option value="${BALANCE_DISABLED_OPTION}">${BALANCE_DISABLED_OPTION}</option>` : '<option value=""></option>']
          .concat(isBalanceField ? [`<option value="${BALANCE_CALCULATED_OPTION}">${BALANCE_CALCULATED_OPTION}</option>`] : [])
          .concat(supportsSelfInputOption ? [`<option value="${MERCHANT_ID_SELF_INPUT_OPTION}">${MERCHANT_ID_SELF_INPUT_OPTION}</option>`] : [])
          .concat(supportsSelfInputOption ? [`<option value="${MERCHANT_ID_CURRENCY_ONLY_OPTION}">${MERCHANT_ID_CURRENCY_ONLY_OPTION}</option>`] : [])
          // v3.2.19：「逻辑取值」位于「需要拼接字段」上方
          .concat(supportsMultiSelect ? [`<option value="${LOGIC_VALUE_MAPPING_FIELD}">${LOGIC_VALUE_MAPPING_FIELD}</option>`] : [])
          .concat(supportsMultiSelect ? [`<option value="${CONCAT_FIELDS_MAPPING_FIELD}">${CONCAT_FIELDS_MAPPING_FIELD}</option>`] : [])
          .concat(supportsMultiSelect ? [`<option value="${FEATURE_FILTER_MAPPING_FIELD}">${FEATURE_FILTER_MAPPING_FIELD}</option>`] : [])
          // 表头恰有一列叫「逻辑取值」时：支持逻辑取值的行已有同值的模式选项；不支持的行（Balance、MerchantId、Currency 等）
          //   新选它无法保存（没有【设置】），只为已保存的旧版直接映射保留回显
          .concat(headerOptions.filter((_option, index) => (
            String(payload.template.headers[index] ?? '').trim() !== LOGIC_VALUE_MAPPING_FIELD
            || (!supportsMultiSelect && savedMapping.mappedField === LOGIC_VALUE_MAPPING_FIELD)
          )))
          .join('');
        // v3.2.19：「选择特征值」+ 下拉框成组，与映射字段下拉框同行；空间不足时整组换行
        //   v3.2.22：行内不再有【特征值管理】，改在「个性化映射设置 → 特征值设置」点【管理】
        // v3.2.19：「逻辑取值」时下拉框右侧显示【设置】与当前候补顺序
        row.innerHTML = `
          <td>${escapeHtml(fieldName)}</td>
          <td>
            <div class="mapping-field-editor">
              <select class="mapping-select">${selectOptions}</select>
              ${supportsMultiSelect ? `
                <span class="mapping-feature-value-group" hidden>
                  <span class="mapping-feature-value-label" hidden>选择特征值</span>
                  <select class="mapping-select mapping-feature-value-select" hidden></select>
                </span>
                <button class="secondary-btn small mapping-logic-value-btn" type="button" hidden>设置</button>
                <span class="mapping-logic-value-preview" hidden></span>
              ` : ''}
              ${isMerchantIdField ? `
                <button class="secondary-btn small mapping-currency-big-account-manage-btn" type="button" hidden>映射管理</button>
              ` : ''}
              ${supportsMultiSelect ? `
                <div class="concat-field-picker" hidden>
                  <button class="concat-picker-trigger secondary-btn small" type="button">选择字段</button>
                  <div class="concat-picker-panel" hidden></div>
                  <div class="concat-preview-wrapper">
                    <span class="concat-order-label">当前拼接顺序：</span>
                    <span class="concat-preview" title=""></span>
                  </div>
                </div>
              ` : ''}
            </div>
          </td>
        `;

        const select = row.querySelector('.mapping-select');
        const manageCurrencyBigAccountBtn = row.querySelector('.mapping-currency-big-account-manage-btn');
        const featureValueGroup = row.querySelector('.mapping-feature-value-group');
        const featureValueLabel = row.querySelector('.mapping-feature-value-label');
        const featureValueSelect = row.querySelector('.mapping-feature-value-select');
        const concatFieldPicker = row.querySelector('.concat-field-picker');
        const concatPickerTrigger = row.querySelector('.concat-picker-trigger');
        const concatPickerPanel = row.querySelector('.concat-picker-panel');
        const concatPreview = row.querySelector('.concat-preview');
        const logicValueBtn = row.querySelector('.mapping-logic-value-btn');
        const logicValuePreview = row.querySelector('.mapping-logic-value-preview');
        // v3.2.19：逻辑取值的有序候补字段（【设置】暂存；切走映射值再切回时保留）
        let logicValueFields = savedMapping.mappedField === LOGIC_VALUE_MAPPING_FIELD && Array.isArray(savedMapping.mappedFields)
          ? savedMapping.mappedFields.map((field) => String(field ?? '')).filter(Boolean)
          : [];
        function updateLogicValuePreview() {
          row.dataset.logicValueFields = JSON.stringify(logicValueFields);
          if (!logicValuePreview) return;
          // v3.2.21：特征值候补显示名称（改名后经 refreshFeatureValueSelects 刷新）；含已不存在的特征值时标红，
          //   提示放在最前，不被截断
          const hasMissingFeature = logicValueFields.some((field) => {
            const featureFilterRef = parseLogicValueFeatureCandidate(field);
            return featureFilterRef !== null && !findFeatureFilterById(currentFeatureFilters, featureFilterRef);
          });
          const candidatesText = logicValueFields
            .map((field, index) => `${index + 1}. ${describeLogicValueCandidate(field, currentFeatureFilters, payload.template.headers)}`).join(' → ');
          const text = logicValueFields.length
            ? `${hasMissingFeature ? '（含已删除的特征值，请重新设置）' : ''}${candidatesText}`
            : '未设置候补字段';
          logicValuePreview.textContent = text.length > 80 ? `${text.slice(0, 80)}……` : text;
          logicValuePreview.title = text;
          logicValuePreview.classList.toggle('is-empty', logicValueFields.length === 0);
          logicValuePreview.classList.toggle('is-stale', hasMissingFeature);
        }
        updateLogicValuePreview();
        // v3.2.21：行已切到其他映射值时，特征值增删后去掉暂存候补里已不存在的特征值（暂存不算引用、特征值可被删除，
        //   之后新建的特征值可能复用同一 id，不能沿用旧选择）；仍选着逻辑取值的行只刷新预览（改名），
        //   不存在的特征值候补保留并显示「（已删除）」，由保存时校验要求重选
        logicValuePreviewUpdaters.push(() => {
          if (select.value !== LOGIC_VALUE_MAPPING_FIELD) {
            logicValueFields = logicValueFields.filter((field) => {
              const featureFilterRef = parseLogicValueFeatureCandidate(field);
              return featureFilterRef === null || Boolean(findFeatureFilterById(currentFeatureFilters, featureFilterRef));
            });
          }
          updateLogicValuePreview();
        });
        let concatSelectedFields = [];
        const savedFields = Array.isArray(savedMapping.mappedFields) && savedMapping.mappedFields.length
          ? savedMapping.mappedFields
          : (savedMapping.mappedField ? [savedMapping.mappedField] : []);
        const isSavedConcatMode = savedMapping.mappedField === CONCAT_FIELDS_MAPPING_FIELD;
        // v3.2.18：已选特征值回显；切走映射值再切回时保留该行此前的选择
        renderFeatureFilterOptions(
          featureValueSelect,
          currentFeatureFilters,
          savedMapping.mappedField === FEATURE_FILTER_MAPPING_FIELD ? getFeatureFilterRef(savedMapping) : ''
        );

        if (isSavedConcatMode && supportsMultiSelect) {
          select.value = CONCAT_FIELDS_MAPPING_FIELD;
          concatSelectedFields = Array.isArray(savedMapping.mappedFields) ? savedMapping.mappedFields.slice() : [];
        } else if (isSavedConcatMode && !supportsMultiSelect) {
          // Legacy concat config on a field that no longer supports concat UI
          // (e.g. Currency after 1.4.7 removed concat support). Preserve the
          // original mappedFields in dataset so collectMappingDraftFromTable
          // can restore them unless the user explicitly picks a new value.
          row.dataset.legacyConcatMode = 'true';
          row.dataset.legacyConcatFields = JSON.stringify(
            Array.isArray(savedMapping.mappedFields) ? savedMapping.mappedFields : []
          );
          select.value = '';
        } else {
          select.value = savedMapping.mappedField || (isBalanceField ? BALANCE_DISABLED_OPTION : '');
          ensureStaleFieldOption(select, savedMapping.mappedField, fieldName);
        }

        function updateConcatPreview() {
          if (!concatPreview) return;
          const previewText = concatSelectedFields.map((field) => templateFieldLabel(payload.template.headers, field)).join(' ');
          concatPreview.textContent = previewText.length > 120 ? previewText.slice(0, 120) + '......' : previewText;
          concatPreview.title = previewText;
          row.dataset.concatFields = JSON.stringify(concatSelectedFields);
        }
        concatPreviewUpdaters.push(() => {
          if (row.dataset.concatFields) updateConcatPreview();
          if (concatPickerPanel && !concatPickerPanel.hidden) renderConcatPanel();
        });

        function renderConcatPanel() {
          if (!concatPickerPanel) return;
          concatPickerPanel.replaceChildren();
          listConcatPanelFields(payload.template.headers, concatSelectedFields).forEach(({ field: header, stale }) => {
            const option = document.createElement('div');
            option.className = stale ? 'concat-picker-option is-stale' : 'concat-picker-option';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.checked = concatSelectedFields.includes(header);
            const indexSpan = document.createElement('span');
            indexSpan.className = 'concat-picker-index';
            const selectedIdx = concatSelectedFields.indexOf(header);
            indexSpan.textContent = selectedIdx >= 0 ? `${selectedIdx + 1}.` : '';
            const nameSpan = document.createElement('span');
            nameSpan.textContent = stale ? `${header}（已删除）` : templateFieldLabel(payload.template.headers, header);
            option.append(checkbox, indexSpan, nameSpan);
            option.addEventListener('click', (event) => {
              if (event.target === checkbox) return;
              checkbox.checked = !checkbox.checked;
              checkbox.dispatchEvent(new Event('change'));
            });
            checkbox.addEventListener('change', () => {
              if (checkbox.checked) {
                if (!concatSelectedFields.includes(header)) {
                  concatSelectedFields.push(header);
                }
              } else {
                concatSelectedFields = concatSelectedFields.filter((f) => f !== header);
              }
              renderConcatPanel();
              updateConcatPreview();
            });
            concatPickerPanel.appendChild(option);
          });
        }

        if (concatPickerTrigger) {
          concatPickerTrigger.addEventListener('click', () => {
            const isOpen = !concatPickerPanel.hidden;
            concatPickerPanel.hidden = isOpen;
            if (!isOpen) {
              renderConcatPanel();
            }
          });
        }

        if (isSavedConcatMode) {
          row.dataset.concatFields = JSON.stringify(concatSelectedFields);
          updateConcatPreview();
        }

        function syncEditorState() {
          const selectedValue = getSelectValues(select)[0];
          const isConcatMode = selectedValue === CONCAT_FIELDS_MAPPING_FIELD;

          if (logicValueBtn) {
            const isLogicValueMode = selectedValue === LOGIC_VALUE_MAPPING_FIELD;
            logicValueBtn.hidden = !isLogicValueMode;
            logicValuePreview.hidden = !isLogicValueMode;
          }
          if (manageCurrencyBigAccountBtn) {
            manageCurrencyBigAccountBtn.hidden = selectedValue !== MERCHANT_ID_CURRENCY_ONLY_OPTION;
          }
          if (featureValueGroup) {
            const isFeatureFilterMode = selectedValue === FEATURE_FILTER_MAPPING_FIELD;
            featureValueGroup.hidden = !isFeatureFilterMode;
            featureValueLabel.hidden = !isFeatureFilterMode;
            featureValueSelect.hidden = !isFeatureFilterMode;
          }
          if (concatFieldPicker) {
            concatFieldPicker.hidden = !isConcatMode;
            if (!isConcatMode) {
              concatSelectedFields = [];
              updateConcatPreview();
              if (concatPickerPanel) concatPickerPanel.hidden = true;
            }
          }
        }

        if (manageCurrencyBigAccountBtn) {
          manageCurrencyBigAccountBtn.addEventListener('click', () => {
            pushModal(overlay, () => createCurrencyBigAccountMappingDialog({
              pairs: currentCurrencyBigAccounts,
              onDone: (nextPairs) => {
                currentCurrencyBigAccounts = cloneCurrencyBigAccountPairs(nextPairs);
                setStatus('币种与大账号已暂存，点击【保存】后保存到模板', 'info');
                returnToModal(overlay);
              },
              onCancel: () => {
                returnToModal(overlay);
              }
            }));
          });
        }

        if (logicValueBtn) {
          logicValueBtn.addEventListener('click', () => {
            pushModal(overlay, () => createLogicValueDialog({
              targetField: fieldName,
              headers: payload.template.headers,
              featureFilters: currentFeatureFilters,
              initialFields: logicValueFields,
              onDone: (nextFields) => {
                logicValueFields = nextFields.slice();
                updateLogicValuePreview();
                returnToModal(overlay);
              },
              onCancel: () => returnToModal(overlay)
            }));
          });
        }

        if (featureValueSelect) {
          featureValueSelect.addEventListener('change', () => {
            featureValueSelect.title = describeFeatureFilter(findFeatureFilterById(currentFeatureFilters, featureValueSelect.value));
          });
        }

        select.addEventListener('change', () => {
          // User explicitly changed the mapping — drop any legacy concat
          // preservation so the new selection (including an empty one) wins.
          delete row.dataset.legacyConcatMode;
          delete row.dataset.legacyConcatFields;
          syncEditorState();
          applyAmountSplitMutualExclusion();
        });
        editorSyncByRow.set(row, syncEditorState);
        syncEditorState();
        rowByField.set(fieldName, row);
        tbody.appendChild(row);
        // v3.2.27：Balance 行之下的「Balance（余额校验）」行。不是映射行（没有 data-template-field，不进映射草稿），
        //   所选的列随【保存】作为 balanceCheckField 提交；只在模板类型为明细+余额账单时显示。
        if (isBalanceField) {
          balanceCheckRow = document.createElement('tr');
          balanceCheckRow.dataset.role = 'balance-check-field';
          balanceCheckRow.innerHTML = `
            <td>Balance（余额校验）</td>
            <td>
              <div class="mapping-field-editor">
                <select class="mapping-select" data-role="balance-check-select"><option value=""></option>${headerOptions.join('')}</select>
              </div>
            </td>
          `;
          balanceCheckRow.querySelector('select').value = String(payload.template.balanceCheckField || '');
          // 模板【更新】删掉 / 改名了这一列：回显为「X（已删除）」并标红（与映射行同一写法），不显示成空白
          ensureStaleFieldOption(balanceCheckRow.querySelector('select'), payload.template.balanceCheckField, '', { literal: true });
          tbody.appendChild(balanceCheckRow);
        }
      });

      // v3.2.21：「启用」列——从「原始账单预处理」标题行到最后一个勾选行，勾选框居于「启用」列头正下方。
      //   v3.2.22：去掉列两侧的竖线。缺标题行或其后没有勾选行（旧载荷）时不加列，勾选框保持在文字右侧。
      (function markEnableColumnRows() {
        const rows = Array.from(tbody.rows);
        const startIndex = rows.findIndex((item) => item.dataset.enableHead === 'true');
        const toggleRows = rows.filter((item) => item.classList.contains('mapping-toggle-row'));
        const endIndex = toggleRows.length ? rows.indexOf(toggleRows[toggleRows.length - 1]) : -1;
        if (startIndex < 0 || endIndex <= startIndex) {
          rows.forEach((item) => item.querySelector('.mapping-enable-head')?.remove());
          return;
        }
        rows.slice(startIndex, endIndex + 1).forEach((item) => item.classList.add('mapping-enable-span'));
      })();

      // v3.2.19：取值只有 是 / 否（空白）的行用勾选框（勾选 = 是）：文字在左、勾选框紧跟其右；
      //   右列只放随勾选状态显示的按钮（不传 buttonLabel 时右列为空）。存储值不变，取值见 data-checked-value / data-unchecked-value。
      //   v3.2.21：mappingRow = false 的行（如「日期格式」）不是映射行：不写 data-template-field、不进 rowByField，
      //   collectMappingDraftFromTable 不收集，取值由调用方自行保存。
      //   v3.2.28：tips 非空时文字右上角加 Tips（浮动说明，见 bindFloatingTips）。
      //   v3.2.35：extraButton 为第二个按钮，与第一个同时显示、隐藏。
      function renderMappingToggleRow(fieldName, {
        label, tips = '', checked, checkedValue, uncheckedValue, buttonClass, buttonLabel, showButtonWhenChecked, onToggle, onButtonClick,
        extraButton = null, mappingRow = true
      }) {
        const buttons = buttonLabel ? [{ buttonClass, buttonLabel, onButtonClick }].concat(extraButton || []) : [];
        const row = document.createElement('tr');
        if (mappingRow) row.dataset.templateField = fieldName;
        // v3.2.21：勾选行固定为显示按钮时的行高（mapping-toggle-row），勾选前后不跳动
        row.className = 'mapping-toggle-row';
        row.innerHTML = `
          <td>
            <label class="mapping-toggle-label">
              <span class="mapping-toggle-text">${escapeHtml(label)}</span>${tips ? titleTipsHtml(tips, { inline: true, floating: true }) : ''}
              <input class="mapping-toggle-checkbox" type="checkbox"
                data-checked-value="${escapeHtml(checkedValue)}" data-unchecked-value="${escapeHtml(uncheckedValue)}" />
            </label>
          </td>
          <td>
            <div class="mapping-field-editor">
              ${buttons.map((item) => `<button class="secondary-btn small ${item.buttonClass}" type="button">${escapeHtml(item.buttonLabel)}</button>`).join('')}
            </div>
          </td>
        `;
        const checkbox = row.querySelector('.mapping-toggle-checkbox');
        checkbox.checked = checked;
        const syncButton = () => buttons.forEach((item) => {
          row.querySelector(`.${item.buttonClass}`).hidden = checkbox.checked !== showButtonWhenChecked;
        });
        syncButton();
        checkbox.addEventListener('change', () => {
          syncButton();
          if (typeof onToggle === 'function') onToggle(checkbox.checked);
        });
        buttons.forEach((item) => row.querySelector(`.${item.buttonClass}`).addEventListener('click', item.onButtonClick));
        if (mappingRow) rowByField.set(fieldName, row);
        tbody.appendChild(row);
        return row;
      }

      // v3.2.21：「个性化映射设置」中的「日期格式」——勾选即弹出【日期格式】弹窗，勾选期间右侧显示【设置】与当前选择；
      //   取消勾选回到 auto。存模板 date_format，不是映射行。
      //   v3.2.28：行名改为「存在特殊日期格式」并带 Tips（弹窗标题不变）；在这一组里的位置按名称字数排（见 orderPersonalizedMappingFields）。
      function renderDateFormatRow() {
        if (dateFormatRow) return;
        dateFormatRow = renderMappingToggleRow(TEMPLATE_DATE_FORMAT_LABEL, {
          label: TEMPLATE_DATE_FORMAT_ROW_LABEL,
          tips: STATEMENT_DATE_FORMAT_ROW_TIPS,
          checked: currentDateFormat !== 'auto',
          checkedValue: '',
          uncheckedValue: '',
          buttonClass: 'mapping-date-format-btn',
          buttonLabel: '设置',
          showButtonWhenChecked: true,
          mappingRow: false,
          onToggle: (checked) => {
            if (checked) {
              openDateFormatDialog();
              return;
            }
            currentDateFormat = 'auto';
            syncDateFormatPreview();
          },
          onButtonClick: () => openDateFormatDialog()
        });
        dateFormatRow.dataset.role = 'date-format';
        const preview = document.createElement('span');
        preview.className = 'mapping-date-format-preview';
        dateFormatRow.querySelector('.mapping-field-editor').appendChild(preview);
        syncDateFormatPreview();
      }

      function syncDateFormatPreview() {
        const preview = dateFormatRow && dateFormatRow.querySelector('.mapping-date-format-preview');
        if (!preview) return;
        const option = STATEMENT_DATE_FORMAT_OPTIONS.find((item) => item.value === currentDateFormat);
        preview.textContent = option ? option.label : '';
        preview.hidden = !option;
      }

      function openDateFormatDialog() {
        const checkbox = dateFormatRow.querySelector('.mapping-toggle-checkbox');
        pushModal(overlay, () => createDateFormatDialog({
          initialValue: currentDateFormat === 'auto' ? 'MDY' : currentDateFormat,
          options: STATEMENT_DATE_FORMAT_OPTIONS,
          hints: STATEMENT_DATE_FORMAT_HINTS,
          onDone: (value) => {
            currentDateFormat = value;
            syncDateFormatPreview();
            returnToModal(overlay);
          },
          onCancel: () => {
            // 勾选后首次弹窗就取消（还没选过）：恢复不勾选，仍为自动
            if (currentDateFormat === 'auto' && checkbox.checked) {
              checkbox.checked = false;
              checkbox.dispatchEvent(new Event('change'));
            }
            returnToModal(overlay);
          }
        }));
      }

      // v3.2.37「模板表头字段不固定」：勾选后显示【字段配置】。设置存模板 variableHeaderConfig，不是映射行
      function renderVariableHeaderRow() {
        if (variableHeaderRow) return;
        const saved = payload.template.variableHeaderConfig;
        variableHeaderRow = renderMappingToggleRow(VARIABLE_HEADER_LABEL, {
          label: VARIABLE_HEADER_LABEL,
          tips: VARIABLE_HEADER_TIPS,
          checked: Boolean(saved && saved.enabled === true),
          checkedValue: '',
          uncheckedValue: '',
          buttonClass: 'mapping-variable-header-btn',
          buttonLabel: '字段配置',
          showButtonWhenChecked: true,
          mappingRow: false,
          onToggle: () => refreshVariableHeaderLabels(),
          onButtonClick: () => pushModal(overlay, () => createVariableHeaderDialog({
            headers: payload.template.headers,
            initialFields: currentVariableHeaderFields,
            onDone: (nextFields) => {
              currentVariableHeaderFields = nextFields;
              refreshVariableHeaderLabels();
              returnToModal(overlay);
            },
            onCancel: () => returnToModal(overlay)
          }))
        });
        variableHeaderRow.dataset.role = 'variable-header';
      }

      // v3.2.38「需要币种映射」：勾选后显示【映射设置】。设置存模板 currencyValueMappingConfig，不是映射行；余额账单模板同样提供
      function renderCurrencyValueMappingRow() {
        if (currencyValueMappingRow) return;
        const saved = payload.template.currencyValueMappingConfig;
        currencyValueMappingRow = renderMappingToggleRow(CURRENCY_VALUE_MAPPING_LABEL, {
          label: CURRENCY_VALUE_MAPPING_LABEL,
          tips: CURRENCY_VALUE_MAPPING_TIPS,
          checked: Boolean(saved && saved.enabled === true),
          checkedValue: '',
          uncheckedValue: '',
          buttonClass: 'mapping-currency-value-btn',
          buttonLabel: '映射设置',
          showButtonWhenChecked: true,
          mappingRow: false,
          onButtonClick: () => pushModal(overlay, () => createCurrencyValueMappingDialog({
            pairs: currentCurrencyValuePairs,
            onDone: (nextPairs) => {
              currentCurrencyValuePairs = cloneCurrencyValuePairs(nextPairs);
              setStatus('币种映射已暂存，点击【保存】后保存到模板', 'info');
              returnToModal(overlay);
            },
            onCancel: () => returnToModal(overlay)
          }))
        });
        currencyValueMappingRow.dataset.role = 'currency-value-mapping';
      }

      // 勾选状态、变动字段或模板类型变化后，按当前草稿重写本页各处的字段显示名；子弹窗打开时按同一份登记显示
      function refreshVariableHeaderLabels() {
        const headers = payload.template.headers;
        const active = Boolean(getRowToggle(variableHeaderRow)?.checked) && !isBalanceTemplateSelected();
        setVariableHeaderLabels(headers, active ? currentVariableHeaderFields : []);
        tbody.querySelectorAll('option[data-header-index]').forEach((option) => {
          option.textContent = templateFieldLabel(headers, headers[Number(option.dataset.headerIndex)]) || '(空白字段)';
        });
        logicValuePreviewUpdaters.concat(concatPreviewUpdaters).forEach((update) => update());
      }

      // 按字段区分发生额：勾选 = 是，勾选后显示【维护发生额映射关系】
      function renderAmountSplitToggleRow(fieldName) {
        const savedValue = String(savedMap.get(fieldName)?.mappedField || '');
        renderMappingToggleRow(fieldName, {
          label: fieldName,
          checked: savedValue === AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION,
          checkedValue: AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION,
          uncheckedValue: '',
          buttonClass: 'mapping-amount-split-manage-btn',
          buttonLabel: '维护发生额映射关系',
          showButtonWhenChecked: true,
          onToggle: () => applyAmountSplitMutualExclusion(),
          onButtonClick: () => openAmountSplitRulesDialog()
        });
      }

      // v3.2.22：「个性化映射设置」中的「特征值设置」——右侧【管理】打开特征值管理（原映射行内的【特征值管理】）。
      //   不是映射行：不写 data-template-field，collectMappingDraftFromTable 不收集；载荷没有「按字段区分发生额」（旧载荷）时不渲染。
      //   v3.2.28：不再紧跟「按字段区分发生额」，位置按名称字数排（见 orderPersonalizedMappingFields）。
      function renderFeatureFilterSettingRow() {
        const row = document.createElement('tr');
        row.className = 'mapping-setting-row';
        row.dataset.role = 'feature-filter-setting';
        row.innerHTML = `
          <td>${escapeHtml(FEATURE_FILTER_SETTING_LABEL)}</td>
          <td>
            <div class="mapping-field-editor">
              <button class="secondary-btn small feature-filter-manage-btn" type="button">管理</button>
            </div>
          </td>
        `;
        row.querySelector('.feature-filter-manage-btn').addEventListener('click', () => openFeatureFilterManager());
        tbody.appendChild(row);
      }

      // v3.2.19：原始账单预处理——「过滤账单」勾选后显示【规则设置】；「重复账单过滤」只有勾选框；与拆分/合并无关，始终可用
      // v3.2.21：「跨 Sheet 回填」勾选后显示【规则设置】
      function renderPreprocessRow(fieldName) {
        const savedValue = String(savedMap.get(fieldName)?.mappedField || '');
        if (fieldName === CROSS_SHEET_BACKFILL_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            checked: savedValue === '是',
            checkedValue: '是',
            uncheckedValue: '',
            buttonClass: 'cross-sheet-backfill-btn',
            buttonLabel: '规则设置',
            showButtonWhenChecked: true,
            onToggle: () => {},
            onButtonClick: () => openCrossSheetBackfillDialog()
          });
          return;
        }
        if (fieldName === DUPLICATE_ROW_FILTER_FIELD) {
          renderMappingToggleRow(fieldName, {
            label: fieldName,
            checked: savedValue === '是',
            checkedValue: '是',
            uncheckedValue: ''
          });
          return;
        }
        renderMappingToggleRow(fieldName, {
          label: fieldName,
          checked: savedValue === '是',
          checkedValue: '是',
          uncheckedValue: '',
          buttonClass: 'preprocess-row-filter-btn',
          buttonLabel: '规则设置',
          showButtonWhenChecked: true,
          onToggle: () => {},
          onButtonClick: () => openPreprocessRowFilterDialog()
        });
      }

      function renderBillSplitGroupRow(fieldName) {
        // 默认值：BILL_SPLIT_MERGE_FIELD 默认 '否'（存为空字符串 ''），REUSE_MODULE_FIELD 默认 '是'
        const savedValue = String(savedMap.get(fieldName)?.mappedField || '');
        if (fieldName === BILL_SPLIT_ROW_FILTER_FIELD) {
          // v3.2.19：根据字段值过滤账单——勾选后显示【过滤规则设置】；勾选时主映射的币种与发生额配置供未命中的行使用
          const row = renderMappingToggleRow(fieldName, {
            label: fieldName,
            checked: savedValue === '是',
            checkedValue: '是',
            uncheckedValue: '',
            buttonClass: 'bill-split-row-filter-btn',
            buttonLabel: '过滤规则设置',
            showButtonWhenChecked: true,
            onToggle: () => applyBillSplitMainMappingMutex(),
            onButtonClick: () => openBillSplitRowFilterDialog()
          });
          row.dataset.billSplitGroupField = 'true';
          return;
        }
        const isBillSplitMergeField = fieldName === BILL_SPLIT_MERGE_FIELD;
        const row = renderMappingToggleRow(fieldName, isBillSplitMergeField ? {
          label: '拆分/合并明细账单',
          checked: savedValue === '是',
          checkedValue: '是',
          uncheckedValue: '',
          buttonClass: 'bill-split-group-btn',
          buttonLabel: '拆分/合并账单映射关系管理',
          showButtonWhenChecked: true,
          onToggle: () => {
            // 入口切换撤销此前的打开意图，重新启用也须再次点击。
            ++billSplitRowsOpenRequest;
            applyBillSplitMainMappingMutex();
          },
          onButtonClick: () => openBillSplitRowsDialogFromMain()
        } : {
          // 复用：勾选 = 是；不复用（未勾选）时才需要单独设置拆分/合并映射，按钮在未勾选时显示
          label: fieldName,
          checked: savedValue !== '否',
          checkedValue: '是',
          uncheckedValue: '否',
          buttonClass: 'bill-split-group-btn',
          buttonLabel: '拆分/合并账单映射关系设置',
          showButtonWhenChecked: false,
          onToggle: () => {},
          onButtonClick: () => openBillSplitMappingsDialogFromMain()
        });
        row.dataset.billSplitGroupField = 'true';
      }

      async function openBillSplitRowsDialogFromMain() {
        const handle = modalBridge.host.getHandle(overlay);
        const entryButton = rowByField.get(BILL_SPLIT_MERGE_FIELD)?.querySelector('.bill-split-group-btn');
        if (!handle?.isTop() || entryButton?.disabled || entryButton?.hidden) return;
        const request = ++billSplitRowsOpenRequest;
        const writeEpoch = mappingWriteEpoch;
        let latest;
        try { latest = await api.templates.getBillSplitConfig(payload.template.id, { openRestoreSession: true }); }
        catch (error) { latest = { status: 'error', message: error?.message || '读取拆分配置失败' }; }
        // v3.2.21：读取时主进程已开启撤销会话并签发令牌；行管理窗口没有创建（请求失效、父层结束或开始写入等）时
        //   不会有 onDispose 结束会话，按回包令牌在这里结束（只结束该令牌所属的会话，不影响更新的打开请求）。
        const issuedRestoreToken = typeof latest?.restoreToken === 'string' ? latest.restoreToken : '';
        const releaseIssuedRestoreToken = () => {
          if (!issuedRestoreToken) return;
          try {
            Promise.resolve(api.templates.getBillSplitConfig(payload.template.id, { endRestoreSession: issuedRestoreToken })).catch(() => {});
          } catch (_error) { /* ignore */ }
        };
        if (!handle.isOpen() || !handle.isTop() || request !== billSplitRowsOpenRequest
          || writeEpoch !== mappingWriteEpoch || entryButton?.disabled || entryButton?.hidden) {
          releaseIssuedRestoreToken();
          return;
        }
        // 公共关闭不一定经过子层按钮回调；每次进入从 Main 重读，失败不采用旧行缓存。
        if (latest?.status !== 'success') {
          pushModal(handle, () => createAlertDialog(latest?.message || '读取拆分配置失败', { onConfirm: null }));
          return;
        }
        // v3.2.21：没有恢复令牌（现有配置结构异常，主进程无法签发）就无法履行【返回】撤销，不打开可即时写入的窗口
        if (typeof latest.restoreToken !== 'string' || !latest.restoreToken) {
          pushModal(handle, () => createAlertDialog('现有拆分/合并账单配置结构异常（如账单序号不连续），无法建立【返回】的撤销点，暂不能编辑。请核对模板后重新导入模板配置', { onConfirm: null }));
          return;
        }
        currentBillSplitRows = latest.billSplitRows || [];
        currentBillSplitAmountRules = latest.billSplitAmountRules || [];
        currentBillSplitMeta = latest.billSplitMeta || { signedAmountSourceField: '' };
        let rowsDialogCreated = false;
        try {
          pushModal(handle, () => {
            const rowsOverlay = createBillSplitRowsDialog({
              template: payload.template,
              initialRows: currentBillSplitRows,
              initialAmountRules: currentBillSplitAmountRules,
              initialBillSplitMeta: currentBillSplitMeta,
              // v3.2.21：字段映射特殊处理可选的模板字段（同拆分/合并账单映射关系设置，再排除账户号、币种、发生额、余额、BillDate）
              feeFieldMappingTemplateFields: buildFeeFieldMappingTemplateFields({
                targetFields: payload.targetFields || [],
                excludedFields: [...preprocessFields, ...advancedMappingFields, ...billSplitGroupFields]
              }),
              restoreToken: latest.restoreToken || null,
              onClose: async (returnScope) => {
                // Re-read the latest bill-split config from DB (行级落库保证一致)
                try {
                  // v3.2.21：撤销会话由行管理窗口释放时结束（见 createBillSplitRowsDialog），这里只重读配置
                  const latest = await api.templates.getBillSplitConfig(payload.template.id);
                  if (returnScope && !returnScope.isCurrent()) return;
                  if (latest && latest.status === 'success') {
                    currentBillSplitRows = latest.billSplitRows || [];
                    currentBillSplitAmountRules = latest.billSplitAmountRules || [];
                    currentBillSplitMeta = latest.billSplitMeta || { signedAmountSourceField: '' };
                  }
                } catch (_error) { /* ignore */ }
                if (returnScope && !returnScope.isCurrent()) return;
                returnToModal(overlay);
              }
            });
            // 创建后由窗口自己的 onDispose 结束会话（含挂载失败时宿主的释放）
            rowsDialogCreated = true;
            return rowsOverlay;
          });
        } finally {
          if (!rowsDialogCreated) releaseIssuedRestoreToken();
        }
      }

      function openBillSplitRowFilterDialog() {
        const entryButton = rowByField.get(BILL_SPLIT_ROW_FILTER_FIELD)?.querySelector('.bill-split-row-filter-btn');
        if (entryButton?.disabled || entryButton?.hidden) return;
        pushModal(overlay, () => createRowFilterRulesDialog({
          headers: payload.template.headers || [],
          initialRules: currentBillSplitRowFilterRules,
          tooltip: BILL_SPLIT_ROW_FILTER_TOOLTIP,
          onDone: (nextRules) => {
            currentBillSplitRowFilterRules = cloneRowFilterRules(nextRules);
            returnToModal(overlay);
          },
          onCancel: () => {
            returnToModal(overlay);
          }
        }));
      }

      // v3.2.35 存在Pending账单（弹窗见 dialogs/pending-bill.js）
      function openPendingBillSettings() {
        pushModal(overlay, () => createPendingBillSettingsDialog({
          headers: payload.template.headers || [],
          featureFilters: currentFeatureFilters,
          initialConfig: currentPendingBillConfig,
          kit: pendingBillKit,
          onDone: (nextConfig) => {
            currentPendingBillConfig = nextConfig;
            returnToModal(overlay);
          },
          onCancel: () => returnToModal(overlay)
        }));
      }

      function openPendingBillRecords() {
        pushModal(overlay, () => createPendingBillRecordsDialog({ templateId: payload.template.id, onClose: () => returnToModal(overlay) }));
      }

      function openPreprocessRowFilterDialog() {
        const entryButton = rowByField.get(PREPROCESS_ROW_FILTER_FIELD)?.querySelector('.preprocess-row-filter-btn');
        if (entryButton?.disabled || entryButton?.hidden) return;
        pushModal(overlay, () => createRowFilterRulesDialog({
          headers: payload.template.headers || [],
          initialRules: currentPreprocessRowFilterRules,
          tooltip: PREPROCESS_ROW_FILTER_TOOLTIP,
          singleDateFilter: { checked: currentPreprocessSingleDateFilter },
          onDone: (nextRules, { singleDateFilter = false } = {}) => {
            currentPreprocessRowFilterRules = cloneRowFilterRules(nextRules);
            currentPreprocessSingleDateFilter = singleDateFilter;
            returnToModal(overlay);
          },
          onCancel: () => {
            returnToModal(overlay);
          }
        }));
      }

      // v3.2.21：回填目标不能是发生额 / 余额 / 币种 / 账户所用的源列——这里按当前草稿的主映射先校验一遍；拆分、按字段区分
      //   发生额等在各自弹窗保存的配置由主进程 collectCrossSheetBackfillExcludedTargets 在保存时一并校验
      function collectCrossSheetBackfillExcludedTargets() {
        const headerSet = new Set((payload.template.headers || []).map((header) => String(header ?? '').trim()).filter(Boolean));
        const amountFields = new Set(['Credit Amount', 'Debit Amount', 'Balance', 'Currency', 'MerchantId', '按正负号拆分的发生额']);
        const excluded = new Set();
        collectMappingDraftFromTable(tbody).forEach((mapping) => {
          if (!amountFields.has(mapping.templateField)) return;
          // 字段筛选特征值：草稿中存的是特征值 id，实际读取的是该特征值的筛选字段（与主进程保存、生成时的排除规则一致）
          const fields = mapping.mappedField === FEATURE_FILTER_MAPPING_FIELD
            ? [findFeatureFilterById(currentFeatureFilters, getFeatureFilterRef(mapping))?.sourceField]
            : [mapping.mappedField].concat(mapping.mappedFields || []);
          fields
            .map((value) => String(value ?? '').trim())
            .filter((value) => headerSet.has(value))
            .forEach((value) => excluded.add(value));
        });
        // v3.2.27：明细+余额账单的「Balance（余额校验）」所选的列同样是余额源列（不是映射行，不在草稿里）
        const balanceCheckValue = selectedTemplateType() === 'detail-balance' && balanceCheckRow
          ? String(balanceCheckRow.querySelector('select').value || '').trim()
          : '';
        if (headerSet.has(balanceCheckValue)) excluded.add(balanceCheckValue);
        return Array.from(excluded);
      }

      function openCrossSheetBackfillDialog() {
        const entryButton = rowByField.get(CROSS_SHEET_BACKFILL_FIELD)?.querySelector('.cross-sheet-backfill-btn');
        if (entryButton?.disabled || entryButton?.hidden) return;
        pushModal(overlay, () => createCrossSheetBackfillDialog({
          headers: payload.template.headers || [],
          initialRule: currentCrossSheetBackfillRule,
          getExcludedTargetFields: collectCrossSheetBackfillExcludedTargets,
          onDone: (nextRule) => {
            currentCrossSheetBackfillRule = cloneCrossSheetBackfillRule(nextRule);
            returnToModal(overlay);
          },
          onCancel: () => {
            returnToModal(overlay);
          }
        }));
      }

      function openBillSplitMappingsDialogFromMain() {
        const draftMappings = collectMappingDraftFromTable(tbody);
        pushModal(overlay, () => createBillSplitMappingsDialog({
          template: payload.template,
          initialMappings: currentBillSplitMappings,
          mainTemplateMappings: draftMappings,
          // v3.2.19：打开映射弹窗时已保存的主映射（区分旧版直接引用「逻辑取值」列与刚选、尚未设置候补的逻辑取值）
          savedMainMappings: Array.isArray(payload.mappings) ? payload.mappings : [],
          headers: payload.template.headers || [],
          targetFields: (payload.targetFields || []).slice(),
          preprocessFields: preprocessFields.slice(),
          advancedMappingFields: advancedMappingFields.slice(),
          billSplitGroupFields: billSplitGroupFields.slice(),
          // v3.2.18：与主映射共用特征值列表；v3.2.22 起特征值只在主弹窗「特征值设置 →【管理】」维护，拆分弹窗只选用
          featureFilters: currentFeatureFilters,
          onDone: (nextMappings) => {
            currentBillSplitMappings = nextMappings.map((m) => ({ ...m }));
            returnToModal(overlay);
          },
          onCancel: () => {
            returnToModal(overlay);
          }
        }));
      }

      function getRowToggle(row) {
        return row?.querySelector('.mapping-toggle-checkbox') || null;
      }

      function isBillSplitMergeEnabledInTable() {
        return Boolean(getRowToggle(rowByField.get(BILL_SPLIT_MERGE_FIELD))?.checked);
      }

      // v3.2.19：开启拆分且勾选根据字段值过滤账单时，未命中的行走主映射，主映射的币种与发生额不再与拆分互斥
      function isBillSplitRowFilterEnabledInTable() {
        return isBillSplitMergeEnabledInTable()
          && Boolean(getRowToggle(rowByField.get(BILL_SPLIT_ROW_FILTER_FIELD))?.checked);
      }

      function isBillSplitMainMappingMutexActive() {
        return isBillSplitMergeEnabledInTable() && !isBillSplitRowFilterEnabledInTable();
      }

      // 根据字段值过滤账单只在开启拆分时可用；未开启时置灰，已存的勾选保留但不生效
      function syncBillSplitRowFilterRow() {
        const row = rowByField.get(BILL_SPLIT_ROW_FILTER_FIELD);
        const toggle = getRowToggle(row);
        if (!row || !toggle) return;
        const available = isBillSplitMergeEnabledInTable();
        toggle.disabled = !available;
        row.querySelectorAll('.bill-split-row-filter-btn').forEach((button) => { button.disabled = !available; });
        row.classList.toggle('mapping-row-mutex-disabled', !available);
        if (available) row.removeAttribute('title');
        else row.setAttribute('title', '请先勾选「拆分/合并明细账单」');
      }

      function applyBillSplitMainMappingMutex() {
        syncBillSplitRowFilterRow();
        applyBillSplitMergeMutualExclusion(isBillSplitMainMappingMutexActive());
      }

      // v3.2.18：特征值新增、改名、删除后刷新各行「选择特征值」的选项（保留已选）
      // v3.2.21：同时刷新逻辑取值的候补预览（特征值改名）
      function refreshFeatureValueSelects() {
        tbody.querySelectorAll('.mapping-feature-value-select').forEach((select) => {
          renderFeatureFilterOptions(select, currentFeatureFilters, select.value);
        });
        logicValuePreviewUpdaters.forEach((update) => update());
      }

      function openFeatureFilterManager() {
        pushModal(overlay, () => createFeatureFilterManagerDialog({
          templateId: payload.template.id,
          headers: payload.template.headers || [],
          featureFilters: currentFeatureFilters,
          resultUncertain: featureFilterResultUncertain,
          getUsage: () => collectPendingBillFeatureUsage(currentPendingBillConfig, collectFeatureFilterUsage(
            currentBillSplitMappings,
            FEATURE_FILTER_SPLIT_USAGE_SUFFIX,
            collectFeatureFilterUsage(collectMappingDraftFromTable(tbody))
          )),
          onResultUncertain: () => {
            featureFilterResultUncertain = true;
          },
          onChange: (nextFeatureFilters) => {
            currentFeatureFilters = cloneFeatureFilters(nextFeatureFilters);
            featureFilterResultUncertain = false;
            refreshFeatureValueSelects();
          },
          onClose: () => {
            returnToModal(overlay);
          }
        }));
      }

      function applyAmountSplitMutualExclusion() {
        // 若 bill-split-merge 已启用（且未根据字段值过滤账单），4 方互斥由 applyBillSplitMergeMutualExclusion 全权管理，
        // 此处跳过，避免覆盖其设置的 disabled 状态（Fix #3）
        if (isBillSplitMainMappingMutexActive()) {
          return;
        }

        const amountSplitRow = rowByField.get(AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD);
        const amountSplitToggle = getRowToggle(amountSplitRow);
        const amountSplitEnabled = Boolean(amountSplitToggle?.checked);

        const signedAmountRow = rowByField.get('按正负号拆分的发生额');
        const signedAmountSelect = signedAmountRow?.querySelector('.mapping-select');
        const signedAmountEnabled = signedAmountSelect
          && signedAmountSelect.value !== '';

        const creditRow = rowByField.get('Credit Amount');
        const creditSelect = creditRow?.querySelector('.mapping-select');

        const debitRow = rowByField.get('Debit Amount');
        const debitSelect = debitRow?.querySelector('.mapping-select');

        // 判定当前哪个模式被激活（3 选 1：按字段区分 / 按正负号 / 无）
        // Credit/Debit 直接映射是默认状态，不算独立模式，不触发互斥锁
        const activeMode = amountSplitEnabled ? 'amountSplit'
          : signedAmountEnabled ? 'signed'
          : 'none';

        // 按字段区分发生额 = 是 → 禁用 Credit / Debit / 按正负号
        // 按正负号拆分有值 → 禁用 Credit / Debit / 按字段区分
        // 无 → 全部启用

        function setRowDisabled(row, control, disabled) {
          if (!row || !control) return;
          // v3.2.16：互斥禁用时「选择特征值」随下拉框一起禁用
          const featureValueSelect = row.querySelector('.mapping-feature-value-select');
          // v3.2.19：逻辑取值的【设置】同样随行禁用
          const logicValueButton = row.querySelector('.mapping-logic-value-btn');
          if (disabled) {
            row.classList.add('mapping-row-mutex-disabled');
            control.disabled = true;
            if (featureValueSelect) featureValueSelect.disabled = true;
            if (logicValueButton) logicValueButton.disabled = true;
          } else {
            row.classList.remove('mapping-row-mutex-disabled');
            control.disabled = false;
            if (featureValueSelect) featureValueSelect.disabled = false;
            if (logicValueButton) logicValueButton.disabled = false;
          }
        }

        if (activeMode === 'amountSplit') {
          setRowDisabled(creditRow, creditSelect, true);
          setRowDisabled(debitRow, debitSelect, true);
          setRowDisabled(signedAmountRow, signedAmountSelect, true);
          setRowDisabled(amountSplitRow, amountSplitToggle, false);
        } else if (activeMode === 'signed') {
          setRowDisabled(creditRow, creditSelect, true);
          setRowDisabled(debitRow, debitSelect, true);
          setRowDisabled(signedAmountRow, signedAmountSelect, false);
          setRowDisabled(amountSplitRow, amountSplitToggle, true);
        } else {
          // none — 全部启用
          setRowDisabled(creditRow, creditSelect, false);
          setRowDisabled(debitRow, debitSelect, false);
          setRowDisabled(signedAmountRow, signedAmountSelect, false);
          setRowDisabled(amountSplitRow, amountSplitToggle, false);
        }
      }

      // v1.4.9: 4 方互斥 UI 侧 — 开启「是否拆分/合并明细账单」时 disabled + 清空其它 5 行
      // Currency / Credit Amount / Debit Amount / 按正负号拆分的发生额 / 按字段区分发生额
      // onlyFields（v3.2.24）：只处理其中的字段——勾选余额账单模板时只解除 Currency 的禁用，其余隐藏行不动
      function applyBillSplitMergeMutualExclusion(enabled, { onlyFields = null } = {}) {
        const mutexFields = [
          'Currency',
          'Credit Amount',
          'Debit Amount',
          '按正负号拆分的发生额',
          '按字段区分发生额'
        ].filter((targetField) => !onlyFields || onlyFields.includes(targetField));
        mutexFields.forEach((targetField) => {
          const targetRow = rowByField.get(targetField);
          if (!targetRow) return;
          // v3.2.19：按字段区分发生额为勾选框，其余为下拉框
          const targetToggle = getRowToggle(targetRow);
          const targetSelect = targetToggle || targetRow.querySelector('.mapping-select');
          if (!targetSelect) return;

          if (enabled) {
            if (targetToggle) {
              if (targetToggle.checked) {
                // 取消勾选并同步隐藏【维护发生额映射关系】
                targetToggle.checked = false;
                targetToggle.dispatchEvent(new Event('change'));
              }
            } else {
              targetSelect.value = '';
              // 程序清空不触发 change：同步隐藏该行的【设置】等编辑器，保存只按当前（已清空的）映射值
              const syncEditor = editorSyncByRow.get(targetRow);
              if (syncEditor) syncEditor();
            }
            targetSelect.disabled = true;
            targetRow.classList.add('mapping-row-mutex-disabled', 'bill-split-merge-disabled');
            targetRow.setAttribute('title', '已开启拆分/合并明细账单，本字段不可用');
            // 显式禁用该行的所有按钮（big-account 维护 / 发生额规则管理 / concat trigger 等）
            targetRow.querySelectorAll('button').forEach((btn) => {
              btn.disabled = true;
              btn.dataset.billSplitMergeDisabled = 'true';
            });
          } else {
            targetSelect.disabled = false;
            targetRow.classList.remove('bill-split-merge-disabled', 'mapping-row-mutex-disabled');
            targetRow.removeAttribute('title');
            // 恢复按钮状态（只恢复被 bill-split-merge 禁用的按钮）
            targetRow.querySelectorAll('button[data-bill-split-merge-disabled="true"]').forEach((btn) => {
              btn.disabled = false;
              delete btn.dataset.billSplitMergeDisabled;
            });
          }
        });
        // 禁用时不重新调用 amount-split mutex（它会在 isBillSplitMergeEnabledInTable 返回 true 时 noop）；
        // 解除时重新评估 amount-split mutex，保证 Credit/Debit/按正负号的禁用状态与「按字段区分发生额」一致
        if (!enabled && !onlyFields) {
          applyAmountSplitMutualExclusion();
        }
      }

      async function openAmountSplitRulesDialog() {
        const draftMappings = collectMappingDraftFromTable(tbody);
        pushModal(overlay, () => createAmountSplitRulesDialog({
          template: payload.template,
          initialRules: currentAmountSplitRules,
          onDone: (nextRules) => {
            currentAmountSplitRules = nextRules.map((rule) => ({ ...rule }));
            returnToModal(overlay);
          },
          onCancel: () => {
            returnToModal(overlay);
          }
        }));
      }

      applyAmountSplitMutualExclusion();

      // 初始化：若模板当前已启用「是否拆分/合并明细账单 = 是」且未根据字段值过滤账单，立即应用 4 方互斥（disabled + 清空）
      syncBillSplitRowFilterRow();
      if (isBillSplitMainMappingMutexActive()) {
        applyBillSplitMergeMutualExclusion(true);
      }

      // 「币种取自账单内容」勾选时 Currency 按每行取值，「取清结算系统银行账户信息表」也要映射 Currency（不勾选时由大账号决定，隐藏）
      const rowCurrencyToggle = () => rowByField.get(ROW_CURRENCY_FROM_CONTENT_FIELD)?.querySelector('.mapping-toggle-checkbox');
      function syncMerchantIdDependentRows() {
        const merchantRow = rowByField.get('MerchantId');
        const currencyRow = rowByField.get('Currency');
        const merchantSelect = merchantRow?.querySelector('.mapping-select');
        const isManagedByBigAccount = getSelectValues(merchantSelect)[0] === MERCHANT_ID_SELF_INPUT_OPTION;

        if (currencyRow) {
          currencyRow.hidden = Boolean(isManagedByBigAccount) && !rowCurrencyToggle()?.checked;
        }
      }

      const merchantSelect = rowByField.get('MerchantId')?.querySelector('.mapping-select');
      merchantSelect?.addEventListener('change', syncMerchantIdDependentRows);
      rowCurrencyToggle()?.addEventListener('change', syncMerchantIdDependentRows);
      syncMerchantIdDependentRows();
      syncBalanceTemplateRows();

      // v3.2.19：【返回】与 × 一致，放弃未保存的编辑并回到模板管理
      const closeToTemplateManager = () => {
        replaceModal(overlay, () => createTemplateManagerDialog({ expandChannelId: templateChannelId }));
      };
      dialog.querySelector('.icon-close').addEventListener('click', closeToTemplateManager);
      dialog.querySelector('[data-action="back"]').addEventListener('click', closeToTemplateManager);

      dialog.querySelector('[data-action="done"]').addEventListener('click', async () => {
        // v3.2.15（D3）：不再校验子模板名包含渠道名。
        const channelAssignment = buildChannelAssignment();
        if (channelAssignment && channelAssignment.error) {
          pushAlert(overlay, () => createAlertDialog(channelAssignment.error, { onConfirm: null }));
          return;
        }
        const sharedCurrent = currentSharedDraft();
        const sharedLocations = sharedCurrent ? (sharedCurrent.draft.checked ? sharedCurrent.draft.locations.slice() : []) : null;
        if (sharedCurrent && sharedCurrent.draft.checked && !sharedLocations.length) {
          pushAlert(overlay, () => createAlertDialog('请选择共用该模板的地区，或取消勾选「不同地区共用该模板」', { onConfirm: null }));
          return;
        }
        // v3.2.16：拆分/合并且不复用模块映射时主映射不生效，主映射里残留的该值不要求选特征值（拆分映射由后端校验）
        // v3.2.19：根据字段值过滤账单时未命中的行走主映射，主映射照常检查
        // v3.2.24：余额账单模板只提交四个字段的映射
        const balanceTemplateSelected = isBalanceTemplateSelected();
        // v3.2.27：明细+余额账单须先为「Balance（余额校验）」选好账单里的余额列（主进程同样校验）
        const savedTemplateType = selectedTemplateType();
        const balanceCheckField = savedTemplateType === 'detail-balance' && balanceCheckRow
          ? String(balanceCheckRow.querySelector('select').value || '')
          : '';
        if (savedTemplateType === 'detail-balance' && !balanceCheckField) {
          pushAlert(overlay, () => createAlertDialog('请为「Balance（余额校验）」选择账单中的余额列', { onConfirm: null }));
          return;
        }
        const collectDraft = () => {
          const draft = collectMappingDraftFromTable(tbody);
          return balanceTemplateSelected
            ? draft.filter((mapping) => BALANCE_TEMPLATE_FIELDS.includes(mapping.templateField))
            : draft;
        };
        const featureFilterDraft = collectDraft();
        const splitMappingsEffective = featureFilterDraft.some((m) => m.templateField === BILL_SPLIT_MERGE_FIELD && m.mappedField === '是')
          && featureFilterDraft.some((m) => m.templateField === REUSE_MODULE_FIELD && m.mappedField === '否');
        const featureFilterMissing = splitMappingsEffective && !isBillSplitRowFilterEnabledInTable()
          ? ''
          : findFeatureFilterMissingMessage(featureFilterDraft, currentFeatureFilters);
        if (featureFilterMissing) {
          pushAlert(overlay, () => createAlertDialog(escapeHtml(featureFilterMissing), { onConfirm: null }));
          return;
        }
        // v3.2.19：逻辑取值须先在【设置】中选好候补字段（主进程同样校验）
        const logicValueMissing = findLogicValueMissingMessage(featureFilterDraft, payload.template.headers, payload.mappings);
        if (logicValueMissing) {
          pushAlert(overlay, () => createAlertDialog(escapeHtml(logicValueMissing), { onConfirm: null }));
          return;
        }

        const handle = writeScope.begin();
        if (!handle) return;
        const draftMappings = collectDraft();

        const saveMappings = async (mappings) => {
          const result = await api.templates.saveMappings({
            templateId: payload.template.id,
            mappings,
            bigAccounts: cloneBigAccountItems(currentBigAccounts),
            fixedAssignments: currentFixedAssignments,
            currencyBigAccounts: cloneCurrencyBigAccountPairs(currentCurrencyBigAccounts),
            billSplitRowFilterRules: cloneRowFilterRules(currentBillSplitRowFilterRules),
            preprocessRowFilterRules: cloneRowFilterRules(currentPreprocessRowFilterRules),
            preprocessSingleDateFilter: currentPreprocessSingleDateFilter,
            ...(rowByField.has(PENDING_BILL_FIELD) ? { pendingBillConfig: currentPendingBillConfig || {} } : {}),
            // v3.2.21：模板日期格式（没有渲染「日期格式」行时不提交，保持原值）
            ...(dateFormatRow ? { dateFormat: currentDateFormat } : {}),
            // v3.2.37：「模板表头字段不固定」，未勾选时保留变动字段草稿；余额账单模板不提供，不提交、保持原值
            ...(variableHeaderRow && !balanceTemplateSelected ? {
              variableHeaderConfig: { enabled: getRowToggle(variableHeaderRow).checked, fields: currentVariableHeaderFields.map((field) => ({ ...field })) }
            } : {}),
            // v3.2.38：「需要币种映射」，未勾选时保留已填内容；勾选了却没有填写由主进程拒绝
            ...(currencyValueMappingRow ? {
              currencyValueMappingConfig: { enabled: getRowToggle(currencyValueMappingRow).checked, pairs: cloneCurrencyValuePairs(currentCurrencyValuePairs) }
            } : {}),
            // v3.2.21：未设置时传 {}，勾选了却没有设置由主进程拒绝；未勾选时保留草稿
            crossSheetBackfillRule: cloneCrossSheetBackfillRule(currentCrossSheetBackfillRule) || {},
            preserveOwn: true,
            templateType: savedTemplateType,
            balanceCheckField,
            ...(channelAssignment ? { channel: channelAssignment } : {}),
            ...(sharedLocations ? { sharedLocations } : {})
          });

          setStatus(result.message, result.status === 'success' ? 'success' : 'error', {
            errorReportReady: Boolean(result.errorReportReady)
          });

          if (result.status === 'success') {
            savedChannelId = result.template ? (Number(result.template.channelId || 0) || null) : templateChannelId;
            if (result.headerEncodingFixNeeded) {
              headerEncodingFix = { templateId: payload.template.id, templateName: result.template.name, doubtfulHeaders: result.doubtfulHeaders };
            }
            await refreshTemplates();
            return true;
          }

          if (Array.isArray(result.detailLines) && result.detailLines.length) {
            const alertHtml = [result.message, ...result.detailLines].map((line) => escapeHtml(line)).join('<br>');
            pushAlert(overlay, () => createAlertDialog(alertHtml, { onConfirm: null }));
            return false;
          }
          pushAlert(overlay, () => createAlertDialog(result.message, {
            onConfirm: null
          }));
        };

        let returnToManager = false;
        let savedChannelId = templateChannelId;
        // v3.2.38：勾选了「原始账单为CP932 编码」、列名还是乱码时，回到模板管理后接着提示改正
        let headerEncodingFix = null;
        try {
          returnToManager = await saveMappings(draftMappings);
        } catch (error) {
          console.error(error);
          setStatus('模板映射保存失败，请查看控制台', 'error');
          pushAlert(overlay, () => createAlertDialog(error.message || '模板映射保存失败'));
        } finally { writeScope.finish(handle); }
        if (returnToManager && writeScope.isCurrent(handle)) {
          const { handle: manager } = replaceModal(handle, () => createTemplateManagerDialog({ expandChannelId: savedChannelId }));
          if (headerEncodingFix && manager) {
            pushModal(manager, () => createHeaderEncodingFixPromptDialog(manager, { ...headerEncodingFix, channelId: savedChannelId }));
          }
        }
      });

      dialog.addEventListener('mousedown', (event) => {
        if (!event.target.closest('.concat-field-picker')) {
          dialog.querySelectorAll('.concat-picker-panel:not([hidden])').forEach((panel) => {
            panel.hidden = true;
          });
        }
        if (!event.target.closest('.shared-location-picker')) setSharedPanelOpen(false);
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    function createAmountSplitRulesDialog({ template, initialRules = [], context = 'main', saveRules, onDone, onCancel }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card amount-split-rules-card';

      const fallbackRules = [
        { targetField: 'Credit Amount', conditionField: '', conditionValue: '', mappedField: '', rowIndex: 0 },
        { targetField: 'Debit Amount', conditionField: '', conditionValue: '', mappedField: '', rowIndex: 1 }
      ];
      const seededRules = initialRules && initialRules.length
        ? initialRules
        : fallbackRules;
      const creditRule = seededRules.find((rule) => rule.targetField === 'Credit Amount') || fallbackRules[0];
      const debitRule = seededRules.find((rule) => rule.targetField === 'Debit Amount') || fallbackRules[1];

      const headers = Array.isArray(template.headers) ? template.headers : [];
      const headerOptions = ['<option value=""></option>']
        .concat(headers.map((header) => `<option value="${escapeHtml(header)}">${escapeHtml(templateFieldLabel(headers, header) || '(空白字段)')}</option>`))
        .join('');

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">发生额映射关系管理</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="amount-split-rules-body">
          <table class="data-table">
            <thead>
              <tr>
                <th>目标字段</th>
                <th>判断字段</th>
                <th>判断字段值</th>
                <th>发生额字段</th>
              </tr>
            </thead>
            <tbody>
              <tr class="amount-split-rule-row" data-target-field="Credit Amount">
                <td>Credit Amount</td>
                <td><select class="mapping-select rule-condition-field">${headerOptions}</select></td>
                <td><input class="mapping-text-input rule-condition-value" type="text" spellcheck="false" /></td>
                <td><select class="mapping-select rule-mapped-field">${headerOptions}</select></td>
              </tr>
              <tr class="amount-split-rule-row" data-target-field="Debit Amount">
                <td>Debit Amount</td>
                <td><select class="mapping-select rule-condition-field">${headerOptions}</select></td>
                <td><input class="mapping-text-input rule-condition-value" type="text" spellcheck="false" /></td>
                <td><select class="mapping-select rule-mapped-field">${headerOptions}</select></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
          <button class="primary-btn small" type="button" data-action="done">保存</button>
        </div>
      `;

      const rowByTarget = new Map();
      dialog.querySelectorAll('tr[data-target-field]').forEach((row) => {
        rowByTarget.set(row.dataset.targetField, row);
      });

      function applyRuleToRow(targetField, rule) {
        const row = rowByTarget.get(targetField);
        if (!row) return;
        row.querySelector('.rule-condition-field').value = rule.conditionField || '';
        row.querySelector('.rule-condition-value').value = rule.conditionValue || '';
        row.querySelector('.rule-mapped-field').value = rule.mappedField || '';
      }

      applyRuleToRow('Credit Amount', creditRule);
      applyRuleToRow('Debit Amount', debitRule);

      function collectRules() {
        const collected = [];
        ['Credit Amount', 'Debit Amount'].forEach((targetField, index) => {
          const row = rowByTarget.get(targetField);
          if (!row) return;
          collected.push({
            targetField,
            conditionField: String(row.querySelector('.rule-condition-field').value || '').trim(),
            conditionValue: String(row.querySelector('.rule-condition-value').value || '').trim(),
            mappedField: String(row.querySelector('.rule-mapped-field').value || '').trim(),
            rowIndex: index
          });
        });
        return collected;
      }

      function validateCollectedRulesClientSide(rules) {
        const errors = [];
        rules.forEach((rule) => {
          if (!rule.conditionField) {
            errors.push(`${rule.targetField}：请选择判断字段`);
          }
          if (rule.conditionValue === '') {
            errors.push(`${rule.targetField}：请填写判断字段值`);
          } else if (looksLikeRegexLiteral(rule.conditionValue) && !parseRegexLiteral(rule.conditionValue)) {
            errors.push(`${rule.targetField}：正则表达式语法错误 ${rule.conditionValue}`);
          }
          if (!rule.mappedField) {
            errors.push(`${rule.targetField}：请选择发生额字段`);
          }
          if (rule.conditionField && rule.mappedField && rule.conditionField === rule.mappedField) {
            errors.push(`${rule.targetField}：条件字段与目标字段不能相同`);
          }
        });
        return errors;
      }

      const writeScope = createDialogWriteScope(overlay, dialog);
      function cancelRules() {
        const closed = closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
        if (closed.status === 'closed' && typeof onCancel === 'function') onCancel();
      }
      dialog.querySelector('.icon-close').addEventListener('click', cancelRules);
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', cancelRules);
      dialog.querySelector('[data-action="done"]').addEventListener('click', async () => {
        const rules = collectRules();
        const errors = validateCollectedRulesClientSide(rules);
        if (errors.length) {
          pushAlert(overlay, () => createAlertDialog(errors.join('<br/>'), { onConfirm: null }));
          return;
        }
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          // bill-split 的写入由调用方提供，不能落到主模板发生额规则表。
          result = context === 'bill-split'
            ? (saveRules ? await saveRules(rules) : { status: 'success' })
            : await api.templates.saveAmountSplitRules({ templateId: template.id, rules });
        } catch (error) {
          console.error(error);
          result = { status: 'error', message: '保存失败，请查看控制台' };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result?.status === 'success') {
          const closed = closeModal(overlay, { status: 'submitted', value: rules });
          if (closed.status === 'closed' && typeof onDone === 'function') onDone(rules);
        } else {
          pushAlert(overlay, () => createAlertDialog(result?.message || '保存失败', { onConfirm: null }));
        }
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v1.4.9 弹框 1: 拆分/合并账单映射关系设置 ====================
    // TechDoc §7.2 / PRD §4.2
    function createBillSplitMappingsDialog({
      template,
      initialMappings = [],
      mainTemplateMappings = [],
      savedMainMappings = [],
      headers = [],
      targetFields = [],
      preprocessFields = [],
      advancedMappingFields = [],
      billSplitGroupFields = [],
      featureFilters = [],
      onDone,
      onCancel
    }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card bill-split-mappings-card';
      // v3.2.18：与主映射共用特征值列表；v3.2.22 起本弹窗只选用，特征值在主弹窗「特征值设置 →【管理】」维护。
      const currentFeatureFilters = cloneFeatureFilters(featureFilters);

      // 模板字段列表 = targetFields 排除 Currency / Credit Amount / Debit Amount + 高级字段 + bill-split group 字段
      const excludeFields = new Set([
        'Currency',
        'Credit Amount',
        'Debit Amount',
        ...preprocessFields,
        ...advancedMappingFields,
        ...billSplitGroupFields
      ]);
      const displayTargetFields = (targetFields || []).filter((f) => !excludeFields.has(f));

      // 可变 state: 每个模板字段对应的 mappedField / mappedFields
      // Balance 字段默认值为 BALANCE_DISABLED_OPTION（与主表格一致）
      let currentDialogMappings = displayTargetFields.map((f) => {
        const existing = (initialMappings || []).find((m) => m.templateField === f);
        const defaultMappedField = f === 'Balance' ? BALANCE_DISABLED_OPTION : '';
        return {
          templateField: f,
          mappedField: existing ? String(existing.mappedField || '') : defaultMappedField,
          mappedFields: existing && Array.isArray(existing.mappedFields) ? existing.mappedFields.slice() : []
        };
      });

      const headerOptions = (headers || []).map((header) => {
        const escapedHeader = escapeHtml(templateFieldLabel(headers, header) || '(空白字段)');
        const value = escapeHtml(header);
        return `<option value="${value}">${escapedHeader}</option>`;
      });

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">拆分/合并账单映射关系设置</div>
          <div class="bill-split-mappings-header-actions">
            <button class="secondary-btn small" type="button" data-action="import-main">导入当前映射关系</button>
            <button class="icon-close" type="button">×</button>
          </div>
        </div>
        <div class="table-wrapper bill-split-mappings-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>模板字段</th>
                <th>映射字段</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="done">完成</button>
        </div>
      `;

      const tbody = dialog.querySelector('tbody');

      function rerenderTable() {
        tbody.replaceChildren();
        currentDialogMappings.forEach((entry) => {
          const row = document.createElement('tr');
          row.dataset.templateField = entry.templateField;

          const isBalanceField = entry.templateField === 'Balance';
          const isCurrencyLike = entry.templateField === 'Currency';
          const supportsMultiSelect = !isCurrencyLike && !isBalanceField;

          let selectOptions;
          if (isBalanceField) {
            // Balance 字段选项与主表格一致：禁用 / 通过发生额计算 / headers
            selectOptions = [
              `<option value="${BALANCE_DISABLED_OPTION}">${BALANCE_DISABLED_OPTION}</option>`,
              `<option value="${BALANCE_CALCULATED_OPTION}">${BALANCE_CALCULATED_OPTION}</option>`
            ].concat(headerOptions).join('');
          } else {
            selectOptions = ['<option value=""></option>']
              .concat(supportsMultiSelect ? [`<option value="${CONCAT_FIELDS_MAPPING_FIELD}">${CONCAT_FIELDS_MAPPING_FIELD}</option>`] : [])
              .concat(supportsMultiSelect ? [`<option value="${FEATURE_FILTER_MAPPING_FIELD}">${FEATURE_FILTER_MAPPING_FIELD}</option>`] : [])
              .concat(headerOptions)
              .join('');
          }

          row.innerHTML = `
            <td>${escapeHtml(entry.templateField)}</td>
            <td>
              <div class="mapping-field-editor">
                <select class="mapping-select bill-split-mapping-select">${selectOptions}</select>
                ${supportsMultiSelect ? `
                <span class="mapping-feature-value-label" hidden>选择特征值</span>
                <select class="mapping-select mapping-feature-value-select" hidden></select>
                ` : ''}
                ${supportsMultiSelect ? `
                <div class="concat-field-picker" hidden>
                  <button class="concat-picker-trigger secondary-btn small" type="button">选择字段</button>
                  <div class="concat-picker-panel" hidden></div>
                  <div class="concat-preview-wrapper">
                    <span class="concat-order-label">当前拼接顺序：</span>
                    <span class="concat-preview" title=""></span>
                  </div>
                </div>
                ` : ''}
              </div>
            </td>
          `;

          const select = row.querySelector('.bill-split-mapping-select');
          const featureValueLabel = row.querySelector('.mapping-feature-value-label');
          const featureValueSelect = row.querySelector('.mapping-feature-value-select');
          const concatPicker = row.querySelector('.concat-field-picker');
          const concatTrigger = row.querySelector('.concat-picker-trigger');
          const concatPanel = row.querySelector('.concat-picker-panel');
          const concatPreview = row.querySelector('.concat-preview');
          let concatSelectedFields = Array.isArray(entry.mappedFields) ? entry.mappedFields.slice() : [];
          const isConcatInitial = entry.mappedField === CONCAT_FIELDS_MAPPING_FIELD && concatSelectedFields.length > 0;

          select.value = isConcatInitial ? CONCAT_FIELDS_MAPPING_FIELD : (entry.mappedField || '');
          if (!isConcatInitial) ensureStaleFieldOption(select, entry.mappedField, entry.templateField);
          // v3.2.18：特征值选择存于 entry.featureFilterRef，切走映射值再切回时保留；保存时写入 mappedFields
          if (entry.featureFilterRef === undefined) {
            entry.featureFilterRef = entry.mappedField === FEATURE_FILTER_MAPPING_FIELD ? getFeatureFilterRef(entry) : '';
          }
          renderFeatureFilterOptions(featureValueSelect, currentFeatureFilters, entry.featureFilterRef);

          function updateConcatPreviewText() {
            if (!concatPreview) return;
            const previewText = concatSelectedFields.map((field) => templateFieldLabel(headers, field)).join(' ');
            concatPreview.textContent = previewText.length > 120 ? previewText.slice(0, 120) + '......' : previewText;
            concatPreview.title = previewText;
          }

          function renderConcatOptions() {
            if (!concatPanel) return;
            concatPanel.replaceChildren();
            listConcatPanelFields(headers, concatSelectedFields).forEach(({ field: header, stale }) => {
              const option = document.createElement('div');
              option.className = stale ? 'concat-picker-option is-stale' : 'concat-picker-option';
              const checkbox = document.createElement('input');
              checkbox.type = 'checkbox';
              checkbox.checked = concatSelectedFields.includes(header);
              const indexSpan = document.createElement('span');
              indexSpan.className = 'concat-picker-index';
              const selectedIdx = concatSelectedFields.indexOf(header);
              indexSpan.textContent = selectedIdx >= 0 ? `${selectedIdx + 1}.` : '';
              const nameSpan = document.createElement('span');
              nameSpan.textContent = stale ? `${header}（已删除）` : (templateFieldLabel(headers, header) || '(空白字段)');
              option.append(checkbox, indexSpan, nameSpan);
              option.addEventListener('click', (event) => {
                if (event.target === checkbox) return;
                checkbox.checked = !checkbox.checked;
                checkbox.dispatchEvent(new Event('change'));
              });
              checkbox.addEventListener('change', () => {
                if (checkbox.checked) {
                  if (!concatSelectedFields.includes(header)) concatSelectedFields.push(header);
                } else {
                  concatSelectedFields = concatSelectedFields.filter((h) => h !== header);
                }
                entry.mappedFields = concatSelectedFields.slice();
                renderConcatOptions();
                updateConcatPreviewText();
              });
              concatPanel.appendChild(option);
            });
          }

          if (concatTrigger) {
            concatTrigger.addEventListener('click', () => {
              const isOpen = !concatPanel.hidden;
              concatPanel.hidden = isOpen;
              if (!isOpen) renderConcatOptions();
            });
          }

          if (featureValueSelect) {
            featureValueSelect.addEventListener('change', () => {
              entry.featureFilterRef = featureValueSelect.value;
              syncFeatureFilterRef();
              featureValueSelect.title = describeFeatureFilter(findFeatureFilterById(currentFeatureFilters, featureValueSelect.value));
            });
          }

          function syncFeatureFilterRef() {
            if (select.value === FEATURE_FILTER_MAPPING_FIELD) {
              entry.mappedFields = entry.featureFilterRef ? [entry.featureFilterRef] : [];
            }
          }

          function syncEditorState() {
            const isConcatMode = select.value === CONCAT_FIELDS_MAPPING_FIELD;
            const isFeatureFilterMode = select.value === FEATURE_FILTER_MAPPING_FIELD;
            if (featureValueSelect) {
              featureValueLabel.hidden = !isFeatureFilterMode;
              featureValueSelect.hidden = !isFeatureFilterMode;
            }
            if (concatPicker) concatPicker.hidden = !isConcatMode;
            if (isConcatMode) {
              // v3.2.18：从「字段筛选特征值」切来时 mappedFields 里是特征值 id，按拼接选择重置
              entry.mappedFields = concatSelectedFields.slice();
            } else {
              concatSelectedFields = [];
              entry.mappedFields = [];
              updateConcatPreviewText();
              if (concatPanel) concatPanel.hidden = true;
            }
            syncFeatureFilterRef();
          }

          select.addEventListener('change', () => {
            entry.mappedField = select.value;
            syncEditorState();
          });

          if (isConcatInitial) {
            updateConcatPreviewText();
          }
          syncEditorState();
          tbody.appendChild(row);
        });
      }

      function validateLocalMappings() {
        // 校验：同字段不可重复（已通过结构保证），空字段会被后端丢弃，无需前端报错
        return true;
      }

      // 返回因「逻辑取值」留空的字段（拆分/合并账单映射不支持该值）。
      function doImportFromMain() {
        // 从主模板映射复制，排除 Currency/Credit/Debit/advanced/bill-split group
        const candidates = (mainTemplateMappings || []).filter((m) => !excludeFields.has(m.templateField));
        // 「逻辑取值」一律留空并提示，只有旧版直接引用名为「逻辑取值」的源列照常复制：与主映射保存同一判据——
        //   没有候补字段（空，或只有一个同名列本身）、该行原本已保存为这种直接引用、且模板表头确有这一列。
        //   刚选「逻辑取值」尚未设置候补字段的行不是直接引用（否则会复制一个不存在或同名的源列）。
        const hasNoCandidates = (m) => {
          const fields = (Array.isArray(m && m.mappedFields) ? m.mappedFields : [])
            .map((field) => String(field ?? '').trim()).filter(Boolean);
          return fields.length === 0 || (fields.length === 1 && fields[0] === LOGIC_VALUE_MAPPING_FIELD);
        };
        const hasLogicValueColumn = (headers || []).some((header) => String(header ?? '').trim() === LOGIC_VALUE_MAPPING_FIELD);
        const savedDirectFields = new Set((savedMainMappings || [])
          .filter((m) => m && String(m.mappedField || '') === LOGIC_VALUE_MAPPING_FIELD && hasNoCandidates(m))
          .map((m) => m.templateField));
        const isLogicValueMode = (m) => String(m.mappedField || '') === LOGIC_VALUE_MAPPING_FIELD
          && !(hasNoCandidates(m) && hasLogicValueColumn && savedDirectFields.has(m.templateField));
        const skippedLogicValueFields = candidates
          .filter(isLogicValueMode)
          .map((m) => m.templateField);
        const imported = candidates
          .filter((m) => !isLogicValueMode(m))
          // v3.2.16：MerchantId 的「取清结算系统银行账户信息表」「原始账单仅有币种无账户号」不是源字段，复制到拆分映射后保存会报“映射字段不存在”
          .filter((m) => !(m.templateField === 'MerchantId'
            && [MERCHANT_ID_SELF_INPUT_OPTION, MERCHANT_ID_CURRENCY_ONLY_OPTION].includes(String(m.mappedField || ''))))
          .map((m) => ({
            templateField: m.templateField,
            mappedField: String(m.mappedField || ''),
            mappedFields: Array.isArray(m.mappedFields) ? m.mappedFields.slice() : []
          }));
        const importMap = new Map(imported.map((m) => [m.templateField, m]));
        currentDialogMappings = displayTargetFields.map((f) => {
          const hit = importMap.get(f);
          const defaultMappedField = f === 'Balance' ? BALANCE_DISABLED_OPTION : '';
          return hit
            ? { templateField: f, mappedField: hit.mappedField, mappedFields: hit.mappedFields }
            : { templateField: f, mappedField: defaultMappedField, mappedFields: [] };
        });
        rerenderTable();
        return skippedLogicValueFields;
      }

      function notifySkippedLogicValueFields(skipped) {
        if (!skipped.length) return;
        pushAlert(overlay, () => createAlertDialog(
          escapeHtml(`${skipped.join('、')} 在模块映射中使用「${LOGIC_VALUE_MAPPING_FIELD}」，拆分/合并账单映射不支持，已留空，请另选源字段`),
          { onConfirm: null }
        ));
      }

      dialog.querySelector('[data-action="import-main"]').addEventListener('click', () => {
        // 检查弹框当前是否已有任意行非空
        const hasExistingData = currentDialogMappings.some(
          (m) => m.mappedField || (Array.isArray(m.mappedFields) && m.mappedFields.length > 0)
        );
        if (hasExistingData) {
          pushModal(overlay, () => createConfirmDialog({
            message: '确认覆盖弹框中已有的配置？',
            confirmText: '确认',
            cancelText: '取消',
            onConfirm: () => {
              const skipped = doImportFromMain();
              returnToModal(overlay);
              notifySkippedLogicValueFields(skipped);
            }
          }));
        } else {
          notifySkippedLogicValueFields(doImportFromMain());
        }
      });

      const writeScope = createDialogWriteScope(overlay, dialog);
      dialog.querySelector('.icon-close').addEventListener('click', () => {
        const closed = closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
        if (closed.status === 'closed' && typeof onCancel === 'function') onCancel();
      });
      dialog.querySelector('[data-action="done"]').addEventListener('click', async () => {
        if (!validateLocalMappings()) return;
        const featureFilterMissing = findFeatureFilterMissingMessage(currentDialogMappings, currentFeatureFilters);
        if (featureFilterMissing) {
          pushAlert(overlay, () => createAlertDialog(escapeHtml(featureFilterMissing), { onConfirm: null }));
          return;
        }
        const handle = writeScope.begin();
        if (!handle) return;
        // 保存参数快照不再共享仍可编辑的行对象。
        const toSave = currentDialogMappings.filter(
          m => m.mappedField || (Array.isArray(m.mappedFields) && m.mappedFields.length > 0)
        ).map(({ featureFilterRef: _featureFilterRef, ...mapping }) => ({
          ...mapping,
          mappedFields: Array.isArray(mapping.mappedFields) ? mapping.mappedFields.slice() : []
        }));
        let result;
        try {
          result = await api.templates.saveBillSplitMappings({ templateId: template.id, mappings: toSave });
        } catch (error) {
          console.error(error);
          result = { status: 'error', message: '保存失败，请查看控制台' };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result?.status === 'success') {
          const closed = closeModal(overlay, { status: 'submitted', value: toSave });
          if (closed.status === 'closed' && typeof onDone === 'function') onDone(toSave);
        } else {
          pushAlert(overlay, () => createAlertDialog(result?.message || '保存失败', { onConfirm: null }));
        }
      });

      dialog.addEventListener('mousedown', (event) => {
        if (!event.target.closest('.concat-field-picker')) {
          dialog.querySelectorAll('.concat-picker-panel:not([hidden])').forEach((panel) => {
            panel.hidden = true;
          });
        }
      });

      rerenderTable();
      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v3.2.19 费用账单发生额设置 ====================
    // 公式为若干组「运算字段 + 运算符」，最后一组为「运算结束」；先乘除后加减。
    // 与主进程 src/backend/file-service/bill-split-fee-formula.js 的校验同口径，改规则时两边一起改。
    const BILL_SPLIT_FEE_FORMULA_OPERATORS = [['+', '加'], ['-', '减'], ['*', '乘'], ['/', '除'], ['end', '运算结束']];

    function validateBillSplitFeeFormula(groups) {
      const filled = groups.filter((group) => group.field || group.op);
      if (!filled.length) return ['请至少新增一组运算字段'];
      const errors = [];
      filled.forEach((group, index) => {
        const label = `第 ${group.position} 组`;
        const isLast = index === filled.length - 1;
        if (!group.field) errors.push(`${label}：请选择运算字段`);
        if (!group.op) errors.push(`${label}：请选择运算符`);
        else if (isLast && group.op !== 'end') errors.push('最后一组的运算符必须是「运算结束」');
        else if (!isLast && group.op === 'end') errors.push(`「运算结束」只能用在最后一组，${label}之后还有运算字段`);
      });
      return errors;
    }

    function createBillSplitFeeFormulaDialog({ template, initialFormula = [], saveFormula, onSaved }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card bill-split-fee-formula-card';
      const headers = Array.isArray(template.headers) ? template.headers : [];
      const headerSet = new Set(headers);
      const fieldOptionsHtml = ['<option value=""></option>']
        .concat(headers.map((h) => `<option value="${escapeHtml(h)}">${escapeHtml(templateFieldLabel(headers, h) || '(空白字段)')}</option>`))
        .join('');
      const operatorOptionsHtml = ['<option value=""></option>']
        .concat(BILL_SPLIT_FEE_FORMULA_OPERATORS.map(([value, label]) => `<option value="${value}">${label}</option>`))
        .join('');

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">费用账单发生额设置</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="bill-split-fee-formula-body">
          <div class="bill-split-fee-formula-editor">
            <button class="text-action bill-split-fee-formula-add-btn" type="button">新增运算字段</button>
            <span class="bill-split-fee-formula-label">发生额=</span>
            <div class="bill-split-fee-formula-grid"></div>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;

      const grid = dialog.querySelector('.bill-split-fee-formula-grid');
      function appendGroup(group = {}) {
        const fieldSelect = document.createElement('select');
        fieldSelect.className = 'mapping-select bill-split-fee-formula-field';
        fieldSelect.innerHTML = fieldOptionsHtml;
        const field = String(group.field || '');
        // 模板【更新】后公式字段已不在表头：保留一个「（已删除）」选项并标红，保存时由主进程拒绝。
        if (field && !headerSet.has(field)) {
          const staleOption = document.createElement('option');
          staleOption.value = field;
          staleOption.textContent = `${field}（已删除）`;
          fieldSelect.appendChild(staleOption);
          fieldSelect.classList.add('is-stale');
        }
        fieldSelect.value = field;
        const operatorSelect = document.createElement('select');
        operatorSelect.className = 'mapping-select bill-split-fee-formula-operator';
        operatorSelect.innerHTML = operatorOptionsHtml;
        operatorSelect.value = BILL_SPLIT_FEE_FORMULA_OPERATORS.some(([value]) => value === group.op) ? group.op : '';
        grid.append(fieldSelect, operatorSelect);
        return fieldSelect;
      }
      (Array.isArray(initialFormula) ? initialFormula : []).forEach((group) => appendGroup(group));

      function collectGroups() {
        const fields = grid.querySelectorAll('.bill-split-fee-formula-field');
        const operators = grid.querySelectorAll('.bill-split-fee-formula-operator');
        return Array.from(fields).map((fieldSelect, index) => ({
          position: index + 1,
          field: String(fieldSelect.value || ''),
          op: String(operators[index]?.value || '')
        }));
      }

      const writeScope = createDialogWriteScope(overlay, dialog);
      function cancel() {
        closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
      }
      dialog.querySelector('.icon-close').addEventListener('click', cancel);
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', cancel);
      dialog.querySelector('.bill-split-fee-formula-add-btn').addEventListener('click', () => {
        if (!modalBridge.host.getHandle(overlay)?.isTop()) return;
        appendGroup().focus();
      });
      dialog.querySelector('[data-action="save"]').addEventListener('click', async () => {
        const groups = collectGroups();
        const errors = validateBillSplitFeeFormula(groups);
        if (errors.length) {
          pushAlert(overlay, () => createAlertDialog(errors.join('<br/>'), { onConfirm: null }));
          return;
        }
        const formula = groups
          .filter((group) => group.field || group.op)
          .map((group) => ({ field: group.field, op: group.op }));
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = saveFormula ? await saveFormula(formula) : { status: 'success' };
        } catch (error) {
          console.error(error);
          result = { status: 'error', message: '保存失败，请查看控制台' };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result?.status === 'success') {
          const closed = closeModal(overlay, { status: 'submitted', value: formula });
          if (closed.status === 'closed' && typeof onSaved === 'function') onSaved(formula);
        } else if (result?.status !== 'blocked') {
          pushAlert(overlay, () => createAlertDialog(result?.message || '保存失败', { onConfirm: null }));
        }
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v3.2.21 费用账单字段映射特殊处理 ====================
    // 每行「模板字段 + 映射字段」：映射字段为 空白（输出空）/ 自己输入（输出固定值）/ 模板文件字段（取该列的值）。
    // 与主进程 src/backend/file-service/bill-split-fee-field-mappings.js 的校验同口径，改规则时两边一起改。
    const BILL_SPLIT_FEE_FIELD_MAPPING_EXCLUDED_FIELDS = Object.freeze(['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Balance', 'Channel']);
    const BILL_SPLIT_FEE_FIELD_MAPPING_VALUE_TYPES = ['blank', 'input', 'field'];
    // 映射字段下拉框的取值：blank / input / field:<表头>，与表头文字分开，名为「自己输入」的表头不会与选项混淆。
    const FEE_FIELD_MAPPING_FIELD_VALUE_PREFIX = 'field:';
    // 已保存的取值类型无法识别（如模板包带入的坏配置）：显示为「（无效）」，保存时要求重新选择，不替用户改成空白。
    const FEE_FIELD_MAPPING_INVALID_VALUE = 'invalid:';

    // 原样保留取值类型（无法识别的也保留，由弹窗显示为无效、生成时由主进程拒绝）；空白类型清空值。
    function cloneFeeFieldMappings(mappings) {
      return (Array.isArray(mappings) ? mappings : [])
        .filter((item) => item && typeof item === 'object')
        .map((item) => {
          const valueType = String(item.valueType || '');
          return {
            templateField: String(item.templateField || ''),
            valueType,
            value: valueType === 'blank' ? '' : String(item.value ?? '')
          };
        });
    }

    // 拆分映射设置弹窗同口径的模板字段，再排除账户号、币种、发生额、余额、账单日期（BillDate）。
    function buildFeeFieldMappingTemplateFields({ targetFields = [], excludedFields = [] } = {}) {
      const excluded = new Set([...BILL_SPLIT_FEE_FIELD_MAPPING_EXCLUDED_FIELDS, ...excludedFields]);
      return Array.from(new Set((targetFields || []).map((field) => String(field || '')).filter((field) => field && !excluded.has(field))));
    }

    // groups：[{ position, templateField, valueType, value }]；模板字段与映射字段都为空白的行忽略。
    function validateBillSplitFeeFieldMappings(groups) {
      const filled = groups.filter((group) => group.templateField || group.valueType !== 'blank' || group.value);
      if (!filled.length) return ['请至少新增一个模板字段'];
      const errors = [];
      const seen = new Set();
      filled.forEach((group) => {
        const label = `第 ${group.position} 行`;
        if (!group.templateField) errors.push(`${label}：请选择模板字段`);
        else if (seen.has(group.templateField)) errors.push(`${label}：模板字段「${group.templateField}」重复，每个模板字段只能设置一次`);
        else seen.add(group.templateField);
        if (group.valueType === 'input' && !group.value) errors.push(`${label}：请输入映射值`);
        if (group.valueType === 'input' && group.value.length > 32767) errors.push(`${label}：映射值超过 32767 个字符（Excel 单元格上限）`);
        if (!BILL_SPLIT_FEE_FIELD_MAPPING_VALUE_TYPES.includes(group.valueType)) errors.push(`${label}：映射字段无效，请重新选择`);
      });
      return errors;
    }

    function createBillSplitFeeFieldMappingDialog({ template, templateFields = [], initialMappings = [], saveMappings, onSaved }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card bill-split-fee-field-mapping-card';
      // 同名表头只列一次：设置只存列名，生成时与主映射同口径取第一列，列两次会让人误以为选到了第二列。
      const headers = Array.from(new Set((Array.isArray(template.headers) ? template.headers : [])
        .map((header) => String(header ?? '')).filter((header) => header !== '')));
      const headerSet = new Set(headers);
      const templateFieldList = Array.isArray(templateFields) ? templateFields : [];
      const templateFieldSet = new Set(templateFieldList);
      // 选项用 DOM 属性赋值，不拼进 innerHTML：HTML 解析会把表头里的 CRLF 改成 LF，列名就对不上了。
      function appendOption(select, value, label) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        select.appendChild(option);
      }
      function fillTemplateFieldOptions(select) {
        appendOption(select, '', '');
        templateFieldList.forEach((field) => appendOption(select, field, field));
      }
      // 源列本身叫「自己输入」时标注为模板文件字段，与输出固定值的「自己输入」区分
      function fillValueOptions(select) {
        appendOption(select, 'blank', '');
        appendOption(select, 'input', '自己输入');
        headers.forEach((header) => appendOption(select, `${FEE_FIELD_MAPPING_FIELD_VALUE_PREFIX}${header}`,
          header === '自己输入' ? '自己输入（模板文件字段）' : templateFieldLabel(template.headers, header)));
      }

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">字段映射特殊处理</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="bill-split-fee-field-mapping-body">
          <div class="bill-split-fee-field-mapping-editor">
            <button class="text-action bill-split-fee-field-mapping-add-btn" type="button">新增模板字段</button>
            <div class="bill-split-fee-field-mapping-rows"></div>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;

      const rowsContainer = dialog.querySelector('.bill-split-fee-field-mapping-rows');
      // 已保存的值已不在可选范围（枚举表变化或模板【更新】删掉表头）：保留「（已删除）」选项并标红，保存时由主进程拒绝。
      //   标红跟随当前选项：改选有效项后取消标红。
      function appendStaleOption(select, value, label, suffix = '（已删除）') {
        const staleOption = document.createElement('option');
        staleOption.value = value;
        staleOption.textContent = `${label}${suffix}`;
        staleOption.dataset.stale = 'true';
        select.appendChild(staleOption);
      }
      function syncStaleMark(select) {
        select.classList.toggle('is-stale', select.selectedOptions[0]?.dataset.stale === 'true');
      }
      let rowLabelSeq = 0;
      function appendRow(item = {}) {
        const row = document.createElement('div');
        row.className = 'bill-split-fee-field-mapping-item';
        // 每行的两个下拉框按 id 关联各自的标签（读屏可区分模板字段与映射字段；删行后其余行的关联不变）
        const labelId = `bill-split-fee-field-mapping-${++rowLabelSeq}`;
        row.innerHTML = `
          <span class="bill-split-fee-field-mapping-label" id="${labelId}-template">模板字段</span>
          <select class="mapping-select bill-split-fee-field-mapping-template-select" aria-labelledby="${labelId}-template"></select>
          <span class="bill-split-fee-field-mapping-label" id="${labelId}-value">映射字段</span>
          <select class="mapping-select bill-split-fee-field-mapping-value-select" aria-labelledby="${labelId}-value"></select>
          <input type="text" class="mapping-text-input bill-split-fee-field-mapping-input" placeholder="请输入映射值" aria-label="映射值" hidden />
        `;
        const templateSelect = row.querySelector('.bill-split-fee-field-mapping-template-select');
        const valueSelect = row.querySelector('.bill-split-fee-field-mapping-value-select');
        const input = row.querySelector('.bill-split-fee-field-mapping-input');
        fillTemplateFieldOptions(templateSelect);
        fillValueOptions(valueSelect);
        const templateField = String(item.templateField || '');
        if (templateField && !templateFieldSet.has(templateField)) appendStaleOption(templateSelect, templateField, templateField);
        templateSelect.value = templateField;
        // 新增的行没有取值类型，按空白；已保存的无法识别的类型显示为无效
        const valueType = item.valueType === undefined ? 'blank' : String(item.valueType);
        if (valueType === 'field') {
          const field = String(item.value || '');
          const optionValue = `${FEE_FIELD_MAPPING_FIELD_VALUE_PREFIX}${field}`;
          if (!headerSet.has(field)) appendStaleOption(valueSelect, optionValue, field);
          valueSelect.value = optionValue;
        } else if (valueType === 'input' || valueType === 'blank') {
          valueSelect.value = valueType;
          if (valueType === 'input') {
            // 单行输入框会去掉换行：未编辑时保存沿用原值（模板包可带入含换行的固定文本），编辑后以输入为准
            input.value = String(item.value ?? '');
            input.dataset.originalValue = String(item.value ?? '');
          }
        } else {
          appendStaleOption(valueSelect, FEE_FIELD_MAPPING_INVALID_VALUE, String(item.value || valueType), '（无效）');
          valueSelect.value = FEE_FIELD_MAPPING_INVALID_VALUE;
        }
        input.addEventListener('input', () => { delete input.dataset.originalValue; });
        const syncInput = () => { input.hidden = valueSelect.value !== 'input'; };
        valueSelect.addEventListener('change', () => {
          syncInput();
          syncStaleMark(valueSelect);
          if (!input.hidden) input.focus();
        });
        templateSelect.addEventListener('change', () => syncStaleMark(templateSelect));
        syncInput();
        syncStaleMark(templateSelect);
        syncStaleMark(valueSelect);
        rowsContainer.appendChild(row);
        return templateSelect;
      }
      const initialList = cloneFeeFieldMappings(initialMappings);
      (initialList.length ? initialList : [{}]).forEach((item) => appendRow(item));

      function readInputValue(input) {
        return input.dataset.originalValue !== undefined
          ? input.dataset.originalValue
          : String(input.value || '').trim();
      }
      function collectGroups() {
        return Array.from(rowsContainer.querySelectorAll('.bill-split-fee-field-mapping-item')).map((row, index) => {
          const selected = String(row.querySelector('.bill-split-fee-field-mapping-value-select').value || 'blank');
          const isField = selected.startsWith(FEE_FIELD_MAPPING_FIELD_VALUE_PREFIX);
          const valueType = isField ? 'field' : (selected === 'input' || selected === 'blank' ? selected : '');
          return {
            position: index + 1,
            templateField: String(row.querySelector('.bill-split-fee-field-mapping-template-select').value || ''),
            valueType,
            value: isField
              ? selected.slice(FEE_FIELD_MAPPING_FIELD_VALUE_PREFIX.length)
              : (valueType === 'input' ? readInputValue(row.querySelector('.bill-split-fee-field-mapping-input')) : '')
          };
        });
      }

      const writeScope = createDialogWriteScope(overlay, dialog);
      function cancel() {
        closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
      }
      dialog.querySelector('.icon-close').addEventListener('click', cancel);
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', cancel);
      dialog.querySelector('.bill-split-fee-field-mapping-add-btn').addEventListener('click', () => {
        if (!modalBridge.host.getHandle(overlay)?.isTop()) return;
        appendRow().focus();
      });
      dialog.querySelector('[data-action="save"]').addEventListener('click', async () => {
        const groups = collectGroups();
        const errors = validateBillSplitFeeFieldMappings(groups);
        if (errors.length) {
          pushAlert(overlay, () => createAlertDialog(errors.map((line) => escapeHtml(line)).join('<br/>'), { onConfirm: null }));
          return;
        }
        const mappings = groups
          .filter((group) => group.templateField || group.valueType !== 'blank' || group.value)
          .map(({ templateField, valueType, value }) => ({ templateField, valueType, value }));
        const handle = writeScope.begin();
        if (!handle) return;
        let result;
        try {
          result = saveMappings ? await saveMappings(mappings) : { status: 'success' };
        } catch (error) {
          console.error(error);
          result = { status: 'error', message: '保存失败，请查看控制台' };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (result?.status === 'success') {
          const closed = closeModal(overlay, { status: 'submitted', value: mappings });
          if (closed.status === 'closed' && typeof onSaved === 'function') onSaved(mappings);
        } else if (result?.status !== 'blocked') {
          pushAlert(overlay, () => createAlertDialog(escapeHtml(result?.message || '保存失败'), { onConfirm: null }));
        }
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v3.2.19 按字段值过滤源行：过滤规则设置 ====================
    // 「账单拆分合并设置 → 根据字段值过滤账单」与「原始账单预处理 → 过滤账单」共用。
    // 组件构成参考 场景管理 → 银行对账单赋值自身 → 账单类型（scenarios.js renderBillTypes），沿用其样式类。
    // 规则为若干组，每组若干条件 { field, op, value }：组内全部满足、任一组满足即命中。
    // 字段运算（等于（字段）等）的 value 为另一个模板字段：值输入框换成模板字段单选下拉框。
    // 与主进程 src/backend/file-service/row-filter-rules.js 的校验同口径，改规则时两边一起改。
    const ROW_FILTER_FIELD_COMPARE_OPS = ['等于（字段）', '不等于（字段）', '包含（字段）', '不包含（字段）'];
    const ROW_FILTER_OPS = ['等于', '不等于', '包含', '不包含', '空值', '非空值', '开头为', ...ROW_FILTER_FIELD_COMPARE_OPS];
    const ROW_FILTER_VALUELESS_OPS = new Set(['空值', '非空值']);
    const ROW_FILTER_FIELD_COMPARE_OP_SET = new Set(ROW_FILTER_FIELD_COMPARE_OPS);
    const ROW_FILTER_FIELD_COMPARE_HINT = '运算带「（字段）」时与同一账单行另一字段的值比较（被比较字段为空时不算包含）';
    const BILL_SPLIT_ROW_FILTER_TOOLTIP = `同一规则内的条件需全部满足；满足任一规则的账单参与拆分/合并，其余账单按模板映射关系生成。${ROW_FILTER_FIELD_COMPARE_HINT}`;
    const PREPROCESS_ROW_FILTER_TOOLTIP = `同一规则内的条件需全部满足；满足任一规则的账单保留为原始账单加工表，用于生成明细/余额账单，其余账单不参与生成。${ROW_FILTER_FIELD_COMPARE_HINT}`;

    // v3.2.26：只在「原始账单预处理 → 过滤账单」的规则设置里显示
    const SINGLE_DATE_FILTER_LABEL = '单一日期文件过滤原始账单';
    const SINGLE_DATE_FILTER_HINT = '每个文件、每个账户最晚一天的明细一定保留。更早的明细，如果那天的账单已经做过（余额管理里已有当天余额，或同批另一个文件就是那天的账单）就去掉，没做过就保留。去掉的明细会在导入后列出，请核对。';

    function createBlankRowFilterCondition() {
      return { field: '', op: '等于', value: '' };
    }

    function cloneRowFilterRules(rules) {
      return (Array.isArray(rules) ? rules : [])
        .filter((group) => group && typeof group === 'object')
        .map((group, index) => ({
          seq: index + 1,
          conditions: (Array.isArray(group.conditions) ? group.conditions : [])
            .filter((condition) => condition && typeof condition === 'object')
            .map((condition) => ({
              field: String(condition.field || ''),
              op: ROW_FILTER_OPS.includes(condition.op) ? condition.op : '等于',
              value: String(condition.value ?? '')
            }))
        }))
        .filter((group) => group.conditions.length > 0);
    }

    // 返回 { rules, errors }：字段与值都为空的条件忽略，没有条件的规则忽略；值去首尾空白。
    //   allowEmpty（v3.2.26）：勾选「单一日期文件过滤原始账单」时可以没有规则。
    function normalizeRowFilterDraft(groups, { missingMessage = '请至少设置一条过滤规则', allowEmpty = false } = {}) {
      const rules = [];
      const errors = [];
      groups.forEach((group) => {
        const conditions = group.conditions
          .map((condition) => ({
            field: String(condition.field || '').trim(),
            op: String(condition.op || ''),
            value: ROW_FILTER_VALUELESS_OPS.has(condition.op) ? '' : String(condition.value ?? '').trim()
          }))
          .filter((condition) => condition.field !== '' || condition.value !== '');
        if (conditions.length) rules.push({ seq: rules.length + 1, conditions });
      });
      if (!rules.length && !allowEmpty) {
        errors.push(missingMessage);
      }
      rules.forEach((rule) => {
        rule.conditions.forEach((condition, index) => {
          const label = `规则 #${rule.seq} 第 ${index + 1} 个条件`;
          if (!condition.field) errors.push(`${label}：请选择字段`);
          if (!ROW_FILTER_OPS.includes(condition.op)) errors.push(`${label}：请选择运算符`);
          else if (ROW_FILTER_FIELD_COMPARE_OP_SET.has(condition.op)) {
            if (!condition.value) errors.push(`${label}：请选择比较字段`);
          } else if (!ROW_FILTER_VALUELESS_OPS.has(condition.op) && !condition.value) errors.push(`${label}：请填写值`);
        });
      });
      return { rules, errors };
    }

    // v3.2.35：规则组编辑器（字段 / 运算 / 值，组内全部满足、任一组满足）；过滤规则设置与「Pending账单设置」共用。
    //   featureFilters 非空时字段下拉含特征值（写法同逻辑取值的特征值候补）。
    function createRowFilterRuleEditor({ container, headers = [], featureFilters = [], initialRules = [] }) {
      const headerList = Array.isArray(headers) ? headers.map((header) => String(header ?? '')) : [];
      const featureRefs = (featureFilters || []).map((item) => buildLogicValueFeatureCandidate(item.id));
      const knownFields = new Set(headerList.concat(featureRefs));
      const groups = cloneRowFilterRules(initialRules);
      if (!groups.length) groups.push({ seq: 1, conditions: [createBlankRowFilterCondition()] });

      // 特征值引用以 NUL 开头，不能写进 HTML：先记下标，render() 解析后再用 DOM 属性赋值
      let deferredOptionValues = [];
      function renderFieldOptions(selected, placeholder = '请选择字段') {
        const option = (value, text) => {
          let valueAttribute = `value="${escapeHtml(value)}"`;
          if (parseLogicValueFeatureCandidate(value) !== null) {
            deferredOptionValues.push(value);
            valueAttribute = `data-option-value="${deferredOptionValues.length - 1}"`;
          }
          return `<option ${valueAttribute}${value === selected ? ' selected' : ''}>${escapeHtml(text)}</option>`;
        };
        const headerOptions = headerList.filter((header) => header !== '').map((header) => option(header, templateFieldLabel(headers, header)));
        const options = [`<option value="">${escapeHtml(placeholder)}</option>`].concat(featureRefs.length ? [
          `<optgroup label="源字段">${headerOptions.join('')}</optgroup>`,
          `<optgroup label="特征值">${featureRefs.map((ref) => option(ref, describeLogicValueCandidate(ref, featureFilters))).join('')}</optgroup>`
        ] : headerOptions);
        // 模板【更新】后规则字段已不在表头、或特征值已删除：保留一个「（已删除）」选项，保存模板时由主进程拒绝。
        if (selected && !knownFields.has(selected)) {
          options.push(option(selected, parseLogicValueFeatureCandidate(selected) === null ? `${selected}（已删除）` : '特征值（已删除）'));
        }
        return options.join('');
      }

      function staleClass(field) {
        return field && !knownFields.has(field) ? ' is-stale' : '';
      }

      // 字段运算：模板字段单选下拉框；空值 / 非空值：隐藏值输入框；其余：文本输入框。
      function renderValueControl(condition) {
        if (ROW_FILTER_FIELD_COMPARE_OP_SET.has(condition.op)) {
          return `<select class="scenario-config-input row-filter-compare-field${staleClass(condition.value)}" data-multi-field="value">${renderFieldOptions(condition.value, '请选择比较字段')}</select>`;
        }
        return `<input class="scenario-config-input" type="text" data-multi-field="value" value="${escapeHtml(condition.value)}" placeholder="值"${ROW_FILTER_VALUELESS_OPS.has(condition.op) ? ' style="visibility:hidden"' : ''}>`;
      }

      function render() {
        deferredOptionValues = [];
        container.innerHTML = groups.map((group) => `
          <div class="scenario-config-billtype-group" data-seq="${group.seq}">
            <div class="scenario-config-billtype-group-head">
              <span class="scenario-config-billtype-group-title">规则 #${group.seq}</span>
              <button class="text-action small scenario-config-billtype-remove" type="button" data-multi-action="remove-rule" data-seq="${group.seq}" title="删除整条规则 #${group.seq}（含其全部条件）">删除该规则</button>
            </div>
            ${group.conditions.map((condition, conditionIndex) => `
              <div class="scenario-config-multi-row" data-seq="${group.seq}" data-cond-index="${conditionIndex}">
                <select class="scenario-config-input${staleClass(condition.field)}" data-multi-field="field">${renderFieldOptions(condition.field)}</select>
                <select class="scenario-config-input scenario-config-input-narrow" data-multi-field="op">
                  ${ROW_FILTER_OPS.map((op) => `<option value="${escapeHtml(op)}"${op === condition.op ? ' selected' : ''}>${escapeHtml(op)}</option>`).join('')}
                </select>
                ${renderValueControl(condition)}
                <button class="icon-close-small" type="button" data-multi-action="remove-condition" title="删除条件">×</button>
                <button class="text-action small" type="button" data-multi-action="add-condition" title="在下方新增一个条件（同一规则内的条件需全部满足）">新增</button>
              </div>
            `).join('')}
          </div>
        `).join('');
        container.querySelectorAll('option[data-option-value]').forEach((element) => {
          element.value = deferredOptionValues[Number(element.dataset.optionValue)];
        });
      }

      function findCondition(element) {
        const row = element.closest('.scenario-config-multi-row');
        if (!row) return null;
        const group = groups.find((item) => item.seq === Number(row.dataset.seq));
        const conditionIndex = Number(row.dataset.condIndex);
        if (!group || !group.conditions[conditionIndex]) return null;
        return { group, conditionIndex, condition: group.conditions[conditionIndex] };
      }

      container.addEventListener('change', (event) => {
        const control = event.target.closest('[data-multi-field]');
        const location = control && findCondition(control);
        if (!location) return;
        const key = control.dataset.multiField;
        if (key === 'op') {
          // 文本值与比较字段互不通用：在字段运算与其他运算之间切换时清空值
          const wasFieldCompare = ROW_FILTER_FIELD_COMPARE_OP_SET.has(location.condition.op);
          location.condition.op = control.value;
          if (wasFieldCompare !== ROW_FILTER_FIELD_COMPARE_OP_SET.has(control.value)) location.condition.value = '';
          render(); // 空值 / 非空值 隐藏值输入框；字段运算换成字段下拉框
          return;
        }
        location.condition[key] = control.value;
      });
      container.addEventListener('input', (event) => {
        const input = event.target.closest('input[data-multi-field="value"]');
        const location = input && findCondition(input);
        if (location) location.condition.value = input.value;
      });
      container.addEventListener('click', (event) => {
        const removeRuleButton = event.target.closest('button[data-multi-action="remove-rule"]');
        if (removeRuleButton) {
          const index = groups.findIndex((group) => group.seq === Number(removeRuleButton.dataset.seq));
          if (index >= 0) {
            groups.splice(index, 1);
            groups.forEach((group, groupIndex) => { group.seq = groupIndex + 1; });
            render();
          }
          return;
        }
        const removeConditionButton = event.target.closest('button[data-multi-action="remove-condition"]');
        if (removeConditionButton) {
          const location = findCondition(removeConditionButton);
          if (!location) return;
          // 删到规则的最后一个条件时保留一个空白条件；整条规则用【删除该规则】删除
          if (location.group.conditions.length > 1) location.group.conditions.splice(location.conditionIndex, 1);
          else location.group.conditions = [createBlankRowFilterCondition()];
          render();
          return;
        }
        const addConditionButton = event.target.closest('button[data-multi-action="add-condition"]');
        if (addConditionButton) {
          const location = findCondition(addConditionButton);
          if (!location) return;
          location.group.conditions.splice(location.conditionIndex + 1, 0, createBlankRowFilterCondition());
          render();
        }
      });

      render();
      return {
        addRule() {
          groups.push({ seq: groups.length + 1, conditions: [createBlankRowFilterCondition()] });
          render();
        },
        // 默认允许没有规则：由调用方决定哪些必填
        collect: (options = { allowEmpty: true }) => normalizeRowFilterDraft(groups, options)
      };
    }

    // v3.2.21：title / label / addLabel / missingMessage 供「跨 Sheet 回填 → 待回填行条件」复用本编辑器
    function createRowFilterRulesDialog({
      headers = [], initialRules = [], tooltip = '', title = '过滤规则设置', label = '过滤规则',
      addLabel = '+ 新增过滤规则', missingMessage = '请至少设置一条过滤规则', singleDateFilter = null, onDone, onCancel
    }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card scenario-config-card row-filter-rules-card';

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(title)}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="dialog-body scenario-config-body">
          <div class="scenario-config-row scenario-config-row-multi">
            <span class="scenario-config-label">${escapeHtml(label)}${tooltip ? labelTipsHtml(tooltip) : ''}</span>
            <div class="scenario-config-multi-wrap">
              <div class="scenario-config-multi-rows" data-multi="rowFilterRules"></div>
              <button class="text-action small" type="button" data-action="add-rule">${escapeHtml(addLabel)}</button>
            </div>
          </div>
          ${singleDateFilter ? `
          <div class="single-date-filter-row">
            <label class="single-date-filter-label">
              <input type="checkbox" data-role="single-date-filter"${singleDateFilter.checked ? ' checked' : ''}>
              <span>${escapeHtml(SINGLE_DATE_FILTER_LABEL)}${labelTipsHtml(SINGLE_DATE_FILTER_HINT)}</span>
            </label>
          </div>` : ''}
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;

      bindFloatingTips({ overlay, root: dialog, scroller: dialog.querySelector('.scenario-config-body') });

      const editor = createRowFilterRuleEditor({ container: dialog.querySelector('[data-multi="rowFilterRules"]'), headers, initialRules });
      dialog.querySelector('[data-action="add-rule"]').addEventListener('click', editor.addRule);

      dialog.querySelector('[data-action="save"]').addEventListener('click', () => {
        const singleDateChecked = Boolean(singleDateFilter && dialog.querySelector('[data-role="single-date-filter"]').checked);
        const { rules, errors } = editor.collect({ missingMessage, allowEmpty: singleDateChecked });
        if (errors.length) {
          pushAlert(overlay, () => createAlertDialog(errors.map((line) => escapeHtml(line)).join('<br>'), { onConfirm: null }));
          return;
        }
        onDone(rules, { singleDateFilter: singleDateChecked });
      });
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => onCancel());
      dialog.querySelector('.icon-close').addEventListener('click', () => onCancel());

      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.35：「Pending账单设置」（dialogs/pending-bill.js）复用的部件
    const pendingBillKit = Object.freeze({
      createRowFilterRuleEditor,
      buildFeatureRef: buildLogicValueFeatureCandidate,
      describeRef: describeLogicValueCandidate,
      fieldLabel: templateFieldLabel,
      isFeatureRef: (ref) => parseLogicValueFeatureCandidate(ref) !== null,
      isFieldCompareOp: (op) => ROW_FILTER_FIELD_COMPARE_OP_SET.has(op),
      // 引用最终读取的源字段：特征值取它的筛选字段
      sourceFieldOf(ref, featureFilters) {
        const id = parseLogicValueFeatureCandidate(ref);
        if (id === null) return String(ref ?? '').trim();
        const item = findFeatureFilterById(featureFilters, id);
        return item ? String(item.sourceField ?? '').trim() : ref;
      },
      labelTipsHtml,
      bindFloatingTips
    });

    // ==================== v3.2.21 模板「日期格式」 ====================
    // v3.2.21：映射关系管理「日期格式」勾选后的弹窗：选日期顺序；【保存】只暂存，随映射【保存】提交。
    //   选项与说明缺省为日在前 / 月在前（线下调拨单制作），网银模板另传「年月日时分秒」（v3.2.38）。
    function createDateFormatDialog({
      initialValue = 'MDY', options = TEMPLATE_DATE_FORMAT_OPTIONS, hints = TEMPLATE_DATE_FORMAT_HINTS, onDone, onCancel
    }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card scenario-config-card date-format-card';
      const selected = options.some((option) => option.value === initialValue) ? initialValue : 'MDY';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(TEMPLATE_DATE_FORMAT_LABEL)}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="dialog-body scenario-config-body">
          <div class="scenario-config-row date-format-config-row">
            <label class="scenario-config-label date-format-label" for="date-format-select">日期顺序${labelTipsHtml(hints.join('\n'))}</label>
            <select class="mapping-select date-format-select" id="date-format-select" data-role="date-format-select">
              ${options.map((option) => (
                `<option value="${escapeHtml(option.value)}"${option.value === selected ? ' selected' : ''}>${escapeHtml(option.label)}</option>`
              )).join('')}
            </select>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;
      bindFloatingTips({ overlay, root: dialog });
      const select = dialog.querySelector('[data-role="date-format-select"]');
      dialog.querySelector('[data-action="save"]').addEventListener('click', () => onDone(select.value));
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => onCancel());
      dialog.querySelector('.icon-close').addEventListener('click', () => onCancel());
      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v3.2.37「模板表头字段不固定」：字段配置 ====================
    // 逐列选「固定」「变动」；选「变动」后右侧选编号 1~9，默认取最小的未占用编号，已占用的不可选。
    // 【保存】只校验并暂存，随映射关系管理【保存】提交；与主进程 variable-headers.js validateVariableHeaderConfig 同口径。
    function createVariableHeaderDialog({ headers = [], initialFields = [], onDone, onCancel }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card variable-header-card';
      const names = headers.map((header) => String(header ?? '').trim());
      // 空白列、重名列按列名取值时分不清是哪一列，只能是「固定」
      const blockedReason = (name) => {
        if (!name) return '空白字段不能设为「变动」';
        return names.filter((item) => item === name).length > 1 ? '有多列同名，不能设为「变动」' : '';
      };
      const slotByIndex = new Map();
      initialFields.forEach((field) => {
        const index = names.indexOf(field.header);
        if (index >= 0 && !blockedReason(names[index])) slotByIndex.set(index, field.slot);
      });
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">字段配置</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper variable-header-wrapper">
          <table class="data-table">
            <thead><tr><th>模板字段</th><th>字段属性</th></tr></thead>
            <tbody>${names.map((name, index) => `
              <tr data-index="${index}">
                <td>${escapeHtml(name || '(空白字段)')}</td>
                <td>
                  <div class="variable-header-editor">
                    <select class="mapping-select" data-role="kind" aria-label="字段属性"${blockedReason(name) ? ` disabled title="${escapeHtml(blockedReason(name))}"` : ''}>
                      <option value="fixed">固定</option><option value="variable">变动</option>
                    </select>
                    <select class="mapping-select" data-role="slot" aria-label="变动编号" hidden>
                      ${Array.from({ length: VARIABLE_HEADER_SLOT_COUNT }, (_item, slot) => `<option value="${slot + 1}">${slot + 1}</option>`).join('')}
                    </select>
                  </div>
                </td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;
      const rows = Array.from(dialog.querySelectorAll('tr[data-index]'));
      const freeSlot = () => {
        const used = new Set(slotByIndex.values());
        return Array.from({ length: VARIABLE_HEADER_SLOT_COUNT }, (_item, index) => index + 1).find((slot) => !used.has(slot));
      };
      function sync() {
        const full = freeSlot() === undefined;
        rows.forEach((row, index) => {
          const slot = slotByIndex.get(index);
          const kindSelect = row.querySelector('[data-role="kind"]');
          const slotSelect = row.querySelector('[data-role="slot"]');
          kindSelect.value = slot ? 'variable' : 'fixed';
          // 9 个编号用完后，其余字段不能再设为「变动」
          kindSelect.options[1].disabled = !slot && full;
          slotSelect.hidden = !slot;
          const usedByOthers = new Set(Array.from(slotByIndex).filter(([other]) => other !== index).map(([, value]) => value));
          Array.from(slotSelect.options).forEach((option) => { option.disabled = usedByOthers.has(Number(option.value)); });
          if (slot) slotSelect.value = String(slot);
        });
      }
      rows.forEach((row, index) => {
        row.querySelector('[data-role="kind"]').addEventListener('change', (event) => {
          if (event.target.value === 'variable') slotByIndex.set(index, freeSlot());
          else slotByIndex.delete(index);
          sync();
        });
        row.querySelector('[data-role="slot"]').addEventListener('change', (event) => {
          slotByIndex.set(index, Number(event.target.value));
          sync();
        });
      });
      dialog.querySelector('[data-action="save"]').addEventListener('click', () => {
        const fixedCount = new Set(names.filter((name, index) => name && !slotByIndex.has(index))).size;
        const error = !slotByIndex.size
          ? '请至少把一个字段设为「变动」'
          : (fixedCount < VARIABLE_HEADER_MIN_FIXED_COUNT ? `至少要保留 ${VARIABLE_HEADER_MIN_FIXED_COUNT} 个「固定」字段，才能确认导入的是这个模板的账单` : '');
        if (error) {
          pushAlert(overlay, () => createAlertDialog(error, { onConfirm: null }));
          return;
        }
        onDone(Array.from(slotByIndex, ([index, slot]) => ({ header: names[index], slot })).sort((left, right) => left.slot - right.slot));
      });
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => onCancel());
      dialog.querySelector('.icon-close').addEventListener('click', () => onCancel());
      sync();
      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v3.2.21 原始账单预处理「跨 Sheet 回填」：规则设置 ====================
    // 主表（模板读取的第一个 Sheet）中满足「待回填行条件」的行，按配对字段与同一原始账单中来源 Sheet 的行一对一配对，
    // 把配置的来源字段回填到本表空单元格。待回填行条件复用过滤规则编辑器（子弹窗）。
    // 【保存】只校验并暂存，随映射关系管理【保存】提交；【取消】/ × 不改暂存。
    // 与主进程 src/backend/file-service/cross-sheet-backfill.js 的 validateCrossSheetBackfillRule 同口径，改规则时两边一起改。
    const CROSS_SHEET_BACKFILL_LABEL = '跨 Sheet 回填';
    const CROSS_SHEET_BACKFILL_MATCH_MODES = [
      { value: 'amount', label: '按金额' },
      { value: 'exact', label: '按原值' }
    ];
    const CROSS_SHEET_BACKFILL_DATE_ORDERS = [
      { value: 'auto', label: '自动' },
      { value: 'DMY', label: '日在前（dd/mm/yyyy）' },
      { value: 'MDY', label: '月在前（mm/dd/yyyy）' }
    ];
    const CROSS_SHEET_BACKFILL_TIPS = '主表（模板读取的第一个 Sheet）中满足「待回填行条件」的账单，按配对字段在来源 Sheet 中找第一笔未使用、配对值相同的行'
      + '（同值多笔按顺序一对一，配上的来源行不再使用），把来源字段的值回填到本表对应字段的空单元格（不覆盖已有值）。'
      + '按金额配对时，文本中有多个数字取紧跟币种符号的那个。'
      + '配不上的账单不参与生成，并在错误报告中列出。本表币种列为空时自动取本 Sheet 其他账单的币种。'
      + '【导出明细】时，回填后的原始账单另存为「原文件名_回填.xlsx」。';
    const CROSS_SHEET_BACKFILL_CONDITION_TOOLTIP = `同一规则内的条件需全部满足；满足任一规则的账单需要从来源 Sheet 回填。${ROW_FILTER_FIELD_COMPARE_HINT}`;
    const CROSS_SHEET_BACKFILL_MATCH_TIPS = '按金额：两边识别出金额后比较，如「Trade - $65.45」与 65.45\n按原值：两边单元格去掉首尾空格后完全相同';
    const CROSS_SHEET_BACKFILL_DATE_ORDER_TIPS = '只影响来源 Sheet 中文本形式的日期；Excel 日期单元格不受影响';

    function createBlankCrossSheetBackfillField() {
      return { targetField: '', sourceField: '' };
    }

    // 规范化为可编辑的规则对象；未设置返回 null
    function cloneCrossSheetBackfillRule(rule) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return null;
      const matchMode = String(rule.matchMode || '');
      const sourceDateOrder = String(rule.sourceDateOrder || '');
      return {
        sourceSheetName: String(rule.sourceSheetName || ''),
        rowRules: cloneRowFilterRules(rule.rowRules),
        matchMode: CROSS_SHEET_BACKFILL_MATCH_MODES.some((item) => item.value === matchMode) ? matchMode : 'amount',
        matchField: String(rule.matchField || ''),
        sourceMatchField: String(rule.sourceMatchField || ''),
        sourceDateOrder: CROSS_SHEET_BACKFILL_DATE_ORDERS.some((item) => item.value === sourceDateOrder) ? sourceDateOrder : 'auto',
        backfillFields: (Array.isArray(rule.backfillFields) ? rule.backfillFields : [])
          .filter((item) => item && typeof item === 'object')
          .map((item) => ({ targetField: String(item.targetField || ''), sourceField: String(item.sourceField || '') }))
      };
    }

    // 待回填行条件摘要：「ValueDate 空值」；多条件「且」，多规则「；或 」
    function formatRowFilterRulesSummary(rules, headers = null) {
      return cloneRowFilterRules(rules).map((group) => group.conditions.map((condition) => (
        ROW_FILTER_VALUELESS_OPS.has(condition.op)
          ? `${templateFieldLabel(headers, condition.field)} ${condition.op}`
          : `${templateFieldLabel(headers, condition.field)} ${condition.op} ${condition.value}`
      )).join(' 且 ')).join('；或 ');
    }

    // 返回 { rule, errors }：去首尾空白（来源 Sheet 名除外）；本表字段与来源字段都为空的回填行忽略
    function normalizeCrossSheetBackfillDraft(draft, { excludedTargetFields = [] } = {}) {
      const errors = [];
      const label = CROSS_SHEET_BACKFILL_LABEL;
      // Sheet 名按原文保存（工作簿可同时有「USD」与「USD 」两张表，与主进程同口径），只有全为空白时视为未填写
      const rawSheetName = String(draft.sourceSheetName || '');
      const rule = {
        sourceSheetName: rawSheetName.trim() ? rawSheetName : '',
        rowRules: cloneRowFilterRules(draft.rowRules),
        matchMode: draft.matchMode,
        matchField: String(draft.matchField || '').trim(),
        sourceMatchField: String(draft.sourceMatchField || '').trim(),
        sourceDateOrder: draft.sourceDateOrder,
        backfillFields: draft.backfillFields
          .map((item) => ({ targetField: String(item.targetField || '').trim(), sourceField: String(item.sourceField || '').trim() }))
          .filter((item) => item.targetField !== '' || item.sourceField !== '')
      };
      if (!rule.sourceSheetName) errors.push(`${label}：请填写来源 Sheet 名`);
      if (!rule.rowRules.length) errors.push(`${label}：请至少设置一条待回填行条件`);
      if (!rule.matchField) errors.push(`${label}：请选择本表配对字段`);
      if (!rule.sourceMatchField) errors.push(`${label}：请填写来源配对字段`);
      if (!rule.backfillFields.length) errors.push(`${label}：请至少设置一个回填字段`);
      const excludedSet = new Set(excludedTargetFields);
      const seenTargets = new Set();
      rule.backfillFields.forEach((item, index) => {
        const rowLabel = `${label}：回填字段第 ${index + 1} 行`;
        if (!item.targetField) errors.push(`${rowLabel}请选择本表字段`);
        if (!item.sourceField) errors.push(`${rowLabel}请填写来源字段`);
        if (!item.targetField) return;
        if (seenTargets.has(item.targetField)) errors.push(`${label}：本表字段「${item.targetField}」重复设置`);
        seenTargets.add(item.targetField);
        if (excludedSet.has(item.targetField)) {
          errors.push(`${label}：「${item.targetField}」用于发生额、余额、币种或账户映射，不能作为回填字段`);
        }
      });
      return { rule, errors };
    }

    function createCrossSheetBackfillDialog({ headers = [], initialRule = null, getExcludedTargetFields = null, onDone, onCancel }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card scenario-config-card cross-sheet-backfill-card';
      const headerList = (Array.isArray(headers) ? headers : []).map((header) => String(header ?? '')).filter((header) => header !== '');
      const headerSet = new Set(headerList);
      const draft = cloneCrossSheetBackfillRule(initialRule) || cloneCrossSheetBackfillRule({});
      if (!draft.backfillFields.length) draft.backfillFields.push(createBlankCrossSheetBackfillField());

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(CROSS_SHEET_BACKFILL_LABEL)}${titleTipsHtml(CROSS_SHEET_BACKFILL_TIPS)}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="dialog-body scenario-config-body">
          <div class="scenario-config-row">
            <span class="scenario-config-label">来源 Sheet</span>
            <input class="scenario-config-input" type="text" data-field="sourceSheetName" placeholder="同一原始账单中的 Sheet 名，如 USD">
          </div>
          <div class="scenario-config-row">
            <span class="scenario-config-label">待回填行条件</span>
            <span class="cross-sheet-backfill-condition-summary" data-role="condition-summary"></span>
            <button class="secondary-btn small" type="button" data-action="edit-conditions">条件设置</button>
          </div>
          <div class="scenario-config-row">
            <span class="scenario-config-label">配对方式${labelTipsHtml(CROSS_SHEET_BACKFILL_MATCH_TIPS)}</span>
            <select class="scenario-config-input scenario-config-input-narrow" data-field="matchMode">
              ${CROSS_SHEET_BACKFILL_MATCH_MODES.map((item) => `<option value="${item.value}">${escapeHtml(item.label)}</option>`).join('')}
            </select>
          </div>
          <div class="scenario-config-row">
            <span class="scenario-config-label">本表配对字段</span>
            <select class="scenario-config-input" data-field="matchField"></select>
          </div>
          <div class="scenario-config-row">
            <span class="scenario-config-label">来源配对字段</span>
            <input class="scenario-config-input" type="text" data-field="sourceMatchField" placeholder="来源 Sheet 的表头名，如 Credit Amount">
          </div>
          <div class="scenario-config-row">
            <span class="scenario-config-label">来源日期格式${labelTipsHtml(CROSS_SHEET_BACKFILL_DATE_ORDER_TIPS)}</span>
            <select class="scenario-config-input scenario-config-input-narrow cross-sheet-backfill-date-order" data-field="sourceDateOrder">
              ${CROSS_SHEET_BACKFILL_DATE_ORDERS.map((item) => `<option value="${item.value}">${escapeHtml(item.label)}</option>`).join('')}
            </select>
          </div>
          <div class="scenario-config-row scenario-config-row-multi">
            <span class="scenario-config-label">回填字段</span>
            <div class="scenario-config-multi-wrap">
              <div class="scenario-config-multi-rows" data-role="backfill-fields"></div>
              <button class="text-action small" type="button" data-action="add-field">+ 新增回填字段</button>
            </div>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;

      const sourceSheetInput = dialog.querySelector('[data-field="sourceSheetName"]');
      const matchModeSelect = dialog.querySelector('[data-field="matchMode"]');
      const matchFieldSelect = dialog.querySelector('[data-field="matchField"]');
      const sourceMatchInput = dialog.querySelector('[data-field="sourceMatchField"]');
      const dateOrderSelect = dialog.querySelector('[data-field="sourceDateOrder"]');
      const summary = dialog.querySelector('[data-role="condition-summary"]');
      const fieldsContainer = dialog.querySelector('[data-role="backfill-fields"]');
      bindFloatingTips({ overlay, root: dialog, scroller: dialog.querySelector('.scenario-config-body') });

      function renderFieldOptions(selected) {
        const options = ['<option value="">（请选择）</option>']
          .concat(headerList.map((header) => (
            `<option value="${escapeHtml(header)}"${header === selected ? ' selected' : ''}>${escapeHtml(templateFieldLabel(headers, header))}</option>`
          )));
        // 模板【更新】后字段已不在表头：保留一个「（已删除）」选项，保存模板时由主进程拒绝。
        if (selected && !headerSet.has(selected)) {
          options.push(`<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)}（已删除）</option>`);
        }
        return options.join('');
      }

      function isStale(field) {
        return Boolean(field) && !headerSet.has(field);
      }

      function renderSummary() {
        const text = formatRowFilterRulesSummary(draft.rowRules, headers);
        summary.textContent = text || '未设置';
        summary.title = text;
        summary.classList.toggle('is-empty', !text);
      }

      function renderFields() {
        fieldsContainer.innerHTML = draft.backfillFields.map((item, index) => `
          <div class="scenario-config-multi-row" data-index="${index}">
            <select class="scenario-config-input${isStale(item.targetField) ? ' is-stale' : ''}" data-backfill-field="targetField" title="本表字段">${renderFieldOptions(item.targetField)}</select>
            <span class="cross-sheet-backfill-arrow" aria-hidden="true">←</span>
            <input class="scenario-config-input" type="text" data-backfill-field="sourceField" value="${escapeHtml(item.sourceField)}" placeholder="来源 Sheet 的表头名" title="来源字段">
            <button class="icon-close-small" type="button" data-backfill-action="remove" title="删除该回填字段">×</button>
          </div>
        `).join('');
      }

      sourceSheetInput.value = draft.sourceSheetName;
      matchModeSelect.value = draft.matchMode;
      matchFieldSelect.innerHTML = renderFieldOptions(draft.matchField);
      matchFieldSelect.classList.toggle('is-stale', isStale(draft.matchField));
      sourceMatchInput.value = draft.sourceMatchField;
      dateOrderSelect.value = draft.sourceDateOrder;

      sourceSheetInput.addEventListener('input', () => { draft.sourceSheetName = sourceSheetInput.value; });
      sourceMatchInput.addEventListener('input', () => { draft.sourceMatchField = sourceMatchInput.value; });
      matchModeSelect.addEventListener('change', () => {
        draft.matchMode = matchModeSelect.value;
      });
      matchFieldSelect.addEventListener('change', () => {
        draft.matchField = matchFieldSelect.value;
        matchFieldSelect.classList.toggle('is-stale', isStale(draft.matchField));
      });
      dateOrderSelect.addEventListener('change', () => { draft.sourceDateOrder = dateOrderSelect.value; });

      fieldsContainer.addEventListener('change', (event) => {
        const control = event.target.closest('select[data-backfill-field]');
        const row = control && control.closest('[data-index]');
        const item = row && draft.backfillFields[Number(row.dataset.index)];
        if (!item) return;
        item.targetField = control.value;
        control.classList.toggle('is-stale', isStale(control.value));
      });
      fieldsContainer.addEventListener('input', (event) => {
        const input = event.target.closest('input[data-backfill-field]');
        const row = input && input.closest('[data-index]');
        const item = row && draft.backfillFields[Number(row.dataset.index)];
        if (item) item.sourceField = input.value;
      });
      fieldsContainer.addEventListener('click', (event) => {
        const removeButton = event.target.closest('button[data-backfill-action="remove"]');
        const row = removeButton && removeButton.closest('[data-index]');
        if (!row) return;
        // 删到最后一行时保留一个空白行
        if (draft.backfillFields.length > 1) draft.backfillFields.splice(Number(row.dataset.index), 1);
        else draft.backfillFields = [createBlankCrossSheetBackfillField()];
        renderFields();
      });
      dialog.querySelector('[data-action="add-field"]').addEventListener('click', () => {
        draft.backfillFields.push(createBlankCrossSheetBackfillField());
        renderFields();
      });

      dialog.querySelector('[data-action="edit-conditions"]').addEventListener('click', () => {
        pushModal(overlay, () => createRowFilterRulesDialog({
          headers,
          initialRules: draft.rowRules,
          tooltip: CROSS_SHEET_BACKFILL_CONDITION_TOOLTIP,
          title: '待回填行条件',
          label: '待回填行条件',
          addLabel: '+ 新增条件规则',
          missingMessage: `${CROSS_SHEET_BACKFILL_LABEL}：请至少设置一条待回填行条件`,
          onDone: (nextRules) => {
            draft.rowRules = cloneRowFilterRules(nextRules);
            renderSummary();
            returnToModal(overlay);
          },
          onCancel: () => {
            returnToModal(overlay);
          }
        }));
      });

      dialog.querySelector('[data-action="save"]').addEventListener('click', () => {
        const excludedTargetFields = typeof getExcludedTargetFields === 'function' ? getExcludedTargetFields() : [];
        const { rule, errors } = normalizeCrossSheetBackfillDraft(draft, { excludedTargetFields });
        if (errors.length) {
          pushAlert(overlay, () => createAlertDialog(errors.map((line) => escapeHtml(line)).join('<br>'), { onConfirm: null }));
          return;
        }
        onDone(rule);
      });
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => onCancel());
      dialog.querySelector('.icon-close').addEventListener('click', () => onCancel());

      renderSummary();
      renderFields();
      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v3.2.19 映射字段「逻辑取值」：候补字段取值 ====================
    // 组件参考 月度 pending 数据核对 → 规则管理 → 对账字段（renderer-pending.js buildColumn）：
    // 序号即优先级，首行【新增】在末尾追加一行，其余行【删除】；默认两个单选下拉框。
    // 【保存】只校验并暂存，随映射关系管理【保存】提交；【取消】/ × 不改暂存。与 main.js 保存校验同口径。
    // v3.2.21：候补下拉框分「源字段」「特征值」两组，特征值候补存 `__FEATURE_FILTER__:<id>`，显示名称。
    function createLogicValueDialog({ targetField = '', headers = [], featureFilters = [], initialFields = [], onDone, onCancel }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card scenario-config-card logic-value-card';
      const headerList = (Array.isArray(headers) ? headers : []).map((header) => String(header ?? '')).filter((header) => header !== '');
      const headerSet = new Set(headerList);
      const featureList = (Array.isArray(featureFilters) ? featureFilters : [])
        .filter((item) => item && String(item.id ?? '').trim() !== '')
        .map((item) => ({ value: buildLogicValueFeatureCandidate(item.id), name: String(item.name ?? '') }));
      const featureValueSet = new Set(featureList.map((item) => item.value));
      const isKnownCandidate = (field) => (parseLogicValueFeatureCandidate(field) === null ? headerSet.has(field) : featureValueSet.has(field));
      const fields = (Array.isArray(initialFields) ? initialFields : []).map((field) => String(field ?? '').trim()).filter(Boolean);
      while (fields.length < LOGIC_VALUE_MIN_FIELDS) fields.push('');
      const tips = `按序号从上到下取值：第 1 个字段去首尾空白后为空时取第 2 个，依此类推；全部为空时输出为空。`
        + `候补可选特征值，未筛出特征值时视为空、取下一个。`
        + `取到的值再按「${targetField}」的规则规范化（如日期、金额）。`;

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">${escapeHtml(LOGIC_VALUE_MAPPING_FIELD)}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="dialog-body scenario-config-body">
          <div class="scenario-config-row scenario-config-row-multi logic-value-config-row">
            <span class="scenario-config-label logic-value-label">候补字段取值${titleTipsHtml(tips, { inline: true })}</span>
            <div class="logic-value-rows" data-role="logic-value-rows"></div>
          </div>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="save">保存</button>
          <button class="secondary-btn small" type="button" data-action="cancel">取消</button>
        </div>
      `;

      const container = dialog.querySelector('[data-role="logic-value-rows"]');

      // 特征值候补以 NUL 开头，不能写进 HTML：先记下标，render() 解析后再用 DOM 属性赋值
      let deferredOptionValues = [];
      function renderFieldOptions(selected) {
        const option = (value, text) => {
          let valueAttribute = `value="${escapeHtml(value)}"`;
          if (parseLogicValueFeatureCandidate(value) !== null) {
            deferredOptionValues.push(value);
            valueAttribute = `data-option-value="${deferredOptionValues.length - 1}"`;
          }
          return `<option ${valueAttribute}${value === selected ? ' selected' : ''}>${escapeHtml(text)}</option>`;
        };
        const options = ['<option value="">（请选择）</option>'];
        const headerOptions = headerList.map((header) => option(header, templateFieldLabel(headers, header)));
        const featureOptions = featureList.map((item) => option(item.value, item.name));
        if (featureOptions.length) {
          options.push(`<optgroup label="源字段">${headerOptions.join('')}</optgroup>`);
          options.push(`<optgroup label="特征值">${featureOptions.join('')}</optgroup>`);
        } else {
          options.push(...headerOptions);
        }
        // 模板【更新】后候补字段已不在表头、或特征值已不存在：保留「（已删除）」选项，保存模板时由主进程拒绝。
        if (selected && !isKnownCandidate(selected)) {
          const text = parseLogicValueFeatureCandidate(selected) === null ? `${selected}（已删除）` : '特征值（已删除）';
          options.push(option(selected, text));
        }
        return options.join('');
      }

      function render() {
        deferredOptionValues = [];
        container.innerHTML = fields.map((field, index) => `
          <div class="logic-value-row" data-index="${index}">
            <span class="logic-value-serial">${index + 1}.</span>
            <select class="mapping-select logic-value-select${field && !isKnownCandidate(field) ? ' is-stale' : ''}" data-index="${index}">${renderFieldOptions(field)}</select>
            <button class="logic-value-row-btn" type="button" data-role="${index === 0 ? 'add' : 'remove'}" data-index="${index}">${index === 0 ? '新增' : '删除'}</button>
          </div>
        `).join('');
        container.querySelectorAll('option[data-option-value]').forEach((optionElement) => {
          optionElement.value = deferredOptionValues[Number(optionElement.dataset.optionValue)];
        });
      }

      container.addEventListener('change', (event) => {
        const select = event.target.closest('select.logic-value-select');
        if (!select) return;
        fields[Number(select.dataset.index)] = select.value;
        select.classList.toggle('is-stale', Boolean(select.value) && !isKnownCandidate(select.value));
      });
      container.addEventListener('click', (event) => {
        const button = event.target.closest('button.logic-value-row-btn');
        if (!button) return;
        if (button.dataset.role === 'add') fields.push('');
        else fields.splice(Number(button.dataset.index), 1);
        render();
      });

      dialog.querySelector('[data-action="save"]').addEventListener('click', () => {
        const selected = fields.map((field) => String(field || '').trim()).filter(Boolean);
        const duplicated = selected.filter((field, index) => selected.indexOf(field) !== index);
        const errors = [];
        if (duplicated.length) {
          errors.push(`候补字段不能重复：${Array.from(new Set(duplicated)).map((field) => describeLogicValueCandidate(field, featureFilters, headers)).join('、')}`);
        }
        if (selected.length < LOGIC_VALUE_MIN_FIELDS) errors.push(`请至少选择 ${LOGIC_VALUE_MIN_FIELDS} 个候补字段`);
        if (errors.length) {
          pushAlert(overlay, () => createAlertDialog(errors.map((line) => escapeHtml(line)).join('<br>'), { onConfirm: null }));
          return;
        }
        onDone(selected);
      });
      dialog.querySelector('[data-action="cancel"]').addEventListener('click', () => onCancel());
      dialog.querySelector('.icon-close').addEventListener('click', () => onCancel());

      render();
      overlay.appendChild(dialog);
      return overlay;
    }

    // ==================== v1.4.9 弹框 2: 拆分/合并账单映射关系管理 ====================
    // TechDoc §7.3 / PRD §4.3
    function createBillSplitRowsDialog({
      template,
      initialRows = [],
      initialAmountRules = [],
      initialBillSplitMeta = { signedAmountSourceField: '' },
      // v3.2.21：字段映射特殊处理可选的模板字段（由主映射弹窗按拆分映射设置同口径计算并排除账户号、币种、发生额、余额、BillDate）
      feeFieldMappingTemplateFields = [],
      // v3.2.21：主进程读取打开时配置时签发的恢复令牌（【返回】/ × 撤销时随快照提交，主进程只接受自己签发的快照）
      restoreToken = null,
      onClose
    }) {
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card bill-split-rows-card';

      let currentRows = (initialRows || []).map((r) => ({ ...r }));
      let currentAmountRules = (initialAmountRules || []).map((r) => ({ ...r }));
      // v3.2.21：打开时的配置快照。【返回】/ × 在本次打开后发出过写入时按它恢复（只恢复本弹窗管理的部分，见主进程）。
      const openingSnapshot = JSON.parse(JSON.stringify({
        templateId: template.id,
        billSplitRows: initialRows || [],
        billSplitAmountRules: initialAmountRules || [],
        billSplitMeta: initialBillSplitMeta || {}
      }));
      let touched = false;
      let revertBlocked = false;
      // v3.2.19：拆分配置含正负号/指定账单与费用账单特殊取值（勾选状态、公式）。
      // v3.2.21：另含费用账单字段映射特殊处理（勾选状态、设置）。
      function toBillSplitMeta(meta) {
        return {
          signedAmountSourceField: String((meta && meta.signedAmountSourceField) || ''),
          signedAmountTargetSeqNos: Array.isArray(meta?.signedAmountTargetSeqNos) ? meta.signedAmountTargetSeqNos.slice() : [],
          byFieldAmountTargetSeqNos: Array.isArray(meta?.byFieldAmountTargetSeqNos) ? meta.byFieldAmountTargetSeqNos.slice() : [],
          feeAmountFormulaEnabled: meta?.feeAmountFormulaEnabled === true,
          feeAmountFormula: Array.isArray(meta?.feeAmountFormula)
            ? meta.feeAmountFormula.map(item => ({ field: String(item?.field || ''), op: String(item?.op || '') }))
            : [],
          feeFieldMappingEnabled: meta?.feeFieldMappingEnabled === true,
          feeFieldMappings: cloneFeeFieldMappings(meta?.feeFieldMappings)
        };
      }
      let currentBillSplitMeta = toBillSplitMeta(initialBillSplitMeta);
      // 正负号/指定账单的保存载荷不带费用账单字段，合并回当前配置而不是整体替换。
      function applySignedMeta(payload) {
        currentBillSplitMeta = {
          ...currentBillSplitMeta,
          signedAmountSourceField: String(payload.signedAmountSourceField || ''),
          signedAmountTargetSeqNos: (payload.signedAmountTargetSeqNos || []).slice(),
          byFieldAmountTargetSeqNos: (payload.byFieldAmountTargetSeqNos || []).slice()
        };
      }

      const templateId = template.id;
      let activeWrite = null;
      let closing = false;
      let configurationNeedsReload = false;
      let deletePreviewEpoch = 0;
      const parentHandle = () => modalBridge.host.getHandle(overlay);
      const isCurrent = (target = overlay) => Boolean(parentHandle()?.isOpen() && modalBridge.host.getHandle(target)?.isTop());
      const canInteract = () => !configurationNeedsReload && !activeWrite && !closing && isCurrent();
      // v3.2.21：挂载即激活本窗口的撤销会话（同模板其他会话作废，同一时间只有当前窗口能撤销）。激活须成功才允许写入：
      //   本窗口的会话可能在挂载前已被迟到的旧打开请求挤掉，此时写入后【返回】无法撤销；激活失败（含 IPC 异常）即暂停
      //   本窗口配置写入，提示关闭后重新打开（【返回】/ × 只关闭）。写入口经 runWrite 等待激活结果。
      //   没有令牌（主入口不会这样打开，仅界面预览）时不激活、不提示，写入同样被拒。
      const RESTORE_UNAVAILABLE_MESSAGE = '未能建立【返回】的撤销点，暂不能编辑。请关闭后重新打开';
      const CONFIGURATION_RELOAD_MESSAGE = '当前配置未能重新读取，已暂停保存。请关闭后重新打开以确认';
      // v3.2.21：子窗（【设置】）的保存已生效但模板库文件同步失败时，提示等子窗关闭、回到行管理后再显示（见 showPendingLibrarySyncNotice）
      let pendingLibrarySyncNotice = '';
      function showPendingLibrarySyncNotice() {
        const notice = pendingLibrarySyncNotice;
        pendingLibrarySyncNotice = '';
        if (notice && isCurrent()) pushModal(parentHandle(), () => createAlertDialog(notice, { onConfirm: null, logLevel: 'warning' }));
      }
      let restoreActivation = Promise.resolve(false);
      // pending：激活回包未到；activated / failed：已有结果（无令牌时为 failed，但不主动提示）
      let restoreActivationState = 'failed';
      let restoreActivationFailed = false;
      function activateRestoreSession() {
        if (!restoreToken) return;
        restoreActivationState = 'pending';
        restoreActivation = (async () => {
          try {
            const activated = await api.templates.getBillSplitConfig(templateId, { activateRestoreSession: restoreToken });
            return activated?.status === 'success' && activated.restoreSessionActivated === true;
          } catch (_error) {
            return false;
          }
        })();
        restoreActivation.then((activated) => {
          restoreActivationState = activated ? 'activated' : 'failed';
          if (activated || !parentHandle()?.isOpen()) return;
          restoreActivationFailed = true;
          configurationNeedsReload = true;
          revertBlocked = true;
          // 写入进行中时由 runWrite 报错并在结束后锁定；空闲时立即锁定并提示到当前栈顶——行管理本身，或已打开的
          //   【设置】/ 规则等子窗（子窗保留取消 / 关闭，其保存会再次提示，见 runWrite）
          if (activeWrite || closing) return;
          lockConfigurationForReload();
          const top = modalBridge.host.getTop();
          if (top) pushModal(top, () => createAlertDialog(RESTORE_UNAVAILABLE_MESSAGE, { onConfirm: null }));
        });
      }
      registerModal(overlay, {
        canClose: () => !activeWrite && !closing,
        onMount() { activateRestoreSession(); },
        onDispose() {
          ++deletePreviewEpoch;
          // v3.2.21：窗口释放（【确认】/【返回】/ ×、被替换、随父窗口关闭）即结束撤销会话，旧令牌随之失效；
          //   带本窗口令牌，主进程只结束该令牌所属的会话，不影响此后打开的新窗口。结束失败时静默（主进程另按页面清理）。
          if (!restoreToken) return;
          try {
            Promise.resolve(api.templates.getBillSplitConfig(templateId, { endRestoreSession: restoreToken })).catch(() => {});
          } catch (_error) { /* ignore */ }
        }
      });

      // 此父会话的所有写入口（含确认/规则子层）共用一次提交资格。
      async function runWrite(write, { target = overlay, onSuccess, onSettled, showFailure = true, allowReloadPending = false, notifyLibrarySync = true } = {}) {
        if ((configurationNeedsReload && !allowReloadPending) || activeWrite || closing || !isCurrent(target)) {
          // 已暂停配置写入（撤销会话激活失败、保存后重读失败）时，子窗（设置 / 规则）的保存按失败返回原因（子窗对 blocked
          //   不提示），不让仍可编辑的表单无反馈
          if (configurationNeedsReload && !allowReloadPending && !activeWrite && !closing && isCurrent(target)) {
            const failure = { status: 'error', message: restoreActivationFailed ? RESTORE_UNAVAILABLE_MESSAGE : CONFIGURATION_RELOAD_MESSAGE };
            if (showFailure) pushModal(modalBridge.host.getHandle(target), () => createAlertDialog(failure.message, { onConfirm: null }));
            return failure;
          }
          return { status: 'blocked' };
        }
        const operation = { target, parent: parentHandle(), handle: modalBridge.host.getHandle(target) };
        activeWrite = operation;
        pendingLibrarySyncNotice = '';
        ++deletePreviewEpoch;
        const controls = Array.from(new Set([
          ...dialog.querySelectorAll('button, input, select, textarea'),
          ...target.querySelectorAll('button, input, select, textarea')
        ])).map(element => [element, element.disabled]);
        controls.forEach(([element]) => { element.disabled = true; });
        let result;
        let restoreUnavailable = false;
        try {
          // 写入前确认本窗口的撤销会话已激活（激活失败则不写库，见 activateRestoreSession）。已激活时同步发出写入；
          //   激活回包未到时等待结果，并在发出首个业务写入前重新核对原父 / 子窗——等待期间被销毁或替换（会话已随释放结束）则不再发出
          const activationPending = restoreActivationState === 'pending';
          const activated = activationPending ? await restoreActivation : restoreActivationState === 'activated';
          if (!activated) {
            restoreUnavailable = true;
            result = { status: 'error', message: RESTORE_UNAVAILABLE_MESSAGE };
          } else if (activationPending && !isCurrent(target)) {
            result = { status: 'blocked' };
          } else {
            // 发出即视为本次打开后有修改（失败也可能已部分落库），【返回】/ × 时按打开时的快照恢复。
            touched = true;
            result = await write();
          }
        }
        catch (error) { result = { status: 'error', message: error?.message || '保存失败' }; }
        finally {
          activeWrite = null;
          if (operation.parent.isOpen()) controls.forEach(([element, disabled]) => {
            if (element.isConnected) element.disabled = disabled;
          });
          if (restoreUnavailable && operation.parent.isOpen()) lockConfigurationForReload();
        }
        // Main 已发出的写与配套写照常结算；仅撤销旧窗口的 UI 续接。
        if (!isCurrent(target)) return result;
        onSettled?.(result);
        if (restoreUnavailable) {
          // 撤销会话激活失败、业务写入未发出：结算回调只把显示还原为已保存的配置（如金额回调按「未重读失败」清除暂停标记），
          //   之后保持暂停并重新锁定
          configurationNeedsReload = true;
          lockConfigurationForReload();
        }
        if (result?.status === 'success') {
          onSuccess?.(result, operation.handle);
          // 已保存（主库已提交、本次设置已生效）但模板库文件同步失败：行管理本身的写入提示到当前栈顶；
          //   子窗的写入由子窗关闭后提示（子窗保存成功即关闭）
          if (result.librarySyncFailed && notifyLibrarySync) {
            const notice = result.message || '已保存，本次设置已生效；模板库文件同步失败，下次启动或修改模板时会重新同步';
            const top = modalBridge.host.getTop();
            if (target !== overlay) pendingLibrarySyncNotice = notice;
            else if (top && operation.parent.isOpen()) pushModal(top, () => createAlertDialog(notice, { onConfirm: null, logLevel: 'warning' }));
          }
        } else if (showFailure) pushModal(operation.handle, () => createAlertDialog(result?.message || '保存失败', { onConfirm: null }));
        return result;
      }
      function snapshotMeta(overrides = {}) {
        return { templateId, signedAmountSourceField: currentBillSplitMeta.signedAmountSourceField,
          signedAmountTargetSeqNos: currentBillSplitMeta.signedAmountTargetSeqNos.slice(),
          byFieldAmountTargetSeqNos: currentBillSplitMeta.byFieldAmountTargetSeqNos.slice(), ...overrides };
      }

      const headers = Array.isArray(template.headers) ? template.headers : [];
      // 排除特殊枚举，仅剩 template.headers 本身（AC1-31）
      const headerOptionsHtml = ['<option value=""></option>']
        .concat(headers.map((h) => `<option value="${escapeHtml(h)}">${escapeHtml(templateFieldLabel(headers, h) || '(空白字段)')}</option>`))
        .join('');

      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">拆分/合并账单映射关系管理</div>
          <div class="bill-split-rows-header-actions">
            <label class="bill-split-merge-checkbox-label">
              <input type="checkbox" class="bill-split-merge-checkbox" />
              <span>合并账单</span>
            </label>
            <div class="bill-split-merge-picker" hidden>
              <button class="bill-split-merge-picker-trigger secondary-btn small" type="button">请选择账单序号</button>
              <div class="bill-split-merge-picker-panel" hidden></div>
            </div>
            <button class="secondary-btn small bill-split-merge-done-btn" type="button" hidden>完成</button>
            <button class="icon-close" type="button">×</button>
          </div>
        </div>
        <div class="bill-split-rows-body">
          <div class="bill-split-row-count-line">
            <label>需要拆分成几份账单</label>
            <input type="number" class="bill-split-row-count-input" min="1" max="99" />
            <button class="secondary-btn small bill-split-row-count-done-btn" type="button">拆</button>
          </div>
          <div class="table-wrapper bill-split-rows-table-wrapper">
            <table class="data-table bill-split-rows-table">
              <thead>
                <tr>
                  <th>账单序号</th>
                  <th>Currency</th>
                  <th>Credit Amount</th>
                  <th>Debit Amount</th>
                  <th>执行操作</th>
                  <th class="bill-split-fee-bill-header">费用账单</th>
                </tr>
              </thead>
              <tbody></tbody>
            </table>
          </div>
          <hr class="bill-split-sub-section-divider" />
          <div class="bill-split-sub-section">
            <h3>发生额取值设置</h3>
            <div class="bill-split-sub-row bill-split-sub-row-pair">
              <div class="bill-split-sub-item bill-split-signed-item">
                <label>按正负号取发生额</label>
                <select class="mapping-select bill-split-signed-select">${headerOptionsHtml}</select>
                <label class="bill-split-target-seq-label bill-split-signed-target-seq-label" hidden>
                  <input type="checkbox" class="bill-split-target-seq-checkbox bill-split-signed-target-seq-checkbox" />
                  <span>指定账单实现功能</span>
                </label>
                <div class="bill-split-target-seq-picker bill-split-signed-target-seq-picker" hidden>
                  <button class="bill-split-target-seq-trigger secondary-btn small" type="button">选择账单序号</button>
                  <div class="bill-split-target-seq-panel bill-split-signed-target-seq-panel" hidden></div>
                </div>
              </div>
              <div class="bill-split-sub-item bill-split-by-field-item">
                <label>按字段取发生额</label>
                <select class="mapping-select bill-split-by-field-select">
                  <option value=""></option>
                  <option value="是">是</option>
                </select>
                <button class="secondary-btn small bill-split-amount-rules-manage-btn" type="button" hidden>发生额映射关系管理</button>
                <label class="bill-split-target-seq-label bill-split-by-field-target-seq-label" hidden>
                  <input type="checkbox" class="bill-split-target-seq-checkbox bill-split-by-field-target-seq-checkbox" />
                  <span>指定账单实现功能</span>
                </label>
                <div class="bill-split-target-seq-picker bill-split-by-field-target-seq-picker" hidden>
                  <button class="bill-split-target-seq-trigger secondary-btn small" type="button">选择账单序号</button>
                  <div class="bill-split-target-seq-panel bill-split-by-field-target-seq-panel" hidden></div>
                </div>
              </div>
            </div>
          </div>
          <div class="bill-split-sub-section bill-split-fee-section">
            <h3>费用账单设置</h3>
            <div class="bill-split-sub-row bill-split-sub-row-pair">
              <div class="bill-split-sub-item bill-split-fee-formula-row">
                <label for="billSplitFeeFormulaCheckbox${escapeHtml(String(templateId))}">发生额取值特殊处理</label>
                <input type="checkbox" id="billSplitFeeFormulaCheckbox${escapeHtml(String(templateId))}" class="bill-split-fee-formula-checkbox" />
                <button class="secondary-btn small bill-split-fee-formula-settings-btn" type="button" hidden>设置</button>
              </div>
              <div class="bill-split-sub-item bill-split-fee-field-mapping-row">
                <label for="billSplitFeeFieldMappingCheckbox${escapeHtml(String(templateId))}">字段映射特殊处理</label>
                <input type="checkbox" id="billSplitFeeFieldMappingCheckbox${escapeHtml(String(templateId))}" class="bill-split-fee-field-mapping-checkbox" />
                <button class="secondary-btn small bill-split-fee-field-mapping-settings-btn" type="button" hidden>设置</button>
              </div>
              <span class="bill-split-fee-formula-hint" hidden>请先在上方表格中勾选费用账单</span>
            </div>
          </div>
        </div>
        <div class="dialog-actions right bill-split-rows-footer">
          <button class="primary-btn small bill-split-rows-done-btn" type="button">确认</button>
          <button class="secondary-btn small bill-split-rows-back-btn" type="button">返回</button>
        </div>
      `;

      const tableBody = dialog.querySelector('.bill-split-rows-table tbody');
      const nInput = dialog.querySelector('.bill-split-row-count-input');
      const nDoneBtn = dialog.querySelector('.bill-split-row-count-done-btn');
      const mergeCheckbox = dialog.querySelector('.bill-split-merge-checkbox');
      const mergePicker = dialog.querySelector('.bill-split-merge-picker');
      const mergePickerTrigger = dialog.querySelector('.bill-split-merge-picker-trigger');
      const mergePickerPanel = dialog.querySelector('.bill-split-merge-picker-panel');
      const mergeDoneBtn = dialog.querySelector('.bill-split-merge-done-btn');
      let mergeSelectedSeqNos = [];
      const signedSelect = dialog.querySelector('.bill-split-signed-select');
      const byFieldSelect = dialog.querySelector('.bill-split-by-field-select');
      const amountRulesManageBtn = dialog.querySelector('.bill-split-amount-rules-manage-btn');
      const feeFormulaCheckbox = dialog.querySelector('.bill-split-fee-formula-checkbox');
      const feeFormulaSettingsBtn = dialog.querySelector('.bill-split-fee-formula-settings-btn');
      const feeFormulaHint = dialog.querySelector('.bill-split-fee-formula-hint');
      const feeFieldMappingCheckbox = dialog.querySelector('.bill-split-fee-field-mapping-checkbox');
      const feeFieldMappingSettingsBtn = dialog.querySelector('.bill-split-fee-field-mapping-settings-btn');

      // 指定账单实现功能 UI elements
      const signedTargetSeqLabel = dialog.querySelector('.bill-split-signed-target-seq-label');
      const signedTargetSeqCheckbox = dialog.querySelector('.bill-split-signed-target-seq-checkbox');
      const signedTargetSeqPicker = dialog.querySelector('.bill-split-signed-target-seq-picker');
      const signedTargetSeqTrigger = signedTargetSeqPicker.querySelector('.bill-split-target-seq-trigger');
      const signedTargetSeqPanel = dialog.querySelector('.bill-split-signed-target-seq-panel');

      const byFieldTargetSeqLabel = dialog.querySelector('.bill-split-by-field-target-seq-label');
      const byFieldTargetSeqCheckbox = dialog.querySelector('.bill-split-by-field-target-seq-checkbox');
      const byFieldTargetSeqPicker = dialog.querySelector('.bill-split-by-field-target-seq-picker');
      const byFieldTargetSeqTrigger = byFieldTargetSeqPicker.querySelector('.bill-split-target-seq-trigger');
      const byFieldTargetSeqPanel = dialog.querySelector('.bill-split-by-field-target-seq-panel');

      // 初始化副区域 UI
      signedSelect.value = currentBillSplitMeta.signedAmountSourceField || '';
      byFieldSelect.value = currentAmountRules.length > 0 ? '是' : '';
      amountRulesManageBtn.hidden = currentAmountRules.length === 0;

      // 指定账单实现功能：初始化
      function initTargetSeqUI() {
        const hasSignedValue = Boolean(signedSelect.value);
        signedTargetSeqLabel.hidden = !hasSignedValue;
        if (hasSignedValue && currentBillSplitMeta.signedAmountTargetSeqNos.length > 0) {
          signedTargetSeqCheckbox.checked = true;
          signedTargetSeqPicker.hidden = false;
          updateTargetSeqTriggerLabel(signedTargetSeqTrigger, currentBillSplitMeta.signedAmountTargetSeqNos);
        } else {
          signedTargetSeqCheckbox.checked = false;
          signedTargetSeqPicker.hidden = true;
        }

        const hasByFieldValue = byFieldSelect.value === '是';
        byFieldTargetSeqLabel.hidden = !hasByFieldValue;
        if (hasByFieldValue && currentBillSplitMeta.byFieldAmountTargetSeqNos.length > 0) {
          byFieldTargetSeqCheckbox.checked = true;
          byFieldTargetSeqPicker.hidden = false;
          updateTargetSeqTriggerLabel(byFieldTargetSeqTrigger, currentBillSplitMeta.byFieldAmountTargetSeqNos);
        } else {
          byFieldTargetSeqCheckbox.checked = false;
          byFieldTargetSeqPicker.hidden = true;
        }
      }

      function updateTargetSeqTriggerLabel(trigger, seqNos) {
        if (seqNos.length === 0) {
          trigger.textContent = '选择账单序号';
        } else if (seqNos.length <= 5) {
          trigger.textContent = `已选: ${seqNos.join(', ')}`;
        } else {
          trigger.textContent = `已选: ${seqNos.length} 项`;
        }
      }

      function getCurrentSeqNos() {
        return currentRows.map((r) => r.seqNo);
      }

      function renderTargetSeqPanel(panel, selectedSeqNos) {
        panel.innerHTML = '';
        const currentSeqNos = getCurrentSeqNos();
        currentSeqNos.forEach((seqNo) => {
          const option = document.createElement('div');
          option.className = 'bill-split-target-seq-option';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.value = String(seqNo);
          checkbox.checked = selectedSeqNos.includes(seqNo);
          const label = document.createElement('span');
          label.textContent = `账单 ${seqNo}`;
          option.append(checkbox, label);
          option.addEventListener('click', (event) => {
            if (event.target === checkbox) return;
            checkbox.checked = !checkbox.checked;
            checkbox.dispatchEvent(new Event('change'));
          });
          panel.appendChild(option);
        });
      }

      function collectSelectedSeqNos(panel) {
        return Array.from(panel.querySelectorAll('input[type="checkbox"]:checked'))
          .map((cb) => Number(cb.value))
          .sort((a, b) => a - b);
      }

      function updateTargetSeqNos(type, seqNos) {
        if (!canInteract()) return;
        const field = type === 'signed' ? 'signedAmountTargetSeqNos' : 'byFieldAmountTargetSeqNos';
        const payload = snapshotMeta({ [field]: seqNos.slice() });
        return runWrite(() => api.templates.saveBillSplitMeta(payload), { onSuccess() {
          currentBillSplitMeta[field] = payload[field].slice();
          rerenderTable();
        } });
      }

      // 按正负号：指定账单 checkbox
      signedTargetSeqCheckbox.addEventListener('change', () => {
        if (!canInteract()) return;
        if (signedTargetSeqCheckbox.checked) {
          signedTargetSeqPicker.hidden = false;
          renderTargetSeqPanel(signedTargetSeqPanel, currentBillSplitMeta.signedAmountTargetSeqNos);
        } else {
          signedTargetSeqPicker.hidden = true;
          signedTargetSeqPanel.hidden = true;
          updateTargetSeqNos('signed', []);
          updateTargetSeqTriggerLabel(signedTargetSeqTrigger, []);
        }
      });

      signedTargetSeqTrigger.addEventListener('click', () => {
        if (!canInteract()) return;
        renderTargetSeqPanel(signedTargetSeqPanel, currentBillSplitMeta.signedAmountTargetSeqNos);
        signedTargetSeqPanel.hidden = !signedTargetSeqPanel.hidden;
      });

      // 按字段区分：指定账单 checkbox
      byFieldTargetSeqCheckbox.addEventListener('change', () => {
        if (!canInteract()) return;
        if (byFieldTargetSeqCheckbox.checked) {
          byFieldTargetSeqPicker.hidden = false;
          renderTargetSeqPanel(byFieldTargetSeqPanel, currentBillSplitMeta.byFieldAmountTargetSeqNos);
        } else {
          byFieldTargetSeqPicker.hidden = true;
          byFieldTargetSeqPanel.hidden = true;
          updateTargetSeqNos('byField', []);
          updateTargetSeqTriggerLabel(byFieldTargetSeqTrigger, []);
        }
      });

      byFieldTargetSeqTrigger.addEventListener('click', () => {
        if (!canInteract()) return;
        renderTargetSeqPanel(byFieldTargetSeqPanel, currentBillSplitMeta.byFieldAmountTargetSeqNos);
        byFieldTargetSeqPanel.hidden = !byFieldTargetSeqPanel.hidden;
      });

      initTargetSeqUI();

      nInput.value = String(currentRows.length || 1);

      function isAmountSourceColumnEnabled() {
        return Boolean(currentBillSplitMeta.signedAmountSourceField) || currentAmountRules.length > 0;
      }

      function applyBillSplit2WayExclusion() {
        const enabled = isAmountSourceColumnEnabled();
        // 副区域状态
        signedSelect.disabled = currentAmountRules.length > 0;
        byFieldSelect.disabled = Boolean(currentBillSplitMeta.signedAmountSourceField);
        // Credit/Debit 列清空（仅被指定的行，或没勾选指定功能时全部清空）
        if (enabled) {
          const hasTargetSeq = signedTargetSeqCheckbox.checked || byFieldTargetSeqCheckbox.checked;
          currentRows.forEach((row) => {
            const isTargeted = currentBillSplitMeta.signedAmountTargetSeqNos.includes(row.seqNo)
              || currentBillSplitMeta.byFieldAmountTargetSeqNos.includes(row.seqNo);
            if (!hasTargetSeq || isTargeted) {
              row.creditSourceField = '';
              row.debitSourceField = '';
            }
          });
        }
      }

      // v3.2.19：费用账单行不读 Credit；启用特殊取值时 Debit 由公式计算。只在界面上显示为空并禁用，
      // 不改行数据：取消费用账单或关闭特殊取值后原映射照常显示，【完成】也按原映射保存。
      function isFeeCreditOverridden(row) {
        return Boolean(row.isFeeBill);
      }
      function isFeeDebitOverridden(row) {
        return Boolean(row.isFeeBill) && currentBillSplitMeta.feeAmountFormulaEnabled;
      }

      // 费用账单设置的两项（发生额取值特殊处理、v3.2.21 字段映射特殊处理）都要求先勾选费用账单行，共用提示。
      function updateFeeFormulaUI() {
        const hasFeeBillRow = currentRows.some((row) => row.isFeeBill);
        const hint = hasFeeBillRow ? '' : '请先在上方表格中勾选费用账单';
        feeFormulaCheckbox.checked = currentBillSplitMeta.feeAmountFormulaEnabled;
        feeFormulaCheckbox.disabled = !hasFeeBillRow;
        feeFormulaCheckbox.title = hint;
        feeFormulaHint.hidden = hasFeeBillRow;
        feeFormulaSettingsBtn.hidden = !(hasFeeBillRow && currentBillSplitMeta.feeAmountFormulaEnabled);
        feeFieldMappingCheckbox.checked = currentBillSplitMeta.feeFieldMappingEnabled;
        feeFieldMappingCheckbox.disabled = !hasFeeBillRow;
        feeFieldMappingCheckbox.title = hint;
        feeFieldMappingSettingsBtn.hidden = !(hasFeeBillRow && currentBillSplitMeta.feeFieldMappingEnabled);
      }

      function renderTableRow(row) {
        const tr = document.createElement('tr');
        const seqDisplay = (row.mergedGroupSeq !== null && row.mergedGroupSeq !== undefined)
          ? String(row.mergedGroupSeq)
          : String(row.seqNo);
        const isMerged = row.mergedGroupSeq !== null && row.mergedGroupSeq !== undefined;
        const isCompleted = row.rowStatus === 'completed';
        const amountEnabled = isAmountSourceColumnEnabled();

        if (isMerged) tr.classList.add('bill-split-merged-row');

        tr.innerHTML = `
          <td>${escapeHtml(seqDisplay)}</td>
          <td>
            <select class="mapping-select bill-split-currency-select" ${isCompleted ? 'hidden' : ''}>${headerOptionsHtml}</select>
            <span class="bill-split-row-view-text" ${isCompleted ? '' : 'hidden'}></span>
          </td>
          <td>
            <select class="mapping-select bill-split-credit-select" ${isCompleted ? 'hidden' : ''}>${headerOptionsHtml}</select>
            <span class="bill-split-row-view-text" ${isCompleted ? '' : 'hidden'}></span>
          </td>
          <td>
            <select class="mapping-select bill-split-debit-select" ${isCompleted ? 'hidden' : ''}>${headerOptionsHtml}</select>
            <span class="bill-split-row-view-text" ${isCompleted ? '' : 'hidden'}></span>
          </td>
          <td class="bill-split-row-actions">
            <button class="text-action bill-split-row-complete-btn" type="button">${isCompleted ? '编辑' : '完成'}</button>
            <button class="text-action danger bill-split-row-delete-btn" type="button">删除</button>
          </td>
          <td class="bill-split-fee-bill-cell">
            <input type="checkbox" class="bill-split-fee-bill-checkbox" aria-label="账单 ${escapeHtml(seqDisplay)} 为费用账单" />
          </td>
        `;

        const currencySel = tr.querySelector('.bill-split-currency-select');
        const creditSel = tr.querySelector('.bill-split-credit-select');
        const debitSel = tr.querySelector('.bill-split-debit-select');
        const viewTexts = tr.querySelectorAll('.bill-split-row-view-text');
        const completeBtn = tr.querySelector('.bill-split-row-complete-btn');
        const deleteBtn = tr.querySelector('.bill-split-row-delete-btn');
        const feeBillCheckbox = tr.querySelector('.bill-split-fee-bill-checkbox');

        const shownCredit = isFeeCreditOverridden(row) ? '' : (row.creditSourceField || '');
        const shownDebit = isFeeDebitOverridden(row) ? '' : (row.debitSourceField || '');
        currencySel.value = row.currencySourceField || '';
        creditSel.value = shownCredit;
        debitSel.value = shownDebit;

        // 完成态：显示纯文本
        if (isCompleted) {
          viewTexts[0].textContent = row.currencySourceField || '';
          viewTexts[1].textContent = shownCredit;
          viewTexts[2].textContent = shownDebit;
        }

        // 指定账单实现功能：检查是否启用 + 当前行是否被指定
        const hasTargetSeqChecked = signedTargetSeqCheckbox.checked || byFieldTargetSeqCheckbox.checked;
        const isTargetedBySigned = currentBillSplitMeta.signedAmountTargetSeqNos.includes(row.seqNo);
        const isTargetedByField = currentBillSplitMeta.byFieldAmountTargetSeqNos.includes(row.seqNo);
        const isTargetedByAny = isTargetedBySigned || isTargetedByField;


        // 禁用规则（仅编辑态生效）
        if (isMerged) {
          currencySel.disabled = true;
          creditSel.disabled = true;
          debitSel.disabled = true;
        } else if (!isCompleted) {
          currencySel.disabled = false;
          if (amountEnabled && hasTargetSeqChecked) {
            // 副区域有值 + 勾选了指定账单：被指定行禁用，未指定行可选
            creditSel.disabled = isTargetedByAny;
            debitSel.disabled = isTargetedByAny;
          } else if (amountEnabled) {
            // 副区域有值 + 没勾选指定账单：所有行 Credit/Debit 禁用
            creditSel.disabled = true;
            debitSel.disabled = true;
          } else {
            creditSel.disabled = false;
            debitSel.disabled = false;
          }
        }

        // v3.2.19：费用账单行 Credit 置灰；启用特殊取值时 Debit 也置灰（由公式计算）。
        if (!isMerged && !isCompleted) {
          if (isFeeCreditOverridden(row)) creditSel.disabled = true;
          if (isFeeDebitOverridden(row)) debitSel.disabled = true;
        }

        completeBtn.disabled = isMerged;
        deleteBtn.disabled = isMerged;
        feeBillCheckbox.checked = Boolean(row.isFeeBill);
        feeBillCheckbox.disabled = isMerged;

        // 同行 Credit !== Debit 校验
        function onCreditDebitChange(which, sel) {
          if (!canInteract() || !tr.isConnected || !currentRows.includes(row)) return;
          const newValue = sel.value;
          // v3.2.19：只和实际生效的另一侧比较；费用行置灰保留的映射不参与生成，不构成冲突。
          const otherValue = which === 'credit'
            ? (isFeeDebitOverridden(row) ? '' : row.debitSourceField)
            : (isFeeCreditOverridden(row) ? '' : row.creditSourceField);
          if (newValue && otherValue && newValue === otherValue) {
            pushAlert(overlay, () => createAlertDialog('同一份拆分账单的 Credit Amount 和 Debit Amount 不能是同一列', {
              onConfirm: null
            }));
            sel.value = which === 'credit' ? (row.creditSourceField || '') : (row.debitSourceField || '');
            return;
          }
          if (which === 'credit') row.creditSourceField = newValue;
          else row.debitSourceField = newValue;
        }

        // 勾选即写入；同一模板只有一行费用账单，以主进程返回的各行标记为准。
        feeBillCheckbox.addEventListener('change', async () => {
          if (!canInteract() || !tr.isConnected || !currentRows.includes(row)) {
            feeBillCheckbox.checked = Boolean(row.isFeeBill);
            return;
          }
          const feeBillSeqNo = feeBillCheckbox.checked ? row.seqNo : null;
          await saveFeeConfiguration({ templateId, feeBillSeqNo }, {
            onSuccess(saved) { applyFeeBillRows(saved.currentRows, feeBillSeqNo); }
          });
        });

        currencySel.addEventListener('change', () => { if (canInteract() && tr.isConnected && currentRows.includes(row)) row.currencySourceField = currencySel.value; });
        creditSel.addEventListener('change', () => { onCreditDebitChange('credit', creditSel); });
        debitSel.addEventListener('change', () => { onCreditDebitChange('debit', debitSel); });

        completeBtn.addEventListener('click', async () => {
          if (!canInteract() || !tr.isConnected || !currentRows.includes(row)) return;
          const nextStatus = isCompleted ? 'draft' : 'completed';
          const payload = { templateId, row: { ...row, rowStatus: nextStatus } };
          await runWrite(() => api.templates.saveBillSplitRow(payload), { onSuccess() {
            row.rowStatus = nextStatus;
            rerenderTable();
          } });
        });

        deleteBtn.addEventListener('click', async () => {
          if (!canInteract() || !tr.isConnected || !currentRows.includes(row)) return;
          const request = ++deletePreviewEpoch;
          const payload = { templateId, seqNo: row.seqNo };
          let preview;
          try { preview = await api.templates.previewDeleteBillSplitRow(payload); }
          catch (error) { preview = { status: 'error', message: error?.message || '预演删除失败' }; }
          if (request !== deletePreviewEpoch || !canInteract() || !tr.isConnected || !currentRows.includes(row)) return;
          // 预检失败不能伪装成无合并组，从而跳过必要确认。
          if (preview?.status !== 'success' || !Array.isArray(preview.dissolvedGroups)) {
            pushModal(parentHandle(), () => createAlertDialog(preview?.message || '预演删除失败', { onConfirm: null }));
            return;
          }
          const dissolvedGroups = preview.dissolvedGroups.slice();
          const performDelete = (target = overlay) => runWrite(() => api.templates.deleteBillSplitRow(payload), {
            target, onSuccess(result, handle) {
              currentRows = result.currentRows || [];
              nInput.value = String(currentRows.length);
              rerenderTable();
              if (target !== overlay) closeModal(handle, { status: 'submitted' });
            }
          });
          if (dissolvedGroups.length > 0) {
            const listText = dissolvedGroups.map(group => `合并组 ${group}`).join('、');
            pushModal(parentHandle(), () => {
              const confirmation = createConfirmDialog({
                message: `删除账单序号 ${payload.seqNo} 将解散以下合并组：${listText}。确认继续？`,
                confirmText: '确认', cancelText: '取消',
                onConfirm: () => performDelete(confirmation)
              });
              registerModal(confirmation, { canClose: () => !activeWrite });
              return confirmation;
            });
          } else await performDelete();
        });

        return tr;
      }

      function rerenderTable() {
        applyBillSplit2WayExclusion();
        tableBody.replaceChildren();
        currentRows.forEach((r) => {
          tableBody.appendChild(renderTableRow(r));
        });
        updateFeeFormulaUI();
        // 已暂停配置写入时，重绘出的行控件同样保持锁定（只留【确认】/【返回】/ ×）
        if (configurationNeedsReload) lockConfigurationForReload();
      }

      // 只同步各行的费用账单标记，保留各行尚未提交的草稿。费用行的 Credit 在界面上不可改，
      // 离开费用账单时以主进程保存的为准（与 Debit 同列时主进程已清空，避免同一列既记收入又记支出）。
      function applyFeeBillRows(serverRows, feeBillSeqNo) {
        const serverBySeq = new Map((Array.isArray(serverRows) ? serverRows : [])
          .map((serverRow) => [Number(serverRow.seqNo), serverRow]));
        currentRows.forEach((row) => {
          const serverRow = serverBySeq.get(Number(row.seqNo));
          const nextFlag = serverRow ? serverRow.isFeeBill === true : row.seqNo === feeBillSeqNo;
          if (row.isFeeBill && !nextFlag && serverRow) row.creditSourceField = String(serverRow.creditSourceField || '');
          row.isFeeBill = nextFlag;
        });
        rerenderTable();
      }

      function applyServerConfig(result) {
        if (result?.status !== 'success') return;
        // 按重读结果重建：收起仍打开的序号面板，之后的点击不会把面板里已撤销的草稿提交回去
        signedTargetSeqPanel.hidden = true;
        byFieldTargetSeqPanel.hidden = true;
        if (mergePickerPanel) mergePickerPanel.hidden = true;
        // 合并账单的待提交序号按旧行选出，重读后可能指向不同账单：清空，要求按重读后的行重新选择
        mergeSelectedSeqNos = [];
        updateMergePickerTriggerLabel();
        currentRows = result.billSplitRows || [];
        currentAmountRules = result.billSplitAmountRules || [];
        currentBillSplitMeta = toBillSplitMeta(result.billSplitMeta);
        signedSelect.value = currentBillSplitMeta.signedAmountSourceField;
        byFieldSelect.value = currentAmountRules.length > 0 ? '是' : '';
        amountRulesManageBtn.hidden = currentAmountRules.length === 0;
        initTargetSeqUI();
        nInput.value = String(currentRows.length);
        rerenderTable();
      }
      async function writeAndReadConfig(write) {
        const result = await write();
        if (result?.status !== 'success' || !isCurrent()) return result;
        return { ...result, config: await api.templates.getBillSplitConfig(templateId) };
      }

      nDoneBtn.addEventListener('click', async () => {
        if (!canInteract()) return;
        const nextN = Number(nInput.value);
        if (!Number.isInteger(nextN) || nextN < 1 || nextN > 99) {
          pushAlert(overlay, () => createAlertDialog('拆分账单份数必须为 1 ~ 99 之间的整数', { onConfirm: null }));
          return;
        }
        const currentM = currentRows.length;
        const doPersist = (target = overlay) => runWrite(() => api.templates.saveBillSplitRowCount({ templateId, nextN }), {
          target, onSuccess(result, handle) {
            currentRows = result.currentRows || [];
            rerenderTable();
            if (target !== overlay) closeModal(handle, { status: 'submitted' });
          }
        });
        if (nextN < currentM) {
          pushModal(parentHandle(), () => {
            const confirmation = createConfirmDialog({
              message: `确认删除最下方的 ${currentM - nextN} 行？已填数据会丢失`,
              confirmText: '确认', cancelText: '取消', onConfirm: () => doPersist(confirmation)
            });
            registerModal(confirmation, { canClose: () => !activeWrite });
            return confirmation;
          });
        } else if (nextN > currentM) await doPersist();
      });

      function getMergeCandidateSeqNos() {
        return currentRows
          .filter((r) => r.rowStatus === 'completed' && (r.mergedGroupSeq === null || r.mergedGroupSeq === undefined))
          .map((r) => Number(r.seqNo));
      }

      function updateMergePickerTriggerLabel() {
        if (!mergePickerTrigger) return;
        if (mergeSelectedSeqNos.length === 0) {
          mergePickerTrigger.textContent = '请选择账单序号';
        } else if (mergeSelectedSeqNos.length <= 5) {
          mergePickerTrigger.textContent = `已选: ${mergeSelectedSeqNos.join(', ')}`;
        } else {
          mergePickerTrigger.textContent = `已选: ${mergeSelectedSeqNos.length} 项`;
        }
      }

      function renderMergePickerPanel() {
        if (!mergePickerPanel) return;
        mergePickerPanel.replaceChildren();
        const candidates = getMergeCandidateSeqNos();
        if (candidates.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'bill-split-merge-picker-empty';
          empty.textContent = '暂无可合并的已完成账单';
          mergePickerPanel.appendChild(empty);
          return;
        }
        candidates.forEach((seqNo) => {
          const option = document.createElement('div');
          option.className = 'bill-split-merge-picker-option';
          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = mergeSelectedSeqNos.includes(seqNo);
          const label = document.createElement('span');
          label.textContent = String(seqNo);
          option.append(checkbox, label);
          option.addEventListener('click', (event) => {
            if (event.target === checkbox) return;
            checkbox.checked = !checkbox.checked;
            checkbox.dispatchEvent(new Event('change'));
          });
          checkbox.addEventListener('change', () => {
            if (checkbox.checked) {
              if (!mergeSelectedSeqNos.includes(seqNo)) {
                mergeSelectedSeqNos.push(seqNo);
                mergeSelectedSeqNos.sort((a, b) => a - b);
              }
            } else {
              mergeSelectedSeqNos = mergeSelectedSeqNos.filter((s) => s !== seqNo);
            }
            updateMergePickerTriggerLabel();
          });
          mergePickerPanel.appendChild(option);
        });
      }

      if (mergePickerTrigger && mergePickerPanel) {
        mergePickerTrigger.addEventListener('click', () => {
        if (!canInteract()) return;
          const isOpen = !mergePickerPanel.hidden;
          mergePickerPanel.hidden = isOpen;
          if (!isOpen) {
            renderMergePickerPanel();
          }
        });
      }

      // 合并账单勾选框
      mergeCheckbox.addEventListener('change', async () => {
        if (!canInteract()) return;
        if (mergeCheckbox.checked) {
          mergeSelectedSeqNos = [];
          mergePicker.hidden = false;
          mergeDoneBtn.hidden = false;
          updateMergePickerTriggerLabel();
          renderMergePickerPanel();
        } else {
          mergePicker.hidden = true;
          mergeDoneBtn.hidden = true;
          mergePickerPanel.hidden = true;
          mergeSelectedSeqNos = [];
          await runWrite(() => writeAndReadConfig(() => api.templates.clearBillSplitMergeGroups({ templateId })), {
            onSuccess: result => applyServerConfig(result.config)
          });
        }
      });

      mergeDoneBtn.addEventListener('click', async () => {
        if (!canInteract()) return;
        const selectedSeqNos = mergeSelectedSeqNos.slice();
        if (selectedSeqNos.length < 2) {
          pushAlert(overlay, () => createAlertDialog('合并账单至少需要选择 2 个账单序号', { onConfirm: null }));
          return;
        }
        await runWrite(() => writeAndReadConfig(() => api.templates.saveBillSplitMergeGroup({ templateId, seqNos: selectedSeqNos })), {
          onSuccess(result) {
            applyServerConfig(result.config);
            mergeSelectedSeqNos = [];
            updateMergePickerTriggerLabel();
            mergePickerPanel.hidden = true;
          }
        });
      });

      // 重读失败后暂停本窗口的配置写入，只保留关闭与完成。
      function lockConfigurationForReload() {
        dialog.querySelectorAll('button, input, select, textarea').forEach(element => {
          if (!element.matches('.icon-close, .bill-split-rows-done-btn, .bill-split-rows-back-btn')) element.disabled = true;
        });
      }

      // v3.2.19：费用账单配置（费用行标记、特殊取值、公式；v3.2.21 起含字段映射特殊处理）保存失败时可能已部分落库。
      // v3.2.21：主库已提交、仅模板库文件同步失败时主进程按已保存返回（librarySyncFailed），由 runWrite 单独提示，不走下方失败路径。
      // 失败时只重读已保存的配置，接纳费用标记与特殊取值/公式（保留各行草稿），不当作回滚、不重试业务写；
      // 重读失败则暂停本窗口配置写入并提示关闭重开。恢复读取与结算受原 handle 资格约束。
      async function saveFeeConfiguration(payload, { target = overlay, showFailure = true, onSuccess } = {}) {
        let persisted = null;
        let reloadFailed = false;
        const result = await runWrite(async () => {
          let saved;
          try { saved = await api.templates.saveBillSplitMeta(payload); }
          catch (error) { saved = { status: 'error', message: error?.message || '保存失败' }; }
          if (saved?.status !== 'success' && isCurrent(target)) {
            try {
              const latest = await api.templates.getBillSplitConfig(templateId);
              if (latest?.status !== 'success' || !Array.isArray(latest.billSplitRows)
                || !latest.billSplitMeta || typeof latest.billSplitMeta !== 'object') throw new Error('读取配置失败');
              persisted = latest;
            } catch (_error) {
              reloadFailed = true;
              saved = { ...saved, message: `${saved?.message || '保存失败'}\n当前配置未能重新读取，请关闭后重新打开以确认。` };
            }
          }
          return saved;
        }, { target, showFailure, onSuccess, onSettled() {
          if (persisted) {
            const meta = toBillSplitMeta(persisted.billSplitMeta);
            currentBillSplitMeta.feeAmountFormulaEnabled = meta.feeAmountFormulaEnabled;
            currentBillSplitMeta.feeAmountFormula = meta.feeAmountFormula;
            currentBillSplitMeta.feeFieldMappingEnabled = meta.feeFieldMappingEnabled;
            currentBillSplitMeta.feeFieldMappings = meta.feeFieldMappings;
            applyFeeBillRows(persisted.billSplitRows, null);
          }
          if (reloadFailed) configurationNeedsReload = true;
        } });
        if (result?.status !== 'success' && dialog.isConnected) {
          rerenderTable();
          if (configurationNeedsReload) lockConfigurationForReload();
        }
        return result;
      }

      async function saveAmountConfiguration(payload, { clearRules = false } = {}) {
        let rulesCleared = false;
        let persisted = null;
        let reloadFailed = false;
        await runWrite(async () => {
          let result;
          try {
            if (clearRules) {
              result = await api.templates.saveBillSplitAmountRules({ templateId, amountSplitRules: [] });
              rulesCleared = result?.status === 'success';
            }
            if (!clearRules || rulesCleared) result = await api.templates.saveBillSplitMeta(payload);
          } catch (error) { result = { status: 'error', message: error?.message || '保存失败' }; }
          // 两次保存独立提交；连 failed/reject 也可能发生在落库后的模板文件同步阶段。
          // 只读当前配置，不重试业务写；已销毁视图不再发起恢复读取。
          if (result?.status !== 'success' && isCurrent()) {
            try {
              const latest = await api.templates.getBillSplitConfig(templateId);
              if (latest?.status !== 'success' || !Array.isArray(latest.billSplitAmountRules)
                || !latest.billSplitMeta || typeof latest.billSplitMeta !== 'object') throw new Error('读取配置失败');
              persisted = latest;
            } catch (_error) {
              reloadFailed = true;
              result = { ...result, message: `${result?.message || '保存失败'}\n当前配置未能重新读取，请关闭后重新打开以确认。` };
            }
          }
          return result;
        }, { onSettled(result) {
          // 必须在 runWrite 恢复旧 disabled 快照之后，按每个已提交阶段重新投影。
          if (persisted) {
            currentAmountRules = persisted.billSplitAmountRules.map(rule => ({ ...rule }));
            currentBillSplitMeta = toBillSplitMeta(persisted.billSplitMeta);
          } else {
            if (rulesCleared) currentAmountRules = [];
            if (result?.status === 'success') applySignedMeta(payload);
          }
          configurationNeedsReload = reloadFailed;
          signedSelect.value = currentBillSplitMeta.signedAmountSourceField;
          byFieldSelect.value = currentAmountRules.length ? '是' : '';
          amountRulesManageBtn.hidden = !currentAmountRules.length;
          initTargetSeqUI();
          // 恢复读取只接纳金额规则/元信息，保留 currentRows 内尚未提交的行草稿。
          rerenderTable();
          if (configurationNeedsReload) lockConfigurationForReload();
        } });
      }

      // 互斥配置链在提交时捕获全部参数；已开始后不因前端销毁截断配套写。
      signedSelect.addEventListener('change', async () => {
        if (!canInteract()) return;
        const newValue = signedSelect.value;
        const clearRules = Boolean(newValue && currentAmountRules.length);
        const payload = snapshotMeta({ signedAmountSourceField: newValue,
          signedAmountTargetSeqNos: newValue ? currentBillSplitMeta.signedAmountTargetSeqNos.slice() : [],
          byFieldAmountTargetSeqNos: newValue ? [] : currentBillSplitMeta.byFieldAmountTargetSeqNos.slice() });
        await saveAmountConfiguration(payload, { clearRules });
      });

      byFieldSelect.addEventListener('change', async () => {
        if (!canInteract()) return;
        const newValue = byFieldSelect.value;
        if (newValue === '是') {
          if (currentBillSplitMeta.signedAmountSourceField) {
            const payload = snapshotMeta({ signedAmountSourceField: '', signedAmountTargetSeqNos: [] });
            await runWrite(() => api.templates.saveBillSplitMeta(payload), { onSuccess() {
              applySignedMeta(payload);
              signedSelect.value = '';
              initTargetSeqUI();
              openBillSplitAmountRulesSubDialog();
            } });
          } else openBillSplitAmountRulesSubDialog();
        } else {
          const payload = snapshotMeta({ byFieldAmountTargetSeqNos: [] });
          await saveAmountConfiguration(payload, { clearRules: true });
        }
      });

      amountRulesManageBtn.addEventListener('click', () => {
        openBillSplitAmountRulesSubDialog();
      });

      // v3.2.19：发生额取值特殊处理（原「费用账单发生额特殊取值逻辑」）——勾选即写入，勾选后显示【设置】。
      feeFormulaCheckbox.addEventListener('change', async () => {
        const enabled = feeFormulaCheckbox.checked;
        if (!canInteract()) {
          feeFormulaCheckbox.checked = currentBillSplitMeta.feeAmountFormulaEnabled;
          return;
        }
        await saveFeeConfiguration({ templateId, feeAmountFormulaEnabled: enabled }, {
          onSuccess() {
            currentBillSplitMeta.feeAmountFormulaEnabled = enabled;
            rerenderTable();
          }
        });
      });

      feeFormulaSettingsBtn.addEventListener('click', () => {
        if (!canInteract()) return;
        pushModal(parentHandle(), () => {
          const child = createBillSplitFeeFormulaDialog({
            template,
            initialFormula: currentBillSplitMeta.feeAmountFormula,
            saveFormula: formula => saveFeeConfiguration({
              templateId, feeAmountFormulaEnabled: true, feeAmountFormula: formula.map(item => ({ ...item }))
            }, { target: child, showFailure: false }),
            onSaved: formula => {
              currentBillSplitMeta.feeAmountFormulaEnabled = true;
              currentBillSplitMeta.feeAmountFormula = formula.map(item => ({ ...item }));
              if (dialog.isConnected) rerenderTable();
              showPendingLibrarySyncNotice();
            }
          });
          return child;
        });
      });

      // v3.2.21：字段映射特殊处理——勾选即写入，勾选后显示【设置】；【设置】弹窗【保存】同时视为勾选。
      feeFieldMappingCheckbox.addEventListener('change', async () => {
        const enabled = feeFieldMappingCheckbox.checked;
        if (!canInteract()) {
          feeFieldMappingCheckbox.checked = currentBillSplitMeta.feeFieldMappingEnabled;
          return;
        }
        await saveFeeConfiguration({ templateId, feeFieldMappingEnabled: enabled }, {
          onSuccess() {
            currentBillSplitMeta.feeFieldMappingEnabled = enabled;
            rerenderTable();
          }
        });
      });

      feeFieldMappingSettingsBtn.addEventListener('click', () => {
        if (!canInteract()) return;
        pushModal(parentHandle(), () => {
          const child = createBillSplitFeeFieldMappingDialog({
            template,
            templateFields: feeFieldMappingTemplateFields,
            initialMappings: currentBillSplitMeta.feeFieldMappings,
            saveMappings: mappings => saveFeeConfiguration({
              templateId, feeFieldMappingEnabled: true, feeFieldMappings: cloneFeeFieldMappings(mappings)
            }, { target: child, showFailure: false }),
            onSaved: mappings => {
              currentBillSplitMeta.feeFieldMappingEnabled = true;
              currentBillSplitMeta.feeFieldMappings = cloneFeeFieldMappings(mappings);
              if (dialog.isConnected) rerenderTable();
              showPendingLibrarySyncNotice();
            }
          });
          return child;
        });
      });

      function openBillSplitAmountRulesSubDialog() {
        if (!canInteract()) return;
        pushModal(parentHandle(), () => {
          const child = createAmountSplitRulesDialog({
            template, initialRules: currentAmountRules, context: 'bill-split',
            saveRules: nextRules => runWrite(() => api.templates.saveBillSplitAmountRules({
              templateId, amountSplitRules: nextRules.map(rule => ({ ...rule }))
            }), { target: child, showFailure: false }),
            onDone: nextRules => {
              if (!canInteract()) return;
              currentAmountRules = nextRules.map(rule => ({ ...rule }));
              byFieldSelect.value = '是';
              amountRulesManageBtn.hidden = false;
              initTargetSeqUI();
              rerenderTable();
            },
            onCancel: () => {
              if (!canInteract()) return;
              byFieldSelect.value = currentAmountRules.length > 0 ? '是' : '';
              initTargetSeqUI();
            }
          });
          return child;
        });
      }

      // 正常关闭后返回关闭后的栈顶（即原父窗口），未关闭或原视图已结束时返回 null（供撤销后的提示只回到原父窗口）。
      async function closeRows() {
        if (activeWrite || closing || !isCurrent()) return null;
        const handle = parentHandle();
        const returnedTop = () => (handle.isOpen() ? null : modalBridge.host.getTop());
        if (typeof onClose !== 'function') { closeModal(handle); return returnedTop(); }
        // 父调用方需要先读取最新配置；等待期间保留原子层，拒绝其他关闭和写入。
        closing = true;
        ++deletePreviewEpoch;
        const controls = Array.from(dialog.querySelectorAll('button, input, select, textarea')).map(element => [element, element.disabled]);
        controls.forEach(([element]) => { element.disabled = true; });
        let failure;
        try { await onClose(Object.freeze({ isCurrent: () => handle.isOpen() && handle.isTop() })); }
        catch (error) { failure = error; }
        finally {
          closing = false;
          if (handle.isOpen()) controls.forEach(([element, disabled]) => { if (element.isConnected) element.disabled = disabled; });
        }
        if (!handle.isOpen() || !handle.isTop()) return null;
        if (failure) {
          pushModal(handle, () => createAlertDialog(failure.message || '返回配置窗口失败', { onConfirm: null }));
          return null;
        }
        closeModal(handle);
        return returnedTop();
      }
      // v3.2.21：【返回】/ ×——本次打开后发出过写入时，先把本弹窗管理的配置恢复为打开时的快照再关闭。
      //   恢复失败时留在弹窗，按重读到的已保存配置显示（可能已部分恢复）；重读失败则暂停配置写入。
      //   已暂停配置写入（保存或撤销失败且重读失败）时不再写库，【返回】/ × 只关闭，按提示重新打开确认当前配置。
      async function revertAndClose() {
        if (activeWrite || closing || !isCurrent()) return;
        // 没有修改，或撤销已失败且无法再重试（令牌失效、撤销后重读失败）：只关闭。
        // 其他原因暂停的配置写入（保存后重读失败）仍尝试撤销：撤销整体替换为打开时的配置，不依赖当前显示。
        if (!touched || revertBlocked) {
          await closeRows();
          return;
        }
        let persisted = null;
        let reloadFailed = false;
        let tokenStale = false;
        const result = await runWrite(async () => {
          let restored;
          try {
            restored = await api.templates.saveBillSplitMeta({
              templateId, restoreSnapshot: JSON.parse(JSON.stringify(openingSnapshot)), restoreToken
            });
          } catch (error) {
            restored = { status: 'error', message: error?.message || '撤销修改失败' };
          }
          if (restored?.status === 'success' || !isCurrent()) return restored;
          // 令牌失效（模板在打开后被替换或修改）不能靠重试撤销：暂停本窗口配置写入，只能关闭后重新打开
          if (restored?.errorCode === 'BILL_SPLIT_RESTORE_TOKEN_STALE') {
            tokenStale = true;
            return restored;
          }
          try {
            const latest = await api.templates.getBillSplitConfig(templateId);
            if (latest?.status !== 'success' || !Array.isArray(latest.billSplitRows)
              || !Array.isArray(latest.billSplitAmountRules)
              || !latest.billSplitMeta || typeof latest.billSplitMeta !== 'object') throw new Error('读取配置失败');
            persisted = latest;
          } catch (_error) {
            reloadFailed = true;
          }
          const detail = restored?.message || '撤销修改失败';
          return {
            ...restored,
            message: reloadFailed
              ? `未能撤销本次修改：${detail}\n当前配置未能重新读取，请关闭后重新打开以确认。`
              : `未能撤销本次修改：${detail}\n已按当前保存的配置显示，可再次点击【返回】重试，或点击【确认】保留当前配置。`
          };
        }, {
          allowReloadPending: true,
          // 撤销的同步失败提示由下方关闭后在原父窗口显示
          notifyLibrarySync: false,
          onSettled(settled) {
            if (settled?.status === 'success') return;
            // 已暂停配置写入的窗口保持暂停（重读成功也只更新显示），需关闭后重新打开。
            if (persisted) applyServerConfig(persisted);
            if (reloadFailed || tokenStale) {
              configurationNeedsReload = true;
              revertBlocked = true;
            }
          }
        });
        if (result?.status === 'success') {
          touched = false;
          const returnedTo = await closeRows();
          // 主库已撤销、只是模板库文件同步失败（启动和下次修改模板时会重新同步）：照常关闭后在原父窗口提示，不再重复撤销；
          //   原视图已结束（被强制销毁、替换）时不提示到其他窗口，主进程已记活动日志
          if (result.librarySyncFailed && returnedTo) {
            pushModal(returnedTo, () => createAlertDialog(result.message || '已撤销本次修改；模板库文件同步失败，下次启动或修改模板时会重新同步', { onConfirm: null, logLevel: 'warning' }));
          }
        } else if (dialog.isConnected && configurationNeedsReload) {
          lockConfigurationForReload();
        }
      }
      dialog.querySelector('.icon-close').addEventListener('click', revertAndClose);
      dialog.querySelector('.bill-split-rows-back-btn').addEventListener('click', revertAndClose);
      // 行级写入已完成，底部【确认】只结束当前窗口，保留本次修改，不新增保存。
      dialog.querySelector('.bill-split-rows-done-btn').addEventListener('click', closeRows);

      dialog.addEventListener('mousedown', (event) => {
        if (!canInteract()) return;
        // v3.2.21：按下【返回】/ × 时不提交指定账单序号面板的选择（本次修改将被撤销；提交写入会占用写锁，松开时点击会被拒）
        if (event.target.closest('.bill-split-rows-back-btn, .icon-close')) return;
        if (!event.target.closest('.bill-split-merge-picker')) {
          if (mergePickerPanel && !mergePickerPanel.hidden) {
            mergePickerPanel.hidden = true;
          }
        }
        if (!event.target.closest('.bill-split-target-seq-picker')) {
          if (!signedTargetSeqPanel.hidden) {
            signedTargetSeqPanel.hidden = true;
            const selected = collectSelectedSeqNos(signedTargetSeqPanel);
            updateTargetSeqNos('signed', selected);
            updateTargetSeqTriggerLabel(signedTargetSeqTrigger, selected);
          }
          if (!byFieldTargetSeqPanel.hidden) {
            byFieldTargetSeqPanel.hidden = true;
            const selected = collectSelectedSeqNos(byFieldTargetSeqPanel);
            updateTargetSeqNos('byField', selected);
            updateTargetSeqTriggerLabel(byFieldTargetSeqTrigger, selected);
          }
        }
      });

      rerenderTable();
      overlay.appendChild(dialog);
      return overlay;
    }

    // v3.2.24：余额管理与余额附加值已移到「设置 → 余额管理」（src/renderer/dialogs/balance-management.js）。

    // v3.2.15：账户映射的“渠道 / 模板”选项。payload.channels 缺省时按模板上的渠道字段推导。
    function buildAccountMappingScopeOptions(payload) {
      const templates = Array.isArray(payload.templates) ? payload.templates : [];
      const channels = Array.isArray(payload.channels) && payload.channels.length
        ? payload.channels.slice()
        : [];
      const knownChannelIds = new Set(channels.map((channel) => Number(channel.id)));
      templates.forEach((template) => {
        const channelId = Number(template.channelId || 0);
        if (channelId && !knownChannelIds.has(channelId)) {
          knownChannelIds.add(channelId);
          channels.push({ id: channelId, name: template.channelName || '' });
        }
      });
      return [
        ...channels.map((channel) => ({
          key: `channel:${channel.id}`,
          label: `${channel.displayName || channel.name}（渠道）`,
          scope: { channelId: Number(channel.id) }
        })),
        ...templates.filter((template) => !template.channelId).map((template) => ({
          key: `template:${template.id}`,
          label: template.displayName || template.name,
          scope: { templateId: Number(template.id) }
        }))
      ];
    }

    // 从子模板进入时默认选中其渠道。
    function resolveAccountMappingScopeKey(scope, templates) {
      if (!scope) return '';
      if (scope.channelId) return `channel:${Number(scope.channelId)}`;
      const template = templates.find((item) => Number(item.id) === Number(scope.templateId));
      if (template && template.channelId) return `channel:${Number(template.channelId)}`;
      return scope.templateId ? `template:${Number(scope.templateId)}` : '';
    }

    // v3.2.15（D8、§4.7）：渠道账户映射冲突——每个账户号单选一条候选；全部选定后才能确认，关闭不改数据。
    function createChannelAccountMappingConflictDialog({ channels = [], onDone, onCancel } = {}) {
      const { setStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card account-card channel-conflict-card';
      const describeCandidate = (candidate) => {
        const rows = Array.isArray(candidate.rows) && candidate.rows.length ? candidate.rows : [candidate];
        const settings = rows.map((item) => {
          const currencyLabel = item.noCurrency ? `缺币种时填 ${item.currency}` : '取账单币种';
          return `${item.billCurrency ? `币种 ${item.billCurrency} → ` : ''}${item.clearingAccountId}（${currencyLabel}）`;
        }).join('；');
        const sources = (candidate.sourceTemplateNames || []).join('、') || '（未知来源）';
        return `${settings}，来自：${sources}`;
      };
      const sections = channels.map((channel, channelIndex) => `
        <div class="channel-conflict-section" data-channel-id="${escapeHtml(String(channel.channelId))}">
          <div class="channel-conflict-title">渠道「${escapeHtml(channel.channelName)}」</div>
          <table class="data-table">
            <thead><tr><th>网银账单账户号</th><th>选择一条设置（清结算系统银行账号、币种与来源子模板）</th></tr></thead>
            <tbody>
              ${channel.conflicts.map((conflict, conflictIndex) => `
                <tr data-bank-account-id="${escapeHtml(conflict.bankAccountId)}">
                  <td>${escapeHtml(conflict.bankAccountId)}</td>
                  <td>${conflict.candidates.map((candidate, candidateIndex) => `
                    <label class="channel-conflict-option">
                      <input type="radio" name="conflict-${channelIndex}-${conflictIndex}" value="${candidateIndex}">
                      ${escapeHtml(describeCandidate(candidate))}
                    </label>`).join('')}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>`).join('');
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">处理渠道账户映射冲突${titleTipsHtml('升级时，同一渠道下的子模板对同一账户号设置了不同的清结算账号或币种。请为每个账户号选定一条，处理前该渠道无法生成账单。')}</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper">${sections}</div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="done" disabled>确认</button>
        </div>
      `;
      const doneButton = dialog.querySelector('[data-action="done"]');
      const radios = Array.from(dialog.querySelectorAll('input[type="radio"]'));
      const conflictRows = Array.from(dialog.querySelectorAll('tr[data-bank-account-id]'));
      const allChosen = () => conflictRows.every((row) => row.querySelector('input[type="radio"]:checked'));
      radios.forEach((radio) => radio.addEventListener('change', () => { doneButton.disabled = !allChosen(); }));
      const writeScope = createDialogWriteScope(overlay, dialog);
      dialog.querySelector('.icon-close').addEventListener('click', () => {
        const closed = closeModal(overlay, { status: 'cancelled', reason: 'cancel' });
        if (closed.status === 'closed' && onCancel) onCancel();
      });
      doneButton.addEventListener('click', async () => {
        if (!allChosen()) return;
        const handle = writeScope.begin();
        if (!handle) return;
        let failure = null;
        try {
          for (const section of dialog.querySelectorAll('.channel-conflict-section')) {
            const choices = Array.from(section.querySelectorAll('tr[data-bank-account-id]')).map((row) => ({
              bankAccountId: row.dataset.bankAccountId,
              candidateIndex: Number(row.querySelector('input[type="radio"]:checked').value)
            }));
            const result = await api.accountMappings.resolveChannelConflicts({
              channelId: Number(section.dataset.channelId),
              choices
            });
            if (result.status !== 'success') { failure = result; break; }
          }
        } catch (error) {
          failure = { status: 'error', message: error.message || '处理账户映射冲突失败' };
        } finally { writeScope.finish(handle); }
        if (!writeScope.isCurrent(handle)) return;
        if (failure) {
          setStatus(failure.message, 'error', { errorReportReady: Boolean(failure.errorReportReady) });
          pushAlert(overlay, () => createAlertDialog(escapeHtml(failure.message)));
          return;
        }
        setStatus('账户映射冲突已处理', 'success');
        try {
          const info = await api.app.getInfo();
          services.acceptAccountMappingCount(info.accountMappingCount);
        } catch (_error) { /* 计数只用于状态栏提示，读取失败不影响已完成的处理 */ }
        if (!writeScope.isCurrent(handle)) return;
        const closed = closeModal(handle, { status: 'submitted' });
        if (closed.status === 'closed' && onDone) onDone();
      });
      overlay.appendChild(dialog);
      return overlay;
    }

    function createAccountMappingDialog(payload) {
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card account-card statement-account-mapping-card';
      // v3.2.15（D7、§4.9）：下拉框为“渠道 / 模板”——全部渠道与普通模板，渠道的子模板不单独列出。
      const scopeOptions = buildAccountMappingScopeOptions(payload);
      const initialScope = payload.currentScope
        || (payload.currentTemplateId ? { templateId: payload.currentTemplateId } : null);
      let activeScopeKey = resolveAccountMappingScopeKey(initialScope, payload.templates || [])
        || (scopeOptions[0] ? scopeOptions[0].key : '');
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="account-mapping-template-select-wrapper">
            渠道 / 模板 <select data-role="template-select"></select>
          </div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="account-mapping-conflict-notice notice-box" data-tone="warning" data-role="conflict-notice" hidden>
          <span data-role="conflict-text"></span>
          <button class="text-action" type="button" data-action="resolve-conflicts">处理冲突</button>
        </div>
        <div class="table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>网银账单账户号</th>
                <th>币种${titleTipsHtml('同一个网银账单账户号在不同币种下对应不同的清结算系统银行账号时填写，按账户号 + 账单币种匹配；没有匹配到时用币种留空的行。不区分币种时留空。', { inline: true, floating: true })}</th>
                <th>清结算系统银行账号</th>
                <th>缺币种时填${titleTipsHtml('账单有账户号但没有币种列时，导出账单使用此币种。不能与左侧的「币种」同时填写。', { inline: true, floating: true })}</th>
                <th>执行操作</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="done">保存</button>
          <button class="secondary-btn small" type="button" data-action="back">返回</button>
        </div>
      `;

      const templateSelect = dialog.querySelector('[data-role="template-select"]');
      const tbody = dialog.querySelector('tbody');
      bindFloatingTips({ overlay, root: dialog, scroller: dialog.querySelector('.table-wrapper') });
      // 当前渠道 / 模板在银行账户信息表里的可用账号，供清结算系统银行账号输入补全
      let clearingAccounts = Array.isArray(payload.clearingAccounts) ? payload.clearingAccounts : [];
      const conflictNotice = dialog.querySelector('[data-role="conflict-notice"]');
      const conflictText = dialog.querySelector('[data-role="conflict-text"]');

      // 填充“渠道 / 模板”下拉框
      scopeOptions.forEach((option) => {
        const opt = document.createElement('option');
        opt.value = option.key;
        opt.textContent = option.label;
        if (option.key === activeScopeKey) {
          opt.selected = true;
        }
        templateSelect.appendChild(opt);
      });
      const scopeByKey = new Map(scopeOptions.map((option) => [option.key, option.scope]));
      function renderConflictNotice(conflictCount) {
        const count = Number(conflictCount) || 0;
        conflictNotice.hidden = count <= 0;
        conflictText.textContent = count > 0
          ? `该渠道有 ${count} 个账户号的映射设置不一致，处理前该渠道无法生成账单。`
          : '';
      }
      renderConflictNotice(payload.conflictCount);

      // 清结算系统银行账号行内补全：灰字提示以已输入内容开头的账号，光标在末尾时按 → 采用（同币种输入框）
      function createClearingAccountInput(value) {
        const shell = document.createElement('div');
        shell.className = 'enum-input-shell account-mapping-clearing-shell';
        const ghost = document.createElement('input');
        ghost.className = 'mapping-text-input account-mapping-id-input enum-ghost-input';
        ghost.type = 'text';
        ghost.tabIndex = -1;
        ghost.disabled = true;
        const input = document.createElement('input');
        input.className = 'mapping-text-input account-mapping-id-input enum-active-input account-mapping-clearing-input';
        input.type = 'text';
        input.spellcheck = false;
        input.value = value;
        const suggest = () => {
          const typed = input.value;
          ghost.value = typed.trim() && clearingAccounts.find((account) => account !== typed && account.startsWith(typed)) || '';
          return ghost.value;
        };
        input.addEventListener('input', suggest);
        input.addEventListener('blur', () => { ghost.value = ''; });
        input.addEventListener('focus', suggest);
        input.addEventListener('keydown', (event) => {
          if (event.key !== 'ArrowRight' || input.selectionStart !== input.value.length) return;
          const suggestion = suggest();
          if (!suggestion) return;
          input.value = suggestion;
          suggest();
          event.preventDefault();
        });
        shell.append(ghost, input);
        return { element: shell, input };
      }

      function createMappingRow(mapping = {}, editing = false) {
        const row = document.createElement('tr');
        row.dataset.accountMappingRow = 'true';
        const inputs = {};
        const views = [];
        ['bankAccountId', 'billCurrency', 'clearingAccountId', 'currency'].forEach((field) => {
          const cell = document.createElement('td');
          const text = document.createElement('span');
          const value = String(mapping[field] || '');
          let editor;
          if (field === 'clearingAccountId') {
            const clearing = createClearingAccountInput(value);
            editor = clearing.element;
            inputs[field] = clearing.input;
          } else {
            editor = document.createElement('input');
            editor.className = field === 'bankAccountId' ? 'mapping-text-input account-mapping-id-input' : 'mapping-text-input';
            editor.type = 'text';
            editor.spellcheck = false;
            editor.value = value;
            inputs[field] = editor;
          }
          editor.dataset.field = field;
          views.push({ text, editor, input: inputs[field] });
          cell.append(text, editor);
          row.append(cell);
        });

        const actionCell = document.createElement('td');
        actionCell.className = 'account-mapping-action-cell';
        const editBtn = document.createElement('button');
        editBtn.className = 'text-action';
        editBtn.type = 'button';
        const deleteBtn = document.createElement('button');
        deleteBtn.className = 'text-action danger';
        deleteBtn.type = 'button';
        deleteBtn.textContent = '删除';
        actionCell.append(editBtn, deleteBtn);
        row.append(actionCell);

        function setEditing(next) {
          editing = next;
          views.forEach(({ text, editor, input }) => {
            text.textContent = input.value;
            text.style.display = editing ? 'none' : '';
            editor.style.display = editing ? '' : 'none';
          });
          editBtn.textContent = editing ? '完成' : '编辑';
        }
        editBtn.addEventListener('click', () => setEditing(!editing));
        deleteBtn.addEventListener('click', () => { row.remove(); });
        setEditing(editing);

        row.__readMapping = () => ({
          bankAccountId: inputs.bankAccountId.value,
          billCurrency: inputs.billCurrency.value.trim(),
          clearingAccountId: inputs.clearingAccountId.value,
          noCurrency: inputs.currency.value.trim() !== '',
          currency: inputs.currency.value.trim()
        });
        return row;
      }

      function createAddRow() {
        const row = document.createElement('tr');
        row.className = 'add-row';
        row.innerHTML = `
          <td><button class="text-action" type="button" data-action="add">新增</button></td>
          <td></td><td></td><td></td><td></td>
        `;

        row.querySelector('[data-action="add"]').addEventListener('click', () => {
          tbody.insertBefore(createMappingRow({}, true), row);
        });

        return row;
      }

      function loadMappings(mappings) {
        tbody.innerHTML = '';
        (mappings || []).forEach((mapping) => {
          tbody.appendChild(createMappingRow(mapping));
        });
        tbody.appendChild(createAddRow());
      }

      loadMappings(payload.mappings);
      const doneButton = dialog.querySelector('[data-action="done"]');
      let loadGeneration = 0;
      let loading = false;
      let mappingsReady = true;
      let saving = false;
      registerModal(overlay, { canClose: () => !saving, onDispose: () => { loadGeneration += 1; } });
      function updateAvailability() {
        doneButton.disabled = loading || saving || !mappingsReady;
        templateSelect.disabled = saving;
        tbody.inert = loading || saving || !mappingsReady;
      }

      async function reloadActiveScope() {
        const handle = modalBridge.host.getHandle(overlay);
        if (saving || !handle?.isTop()) return;
        const scope = scopeByKey.get(activeScopeKey);
        const generation = ++loadGeneration;
        loading = true;
        mappingsReady = false;
        updateAvailability();
        let result;
        try {
          result = await api.accountMappings.list(scope);
        } catch (error) {
          result = { status: 'error', message: error.message || '加载账户映射失败', errorReportReady: Boolean(error.errorReportReady) };
        }
        if (!handle.isOpen() || generation !== loadGeneration) return;
        loading = false;
        // ID 与显示行必须来自同一轮读取；失败时不能把旧模板行保存到新模板。
        if (result?.status === 'success' && Array.isArray(result.mappings)) {
          clearingAccounts = Array.isArray(result.clearingAccounts) ? result.clearingAccounts : [];
          loadMappings(result.mappings);
          renderConflictNotice(result.conflictCount);
          mappingsReady = true;
        } else {
          const message = result?.message || '加载账户映射失败';
          setStatus(message, 'error', { errorReportReady: Boolean(result?.errorReportReady) });
          pushAlert(overlay, () => createAlertDialog(message));
        }
        updateAvailability();
      }

      templateSelect.addEventListener('change', () => {
        if (saving) return;
        activeScopeKey = templateSelect.value;
        reloadActiveScope();
      });

      dialog.querySelector('[data-action="resolve-conflicts"]').addEventListener('click', async () => {
        const handle = modalBridge.host.getHandle(overlay);
        if (saving || loading || !handle?.isTop()) return;
        const scope = scopeByKey.get(activeScopeKey);
        if (!scope || !scope.channelId) return;
        let result;
        try {
          result = await api.accountMappings.listChannelConflicts();
        } catch (error) {
          result = { status: 'error', message: error.message || '读取账户映射冲突失败' };
        }
        if (!handle.isOpen() || !handle.isTop()) return;
        if (result?.status !== 'success') {
          pushAlert(overlay, () => createAlertDialog(result?.message || '读取账户映射冲突失败'));
          return;
        }
        const channels = (result.channels || []).filter((item) => Number(item.channelId) === Number(scope.channelId));
        if (!channels.length) {
          reloadActiveScope();
          return;
        }
        pushModal(overlay, () => createChannelAccountMappingConflictDialog({
          channels,
          onDone: () => {
            returnToModal(overlay);
            reloadActiveScope();
          },
          onCancel: () => returnToModal(overlay)
        }));
      });

      // 【返回】与 × 一致：放弃未保存的修改
      ['.icon-close', '[data-action="back"]'].forEach((selector) => {
        dialog.querySelector(selector).addEventListener('click', () => closeModal(overlay));
      });
      doneButton.addEventListener('click', async () => {
        const handle = modalBridge.host.getHandle(overlay);
        if (loading || saving || !mappingsReady || !handle?.isTop()) return;
        const scope = scopeByKey.get(activeScopeKey);
        const mappings = Array.from(tbody.querySelectorAll('tr[data-account-mapping-row="true"]')).map((row) => row.__readMapping());
        saving = true;
        updateAvailability();
        try {
          let result;
          try {
            result = await api.accountMappings.save(scope, mappings);
          } catch (error) {
            result = { status: 'error', message: error.message || '保存账户映射失败', errorReportReady: Boolean(error.errorReportReady) };
          }
          pushAlert(overlay, () => createAlertDialog(result.message));
          if (result.status === 'success') {
            const info = await api.app.getInfo();
            services.acceptAccountMappingCount(info.accountMappingCount);
            setStatus(result.message, 'success');
            // 渠道层显式设置的冲突账户号视为已处理，刷新冲突提示。
            if (scope && scope.channelId) {
              const refreshed = await api.accountMappings.list(scope);
              if (handle.isOpen() && refreshed?.status === 'success') renderConflictNotice(refreshed.conflictCount);
            }
          } else {
            setStatus(result.message, 'error', {
              errorReportReady: Boolean(result.errorReportReady)
            });
          }
        } finally {
          saving = false;
          if (handle.isOpen()) updateAvailability();
        }
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    function createAccountMappingMigrationDialog({ rows = [], templates = [], onDone }) {
      const { setStatus, applyStatementResult, applyManualBalancePromptStatus } = ui.createFeedbackScope ? ui.createFeedbackScope() : ui;
      const overlay = createOverlay();
      const dialog = document.createElement('div');
      dialog.className = 'modal-card manager-card';
      dialog.innerHTML = `
        <div class="dialog-header">
          <div class="dialog-title">账户映射分配</div>
          <button class="icon-close" type="button">×</button>
        </div>
        <div class="table-wrapper">
          <table class="data-table">
            <thead>
              <tr>
                <th>网银账单账户号</th>
                <th>清结算系统银行账号</th>
                <th>币种</th>
                <th>分配到模板</th>
              </tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="dialog-actions right">
          <button class="primary-btn small" type="button" data-action="done">完成</button>
        </div>
      `;

      const tbody = dialog.querySelector('tbody');
      const templateOptions = templates.map((t) => {
        return `<option value="${t.id}">${escapeHtml(t.name)}</option>`;
      }).join('');

      rows.forEach((row, index) => {
        const tr = document.createElement('tr');
        tr.dataset.migrationRow = String(index);
        tr.innerHTML = `
          <td class="account-mapping-text-cell">${escapeHtml(row.bankAccountId)}</td>
          <td class="account-mapping-text-cell">${escapeHtml(row.clearingAccountId)}</td>
          <td>${escapeHtml(row.currency || '—')}</td>
          <td><select class="mapping-select migration-template-select"><option value="">请选择模板</option>${templateOptions}</select></td>
        `;
        tbody.appendChild(tr);
      });

      let submitting = false;
      const doneButton = dialog.querySelector('[data-action="done"]');
      registerModal(overlay, { canClose: () => !submitting });
      dialog.querySelector('.icon-close').addEventListener('click', () => closeModal(overlay));

      doneButton.addEventListener('click', async () => {
        const handle = modalBridge.host.getHandle(overlay);
        if (submitting || !handle?.isTop()) return;
        const allRows = Array.from(tbody.querySelectorAll('tr[data-migration-row]'));
        const assignments = [];
        let hasEmpty = false;

        allRows.forEach((tr, index) => {
          const select = tr.querySelector('.migration-template-select');
          const templateId = select.value;
          if (!templateId) {
            hasEmpty = true;
            return;
          }
          assignments.push({
            bankAccountId: rows[index].bankAccountId,
            clearingAccountId: rows[index].clearingAccountId,
            noCurrency: rows[index].noCurrency,
            currency: rows[index].currency,
            templateId: Number(templateId)
          });
        });

        if (hasEmpty) {
          pushAlert(overlay, () => createAlertDialog('请为所有行选择对应的模板', {
            onConfirm: null
          }));
          return;
        }

        submitting = true;
        doneButton.disabled = true;
        tbody.inert = true;
        let result;
        try {
          result = await api.accountMappings.distributeMigration(assignments);
        } catch (error) {
          result = { status: 'error', message: error.message || '分配失败' };
        } finally {
          submitting = false;
          if (handle.isOpen()) {
            doneButton.disabled = false;
            tbody.inert = false;
          }
        }
        if (result.status === 'success') {
          setStatus('账户映射分配完成', 'success');
          // 后台写入照常完成；返回配置入口只属于仍在顶层的本次迁移窗口。
          if (!handle.isOpen() || !handle.isTop()) return;
          const closed = closeModal(overlay, { status: 'submitted' });
          if (closed.status === 'closed' && onDone) onDone();
        } else {
          setStatus(result.message || '分配失败', 'error');
          pushAlert(overlay, () => createAlertDialog(result.message || '分配失败'));
        }
      });

      overlay.appendChild(dialog);
      return overlay;
    }

    // v2.0.0-beta.3：银行对账单处理模块 — 场景管理弹窗
    // 6 列表格：序号 / 功能类别 / 场景名称 / 优先级 / 执行操作 / 是否启动
    // 编辑模式两段式锁（D5）：编辑→完成 切换；查看场景→修改场景 切换
    // 内置场景与用户场景同等地位（D14）：可删除可编辑
    // v3.0.5 OPEN-4（T6c）：删除弹框「目标表」下拉用——tableKey → 删除文案/标题用中文「表名」。
    //   ⚠️ 与管理弹窗 LINKED_TABLE_LABELS（带「库」，如「网关对账单表库」）不同：删除文案是「删除X数据」/「已删除N行X数据」，
    //   带「库」读着别扭，且 gateway 既有文案为「网关对账单数据」（硬约束行为不变）→ 此处用不带「库」的表名。
    //   仅含三张可删表（与后端 LINKED_DELETE_ALLOWED_TABLES 同口径）；默认 gateway-bill。

    // 线下调拨单制作的映射关系管理（src/renderer/dialogs/offline-allocation.js）复用的日期格式说明与过滤提示。
    const describeTemplateDateFormat = (value) => (TEMPLATE_DATE_FORMAT_OPTIONS.find((option) => option.value === value) || { label: '' }).label;
    const templateDateFormatRowTips = TEMPLATE_DATE_FORMAT_ROW_TIPS;
    const rowFilterFieldCompareHint = ROW_FILTER_FIELD_COMPARE_HINT;

    return Object.freeze({ createRowFilterRulesDialog, createDateFormatDialog, createFeatureFilterManagerDialog, createLogicValueDialog, titleTipsHtml, bindFloatingTips, parseLogicValueFeatureCandidate, describeLogicValueCandidate, renderFeatureFilterOptions, findFeatureFilterById, describeTemplateDateFormat, templateDateFormatRowTips, rowFilterFieldCompareHint, looksLikeRegexLiteral, parseRegexLiteral, createExportScopeDialog, createMonthlyBalanceExportDialog, createManualBalanceSeedDialog, cloneBigAccountItems, formatBigAccountCurrencySummary, getBigAccountCurrencyTitle, normalizeCurrencyOptionEntry, getCurrencyOptionEntries, getCurrencyOptionLabel, getCurrencySuggestion, getSelectValues, collectMappingDraftFromTable, createTemplateRenameDialog, createTemplateImportNameDialog, createBigAccountSelectionDialog, createBigAccountManagerDialog, createCurrencyBigAccountMappingDialog, renderTemplateTableRows, createTemplateManagerDialog, createMappingDialog, createAmountSplitRulesDialog, createBillSplitMappingsDialog, createBillSplitRowsDialog, createAccountMappingDialog, createDuplicateRowsReviewDialog, createAccountMappingMigrationDialog, createChannelAccountMappingConflictDialog });
  }
  global.ConfigurationDialogs = Object.freeze({ createConfigurationDialogs, buildBalanceSeedConfirmationRequest });
})(window);
