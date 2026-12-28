'use strict';

// v3.2.37 个性化映射设置「模板表头字段不固定」「只识读文件名」（spec：changes/v3.2.37/feat/statement-variable-header-filename-only/spec.md）：
//   【字段配置】的编号分配与校验、变动字段的显示名、随映射【保存】提交、两个文件名勾选互斥。真实弹窗工厂，API 为替身。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tick = () => js('new Promise(resolve=>setTimeout(resolve,5))');
  const HEADERS = ['交易日期', '账号', '币种', '收入', '支出'];
  const ADVANCED = ['字段筛选特征值', '币种取自账单内容', '只识读文件名', '优先识读文件名/sheet名', '采用双向子串识别账户号'];
  const VARIABLE_ROW = 'tr[data-role="variable-header"]';

  async function open({ headers = HEADERS, config = null, mappings = [], layoutOptions = null } = {}) {
    await reset(undefined, layoutOptions ? { layout: layoutOptions } : undefined);
    for (const file of ['src/renderer/dialogs/toolbox.js', 'src/renderer/module-router.js', 'src/renderer-dialogs.js']) await load(file);
    await js(`
      window.cfg={saved:[],top(){return document.getElementById('modalRoot').lastElementChild;}};
      const template={id:9,name:'VAR-US',headers:${JSON.stringify(headers)},variableHeaderConfig:${JSON.stringify(config)}};
      const api={app:{},templates:{list:async()=>[template],saveMappings:async payload=>{cfg.saved.push(payload);return {status:'success',message:'映射保存完成'};}},accountMappings:{},statementChannels:{},files:{}};
      const services=ConfigurationServices.createConfigurationServices({templatesApi:api.templates,channelsApi:{list:async()=>null}});
      services.acceptBootstrap({currencyOptions:['USD','HKD']});services.applyPreviewTemplates([template]);
      const dialogs=__rendererDialogs.createRendererDialogs({modalBridge:__rendererModalBridge,openBalanceManagement(){},configurationServices:services,configurationApi:api,dialogApis:{},reportLog(){},pendingBillApi:{},
        scenarioCommands:ScenarioCommandService.createScenarioCommandService({scenariosApi:{},channelsApi:{}}),scenarioSubscriptions:ScenarioChangeRouter.createScenarioChangeRouter(),
        appConstants:{},ADVANCED_MAPPING_FIELDS:[],CONCAT_FIELDS_MAPPING_FIELD:'需要拼接字段',FEATURE_FILTER_MAPPING_FIELD:'字段筛选特征值',MERCHANT_ID_SELF_INPUT_OPTION:'取清结算系统银行账户信息表',
        MERCHANT_ID_CURRENCY_ONLY_OPTION:'原始账单仅有币种无账户号',AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD:'按字段区分发生额',AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION:'是',setStatus(){}});
      __rendererModalBridge.openModal(()=>dialogs.createMappingDialog({template,targetFields:['BillDate','Credit Amount','Debit Amount','Remark',...${JSON.stringify(ADVANCED)}],
        advancedMappingFields:${JSON.stringify(ADVANCED)},billSplitGroupFields:[],mappings:${JSON.stringify(mappings)}}));
      cfg.overlay=cfg.top();
      cfg.row=field=>cfg.overlay.querySelector(field==='variable'?'${VARIABLE_ROW}':'tr[data-template-field="'+field+'"]');
      cfg.box=field=>cfg.row(field).querySelector('.mapping-toggle-checkbox');
      cfg.set=(field,checked)=>{const box=cfg.box(field);box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.options=field=>[...cfg.row(field).querySelector('.mapping-select').options].map(option=>[option.value,option.textContent.trim()]);
      cfg.button=()=>cfg.row('variable').querySelector('.mapping-variable-header-btn');
      cfg.openFields=()=>{cfg.button().click();cfg.dlg=cfg.top();};
      cfg.cell=(index,role)=>cfg.dlg.querySelectorAll('tbody tr')[index].querySelector('[data-role="'+role+'"]');
      cfg.pick=(index,role,value)=>{const select=cfg.cell(index,role);select.value=value;select.dispatchEvent(new Event('change'));};
      cfg.state=()=>[...cfg.dlg.querySelectorAll('tbody tr')].map((_row,index)=>cfg.cell(index,'slot').hidden?cfg.cell(index,'kind').selectedOptions[0].textContent:Number(cfg.cell(index,'slot').value));
      cfg.press=(dialog,action)=>dialog.querySelector('[data-action="'+action+'"]').click();
      cfg.closeAlert=()=>cfg.top().querySelector('.dialog-actions button').click();
      void 0;`);
  }
  const CONFIG = { enabled: true, fields: [{ header: '收入', slot: 1 }, { header: '支出', slot: 2 }] };
  const savedConfig = async () => { await js(`cfg.press(cfg.overlay,'done');`); await tick(); return js('cfg.saved.map(payload=>payload.variableHeaderConfig)'); };

  await test('模板表头字段不固定：默认不勾选、【字段配置】隐藏；勾选后显示在右侧，带 Tips', async () => {
    await open();
    assert.deepEqual(await js(`[cfg.box('variable').checked,cfg.button().hidden,cfg.button().textContent.trim()]`), [false, true, '字段配置']);
    assert.match(await js(`cfg.row('variable').querySelector('.title-tips').dataset.floatingTips`), /按列的位置取数/);
    await js(`cfg.set('variable',true);`);
    assert.equal(await js('cfg.button().hidden'), false);
    await js(`cfg.set('variable',false);`);
    assert.equal(await js('cfg.button().hidden'), true);
  });

  await test('字段配置：左列模板字段、右列字段属性；选「变动」后出现编号，默认 1，被占用时顺位；已占用的编号不能选；【保存】在【取消】左侧', async () => {
    await open();
    await js(`cfg.set('variable',true);cfg.openFields();`);
    assert.deepEqual(await js(`({title:cfg.dlg.querySelector('.dialog-title').textContent,heads:[...cfg.dlg.querySelectorAll('th')].map(cell=>cell.textContent.trim()),
      names:[...cfg.dlg.querySelectorAll('tbody tr')].map(row=>row.cells[0].textContent.trim()),kinds:[...cfg.cell(0,'kind').options].map(option=>option.textContent),
      slots:[...cfg.cell(0,'slot').options].map(option=>option.textContent),actions:[...cfg.dlg.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim()),state:cfg.state()})`), {
      title: '字段配置', heads: ['模板字段', '字段属性'], names: HEADERS, kinds: ['固定', '变动'], slots: ['1', '2', '3', '4', '5', '6', '7', '8', '9'], actions: ['保存', '取消'],
      state: ['固定', '固定', '固定', '固定', '固定']
    });
    await js(`cfg.pick(4,'kind','variable');cfg.pick(3,'kind','variable');`);
    assert.deepEqual(await js('cfg.state()'), ['固定', '固定', '固定', 2, 1]);
    const disabled = (index) => js(`[...cfg.cell(${index},'slot').options].filter(option=>option.disabled).map(option=>Number(option.value))`);
    assert.deepEqual([await disabled(3), await disabled(4)], [[1], [2]]);
    // 改成别的编号、放回「固定」后，空出来的最小编号先给下一个
    await js(`cfg.pick(4,'slot','5');`);
    assert.deepEqual([await js('cfg.state()'), await disabled(3)], [['固定', '固定', '固定', 2, 5], [5]]);
    await js(`cfg.pick(3,'kind','fixed');cfg.pick(2,'kind','variable');`);
    assert.deepEqual(await js('cfg.state()'), ['固定', '固定', 1, '固定', 5]);
  });

  await test('字段配置：没有变动字段、固定字段少于 2 个时不能保存；空白列与重名列只能是「固定」；9 个编号用完后其余字段不能再设为「变动」', async () => {
    await open();
    await js(`cfg.set('variable',true);cfg.openFields();cfg.press(cfg.dlg,'save');`);
    assert.match(await js('cfg.top().textContent'), /请至少把一个字段设为「变动」/);
    await js(`cfg.closeAlert();[1,2,3,4].forEach(index=>cfg.pick(index,'kind','variable'));cfg.press(cfg.dlg,'save');`);
    assert.match(await js('cfg.top().textContent'), /至少要保留 2 个「固定」字段/);
    await js(`cfg.closeAlert();cfg.pick(1,'kind','fixed');cfg.press(cfg.dlg,'save');`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '改好后可以保存');

    await open({ headers: ['日期', '备注', '', '备注', ...Array.from({ length: 11 }, (_item, index) => `列${index + 1}`)] });
    await js(`cfg.set('variable',true);cfg.openFields();`);
    assert.deepEqual(await js(`[0,1,2,3,4].map(index=>cfg.cell(index,'kind').disabled)`), [false, true, true, true, false]);
    await js(`Array.from({length:9},(_item,index)=>cfg.pick(index+4,'kind','variable'));`);
    assert.deepEqual(await js(`[12,13,14].map(index=>cfg.cell(index,'kind').options[1].disabled)`), [false, true, true]);
    await js(`cfg.pick(4,'kind','fixed');`);
    assert.deepEqual(await js(`[13,14].map(index=>cfg.cell(index,'kind').options[1].disabled)`), [false, false]);
  });

  await test('保存字段配置后回到映射页：各处下拉显示「变动N（原列名）」、选项的值不变；随映射【保存】提交；取消勾选恢复原列名并保留变动字段', async () => {
    await open({ mappings: [{ templateField: 'Credit Amount', mappedField: '收入', mappedFields: ['收入'] }] });
    await js(`cfg.set('variable',true);cfg.openFields();cfg.pick(3,'kind','variable');cfg.pick(4,'kind','variable');cfg.press(cfg.dlg,'save');`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js('cfg.saved.length'), 0, '【字段配置】的保存不直接落库');
    for (const field of ['Credit Amount', 'BillDate']) {
      const options = await js(`cfg.options(${JSON.stringify(field)})`);
      assert.deepEqual(options.filter(([value]) => HEADERS.includes(value)), [
        ['交易日期', '交易日期'], ['账号', '账号'], ['币种', '币种'], ['收入', '变动1（收入）'], ['支出', '变动2（支出）']
      ]);
    }
    assert.equal(await js(`cfg.row('Credit Amount').querySelector('.mapping-select').value`), '收入');
    assert.deepEqual(await savedConfig(), [CONFIG]);
    assert.equal(await js(`cfg.saved[0].mappings.find(item=>item.templateField==='Credit Amount').mappedField`), '收入', '映射仍存原列名');

    await open({ config: CONFIG });
    assert.deepEqual(await js(`[cfg.box('variable').checked,cfg.options('BillDate').at(-1)[1]]`), [true, '变动2（支出）'], '再次打开时回显');
    await js(`cfg.set('variable',false);`);
    assert.equal(await js(`cfg.options('BillDate').at(-1)[1]`), '支出');
    assert.deepEqual(await savedConfig(), [{ ...CONFIG, enabled: false }]);
  });

  await test('字段配置【取消】与 × 不改已有设置', async () => {
    await open({ config: CONFIG });
    for (const close of [`cfg.press(cfg.dlg,'cancel')`, `cfg.dlg.querySelector('.icon-close').click()`]) {
      await js(`cfg.openFields();cfg.pick(4,'kind','fixed');${close};`);
      assert.deepEqual(await js(`[cfg.top()===cfg.overlay,cfg.options('BillDate').at(-1)[1]]`), [true, '变动2（支出）']);
    }
    await js('cfg.openFields();');
    assert.deepEqual(await js('cfg.state()'), ['固定', '固定', '固定', 1, 2]);
    await js(`cfg.press(cfg.dlg,'cancel');`);
    assert.deepEqual(await savedConfig(), [CONFIG]);
  });

  await test('只识读文件名：紧接在「优先识读文件名/sheet名」上方，带 Tips；两项互斥，勾选一项自动取消另一项', async () => {
    await open({ mappings: [{ templateField: '优先识读文件名/sheet名', mappedField: '是', mappedFields: [] }] });
    assert.equal(await js(`cfg.row('只识读文件名').nextElementSibling===cfg.row('优先识读文件名/sheet名')`), true);
    assert.match(await js(`cfg.row('只识读文件名').querySelector('.title-tips').dataset.floatingTips`), /只按文件名确定/);
    const state = () => js(`['只识读文件名','优先识读文件名/sheet名'].map(field=>cfg.box(field).checked)`);
    assert.deepEqual(await state(), [false, true]);
    await js(`cfg.set('只识读文件名',true);`);
    assert.deepEqual(await state(), [true, false]);
    await js(`cfg.set('优先识读文件名/sheet名',true);`);
    assert.deepEqual(await state(), [false, true]);
    await js(`cfg.set('只识读文件名',true);cfg.press(cfg.overlay,'done');`); await tick();
    assert.deepEqual(await js(`cfg.saved.map(payload=>['只识读文件名','优先识读文件名/sheet名'].map(field=>payload.mappings.find(item=>item.templateField===field).mappedField))`), [['是', '']]);
  });

  for (const theme of ['light', 'dark']) await test(`字段配置布局（${theme}）：弹窗在窗口内，字段多时表格内滚动、按钮可见，编号下拉与属性下拉同一行`, async () => {
    const headers = ['交易日期', '账号', '币种', '收入', '支出', ...Array.from({ length: 20 }, (_item, index) => `附加信息列 ${index + 1}`), '很长的列名'.repeat(12)];
    await open({ headers, config: CONFIG, layoutOptions: { width: 1080, height: 720, theme, zoom: 1 } });
    await js(`cfg.row('variable').scrollIntoView({block:'center'});`); await layout.settle();
    await layout.evidence(`variable-header-mapping-${theme}`, {});
    await js('cfg.openFields();'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),card=rect(cfg.dlg.querySelector('.modal-card')),pane=cfg.dlg.querySelector('.variable-header-wrapper'),save=rect(cfg.dlg.querySelector('[data-action="save"]')),cancel=rect(cfg.dlg.querySelector('[data-action="cancel"]'));
      const kind=rect(cfg.cell(3,'kind')),slot=rect(cfg.cell(3,'slot'));
      return {inside:card.left>=0&&card.top>=0&&card.right<=innerWidth&&card.bottom<=innerHeight,scrolls:pane.scrollHeight>pane.clientHeight,noHorizontal:pane.scrollWidth<=pane.clientWidth,
        actions:save.right<=cancel.left&&cancel.right<=card.right&&save.bottom<=card.bottom,slotRightOfKind:slot.left>=kind.right&&Math.abs(slot.top-kind.top)<=1&&slot.width>=60};})()`);
    assert.deepEqual(geometry, { inside: true, scrolls: true, noHorizontal: true, actions: true, slotRightOfKind: true });
    await layout.evidence(`variable-header-fields-${theme}`, { geometry });
  });
};
