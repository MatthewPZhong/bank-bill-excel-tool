'use strict';
const fs = require('node:fs');
const path = require('node:path');
const index = fs.readFileSync(path.resolve(__dirname, '../../../index.html'), 'utf8');
const panelHtml = index.match(/<section id="statementModulePanel"[\s\S]*?<\/section>/)[0];

// 实际 index 面板 + Statement/配置服务/公共工厂/宿主；只注入可控 API，不创建业务文件。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tick = () => js('statementFixture.tick()');
  // layoutOptions：加载生产样式的真实窗口，用于检查布局。
  async function setup(layoutOptions = null) {
    await reset(`<div id="modalRoot"></div>${panelHtml}`, layoutOptions ? { layout: layoutOptions } : undefined);
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await load('src/renderer/controllers/statement.js');
    await js(`
      window.statementFixture={calls:[],next:{},alerts:[],feedback:[],errors:[],
        tick:()=>new Promise(resolve=>setTimeout(resolve,0)),
        root:document.getElementById('modalRoot'),panel:document.getElementById('statementModulePanel'),
        host:__rendererModalHost,bridge:__rendererModalBridge,
        defer(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};},
        invoke(name,args,fallback){this.calls.push({name,args});const value=this.next[name];delete this.next[name];return value?.promise || Promise.resolve(value===undefined?fallback:value);},
        text(){return document.querySelector('#statusBox .status-box-text').textContent;},
        top(){return this.root.lastElementChild;},
        modal(title){const overlay=document.createElement('div');overlay.className='modal-overlay';overlay.innerHTML='<div class="modal-card"><div class="dialog-title">'+title+'</div><button>关闭</button></div>';return overlay;}
      };
      const f=statementFixture;
      f.bankOptions=[{bankName:'METACOMP',locations:['AU','SG']},{bankName:'DBS',locations:['SG']}];
      f.pick=(field,value)=>{const select=f.top().querySelector('[data-field="'+field+'"]');select.value=value;select.dispatchEvent(new Event('change'));};
      f.api={templates:{list:()=>f.invoke('templatesList',[],[{id:21,name:'测试模板',headers:['Currency']}]),prepareImport:()=>f.invoke('prepareImport',[],{status:'ready',importToken:'tok-1',sourceFileName:'样本.xlsx',bankOptions:f.bankOptions}),
          discardImport:token=>f.invoke('discardImport',[token],{status:'success'}),
          importTemplate:payload=>f.invoke('templateImport',[payload],{status:'success',message:'模板已导入'})},
        files:{importFile:id=>f.invoke('import',[id],{status:'success',message:'导入成功',detailReady:true,balanceReady:true}),
          exportDetail:scope=>f.invoke('detail',[scope],{status:'success',message:'明细已导出'}),exportBalance:scope=>f.invoke('balance',[scope],{status:'success',message:'余额已导出'}),
          completeBigAccountSelection:payload=>f.invoke('completeAccount',[payload],{status:'success',message:'已确认大账号',detailReady:true,balanceReady:true}),
          cancelBigAccountSelection:id=>f.invoke('cancelAccount',[id],{status:'cancelled'})},
        monthlyBalance:{assemble:payload=>f.invoke('assemble',[payload],{status:'ready',summary:{count:6}}),export:()=>f.invoke('monthly',[],{status:'success',message:'月度导出成功'})},
        balanceCheck:{importFile:()=>f.invoke('checkImport',[],{status:'success',message:'已导入 1 个余额账单，共 3 行余额，请点击【开始运行】',fileCount:1,rowCount:3}),
          run:()=>f.invoke('checkRun',[],{status:'success',message:'余额校验完成，共 3 条：一致 3，不一致 0，缺失已补入 0，无法校验 0',summary:{total:3,matched:3,mismatched:0,added:0,invalid:0}}),
          exportResult:()=>f.invoke('checkExport',[],{status:'success',message:'余额校验结果导出成功'})},
        errors:{exportLast:()=>f.invoke('error',[],{status:'success',message:'错误报告已导出'})},
        accountMappings:{checkMigrationPending:()=>f.invoke('migration',[],{pending:false}),list:id=>f.invoke('mappingList',[id],{status:'success',rows:[]}),
          listChannelConflicts:()=>f.invoke('conflicts',[],{status:'success',channels:[]})}};
      f.config=ConfigurationServices.createConfigurationServices({templatesApi:f.api.templates});
      f.config.acceptBootstrap({currencyOptions:['USD'],accountMappingCount:2});
      f.config.applyPreviewTemplates([{id:21,name:'测试模板',headers:['Currency']}]);
      const commands=ScenarioCommandService.createScenarioCommandService({scenariosApi:{},channelsApi:{}});
      const subscriptions=ScenarioChangeRouter.createScenarioChangeRouter();
      f.dialogs=__rendererDialogs.createRendererDialogs({modalBridge:f.bridge,configurationServices:f.config,configurationApi:f.api,dialogApis:{},reportLog:()=>{},
        scenarioCommands:commands,scenarioSubscriptions:subscriptions,appConstants:{},
        createFeedbackScope:()=>f.controller.createFeedbackScope(),
        setStatus:(...args)=>f.controller.createFeedbackScope().setStatus(...args),applyStatementResult:value=>f.controller.createFeedbackScope().applyStatementResult(value),
        applyManualBalancePromptStatus:value=>f.controller.createFeedbackScope().applyManualBalancePromptStatus(value)});
      const ui={modalHost:f.host,modalBridge:f.bridge,status(element,message,tone,options){element.querySelector('.status-box-text').textContent=message;element.dataset.tone=tone;f.feedback.push({message,tone,options});},
        alertNative:message=>f.alerts.push(message),reportError:error=>f.errors.push(String(error.message||error))};
      for(const name of ['createAlertDialog','createTemplateManagerDialog','createBigAccountSelectionDialog','createDuplicateRowsReviewDialog','createExportScopeDialog','createMonthlyBalanceExportDialog','createManualBalanceSeedDialog','createAccountMappingDialog','createAccountMappingMigrationDialog','createTemplateImportNameDialog'])ui[name]=f.dialogs[name];
      f.controller=StatementController.createStatementController({api:f.api,panel:f.panel,config:f.config,ui,initialInfo:{hasEnum:true}});
      f.controller.enter(); void 0;
    `);
    await tick();
  }
  async function openMonthly() {
    await js(`statementFixture.controller.commands.changeMode('export-monthly-balance');statementFixture.controller.commands.exportBalance();void 0;`);
    await tick();
    await js(`const monthlyElement=statementFixture.top();monthlyElement.querySelector('[data-role="year"]').value=String(new Date().getFullYear());monthlyElement.querySelector('[data-role="month"]').value='8';`);
  }
  // v3.2.15 PR #246 审查：进入网银账单时的渠道冲突提示不替换已有弹窗（如启动时的更新说明），等其关闭后再弹；期间离开模块则不弹。
  await test('渠道冲突提示等已有弹窗关闭后再弹，不替换应用级弹窗；等待期间离开模块则不弹', async () => {
    await setup();
    const conflicts = "({status:'success',channels:[{channelId:3,channelName:'SCB-GB',conflicts:[{bankAccountId:'111',candidates:[]}]}]})";
    await js(`{const f=statementFixture;f.controller.leave();f.conflicts=f.defer();f.next.conflicts=f.conflicts;
      f.other=f.bridge.openModal(()=>f.modal('更新说明'),{owner:'application'}).handle;f.controller.enter();}void 0;`);
    await tick();
    await js(`statementFixture.conflicts.resolve(${conflicts});void 0;`);
    await tick(); await tick();
    assert.deepEqual(await js(`({count:statementFixture.root.children.length,title:statementFixture.top()?.querySelector('.dialog-title')?.textContent||statementFixture.top()?.textContent.trim().slice(0,20),otherOpen:statementFixture.other.isOpen()})`),
      { count: 1, title: '更新说明', otherOpen: true }, '冲突提示不替换已有弹窗');
    await js(`statementFixture.other.close({status:'submitted'});void 0;`);
    await tick(); await tick();
    assert.match(await js(`statementFixture.top()?.textContent||''`), /升级后，渠道「SCB-GB」的账户映射有设置不一致的账户号/);
    await js(`statementFixture.host.closeTop();void 0;`);
    await tick();

    await setup();
    await js(`{const f=statementFixture;f.controller.leave();f.conflicts=f.defer();f.next.conflicts=f.conflicts;
      f.other=f.bridge.openModal(()=>f.modal('更新说明'),{owner:'application'}).handle;f.controller.enter();}void 0;`);
    await tick();
    await js(`statementFixture.conflicts.resolve(${conflicts});void 0;`);
    await tick();
    await js(`statementFixture.controller.leave();statementFixture.other.close({status:'submitted'});void 0;`);
    await tick(); await tick();
    assert.equal(await js('statementFixture.root.children.length'), 0, '离开模块后不再弹出冲突提示');
    assert.deepEqual(await js('statementFixture.errors'), []);
  });

  // v3.2.18【导入模板】命名：预检识别新模板 → 命名弹框（v3.2.31 起按账户表选银行渠道名、地区）→ 名称类错误保留弹框，其他结果关闭。
  await test('导入模板：取消选文件与预检报错不弹框，账户表为空时弹窗提醒；命名弹框按账户表下拉联动、按钮顺序与蓝色确认、重名保留弹框、成功后刷新模板', async () => {
    await setup();
    await js(`statementFixture.next.prepareImport={status:'cancelled'};statementFixture.controller.commands.importTemplate()`);
    await tick();
    assert.deepEqual(await js(`({count:statementFixture.root.childElementCount,calls:statementFixture.calls.filter(call=>call.name==='templateImport').length})`), { count: 0, calls: 0 });
    await js(`statementFixture.next.prepareImport={status:'error',message:'该文件的表头与已有模板「X」完全相同',errorReportReady:true};statementFixture.controller.commands.importTemplate()`);
    await tick();
    assert.deepEqual(await js(`({count:statementFixture.root.childElementCount,text:statementFixture.text(),tone:document.getElementById('statusBox').dataset.tone})`),
      { count: 0, text: '该文件的表头与已有模板「X」完全相同', tone: 'error' });

    await js(`statementFixture.next.prepareImport={status:'error',errorCode:'TEMPLATE_NAME_ACCOUNT_BANKS_MISSING',message:'请先点击【导入银行账户信息】'};statementFixture.controller.commands.importTemplate()`);
    await tick();
    assert.deepEqual(await js(`({count:statementFixture.root.childElementCount,alert:statementFixture.top().textContent.includes('请先点击【导入银行账户信息】')})`), { count: 1, alert: true });
    await js(`statementFixture.host.closeTop();void 0;`);
    await tick();

    await js(`statementFixture.controller.commands.importTemplate()`);
    await tick();
    assert.deepEqual(await js(`(()=>{const top=statementFixture.top();const buttons=[...top.querySelectorAll('.dialog-actions button')];
      return {title:top.querySelector('.dialog-title').firstChild.textContent,file:top.querySelector('[data-role="template-import-file"]').value,
        buttons:buttons.map(button=>button.textContent),primary:buttons.map(button=>button.classList.contains('primary-btn')),
        rightAligned:top.querySelector('.dialog-actions').classList.contains('right'),focused:document.activeElement?.dataset.field||''};})()`),
      { title: '导入模板', file: '样本.xlsx', buttons: ['取消', '确认'], primary: [false, true], rightAligned: true, focused: 'bankName' });
    const options = (field) => js(`[...statementFixture.top().querySelector('[data-field="${field}"]').options].map(option=>option.value)`);
    assert.deepEqual([await options('bankName'), await options('region')], [['', 'METACOMP', 'DBS'], ['']]);
    await js(`statementFixture.pick('bankName','DBS');`);
    assert.deepEqual(await options('region'), ['', 'SG']);
    await js(`statementFixture.pick('bankName','METACOMP');`);
    assert.deepEqual(await options('region'), ['', 'AU', 'SG'], '地区随银行联动');
    await js(`statementFixture.top().querySelector('[data-action="confirm"]').click()`);
    await tick();
    assert.match(await js(`statementFixture.top().textContent`), /请选择地区/);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='templateImport').length`), 0);
    await js(`statementFixture.host.closeTop();void 0;`);
    await tick();

    await js(`{const f=statementFixture;f.pick('region','SG');
      f.pending=f.defer();f.next.templateImport=f.pending;f.top().querySelector('[data-action="confirm"]').click();}void 0;`);
    assert.deepEqual(await js(`({disabled:statementFixture.top().querySelector('[data-action="confirm"]').disabled,closed:statementFixture.host.getTop().close().status})`),
      { disabled: true, closed: 'blocked' }, '提交期间锁定');
    await js(`statementFixture.pending.resolve({status:'error',errorCode:'TEMPLATE_NAME_DUPLICATED',message:'已有同名模板「METACOMP-SG」'});void 0;`);
    await tick(); await tick();
    assert.deepEqual(await js(`({count:statementFixture.root.childElementCount,alert:statementFixture.top().textContent.includes('已有同名模板「METACOMP-SG」'),
      args:statementFixture.calls.find(call=>call.name==='templateImport').args[0]})`),
      { count: 2, alert: true, args: { importToken: 'tok-1', bankName: 'METACOMP', region: 'SG' } }, '重名时弹框保留并提示');
    await js(`statementFixture.host.closeTop();void 0;`);
    await tick();
    await js(`{const f=statementFixture;f.pick('region','AU');
      f.next.templateImport={status:'success',message:'已导入模板「METACOMP-AU」，请在模板管理中维护映射关系'};f.top().querySelector('[data-action="confirm"]').click();}void 0;`);
    await tick(); await tick();
    assert.deepEqual(await js(`({count:statementFixture.root.childElementCount,text:statementFixture.text(),
      refreshed:statementFixture.calls.some(call=>call.name==='templatesList'),discards:statementFixture.calls.filter(call=>call.name==='discardImport').length})`),
      { count: 0, text: '已导入模板「METACOMP-AU」，请在模板管理中维护映射关系', refreshed: true, discards: 0 });
    assert.deepEqual(await js('statementFixture.errors'), []);
  });

  await test('导入模板：取消、× 与非名称类失败都会丢弃待确认文件', async () => {
    await setup();
    await js(`statementFixture.next.prepareImport={status:'ready',importToken:'tok-cancel',sourceFileName:'a.xlsx'};statementFixture.controller.commands.importTemplate()`);
    await tick();
    await js(`statementFixture.top().querySelector('[data-action="cancel"]').click()`);
    await tick();
    await js(`statementFixture.next.prepareImport={status:'ready',importToken:'tok-x',sourceFileName:'b.xlsx'};statementFixture.controller.commands.importTemplate()`);
    await tick();
    await js(`statementFixture.top().querySelector('.icon-close').click()`);
    await tick();
    await js(`statementFixture.next.prepareImport={status:'ready',importToken:'tok-fail',sourceFileName:'c.xlsx',bankOptions:statementFixture.bankOptions};statementFixture.controller.commands.importTemplate()`);
    await tick();
    await js(`{const f=statementFixture;const top=f.top();f.pick('bankName','DBS');f.pick('region','SG');
      f.next.templateImport={status:'error',message:'模板文件在确认期间已变化，请重新点击【导入模板】选择文件',errorReportReady:true};
      top.querySelector('[data-action="confirm"]').click();}void 0;`);
    await tick(); await tick();
    assert.deepEqual(await js(`({count:statementFixture.root.childElementCount,text:statementFixture.text(),
      discards:statementFixture.calls.filter(call=>call.name==='discardImport').map(call=>call.args[0]),
      imports:statementFixture.calls.filter(call=>call.name==='templateImport').map(call=>call.args[0].importToken)})`),
      { count: 0, text: '模板文件在确认期间已变化，请重新点击【导入模板】选择文件', discards: ['tok-cancel', 'tok-x', 'tok-fail'], imports: ['tok-fail'] });
  });

  await test('Statement 使用实际模式面板，导入原样传虚拟模板ID，成功/取消保持原结果', async () => {
    await setup();
    await js(`statementFixture.controller.commands.importFile()`);
    assert.deepEqual(await js(`({args:statementFixture.calls.find(call=>call.name==='import').args,text:statementFixture.text(),detail:document.getElementById('exportDetailBtn').disabled,balance:document.getElementById('exportBalanceBtn').disabled})`),
      {args:['__FILENAME_MAPPING__'],text:'导入成功',detail:false,balance:false});
    await js(`statementFixture.next.import={status:'cancelled'};statementFixture.controller.commands.importFile()`);
    assert.equal(await js('statementFixture.text()'), '导入成功');
    await js(`statementFixture.controller.commands.changeMode('export-monthly-balance');statementFixture.controller.commands.changeMode('create-statement');`);
    assert.equal(await js(`document.getElementById('exportDetailBtn').disabled`), false);
  });
  for (const code of ['MONTHLY_BALANCE_NO_PENDING','MONTHLY_BALANCE_FILE_MISSING']) {
    await test(`真实月度装配后导出 ${code}，下一次重新打开装配层`, async () => {
      await setup(); await openMonthly();
      await js(`statementFixture.top().querySelector('[data-action="done"]').click()`); await tick();
      assert.match(await js('statementFixture.text()'), /共 6 条记录/);
      await js(`statementFixture.next.monthly={status:'error',errorCode:'${code}',message:'月度缓存失效'};statementFixture.controller.commands.exportBalance();void 0;`);
      assert.equal(await js('statementFixture.text()'), '月度缓存失效');
      await js(`statementFixture.controller.commands.exportBalance();void 0;`);
      assert.equal(await js(`!!document.querySelector('.monthly-balance-export-card')`), true);
      assert.deepEqual(await js(`statementFixture.calls.find(call=>call.name==='assemble').args[0]`), {templateScope:'all',templateName:'',year:new Date().getFullYear(),month:8});
    });
  }
  // v3.2.24「余额校验」模式（spec：changes/v3.2.24/feat/balance-check/spec.md §3.4）
  await test('余额校验模式：导出按钮改为开始运行 / 导出结果，导入后可运行、运行后可导出；账户映射可用；切回恢复文案、可用状态与原反馈', async () => {
    await setup();
    const buttons = () => js(`['importFileBtn','exportDetailBtn','exportBalanceBtn','accountMappingBtn','manageTemplateBtn','importTemplateBtn'].map(id=>{const b=document.getElementById(id);return b.textContent.trim()+(b.disabled?'·禁用':'');})`);
    const count = (name) => js(`statementFixture.calls.filter(call=>call.name===${JSON.stringify(name)}).length`);
    assert.deepEqual(await js(`Array.from(document.getElementById('templateSelect').options).map(option=>[option.value,option.textContent])`),
      [['create-statement', '制作网银账单'], ['export-monthly-balance', '导出月度余额账单'], ['balance-check', '余额校验']]);
    // 制作网银账单先导入一批：切到余额校验再切回后，导出按钮与状态框反馈恢复
    await js(`document.getElementById('importFileBtn').click();`); await tick();
    assert.deepEqual(await buttons(), ['导入文件', '导出明细', '导出余额', '账户映射', '模板管理', '导入模板']);
    await js(`const select=document.getElementById('templateSelect');select.value='balance-check';select.dispatchEvent(new Event('change',{bubbles:true}));`);
    assert.deepEqual(await buttons(), ['导入文件', '开始运行·禁用', '导出结果·禁用', '账户映射', '模板管理', '导入模板']);
    assert.equal(await js('statementFixture.text()'), '请点击"导入文件"选择余额账单');
    // 导入失败不放开【开始运行】
    await js(`statementFixture.next.checkImport={status:'error',message:'文件无法匹配任何余额账单模板',errorReportReady:true};document.getElementById('importFileBtn').click();`); await tick();
    assert.deepEqual([await js('statementFixture.text()'), (await buttons())[1], await js(`statementFixture.feedback.at(-1).options.errorReportReady`)], ['文件无法匹配任何余额账单模板', '开始运行·禁用', true]);
    await js(`document.getElementById('importFileBtn').click();`); await tick();
    assert.deepEqual(await buttons(), ['导入文件', '开始运行', '导出结果·禁用', '账户映射', '模板管理', '导入模板']);
    assert.deepEqual([await count('checkImport'), await count('import')], [2, 1], '余额校验模式的导入不走制作网银账单的导入');
    // 运行中锁定；有不一致时状态不用成功色
    await js(`statementFixture.write=statementFixture.defer();statementFixture.next.checkRun=statementFixture.write;const run=document.getElementById('exportDetailBtn');run.click();run.click();`);
    assert.deepEqual([await count('checkRun'), await count('detail'), await js(`document.getElementById('templateSelect').disabled`)], [1, 0, true]);
    await js(`statementFixture.write.resolve({status:'success',message:'余额校验完成，共 3 条：一致 1，不一致 1，缺失已补入 1，无法校验 0',summary:{total:3,matched:1,mismatched:1,added:1,invalid:0}});`); await tick();
    assert.deepEqual([await js('statementFixture.feedback.at(-1).tone'), await buttons()], ['info', ['导入文件', '开始运行', '导出结果', '账户映射', '模板管理', '导入模板']]);
    await js(`document.getElementById('exportBalanceBtn').click();`); await tick();
    assert.deepEqual([await count('checkExport'), await count('balance'), await js('statementFixture.text()'), await js('statementFixture.feedback.at(-1).tone')], [1, 0, '余额校验结果导出成功', 'success']);
    // 全部一致时为成功色；重新导入后须重新运行才能导出
    await js(`document.getElementById('exportDetailBtn').click();`); await tick();
    assert.equal(await js('statementFixture.feedback.at(-1).tone'), 'success');
    await js(`document.getElementById('importFileBtn').click();`); await tick();
    assert.deepEqual((await buttons()).slice(1, 3), ['开始运行', '导出结果·禁用']);
    // 运行失败（如余额文件损坏）不放开导出；主进程已无导入内容时回到未导入
    await js(`statementFixture.next.checkRun={status:'error',errorCode:'BALANCE_CHECK_NO_IMPORT',message:'请先导入余额账单'};document.getElementById('exportDetailBtn').click();`); await tick();
    assert.deepEqual((await buttons()).slice(1, 3), ['开始运行·禁用', '导出结果·禁用']);
    // 切到月度余额再回来、切回制作网银账单
    await js(`document.getElementById('importFileBtn').click();`); await tick();
    await js(`statementFixture.controller.commands.changeMode('export-monthly-balance');`);
    assert.deepEqual(await buttons(), ['导入文件·禁用', '导出明细·禁用', '导出余额', '账户映射·禁用', '模板管理', '导入模板']);
    await js(`statementFixture.controller.commands.changeMode('balance-check');`);
    assert.deepEqual([(await buttons()).slice(1, 3), await js('statementFixture.text()')], [['开始运行', '导出结果·禁用'], '余额账单已导入，请点击"开始运行"']);
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await buttons(), ['导入文件', '导出明细', '导出余额', '账户映射', '模板管理', '导入模板']);
    assert.deepEqual(await js('statementFixture.errors'), []);
  });
  await test('余额校验模式直接切回制作网银账单：恢复进入前的状态框反馈（含待补录余额入口）', async () => {
    await setup();
    await js(`statementFixture.next.import={status:'success',message:'因首次导入余额，请导入上一个账单日余额',detailReady:true,balanceReady:false,manualBalancePromptReady:true,
      manualBalancePrompt:{templateName:'测试模板',merchantId:'M001',currency:'USD',targetBillDate:'2026-09-01'}};document.getElementById('importFileBtn').click();`); await tick();
    const before = await js(`({message:statementFixture.feedback.at(-1).message,prompt:statementFixture.feedback.at(-1).options.manualBalancePromptReady})`);
    assert.equal(before.prompt, true);
    await js(`statementFixture.controller.commands.changeMode('balance-check');document.getElementById('importFileBtn').click();`); await tick();
    assert.equal(await js('statementFixture.feedback.at(-1).options.manualBalancePromptReady'), false);
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await js(`({message:statementFixture.feedback.at(-1).message,prompt:statementFixture.feedback.at(-1).options.manualBalancePromptReady})`), before);
    assert.deepEqual(await js(`['exportDetailBtn','exportBalanceBtn'].map(id=>document.getElementById(id).textContent.trim()+(document.getElementById(id).disabled?'·禁用':''))`), ['导出明细', '导出余额·禁用']);
    // Codex 审查第 6 轮：余额校验期间删除了模板或渠道（主进程清除了待补录任务）：切回时不恢复待补录入口；只打开过弹窗时照常恢复
    await js(`statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.noteModalOpened();statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await js(`({message:statementFixture.feedback.at(-1).message,prompt:statementFixture.feedback.at(-1).options.manualBalancePromptReady})`), before);
    await js(`statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.noteManualBalancePromptCleared();statementFixture.controller.commands.changeMode('create-statement');`);
    const cleared = await js(`({message:statementFixture.feedback.at(-1).message,prompt:statementFixture.feedback.at(-1).options.manualBalancePromptReady})`);
    assert.equal(cleared.prompt, false);
    assert.match(cleared.message, /已生成的账单与待补录余额已失效/);
    // 第 7 轮：主进程同时清除了已生成的账单，导出按钮不再恢复可用
    assert.deepEqual(await js(`['exportDetailBtn','exportBalanceBtn'].map(id=>document.getElementById(id).disabled)`), [true, true]);
    // 第 7 轮：经月度余额进入余额校验再切回，没有可恢复的反馈时给制作网银账单的提示，不留余额校验的提示
    await js(`statementFixture.controller.commands.changeMode('export-monthly-balance');statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.commands.changeMode('create-statement');`);
    assert.equal(await js('statementFixture.feedback.at(-1).message'), '请点击"导入文件"选择网银账单');
    // 第 8 轮：先生成可导出的账单，再经月度余额进入余额校验、删除模板或渠道后切回：没有状态框快照，导出按钮同样不恢复
    await js(`statementFixture.next.import={status:'success',message:'生成成功',detailReady:true,balanceReady:true};document.getElementById('importFileBtn').click();`); await tick();
    assert.deepEqual(await js(`['exportDetailBtn','exportBalanceBtn'].map(id=>document.getElementById(id).disabled)`), [false, false]);
    await js(`statementFixture.controller.commands.changeMode('export-monthly-balance');statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.noteManualBalancePromptCleared();statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await js(`['exportDetailBtn','exportBalanceBtn'].map(id=>document.getElementById(id).disabled)`), [true, true]);
    // 第 10 轮：制作网银账单有待补录入口，经余额校验进入月度余额后删除模板或渠道，再经余额校验切回：不恢复已失效的入口
    await js(`statementFixture.next.import={status:'success',message:'因首次导入余额，请导入上一个账单日余额',detailReady:true,balanceReady:false,manualBalancePromptReady:true,
      manualBalancePrompt:{templateName:'测试模板',merchantId:'M001',currency:'USD',targetBillDate:'2026-09-01'}};document.getElementById('importFileBtn').click();`); await tick();
    assert.equal(await js('statementFixture.feedback.at(-1).options.manualBalancePromptReady'), true);
    await js(`statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.commands.changeMode('export-monthly-balance');
      statementFixture.controller.noteManualBalancePromptCleared();statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await js(`[statementFixture.feedback.at(-1).options.manualBalancePromptReady,/已生成的账单与待补录余额已失效/.test(statementFixture.feedback.at(-1).message)]`), [false, true]);
    // 制作网银账单模式下的通知不影响下一次进出余额校验
    await js(`statementFixture.controller.noteManualBalancePromptCleared();`);
    assert.deepEqual(await js('statementFixture.errors'), []);
  });
  await test('余额校验期间出过错再切回：原报错文件可能已被替换，不恢复它的导出入口；没出错时照常恢复', async () => {
    await setup();
    const last = () => js(`({message:statementFixture.feedback.at(-1).message,tone:statementFixture.feedback.at(-1).tone,report:statementFixture.feedback.at(-1).options.errorReportReady})`);
    const failImport = `statementFixture.next.import={status:'error',message:'导入失败，请导出报错文件查看详情',errorReportReady:true};document.getElementById('importFileBtn').click();`;
    await js(failImport); await tick();
    const before = await last();
    assert.deepEqual(before, { message: '导入失败，请导出报错文件查看详情', tone: 'error', report: true });
    // 余额校验里没有出错：切回后原报错入口照常恢复
    await js(`statementFixture.controller.commands.changeMode('balance-check');document.getElementById('importFileBtn').click();`); await tick();
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await last(), before);
    // 余额校验里出过错（主进程只保留最近一份报错文件）：切回后不再提供导出，点击状态框不会导出另一份报错
    await js(`statementFixture.controller.commands.changeMode('balance-check');
      statementFixture.next.checkImport={status:'error',message:'文件无法匹配任何余额账单模板',errorReportReady:true};document.getElementById('importFileBtn').click();`); await tick();
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    const restored = await last();
    assert.deepEqual([restored.tone, restored.report], ['error', false]);
    assert.match(restored.message, /^导入失败，请导出报错文件查看详情（这份报错文件已被离开制作网银账单期间的报错替换/);
    const exportsBefore = await js(`statementFixture.calls.filter(call=>call.name==='error').length`);
    await js(`document.getElementById('statusBox').click();`); await tick();
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), exportsBefore);
    // 再次进入余额校验且没有出错：标记不沿用上一次
    await js(failImport); await tick();
    await js(`statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await last(), before);
    // 余额校验里的失败没有生成报错文件（【开始运行】前发现导入内容已变化）：主进程里仍是原来那份，切回后照常可导出
    await js(`statementFixture.controller.commands.changeMode('balance-check');document.getElementById('importFileBtn').click();`); await tick();
    await js(`statementFixture.next.checkRun={status:'error',errorCode:'BALANCE_CHECK_SESSION_STALE',message:'导入之后，余额账单文件有变化，请重新导入'};
      document.getElementById('exportDetailBtn').click();`); await tick();
    assert.deepEqual(await last(), { message: '导入之后，余额账单文件有变化，请重新导入', tone: 'error', report: false });
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    assert.deepEqual(await last(), before);
    // Codex 审查第 3 轮：余额校验模式下【导入模板】生成了新的报错文件（不经过余额校验三步）：同样算替换了原报错
    await js(`statementFixture.controller.commands.changeMode('balance-check');
      statementFixture.next.prepareImport={status:'error',message:'该文件的表头与已有模板「X」完全相同',errorReportReady:true};
      statementFixture.controller.commands.importTemplate();`); await tick();
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    const afterTemplateImport = await last();
    assert.deepEqual([afterTemplateImport.tone, afterTemplateImport.report], ['error', false]);
    assert.match(afterTemplateImport.message, /^导入失败，请导出报错文件查看详情（这份报错文件已被离开制作网银账单期间的报错替换/);
    // Codex 审查第 7 轮：经余额校验进入月度余额、在月度余额生成了新的报错文件，再经余额校验切回：同样算替换了原报错
    await js(failImport); await tick();
    await js(`statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.commands.changeMode('export-monthly-balance');
      statementFixture.controller.createFeedbackScope().setStatus('导出失败，请导出报错文件查看详情','error',{errorReportReady:true});
      statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.commands.changeMode('create-statement');`); await tick();
    const afterMonthly = await last();
    assert.deepEqual([afterMonthly.tone, afterMonthly.report], ['error', false]);
    assert.match(afterMonthly.message, /^导入失败，请导出报错文件查看详情（这份报错文件已被离开制作网银账单期间的报错替换/);
    assert.deepEqual(await js('statementFixture.errors'), []);
  });
  // Codex 审查第 4 轮：余额校验期间打开过弹窗（模板管理等保存会清掉主进程的报错文件）或离开过本页面，切回时原报错可能已不存在
  await test('余额校验期间打开过弹窗或离开过页面再切回：不恢复原报错的导出入口；失败的处理明细直接弹窗显示', async () => {
    await setup();
    const last = () => js(`({message:statementFixture.feedback.at(-1).message,tone:statementFixture.feedback.at(-1).tone,report:statementFixture.feedback.at(-1).options.errorReportReady})`);
    const failImport = `statementFixture.next.import={status:'error',message:'导入失败，请导出报错文件查看详情',errorReportReady:true};document.getElementById('importFileBtn').click();`;
    await js(failImport); await tick();
    await js(`statementFixture.controller.commands.changeMode('balance-check');document.getElementById('manageTemplateBtn').click();`); await tick();
    await js(`statementFixture.host.closeOwner && statementFixture.top() && statementFixture.top().querySelector('button') && statementFixture.top().querySelector('button').click();`); await tick();
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    const afterModal = await last();
    assert.deepEqual([afterModal.tone, afterModal.report], ['error', false]);
    assert.match(afterModal.message, /^导入失败，请导出报错文件查看详情（离开制作网银账单期间的操作可能已清除这份报错文件/);
    await js(failImport); await tick();
    await js(`statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.leave();`); await tick();
    await js(`statementFixture.controller.enter();`); await tick();
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    assert.match((await last()).message, /（离开制作网银账单期间的操作可能已清除这份报错文件/);
    // Codex 审查第 5 轮：不经过本控制器的弹窗（全局【设置】，由共享弹窗入口 onOpenRoot 通知）同样算
    await js(failImport); await tick();
    await js(`statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.noteModalOpened();`); await tick();
    await js(`statementFixture.controller.commands.changeMode('create-statement');`);
    assert.match((await last()).message, /（离开制作网银账单期间的操作可能已清除这份报错文件/);
    // 制作网银账单模式下打开弹窗不影响报错入口
    await js(failImport); await tick();
    await js(`statementFixture.controller.noteModalOpened();statementFixture.controller.commands.changeMode('balance-check');statementFixture.controller.commands.changeMode('create-statement');`);
    assert.equal((await last()).report, true);
    // 余额校验失败的处理明细（含备份的完整路径）直接弹窗显示，不依赖报错文件
    await js(`statementFixture.controller.commands.changeMode('balance-check');document.getElementById('importFileBtn').click();`); await tick();
    await js(`statementFixture.next.checkRun={status:'error',errorCode:'BALANCE_SEED_FILE_UNSAFE',message:'上一次补入余额时中断',
      detailLines:['余额种子文件：/余额/Bank 6222.json','补入前的备份：/余额/Bank 6222.json.补入前备份'],errorReportReady:true};
      document.getElementById('exportDetailBtn').click();`); await tick();
    assert.equal(await js('statementFixture.alerts.at(-1)'), '上一次补入余额时中断\n余额种子文件：/余额/Bank 6222.json\n补入前的备份：/余额/Bank 6222.json.补入前备份');
    assert.deepEqual(await js('statementFixture.errors'), []);
  });
  await test('导入分流真实大账号选择窗口，手工余额提示按原结果进入', async () => {
    await setup();
    await js(`statementFixture.next.import={status:'select-big-account',contextId:'fixture-selection',templateId:21,templateName:'测试模板',rows:[{index:0,fileIndex:0,fileName:'fixture.xlsx',sourceRowNumber:1}],expandedBigAccountOptions:[{merchantId:'FIXTURE',currency:'USD'}]};statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js(`!!document.querySelector('.big-account-selection-card')`), true);
    await js(`statementFixture.host.dispose();`);
    // v3.2.19：重复账单过滤发现重复 → 打开真实的重复账单提醒
    await setup();
    await js(`statementFixture.next.import={status:'duplicate-review',contextId:'fixture-review',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
      groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]};
      statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), true);
    assert.match(await js(`statementFixture.top().textContent`), /重复账单提醒[\s\S]*fixture.xlsx[\s\S]*FIXTURE（USD）/);
    await js(`statementFixture.host.dispose();`);
    await setup();
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'需要上一账单余额',manualBalancePromptReady:true,manualBalancePrompt:{merchantId:'FIXTURE',currency:'USD',targetBillDate:'2026-08-01'},detailReady:false,balanceReady:false};statementFixture.controller.commands.importFile();`); await tick();
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.match(await js(`statementFixture.top().textContent`), /FIXTURE/);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
    await js(`statementFixture.host.dispose();`);
    await setup();
    // v3.2.16 D7：已有上一账单日余额但首日对不上，状态框标题与补录弹窗写明是“核对”，不是缺余额。
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'上一账单日余额与账单对不上，请核对后重新补录',manualBalancePromptReady:true,
      manualBalancePrompt:{merchantId:'SEED',currency:'VND',targetBillDate:'2026-10-01',queueIndex:1,queueTotal:1,
        seedMismatch:{seedDate:'2026-09-30',seedBalance:0,seedGenerationMethod:'人工录入',anchorBalance:0,billDate:'2026-10-01',
          creditAmount:0,debitAmount:201500,expectedBalance:-201500,statementBalances:[800000,798500]}},detailReady:true,balanceReady:false};
      statementFixture.controller.commands.importFile();`); await tick();
    assert.equal(await js(`statementFixture.feedback.at(-1).options.manualBalancePromptTitle`), '点击核对上一账单日余额');
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.deepEqual(await js(`({warning:Boolean(statementFixture.top()?.querySelector('.manual-balance-seed-mismatch')),
      date:statementFixture.top()?.querySelector('.manual-balance-date-input')?.value})`), {warning:true,date:'2026-09-30'});
    await js(`statementFixture.host.dispose();`);
    await setup();
    // 账单日期断档：导入后直接弹确认；关闭后状态框可重新打开同一确认。
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'账单日期不连续（1 处），请确认是否补录断档前一日的期末余额',manualBalancePromptReady:true,
      manualBalancePrompt:{reason:'gap',merchantId:'GAP',currency:'USD',anchorDate:'2026-08-01',targetBillDate:'2026-08-04',missingFrom:'2026-08-02',missingTo:'2026-08-03',suggestedSeedDate:'2026-08-03',gapKey:'G1',
        gaps:[{key:'G1',merchantId:'GAP',currency:'USD',anchorDate:'2026-08-01',targetBillDate:'2026-08-04',missingFrom:'2026-08-02',missingTo:'2026-08-03'}]},detailReady:true,balanceReady:false};
      statementFixture.controller.commands.importFile();`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-gap-card'))`), true);
    assert.equal(await js(`statementFixture.feedback.at(-1).options.manualBalancePromptTitle`), '点击处理账单日期断档');
    await js(`statementFixture.top().querySelector('.icon-close').click()`); await tick();
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-gap-card'))`), true);
    // 导出明细不处理余额：断档提示仍留在状态框，可再次打开。
    await js(`statementFixture.top().querySelector('.icon-close').click()`); await tick();
    // v3.2.18：导出明细只导出当前批次，直接另存（不弹范围选择）。
    await js(`statementFixture.next.detail={status:'success',message:'当前批次明细已导出'};statementFixture.controller.commands.exportDetail()`); await tick();
    assert.deepEqual(await js(`statementFixture.calls.filter(call=>call.name==='detail').map(call=>call.args)`), [['current']]);
    assert.equal(await js(`Boolean(document.querySelector('.export-scope-card'))`), false);
    assert.equal(await js('statementFixture.text()'), '当前批次明细已导出');
    assert.equal(await js(`statementFixture.feedback.at(-1).options.manualBalancePromptTitle`), '点击处理账单日期断档');
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-gap-card'))`), true);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
    await js(`statementFixture.host.dispose();`);
    await setup();
    // v3.2.16 余额校验不一致：导入后直接弹确认；关闭后状态框可重新打开同一确认。
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'账单余额校验不一致（1 处），请核查或确认按账单余额生成',manualBalancePromptReady:true,
      manualBalancePrompt:{reason:'mismatch',merchantId:'MIS',currency:'USD',targetBillDate:'2026-08-04',
        mismatches:[{key:'X1',merchantId:'MIS',currency:'USD',billDate:'2026-08-04',anchorDate:'2026-08-03',anchorSource:'statement',anchorBalance:100,
          creditAmount:10,debitAmount:0,expectedBalance:110,statementBalance:120,difference:10,missingFrom:'',missingTo:''}]},detailReady:true,balanceReady:false};
      statementFixture.controller.commands.importFile();`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-mismatch-card'))`), true);
    assert.equal(await js(`statementFixture.feedback.at(-1).options.manualBalancePromptTitle`), '点击处理余额校验不一致');
    await js(`statementFixture.top().querySelector('.icon-close').click()`); await tick();
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-mismatch-card'))`), true);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
    await js(`statementFixture.host.dispose();`);
    await setup();
    // v3.2.16 人工补录替换：导入后直接弹确认；关闭后状态框可重新打开同一确认。
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'人工补录的期末余额与本次余额不一致（1 处），请核查或确认替换',manualBalancePromptReady:true,
      manualBalancePrompt:{reason:'seed-replace',merchantId:'REP',currency:'USD',targetBillDate:'2026-08-04',
        replacements:[{key:'R1',merchantId:'REP',currency:'USD',billDate:'2026-08-04',balanceSource:'statement',manualBalance:500,balance:120,difference:-380,adjustment:0,writtenBalance:120}]},
      detailReady:true,balanceReady:false};
      statementFixture.controller.commands.importFile();`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-seed-replace-card'))`), true);
    assert.equal(await js(`statementFixture.feedback.at(-1).options.manualBalancePromptTitle`), '点击处理人工补录余额替换');
    await js(`statementFixture.top().querySelector('.icon-close').click()`); await tick();
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-seed-replace-card'))`), true);
    await js(`statementFixture.host.dispose();`);
    await setup();
    // v3.2.38 当天余额由别的账单算出：导入后直接弹确认；关闭后状态框可重新打开；【导出余额】选全部批次后仍待确认时同样弹出。
    await js(`statementFixture.pendingSource=statementFixture.next.import={status:'manual-balance-required',message:'当天已有余额，这次的账单可能没有包含当天的全部交易（1 处），请返回重选或确认覆盖',manualBalancePromptReady:true,
      manualBalancePrompt:{reason:'source',merchantId:'SRC',currency:'USD',targetBillDate:'2026-12-01',
        sourceConflicts:[{key:'S1',merchantId:'SRC',currency:'USD',billDate:'2026-12-01',detail:'已有余额 13,000.00（来自 上午.csv），本次余额 9,500.00（来自 下午.csv）'}]},
      detailReady:true,balanceReady:false};
      statementFixture.controller.commands.importFile();`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-source-card'))`), true);
    assert.equal(await js(`statementFixture.feedback.at(-1).options.manualBalancePromptTitle`), '点击处理当天余额覆盖');
    await js(`statementFixture.top().querySelector('.icon-close').click()`); await tick();
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-source-card'))`), true);
    await js(`statementFixture.top().querySelector('[data-action="review"]').click()`); await tick();
    await js(`statementFixture.next.balance={status:'select-export-scope'};statementFixture.controller.commands.exportBalance()`); await tick();
    await js(`statementFixture.next.balance=statementFixture.pendingSource;statementFixture.top().querySelector('[data-scope="all"]').click()`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-source-card'))`), true);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
    await js(`statementFixture.host.dispose();`);
  });
  // v3.2.38（Codex 审查 P1）：当天余额等待确认时，已导入过几批的仍可点【导出余额】选所有批次；选当前批次没有可导出的，确认入口不丢
  await test('当天余额等待确认：已有几批时【导出余额】可点，选当前批次后仍能从状态框确认，选所有批次照常导出', async () => {
    const pendingSource = (allBalanceReady) => `{status:'manual-balance-required',message:'当天已有余额，这次的账单可能没有包含当天的全部交易（1 处），请返回重选或确认覆盖',manualBalancePromptReady:true,
      manualBalancePrompt:{reason:'source',merchantId:'SRC',currency:'USD',targetBillDate:'2026-12-01',
        sourceConflicts:[{key:'S1',merchantId:'SRC',currency:'USD',billDate:'2026-12-01',detail:'已有余额 13,000.00（来自 上午.csv），本次余额 9,500.00（来自 下午.csv）'}]},
      detailReady:true,balanceReady:false,allBalanceReady:${allBalanceReady}}`;
    const importPending = async (allBalanceReady) => {
      await js(`statementFixture.next.import=${pendingSource(allBalanceReady)};document.getElementById('importFileBtn').click();`); await tick();
      return js(`({card:Boolean(statementFixture.top()?.querySelector('.balance-source-card')),detail:document.getElementById('exportDetailBtn').disabled,balance:document.getElementById('exportBalanceBtn').disabled})`);
    };
    const chooseScope = async (scope, result) => {
      await js(`statementFixture.next.balance={status:'select-export-scope'};document.getElementById('exportBalanceBtn').click();`); await tick();
      await js(`statementFixture.next.balance=${result};statementFixture.top().querySelector('[data-scope="${scope}"]').click()`); await tick();
    };
    await setup();
    assert.deepEqual(await importPending(false), { card: true, detail: false, balance: true }, '只导入过一批：没有别的批次可以一起算');
    await js(`statementFixture.top().querySelector('[data-action="review"]').click()`); await tick();
    assert.deepEqual(await importPending(true), { card: true, detail: false, balance: false });
    await js(`statementFixture.top().querySelector('.icon-close').click()`); await tick();

    await chooseScope('current', `{status:'error',message:'暂无可导出的余额账单',errorCode:'EXPORT_EMPTY'}`);
    assert.deepEqual(await js(`({count:statementFixture.root.childElementCount,text:statementFixture.text(),ready:statementFixture.feedback.at(-1).options.manualBalancePromptReady})`),
      { count: 0, text: '暂无可导出的余额账单', ready: true });
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.balance-source-card'))`), true, '状态框仍可打开确认');
    await js(`statementFixture.top().querySelector('[data-action="review"]').click()`); await tick();

    await chooseScope('all', `{status:'success',message:'余额已导出'}`);
    assert.deepEqual(await js(`({text:statementFixture.text(),scopes:statementFixture.calls.filter(call=>call.name==='balance').map(call=>call.args[0]??null),alerts:statementFixture.alerts})`),
      { text: '余额已导出', scopes: [null, 'current', null, 'all'], alerts: [] });
    await js(`statementFixture.host.dispose();`);
  });
  await test('导出余额范围公共工厂准确传 current/all；导出明细固定 current 不弹范围；错误报告成功后仍可再次导出', async () => {
    await setup(); await js(`statementFixture.controller.commands.importFile()`);
    await js(`statementFixture.next.balance={status:'select-export-scope'};statementFixture.controller.commands.exportBalance()`); await tick();
    assert.deepEqual(await js(`Array.from(statementFixture.top().querySelectorAll('.dialog-actions [data-scope]')).map(button=>[button.dataset.scope,button.textContent])`),
      [['current','导出当前批次文件的余额'],['all','导出所有批次文件的余额']]);
    await js(`statementFixture.top().querySelector('[data-scope="all"]').click()`); await tick();
    assert.deepEqual(await js(`statementFixture.calls.filter(call=>call.name==='balance').map(call=>call.args[0]??null)`), [null,'all']);
    assert.equal(await js('statementFixture.text()'), '余额已导出');
    await js(`statementFixture.controller.commands.exportDetail()`); await tick();
    assert.deepEqual(await js(`statementFixture.calls.filter(call=>call.name==='detail').map(call=>call.args[0])`), ['current']);
    assert.equal(await js(`statementFixture.root.childElementCount`), 0);
    assert.equal(await js('statementFixture.text()'), '明细已导出');
    await js(`statementFixture.next.import={status:'error',message:'测试错误',errorReportReady:true};statementFixture.controller.commands.importFile()`);
    await js(`statementFixture.controller.commands.exportError();`); await tick();
    await js(`statementFixture.controller.commands.exportError();`); await tick();
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 2);
  });
  // v3.2.16：「原始账单仅有币种无账户号」币种未维护大账号时整批阻断，弹窗列出文件、币种和行号（spec D1）
  await test('导入因币种未维护大账号被阻断时，弹窗列出明细并禁用导出', async () => {
    await setup();
    await js(`statementFixture.next.import={status:'error',message:'有 2 行明细的币种为空或未在【映射管理】中维护大账号',errorCode:'CURRENCY_BIG_ACCOUNT_UNMAPPED',
      detailLines:['模板「SCB-GB」文件「a.xlsx」币种「GBP」：第 3 行','模板「SCB-GB」文件「a.xlsx」币种「（空）」：第 5 行'],errorReportReady:true};
      statementFixture.controller.commands.importFile()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [
      '有 2 行明细的币种为空或未在【映射管理】中维护大账号\n模板「SCB-GB」文件「a.xlsx」币种「GBP」：第 3 行\n模板「SCB-GB」文件「a.xlsx」币种「（空）」：第 5 行'
    ]);
    assert.equal(await js(`document.getElementById('exportDetailBtn').disabled&&document.getElementById('exportBalanceBtn').disabled`), true);
    await js(`statementFixture.next.import={status:'error',message:'测试错误',errorCode:'FILE_READ',detailLines:['不弹窗'],errorReportReady:true};statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 1);
  });
  // v3.2.21：渠道同一账户命中余额方式不同的子模板时整批阻断：导入、未开始的拒绝（完成大账号选择时发现）与「导出全部」都逐账户列出
  await test('渠道同一账户命中不同余额方式时，导入、未开始的拒绝与导出都列出逐账户明细', async () => {
    await setup();
    const message = '渠道「SCB-GB」下同一账户命中了余额方式不同的子模板，无法生成余额，请在映射关系管理中统一这些子模板的余额方式后整批重新导入';
    const lines = ['账户 M201（USD）：STANCHART-UK（取账单余额列）、SCB-GB（通过发生额计算）'];
    const result = (extra) => JSON.stringify({ status: 'error', message, errorCode: 'CHANNEL_BALANCE_MODE_MISMATCH', detailLines: lines, errorReportReady: false, ...extra });
    await js(`statementFixture.next.import=${result({})};statementFixture.controller.commands.importFile()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [`${message}\n${lines[0]}`]);
    await js(`statementFixture.next.import=${result({ preservesSession: true })};statementFixture.controller.commands.importFile()`); await tick();
    assert.match(await js('statementFixture.top().textContent'), /账户 M201（USD）：STANCHART-UK（取账单余额列）/);
    await js(`statementFixture.host.closeTop();`); await tick();
    await js(`statementFixture.next.balance=${result({})};statementFixture.controller.commands.exportBalance()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts.slice(1)'), [`${message}\n${lines[0]}`]);
    // 出余额的子模板有交易缺账单日期或 MerchantId：同样逐行列出
    const missing = { status: 'error', errorCode: 'CHANNEL_BALANCE_ROWS_INCOMPLETE', message: '渠道「SCB-GB」出余额的子模板有交易缺少账单日期或 MerchantId', detailLines: ['文件「b.xlsx」（子模板「STANCHART-UK」）第2行：缺少 MerchantId（账单日期：2026-09-01）'], errorReportReady: false };
    await js(`statementFixture.next.balance=${JSON.stringify(missing)};statementFixture.controller.commands.exportBalance()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts.slice(2)'), [`${missing.message}\n${missing.detailLines[0]}`]);
    // 离开账单页期间导入失败返回：回到本页时仍弹窗列出明细
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();`); await tick();
    await js(`statementFixture.pending.resolve(${JSON.stringify({ ...missing, errorReportReady: true })});`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 3, '离页期间不弹窗');
    await js(`statementFixture.controller.enter();`); await tick();
    assert.deepEqual(await js('statementFixture.alerts.slice(3)'), [`${missing.message}\n${missing.detailLines[0]}`]);
  });

  // v3.2.21：交易行全部因「跨 Sheet 回填」未配上、在导入预检即返回（没有报错文件）时，弹窗逐行列出跳过原因
  await test('导入预检因没有交易数据返回且带回填跳过明细时，弹窗逐行列出；已生成报错文件时不弹窗', async () => {
    await setup();
    await js(`statementFixture.next.import={status:'error',message:'导入文件中没有账号存在交易数据（「跨 Sheet 回填」跳过了1行，请点击状态框查看逐行原因）',
      errorCode:'NO_TRANSACTION_DATA',detailLines:['以下行命中「跨 Sheet 回填」的待回填行条件但未能回填，已跳过，未写入导出的明细账单：','「a.xlsx」第4行，Desc="Trade - $9"，原因：来源 Sheet 中没有可配对的行'],errorReportReady:false};
      statementFixture.controller.commands.importFile()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [
      '导入文件中没有账号存在交易数据（「跨 Sheet 回填」跳过了1行，请点击状态框查看逐行原因）\n以下行命中「跨 Sheet 回填」的待回填行条件但未能回填，已跳过，未写入导出的明细账单：\n「a.xlsx」第4行，Desc="Trade - $9"，原因：来源 Sheet 中没有可配对的行'
    ]);
    assert.equal(await js(`document.getElementById('exportDetailBtn').disabled`), true);
    // 状态框可点击，再次查看逐行原因（不导出报错文件）
    assert.equal(await js(`statementFixture.feedback.at(-1).options.detailAlertReady`), true);
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 2);
    assert.equal(await js('statementFixture.alerts[1]===statementFixture.alerts[0]'), true);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
    await js(`statementFixture.next.import={status:'error',message:'导入文件中没有账号存在交易数据（「跨 Sheet 回填」跳过了1行，请点击状态框导出报错文件核对）',errorCode:'NO_TRANSACTION_DATA',detailLines:['x'],errorReportReady:true};statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 2);
  });
  await test('离页期间导入预检返回带回填跳过明细的失败：不弹窗，回到页面后点击状态框查看逐行原因', async () => {
    await setup();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();`);
    await js(`statementFixture.pending.resolve({status:'error',message:'导入文件中没有账号存在交易数据（「跨 Sheet 回填」跳过了1行，请点击状态框查看逐行原因）',
      errorCode:'NO_TRANSACTION_DATA',detailLines:['「a.xlsx」第4行，原因：来源 Sheet 中没有可配对的行'],errorReportReady:false});`); await tick();
    await js(`statementFixture.controller.enter();`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 0);
    assert.match(await js('statementFixture.text()'), /请点击状态框查看逐行原因/);
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [
      '导入文件中没有账号存在交易数据（「跨 Sheet 回填」跳过了1行，请点击状态框查看逐行原因）\n「a.xlsx」第4行，原因：来源 Sheet 中没有可配对的行'
    ]);
  });
  // v3.2.26「单一日期文件过滤原始账单」：去掉的明细当场弹窗逐条列出；没有报错文件时点状态框可再看
  await test('导入去掉旧日期明细：弹窗逐条列出，点状态框再看一次；有报错文件时状态框仍导出报错文件；离页期间返回的回到页面时弹出', async () => {
    await setup();
    const lines = "['a.xlsx 第 2 行，账户：A1（USD），日期：2026-12-01，收入 10','a.xlsx 第 3 行，账户：A1（USD），日期：2026-12-01，收入 5']";
    const success = `{status:'success',message:'明细账单可导出；已去除旧日期明细 2 行',detailReady:true,balanceReady:true,singleDateDroppedRowCount:2,singleDateDroppedLines:${lines}}`;
    const text = '以下旧日期明细所在日期的账单已经做过，已去除，请核对：\na.xlsx 第 2 行，账户：A1（USD），日期：2026-12-01，收入 10\na.xlsx 第 3 行，账户：A1（USD），日期：2026-12-01，收入 5';
    await js(`statementFixture.next.import=${success};statementFixture.controller.commands.importFile()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [text]);
    assert.equal(await js(`statementFixture.feedback.at(-1).options.detailAlertReady`), true);
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [text, text]);
    await js(`statementFixture.next.import={...${success},status:'warning',errorReportReady:true};statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 3);
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.deepEqual(await js(`[statementFixture.alerts.length,statementFixture.calls.filter(call=>call.name==='error').length]`), [3, 1]);
    await js(`statementFixture.next.import={status:'success',message:'明细账单可导出',detailReady:true,balanceReady:true};statementFixture.controller.commands.importFile()`); await tick();
    assert.deepEqual(await js(`[statementFixture.alerts.length,statementFixture.feedback.at(-1).options.detailAlertReady]`), [3, false]);

    await setup();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();`);
    await js(`statementFixture.pending.resolve(${success});`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 0);
    await js(`statementFixture.controller.enter();`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [text]);
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [text, text]);

    // 有报错文件、或在等补录余额：点状态框看不到清单，回到页面时必须弹出
    for (const extra of [`status:'warning',errorReportReady:true`, `status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:{}`]) {
      await setup();
      await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
        statementFixture.controller.commands.importFile();statementFixture.controller.leave();`);
      await js(`statementFixture.pending.resolve({...${success},${extra}});`); await tick();
      await js(`statementFixture.controller.enter();`); await tick();
      assert.deepEqual(await js('statementFixture.alerts'), [text], extra);
    }
  });
  // v3.2.35「存在Pending账单」：逐笔处理结果当场弹窗；与去掉的旧日期明细各弹一次；点状态框可再看
  await test('导入处理了 Pending 账单：弹窗逐笔列出，点状态框再看；离页期间返回的回到页面时弹出；被拒绝时列出行号', async () => {
    const lines = "['2026-12-18，账户：A1（USD），识别值：TX1，收入 100，已变为「cancel」，已生成反向明细，计入 2026-12-20']";
    const text = '「存在Pending账单」的处理结果，请核对：\n2026-12-18，账户：A1（USD），识别值：TX1，收入 100，已变为「cancel」，已生成反向明细，计入 2026-12-20';
    const success = `{status:'success',message:'明细账单可导出；Pending账单：已生成反向明细 1 笔',detailReady:true,balanceReady:true,pendingBillLines:${lines}}`;
    await setup();
    await js(`statementFixture.next.import=${success};statementFixture.controller.commands.importFile()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [text]);
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [text, text]);
    await js(`statementFixture.next.import={...${success},singleDateDroppedLines:['a.xlsx 第 2 行']};statementFixture.controller.commands.importFile()`); await tick();
    assert.deepEqual(await js('[statementFixture.alerts.length,statementFixture.alerts.at(-2).includes("a.xlsx 第 2 行"),statementFixture.alerts.at(-1)]'), [4, true, text]);

    await setup();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();`);
    await js(`statementFixture.pending.resolve(${success});`); await tick();
    assert.equal(await js('statementFixture.alerts.length'), 0);
    await js(`statementFixture.controller.enter();`); await tick();
    assert.deepEqual(await js('statementFixture.alerts'), [text]);

    await setup();
    await js(`statementFixture.next.import={status:'error',message:'识别字段重复',errorCode:'PENDING_BILL_ROWS_INVALID',detailLines:['a.xlsx 第 3 行：识别字段为空']};statementFixture.controller.commands.importFile()`); await tick();
    assert.match(await js('statementFixture.alerts.join()'), /第 3 行/);
  });
  await test('导入双击只有一个IPC，离页期间不渲染；重进消费真实在途结果且不新增sessionStatus', async () => {
    await setup();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;document.getElementById('importFileBtn').click();document.getElementById('importFileBtn').click();statementFixture.controller.leave();`);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='import').length`), 1);
    await js(`statementFixture.pending.resolve({status:'success',message:'后台完成',detailReady:true,balanceReady:true});`); await tick();
    assert.notEqual(await js('statementFixture.text()'), '后台完成');
    await js(`statementFixture.controller.enter();`);
    assert.equal(await js('statementFixture.text()'), '后台完成');
    assert.equal(await js(`document.getElementById('exportDetailBtn').disabled`), false);
  });
  await test('离页/重进先发生、导入随后成功时正确恢复按钮；旧feedbackScope不得修改新页', async () => {
    await setup();
    await js(`statementFixture.oldScope=statementFixture.controller.createFeedbackScope();statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();`);
    await js(`statementFixture.pending.resolve({status:'success',message:'重进后完成',detailReady:true,balanceReady:false});`); await tick();
    await js(`statementFixture.oldScope.setStatus('过期窗口错误','error');`);
    assert.equal(await js('statementFixture.text()'), '重进后完成');
    assert.equal(await js(`document.getElementById('exportDetailBtn').disabled`), false);
  });
  // v3.2.22 B113（Codex 第六轮）：装配失败（如记录含无法写入 Excel 的字符）→ 关闭弹窗 → 点击状态框导出报错文件
  await test('月度装配失败后状态框可导出报错文件', async () => {
    await setup(); await openMonthly();
    await js(`statementFixture.next.assemble={status:'error',message:'第 3 行「银行账号」列的值含无法写入 Excel 的字符',detailLines:['第 3 行「银行账号」列'],errorCode:'FILE_READ',errorReportReady:true};statementFixture.top().querySelector('[data-action="done"]').click();`);
    await tick(); await tick();
    assert.match(await js('statementFixture.text()'), /含无法写入 Excel 的字符/);
    await js(`while(statementFixture.host.getTop())statementFixture.host.getTop().dispose();`);
    await js(`statementFixture.controller.commands.exportError();void 0;`); await tick();
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 1);
  });
  // v3.2.22 B113（Codex 第十轮）：同一弹窗内装配失败后改选月份重试得到空结果：状态框不留上一次的报错，不能再导出旧报告
  await test('月度装配失败后重试得到空结果：状态框清掉上一次的报错状态', async () => {
    await setup(); await openMonthly();
    await js(`statementFixture.next.assemble={status:'error',message:'第 3 行「银行账号」列的值含无法写入 Excel 的字符',errorCode:'FILE_READ',errorReportReady:true};statementFixture.top().querySelector('[data-action="done"]').click();`);
    await tick(); await tick();
    await js(`statementFixture.host.getTop().dispose();`);
    await js(`statementFixture.next.assemble={status:'empty',message:'该模板 / 月份范围内无余额数据'};statementFixture.top().querySelector('[data-action="done"]').click();`);
    await tick(); await tick();
    await js(`while(statementFixture.host.getTop())statementFixture.host.getTop().dispose();`);
    assert.equal(await js('statementFixture.text()'), '该模板 / 月份范围内无余额数据');
    await js(`statementFixture.controller.commands.exportError();void 0;`); await tick();
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
  });
  // v3.2.22 B113（Codex 第十一轮）：装配返回业务错误后重试、请求本身被拒绝：状态框同步本次失败，不能再导出上一次的报错文件
  await test('月度装配失败后重试请求被拒绝：状态框清掉上一次的报错状态', async () => {
    await setup(); await openMonthly();
    await js(`statementFixture.next.assemble={status:'error',message:'第 3 行「银行账号」列的值含无法写入 Excel 的字符',errorCode:'FILE_READ',errorReportReady:true};statementFixture.top().querySelector('[data-action="done"]').click();`);
    await tick(); await tick();
    await js(`statementFixture.host.getTop().dispose();`);
    await js(`statementFixture.next.assemble={promise:Promise.reject(new Error('IPC 已断开'))};statementFixture.top().querySelector('[data-action="done"]').click();`);
    await tick(); await tick();
    await js(`while(statementFixture.host.getTop())statementFixture.host.getTop().dispose();`);
    assert.equal(await js('statementFixture.text()'), '装配月度余额账单失败：IPC 已断开');
    await js(`statementFixture.controller.commands.exportError();void 0;`); await tick();
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
  });
  // v3.2.22 B113（Codex 第十三轮）：装配失败后在同一弹窗改回「选择月份」再点完成：本地校验未通过也同步状态框，不能再导出旧报告
  await test('月度装配失败后改成未选月份再点完成：状态框清掉上一次的报错状态', async () => {
    await setup(); await openMonthly();
    await js(`statementFixture.next.assemble={status:'error',message:'第 3 行「银行账号」列的值含无法写入 Excel 的字符',errorCode:'FILE_READ',errorReportReady:true};statementFixture.top().querySelector('[data-action="done"]').click();`);
    await tick(); await tick();
    await js(`statementFixture.host.getTop().dispose();`);
    await js(`statementFixture.top().querySelector('[data-role="month"]').value='';statementFixture.top().querySelector('[data-action="done"]').click();`);
    await tick(); await tick();
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='assemble').length`), 1, '本地校验未通过不发送装配请求');
    await js(`while(statementFixture.host.getTop())statementFixture.host.getTop().dispose();`);
    assert.equal(await js('statementFixture.text()'), '请选择时间');
    await js(`statementFixture.controller.commands.exportError();void 0;`); await tick();
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='error').length`), 0);
  });
  await test('真实月度装配双击只发送一次assemble且busy时不能关闭', async () => {
    await setup(); await openMonthly();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.assemble=statementFixture.pending;const done=statementFixture.top().querySelector('[data-action="done"]');done.click();done.click();`);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='assemble').length`), 1);
    assert.equal(await js(`statementFixture.host.getTop().close().status`), 'blocked');
    await js(`statementFixture.pending.resolve({status:'ready',summary:{count:2}})`); await tick();
  });
  await test('月度装配窗口最终销毁后晚到ready不能关闭新窗口或写旧反馈', async () => {
    await setup(); await openMonthly();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.assemble=statementFixture.pending;statementFixture.top().querySelector('[data-action="done"]').click();statementFixture.host.getTop().dispose();statementFixture.controller.leave();`);
    // handle.dispose 为宿主正式强制收尾；旧请求不能关闭同宿主的新owner弹窗。
    await js(`statementFixture.bridge.openModal(()=>statementFixture.modal('新模块窗口'),{owner:'another-module'});statementFixture.pending.resolve({status:'ready',summary:{count:9}});`); await tick();
    assert.match(await js(`statementFixture.root.textContent`), /新模块窗口/);
    assert.notEqual(await js('statementFixture.text()'), '月度余额账单已生成（共 9 条记录），可点击"导出余额"另存为文件');
  });
  await test('迟到导入等待大账号确认时不复活旧窗口，再次点击继续原 context 且不重复导入', async () => {
    await setup();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'select-big-account',contextId:'late-context',templateId:21,rows:[],expandedBigAccountOptions:[]});`);
    await tick();
    assert.equal(await js(`statementFixture.root.childElementCount`), 0);
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    await js(`statementFixture.controller.commands.importFile()`);
    assert.equal(await js(`!!document.querySelector('.big-account-selection-card')`), true);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='import').length`), 1);
  });
  await test('上一批待补录余额时，迟到的重复账单提醒不丢补录入口；继续时恢复原反馈，取消后仍可点击状态框补录', async () => {
    await setup();
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'需要上一账单余额',manualBalancePromptReady:true,manualBalancePrompt:{merchantId:'FIXTURE',currency:'USD',targetBillDate:'2026-08-01'},detailReady:false,balanceReady:false};statementFixture.controller.commands.importFile();`); await tick();
    await js(`statementFixture.host.closeTop();`); await tick();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'duplicate-review',contextId:'late-review',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
        groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]});`);
    await tick();
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    // 等待确认期间补录入口仍在
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.match(await js(`statementFixture.top().textContent`), /FIXTURE/);
    await js(`statementFixture.host.closeTop();`); await tick();
    // 继续：恢复上一批的反馈，再打开重复账单提醒
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), true);
    assert.equal(await js('statementFixture.text()'), '需要上一账单余额');
    await js(`statementFixture.top().querySelector('[data-action=cancel]').click()`); await tick();
    assert.deepEqual(await js(`statementFixture.calls.filter(call=>call.name==='cancelAccount').map(call=>call.args[0])`), ['late-review']);
    assert.equal(await js('statementFixture.text()'), '需要上一账单余额');
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.match(await js(`statementFixture.top().textContent`), /FIXTURE/);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='import').length`), 2);

    // 等待期间状态框已有新反馈（如完成了补录）：继续时保留新反馈，不回放等待前的旧提示
    await js(`statementFixture.host.closeTop();`); await tick();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'duplicate-review',contextId:'late-review-2',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
        groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]});`);
    await tick();
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    await js(`statementFixture.controller.createFeedbackScope().setStatus('上一账单日余额已补录','success');void 0;`);
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), true);
    assert.equal(await js('statementFixture.text()'), '上一账单日余额已补录');
  });
  await test('重复账单提醒被正在提交的弹窗阻止打开时保留结果：提示等待确认，再点「导入文件」打开原提醒且不重新导入', async () => {
    await setup();
    await js(`{const fx=statementFixture;fx.busy=true;const overlay=fx.modal('提交中的窗口');fx.bridge.registerModal(overlay,{canClose:()=>!fx.busy});
      fx.bridge.openModal(()=>overlay,{owner:'statement-generator'});
      fx.next.import={status:'duplicate-review',contextId:'blocked-review',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
        groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]};
      fx.controller.commands.importFile();}void 0;`); await tick();
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), false);
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    assert.deepEqual(await js(`statementFixture.calls.filter(call=>call.name==='cancelAccount').length`), 0, '不释放主进程上下文');
    await js(`statementFixture.busy=false;statementFixture.host.closeTop();`); await tick();
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), true);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='import').length`), 1);
  });
  await test('待继续的导入确认与导出选择分别保存：离页期间的导出选择不覆盖待确认的重复账单提醒', async () => {
    await setup();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'duplicate-review',contextId:'kept-review',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
        groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]});`);
    await tick();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.balance=statementFixture.pending;
      statementFixture.controller.commands.exportBalance();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'select-export-scope'});`);
    await tick();
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), true);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='import').length`), 1, '不重新导入');
  });
  await test('未开始导入的拒绝（只覆盖跨文件去重的一端）：只弹提示，不改状态框与导出按钮，上一批补录入口仍可用', async () => {
    await setup();
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'需要上一账单余额',manualBalancePromptReady:true,manualBalancePrompt:{merchantId:'FIXTURE',currency:'USD',targetBillDate:'2026-08-01'},detailReady:true,balanceReady:false};statementFixture.controller.commands.importFile();`); await tick();
    await js(`statementFixture.host.closeTop();`); await tick();
    const before = await js(`({text:statementFixture.text(),detail:document.getElementById('exportDetailBtn').disabled})`);
    await js(`statementFixture.next.import={status:'error',message:'上次导入时「a.xlsx」、「b.xlsx」之间去除过重复账单，只覆盖其中一部分会让交易丢失或重复入账，请把「a.xlsx」、「b.xlsx」一起重新导入',errorCode:'DUPLICATE_KEEPER_REPLACEMENT',preservesSession:true,errorReportReady:false};
      statementFixture.controller.commands.importFile();`); await tick();
    assert.match(await js('statementFixture.top().textContent'), /只覆盖其中一部分会让交易丢失或重复入账/);
    assert.deepEqual(await js(`({text:statementFixture.text(),detail:document.getElementById('exportDetailBtn').disabled})`), before);
    await js(`statementFixture.host.closeTop();`); await tick();
    await js(`document.getElementById('statusBox').click()`); await tick();
    assert.match(await js(`statementFixture.top().textContent`), /FIXTURE/);
  });
  await test('未开始导入的拒绝在弹窗宿主忙时保留：提示点击「导入文件」查看原因，再点时弹出原提示且不重新导入', async () => {
    await setup();
    await js(`statementFixture.controller.createFeedbackScope().setStatus('上一批已生成','success');void 0;`);
    await js(`{const fx=statementFixture;fx.busy=true;const overlay=fx.modal('提交中的窗口');fx.bridge.registerModal(overlay,{canClose:()=>!fx.busy});
      fx.bridge.openModal(()=>overlay,{owner:'statement-generator'});
      fx.next.import={status:'error',message:'请把「a.xlsx」、「b.xlsx」一起重新导入',errorCode:'DUPLICATE_KEEPER_REPLACEMENT',preservesSession:true,errorReportReady:false};
      fx.controller.commands.importFile();}void 0;`); await tick();
    assert.doesNotMatch(await js(`statementFixture.root.textContent`), /一起重新导入/);
    assert.match(await js('statementFixture.text()'), /本次导入未开始，请点击“导入文件”查看原因/);
    await js(`statementFixture.busy=false;statementFixture.host.closeTop();`); await tick();
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.match(await js('statementFixture.top().textContent'), /一起重新导入/);
    assert.equal(await js('statementFixture.text()'), '上一批已生成', '恢复原反馈');
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='import').length`), 1, '不重新导入');
  });
  await test('离页期间返回的未开始导入拒绝：状态框只显示不含文件名的提示（状态框写入日志），再点「导入文件」弹出原提示且不重新导入', async () => {
    await setup();
    await js(`statementFixture.controller.createFeedbackScope().setStatus('上一批已生成','success');void 0;`);
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'error',message:'请把「a-6222.xlsx」、「b-6222.xlsx」一起重新导入',errorCode:'DUPLICATE_KEEPER_REPLACEMENT',preservesSession:true,errorReportReady:false});`);
    await tick();
    assert.match(await js('statementFixture.text()'), /本次导入未开始，请点击“导入文件”查看原因/);
    assert.equal(await js(`statementFixture.feedback.some(item=>/6222/.test(item.message))`), false, '状态框（会写入日志）不含文件名');
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.match(await js('statementFixture.top().textContent'), /a-6222\.xlsx/);
    assert.equal(await js('statementFixture.text()'), '上一批已生成');
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='import').length`), 1, '不重新导入');
  });
  await test('两项等待操作先后继续：仍有效的等待提示保留，最后恢复的是等待前的原反馈，不回放已失效的导入提示', async () => {
    await setup();
    await js(`statementFixture.controller.createFeedbackScope().setStatus('上一批已生成','success');void 0;`);
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'duplicate-review',contextId:'two-review',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
        groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]});`);
    await tick();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.balance=statementFixture.pending;
      statementFixture.controller.commands.exportBalance();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'select-export-scope'});`);
    await tick();
    assert.match(await js('statementFixture.text()'), /导出等待选择/);
    // 继续并取消导入：导出仍在等待，保留导出的等待提示
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    await js(`statementFixture.top().querySelector('[data-action=cancel]').click()`); await tick();
    assert.match(await js('statementFixture.text()'), /导出等待选择/);
    // 继续导出：恢复等待前的原反馈（不是「导入等待确认」）
    await js(`statementFixture.controller.commands.exportBalance()`); await tick();
    assert.equal(await js('statementFixture.text()'), '上一批已生成');
  });
  await test('两项等待操作先继续较晚的一项：状态框换成另一项仍有效的等待提示，最后才恢复原反馈', async () => {
    await setup();
    await js(`statementFixture.controller.createFeedbackScope().setStatus('上一批已生成','success');void 0;`);
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'duplicate-review',contextId:'order-review',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
        groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]});`);
    await tick();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.balance=statementFixture.pending;
      statementFixture.controller.commands.exportBalance();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'select-export-scope'});`);
    await tick();
    // 先继续导出并关闭选择：导入仍在等待，状态框显示导入的等待提示
    await js(`statementFixture.controller.commands.exportBalance()`); await tick();
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    await js(`statementFixture.host.closeTop();`); await tick();
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    // 再继续导入：没有其他待办，恢复原反馈
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js('statementFixture.text()'), '上一批已生成');
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), true);
  });
  await test('两项等待之间已有新反馈（如完成了补录）：先继续较晚的一项后，剩余一项继续时恢复的是新反馈，不回放已完成的补录提示', async () => {
    await setup();
    await js(`statementFixture.next.import={status:'manual-balance-required',message:'需要上一账单余额',manualBalancePromptReady:true,manualBalancePrompt:{merchantId:'FIXTURE',currency:'USD',targetBillDate:'2026-08-01'},detailReady:false,balanceReady:false};statementFixture.controller.commands.importFile();`); await tick();
    await js(`statementFixture.host.closeTop();`); await tick();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.import=statementFixture.pending;
      statementFixture.controller.commands.importFile();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'duplicate-review',contextId:'stale-review',reviewKind:'file-import',totalGroups:1,droppedRowCount:1,truncated:false,
        groups:[{seq:1,accountLabel:'FIXTURE（USD）',billDate:'2026-08-01',rows:[{fileName:'fixture.xlsx',sourceRowNumber:2,kept:true},{fileName:'fixture.xlsx',sourceRowNumber:3,kept:false}]}]});`);
    await tick();
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    // 等待期间完成了上一批的补录
    await js(`statementFixture.controller.createFeedbackScope().setStatus('上一账单日余额已补录','success');void 0;`);
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.balance=statementFixture.pending;
      statementFixture.controller.commands.exportBalance();statementFixture.controller.leave();statementFixture.controller.enter();
      statementFixture.pending.resolve({status:'select-export-scope'});`);
    await tick();
    assert.match(await js('statementFixture.text()'), /导出等待选择/);
    await js(`statementFixture.controller.commands.exportBalance()`); await tick();
    assert.match(await js('statementFixture.text()'), /导入等待确认/);
    await js(`statementFixture.host.closeTop();`); await tick();
    await js(`statementFixture.controller.commands.importFile()`); await tick();
    assert.equal(await js('statementFixture.text()'), '上一账单日余额已补录');
    assert.equal(await js(`!!document.querySelector('.duplicate-rows-review-card')`), true);
  });
  await test('导出范围忙碌时拒绝双击及关闭，最终销毁后的旧回应不接管新窗口', async () => {
    await setup();
    await js(`statementFixture.next.balance={status:'select-export-scope'};statementFixture.controller.commands.exportBalance()`);
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.balance=statementFixture.pending;
      statementFixture.top().querySelector('[data-scope="all"]').click();statementFixture.top().querySelector('[data-scope="current"]').click();`);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='balance').length`), 2);
    assert.equal(await js(`statementFixture.host.getTop().close().status`), 'blocked');
    // 右上角 × 同样被导出中的 canClose 拦截
    await js(`statementFixture.top().querySelector('.export-scope-close').click()`);
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.export-scope-card'))`), true);
    await js(`statementFixture.host.getTop().dispose();statementFixture.bridge.openModal(()=>statementFixture.modal('保留新窗口'),{owner:'new'});
      statementFixture.pending.resolve({status:'select-export-scope'});`);
    await tick();
    assert.match(await js(`statementFixture.root.textContent`), /保留新窗口/);
  });
  // v3.2.18：导出余额范围弹窗右上角 ×：空闲时关闭不导出、不改状态栏；导出中不能关闭，结束后按结果关闭。
  await test('导出余额范围弹窗 × 关闭：空闲关闭不导出，导出进行中不能关闭', async () => {
    await setup(); await js(`statementFixture.controller.commands.importFile()`); await tick();
    const before = await js('statementFixture.text()');
    await js(`statementFixture.next.balance={status:'select-export-scope'};statementFixture.controller.commands.exportBalance()`); await tick();
    assert.deepEqual(await js(`{const close=statementFixture.top().querySelector('.export-scope-close');[close.title,close.getAttribute('aria-label'),close.textContent];}`), ['关闭','关闭','×']);
    assert.equal(await js(`document.activeElement?.dataset.scope`), 'current');
    await js(`statementFixture.top().querySelector('.export-scope-close').click()`); await tick();
    assert.equal(await js(`statementFixture.root.childElementCount`), 0);
    assert.equal(await js(`statementFixture.calls.filter(call=>call.name==='balance').length`), 1);
    assert.equal(await js('statementFixture.text()'), before);
    await js(`statementFixture.next.balance={status:'select-export-scope'};statementFixture.controller.commands.exportBalance()`); await tick();
    await js(`statementFixture.pending=statementFixture.defer();statementFixture.next.balance=statementFixture.pending;statementFixture.top().querySelector('[data-scope="current"]').click();
      statementFixture.top().querySelector('.export-scope-close').click();`); await tick();
    assert.equal(await js(`Boolean(statementFixture.top()?.querySelector('.export-scope-card'))`), true);
    await js(`statementFixture.pending.resolve({status:'success',message:'当前批次余额已导出'})`); await tick();
    assert.equal(await js(`statementFixture.root.childElementCount`), 0);
    assert.equal(await js('statementFixture.text()'), '当前批次余额已导出');
    assert.deepEqual(await js(`statementFixture.calls.filter(call=>call.name==='balance').map(call=>call.args[0]??null)`), [null,null,'current']);
  });
  // v3.2.18：范围弹窗版式（生产样式）：提示文字与图标中线对齐；两个按钮同行居中、按文字收紧，当前批次在左；× 在右上角。
  for (const theme of ['light', 'dark']) await test(`导出余额范围弹窗版式（${theme}）`, async () => {
    await setup({ width: 1080, height: 760, theme });
    await js(`statementFixture.next.balance={status:'select-export-scope'};statementFixture.controller.commands.exportBalance()`); await tick();
    await layout.settle();
    const metrics = await js(`(() => {
      const card=document.querySelector('.export-scope-card'), rect=element=>element.getBoundingClientRect();
      const icon=rect(card.querySelector('.alert-icon')), message=rect(card.querySelector('.alert-message'));
      const footer=rect(card.querySelector('.dialog-actions')), close=rect(card.querySelector('.export-scope-close')), box=rect(card);
      const [current,all]=['current','all'].map(scope=>rect(card.querySelector('[data-scope="'+scope+'"]')));
      const lineHeight=parseFloat(getComputedStyle(card.querySelector('[data-scope="current"]')).lineHeight)||20;
      return { iconCenter: icon.top+icon.height/2, messageCenter: message.top+message.height/2,
        sameRow: Math.abs(current.top-all.top), currentLeft: current.left<all.left,
        pairOffset: Math.abs((current.left+all.right)/2-(footer.left+footer.width/2)),
        narrow: current.width<footer.width/2 && all.width<footer.width/2,
        singleLine: current.height<=lineHeight*2 && all.height<=lineHeight*2,
        closeInset: [box.right-close.right, close.top-box.top], closeAboveMessage: close.bottom<=message.top+message.height };
    })()`);
    assert.ok(Math.abs(metrics.iconCenter - metrics.messageCenter) <= 1, JSON.stringify(metrics));
    assert.ok(metrics.sameRow <= 1 && metrics.currentLeft && metrics.pairOffset <= 1, JSON.stringify(metrics));
    assert.ok(metrics.narrow && metrics.singleLine, JSON.stringify(metrics));
    assert.ok(metrics.closeInset.every(value => value >= 0 && value <= 16), JSON.stringify(metrics));
    await layout.evidence(`export-scope-balance-${theme}`, metrics);
  });
};
