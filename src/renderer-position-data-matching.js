(function initPositionDataMatchingRenderer(global) {
  'use strict';

  // v3.2.36：平盘对账重做 · 第三步「平盘对账数据匹配」界面上自己的部分：主面板提示、结果确认框的内容、
  //   配置里的「平盘对账数据匹配」一栏、数据管理的栏目与文案。
  //   弹窗、任务、渠道分工、账期与配置 / 数据管理的外壳由 renderer-position-reconciliation.js 提供，三个功能共用；
  //   「通用 / 渠道专属」的外壳与特征值表格在 renderer-position-config-form.js，与销账共用。
  //   匹配都在主进程，这里只做交互；口径见 changes/v3.2.36/feat/position-data-matching/spec.md。
  const LABEL = '平盘对账数据匹配';
  // 调整填在待确认表的哪张 sheet、没有调整时的结果叫什么。
  const ADJUST = Object.freeze({ sheet: '调整匹配结果', autoResult: '自动匹配的结果' });
  const STALE_TEXT = '运行之后依据的批次、分工、账期或配置变过，或结果用到的以前批次已删除，或软件升级改了匹配口径，之前的结果不能再用，请重新点击【开始运行】。';
  const IMPORT_HINT = `「${LABEL}」不用导入数据：平盘单取自「平盘订单销账处理」已确认的批次，银行流水取自「平盘资金性质校验」已确认的批次。运行后要调整匹配结果的，把填好的待确认表从这里导入。`;
  // 确认后的四个文件各是什么。
  const EXPORT_NOTES = Object.freeze({
    gaps: '没有对上的平盘单、银行流水，以及渠道汇总、单独列示',
    flows: '命中的银行流水，fxReconId 写新的主对账ID',
    matching: '所选渠道的全部平盘单，写匹配命中类型与匹配主对账ID',
    repair: '写了主对账ID 的平盘单，按订单修复的列导出'
  });
  const SIDES = Object.freeze([['sell', '卖出'], ['buy', '买入']]);
  const LEVELS = Object.freeze([['exact', '精准'], ['fuzzy', '模糊']]);
  // 先后关系用得到哪个天数。
  const usesDays = (relation, name) => relation === 'either' || relation === { lateDays: 'late', earlyDays: 'early' }[name];
  const DATE_TIPS = '流水的日期与平盘单的日期相比：晚于等于＝流水晚到或同一天，早于等于＝流水早到或同一天。\n'
    + '同一种命中类型的两行满足任意一行即可；满足精准的算精准命中，只满足模糊的算模糊命中，都不满足的不配，进不平表。\n'
    + '日期只比年月日，不换时区。';
  const ORDER_TIPS = '金额相同的有好几笔时，先配这个方向、差得少的，再放宽到日期范围的上限，最后配另一个方向的；前面配上的，后面不再拆。\n'
    + '「先配几天以内的」宜取平时最长到账天数的 1.5–2 倍：设得太小，到账慢的渠道会多报不平；设得太大，漏付的一笔容易被别的流水盖住。';
  const MAIN_ID_TIPS = '两边原来的主对账ID 相同、金额也对得上的，保留原值；沿用以前批次的，保留那次的值；其余按这里取。\n'
    + '取银行流水的字段时，两边都有流水的用卖出那笔。取到的值为空或是「/」的，改用业务订单号。';
  const RULE_TIPS = '一组里的条件全部满足才算对上；几组从上往下依次用，流水被前面的组对上了，就不再看后面的组，单号类的请放在前面。\n'
    + '对上的先于按日期配，金额仍须相同，日期差仍不能超过这一组的上限（按启用的模糊日期算，模糊都停用时按精准的）；只对上一个订单号的算精准命中。\n'
    + '对上了却没配成的，不改配给别的平盘单，进不平表并写明原因；字段为空或没有对上任何平盘单的，仍按日期配。';
  const FEATURE_TIPS = '从银行单的一个字段里取出一段，在下面的字段规则里当字段用，例如从备注里取出单号。';

  // 参数是 renderer-position-reconciliation.js 里的公共件；返回本功能的描述（各项的含义见那边的「各功能」）。
  function createDataMatchingFeature({ api, configForm, escapeHtml, optionsHtml, labelTipsHtml, listHtml, adjustFileHtml, noAdjustmentText }) {
    const pairsOf = (items) => items.map(({ value, label }) => [value, label]);

    // —— 主面板的提示 ——

    // 依据哪两个批次，和第②步的批次里还没处理完的。
    function basisText({ order, flow }) {
      const left = [flow.pending ? `${flow.pending} 行待确认，不参与匹配，对应的平盘单会显示缺一边` : '', flow.missed ? `${flow.missed} 行未命中，没有改成换汇的不会带进来，原来就是换汇的只比得了流水自己这一边` : ''].filter(Boolean).join('；');
      const notes = [order, flow].filter((item) => item.note).map((item) => `${item.note}（「${item.label}」）。`);
      return `依据「${order.label}」批次 ${order.batchNo}、「${flow.label}」批次 ${flow.batchNo}。${notes.join('')}${left
        ? `银行流水里有 ${left}。建议先到「${flow.label}」处理。` : ''}`;
    }
    function readyHint(view) {
      if (view.blocked) return `。${view.blocked}。`;
      return `。${basisText(view.basis)}${view.staleRun ? STALE_TEXT : '可点击【开始运行】。'}`;
    }
    const matchedText = ({ matched }) => `全部对上 ${matched.full} 张，只对上一边 ${matched.half} 张，没有对上 ${matched.none} 张`;
    const pendingHint = (stats) => `平盘单 ${stats.orderCount} 张：${matchedText(stats)}；银行流水 ${stats.flowRows.hits + stats.flowRows.gaps} 行：命中 ${stats.flowRows.hits} 行，不平 ${stats.flowRows.gaps} 行。`;
    const confirmedHint = ({ batchNo, stats }) => `批次 ${batchNo} 已确认，平盘单${matchedText(stats)}。可点击【导出文件】导出不平表、银行流水、平盘对账单匹配表、平盘订单修复表。`;
    // 要提醒的：运行完成时在主面板说一次，结果确认框里一直列着。
    const notices = (stats) => stats.notices.map((text) => `${text}。`);

    // —— 结果确认框 ——

    const tableHtml = (headers, rows) => `
        <div class="table-wrapper position-recon-table-wrap">
          <table class="data-table position-recon-summary-table">
            <thead><tr>${headers.map((header, index) => `<th${index ? ' class="number"' : ''}>${header}</th>`).join('')}</tr></thead>
            <tbody>${rows.map((row) => `<tr>${row.map((cell, index) => `<td${index ? ' class="number"' : ''}>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('')}</tbody>
          </table>
        </div>`;
    function summaryHtml(run) {
      const { stats, adjustments } = run;
      const { basis, matched, flowRows, hit, days, source, overwritten, returned, reasons, flows, orders } = stats;
      // 单独看一眼的，没有的不列。笔数都按平盘单的边算，写明是行的除外。
      const checks = [
        source.rule ? `按字段规则命中 ${source.rule} 笔` : '',
        stats.oneSide ? `只比了流水自己这一边的 ${stats.oneSide} 笔（没有网关单，或网关单上看不出另一边）` : '',
        returned ? `退票入账、Ach 退回、冲正的流水命中 ${returned} 行` : '',
        overwritten.orders || overwritten.flows ? `覆盖了原来的主对账ID：平盘单 ${overwritten.orders} 张，银行流水 ${overwritten.flows} 行` : '',
        source.origin ? `原主对账ID 相同、保留原值 ${source.origin} 笔` : '',
        source.prior + source['prior-manual'] ? `沿用以前批次 ${source.prior + source['prior-manual']} 笔` : '',
        flows.kinds.pending ? `第②步还没有确认资金性质的流水 ${flows.kinds.pending} 行，没有参与` : '',
        orders.kinds.repeat ? `内容重复的平盘单 ${orders.kinds.repeat} 行，没有重复算` : '',
        stats.unlisted ? `在全量表里查不到订单号的平盘单 ${stats.unlisted} 张，看不出以前是否处理过，照常参与` : '',
        stats.sameNo ? `同一个业务订单号有几张平盘单命中的，共 ${stats.sameNo} 个订单号` : ''
      ].filter(Boolean);
      const reasonText = (label, list) => (list.length ? `${label}：${list.map((item) => `${item.label} ${item.count}`).join('、')}` : '');
      const gaps = [reasonText('平盘单（按边）', reasons.order), reasonText('银行流水', reasons.flow)].filter(Boolean);
      const warnings = notices(stats);
      return `
        <p class="position-recon-message">账期 ${escapeHtml(run.period)}，${run.channels.length} 个换汇渠道，依据「平盘订单销账处理」批次 ${escapeHtml(basis.order)}、「平盘资金性质校验」批次 ${escapeHtml(basis.flow)}。</p>${
  tableHtml(['平盘单', '全部对上', '只对上一边', '没有对上'], [[`${stats.orderCount} 张`, matched.full, matched.half, matched.none]])}${
  tableHtml(['银行流水', '命中', '不平'], [[`${flowRows.hits + flowRows.gaps} 行`, flowRows.hits, flowRows.gaps]])}${
  tableHtml(['命中的笔数', '精准', '模糊', '人工调整', '相差 3 天以内', '4–7 天', '8 天以上', '日期认不出'],
    [[`${hit.exact + hit.fuzzy + hit.manual} 笔`, hit.exact, hit.fuzzy, hit.manual, days.near, days.middle, days.far, days.unknown]])}
        <p class="position-recon-note">一张平盘单的卖出、买入各算一笔。相差 4 天以上的请先核对：漏付的一笔与多付的一笔金额相同时，多半配在这里面。待确认表的「匹配明细」里，同一渠道按相差天数从大到小排。</p>${checks.length ? `
        <div data-role="checks">${listHtml(checks)}</div>` : ''}${gaps.length ? `
        <p class="position-recon-note">不平的原因：</p>
        <div data-role="reasons">${listHtml(gaps)}</div>` : ''}${stats.differences ? `
        <p class="position-recon-warning" data-role="differences">有 ${stats.differences} 组人工归组的平盘单与流水合计不等：照样写主对账ID，差额留在不平表里。</p>` : ''}${warnings.length ? `
        <p class="position-recon-warning" data-role="notices">${escapeHtml(warnings.join(''))}</p>` : ''}${adjustFileHtml(run, ADJUST)}
        <p class="position-recon-note">${escapeHtml(adjustments
          ? `已读入调整「${adjustments.fileName}」共 ${adjustments.rows} 行：归组 ${adjustments.grouped} 行，取消匹配 ${adjustments.cancelled} 行${adjustments.same ? `，与自动匹配的结果相同 ${adjustments.same} 行` : ''}${adjustments.alone ? `；${adjustments.alone} 行所在的组只剩一种数据，退回不平` : ''}。`
          : noAdjustmentText(run))}</p>
        <p class="position-recon-warning">如有调整，请用【导出文件】导出待确认表，在「${ADJUST.sheet}」sheet 里逐行填写，再点左下角【导入文件】。「匹配主对账ID」留空表示取消匹配；平盘单与银行流水填同一个值，表示归成一组。没有列出的行不变。</p>`;
    }

    // —— 配置：平盘对账数据匹配 ——

    // 条件左边可以选特征值，也可以直接选银行单的字段：值带上前缀区分。
    const FEATURE_PREFIX = 'feature:';
    const FIELD_PREFIX = 'field:';
    function sourceOptionsHtml(condition, features, options) {
      const selected = condition.featureValueId ? `${FEATURE_PREFIX}${condition.featureValueId}` : condition.field ? `${FIELD_PREFIX}${condition.field}` : '';
      const fields = `<optgroup label="银行单字段">${optionsHtml(options.fields.map((field) => [`${FIELD_PREFIX}${field}`, field]), selected)}</optgroup>`;
      return `<option value=""${selected ? '' : ' selected'}>字段或特征值</option>${features.length
        ? `<optgroup label="特征值">${optionsHtml(features.map((item) => [`${FEATURE_PREFIX}${item.id}`, item.name || '（未命名）']), selected)}</optgroup>` : ''}${fields}`;
    }
    const daysInput = (name, value, label, options, disabled = false) => `<input class="position-recon-input compact narrow" type="number" min="0" max="${options.maxDays}" step="1" data-days="${name}" value="${configForm.numberText(value)}" aria-label="${escapeHtml(label)}"${disabled ? ' disabled' : ''} />`;

    function dateRowsHtml(dates, side, sideLabel, options) {
      return LEVELS.map(([level, levelLabel]) => options.flowDates.map(({ value: key, label }, index) => {
        const line = dates[side][level][key];
        const where = `${sideLabel}${levelLabel} ${label}`;
        return `
              <tr data-date-line data-side="${side}" data-level="${level}" data-key="${key}">
                ${index ? '' : `<th scope="rowgroup" rowspan="${options.flowDates.length}">${levelLabel}</th>`}
                <td><label class="position-recon-check"><input type="checkbox" data-line="enabled" aria-label="${escapeHtml(`启用${where}`)}"${line.enabled ? ' checked' : ''} /><span>${escapeHtml(label)}</span></label></td>
                <td><select class="position-recon-input compact" data-line="relation" aria-label="${escapeHtml(`${where}的先后关系`)}">${optionsHtml(pairsOf(options.relations), line.relation)}</select></td>
                <td><select class="position-recon-input compact" data-line="orderDate" aria-label="${escapeHtml(`${where}对平盘单的哪个日期`)}">${optionsHtml(pairsOf(options.orderDates), line.orderDate)}</select></td>
                <td>${daysInput('lateDays', line.lateDays, `${where}晚最多几天`, options, !usesDays(line.relation, 'lateDays'))}</td>
                <td>${daysInput('earlyDays', line.earlyDays, `${where}早最多几天`, options, !usesDays(line.relation, 'earlyDays'))}</td>
              </tr>`;
      }).join('')).join('');
    }
    const dateTableHtml = (dates, side, sideLabel, options) => `
          <div class="position-recon-subgroup">
            <div class="position-recon-subhead"><span>${sideLabel}流水</span></div>
            <div class="table-wrapper position-recon-table-wrap">
              <table class="data-table position-recon-date-table">
                <thead><tr><th>命中类型</th><th>银行流水的</th><th>先后关系</th><th>平盘单的</th><th>晚最多（天）</th><th>早最多（天）</th></tr></thead>
                <tbody>${dateRowsHtml(dates, side, sideLabel, options)}</tbody>
              </table>
            </div>
          </div>`;

    function ruleGroupHtml(rule, index, features, options) {
      const last = rule.conditions.length === 1;
      return `
          <div class="position-recon-rule-group" data-group="${index}">
            <div class="position-recon-subhead"><span>规则组 ${index + 1}</span><button class="text-action danger" type="button" data-action="remove-group">删除本组</button></div>
            <div class="position-recon-rule-line">
              <label class="position-recon-check"><input type="checkbox" data-rule="enabled"${rule.enabled ? ' checked' : ''} /><span>启用</span></label>
              <span>用于</span>
              <select class="position-recon-input compact narrow" data-rule="side" aria-label="用于哪边的流水">${optionsHtml(pairsOf(options.sides), rule.side)}</select>
              <span>流水，与平盘单的日期差：晚最多</span>${daysInput('lateDays', rule.lateDays, `规则组 ${index + 1} 晚最多几天`, options)}
              <span>天，早最多</span>${daysInput('earlyDays', rule.earlyDays, `规则组 ${index + 1} 早最多几天`, options)}<span>天</span>
            </div>
            ${rule.conditions.map((condition, position) => `
            <div class="position-recon-rule-line" data-condition="${position}">
              <span>银行单</span>
              <select class="position-recon-input compact field" data-rule="source" aria-label="银行单字段或特征值">${sourceOptionsHtml(condition, features, options)}</select>
              <select class="position-recon-input compact narrow" data-rule="operator" aria-label="比较方式">${optionsHtml(options.operators, condition.operator)}</select>
              <span>平盘单</span>
              <select class="position-recon-input compact" data-rule="orderField" aria-label="平盘单字段">${optionsHtml(options.orderFields, condition.orderField, '字段')}</select>
              <button class="text-action danger" type="button" data-action="remove-condition"${last ? ' disabled' : ''}>删除</button>
            </div>`).join('')}
            <button class="text-action" type="button" data-action="add-condition"${rule.conditions.length >= options.maxConditions ? ' disabled' : ''}>新增条件</button>
          </div>`;
    }
    const mainIdFields = (source, options) => (source === 'flow' ? options.fields : options.orderFields);

    function profileHtml(profile, options) {
      const { mainId, featureValues, rules } = profile;
      return `
        <section class="position-recon-group">
          <h4>主对账ID${labelTipsHtml(MAIN_ID_TIPS)}</h4>
          <div class="position-recon-rule-line">
            <span>命中后，两边的换汇主对账ID 都写</span>
            <select class="position-recon-input compact" data-field="main-id-source" aria-label="取哪种数据">${optionsHtml([['order', '平盘单'], ['flow', '银行流水']], mainId.source)}</select>
            <span>的</span>
            <select class="position-recon-input compact field" data-field="main-id-field" aria-label="取哪一列">${optionsHtml(mainIdFields(mainId.source, options), mainId.field, '字段')}</select>
          </div>
        </section>
        <section class="position-recon-group">
          <h4>日期${labelTipsHtml(DATE_TIPS)}</h4>
          <div class="position-recon-rule-line">
            <span>金额相同的有几笔时</span>
            <select class="position-recon-input compact" data-field="direction" aria-label="先配哪个方向">${optionsHtml(pairsOf(options.directions), profile.direction)}</select>
            <span>，先配</span>${daysInput('nearDays', profile.nearDays, '先配几天以内的', options)}<span>天以内的${labelTipsHtml(ORDER_TIPS)}</span>
          </div>${SIDES.map(([side, label]) => dateTableHtml(profile.dates, side, label, options)).join('')}
        </section>
        <section class="position-recon-group position-recon-long-fields">
          <h4>字段规则${labelTipsHtml(RULE_TIPS)}</h4>
          <div class="position-recon-subgroup">
            <div class="position-recon-subhead"><span>特征值${labelTipsHtml(FEATURE_TIPS)}</span><button class="secondary-btn small" type="button" data-action="add-feature"${featureValues.length >= options.maxFeatureValues ? ' disabled' : ''}>新增特征值</button></div>
            ${configForm.featureTableHtml(featureValues, options)}
          </div>
          <div class="position-recon-subgroup">
            <div class="position-recon-subhead"><span>规则组</span><button class="secondary-btn small" type="button" data-action="add-group"${rules.length >= options.maxGroups ? ' disabled' : ''}>新增规则组</button></div>
            ${rules.length ? rules.map((rule, index) => ruleGroupHtml(rule, index, featureValues, options)).join('') : '<div class="position-recon-empty compact">还没有字段规则，全部按币种金额与日期配</div>'}
          </div>
        </section>`;
    }

    // 把表单读回一套配置（天数没填的为 null；是否合格由主进程保存时统一校验）。
    function readProfile(container, options) {
      const field = (name) => container.querySelector(`[data-field="${name}"]`).value;
      const days = (element, name) => { const input = element.querySelector(`[data-days="${name}"]`); return input.disabled ? null : configForm.numberOf(input); };
      const dates = {};
      for (const line of container.querySelectorAll('[data-date-line]')) {
        const { side, level, key } = line.dataset;
        const pick = (name) => line.querySelector(`[data-line="${name}"]`);
        dates[side] ??= { exact: {}, fuzzy: {} };
        dates[side][level][key] = { enabled: pick('enabled').checked, orderDate: pick('orderDate').value, relation: pick('relation').value, lateDays: days(line, 'lateDays'), earlyDays: days(line, 'earlyDays') };
      }
      const rules = [...container.querySelectorAll('[data-group]')].map((group) => ({
        side: group.querySelector('[data-rule="side"]').value,
        enabled: group.querySelector('[data-rule="enabled"]').checked,
        conditions: [...group.querySelectorAll('[data-condition]')].map((line) => {
          const source = line.querySelector('[data-rule="source"]').value;
          return { featureValueId: source.startsWith(FEATURE_PREFIX) ? source.slice(FEATURE_PREFIX.length) : '', field: source.startsWith(FIELD_PREFIX) ? source.slice(FIELD_PREFIX.length) : '',
            operator: line.querySelector('[data-rule="operator"]').value, orderField: line.querySelector('[data-rule="orderField"]').value };
        }),
        lateDays: days(group, 'lateDays'), earlyDays: days(group, 'earlyDays')
      }));
      return { mainId: { source: field('main-id-source'), field: field('main-id-field') }, direction: field('direction'), nearDays: days(container, 'nearDays'), dates,
        featureValues: configForm.readFeatures(container, options), rules };
    }

    const newCondition = (options) => ({ featureValueId: '', field: '', operator: options.operators[0], orderField: '' });
    function changeProfile(action, { button, profile, options }) {
      const groupElement = button.closest('[data-group]');
      const index = groupElement ? Number(groupElement.dataset.group) : -1;
      if (action === 'add-feature') profile.featureValues.push(configForm.newFeature());
      else if (action === 'remove-feature') {
        const { id } = button.closest('[data-feature-row]').dataset;
        profile.featureValues = profile.featureValues.filter((item) => item.id !== id);
        for (const condition of profile.rules.flatMap((rule) => rule.conditions)) if (condition.featureValueId === id) condition.featureValueId = '';
      } else if (action === 'add-group') {
        profile.rules.push({ side: SIDES[0][0], enabled: true, conditions: [newCondition(options)], lateDays: options.defaultLimitDays, earlyDays: options.defaultLimitDays });
      } else if (action === 'remove-group') profile.rules.splice(index, 1);
      else if (action === 'add-condition') profile.rules[index].conditions.push(newCondition(options));
      else if (action === 'remove-condition') profile.rules[index].conditions.splice(Number(button.closest('[data-condition]').dataset.condition), 1);
      else return false;
      return true;
    }
    // 就地更新，不重画表单（重画会丢焦点）。
    function handleChange(target, options, form) {
      const referencesOf = (id) => [...form.querySelectorAll('[data-rule="source"] option')].filter((option) => option.value === `${FEATURE_PREFIX}${id}`);
      if (configForm.handleFeatureChange(target, options, referencesOf)) return;
      if (target.matches('[data-field="main-id-source"]')) {
        // 换了取哪种数据，原来选的列多半不在那边，要重新选。
        form.querySelector('[data-field="main-id-field"]').innerHTML = optionsHtml(mainIdFields(target.value, options), '', '字段');
      } else if (target.matches('[data-line="relation"]')) {
        // 用不到的天数停用、清空，改回来时把填过的放回去。
        for (const input of target.closest('[data-date-line]').querySelectorAll('[data-days]')) {
          const used = usesDays(target.value, input.dataset.days);
          if (used === !input.disabled) continue;
          input.disabled = !used;
          if (used) input.value = input.dataset.filled || ''; else { input.dataset.filled = input.value; input.value = ''; }
        }
      }
    }
    const drawConfig = (page, version) => configForm.drawProfiles(page, version, { api, html: profileHtml, read: readProfile, changed: handleChange, act: changeProfile });

    return Object.freeze({
      api,
      label: LABEL,
      importHint: IMPORT_HINT,
      staleText: STALE_TEXT,
      readyHint,
      pendingHint,
      confirmedHint,
      runNote: (stats) => notices(stats).join(''),
      configName: '平盘对账数据匹配配置',
      autoResult: ADJUST.autoResult,
      confirmAgain: Object.freeze({ 'shared-ids': ({ count, names: ids }) => ({ title: '主对账ID 重复', message: `有 ${count} 个主对账ID 会写给几张互不相干的平盘单：`,
        detailLines: count > ids.length ? [...ids, `……共 ${count} 个`] : ids,
        warning: '多半是「主对账ID」的取值字段选得不合适（例如取了业务部门）。清结算系统会把主对账ID 相同的当成一笔，请到【配置/数据管理】里改好再运行；确实要这样写的才继续。' }) }),
      exportNotes: EXPORT_NOTES,
      summaryHtml,
      config: Object.freeze({ id: 'data-matching', label: LABEL, draw: drawConfig }),
      data: Object.freeze({
        sections: Object.freeze({ pairs: '匹配明细', 'order-gaps': '平盘单不平', 'flow-gaps': '银行流水不平', flows: '平盘对账银行流水', matching: '平盘对账单匹配表', repair: '平盘订单修复表' }),
        empty: '还没有匹配结果。运行并确认后，数据按账期、批次保存在这里。',
        emptyRows: Object.freeze({ pairs: '没有命中的', 'order-gaps': '平盘单全部对上了', 'flow-gaps': '银行流水全部对上了', flows: '没有命中的银行流水', matching: '没有平盘单', repair: '没有写了主对账ID 的平盘单' }),
        rowsText: (stats) => `平盘单 ${stats.orderCount} 张（${matchedText(stats)}）`,
        contents: '匹配结果',
        batchNote: '以后运行不再沿用这个批次的配对与人工调整，也认不出重复的流水是不是已经在它里面配过。用到它的待确认结果要重新运行；用到它的已确认批次，主面板不再显示已确认，仍可在数据管理里导出。'
      })
    });
  }

  global.__positionDataMatching = Object.freeze({ createDataMatchingFeature });
}(typeof window !== 'undefined' ? window : globalThis));
