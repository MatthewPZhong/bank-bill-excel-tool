'use strict';

// v3.2.38 个性化映射设置「需要币种映射」（spec：changes/v3.2.38/feat/statement-date-account-currency/spec.md §5.1）：
//   勾选行与【映射设置】弹窗的增删行、补全、校验，随映射【保存】提交，余额账单模板照常提供。真实弹窗工厂，API 为替身。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tick = () => js('new Promise(resolve=>setTimeout(resolve,5))');
  const ADVANCED = ['发生额存在负数', '币种取自账单内容', '采用双向子串识别账户号'];
  const ROW = 'tr[data-role="currency-value-mapping"]';
  const CONFIG = { enabled: true, pairs: [{ source: 'US', currency: 'USD' }, { source: 'MX', currency: 'MXN' }] };

  async function open({ config, template = {}, advanced = ADVANCED, layoutOptions = null } = {}) {
    await reset(undefined, layoutOptions ? { layout: layoutOptions } : undefined);
    for (const file of ['src/renderer/dialogs/toolbox.js', 'src/renderer/module-router.js', 'src/renderer-dialogs.js']) await load(file);
    await js(`
      window.cfg={saved:[],feedback:[],reply:{status:'success',message:'映射保存完成'},top(){return document.getElementById('modalRoot').lastElementChild;}};
      const template={id:9,name:'CITI-MX',headers:['交易日期','账号','国家','收入','支出','余额'],...${JSON.stringify(template)},...${JSON.stringify(config === undefined ? {} : { currencyValueMappingConfig: config })}};
      const api={app:{},templates:{list:async()=>[template],saveMappings:async payload=>{cfg.saved.push(payload);return cfg.reply;}},accountMappings:{},statementChannels:{},files:{}};
      const services=ConfigurationServices.createConfigurationServices({templatesApi:api.templates,channelsApi:{list:async()=>null}});
      services.acceptBootstrap({currencyOptions:['USD','MXN','EUR','CAD']});services.applyPreviewTemplates([template]);
      const dialogs=__rendererDialogs.createRendererDialogs({modalBridge:__rendererModalBridge,openBalanceManagement(){},configurationServices:services,configurationApi:api,dialogApis:{},reportLog(){},pendingBillApi:{},
        scenarioCommands:ScenarioCommandService.createScenarioCommandService({scenariosApi:{},channelsApi:{}}),scenarioSubscriptions:ScenarioChangeRouter.createScenarioChangeRouter(),
        appConstants:{},BALANCE_DISABLED_OPTION:'无',BALANCE_CALCULATED_OPTION:'通过发生额计算',ADVANCED_MAPPING_FIELDS:[],CONCAT_FIELDS_MAPPING_FIELD:'需要拼接字段',FEATURE_FILTER_MAPPING_FIELD:'字段筛选特征值',MERCHANT_ID_SELF_INPUT_OPTION:'取清结算系统银行账户信息表',
        MERCHANT_ID_CURRENCY_ONLY_OPTION:'原始账单仅有币种无账户号',AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD:'按字段区分发生额',AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION:'是',setStatus(...args){cfg.feedback.push(args);}});
      __rendererModalBridge.openModal(()=>dialogs.createMappingDialog({template,targetFields:['BillDate','MerchantId','Currency','Credit Amount','Debit Amount','Balance',...${JSON.stringify(advanced)}],
        advancedMappingFields:${JSON.stringify(advanced.length ? advanced : ['__无__'])},billSplitGroupFields:[],mappings:[{templateField:'Currency',mappedField:'国家',mappedFields:['国家']}]}));
      cfg.overlay=cfg.top();
      cfg.row=()=>cfg.overlay.querySelector('${ROW}');
      cfg.box=()=>cfg.row().querySelector('.mapping-toggle-checkbox');
      cfg.set=checked=>{const box=cfg.box();box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.button=()=>cfg.row().querySelector('.mapping-currency-value-btn');
      cfg.openPairs=()=>{cfg.button().click();cfg.dlg=cfg.top();};
      cfg.pairRows=()=>[...cfg.dlg.querySelectorAll('tr[data-currency-pair-row]')];
      cfg.input=(index,key)=>cfg.pairRows()[index].querySelector('[data-pair-key="'+key+'"]');
      cfg.pairs=()=>cfg.pairRows().map((_row,index)=>[cfg.input(index,'source').value,cfg.input(index,'currency').value]);
      cfg.fill=(index,source,currency)=>[['source',source],['currency',currency]].forEach(([key,value])=>{const input=cfg.input(index,key);input.value=value;input.dispatchEvent(new Event('input'));});
      cfg.rowAction=(index,action)=>cfg.pairRows()[index].querySelector('[data-action="'+action+'"]').click();
      cfg.press=(dialog,action)=>dialog.querySelector('[data-action="'+action+'"]').click();
      cfg.closeAlert=()=>cfg.top().querySelector('.dialog-actions button').click();
      cfg.setBalanceTemplate=()=>{const child=cfg.overlay.querySelector('[data-role="is-child"]');child.checked=true;child.dispatchEvent(new Event('change'));
        const type=cfg.overlay.querySelector('[data-role="template-type"]');type.value='balance';type.dispatchEvent(new Event('change'));};
      void 0;`);
  }
  const savedConfig = async () => { await js(`cfg.press(cfg.overlay,'done');`); await tick(); return js('cfg.saved.map(payload=>payload.currencyValueMappingConfig)'); };

  await test('需要币种映射：默认不勾选、【映射设置】隐藏；勾选后显示在右侧，带 Tips；不是映射行', async () => {
    await open();
    assert.deepEqual(await js(`[cfg.box().checked,cfg.button().hidden,cfg.button().textContent.trim(),cfg.row().hasAttribute('data-template-field')]`), [false, true, '映射设置', false]);
    const tips = await js(`cfg.row().querySelector('.title-tips').dataset.floatingTips`);
    assert.match(tips, /US 表示 USD/);
    assert.match(tips, /整份账单不生成.*余额校验只把这样的行记为无法校验/);
    assert.match(tips, /请同时勾选「币种取自账单内容」/);
    await js('cfg.set(true);');
    assert.equal(await js('cfg.button().hidden'), false);
    await js('cfg.set(false);');
    assert.equal(await js('cfg.button().hidden'), true);
    // 没有勾选、也没有填写：按清空提交
    assert.deepEqual(await savedConfig(), [{ enabled: false, pairs: [] }]);
    // 没有「个性化映射设置」分组的旧载荷：不渲染该行，也不提交
    await open({ advanced: [] });
    assert.equal(await js('cfg.row()===null'), true);
    await js(`cfg.press(cfg.overlay,'done');`); await tick();
    assert.equal(await js(`Object.prototype.hasOwnProperty.call(cfg.saved[0],'currencyValueMappingConfig')`), false);
  });

  await test('映射设置：左列账单币种、右列映射币种；【新增】在当前行下方插入，删到最后一行改为清空；映射币种带补全、转大写；【保存】只暂存', async () => {
    await open();
    await js('cfg.set(true);cfg.openPairs();');
    assert.deepEqual(await js(`({title:cfg.dlg.querySelector('.dialog-title').firstChild.textContent,tips:/整格比对/.test(cfg.dlg.querySelector('.title-tips-bubble').textContent),
      heads:[...cfg.dlg.querySelectorAll('th')].map(cell=>cell.textContent.trim()),actions:[...cfg.dlg.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim()),pairs:cfg.pairs()})`),
      { title: '币种映射设置', tips: true, heads: ['', '账单币种', '映射币种', ''], actions: ['保存', '返回'], pairs: [['', '']] });
    await js(`cfg.fill(0,' US ','us');`);
    const ghost = () => js(`cfg.input(0,'currency').parentElement.querySelector('.big-account-currency-ghost').value`);
    assert.equal(await ghost(), 'USD');
    await js(`cfg.input(0,'currency').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',cancelable:true}));`);
    assert.equal(await js(`cfg.input(0,'currency').value`), 'USD', '右方向键接受补全');
    await js(`cfg.rowAction(0,'insert-below');`);
    assert.equal(await js(`document.activeElement===cfg.input(1,'source')`), true, '新增后光标在账单币种');
    await js(`cfg.fill(1,'mx','mxn');cfg.rowAction(0,'insert-below');`);
    assert.deepEqual(await js('cfg.pairs()'), [[' US ', 'USD'], ['', ''], ['mx', 'mxn']]);
    await js(`cfg.press(cfg.dlg,'save');`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js('cfg.saved.length'), 0, '【映射设置】的保存不直接落库');
    assert.equal(await js(`cfg.feedback.some(entry=>/点击【保存】后保存到模板/.test(entry[0]))`), true);
    // 空行不带回；账单币种去首尾空格、保留大小写，映射币种转大写
    await js('cfg.openPairs();');
    assert.deepEqual(await js('cfg.pairs()'), [['US', 'USD'], ['mx', 'MXN']]);
    await js(`cfg.rowAction(0,'delete');`);
    assert.deepEqual(await js('cfg.pairs()'), [['mx', 'MXN']]);
    await js(`cfg.rowAction(0,'delete');`);
    assert.deepEqual(await js('cfg.pairs()'), [['', '']]);
    assert.equal(await ghost(), '');
    await js(`cfg.press(cfg.dlg,'back');`);
    assert.deepEqual(await savedConfig(), [{ enabled: true, pairs: [{ source: 'US', currency: 'USD' }, { source: 'mx', currency: 'MXN' }] }]);
  });

  await test('映射设置：没有填写、缺一列、映射币种不在币种映射表、同一写法重复（不分大小写）时不能保存，问题一次列出', async () => {
    await open();
    await js(`cfg.set(true);cfg.openPairs();cfg.press(cfg.dlg,'save');`);
    assert.match(await js('cfg.top().textContent'), /请至少填写 1 行账单币种与映射币种/);
    await js(`cfg.closeAlert();['US','','CA','us','GB'].forEach((source,index)=>{if(index)cfg.rowAction(index-1,'insert-below');cfg.fill(index,source,['USD','EUR','XYZ','EUR',''][index]);});cfg.press(cfg.dlg,'save');`);
    const message = await js('cfg.top().textContent');
    for (const line of [/第 2 行：请填写账单币种/, /第 3 行：映射币种「XYZ」不在币种映射表中/, /第 5 行：请填写映射币种/, /账单币种「US」重复（第 1、4 行），一种写法只能对应一个币种/]) assert.match(message, line);
    await js('cfg.closeAlert();');
    assert.equal(await js('cfg.top()===cfg.dlg'), true, '提示关闭后仍在【映射设置】');
    // 数字不看前面的 0，与主进程同一口径；不是整格数字的不受影响
    await js(`[['01','USD'],['0A','EUR'],['1','CAD'],['A','EUR'],['10','MXN']].forEach((pair,index)=>cfg.fill(index,...pair));cfg.press(cfg.dlg,'save');`);
    assert.equal(await js(`cfg.top().textContent.includes('账单币种「01」重复（第 1、3 行），一种写法只能对应一个币种；数字不看前面的 0，01 与 1 算同一种')`), true);
    assert.equal((await js('cfg.top().textContent')).match(/重复/g).length, 1);
    await js('cfg.closeAlert();');
    assert.equal(await js('cfg.saved.length'), 0);
  });

  await test('映射设置【返回】与 × 放弃本次编辑；重新打开模板时回显，取消勾选保留已填内容', async () => {
    await open({ config: CONFIG });
    assert.deepEqual(await js('[cfg.box().checked,cfg.button().hidden]'), [true, false]);
    for (const close of [`cfg.press(cfg.dlg,'back')`, `cfg.dlg.querySelector('.icon-close').click()`]) {
      await js(`cfg.openPairs();cfg.fill(0,'CA','CAD');${close};`);
      assert.equal(await js('cfg.top()===cfg.overlay'), true);
    }
    await js('cfg.openPairs();');
    assert.deepEqual(await js('cfg.pairs()'), [['US', 'USD'], ['MX', 'MXN']]);
    await js(`cfg.press(cfg.dlg,'back');cfg.set(false);`);
    assert.deepEqual(await savedConfig(), [{ ...CONFIG, enabled: false }]);
  });

  await test('勾选了却没有填写：由主进程拒绝，提示留在映射页，不关闭弹窗', async () => {
    await open();
    await js(`cfg.reply={status:'error',message:'「需要币种映射」：请点击【映射设置】，至少填写 1 行账单币种与映射币种'};cfg.set(true);`);
    assert.deepEqual(await savedConfig(), [{ enabled: true, pairs: [] }]);
    assert.match(await js('cfg.top().textContent'), /请点击【映射设置】，至少填写 1 行/);
    await js('cfg.closeAlert();');
    assert.deepEqual(await js('[cfg.top()===cfg.overlay,cfg.box().checked]'), [true, true]);
  });

  await test('余额账单模板：「需要币种映射」照常显示，可以设置并随【保存】提交', async () => {
    await open({ config: CONFIG, template: { channelId: 7, channelName: 'CITI' } });
    await js('cfg.setBalanceTemplate();');
    assert.deepEqual(await js(`[cfg.row().classList.contains('mapping-row-balance-hidden'),cfg.overlay.querySelector('tr[data-role="variable-header"]').classList.contains('mapping-row-balance-hidden')]`), [false, true]);
    await js(`cfg.openPairs();cfg.rowAction(1,'delete');cfg.press(cfg.dlg,'save');`);
    assert.deepEqual(await savedConfig(), [{ enabled: true, pairs: [{ source: 'US', currency: 'USD' }] }]);
    assert.equal(await js('cfg.saved[0].templateType'), 'balance');
  });

  for (const theme of ['light', 'dark']) await test(`需要币种映射布局（${theme}）：按钮与同组按钮左对齐；弹窗在窗口内，两列等宽、行多时表格内滚动、按钮可见`, async () => {
    const pairs = Array.from({ length: 18 }, (_item, index) => ({ source: index === 1 ? '很长的账单币种写法'.repeat(6) : `C${index + 1}`, currency: 'USD' }));
    await open({ config: { enabled: true, pairs }, layoutOptions: { width: 1080, height: 720, theme, zoom: 1 } });
    await js(`{const box=cfg.overlay.querySelector('tr[data-role="variable-header"] .mapping-toggle-checkbox');box.checked=true;box.dispatchEvent(new Event('change'));}cfg.row().scrollIntoView({block:'center'});`);
    await layout.settle();
    const rowGeometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),other=cfg.overlay.querySelector('.mapping-variable-header-btn');
      return {aligned:Math.abs(rect(cfg.button()).left-rect(other).left)<=1,sameHeight:Math.abs(rect(cfg.button()).height-rect(other).height)<=1};})()`);
    assert.deepEqual(rowGeometry, { aligned: true, sameHeight: true });
    await layout.evidence(`currency-value-mapping-row-${theme}`, { rowGeometry });
    await js('cfg.openPairs();'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),card=rect(cfg.dlg.querySelector('.modal-card')),pane=cfg.dlg.querySelector('.table-wrapper'),save=rect(cfg.dlg.querySelector('[data-action="save"]')),back=rect(cfg.dlg.querySelector('[data-action="back"]'));
      const cells=[...cfg.pairRows()[1].children].map(rect),source=rect(cfg.input(1,'source')),currency=rect(cfg.input(1,'currency'));
      return {inside:card.left>=0&&card.top>=0&&card.right<=innerWidth&&card.bottom<=innerHeight,scrolls:pane.scrollHeight>pane.clientHeight,noHorizontal:pane.scrollWidth<=pane.clientWidth,
        actions:save.right<=back.left&&back.right<=card.right&&save.bottom<=card.bottom,halves:Math.abs(cells[1].width-cells[2].width)<=1,
        sameRow:Math.abs(source.top-currency.top)<=1&&Math.abs(source.height-currency.height)<=1,apart:source.right<=currency.left};})()`);
    assert.deepEqual(geometry, { inside: true, scrolls: true, noHorizontal: true, actions: true, halves: true, sameRow: true, apart: true });
    await layout.evidence(`currency-value-mapping-dialog-${theme}`, { geometry });
  });
};
