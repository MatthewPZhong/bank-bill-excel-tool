'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// v3.2.28：主进程 ADVANCED_MAPPING_FIELDS 的实际取值（只解析源码，不启动主进程），用于「个性化映射设置」排序用例
function readMainAdvancedMappingFields() {
  const source = fs.readFileSync(path.resolve(__dirname, '../../..', 'src/main.js'), 'utf8');
  const constants = new Map();
  let elements = null;
  for (const node of acorn.parse(source, { ecmaVersion: 'latest' }).body) {
    if (node.type !== 'VariableDeclaration') continue;
    for (const declaration of node.declarations) {
      if (declaration.id.type !== 'Identifier' || !declaration.init) continue;
      if (declaration.init.type === 'Literal' && typeof declaration.init.value === 'string') constants.set(declaration.id.name, declaration.init.value);
      if (declaration.id.name === 'ADVANCED_MAPPING_FIELDS') elements = declaration.init.elements;
    }
  }
  if (!elements) throw new Error('main.js 中找不到 ADVANCED_MAPPING_FIELDS');
  return elements.map((element) => {
    if (element.type === 'Literal') return element.value;
    if (!constants.has(element.name)) throw new Error(`main.js 中找不到常量 ${element.name}`);
    return constants.get(element.name);
  });
}

// 真实配置工厂/宿主/桥接，API 仅用可控 Promise，不读写真实账户或配置。
module.exports = async ({ js, load, reset, assert, test, layout }) => {
  const tipsCheck = require('../tips-check')({ js, assert, layout });
  const tick = () => js('new Promise(resolve=>setTimeout(resolve,5))');
  // layoutOptions：加载生产样式的真实窗口，用于检查布局。
  async function setup(layoutOptions = null) {
    await reset(undefined, layoutOptions ? { layout: layoutOptions } : undefined);
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer/module-router.js');
    await load('src/renderer-dialogs.js');
    await js(`
      window.cfg={calls:[],feedback:[],next:{},done:0,applied:0,errors:[],
        defer(){let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};},
        invoke(name,args,fallback){this.calls.push({name,args});const next=this.next[name];delete this.next[name];return next?.promise||Promise.resolve(next===undefined?fallback:next);},
        top(){return document.getElementById('modalRoot').lastElementChild;},
        other(){return this.bridge.openModal(()=>this.dialogs.createAlertDialog('后来打开的窗口')).handle;},
        mappings(id){return [{bankAccountId:id+'-ACCOUNT',clearingAccountId:id+'-CLEARING',noCurrency:false,currency:id==='A'?'USD':'HKD'}];}
      };
      cfg.bankOptions=[{bankName:'ABC',locations:['HK','SG']},{bankName:'QWE',locations:['US']}];
      cfg.templates=[{id:1,name:'模板 A',headers:['Currency']},{id:2,name:'模板 B',headers:['Currency']}];
      cfg.host=__rendererModalHost;cfg.bridge=__rendererModalBridge;
      cfg.api={app:{getInfo:()=>cfg.invoke('info',[],{accountMappingCount:1})},
        templates:{list:()=>cfg.invoke('refresh',[],cfg.templates),rename:payload=>cfg.invoke('rename',[payload],{status:'success',message:'重命名完成'}),
          importBundle:()=>cfg.invoke('import',[],{status:'success',message:'导入完成'}),deleteTemplate:id=>cfg.invoke('delete',[id],{status:'success'}),
          exportBundle:selection=>cfg.invoke('export',[selection],{status:'success',message:'模板配置导出成功',filePath:'/导出/2026-12-28_网银账单生成-template.json'}),
          saveMappings:payload=>cfg.invoke('mappingSave',[payload],{status:'success',message:'映射保存完成'}),
          importChild:id=>cfg.invoke('importChild',[id],{status:'success',message:'已导入子模板「渠道 A-子模板-1」'}),
          saveAmountSplitRules:payload=>cfg.invoke('amount',[payload],{status:'success'}),saveBillSplitMappings:payload=>cfg.invoke('splitMapping',[payload],{status:'success'}),
          saveFeatureFilters:payload=>cfg.invoke('featureSave',[payload],(()=>{let max=0;payload.featureFilters.forEach(item=>{if(/^\\d+$/.test(item.id||''))max=Math.max(max,Number(item.id));});
            return {status:'success',featureFilters:payload.featureFilters.map(item=>item.id?{...item}:{...item,id:String(++max)})};})()),
          saveBillSplitAmountRules:payload=>cfg.invoke('splitAmount',[payload],{status:'success'}),
          getBillSplitConfig:(id,options)=>options&&'activateRestoreSession' in options?cfg.invoke('rowSessionActivate',[id,options.activateRestoreSession],{status:'success',restoreSessionActivated:true}):options&&'endRestoreSession' in options?cfg.invoke('rowSessionEnd',[id,options.endRestoreSession],{status:'success',restoreSessionEnded:true}):cfg.invoke('billSplitConfig',[id,options],{status:'error',message:'未模拟拆分配置读取'}),
          getMappings:id=>cfg.invoke('templateRead',[id],{status:'success',template:cfg.templates[0],targetFields:[],mappings:[]}),
          previewHeaderUpdate:id=>cfg.invoke('headerPreview',[id],{status:'cancelled'}),
          updateHeaders:payload=>cfg.invoke('headerUpdate',[payload],{status:'success',message:'模板「模板 A」已更新，映射关系已保留',staleMappings:[],activeStaleCount:0})},
        accountMappings:{list:id=>cfg.invoke('list',[id],{status:'success',mappings:[]}),
          save:(id,mappings)=>cfg.invoke('save',[id,mappings],{status:'success',message:'保存完成'}),
          listChannelConflicts:()=>cfg.invoke('conflicts',[],{status:'success',channels:[]}),
          resolveChannelConflicts:payload=>cfg.invoke('resolveConflicts',[payload],{status:'success',remaining:0}),
          distributeMigration:assignments=>cfg.invoke('migration',[assignments],{status:'success'})},
        statementChannels:{list:()=>cfg.invoke('channels',[],[]),rename:payload=>cfg.invoke('channelRename',[payload],{status:'success',message:'渠道名称修改成功'}),
          listAccountBanks:()=>cfg.invoke('accountBanks',[],{status:'success',bankOptions:cfg.bankOptions}),
          delete:id=>cfg.invoke('channelDelete',[id],{status:'success',message:'渠道已删除'})}};
      cfg.api.files={saveBalanceSeed:payload=>cfg.invoke('seed',[payload],{status:'success'}),completeBigAccountSelection:payload=>cfg.invoke('simpleSelection',[payload],{status:'success'}),
        importBalanceSeedFile:()=>cfg.invoke('balanceImport',[],{status:'cancelled'})};
      cfg.pendingApi={list:query=>cfg.invoke('pendingList',[query],{status:'success',total:0,rows:[]}),get:payload=>cfg.invoke('pendingGet',[payload],{status:'error',message:'记录不存在'}),
        exportRecords:query=>cfg.invoke('pendingExport',[query],{status:'success',filePath:'/导出/记录.xlsx',rowCount:1}),markHandled:payload=>cfg.invoke('pendingHandle',[payload],{status:'success'})};
      cfg.rules=[{targetField:'Credit Amount',conditionField:'Currency',conditionValue:'C',mappedField:'Amount',rowIndex:0},{targetField:'Debit Amount',conditionField:'Currency',conditionValue:'D',mappedField:'Amount',rowIndex:1}];
      cfg.services=ConfigurationServices.createConfigurationServices({templatesApi:cfg.api.templates,channelsApi:{list:()=>Promise.resolve(cfg.channels||null)}});
      cfg.services.acceptBootstrap({currencyOptions:['USD','HKD']});cfg.services.applyPreviewTemplates(cfg.templates);
      cfg.logs=[];cfg.dialogs=__rendererDialogs.createRendererDialogs({modalBridge:cfg.bridge,openBalanceManagement:parent=>{cfg.calls.push({name:'openBalances',args:[parent]});},configurationServices:cfg.services,configurationApi:cfg.api,dialogApis:{},reportLog:entry=>{cfg.logs.push(entry);},
        scenarioCommands:ScenarioCommandService.createScenarioCommandService({scenariosApi:{},channelsApi:{}}),scenarioSubscriptions:ScenarioChangeRouter.createScenarioChangeRouter(),pendingBillApi:cfg.pendingApi,
        appConstants:{},ADVANCED_MAPPING_FIELDS:[],CONCAT_FIELDS_MAPPING_FIELD:'需要拼接字段',FEATURE_FILTER_MAPPING_FIELD:'字段筛选特征值',MERCHANT_ID_SELF_INPUT_OPTION:'取清结算系统银行账户信息表',MERCHANT_ID_CURRENCY_ONLY_OPTION:'原始账单仅有币种无账户号',AMOUNT_SPLIT_BY_FIELD_MAPPING_FIELD:'按字段区分发生额',AMOUNT_SPLIT_BY_FIELD_ENABLED_OPTION:'是',setStatus:(...args)=>cfg.feedback.push(args),applyStatementResult:()=>cfg.applied++,applyManualBalancePromptStatus:()=>cfg.applied++});
      cfg.openMapping=()=>{cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createAccountMappingDialog({currentTemplateId:1,templates:cfg.templates,mappings:cfg.mappings('A')})).handle;
        cfg.overlay=cfg.top();cfg.select=cfg.overlay.querySelector('[data-role="template-select"]');cfg.save=cfg.overlay.querySelector('[data-action="done"]');};
      cfg.choose=id=>{cfg.select.value='template:'+id;cfg.select.dispatchEvent(new Event('change'));};
      cfg.openMigration=()=>{cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createAccountMappingMigrationDialog({rows:cfg.mappings('A'),templates:cfg.templates,onDone:()=>cfg.done++})).handle;
        cfg.overlay=cfg.top();cfg.overlay.querySelector('.migration-template-select').value='2';cfg.save=cfg.overlay.querySelector('[data-action="done"]');};
      window.addEventListener('unhandledrejection',event=>cfg.errors.push(String(event.reason?.message||event.reason)));
      void 0;
    `);
  }
  await test('账户映射 A/B 交错读取只显示并保存 B 的账户身份', async () => {
    await setup();
    await js(`cfg.openMapping();cfg.readA=cfg.defer();cfg.next.list=cfg.readA;cfg.choose(1);cfg.readB=cfg.defer();cfg.next.list=cfg.readB;cfg.choose(2);
      cfg.readB.resolve({status:'success',mappings:cfg.mappings('B')});`); await tick();
    await js(`cfg.readA.resolve({status:'success',mappings:cfg.mappings('A')});`); await tick();
    assert.match(await js(`cfg.overlay.querySelector('tbody').textContent`), /B-ACCOUNT/);
    assert.doesNotMatch(await js(`cfg.overlay.querySelector('tbody').textContent`), /A-ACCOUNT/);
    await js('cfg.save.click()'); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='save').map(call=>call.args)`), [[{templateId:2},[{bankAccountId:'B-ACCOUNT',billCurrency:'',clearingAccountId:'B-CLEARING',noCurrency:true,currency:'HKD'}]]]);
  });
  // v3.2.31（spec：changes/v3.2.31/feat/statement-account-table/spec.md）
  await test('账户映射：币种列与清结算账号行内补全（→ 采用）、【保存】【返回】；保存带账单币种，返回放弃修改', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createAccountMappingDialog({currentTemplateId:1,templates:cfg.templates,
        mappings:[{bankAccountId:'9001',billCurrency:'USD',clearingAccountId:'700100001',noCurrency:false,currency:''}],clearingAccounts:['700100001','700200002','800300003']})).handle;
      cfg.overlay=cfg.top();cfg.rowOf=index=>cfg.overlay.querySelectorAll('tr[data-account-mapping-row]')[index];
      cfg.type=(row,field,value)=>{const cell=row.querySelector('[data-field="'+field+'"]'),input=cell.querySelector?.('.enum-active-input')||cell;
        input.value=value;input.dispatchEvent(new Event('input'));return input;};void 0;`);
    assert.deepEqual(await js(`({heads:[...cfg.overlay.querySelectorAll('thead th')].map(th=>th.firstChild.textContent.trim()),
      actions:[...cfg.overlay.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim()),
      first:[...cfg.rowOf(0).cells].slice(0,4).map(cell=>cell.querySelector('span').textContent)})`),
      { heads: ['网银账单账户号', '币种', '清结算系统银行账号', '缺币种时填', '执行操作'], actions: ['保存', '返回'], first: ['9001', 'USD', '700100001', ''] });
    await js(`cfg.overlay.querySelector('[data-action="add"]').click();cfg.type(cfg.rowOf(1),'bankAccountId','9001');cfg.type(cfg.rowOf(1),'billCurrency','EUR');
      cfg.clearing=cfg.type(cfg.rowOf(1),'clearingAccountId','7002');cfg.clearing.focus();cfg.ghost=cfg.rowOf(1).querySelector('.enum-ghost-input');void 0;`);
    const key = (name) => js(`cfg.clearing.dispatchEvent(new KeyboardEvent('keydown',{key:'${name}',bubbles:true,cancelable:true}));({value:cfg.clearing.value,ghost:cfg.ghost.value})`);
    assert.equal(await js('cfg.ghost.value'), '700200002');
    await js('cfg.clearing.setSelectionRange(1,1);');
    assert.deepEqual(await key('ArrowRight'), { value: '7002', ghost: '700200002' }, '光标不在末尾时不采用');
    await js('cfg.clearing.setSelectionRange(4,4);');
    assert.deepEqual(await key('ArrowRight'), { value: '700200002', ghost: '' });
    await js(`cfg.type(cfg.rowOf(1),'clearingAccountId','999');`);
    assert.equal(await js('cfg.ghost.value'), '', '没有匹配的账号时不提示');
    await js(`cfg.type(cfg.rowOf(1),'clearingAccountId','700200002');cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='save').map(call=>call.args[1])`), [[
      { bankAccountId: '9001', billCurrency: 'USD', clearingAccountId: '700100001', noCurrency: false, currency: '' },
      { bankAccountId: '9001', billCurrency: 'EUR', clearingAccountId: '700200002', noCurrency: false, currency: '' }]]);

    await setup();
    await js(`cfg.openMapping();cfg.overlay.querySelector('[data-action="add"]').click();cfg.overlay.querySelector('[data-action="back"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),saves:cfg.calls.filter(call=>call.name==='save').length})`), { open: false, saves: 0 });
  });
  await test('重命名：普通模板按账户表选银行渠道名、地区（联动、预选当前名称），【保存】【取消】；账户表为空时提示且不能保存；子模板仍输入文字', async () => {
    await setup();
    await js(`cfg.templates[0].name='ABC-HK';cfg.templates[0].displayName='ABC-HK/SG';cfg.openRename=template=>{cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateRenameDialog(template)).handle;cfg.overlay=cfg.top();};
      cfg.field=name=>cfg.overlay.querySelector('[data-field="'+name+'"]');cfg.values=name=>[...cfg.field(name).options].map(option=>option.value);cfg.openRename(cfg.templates[0]);void 0;`); await tick();
    assert.deepEqual(await js(`({labels:[...cfg.overlay.querySelectorAll('.manual-balance-label')].map(label=>label.textContent),current:cfg.overlay.querySelector('input').value,
      actions:[...cfg.overlay.querySelectorAll('.dialog-actions button')].map(button=>button.textContent),banks:cfg.values('bankName'),regions:cfg.values('region'),picked:[cfg.field('bankName').value,cfg.field('region').value]})`),
      { labels: ['当前模板名称', '新银行渠道名', '新地区'], current: 'ABC-HK/SG', actions: ['保存', '取消'], banks: ['', 'ABC', 'QWE'], regions: ['', 'HK', 'SG'], picked: ['ABC', 'HK'] });
    await js(`cfg.field('bankName').value='QWE';cfg.field('bankName').dispatchEvent(new Event('change'));`);
    assert.deepEqual(await js(`[cfg.values('region'),cfg.field('region').value]`), [['', 'US'], 'US'], '只有一个地区时直接选中');
    await js(`cfg.field('bankName').value='ABC';cfg.field('bankName').dispatchEvent(new Event('change'));cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请选择地区/);
    await js(`cfg.host.closeTop();cfg.field('region').value='SG';cfg.overlay.querySelector('[data-action="done"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`({args:cfg.calls.filter(call=>call.name==='rename').map(call=>call.args[0]),title:cfg.top().querySelector('.dialog-title').textContent.trim()})`),
      { args: [{ templateId: 1, bankName: 'ABC', region: 'SG' }], title: '模板管理' });

    await setup();
    await js(`cfg.next.accountBanks={status:'success',bankOptions:[],message:'请先导入银行账户信息'};cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateRenameDialog(cfg.templates[0])).handle;cfg.overlay=cfg.top();void 0;`); await tick();
    assert.deepEqual(await js(`({alert:cfg.top().textContent.includes('请先导入银行账户信息'),disabled:cfg.overlay.querySelector('[data-action="done"]').disabled})`), { alert: true, disabled: true });

    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateRenameDialog({id:3,name:'渠道 A-子模板-1',channelId:7})).handle;cfg.overlay=cfg.top();
      cfg.overlay.querySelector('.rename-template-input').value='渠道 A-新版';cfg.overlay.querySelector('[data-action="done"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`({args:cfg.calls.filter(call=>call.name==='rename').map(call=>call.args[0]),banks:cfg.calls.filter(call=>call.name==='accountBanks').length})`),
      { args: [{ templateId: 3, name: '渠道 A-新版' }], banks: 0 });
  });
  await test('不同地区共用该模板：选项取自账户表同银行的其他地区，跟随所选渠道；没选地区不能保存，取消勾选按空保存；模板管理显示共用地区并有【返回】', async () => {
    const open = (extra) => js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:9,name:'ABC-HK',headers:['日期']${extra}},targetFields:['BillDate'],
        mappings:[{templateField:'BillDate',mappedField:'日期',mappedFields:['日期']}],accountBankOptions:[{bankName:'ABC',locations:['AU','HK','SG']},{bankName:'QWE',locations:['US']}]})).handle;
      cfg.overlay=cfg.top();cfg.share=cfg.overlay.querySelector('[data-role="share-locations"]');cfg.picker=cfg.overlay.querySelector('.shared-location-picker');cfg.trigger=cfg.picker.querySelector('button');cfg.panel=cfg.picker.querySelector('.shared-location-panel');
      cfg.options=()=>[...cfg.panel.querySelectorAll('label')].map(label=>[label.textContent,label.querySelector('input').checked]);
      cfg.tick=(value,checked)=>{const box=cfg.panel.querySelector('input[value="'+value+'"]');box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.saved=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].sharedLocations);void 0;`);
    await setup();
    await open('');
    assert.deepEqual(await js('[cfg.share.checked,cfg.picker.hidden]'), [false, true]);
    await js('cfg.share.click();');
    assert.deepEqual(await js('({picker:cfg.picker.hidden,panel:cfg.panel.hidden,options:cfg.options(),text:cfg.trigger.textContent})'),
      { picker: false, panel: false, options: [['ABC-AU', false], ['ABC-SG', false]], text: '请选择地区' });
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请选择共用该模板的地区/);
    assert.equal(await js('cfg.saved().length'), 0);
    await js(`cfg.host.closeTop();cfg.tick('SG',true);cfg.tick('AU',true);`);
    assert.equal(await js('cfg.trigger.textContent'), 'ABC-SG/AU');
    await js(`cfg.overlay.querySelector('.dialog-title').dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));`);
    assert.equal(await js('cfg.panel.hidden'), true, '点别处收起');
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.saved()'), [['SG', 'AU']]);

    // 已勾选的模板取消勾选：按空保存；账户表里已没有的地区也列出来
    await setup();
    await open(`,sharedLocations:['SG','JP']`);
    assert.deepEqual(await js('[cfg.share.checked,cfg.options(),cfg.trigger.textContent]'), [true, [['ABC-AU', false], ['ABC-SG', true], ['ABC-JP', true]], 'ABC-SG/JP']);
    await js(`cfg.share.click();cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.saved()'), [[]]);

    // 子模板：跟随所属渠道的设置，切换渠道时换成该渠道的；只有一个地区的银行不能勾选
    await setup();
    await js(`cfg.channels=[{id:7,name:'ABC-HK',displayName:'ABC-HK/SG',sharedLocations:['SG']},{id:8,name:'QWE-US',displayName:'QWE-US',sharedLocations:[]}];
      cfg.templates.push({id:9,name:'ABC-HK-子模板-1',channelId:7,channelName:'ABC-HK'});void 0;`);
    await js('cfg.services.refreshTemplates()');
    await open(`,channelId:7,channelName:'ABC-HK',sharedLocations:['SG']`);
    assert.deepEqual(await js('[cfg.share.checked,cfg.options()]'), [true, [['ABC-AU', false], ['ABC-SG', true]]]);
    await js(`{const select=cfg.overlay.querySelector('[data-role="channel-select"]');select.value='8';select.dispatchEvent(new Event('change'));}void 0;`);
    assert.deepEqual(await js('[cfg.share.checked,cfg.share.disabled,cfg.picker.hidden]'), [false, true, true]);
    await js(`cfg.handle.dispose();cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.overlay=cfg.top();void 0;`);
    assert.deepEqual(await js(`({channels:[...cfg.overlay.querySelectorAll('.template-channel-row')].map(row=>row.cells[0].textContent.trim().replace(/^[▶▼]\\s*/,'')),actions:[...cfg.overlay.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim())})`),
      { channels: ['ABC-HK/SG', 'QWE-US'], actions: ['余额管理', '导入模板配置', '导出模板配置', '返回'] });
    await js(`cfg.overlay.querySelector('[data-action="back"]').click();`);
    assert.equal(await js('cfg.handle.isOpen()'), false);
  });
  await test('账户映射加载中及失败不保存旧模板行，重读合法空映射后可保存', async () => {
    await setup();
    await js(`cfg.openMapping();cfg.read=cfg.defer();cfg.next.list=cfg.read;cfg.choose(2);cfg.save.dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='save').length`), 0);
    assert.equal(await js('cfg.save.disabled'), true);
    await js(`cfg.read.resolve({status:'error',message:'模板 B 加载失败',errorReportReady:true});`); await tick();
    assert.match(await js('cfg.top().textContent'), /模板 B 加载失败/);
    await js(`cfg.host.closeTop();cfg.save.dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='save').length`), 0);
    await js(`cfg.choose(2);`); await tick();
    assert.equal(await js('cfg.save.disabled'), false);
    await js(`cfg.save.click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.find(call=>call.name==='save').args`), [{templateId:2},[]]);
  });
  await test('账户映射保存冻结模板身份且只发一次，失败告警返回原稿可重试', async () => {
    await setup();
    await js(`cfg.openMapping();cfg.write=cfg.defer();cfg.next.save=cfg.write;cfg.save.click();cfg.save.dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='save').length`), 1);
    assert.equal(await js('cfg.select.disabled'), true);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'error',message:'保存失败',errorReportReady:true});`); await tick();
    assert.match(await js('cfg.top().textContent'), /保存失败/);
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.handle.isTop()&&!cfg.save.disabled&&!cfg.select.disabled'), true);
    assert.match(await js('cfg.overlay.textContent'), /A-ACCOUNT/);
    await js('cfg.save.click();'); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='save').length`), 2);
    assert.equal(await js('cfg.services.getAccountMappingCount()'), 1);
  });
  await test('账户映射结束后的迟到读取不修改旧 DOM 或新窗口', async () => {
    await setup();
    await js(`cfg.openMapping();cfg.read=cfg.defer();cfg.next.list=cfg.read;cfg.choose(2);cfg.handle.close();cfg.markup=cfg.overlay.innerHTML;cfg.newHandle=cfg.other();cfg.read.resolve({status:'success',mappings:cfg.mappings('B')});`); await tick();
    assert.equal(await js('cfg.markup===cfg.overlay.innerHTML&&cfg.newHandle.isTop()'), true);
  });
  for (const status of ['success','error']) await test('模板管理关闭后迟到 '+status+' 不替换新弹窗', async () => {
    await setup();
    await js(`cfg.read=cfg.defer();cfg.next.templateRead=cfg.read;cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.top().querySelector('[data-action="manage"]').click();cfg.handle.close();cfg.newHandle=cfg.other();
      cfg.read.resolve({status:${JSON.stringify(status)},message:'迟到错误',template:cfg.templates[0],targetFields:[],mappings:[]});`); await tick();
    assert.equal(await js('cfg.newHandle.isTop()'), true);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
  });
  await test('模板管理正常读取仍进入实际映射编辑窗', async () => {
    await setup();
    await js(`cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog());cfg.top().querySelector('[data-action="manage"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /映射关系管理/);
  });
  await test('迁移分配保存 busy 阻止关闭及重复提交，失败返回可重试，成功一次完成', async () => {
    await setup();
    await js(`cfg.openMigration();cfg.write=cfg.defer();cfg.next.migration=cfg.write;cfg.save.click();cfg.save.dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='migration').length`), 1);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'error',message:'分配失败'});`); await tick();
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.handle.isTop()&&!cfg.save.disabled'), true);
    assert.equal(await js('cfg.overlay.querySelector(".migration-template-select").value'), '2');
    await js('cfg.save.click();'); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js('cfg.done'), 1);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='migration').map(call=>call.args[0][0].templateId)`), [2,2]);
  });
  await test('迁移强制结束后后台成功保留反馈，不关闭新窗或重新触发配置入口', async () => {
    await setup();
    await js(`cfg.openMigration();cfg.write=cfg.defer();cfg.next.migration=cfg.write;cfg.save.click();cfg.handle.dispose();cfg.newHandle=cfg.other();cfg.write.resolve({status:'success'});`); await tick();
    assert.equal(await js('cfg.newHandle.isTop()'), true);
    assert.equal(await js('cfg.done'), 0);
    assert.equal(await js(`cfg.feedback.some(entry=>entry[0]==='账户映射分配完成')`), true);
  });
  await test('模板管理最新修改请求胜出，错误告警关闭返回同一管理层', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.overlay=cfg.top();
      cfg.readA=cfg.defer();cfg.next.templateRead=cfg.readA;cfg.overlay.querySelectorAll('[data-action="manage"]')[0].click();
      cfg.readB=cfg.defer();cfg.next.templateRead=cfg.readB;cfg.overlay.querySelectorAll('[data-action="manage"]')[1].click();
      cfg.readA.resolve({status:'success',template:cfg.templates[0],targetFields:[],mappings:[]});`); await tick();
    assert.equal(await js('cfg.handle.isTop()'), true);
    await js(`cfg.readB.resolve({status:'error',message:'当前模板读取失败'});`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), true);
    assert.match(await js('cfg.top().textContent'), /当前模板读取失败/);
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.handle.isTop()&&cfg.top()===cfg.overlay'), true);
  });
  await test('账户映射和迁移 IPC reject 解除 busy，错误留在原层且不自动重试', async () => {
    for (const [open, method] of [['openMapping','save'],['openMigration','migration']]) {
      await setup();
      await js(`cfg.${open}();cfg.write=cfg.defer();cfg.next.${method}=cfg.write;cfg.save.click();cfg.write.reject(new Error('IPC 断开'));`); await tick();
      assert.equal(await js(`cfg.calls.filter(call=>call.name===${JSON.stringify(method)}).length`), 1);
      assert.match(await js('cfg.top().textContent'), /IPC 断开/);
      await js('cfg.host.closeTop();');
      assert.equal(await js('cfg.handle.isTop()&&!cfg.save.disabled'), true);
      assert.deepEqual(await js('cfg.errors'), []);
    }
  });

  for (const operation of ['rename','import','delete','mappingSave']) await test('模板 '+operation+' 写后返回只属于原窗口，busy/重复门控不截断后台刷新', async () => {
    await setup();
    await js(`cfg.write=cfg.defer();cfg.next.${operation}=cfg.write;void 0;`);
    if (operation==='rename') await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateRenameDialog(cfg.templates[0])).handle;cfg.action=cfg.top().querySelector('[data-action="done"]');void 0;`).then(tick).then(()=>js(`cfg.pick=(bank,region)=>{const top=cfg.top(),set=(field,value)=>{const select=top.querySelector('[data-field="'+field+'"]');select.value=value;select.dispatchEvent(new Event('change'));};set('bankName',bank);set('region',region);};cfg.pick('ABC','SG');`));
    if (operation==='import') await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.action=cfg.top().querySelector('[data-action="import-bundle"]');void 0;`);
    if (operation==='delete') await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.top().querySelector('[data-action="delete"]').click();cfg.handle=cfg.host.getTop();cfg.action=cfg.top().querySelector('[data-action="confirm"]');void 0;`);
    if (operation==='mappingSave') await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.templates[0],targetFields:[],mappings:[]})).handle;cfg.action=cfg.top().querySelector('[data-action="done"]');void 0;`);
    await js('cfg.action.click();cfg.action.dispatchEvent(new Event("click"));');
    assert.equal(await js(`cfg.calls.filter(call=>call.name===${JSON.stringify(operation)}).length`), 1);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.handle.dispose();cfg.manager?.dispose();cfg.newHandle=cfg.other();cfg.write.resolve({status:'success',message:'后台写入完成'});`); await tick();
    assert.equal(await js('cfg.newHandle.isTop()'), true);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='refresh').length`), 1);
  });
  await test('渠道归属随映射一次提交，使用提交时快照；原窗结束后的成功不接管新窗', async () => {
    await setup();
    await js(`cfg.templates[1].name='渠道 A';cfg.templates[1].channelId=7;cfg.templates[1].channelName='渠道 A';cfg.templates[0].name='任意名称';cfg.services.applyPreviewTemplates(cfg.templates);
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.templates[0],targetFields:[],mappings:[]})).handle;
      cfg.overlay=cfg.top();cfg.child=cfg.overlay.querySelector('[data-role="is-child"]');cfg.channel=cfg.overlay.querySelector('[data-role="channel-select"]');
      cfg.child.checked=true;cfg.child.dispatchEvent(new Event('change'));cfg.channel.value='7';cfg.write=cfg.defer();cfg.next.mappingSave=cfg.write;cfg.overlay.querySelector('[data-action="done"]').click();
      cfg.child.checked=false;cfg.channel.value='';cfg.handle.dispose();cfg.newHandle=cfg.other();cfg.write.resolve({status:'success',message:'映射已保存'});`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].channel)`), [{mode:'join',channelId:7}]);
    assert.equal(await js(`cfg.overlay.textContent.includes('主模板')`), false);
    assert.equal(await js('cfg.newHandle.isTop()'), true);
  });
  await test('渠道两个勾选互斥：新建渠道提交 create，渠道子模板取消勾选提交 none，未改归属不带 channel', async () => {
    const open = (templateIndex) => js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.templates[${templateIndex}],targetFields:[],mappings:[]})).handle;
      cfg.overlay=cfg.top();cfg.create=cfg.overlay.querySelector('[data-role="create-channel"]');cfg.child=cfg.overlay.querySelector('[data-role="is-child"]');void 0;`);
    await setup();
    await js(`cfg.templates[1].channelId=7;cfg.templates[1].channelName='渠道 A';cfg.services.applyPreviewTemplates(cfg.templates);`);
    await open(1);
    assert.equal(await js(`cfg.child.checked&&cfg.overlay.querySelector('[data-role="channel-select"]').value==='7'`), true);
    await js(`cfg.create.checked=true;cfg.create.dispatchEvent(new Event('change'));`);
    assert.equal(await js('cfg.child.checked'), false);
    await js(`cfg.child.checked=true;cfg.child.dispatchEvent(new Event('change'));`);
    assert.equal(await js('cfg.create.checked'), false);
    await js(`cfg.child.checked=false;cfg.child.dispatchEvent(new Event('change'));cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    await js('cfg.host.closeAll?.();');
    await open(0);
    await js(`cfg.create.checked=true;cfg.create.dispatchEvent(new Event('change'));cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    await open(0);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].channel||null)`), [{mode:'none'},{mode:'create'},null]);
  });
  // 标题右侧 Tips：说明在标题内的气泡里，标题文字节点保持原标题，正文不再保留原说明元素。
  const titleTips = (bodyHintSelector) => js(`{const title=cfg.top().querySelector('.dialog-header .dialog-title'),tips=title.querySelector('.title-tips');
    ({title:title.firstChild.textContent,hidden:tips.hidden,mark:tips.querySelector('svg.title-tips-mark text').textContent,
      bubble:tips.querySelector('.title-tips-bubble').textContent,bodyHint:Boolean(cfg.top().querySelector('${bodyHintSelector}'))});}`);

  await test('重命名渠道：改名影响说明收进标题 Tips，表单下不再保留说明', async () => {
    await setup();
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A',bigAccountSummary:'来自账单'});
      cfg.services.applyPreviewTemplates(cfg.templates);cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.top().querySelector('.template-channel-row [data-action="rename"]').click();void 0;`);
    assert.deepEqual(await titleTips('.channel-rename-hint'), { title: '重命名渠道', hidden: false, mark: 'Tips',
      bubble: '渠道下子模板的账单按渠道名输出，已有子模板不会随之改名。名称取自「设置 → 账户管理」的银行账户信息表（银行/通道简称、开户地）。改名后，Channel 列、余额账单的银行名称与所在地、导出文件名随之改变；换了银行渠道名时，余额种子与余额附加值改按新名称读取，原来的余额不会跟着搬过去。',
      bodyHint: false });
  });
  await test('模板管理渠道行：子模板默认折叠，导入子模板后刷新并展开该渠道；删除渠道先确认', async () => {
    await setup();
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A',bigAccountSummary:'来自账单'},{id:4,name:'渠道 A-子模板-1',channelId:7,channelName:'渠道 A',bigAccountSummary:'未设置'});
      cfg.services.applyPreviewTemplates(cfg.templates);cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;void 0;`);
    const rowState = () => js(`Array.from(cfg.top().querySelectorAll('tbody tr')).map(row=>[row.className,row.querySelector('td').textContent.replace(/\s+/g,' ').trim(),row.style.display])`);
    const collapsed = await rowState();
    assert.deepEqual(collapsed.map(([cls, , display]) => [cls, display]).slice(0, 3), [['template-channel-row',''],['template-child-row','none'],['template-child-row','none']]);
    assert.match(collapsed[0][1], /渠道 A/);
    assert.equal(await js(`cfg.top().querySelector('.template-channel-row').textContent.includes('导入子模板')`), true);
    await js(`cfg.top().querySelector('.template-channel-row [data-action="import-child"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='importChild').map(call=>call.args)`), [[7]]);
    const expanded = await rowState();
    assert.deepEqual(expanded.slice(1, 3).map(([cls, , display]) => [cls, display]), [['template-child-row',''],['template-child-row','']]);
    await js(`cfg.top().querySelector('.template-channel-row [data-action="delete"]').click();`);
    assert.match(await js('cfg.top().textContent'), /子模板恢复为普通模板/);
    await js(`cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='channelDelete').map(call=>call.args)`), [[7]]);
    assert.match(await js('cfg.top().textContent'), /模板管理/);
  });
  // v3.2.24（spec：changes/v3.2.24/feat/balance-check/spec.md §3.1）：模板管理「大账号」列改为「模板类型」，渠道行不显示类型。
  await test('模板管理「模板类型」列：模板与子模板显示明细账单 / 余额账单 / 明细+余额账单，渠道行留空', async () => {
    await setup();
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A',bigAccountSummary:'来自账单',templateType:'detail'},
        {id:4,name:'渠道 A-余额',channelId:7,channelName:'渠道 A',bigAccountSummary:'未设置',templateType:'balance'},
        {id:5,name:'渠道 A-全量',channelId:7,channelName:'渠道 A',bigAccountSummary:'未设置',templateType:'detail-balance',balanceCheckField:'余额'});
      cfg.services.applyPreviewTemplates(cfg.templates);cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;void 0;`);
    assert.deepEqual(await js(`Array.from(cfg.top().querySelectorAll('thead th')).map(cell=>cell.textContent.trim())`), ['模板名称', '模板类型', '执行操作']);
    assert.deepEqual(await js(`Array.from(cfg.top().querySelectorAll('tbody tr')).map(row=>[row.className,row.cells[1].textContent.trim()])`),
      [['template-channel-row', ''], ['template-child-row', '明细账单'], ['template-child-row', '余额账单'], ['template-child-row', '明细+余额账单'],
        ['', '明细账单'], ['', '明细账单']]);
    assert.equal(await js(`cfg.top().textContent.includes('来自账单')||cfg.top().textContent.includes('未设置')`), false);
  });
  // v3.2.27：「设为余额账单模板」勾选框改为「模板类型」下拉（明细账单 / 余额账单 / 明细+余额账单），排在渠道右侧
  await test('模板类型选余额账单：下拉只在勾选「子模板」后出现、默认明细账单，选后只留 Balance / BillDate / MerchantId / Currency 四行，保存只带这四个字段与模板类型', async () => {
    const fields=['Channel','BillDate','MerchantId','Currency','Credit Amount','Debit Amount','Balance','Remark'];
    const open = (templateExtra = '') => js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:9,name:'渠道 A-余额',headers:['日期','账户','币别','日终余额']${templateExtra}},
        targetFields:${JSON.stringify(fields)},mappings:[{templateField:'BillDate',mappedField:'日期',mappedFields:['日期']},{templateField:'Remark',mappedField:'币别',mappedFields:['币别']},
          {templateField:'Balance',mappedField:'日终余额',mappedFields:['日终余额']},{templateField:'MerchantId',mappedField:'账户',mappedFields:['账户']},{templateField:'Currency',mappedField:'币别',mappedFields:['币别']}]})).handle;
      cfg.overlay=cfg.top();cfg.child=cfg.overlay.querySelector('[data-role="is-child"]');cfg.type=cfg.overlay.querySelector('[data-role="template-type"]');
      cfg.setType=value=>{cfg.type.value=value;cfg.type.dispatchEvent(new Event('change'));};
      cfg.shown=slot=>getComputedStyle(cfg.overlay.querySelector('[data-slot="'+slot+'"]')).display!=='none';
      cfg.visibleRows=()=>Array.from(cfg.overlay.querySelectorAll('tbody tr')).filter(row=>!row.classList.contains('mapping-row-balance-hidden')).map(row=>row.cells[0].textContent.trim());
      cfg.set=(input,checked)=>{input.checked=checked;input.dispatchEvent(new Event('change'));};void 0;`);
    await setup();
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A'});cfg.services.applyPreviewTemplates(cfg.templates);`);
    // 普通模板：未勾选「子模板」时原位置仍是「渠道存在多个子模板」
    await open();
    assert.deepEqual(await js(`[cfg.child.checked,cfg.shown('create-channel'),cfg.shown('template-type'),cfg.visibleRows().length]`), [false, true, false, fields.length]);
    // 头部顺序：子模板、渠道存在多个子模板、渠道、模板类型
    assert.deepEqual(await js(`Array.from(cfg.overlay.querySelector('.dialog-header-checkboxes').children).map(item=>{const copy=item.cloneNode(true);
        copy.querySelectorAll('select,.shared-location-picker').forEach(control=>control.remove());return copy.textContent.trim();})`),
      ['子模板', '渠道存在多个子模板', '渠道', '模板类型', '不同地区共用该模板']);
    assert.deepEqual(await js(`Array.from(cfg.type.options).map(option=>[option.value,option.textContent])`),
      [['detail', '明细账单'], ['balance', '余额账单'], ['detail-balance', '明细+余额账单']]);
    await js(`cfg.set(cfg.child,true);cfg.overlay.querySelector('[data-role="channel-select"]').value='7';`);
    assert.deepEqual(await js(`[cfg.shown('create-channel'),cfg.shown('template-type'),cfg.type.value,cfg.visibleRows().length]`), [false, true, 'detail', fields.length]);
    await js(`cfg.setType('balance');`);
    assert.deepEqual(await js('cfg.visibleRows().slice().sort()'), ['Balance', 'BillDate', 'Currency', 'MerchantId']);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    const saved = await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>({type:call.args[0].templateType,channel:call.args[0].channel,
      fields:call.args[0].mappings.filter(item=>item.mappedField).map(item=>item.templateField).sort()}))`);
    assert.deepEqual(saved, [{ type: 'balance', channel: { mode: 'join', channelId: 7 }, fields: ['Balance', 'BillDate', 'Currency', 'MerchantId'] }]);
    // 取消「子模板」时一并退出余额账单模板，全部字段恢复显示
    await js('cfg.host.closeAll?.();');
    await open(",channelId:7,channelName:'渠道 A',templateType:'balance'");
    assert.deepEqual(await js(`[cfg.child.checked,cfg.type.value,cfg.shown('template-type'),cfg.visibleRows().length]`), [true, 'balance', true, 4]);
    await js(`cfg.setType('detail');`);
    assert.equal(await js('cfg.visibleRows().length'), fields.length);
    await js(`cfg.setType('balance');cfg.set(cfg.child,false);`);
    assert.deepEqual(await js(`[cfg.shown('create-channel'),cfg.shown('template-type'),cfg.type.value,cfg.visibleRows().length]`), [true, false, 'detail', fields.length]);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>[call.args[0].templateType,call.args[0].channel||null]).at(-1)`), ['detail', { mode: 'none' }]);
    assert.deepEqual(await js('cfg.errors'), []);
  });
  // v3.2.27（spec：changes/v3.2.27/feat/statement-dual-template-check/spec.md §3.2）
  await test('模板类型选明细+余额账单：全部字段照常显示，Balance 改称「Balance（制作账单）」，其下多一行「Balance（余额校验）」；未选列不能保存，保存带类型与所选列', async () => {
    const fields=['Channel','BillDate','MerchantId','Currency','Credit Amount','Debit Amount','Balance','Remark'];
    const open = (templateExtra = '') => js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:9,name:'渠道 A-全量',headers:['日期','账户','币别','收入','日终余额']${templateExtra}},
        targetFields:${JSON.stringify(fields)},mappings:[{templateField:'BillDate',mappedField:'日期',mappedFields:['日期']},{templateField:'Remark',mappedField:'币别',mappedFields:['币别']},
          {templateField:'Balance',mappedField:'通过发生额计算',mappedFields:[]},{templateField:'MerchantId',mappedField:'账户',mappedFields:['账户']},{templateField:'Credit Amount',mappedField:'收入',mappedFields:['收入']}]})).handle;
      cfg.overlay=cfg.top();cfg.child=cfg.overlay.querySelector('[data-role="is-child"]');cfg.type=cfg.overlay.querySelector('[data-role="template-type"]');
      cfg.setType=value=>{cfg.type.value=value;cfg.type.dispatchEvent(new Event('change'));};
      cfg.checkRow=cfg.overlay.querySelector('tr[data-role="balance-check-field"]');cfg.checkSelect=cfg.checkRow.querySelector('[data-role="balance-check-select"]');
      cfg.visibleRows=()=>Array.from(cfg.overlay.querySelectorAll('tbody tr')).filter(row=>!row.classList.contains('mapping-row-balance-hidden')).map(row=>row.cells[0].textContent.trim());
      cfg.set=(input,checked)=>{input.checked=checked;input.dispatchEvent(new Event('change'));};
      cfg.saves=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>({type:call.args[0].templateType,check:call.args[0].balanceCheckField,
        fields:call.args[0].mappings.filter(item=>item.mappedField).map(item=>item.templateField).sort()}));void 0;`);
    await setup();
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A'});cfg.services.applyPreviewTemplates(cfg.templates);`);
    await open();
    // 明细账单：没有「Balance（余额校验）」行，Balance 行名称不变
    assert.deepEqual(await js(`[cfg.visibleRows().length,cfg.visibleRows().includes('Balance'),cfg.visibleRows().includes('Balance（余额校验）')]`), [fields.length, true, false]);
    await js(`cfg.set(cfg.child,true);cfg.overlay.querySelector('[data-role="channel-select"]').value='7';cfg.setType('detail-balance');`);
    const rows = await js('cfg.visibleRows()');
    assert.equal(rows.length, fields.length + 1);
    assert.deepEqual(rows.slice(rows.indexOf('Balance（制作账单）'), rows.indexOf('Balance（制作账单）') + 2), ['Balance（制作账单）', 'Balance（余额校验）']);
    // 只列账单里的列，不含「通过发生额计算」「无」等选项；不是映射行
    assert.deepEqual(await js(`[Array.from(cfg.checkSelect.options).map(option=>option.value),cfg.checkRow.hasAttribute('data-template-field'),cfg.checkSelect.value]`),
      [['', '日期', '账户', '币别', '收入', '日终余额'], false, '']);
    // 未选列：提示，不保存
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`[cfg.saves().length,cfg.top()!==cfg.overlay,cfg.top().textContent.includes('请为「Balance（余额校验）」选择账单中的余额列')]`), [0, true, true]);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.checkSelect.value='日终余额';cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.saves()'), [{ type: 'detail-balance', check: '日终余额', fields: ['Balance', 'BillDate', 'Credit Amount', 'MerchantId', 'Remark'] }]);
    // 重新打开：带出已存的类型与列；改回明细账单后该行隐藏、名称还原，保存不带列
    await js('cfg.host.closeAll?.();');
    await open(",channelId:7,channelName:'渠道 A',templateType:'detail-balance',balanceCheckField:'日终余额'");
    assert.deepEqual(await js(`[cfg.child.checked,cfg.type.value,cfg.checkSelect.value,cfg.visibleRows().includes('Balance（余额校验）')]`), [true, 'detail-balance', '日终余额', true]);
    await js(`cfg.setType('balance');`);
    assert.deepEqual(await js(`[cfg.visibleRows().length,cfg.visibleRows().includes('Balance'),cfg.visibleRows().includes('Balance（余额校验）')]`), [4, true, false]);
    await js(`cfg.setType('detail');`);
    assert.deepEqual(await js(`[cfg.visibleRows().length,cfg.visibleRows().includes('Balance'),cfg.visibleRows().includes('Balance（余额校验）')]`), [fields.length, true, false]);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.saves().at(-1)'), { type: 'detail', check: '', fields: ['Balance', 'BillDate', 'Credit Amount', 'MerchantId', 'Remark'] });
    assert.deepEqual(await js('cfg.errors'), []);
  });
  await test('已开启拆分/合并的明细模板改成余额账单模板：Currency 解除互斥禁用可以选择；切回明细账单按拆分设置重新禁用', async () => {
    await setup();
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A'});cfg.services.applyPreviewTemplates(cfg.templates);
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:9,name:'渠道 A-明细',headers:['日期','账户','币别','日终余额'],channelId:7,channelName:'渠道 A'},
        targetFields:['BillDate','MerchantId','Currency','Credit Amount','Balance','是否拆分/合并明细账单','复用模块字段的映射关系'],
        billSplitGroupFields:['是否拆分/合并明细账单','复用模块字段的映射关系'],
        mappings:[{templateField:'BillDate',mappedField:'日期',mappedFields:['日期']},{templateField:'MerchantId',mappedField:'账户',mappedFields:['账户']},
          {templateField:'Balance',mappedField:'日终余额',mappedFields:['日终余额']},
          {templateField:'是否拆分/合并明细账单',mappedField:'是',mappedFields:[]},{templateField:'复用模块字段的映射关系',mappedField:'否',mappedFields:[]}]})).handle;
      cfg.overlay=cfg.top();cfg.type=cfg.overlay.querySelector('[data-role="template-type"]');
      cfg.setType=value=>{cfg.type.value=value;cfg.type.dispatchEvent(new Event('change'));};
      cfg.fieldRow=name=>Array.from(cfg.overlay.querySelectorAll('tbody tr')).find(row=>row.dataset.templateField===name);
      cfg.currency=()=>cfg.fieldRow('Currency').querySelector('.mapping-select');
      cfg.locked=name=>[cfg.fieldRow(name).querySelector('.mapping-select').disabled,cfg.fieldRow(name).classList.contains('bill-split-merge-disabled')];
      cfg.set=(input,checked)=>{input.checked=checked;input.dispatchEvent(new Event('change'));};void 0;`);
    // 明细账单且开启拆分：Currency、Credit Amount 被互斥禁用
    assert.deepEqual(await js(`[cfg.locked('Currency'),cfg.locked('Credit Amount')]`), [[true, true], [true, true]]);
    await js(`cfg.setType('balance');`);
    assert.deepEqual(await js(`[cfg.locked('Currency'),cfg.fieldRow('Currency').classList.contains('mapping-row-balance-hidden'),cfg.fieldRow('Currency').hasAttribute('title')]`), [[false, false], false, false]);
    await js(`cfg.currency().value='币别';cfg.currency().dispatchEvent(new Event('change',{bubbles:true}));cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>[call.args[0].templateType,
      call.args[0].mappings.filter(item=>item.mappedField).map(item=>item.templateField+'='+item.mappedField).sort()])`),
      [['balance', ['Balance=日终余额', 'BillDate=日期', 'Currency=币别', 'MerchantId=账户']]]);
    // 重新打开后切回明细账单：拆分仍开启，Currency 重新被清空并禁用
    await js('cfg.host.closeAll?.();');
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:9,name:'渠道 A-明细',headers:['日期','账户','币别','日终余额'],channelId:7,channelName:'渠道 A'},
        targetFields:['BillDate','MerchantId','Currency','Credit Amount','Balance','是否拆分/合并明细账单','复用模块字段的映射关系'],
        billSplitGroupFields:['是否拆分/合并明细账单','复用模块字段的映射关系'],
        mappings:[{templateField:'是否拆分/合并明细账单',mappedField:'是',mappedFields:[]},{templateField:'复用模块字段的映射关系',mappedField:'否',mappedFields:[]}]})).handle;
      cfg.overlay=cfg.top();cfg.type=cfg.overlay.querySelector('[data-role="template-type"]');void 0;`);
    await js(`cfg.setType('balance');cfg.currency().value='币别';cfg.setType('detail');`);
    assert.deepEqual(await js(`[cfg.locked('Currency'),cfg.currency().value]`), [[true, true], '']);
    assert.deepEqual(await js('cfg.errors'), []);
  });
  // v3.2.24：余额管理移到「设置 → 余额管理」（用例见 balance-management.js）；模板管理左下角【余额管理】保留为快捷入口。
  await test('模板管理【余额管理】：左下角入口保留，点击交给设置页的余额管理（以模板管理为父层），自身不读写余额', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.managerOverlay=cfg.top();void 0;`);
    assert.deepEqual(await js(`Array.from(cfg.managerOverlay.querySelector('.template-manager-bundle-actions').children).map(item=>item.dataset.action||item.className)`),
      ['balance-seed-management', 'template-manager-bundle-right']);
    assert.equal(await js(`cfg.managerOverlay.querySelector('[data-action="balance-seed-management"]').textContent`), '余额管理');
    await js(`cfg.managerOverlay.querySelector('[data-action="balance-seed-management"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='openBalances').map(call=>call.args[0]===cfg.managerOverlay)`), [true]);
    assert.equal(await js('cfg.manager.isTop()&&cfg.top()===cfg.managerOverlay'), true);
    // 维护大账号里不再有【余额附加值】
    await js(`cfg.bridge.openModal(()=>cfg.dialogs.createBigAccountManagerDialog({bigAccounts:[],templateId:1,templateName:'模板 A'}));void 0;`);
    assert.equal(await js(`Boolean(cfg.top().querySelector('[data-action="balance-management"]'))`), false);
    assert.deepEqual(await js('cfg.errors'), []);
  });
  // v3.2.18【导入模板】命名弹框版式：右下角【取消】【确认】，【确认】为蓝色主按钮；100%/150% 均不溢出。
  await test('导入模板命名弹框：右下角取消 / 确认，确认为蓝色主按钮，100% 与 150% 不溢出', async () => {
    await setup({ zoom: 1 });
    await js(`cfg.bridge.openModal(()=>cfg.dialogs.createTemplateImportNameDialog({sourceFileName:'METACOMP 新加坡 2026-11 网银明细.xlsx',onSubmit:async()=>({close:true}),onCancel:()=>{}}));void 0;`);
    const measure = () => js(`(()=>{const card=cfg.top().querySelector('.template-import-name-card');const cardRect=card.getBoundingClientRect();
      const buttons=[...card.querySelectorAll('.dialog-actions button')];const rects=buttons.map(button=>button.getBoundingClientRect());
      const primary=getComputedStyle(document.documentElement).getPropertyValue('--primary').trim();
      const toRgb=value=>{const probe=document.createElement('span');probe.style.color=value;document.body.appendChild(probe);const rgb=getComputedStyle(probe).color;probe.remove();return rgb;};
      const confirmColor=getComputedStyle(buttons[1]).backgroundColor;
      return {labels:buttons.map(button=>button.textContent),confirmBlue:confirmColor===toRgb(primary),
        raw:{confirmColor,primary:toRgb(primary),hovered:buttons[1].matches(':hover'),transitions:buttons[1].getAnimations().length},
        rightmost:rects[1].left>rects[0].right&&cardRect.right-rects[1].right<60&&cardRect.bottom-rects[1].bottom<60,
        fits:card.scrollWidth<=card.clientWidth+1&&[...card.querySelectorAll('input')].every(input=>input.getBoundingClientRect().right<=cardRect.right)};})()`);
    await layout.settle();
    const { raw: normalRaw, ...normal } = await measure();
    assert.deepEqual(normal, { labels: ['取消', '确认'], confirmBlue: true, rightmost: true, fits: true }, JSON.stringify({ normal, normalRaw }));
    await layout.evidence('template-import-name-100', { normal });
    await layout.resize(1080, 760, 1.5);
    const { raw: zoomedRaw, ...zoomed } = await measure();
    assert.deepEqual(zoomed, { labels: ['取消', '确认'], confirmBlue: true, rightmost: true, fits: true }, JSON.stringify({ zoomed, zoomedRaw }));
    await layout.evidence('template-import-name-150', { zoomed });
  });
  await test('账户映射下拉为渠道与普通模板，从子模板进入默认选中渠道，保存按渠道范围', async () => {
    await setup();
    await js(`cfg.templates.push({id:3,name:'渠道 A-子模板-1',channelId:7,channelName:'渠道 A'});cfg.services.applyPreviewTemplates(cfg.templates);
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createAccountMappingDialog({currentScope:{templateId:3},templates:cfg.templates,mappings:cfg.mappings('A'),conflictCount:2})).handle;
      cfg.overlay=cfg.top();cfg.select=cfg.overlay.querySelector('[data-role="template-select"]');void 0;`);
    assert.deepEqual(await js(`Array.from(cfg.select.options).map(option=>[option.value,option.textContent])`), [['channel:7','渠道 A（渠道）'],['template:1','模板 A'],['template:2','模板 B']]);
    assert.equal(await js('cfg.select.value'), 'channel:7');
    assert.equal(await js(`cfg.overlay.querySelector('[data-role="conflict-notice"]').hidden`), false);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='save').map(call=>call.args[0])`), [{channelId:7}]);
  });
  // v3.2.30 公用提示框：提醒为圆角浅底 + 正文色文字，左右与弹窗正文对齐，不再是左竖条。
  await test('账户映射冲突提醒用公用提示框（浅色、深色）', async () => {
    for (const theme of ['light', 'dark']) {
      await setup({ theme });
      await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createAccountMappingDialog({currentTemplateId:1,templates:cfg.templates,mappings:cfg.mappings('A'),conflictCount:2})).handle;void 0;`);
      await layout.settle();
      assert.deepEqual(await js(`(()=>{const box=cfg.top().querySelector('[data-role="conflict-notice"]'),style=getComputedStyle(box),icon=getComputedStyle(box,'::before'),
        probe=document.createElement('i');probe.style.cssText='color:var(--warning);background:var(--warning-soft);outline-color:var(--text)';box.after(probe);const expected=getComputedStyle(probe);
        const result={background:style.backgroundColor===expected.backgroundColor,text:style.color===expected.outlineColor,icon:icon.backgroundColor===expected.color&&icon.width==='16px',
          rounded:parseFloat(style.borderTopLeftRadius)>=12,bar:style.borderLeftWidth,inset:box.offsetLeft>=24};probe.remove();return result})()`),
      {background:true,text:true,icon:true,rounded:true,bar:'0px',inset:true}, theme);
    }
  });
  await test('渠道账户映射冲突：全部选定才能确认，确认按渠道提交选中的候选', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createChannelAccountMappingConflictDialog({channels:[{channelId:7,channelName:'渠道 A',conflicts:[
        {bankAccountId:'111',candidates:[{clearingAccountId:'C1',noCurrency:false,currency:'',sourceTemplateNames:['子模板一']},{clearingAccountId:'C2',noCurrency:true,currency:'USD',sourceTemplateNames:['子模板二']}]},
        {bankAccountId:'222',candidates:[{clearingAccountId:'C3',noCurrency:false,currency:'',sourceTemplateNames:['子模板一']},{clearingAccountId:'C4',noCurrency:false,currency:'',sourceTemplateNames:['子模板二']}]}]}],
      onDone:()=>cfg.done++})).handle;cfg.overlay=cfg.top();cfg.ok=cfg.overlay.querySelector('[data-action="done"]');void 0;`);
    assert.deepEqual(await titleTips('.channel-conflict-hint'), { title: '处理渠道账户映射冲突', hidden: false, mark: 'Tips',
      bubble: '升级时，同一渠道下的子模板对同一账户号设置了不同的清结算账号或币种。请为每个账户号选定一条，处理前该渠道无法生成账单。',
      bodyHint: false });
    assert.equal(await js('cfg.ok.disabled'), true);
    await js(`{const radios=cfg.overlay.querySelectorAll('input[type="radio"]');radios[1].checked=true;radios[1].dispatchEvent(new Event('change'));}`);
    assert.equal(await js('cfg.ok.disabled'), true);
    await js(`{const radios=cfg.overlay.querySelectorAll('input[type="radio"]');radios[2].checked=true;radios[2].dispatchEvent(new Event('change'));}`);
    assert.equal(await js('cfg.ok.disabled'), false);
    await js('cfg.ok.click();'); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='resolveConflicts').map(call=>call.args[0])`), [{channelId:7,choices:[{bankAccountId:'111',candidateIndex:1},{bankAccountId:'222',candidateIndex:0}]}]);
    assert.equal(await js('cfg.done===1&&!cfg.handle.isOpen()'), true);
  });
  await test('模板删除取消返回原管理层，成功后刷新管理层且不重挂旧确认', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.overlay=cfg.top();cfg.overlay.querySelector('[data-action="delete"]').click();cfg.top().querySelector('[data-action="cancel"]').click();`);
    assert.equal(await js('cfg.manager.isTop()&&cfg.top()===cfg.overlay'), true);
    await js(`cfg.overlay.querySelector('[data-action="delete"]').click();cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /模板管理/);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='delete').length`), 1);
  });

  for (const operation of ['amount','splitMapping']) await test('配置子窗 '+operation+' 保存失败可重试，busy 禁止返回，结束后的成功不调用旧父回调', async () => {
    await setup();
    await js(`cfg.parentHandle=cfg.other();cfg.parentOverlay=cfg.top();cfg.callback=()=>{cfg.done++;cfg.bridge.returnToModal(cfg.parentOverlay);};void 0;`);
    if (operation==='amount') await js(`cfg.handle=cfg.bridge.pushModal(cfg.parentHandle,()=>cfg.dialogs.createAmountSplitRulesDialog({template:{id:1,headers:['Currency','Amount']},initialRules:cfg.rules,onDone:cfg.callback,onCancel:cfg.callback})).handle;void 0;`);
    if (operation==='splitMapping') await js(`cfg.handle=cfg.bridge.pushModal(cfg.parentHandle,()=>cfg.dialogs.createBillSplitMappingsDialog({template:{id:1},onDone:cfg.callback,onCancel:cfg.callback})).handle;void 0;`);
    await tick();
    await js(`cfg.overlay=cfg.top();cfg.action=cfg.overlay.querySelector('[data-action="done"]');cfg.write=cfg.defer();cfg.next.${operation}=cfg.write;cfg.action.click();cfg.action.dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name===${JSON.stringify(operation)}).length`), 1);
    assert.equal(await js('cfg.parentHandle.close().status'), 'blocked');
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'error',message:'保存失败'});`); await tick();
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.handle.isTop()&&!cfg.action.disabled&&cfg.done===0'), true);
    await js(`cfg.write=cfg.defer();cfg.next.${operation}=cfg.write;cfg.action.click();cfg.handle.dispose();cfg.later=cfg.bridge.pushModal(cfg.parentHandle,()=>cfg.dialogs.createAlertDialog('新子窗')).handle;cfg.write.resolve({status:'success',message:'后台成功'});`); await tick();
    assert.equal(await js('cfg.later.isTop()&&cfg.done===0'), true);
  });
  await test('拆分账单规则写入原 split 表，成功后回到原行管理父层且保持规则', async () => {
    await setup();
    await js(`cfg.parentHandle=cfg.bridge.openModal(()=>cfg.dialogs.createBillSplitRowsDialog({template:{id:1,headers:['Currency','Amount']},initialAmountRules:cfg.rules,restoreToken:'token-1'})).handle;
      cfg.parentOverlay=cfg.top();cfg.parentOverlay.querySelector('.bill-split-amount-rules-manage-btn').click();cfg.handle=cfg.host.getTop();cfg.overlay=cfg.top();
      cfg.write=cfg.defer();cfg.next.splitAmount=cfg.write;cfg.overlay.querySelector('[data-action="done"]').click();cfg.overlay.querySelector('[data-action="done"]').dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='splitAmount').length`), 1);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='amount').length`), 0);
    assert.equal(await js('cfg.parentHandle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'success'});`); await tick();
    assert.equal(await js('cfg.parentHandle.isTop()&&!cfg.handle.isOpen()'), true);
    assert.equal(await js('cfg.parentOverlay.querySelector(".bill-split-by-field-select").value'), '是');
    assert.deepEqual(await js(`cfg.calls.find(call=>call.name==='splitAmount').args[0]`), {templateId:1,amountSplitRules:[
      {targetField:'Credit Amount',conditionField:'Currency',conditionValue:'C',mappedField:'Amount',rowIndex:0},
      {targetField:'Debit Amount',conditionField:'Currency',conditionValue:'D',mappedField:'Amount',rowIndex:1}
    ]});
  });
  await test('手工余额后续队列和旧简单选择的后台完成不接管新窗，仍处理原结果', async () => {
    for(const operation of ['seed','simpleSelection']) {
      await setup();
      if(operation==='seed')await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({merchantId:'M001',currency:'USD'})).handle;void 0;`);
      else await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createBigAccountSelectionDialog([{label:'M001 USD',merchantId:'M001',currency:'USD'}])).handle;cfg.top().querySelector('input[type="radio"]').checked=true;void 0;`);
      await js(`cfg.write=cfg.defer();cfg.next.${operation}=cfg.write;cfg.action=cfg.top().querySelector('[data-action="done"]');cfg.action.click();cfg.action.dispatchEvent(new Event('click'));`);
      assert.equal(await js(`cfg.calls.filter(call=>call.name===${JSON.stringify(operation)}).length`),1);
      assert.equal(await js('cfg.handle.close().status'),'blocked');
      await js(`cfg.handle.dispose();cfg.newHandle=cfg.other();cfg.write.resolve({status:'success',manualBalancePromptReady:true,manualBalancePrompt:{merchantId:'M002',currency:'HKD'}});`);await tick();
      assert.equal(await js('cfg.newHandle.isTop()&&cfg.applied===1'),true);
    }
  });

  await test('手工余额覆盖确认成功后父子一起结束，下一补录项继续原队列', async () => {
    await setup();
    await js(`cfg.next.seed={status:'confirm-overwrite',contextId:'seed-context'};cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({merchantId:'M001',currency:'USD'}, {billDate:'2026-09-01',endBalance:'10'}, {index:1,total:2})).handle;
      cfg.top().querySelector('[data-action="done"]').click();`);await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'),2);
    await js(`cfg.next.seed={status:'success',manualBalancePromptReady:true,manualBalancePrompt:{merchantId:'M002',currency:'HKD'}};cfg.top().querySelector('[data-action="confirm"]').click();`);await tick();
    assert.equal(await js('cfg.handle.isOpen()'),false);
    assert.equal(await js('document.getElementById("modalRoot").children.length'),1);
    assert.match(await js('cfg.top().textContent'),/M002/);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed')[1].args`),[{contextId:'seed-context',confirmOverwrite:true}]);
  });

  // v3.2.16 D7（用户反馈 KBANK-VN）：已有上一账单日余额但首日对不上时，补录弹窗写明原因并预填已有种子，不再像关不掉的同一个空白框。
  const SEED_MISMATCH_JS = `cfg.seedMismatchPrompt={templateName:'模板 A',bankName:'模板',merchantId:'M001',currency:'VND',targetBillDate:'2026-10-01',queueIndex:1,queueTotal:1,
    seedMismatch:{seedDate:'2026-09-30',seedBalance:0,seedGenerationMethod:'人工录入',anchorBalance:0,billDate:'2026-10-01',
      creditAmount:0,debitAmount:201500,expectedBalance:-201500,statementBalances:[800000,798500]}};`;
  // v3.2.18：说明遇「。」换行、金额单独标黑；按行与金额片段取文字。
  const SEED_MISMATCH_SHAPE_JS = `(() => { const box=cfg.top().querySelector('.manual-balance-seed-mismatch');
    return { lines:[...box.querySelectorAll('.manual-balance-seed-mismatch-line')].map(node=>node.textContent),
      amounts:[...box.querySelectorAll('.manual-balance-seed-mismatch-amount')].map(node=>node.textContent) }; })()`;
  await test('已有余额对不上：补录完成后转入的弹窗写明原因并预填已有种子；改对后提交修改后的值', async () => {
    await setup();
    await js(`${SEED_MISMATCH_JS}
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({merchantId:'M001',currency:'VND',targetBillDate:'2026-10-01'})).handle;
      cfg.top().querySelector('.manual-balance-date-input').value='2026-09-30';cfg.top().querySelector('.manual-balance-amount-input').value='0';
      cfg.next.seed={status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.seedMismatchPrompt};
      cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`({title:cfg.top().querySelector('.dialog-title').textContent,
      warning:Boolean(cfg.top().querySelector('.manual-balance-seed-mismatch')),
      date:cfg.top().querySelector('.manual-balance-date-input').value,amount:cfg.top().querySelector('.manual-balance-amount-input').value,
      count:document.getElementById('modalRoot').children.length})`),
    {title:'核对上一账单日余额',warning:true,date:'2026-09-30',amount:'0',count:1});
    assert.match(await js(`cfg.top().querySelector('.manual-balance-seed-mismatch').textContent`),
      /已有 2026-09-30 的余额 0\.00（人工录入），加上 2026-10-01 收入 0\.00、支出 201,500\.00 后应为 -201,500\.00，与账单当日余额 800,000\.00、798,500\.00 都对不上/);
    assert.deepEqual(await js(SEED_MISMATCH_SHAPE_JS), {
      lines: ['已有 2026-09-30 的余额 0.00（人工录入），加上 2026-10-01 收入 0.00、支出 201,500.00 后应为 -201,500.00，与账单当日余额 800,000.00、798,500.00 都对不上。',
        '请核对上一账单日余额（可参考账单上的期初余额）后重新填写。'],
      amounts: ['0.00', '0.00', '201,500.00', '-201,500.00', '800,000.00', '798,500.00'] });
    await js(`cfg.next.seed={status:'success',message:'余额账单可导出'};cfg.top().querySelector('.manual-balance-amount-input').value='1000000';
      cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    // v3.2.17：补录请求带上界面所示的账号（与输出名称），主进程核对
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`),
      [{billDate:'2026-09-30',endBalance:'0',merchantId:'M001',currency:'VND'},
        {billDate:'2026-09-30',endBalance:'1000000',merchantId:'M001',currency:'VND',templateName:'模板 A'}]);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 0);
  });
  // v3.2.17（用户反馈 SCB-SG）：首日每笔交易一个余额（上百个）且种子日期与首日之间缺日期。
  // D1：余额只列前后各 3 个并注明总数；D3：写明缺的日期，预填首日前一天、金额留空。金额为合成数据。
  const SEED_MISMATCH_GAP_JS = `cfg.seedMismatchGapPrompt={templateName:'模板 A',bankName:'模板',merchantId:'M001',currency:'SGD',targetBillDate:'2026-11-02',queueIndex:1,queueTotal:1,
    seedMismatch:{seedDate:'2026-10-27',seedBalance:2000000.11,seedGenerationMethod:'账单里的余额',anchorBalance:2000000.11,billDate:'2026-11-02',
      creditAmount:5126.1,debitAmount:0,expectedBalance:2005126.21,
      statementBalances:Array.from({length:150},(_,i)=>2003500+i+0.05),
      missingFrom:'2026-10-28',missingTo:'2026-11-01',suggestedSeedDate:'2026-11-01'}};`;
  await test('已有余额对不上且缺日期：说明写明缺的日期、余额只列前后几个；预填首日前一天、金额留空', async () => {
    await setup();
    await js(`${SEED_MISMATCH_GAP_JS}cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.seedMismatchGapPrompt)).handle;void 0;`);
    assert.equal(await js(`cfg.top().querySelector('.manual-balance-seed-mismatch').textContent.trim()`),
      '已有 2026-10-27 的余额 2,000,000.11（账单里的余额），加上 2026-11-02 收入 5,126.10、支出 0.00 后应为 2,005,126.21，'
      + '与账单当日余额（共 150 个）2,003,500.05、2,003,501.05、2,003,502.05 … 2,003,647.05、2,003,648.05、2,003,649.05 都对不上。'
      + '2026-10-27 与 2026-11-02 之间缺 2026-10-28 ~ 2026-11-01 的账单，请先核对是否漏导了这几天的账单；'
      + '也可以直接填写 2026-11-01 的期末余额（可参考账单上的期初余额）。');
    // 日期、「（共 150 个）」不算金额；分号不换行。
    assert.deepEqual(await js(SEED_MISMATCH_SHAPE_JS), {
      lines: ['已有 2026-10-27 的余额 2,000,000.11（账单里的余额），加上 2026-11-02 收入 5,126.10、支出 0.00 后应为 2,005,126.21，'
        + '与账单当日余额（共 150 个）2,003,500.05、2,003,501.05、2,003,502.05 … 2,003,647.05、2,003,648.05、2,003,649.05 都对不上。',
      '2026-10-27 与 2026-11-02 之间缺 2026-10-28 ~ 2026-11-01 的账单，请先核对是否漏导了这几天的账单；'
        + '也可以直接填写 2026-11-01 的期末余额（可参考账单上的期初余额）。'],
      amounts: ['2,000,000.11', '5,126.10', '0.00', '2,005,126.21', '2,003,500.05', '2,003,501.05', '2,003,502.05',
        '2,003,647.05', '2,003,648.05', '2,003,649.05'] });
    assert.deepEqual(await js(`({date:cfg.top().querySelector('.manual-balance-date-input').value,amount:cfg.top().querySelector('.manual-balance-amount-input').value})`),
      {date:'2026-11-01',amount:''});
    await js(`cfg.next.seed={status:'success',message:'余额账单可导出'};cfg.top().querySelector('.manual-balance-amount-input').value='2003456.78';
      cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [{billDate:'2026-11-01',endBalance:'2003456.78',merchantId:'M001',currency:'SGD',templateName:'模板 A'}]);

    // 只缺一天：写该日与“这天”；不超过 6 个余额时全部列出。
    // 扣回余额附加值后的金额同样标黑。
    await js(`${SEED_MISMATCH_GAP_JS}Object.assign(cfg.seedMismatchGapPrompt.seedMismatch,{seedDate:'2026-10-31',missingFrom:'2026-11-01',missingTo:'2026-11-01',
      anchorBalance:1999990.11,statementBalances:[1,2,3,4,5,6]});cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.seedMismatchGapPrompt)).handle;void 0;`);
    const oneDay = await js(`cfg.top().querySelector('.manual-balance-seed-mismatch').textContent`);
    assert.match(oneDay, /与账单当日余额 1\.00、2\.00、3\.00、4\.00、5\.00、6\.00 都对不上。2026-10-31 与 2026-11-02 之间缺 2026-11-01 的账单，请先核对是否漏导了这天的账单/);
    const oneDayShape = await js(SEED_MISMATCH_SHAPE_JS);
    assert.equal(oneDayShape.lines.length, 2);
    assert.match(oneDayShape.lines[0], /^已有 2026-10-31 的余额 2,000,000\.11（账单里的余额）（扣回余额附加值后为 1,999,990\.11），/);
    assert.deepEqual(oneDayShape.amounts, ['2,000,000.11', '1,999,990.11', '5,126.10', '0.00', '2,005,126.21',
      '1.00', '2.00', '3.00', '4.00', '5.00', '6.00']);
  });
  await test('已有余额对不上、余额很多且最小窗口放大到 150% 时，说明区滚动，日期、金额与完成可见可点', async () => {
    await setup({ zoom: 1.5 });
    await js(`${SEED_MISMATCH_GAP_JS}cfg.seedMismatchGapPrompt.seedMismatch.missingFrom='';cfg.seedMismatchGapPrompt.seedMismatch.missingTo='';
      cfg.seedMismatchGapPrompt.seedMismatch.suggestedSeedDate='2026-10-27';
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.seedMismatchGapPrompt)).handle;void 0;`);
    await layout.settle();
    const geometry = await js(`(() => {
      const card=cfg.top().querySelector('.manual-balance-card'), context=card.querySelector('.manual-balance-context'), rect=card.getBoundingClientRect();
      const visible = (selector) => { const r=card.querySelector(selector).getBoundingClientRect();
        return r.height>0 && r.top>=rect.top && r.bottom<=rect.bottom && r.bottom<=innerHeight; };
      return { fits: rect.bottom<=innerHeight, contextScrolls: context.scrollHeight>context.clientHeight, cardScrolls: card.scrollHeight>card.clientHeight+1,
        date: visible('.manual-balance-date-input'), amount: visible('.manual-balance-amount-input'), done: visible('[data-action="done"]') };
    })()`);
    assert.deepEqual(geometry, { fits: true, contextScrolls: true, cardScrolls: false, date: true, amount: true, done: true });
    // v3.2.18：说明与「第 X 个账号」同为 14px；每句一行。v3.2.30：提示框内全部为正文色，金额加粗区分。
    const styleJs = `(() => { const card=cfg.top().querySelector('.manual-balance-card'), cs=(selector)=>getComputedStyle(card.querySelector(selector));
      const progress=cs('.manual-balance-progress'), warning=cs('.manual-balance-seed-mismatch'), line=cs('.manual-balance-seed-mismatch-line'), amount=cs('.manual-balance-seed-mismatch-amount');
      return { progressSize: progress.fontSize, warningSize: warning.fontSize, lineDisplay: line.display,
        allText: [warning,line,amount].every((item)=>item.color===progress.color), amountBold: Number(amount.fontWeight)>Number(line.fontWeight), boxed: warning.backgroundColor!==cs('.manual-balance-context').backgroundColor }; })()`;
    const style = await js(styleJs);
    assert.deepEqual(style, { progressSize: '14px', warningSize: '14px', lineDisplay: 'block', allText: true, amountBold: true, boxed: true });
    await layout.evidence('manual-balance-seed-mismatch-150', { geometry, style });
    await js(`cfg.next.seed={status:'success',message:'余额账单可导出'};void 0;`);
    await layout.click('.manual-balance-card [data-action="done"]'); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [{billDate:'2026-10-27',endBalance:'2000000.11',merchantId:'M001',currency:'SGD',templateName:'模板 A'}]);

    // 100% 浅色 / 深色：深色模式下文字随正文色变浅，金额仍靠加粗区分。
    for (const theme of ['light', 'dark']) {
      await setup({ theme });
      await js(`${SEED_MISMATCH_GAP_JS}cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.seedMismatchGapPrompt)).handle;void 0;`);
      await layout.settle();
      const themeStyle = await js(styleJs);
      assert.deepEqual(themeStyle, { progressSize: '14px', warningSize: '14px', lineDisplay: 'block', allText: true, amountBold: true, boxed: true }, theme);
      await layout.evidence(`manual-balance-seed-mismatch-${theme}`, { style: themeStyle });
    }
  });
  await test('缺余额的普通补录弹窗不显示对不上说明，输入为空', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({merchantId:'M001',currency:'VND',targetBillDate:'2026-10-01'})).handle;void 0;`);
    assert.deepEqual(await js(`({title:cfg.top().querySelector('.dialog-title').textContent,
      warning:Boolean(cfg.top().querySelector('.manual-balance-seed-mismatch')),
      date:cfg.top().querySelector('.manual-balance-date-input').value,amount:cfg.top().querySelector('.manual-balance-amount-input').value})`),
    {title:'补录上一账单日余额',warning:false,date:'',amount:''});
  });

  // v3.2.17：补录余额「导入余额文件」→ 余额确认 → 逐个账号沿用补录保存
  const IMPORT_PROMPT_JS = `cfg.importPrompt={templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01',queueIndex:1,queueTotal:2,
      pendingAccounts:[{merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01'},{merchantId:'M002',currency:'EUR',targetBillDate:'2026-10-02'}]};
    cfg.secondPrompt={...cfg.importPrompt,merchantId:'M002',currency:'EUR',targetBillDate:'2026-10-02',queueIndex:2};
    cfg.importResult={status:'success',fileName:'余额.xlsx',skippedRowCount:1,matchedCount:1,manualCount:1,accounts:[
      {merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01',billDate:'2026-09-30',endBalance:1234.5,source:'file',reason:''},
      {merchantId:'M002',currency:'EUR',targetBillDate:'2026-10-02',billDate:'',endBalance:null,source:'manual',reason:'文件中没有该账号'}]};
    cfg.view=()=>({title:cfg.top().querySelector('.dialog-title').textContent,
      manualHidden:cfg.top().querySelector('[data-view="manual"]').hidden,confirmHidden:cfg.top().querySelector('[data-view="confirm"]').hidden});
    cfg.rows=()=>[...cfg.top().querySelectorAll('.manual-balance-confirm-table tbody tr')];
    cfg.fillRow=(index,date,amount)=>{const row=cfg.rows()[index];row.querySelector('.manual-balance-confirm-date').value=date;row.querySelector('.manual-balance-confirm-amount').value=amount;};
    cfg.openImport=()=>{cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.importPrompt)).handle;};
    cfg.importFile=()=>{cfg.next.balanceImport=cfg.importResult;cfg.top().querySelector('[data-action="import-balance-file"]').click();};
    cfg.seedQueue=[];cfg.api.files.saveBalanceSeed=payload=>cfg.invoke('seed',[payload],cfg.seedQueue.length?cfg.seedQueue.shift():{status:'success'});
    void 0;`;
  // v3.2.22：核对弹窗（seedMismatch）也显示导入按钮，没有待补录清单时清单为当前账号。
  await test('导入余额文件出现在带待补录清单的普通补录弹窗与核对弹窗；断档、普通补录无清单时不出现', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();void 0;`);
    const importShape = `({import:Boolean(cfg.top().querySelector('[data-action="import-balance-file"]')),
      footer:cfg.top().querySelector('[data-view="manual"] .dialog-actions').className,confirmHidden:cfg.view().confirmHidden})`;
    assert.deepEqual(await js(importShape), {import:true,footer:'dialog-actions left-right',confirmHidden:true});
    for (const variant of [
      `{...cfg.importPrompt,seedMismatch:{seedDate:'2026-09-30',anchorBalance:0,statementBalances:[]}}`,
      `{templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01',seedMismatch:{seedDate:'2026-09-30',anchorBalance:0,statementBalances:[]}}`
    ]) {
      await js(`cfg.host.closeTop();cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(${variant}));void 0;`);
      assert.deepEqual(await js(importShape), {import:true,footer:'dialog-actions left-right',confirmHidden:true});
      assert.equal(await js(`cfg.top().querySelector('.dialog-title').textContent`), '核对上一账单日余额');
    }
    for (const variant of [
      `{...cfg.importPrompt,pendingAccounts:[]}`,
      `{templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01'}`
    ]) {
      await js(`cfg.host.closeTop();cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(${variant}));void 0;`);
      assert.equal(await js(`Boolean(cfg.top().querySelector('[data-action="import-balance-file"]'))||Boolean(cfg.top().querySelector('[data-view="confirm"]'))`), false);
    }
    await js(`cfg.host.closeTop();cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({...cfg.importPrompt,reason:'gap',gapKey:'K1',gaps:[]},{}, {gapConfirmed:true}));void 0;`);
    assert.equal(await js(`Boolean(cfg.top().querySelector('[data-action="import-balance-file"]'))`), false);
    assert.equal(await js(`Boolean(cfg.top().querySelector('[data-action="skip-gap"]'))`), true);
  });
  await test('导入后转为余额确认：提取到的预填、提取不到的标为需手工录入；返回保留手工草稿；取消选择不切换', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.top().querySelector('.manual-balance-date-input').value='2026-09-29';
      cfg.top().querySelector('.manual-balance-amount-input').value='7';cfg.top().querySelector('[data-action="import-balance-file"]').click();`); await tick();
    assert.deepEqual(await js('cfg.view()'), {title:'补录上一账单日余额',manualHidden:false,confirmHidden:true});
    await js('cfg.importFile();'); await tick();
    assert.deepEqual(await js('cfg.view()'), {title:'余额确认',manualHidden:true,confirmHidden:false});
    assert.deepEqual(await js(`cfg.rows().map(row=>({manual:row.classList.contains('is-manual'),cells:[...row.cells].slice(0,3).map(cell=>cell.textContent.trim()),
      date:row.querySelector('.manual-balance-confirm-date').value,amount:row.querySelector('.manual-balance-confirm-amount').value,source:row.cells[5].textContent.replace(/\\s+/g,'')}))`), [
      {manual:false,cells:['M001','USD','2026-10-01'],date:'2026-09-30',amount:'1234.5',source:'来自文件'},
      {manual:true,cells:['M002','EUR','2026-10-02'],date:'',amount:'',source:'需手工录入文件中没有该账号'}
    ]);
    assert.match(await js(`cfg.top().querySelector('[data-role="confirm-summary"]').textContent`), /已从 余额\.xlsx 提取 1 个账号的余额，1 个需手工录入；文件中 1 行/);
    assert.equal(await js(`cfg.top().querySelector('.manual-balance-card').classList.contains('manual-balance-card--confirm')`), true);
    await js(`cfg.top().querySelector('[data-action="confirm-back"]').click();`);
    assert.deepEqual(await js('cfg.view()'), {title:'补录上一账单日余额',manualHidden:false,confirmHidden:true});
    assert.deepEqual(await js(`[cfg.top().querySelector('.manual-balance-date-input').value,cfg.top().querySelector('.manual-balance-amount-input').value]`), ['2026-09-29','7']);
    assert.equal(await js(`cfg.top().querySelector('.manual-balance-card').classList.contains('manual-balance-card--confirm')`), false);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 0);
  });
  await test('余额确认：日期或余额未填、日期不早于当前账单日期时标红不提交', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.rows().map(row=>row.classList.contains('is-invalid'))`), [false,true]);
    assert.match(await js(`cfg.top().querySelector('[data-role="confirm-message"]').textContent`), /有 1 个账号/);
    await js(`cfg.fillRow(1,'2026-10-02','88');cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick();
    assert.equal(await js(`cfg.rows()[1].title`), '上一账单日日期必须早于当前账单日期');
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 0);
  });
  await test('余额确认后按主进程提示逐个保存清单内账号并带上账号；保存中不能关闭；全部完成后关闭', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.fillRow(1,'2026-10-01','88');cfg.first=cfg.defer();cfg.seedQueue=[cfg.first.promise,{status:'success',message:'余额账单可导出'}];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick();
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('[data-action]')].map(button=>button.disabled)`), [true,true,true,true]);
    assert.match(await js(`cfg.top().querySelector('[data-role="confirm-message"]').textContent`), /正在保存第 1 \/ 2 个账号/);
    await js(`cfg.first.resolve({status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt});`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [
      {billDate:'2026-09-30',endBalance:'1234.5',merchantId:'M001',currency:'USD',templateName:'模板 A'},
      {billDate:'2026-10-01',endBalance:'88',merchantId:'M002',currency:'EUR',templateName:'模板 A'}
    ]);
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 0);
    assert.equal(await js('cfg.applied'), 2);
  });
  await test('余额确认后遇到清单外账号、断档或校验失败即停下，交回原补录流程', async () => {
    for (const [label, firstResult, expectedText, expectedDraft] of [
      ['清单外账号', `{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:{...cfg.importPrompt,merchantId:'M003',currency:'JPY',queueIndex:3}}`, /M003/, ['','']],
      ['校验失败', `{status:'manual-balance-invalid',message:'请输入有效的上一账单日余额',manualBalancePromptReady:true,manualBalancePrompt:cfg.importPrompt}`, /M001/, ['2026-09-30','1234.5']]
    ]) {
      await setup();
      await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
      await js(`cfg.fillRow(1,'2026-10-01','88');cfg.seedQueue=[${firstResult}];cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
      assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 1, label);
      assert.equal(await js('document.getElementById("modalRoot").children.length'), 1, label);
      assert.equal(await js(`cfg.top().querySelector('.dialog-title').textContent`), '补录上一账单日余额', label);
      assert.match(await js(`cfg.top().querySelector('[data-view="manual"]').textContent`), expectedText, label);
      assert.deepEqual(await js(`[cfg.top().querySelector('.manual-balance-date-input').value,cfg.top().querySelector('.manual-balance-amount-input').value]`), expectedDraft, label);
    }
  });
  await test('余额确认账号较多且最小窗口放大到 150% 时，表格滚动、卡片不出窗口，返回与确认可见可点', async () => {
    await setup({ zoom: 1.5 });
    await js(`${IMPORT_PROMPT_JS}
      cfg.importResult.accounts=Array.from({length:20},(_,i)=>({merchantId:'62220000000000'+String(i).padStart(2,'0'),currency:'USD',targetBillDate:'2026-10-01',
        billDate:i%3?'2026-09-30':'',endBalance:i%3?123456789.12:null,source:i%3?'file':'manual',reason:i%3?'':'文件中 2026-09-30 有多个不同余额'}));
      cfg.openImport();cfg.importFile();`);
    await tick();
    await layout.settle();
    const geometry = await js(`(() => {
      const card=cfg.top().querySelector('.manual-balance-card'), wrap=card.querySelector('.manual-balance-confirm-table-wrap'),
        body=card.querySelector('.manual-balance-confirm-body'), rect=card.getBoundingClientRect();
      return { fits: rect.bottom<=innerHeight && rect.right<=innerWidth && rect.left>=0,
        scrolls: wrap.scrollHeight>wrap.clientHeight || body.scrollHeight>body.clientHeight,
        buttons: [...card.querySelectorAll('[data-view="confirm"] .dialog-actions button')].map(button => {
          const r=button.getBoundingClientRect(); return r.top>=rect.top && r.bottom<=rect.bottom && r.right<=rect.right; }) };
    })()`);
    assert.deepEqual(geometry, { fits: true, scrolls: true, buttons: [true, true] });
    await tipsCheck.checkLabelTips(`cfg.top().querySelector('[data-view="confirm"]')`, [['上一账单日余额', '余额按人工补录的原值保存（不含余额附加值）。']], { evidence: 'manual-balance-confirm-tips' });
    await layout.click('.manual-balance-card [data-action="confirm-back"]');
    assert.equal(await js(`cfg.top().querySelector('.dialog-title').textContent`), '补录上一账单日余额');
  });
  await test('余额确认连续保存中途 IPC 异常：提示失败、解除锁定；再点确认从已确认的下一个账号接着保存', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.fillRow(1,'2026-10-01','88');
      cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt},Promise.reject(new Error('IPC 中断'))];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.match(await js('cfg.top().textContent'), /余额补录失败：IPC 中断/);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('[data-view="confirm"] [data-action]')].map(button=>button.disabled)`), [false,false]);
    await js(`cfg.seedQueue=[{status:'success',message:'余额账单可导出'}];cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0].merchantId)`), ['M001','M002','M002']);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 0);
  });
  // Codex 审查 P1-1：部分保存成功后失败，【返回】不能回到旧账号的表单（否则旧账号的值会写到主进程当前账号）。
  await test('余额确认部分保存成功后中途失败，返回时按主进程当前提示重建补录弹窗，完成带当前账号', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.fillRow(1,'2026-10-01','88');
      cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt},Promise.reject(new Error('IPC 中断'))];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    await js('cfg.host.closeTop();');
    await js(`cfg.top().querySelector('[data-action="confirm-back"]').click();`); await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
    assert.equal(await js(`cfg.top().querySelector('.dialog-title').textContent`), '补录上一账单日余额');
    assert.match(await js(`cfg.top().querySelector('.manual-balance-context-account').textContent`), /M002/);
    assert.deepEqual(await js(`[cfg.top().querySelector('.manual-balance-date-input').value,cfg.top().querySelector('.manual-balance-amount-input').value]`), ['','']);
    await js(`cfg.top().querySelector('.manual-balance-date-input').value='2026-10-01';cfg.top().querySelector('.manual-balance-amount-input').value='5';
      cfg.seedQueue=[{status:'success'}];cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').at(-1).args[0]`),
      {billDate:'2026-10-01',endBalance:'5',merchantId:'M002',currency:'EUR',templateName:'模板 A'});
  });
  // Codex 审查 P1-2：重试不重提已保存账号；下一分组（输出名称不同）的同号账号不自动保存。
  await test('余额确认重试不重提已保存账号；下一分组同号账号停下交回手工补录', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.fillRow(1,'2026-10-01','88');
      cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt},Promise.reject(new Error('IPC 中断'))];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    await js('cfg.host.closeTop();');
    await js(`cfg.otherGroupPrompt={...cfg.importPrompt,templateName:'模板 B',queueIndex:1,queueTotal:1,pendingAccounts:[{merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01'}]};
      cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.otherGroupPrompt}];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0].merchantId+'/'+call.args[0].templateName)`),
      ['M001/模板 A','M002/模板 A','M002/模板 A']);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
    assert.equal(await js(`cfg.top().querySelector('.dialog-title').textContent`), '补录上一账单日余额');
    assert.deepEqual(await js(`[cfg.top().querySelector('.manual-balance-date-input').value,cfg.top().querySelector('.manual-balance-amount-input').value]`), ['','']);
  });
  // Codex 审查 P2-4：主进程按账号核对拒绝时带回当前提示，按当前账号重新打开且不带入原账号草稿。
  await test('待补录账号已变化：按主进程带回的当前提示重新打开补录，不预填原账号的值', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.fillRow(1,'2026-10-01','88');
      cfg.seedQueue=[{status:'manual-balance-invalid',errorCode:'BALANCE_SEED_ACCOUNT_CHANGED',message:'待补录账号已变化',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt}];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
    assert.match(await js(`cfg.top().querySelector('.manual-balance-context-account').textContent`), /M002/);
    assert.deepEqual(await js(`[cfg.top().querySelector('.manual-balance-date-input').value,cfg.top().querySelector('.manual-balance-amount-input').value]`), ['','']);
  });
  // Codex 审查 P2-5：小额余额预填为普通小数，不写成指数。
  await test('余额确认预填小额余额为普通小数', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.importResult.accounts[0].endBalance=0.0000001;cfg.importResult.accounts[1]={...cfg.importResult.accounts[1],billDate:'2026-09-30',endBalance:-2.5e-8,source:'file',reason:''};
      cfg.openImport();cfg.importFile();`); await tick();
    assert.deepEqual(await js(`cfg.rows().map(row=>row.querySelector('.manual-balance-confirm-amount').value)`), ['0.0000001','-0.000000025']);
  });
  // Codex 审查第四轮 P2：部分保存失败后，已保存行只读并标「已保存」，重试只提交其余账号。
  await test('余额确认部分保存后失败：已保存行只读并标为已保存，未保存行可改，重试只提交未保存账号', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.fillRow(1,'2026-10-01','88');
      cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt},Promise.reject(new Error('IPC 中断'))];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js(`cfg.rows().map(row=>({saved:row.classList.contains('is-saved'),
      disabled:[...row.querySelectorAll('input')].map(input=>input.disabled)}))`), [
      {saved:true,disabled:[true,true]},
      {saved:false,disabled:[false,false]}
    ]);
    assert.equal(await js(`cfg.rows()[0].cells[5].textContent.trim()`), '已保存');
    await js(`cfg.fillRow(1,'2026-10-01','99');cfg.seedQueue=[{status:'success'}];cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0].merchantId+':'+call.args[0].endBalance)`),
      ['M001:1234.5','M002:88','M002:99']);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 0);
  });
  // release/v3.2.17 Codex 审查 P2：保存被准入拒绝（busy，如数据库空闲整理尚未退出）时种子未写入，
  //   不能标为已保存，也不能清状态、关弹窗；保留确认视图与未保存行，稍后重试接着保存。
  await test('余额确认连续保存遇到 busy：该账号不标已保存，保留确认视图与草稿；重试接着保存', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.importFile();`); await tick();
    await js(`cfg.fillRow(1,'2026-10-01','88');
      cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt},{status:'busy',message:'数据库正在整理'}];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 2);
    assert.match(await js('cfg.top().textContent'), /余额尚未保存：数据库正在整理/);
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.handle.isOpen()'), true);
    assert.deepEqual(await js('cfg.view()'), {title:'余额确认',manualHidden:true,confirmHidden:false});
    assert.deepEqual(await js(`cfg.rows().map(row=>({saved:row.classList.contains('is-saved'),
      values:[...row.querySelectorAll('input')].map(input=>[input.value,input.disabled])}))`), [
      {saved:true,values:[['2026-09-30',true],['1234.5',true]]},
      {saved:false,values:[['2026-10-01',false],['88',false]]}
    ]);
    assert.match(await js(`cfg.top().querySelector('[data-role="confirm-message"]').textContent`), /余额尚未保存/);
    assert.equal(await js('cfg.applied'), 1);
    await js(`cfg.seedQueue=[{status:'success'}];cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0].merchantId+':'+call.args[0].endBalance)`),
      ['M001:1234.5','M002:88','M002:88']);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 0);
  });
  // v3.2.21：补录后重算遇到渠道余额终态错误（主进程已清除待补录提示，明细已由 applyStatementResult 弹窗列出）：
  //   关闭已失效的补录窗口，不再弹出摘要
  await test('手工补录后重算遇到渠道余额错误：关闭已失效的补录窗口，不再弹摘要', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01'})).handle;
      cfg.top().querySelector('.manual-balance-date-input').value='2026-09-30';cfg.top().querySelector('.manual-balance-amount-input').value='1000';
      cfg.next.seed={status:'error',errorCode:'CHANNEL_BALANCE_ROWS_INCOMPLETE',message:'渠道「SCB-GB」出余额的子模板有交易缺少账单日期或 MerchantId',
        detailLines:['文件「b.xlsx」（子模板「STANCHART-UK」）第2行：缺少 MerchantId（账单日期：2026-09-01）']};
      cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),applied:cfg.applied,count:document.getElementById('modalRoot').children.length})`),
      {open:false,applied:1,count:0});
  });
  await test('手工补录完成遇到 busy：保留弹窗与已填日期、余额，不清状态；重试成功后关闭', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({templateName:'模板 A',merchantId:'M001',currency:'VND',targetBillDate:'2026-10-01'})).handle;
      cfg.top().querySelector('.manual-balance-date-input').value='2026-09-30';cfg.top().querySelector('.manual-balance-amount-input').value='1000';
      cfg.next.seed={status:'busy',message:'数据库正在整理'};cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 2);
    assert.match(await js('cfg.top().textContent'), /余额尚未保存：数据库正在整理/);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),applied:cfg.applied,date:cfg.top().querySelector('.manual-balance-date-input').value,
      amount:cfg.top().querySelector('.manual-balance-amount-input').value,doneDisabled:cfg.top().querySelector('[data-action="done"]').disabled})`),
    {open:true,applied:0,date:'2026-09-30',amount:'1000',doneDisabled:false});
    await js(`cfg.next.seed={status:'success'};cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 2);
  });
  // release 审查：账号或币种含 @@ 的两个账户（X@@Y / USD 与 X / Y@@USD）在确认清单中各占一行，连续补录各自提交自己的余额
  await test('余额确认：账号或币种含 @@ 的两个账户各自提交自己的余额', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}
      cfg.importPrompt={...cfg.importPrompt,merchantId:'X@@Y',currency:'USD',pendingAccounts:[
        {merchantId:'X@@Y',currency:'USD',targetBillDate:'2026-10-01'},{merchantId:'X',currency:'Y@@USD',targetBillDate:'2026-10-02'}]};
      cfg.secondPrompt={...cfg.importPrompt,merchantId:'X',currency:'Y@@USD',targetBillDate:'2026-10-02',queueIndex:2};
      cfg.importResult={status:'success',fileName:'余额.xlsx',skippedRowCount:0,matchedCount:2,manualCount:0,accounts:[
        {merchantId:'X@@Y',currency:'USD',targetBillDate:'2026-10-01',billDate:'2026-09-30',endBalance:20,source:'file',reason:''},
        {merchantId:'X',currency:'Y@@USD',targetBillDate:'2026-10-02',billDate:'2026-10-01',endBalance:100,source:'file',reason:''}]};
      cfg.openImport();cfg.importFile();`); await tick();
    assert.deepEqual(await js(`cfg.rows().map(row=>row.querySelector('.manual-balance-confirm-amount').value)`), ['20','100']);
    await js(`cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt},{status:'success',message:'余额账单可导出'}];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>[call.args[0].merchantId,call.args[0].currency,call.args[0].billDate,call.args[0].endBalance])`),
      [['X@@Y','USD','2026-09-30','20'],['X','Y@@USD','2026-10-01','100']]);
  });
  await test('导入余额文件失败时提示原因，停留在手工补录视图', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}cfg.openImport();cfg.next.balanceImport={status:'error',message:'余额文件缺少列：期末余额',detailLines:['需要表头']};
      cfg.top().querySelector('[data-action="import-balance-file"]').click();`); await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 2);
    assert.match(await js('cfg.top().textContent'), /导入余额文件失败：余额文件缺少列：期末余额/);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js('cfg.view()'), {title:'补录上一账单日余额',manualHidden:false,confirmHidden:true});
  });

  // v3.2.22：同一账号同一账单日有多个不同余额 → 先弹「选择余额」单选（附余额来源、余额获取方式），选定后进入余额确认。金额为合成数据。
  const CHOICE_RESULT_JS = `cfg.choiceResult={status:'success',fileName:'银行原始日终余额信息.xlsx',skippedRowCount:0,matchedCount:0,choiceCount:1,manualCount:1,
      bankName:'模板',location:'',accounts:[
      {merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01',billDate:'2026-09-30',endBalance:null,source:'choice',reason:'',choices:[
        {rowNumber:3,billDate:'2026-09-30',bankName:'模板',location:'',currency:'USD',merchantId:'M001',endBalance:1000.5,balanceSource:'银行直连',balanceMethod:'接口'},
        {rowNumber:5,billDate:'2026-09-30',bankName:'模板',location:'',currency:'USD',merchantId:'M001',endBalance:1200,balanceSource:'人工上传',balanceMethod:''}]},
      {merchantId:'M002',currency:'EUR',targetBillDate:'2026-10-02',billDate:'',endBalance:null,source:'manual',reason:'文件中没有该账号'}]};void 0;`;
  await test('导入余额文件遇同日多个余额：弹选择余额，未选不能确认，选定后进入余额确认并标为已选择', async () => {
    await setup();
    await js(`${IMPORT_PROMPT_JS}${CHOICE_RESULT_JS}cfg.openImport();cfg.next.balanceImport=cfg.choiceResult;
      cfg.top().querySelector('[data-action="import-balance-file"]').click();`); await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 2);
    assert.equal(await js(`cfg.top().querySelector('.dialog-title').textContent`), '选择余额');
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('.balance-file-choice-table thead th')].map(th=>th.textContent)`),
      ['选择','期末余额','余额来源','余额获取方式','账单日期','银行名','开户地','币种','银行账户号','行号']);
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('.balance-file-choice-row')].map(row=>[...row.cells].slice(1).map(cell=>cell.textContent.trim()))`), [
      ['1000.5','银行直连','接口','2026-09-30','模板','-','USD','M001','3'],
      ['1200','人工上传','-','2026-09-30','模板','-','USD','M001','5']
    ]);
    // 未选择就确认：提示并标红，不关闭、不切换。
    await js(`cfg.top().querySelector('[data-action="choice-confirm"]').click();`);
    assert.match(await js(`cfg.top().querySelector('[data-role="choice-message"]').textContent`), /还有 1 个账号未选择余额/);
    assert.equal(await js(`cfg.top().querySelector('.balance-file-choice-group').classList.contains('is-invalid')`), true);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 2);
    // 点整行即选中；确认后回到补录窗口的余额确认视图。
    await js(`cfg.top().querySelectorAll('.balance-file-choice-row')[1].cells[2].click();cfg.top().querySelector('[data-action="choice-confirm"]').click();`); await tick();
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
    assert.deepEqual(await js('cfg.view()'), {title:'余额确认',manualHidden:true,confirmHidden:false});
    assert.deepEqual(await js(`cfg.rows().map(row=>({date:row.querySelector('.manual-balance-confirm-date').value,amount:row.querySelector('.manual-balance-confirm-amount').value,
      source:row.cells[5].textContent.replace(/\\s+/g,'')}))`), [
      {date:'2026-09-30',amount:'1200',source:'已选择已从同日2条中选择第5行（余额来源：人工上传）'},
      {date:'',amount:'',source:'需手工录入文件中没有该账号'}
    ]);
    assert.match(await js(`cfg.top().querySelector('[data-role="confirm-summary"]').textContent`),
      /已从 银行原始日终余额信息\.xlsx 提取 1 个账号的余额（其中 1 个从同日多个余额中选择），1 个需手工录入/);
    await js(`cfg.fillRow(1,'2026-10-01','88');cfg.seedQueue=[{status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.secondPrompt},{status:'success',message:'余额账单可导出'}];
      cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [
      {billDate:'2026-09-30',endBalance:'1200',merchantId:'M001',currency:'USD',templateName:'模板 A'},
      {billDate:'2026-10-01',endBalance:'88',merchantId:'M002',currency:'EUR',templateName:'模板 A'}
    ]);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 0);
  });
  await test('选择余额点取消或关闭：放弃本次导入，停在手工补录视图且不写余额', async () => {
    for (const selector of ['[data-action="choice-cancel"]', '.icon-close']) {
      await setup();
      await js(`${IMPORT_PROMPT_JS}${CHOICE_RESULT_JS}cfg.openImport();cfg.top().querySelector('.manual-balance-amount-input').value='7';
        cfg.next.balanceImport=cfg.choiceResult;cfg.top().querySelector('[data-action="import-balance-file"]').click();`); await tick();
      await js(`cfg.top().querySelector('.balance-file-choice-radio').click();cfg.top().querySelector('${selector}').click();`); await tick();
      assert.equal(await js('document.getElementById("modalRoot").children.length'), 1, selector);
      assert.deepEqual(await js('cfg.view()'), {title:'补录上一账单日余额',manualHidden:false,confirmHidden:true}, selector);
      assert.equal(await js(`cfg.top().querySelector('.manual-balance-amount-input').value`), '7', selector);
      assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 0, selector);
      // 再次导入仍可用（未锁定）。
      assert.equal(await js(`cfg.top().querySelector('[data-action="import-balance-file"]').disabled`), false, selector);
    }
  });
  await test('选择余额账号与候选较多且最小窗口放大到 150% 时，正文滚动、卡片不出窗口，确认与取消可见可点；深浅色可读', async () => {
    const MANY_CHOICES_JS = `${CHOICE_RESULT_JS}cfg.choiceResult.accounts=Array.from({length:4},(_,a)=>({merchantId:'62220212345678'+a,currency:'USD',targetBillDate:'2026-10-01',
        billDate:'2026-09-30',endBalance:null,source:'choice',reason:'',choices:Array.from({length:3},(_,c)=>({rowNumber:2+a*3+c,billDate:'2026-09-30',
          bankName:'Standard Chartered Bank',location:'Singapore',currency:'USD',merchantId:'62220212345678'+a,endBalance:1234567.89+c,
          balanceSource:['网银账单','银行直连','人工上传'][c],balanceMethod:['手工导入','API','邮件'][c]}))}));
      cfg.choiceResult.choiceCount=4;cfg.choiceResult.manualCount=0;`;
    const openChoice = `${IMPORT_PROMPT_JS}${MANY_CHOICES_JS}cfg.openImport();cfg.next.balanceImport=cfg.choiceResult;
      cfg.top().querySelector('[data-action="import-balance-file"]').click();`;
    const geometryJs = `(() => {
      const card=cfg.top().querySelector('.balance-file-choice-card'), body=card.querySelector('.balance-file-choice-body'), rect=card.getBoundingClientRect();
      const visible = (selector) => { const r=card.querySelector(selector).getBoundingClientRect();
        return r.height>0 && r.top>=rect.top && r.bottom<=rect.bottom && r.bottom<=innerHeight && r.right<=innerWidth; };
      return { fits: rect.bottom<=innerHeight && rect.right<=innerWidth, bodyScrolls: body.scrollHeight>body.clientHeight,
        confirm: visible('[data-action="choice-confirm"]'), cancel: visible('[data-action="choice-cancel"]'), close: visible('.icon-close'),
        decisionColumns: [...card.querySelector('.balance-file-choice-row').cells].slice(0,4).every((td)=>{ const r=td.getBoundingClientRect(), w=td.closest('.balance-file-choice-table-wrap').getBoundingClientRect();
          return r.width>0 && r.left>=w.left && r.right<=w.right; }) };
    })()`;
    await setup({ zoom: 1.5 });
    await js(openChoice); await tick();
    await layout.settle();
    const geometry = await js(geometryJs);
    assert.deepEqual(geometry, { fits: true, bodyScrolls: true, confirm: true, cancel: true, close: true, decisionColumns: true });
    await layout.evidence('balance-file-choice-150', { geometry });
    // 只漏选第一个账号、正文滚到底再确认：提示在常驻按钮栏里可见，正文滚回第一个未选的账号并聚焦
    await js(`cfg.top().querySelectorAll('.balance-file-choice-group').forEach((group,index)=>{if(index)group.querySelectorAll('.balance-file-choice-row')[1].click();});
      const body=cfg.top().querySelector('.balance-file-choice-body'); body.scrollTop=body.scrollHeight;`);
    await layout.settle();
    assert.equal(await js(`(() => { const body=cfg.top().querySelector('.balance-file-choice-body'), g=cfg.top().querySelector('.balance-file-choice-group').getBoundingClientRect();
      return g.bottom<=body.getBoundingClientRect().top; })()`), true, '前提：第一个账号已滚出正文可见区');
    await layout.click('.balance-file-choice-card [data-action="choice-confirm"]');
    await layout.settle();
    const missingState = await js(`(() => { const card=cfg.top().querySelector('.balance-file-choice-card'), body=card.querySelector('.balance-file-choice-body').getBoundingClientRect();
      const message=card.querySelector('[data-role="choice-message"]'), m=message.getBoundingClientRect();
      const first=card.querySelector('.balance-file-choice-group.is-invalid'), f=first.getBoundingClientRect();
      return { text: message.textContent, inActions: Boolean(message.closest('.dialog-actions')),
        messageVisible: !message.hidden && m.height>0 && m.top>=0 && m.bottom<=innerHeight && m.left>=0 && m.right<=innerWidth,
        firstInvalidIndex: first.dataset.groupIndex, firstInvalidInView: f.top<body.bottom && f.bottom>body.top,
        titleVisible: (() => { const t=first.querySelector('.balance-file-choice-title').getBoundingClientRect(); return t.top>=body.top && t.bottom<=body.bottom; })(),
        focusInFirstInvalid: first.contains(document.activeElement) && document.activeElement.classList.contains('balance-file-choice-radio') }; })()`);
    assert.deepEqual(missingState, { text: '还有 1 个账号未选择余额（已标红）', inActions: true, messageVisible: true,
      firstInvalidIndex: '0', firstInvalidInView: true, titleVisible: true, focusInFirstInvalid: true });
    await layout.evidence('balance-file-choice-150-missing', { missingState });
    // 补选后提示同步重算：全部未选确认（4 个）→ 点选一个变 3 个 → 键盘切换选中其余后提示隐藏、红框清除
    await setup();
    await js(openChoice); await tick();
    await js(`cfg.top().querySelector('[data-action="choice-confirm"]').click();`);
    const missingInfo = `[cfg.top().querySelector('[data-role="choice-message"]').hidden, cfg.top().querySelector('[data-role="choice-message"]').textContent,
      cfg.top().querySelectorAll('.balance-file-choice-group.is-invalid').length]`;
    assert.deepEqual(await js(missingInfo), [false, '还有 4 个账号未选择余额（已标红）', 4]);
    await js(`cfg.top().querySelectorAll('.balance-file-choice-group')[2].querySelectorAll('.balance-file-choice-row')[0].click();`);
    assert.deepEqual(await js(missingInfo), [false, '还有 3 个账号未选择余额（已标红）', 3]);
    await js(`[0,1,3].forEach((i)=>{ const radio=cfg.top().querySelectorAll('.balance-file-choice-group')[i].querySelector('.balance-file-choice-radio');
      radio.checked=true; radio.dispatchEvent(new Event('change',{bubbles:true})); });`);
    assert.deepEqual((await js(missingInfo)).filter((_value, index) => index !== 1), [true, 0]);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 2, '只同步提示，不自动提交');
    for (const theme of ['light', 'dark']) {
      await setup({ theme });
      await js(openChoice); await tick();
      await js(`cfg.top().querySelectorAll('.balance-file-choice-group').forEach((group,index)=>{if(index)group.querySelectorAll('.balance-file-choice-row')[1].click();});
        cfg.top().querySelector('[data-action="choice-confirm"]').click();`);
      await layout.settle();
      const style = await js(`(() => { const card=cfg.top().querySelector('.balance-file-choice-card'), cs=(node)=>getComputedStyle(node);
        const chosen=card.querySelector('.balance-file-choice-row:has(.balance-file-choice-radio:checked) td'), plain=card.querySelector('.balance-file-choice-group .balance-file-choice-row td');
        return { chosenHighlighted: cs(chosen).backgroundColor!==cs(plain).backgroundColor, cardText: cs(card).color!==cs(card).backgroundColor,
          invalidMarked: card.querySelector('.balance-file-choice-group').classList.contains('is-invalid') }; })()`);
      assert.deepEqual(style, { chosenHighlighted: true, cardText: true, invalidMarked: true }, theme);
      await layout.evidence(`balance-file-choice-${theme}`, { style });
    }
  });
  await test('核对弹窗导入余额文件：没有待补录清单也可导入当前账号，确认后保存并关闭', async () => {
    await setup();
    await js(`cfg.checkPrompt={templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01',queueIndex:1,queueTotal:1,
        seedMismatch:{seedDate:'2026-09-30',seedBalance:0,seedGenerationMethod:'人工录入',anchorBalance:0,billDate:'2026-10-01',
          creditAmount:0,debitAmount:100,expectedBalance:-100,statementBalances:[900]}};
      cfg.view=()=>({title:cfg.top().querySelector('.dialog-title').textContent,
        manualHidden:cfg.top().querySelector('[data-view="manual"]').hidden,confirmHidden:cfg.top().querySelector('[data-view="confirm"]').hidden});
      cfg.rows=()=>[...cfg.top().querySelectorAll('.manual-balance-confirm-table tbody tr')];
      cfg.seedQueue=[];cfg.api.files.saveBalanceSeed=payload=>cfg.invoke('seed',[payload],cfg.seedQueue.length?cfg.seedQueue.shift():{status:'success'});
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.checkPrompt)).handle;
      cfg.next.balanceImport={status:'success',fileName:'银行原始日终余额信息.xlsx',skippedRowCount:0,matchedCount:1,choiceCount:0,manualCount:0,accounts:[
        {merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01',billDate:'2026-09-30',endBalance:1000,source:'file',reason:''}]};
      cfg.top().querySelector('[data-action="import-balance-file"]').click();`); await tick();
    assert.deepEqual(await js('cfg.view()'), {title:'余额确认',manualHidden:true,confirmHidden:false});
    assert.deepEqual(await js(`cfg.rows().map(row=>[row.querySelector('.manual-balance-confirm-date').value,row.querySelector('.manual-balance-confirm-amount').value])`), [['2026-09-30','1000']]);
    // 返回后回到核对视图（标题、说明不变）。
    await js(`cfg.top().querySelector('[data-action="confirm-back"]').click();`);
    assert.deepEqual(await js('cfg.view()'), {title:'核对上一账单日余额',manualHidden:false,confirmHidden:true});
    assert.equal(await js(`Boolean(cfg.top().querySelector('.manual-balance-seed-mismatch'))`), true);
    await js(`cfg.next.balanceImport={status:'success',fileName:'银行原始日终余额信息.xlsx',skippedRowCount:0,matchedCount:1,choiceCount:0,manualCount:0,accounts:[
        {merchantId:'M001',currency:'USD',targetBillDate:'2026-10-01',minBillDate:'2026-09-30',billDate:'2026-09-30',endBalance:1000,source:'file',reason:''}]};
      cfg.top().querySelector('[data-action="import-balance-file"]').click();`); await tick();
    // 核对账号：日期不早于已有余额日期（与主进程预检同口径），早于时标红不提交
    assert.deepEqual(await js(`(() => { const row=cfg.rows()[0], input=row.querySelector('.manual-balance-confirm-date');
      return { min: input.min, hint: row.querySelector('.manual-balance-confirm-date-hint').textContent.trim() }; })()`),
    { min: '2026-09-30', hint: '不早于已有余额日期 2026-09-30' });
    await js(`cfg.rows()[0].querySelector('.manual-balance-confirm-date').value='2026-09-29';cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick();
    assert.deepEqual(await js(`[cfg.rows()[0].classList.contains('is-invalid'),cfg.rows()[0].title]`), [true, '上一账单日日期不能早于已有余额的日期 2026-09-30']);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 0);
    await js(`cfg.rows()[0].querySelector('.manual-balance-confirm-date').value='2026-09-30';
      cfg.seedQueue=[{status:'success',message:'余额账单可导出'}];cfg.top().querySelector('[data-action="confirm-save"]').click();`); await tick(); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`),
      [{billDate:'2026-09-30',endBalance:'1000',merchantId:'M001',currency:'USD',templateName:'模板 A'}]);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 0);
  });

  const GAP_PROMPT_JS = `cfg.gapPrompt={reason:'gap',templateName:'模板 A',merchantId:'M001',currency:'USD',anchorDate:'2026-09-01',targetBillDate:'2026-09-04',
    missingFrom:'2026-09-02',missingTo:'2026-09-03',suggestedSeedDate:'2026-09-03',gapKey:'K1',
    gaps:[{key:'K1',merchantId:'M001',currency:'USD',anchorDate:'2026-09-01',targetBillDate:'2026-09-04',missingFrom:'2026-09-02',missingTo:'2026-09-03'},
      {key:'K2',merchantId:'M002',currency:'EUR',anchorDate:'2026-09-01',targetBillDate:'2026-09-03',missingFrom:'2026-09-02',missingTo:'2026-09-02'}]};
    cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.gapPrompt)).handle;void 0;`;
  await test('账单日期断档先确认；补录进入预填日期的补录弹窗，不补录此处只提交该处并直接进入下一处', async () => {
    await setup();
    await js(GAP_PROMPT_JS);
    assert.equal(await js(`Boolean(cfg.top().querySelector('.balance-gap-card'))`), true);
    assert.match(await js('cfg.top().textContent'), /共 2 处/);
    assert.match(await js('cfg.top().textContent'), /缺 2026-09-02 ~ 2026-09-03/);
    await js(`cfg.top().querySelector('[data-action="fill"]').click();`); await tick();
    assert.deepEqual(await js(`({gap:Boolean(cfg.top().querySelector('.balance-gap-card')),date:cfg.top().querySelector('.manual-balance-date-input').value,
      skip:Boolean(cfg.top().querySelector('[data-action="skip-gap"]')),count:document.getElementById('modalRoot').children.length})`),
    {gap:false,date:'2026-09-03',skip:true,count:1});
    await js(`cfg.next.seed={status:'manual-balance-required',manualBalancePromptReady:true,
      manualBalancePrompt:{...cfg.gapPrompt,merchantId:'M002',currency:'EUR',gapKey:'K2',suggestedSeedDate:'2026-09-02',gaps:[cfg.gapPrompt.gaps[1]]}};
      cfg.top().querySelector('[data-action="skip-gap"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [{skipBalanceGapKeys:['K1']}]);
    assert.deepEqual(await js(`({gap:Boolean(cfg.top().querySelector('.balance-gap-card')),date:cfg.top().querySelector('.manual-balance-date-input').value,
      remaining:/还有 1 处待处理/.test(cfg.top().textContent),count:document.getElementById('modalRoot').children.length})`),
    {gap:false,date:'2026-09-02',remaining:true,count:1});
  });
  await test('账单日期断档全部不补录：一次提交全部断档键，提交期间锁定窗口，完成后关闭', async () => {
    await setup();
    await js(GAP_PROMPT_JS);
    await js(`cfg.write=cfg.defer();cfg.next.seed=cfg.write;cfg.action=cfg.top().querySelector('[data-action="skip-all"]');
      cfg.action.click();cfg.action.dispatchEvent(new Event('click'));`);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [{skipBalanceGapKeys:['K1','K2']}]);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'warning',message:'余额账单可导出'});`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js('cfg.applied'), 1);
  });
  await test('账单日期断档全部不补录遇到 busy：保留断档确认框、不清状态，可重试', async () => {
    await setup();
    await js(GAP_PROMPT_JS);
    await js(`cfg.next.seed={status:'busy',message:'数据库正在整理'};cfg.top().querySelector('[data-action="skip-all"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /余额尚未保存：数据库正在整理/);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),applied:cfg.applied,gap:Boolean(cfg.top().querySelector('.balance-gap-card')),
      disabled:cfg.top().querySelector('[data-action="skip-all"]').disabled})`), {open:true,applied:0,gap:true,disabled:false});
    await js(`cfg.next.seed={status:'warning',message:'余额账单可导出'};cfg.top().querySelector('[data-action="skip-all"]').click();`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js('cfg.applied'), 1);
  });
  await test('首次补录上一账单日余额后转入断档：先弹统一断档确认框，可一键全部不补录', async () => {
    await setup();
    await js(`${GAP_PROMPT_JS.replace(/cfg\.handle=[\s\S]*$/, '')}
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog({merchantId:'M009',currency:'CNY',targetBillDate:'2026-09-01'},{billDate:'2026-08-31',endBalance:'10'})).handle;
      cfg.next.seed={status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.gapPrompt};
      cfg.top().querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`({confirm:Boolean(cfg.top().querySelector('.balance-gap-card')),skipAll:Boolean(cfg.top().querySelector('[data-action="skip-all"]')),
      count:document.getElementById('modalRoot').children.length})`), {confirm:true,skipAll:true,count:1});
    assert.match(await js('cfg.top().textContent'), /共 2 处/);
  });
  await test('账单日期断档较多且最小窗口放大到 150% 时，正文滚动，两个操作按钮可见可点', async () => {
    await setup({ zoom: 1.5 });
    await js(`${GAP_PROMPT_JS.replace(/cfg\.handle=[\s\S]*$/, '')}
      cfg.gapPrompt.gaps=Array.from({length:12},(_,i)=>({...cfg.gapPrompt.gaps[0],key:'K'+i,merchantId:'M'+String(i).padStart(3,'0')}));
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.gapPrompt)).handle;void 0;`);
    await layout.settle();
    const geometry = await js(`(() => {
      const card=cfg.top().querySelector('.balance-gap-card'), body=card.querySelector('.balance-gap-body'), rect=card.getBoundingClientRect();
      return { fits: rect.bottom<=innerHeight, scrolls: body.scrollHeight>body.clientHeight,
        buttons: [...card.querySelectorAll('.dialog-actions button')].map(button => {
          const r=button.getBoundingClientRect(); return r.top>=rect.top && r.bottom<=rect.bottom; }) };
    })()`);
    assert.deepEqual(geometry, { fits: true, scrolls: true, buttons: [true, true] });
    await layout.click('.balance-gap-card [data-action="skip-all"]');
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0].skipBalanceGapKeys.length)`), [12]);
  });

  // v3.2.16：账单里的余额逐日校验不一致确认。
  const MISMATCH_PROMPT_JS = `cfg.mismatchPrompt={reason:'mismatch',templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-09-01',
    mismatches:[{key:'X1',merchantId:'M001',currency:'USD',billDate:'2026-09-01',anchorDate:'2026-08-31',anchorSource:'seed',anchorBalance:1000,
        creditAmount:100,debitAmount:0,expectedBalance:1100,statementBalance:9999,difference:8899,missingFrom:'',missingTo:''},
      {key:'X2',merchantId:'M002',currency:'EUR',billDate:'2026-09-07',anchorDate:'2026-09-04',anchorSource:'statement',anchorBalance:500,
        creditAmount:0,debitAmount:20,expectedBalance:480,statementBalance:470,difference:-10,missingFrom:'2026-09-05',missingTo:'2026-09-06'}]};
    cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.mismatchPrompt)).handle;void 0;`;
  await test('余额校验不一致：列出差异与缺的日期；返回核查不提交；确认继续一次提交全部键，提交期间锁定，完成后关闭', async () => {
    await setup();
    await js(MISMATCH_PROMPT_JS);
    assert.equal(await js(`Boolean(cfg.top().querySelector('.balance-mismatch-card'))`), true);
    assert.equal(await js(`Boolean(cfg.top().querySelector('.manual-balance-date-input'))`), false);
    const text = await js('cfg.top().textContent');
    assert.match(text, /共 2 处/);
    assert.match(text, /上一日余额 1,000\.00（余额种子 2026-08-31） \+ 收入 100\.00 − 支出 0\.00 = 预期 1,100\.00，账单余额 9,999\.00，差额 \+8,899\.00/);
    assert.match(text, /差额 -10\.00；中间缺 2026-09-05 ~ 2026-09-06/);
    await js(`cfg.top().querySelector('[data-action="review"]').click();`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 0);

    await js(MISMATCH_PROMPT_JS);
    await js(`cfg.write=cfg.defer();cfg.next.seed=cfg.write;cfg.action=cfg.top().querySelector('[data-action="confirm"]');
      cfg.action.click();cfg.action.dispatchEvent(new Event('click'));`);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [{confirmBalanceMismatchKeys:['X1','X2']}]);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'warning',message:'余额账单可导出'});`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js('cfg.applied'), 1);
  });
  await test('余额校验不一致较多且最小窗口放大到 150% 时，正文滚动，两个操作按钮可见可点', async () => {
    await setup({ zoom: 1.5 });
    await js(`${MISMATCH_PROMPT_JS.replace(/cfg\.handle=[\s\S]*$/, '')}
      cfg.mismatchPrompt.mismatches=Array.from({length:12},(_,i)=>({...cfg.mismatchPrompt.mismatches[1],key:'X'+i,merchantId:'M'+String(i).padStart(3,'0')}));
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.mismatchPrompt)).handle;void 0;`);
    await layout.settle();
    const geometry = await js(`(() => {
      const card=cfg.top().querySelector('.balance-mismatch-card'), body=card.querySelector('.balance-gap-body'), rect=card.getBoundingClientRect();
      return { fits: rect.bottom<=innerHeight, scrolls: body.scrollHeight>body.clientHeight,
        buttons: [...card.querySelectorAll('.dialog-actions button')].map(button => {
          const r=button.getBoundingClientRect(); return r.top>=rect.top && r.bottom<=rect.bottom; }) };
    })()`);
    assert.deepEqual(geometry, { fits: true, scrolls: true, buttons: [true, true] });
    await layout.click('.balance-mismatch-card [data-action="confirm"]');
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0].confirmBalanceMismatchKeys.length)`), [12]);
  });

  // v3.2.16：同一账单日人工补录余额将被替换的确认，列出人工补录值与账单值。
  const REPLACE_PROMPT_JS = `cfg.replacePrompt={reason:'seed-replace',templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-09-01',
    replacements:[{key:'R1',merchantId:'M001',currency:'USD',billDate:'2026-09-01',balanceSource:'statement',manualBalance:5000,balance:1100,difference:-3900,adjustment:0,writtenBalance:1100},
      {key:'R2',merchantId:'M002',currency:'EUR',billDate:'2026-09-03',balanceSource:'calculated',manualBalance:480,balance:470,difference:-10,adjustment:10,writtenBalance:480}]};
    cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.replacePrompt)).handle;void 0;`;
  await test('人工补录替换：列出人工补录值与账单值；返回核查不提交；确认替换一次提交全部键，提交期间锁定，完成后关闭', async () => {
    await setup();
    await js(REPLACE_PROMPT_JS);
    assert.equal(await js(`Boolean(cfg.top().querySelector('.balance-seed-replace-card'))`), true);
    assert.equal(await js(`Boolean(cfg.top().querySelector('.manual-balance-date-input'))`), false);
    const text = await js('cfg.top().textContent');
    assert.match(text, /人工补录余额将被替换/);
    assert.match(text, /2026-09-01：人工补录余额 5,000\.00，账单余额 1,100\.00，差额 -3,900\.00/);
    assert.match(text, /2026-09-03：人工补录余额 480\.00，计算余额 470\.00（另加余额附加值 10\.00 后写入 480\.00），差额 -10\.00/);
    await js(`cfg.top().querySelector('[data-action="review"]').click();`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='seed').length`), 0);

    await js(REPLACE_PROMPT_JS);
    await js(`cfg.write=cfg.defer();cfg.next.seed=cfg.write;cfg.action=cfg.top().querySelector('[data-action="confirm"]');
      cfg.action.click();cfg.action.dispatchEvent(new Event('click'));`);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [{confirmBalanceSeedReplaceKeys:['R1','R2']}]);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'warning',message:'余额账单可导出'});`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js('cfg.applied'), 1);
  });
  await test('替换确认：被替换的是余额校验从余额账单补入的记录时按来源说明，不说成人工补录', async () => {
    await setup();
    await js(REPLACE_PROMPT_JS.replace(`balanceSource:'statement',manualBalance:5000`, `balanceSource:'statement',generationMethod:'余额账单',manualBalance:5000`)
      .replace(`balanceSource:'calculated',manualBalance:480`, `balanceSource:'calculated',generationMethod:'余额账单',manualBalance:480`));
    let text = await js('cfg.top().textContent');
    assert.match(text, /余额账单补入余额将被替换/);
    assert.match(text, /以下账单日已有余额账单补入的期末余额/);
    assert.match(text, /2026-09-01：余额账单补入余额 5,000\.00，账单余额 1,100\.00/);
    assert.match(text, /并用它覆盖余额账单补入的余额/);
    assert.doesNotMatch(text, /人工补录/);
    await js(`cfg.top().querySelector('[data-action="review"]').click();`); await tick();
    // 两种来源都有：逐条按各自的来源，标题与说明并列写明
    await js(REPLACE_PROMPT_JS.replace(`balanceSource:'calculated',manualBalance:480`, `balanceSource:'calculated',generationMethod:'余额账单',manualBalance:480`));
    text = await js('cfg.top().textContent');
    assert.match(text, /人工补录或余额账单补入余额将被替换/);
    assert.match(text, /2026-09-01：人工补录余额 5,000\.00/);
    assert.match(text, /2026-09-03：余额账单补入余额 480\.00/);
    await js(`cfg.top().querySelector('[data-action="review"]').click();`); await tick();
    assert.deepEqual(await js('cfg.errors'), []);
  });
  // v3.2.38：当天的余额已由别的账单算出，覆盖前确认。
  const SOURCE_PROMPT_JS = `cfg.sourcePrompt={reason:'source',templateName:'模板 A',merchantId:'M001',currency:'USD',targetBillDate:'2026-12-01',
    sourceConflicts:[{key:'S1',merchantId:'M001',currency:'USD',billDate:'2026-12-01',detail:'已有余额 13,000.00（来自 上午.csv），本次余额 9,500.00（来自 下午.csv）'},
      {key:'S2',merchantId:'M002',currency:'',billDate:'2026-12-02',detail:'已有余额 5.00（来自 <b>账单</b>.csv），本次余额 无法算出'}]};
    cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createManualBalanceSeedDialog(cfg.sourcePrompt)).handle;void 0;`;
  await test('当天余额将被覆盖：逐条列出已有与本次的余额及来源；返回重选不提交；确认覆盖一次提交全部键，提交期间锁定，之后转入下一个确认', async () => {
    await setup();
    await js(SOURCE_PROMPT_JS);
    assert.deepEqual(await js(`({card:Boolean(cfg.top().querySelector('.balance-source-card')),date:Boolean(cfg.top().querySelector('.manual-balance-date-input')),
      title:cfg.top().querySelector('.dialog-title').textContent,buttons:[...cfg.top().querySelectorAll('.dialog-actions button')].map(button=>button.textContent),
      items:[...cfg.top().querySelectorAll('.balance-gap-item')].map(item=>[...item.children].map(child=>child.textContent)),markup:cfg.top().querySelectorAll('.balance-gap-item b').length})`), {
      card: true, date: false, title: '当天余额将被覆盖', buttons: ['返回重选', '确认覆盖'], markup: 0,
      items: [['银行账号 M001（USD）', '2026-12-01：已有余额 13,000.00（来自 上午.csv），本次余额 9,500.00（来自 下午.csv）'],
        ['银行账号 M002（(空)）', '2026-12-02：已有余额 5.00（来自 <b>账单</b>.csv），本次余额 无法算出']]
    });
    assert.match(await js('cfg.top().textContent'), /共 2 处[\s\S]*请返回重选，把几份一起选中再导入[\s\S]*当天余额只按这次的账单计算，并覆盖已有的余额/);
    await js(`cfg.top().querySelector('[data-action="review"]').click();`); await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),calls:cfg.calls.filter(call=>call.name==='seed').length})`), {open:false,calls:0});

    await js(`${SOURCE_PROMPT_JS}${MISMATCH_PROMPT_JS.replace(/cfg\.handle=[\s\S]*$/, '')}`);
    await js(`cfg.write=cfg.defer();cfg.next.seed=cfg.write;cfg.action=cfg.top().querySelector('[data-action="confirm"]');
      cfg.action.click();cfg.action.dispatchEvent(new Event('click'));`);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='seed').map(call=>call.args[0])`), [{confirmBalanceSourceKeys:['S1','S2']}]);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.mismatchPrompt});`); await tick();
    assert.deepEqual(await js(`({mismatch:Boolean(cfg.top().querySelector('.balance-mismatch-card')),count:document.getElementById('modalRoot').children.length})`), {mismatch:true,count:1});
  });
  await test('余额不一致确认后转入人工补录替换：确认框换成替换确认', async () => {
    await setup();
    await js(`${MISMATCH_PROMPT_JS}${REPLACE_PROMPT_JS.replace(/cfg\.handle=[\s\S]*$/, '')}
      cfg.next.seed={status:'manual-balance-required',manualBalancePromptReady:true,manualBalancePrompt:cfg.replacePrompt};
      cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.deepEqual(await js(`({replace:Boolean(cfg.top().querySelector('.balance-seed-replace-card')),
      count:document.getElementById('modalRoot').children.length})`), {replace:true,count:1});
  });

  async function setupRowCount(nextN=1) {
    await setup();
    await js(`
      cfg.rows=[{seqNo:1,rowStatus:'draft',currencySourceField:'Currency'},{seqNo:2,rowStatus:'draft',currencySourceField:'Currency'}];
      cfg.rowWrite=cfg.defer();cfg.rowSettled=0;cfg.api.templates.saveBillSplitRowCount=payload=>{cfg.calls.push({name:'rowCount',args:[payload]});return cfg.rowWrite.promise.then(result=>{cfg.rowSettled++;return result;});};
      cfg.router=ModuleRouter.createModuleRouter({defaultModuleId:'application',modules:['application','other'].map(id=>({id,controller:{enter:()=>({status:'ready'}),leave:()=>cfg.host.closeOwner('application','navigation').status==='blocked'?{status:'blocked'}:{status:'left'},dispose(){}}}))});cfg.router.navigate('application',{persist:false});
      cfg.parent=cfg.other();cfg.handle=cfg.bridge.pushModal(cfg.parent,()=>cfg.dialogs.createBillSplitRowsDialog({template:{id:7,name:'模板',headers:['Currency']},initialRows:cfg.rows,restoreToken:'token-7'})).handle;
      cfg.overlay=cfg.top();cfg.input=cfg.overlay.querySelector('.bill-split-row-count-input');cfg.button=cfg.overlay.querySelector('.bill-split-row-count-done-btn');
      cfg.input.value=${JSON.stringify(String(nextN))};cfg.button.click();cfg.confirm=cfg.host.getTop();cfg.confirmOverlay=cfg.top();void 0;
    `);
  }
  await test('减少拆分份数的确认保存同步锁住父子、根替换和导航，重复确认一次写',async()=>{
    await setupRowCount();await js(`cfg.confirmButton=cfg.confirmOverlay.querySelector('[data-action="confirm"]');cfg.confirmButton.click();cfg.confirmButton.dispatchEvent(new Event('click'));`);
    assert.deepEqual(await js(`({calls:cfg.calls.filter(call=>call.name==='rowCount').length,disabled:cfg.confirmButton.disabled,root:cfg.bridge.openModal(()=>{throw new Error('不能创建');}).status,parent:cfg.parent.close().status,rows:cfg.handle.close().status,confirm:cfg.confirm.close().status,navigate:cfg.router.navigate('other').status})`),
      {calls:1,disabled:true,root:'blocked',parent:'blocked',rows:'blocked',confirm:'blocked',navigate:'blocked'});
    await js(`cfg.rowWrite.resolve({status:'success',currentRows:cfg.rows.slice(0,1)});`);await tick();
    assert.deepEqual(await js(`({args:cfg.calls.find(call=>call.name==='rowCount').args,rows:cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr').length,rowsTop:cfg.handle.isTop(),confirmOpen:cfg.confirm.isOpen(),settled:cfg.rowSettled})`),
      {args:[{templateId:7,nextN:1}],rows:1,rowsTop:true,confirmOpen:false,settled:1});
  });
  await test('增加拆分份数的直接保存同样拒绝重复点击和父层关闭',async()=>{
    await setupRowCount(3);await js(`cfg.button.dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='rowCount').length`),1);
    assert.equal(await js('cfg.handle.close().status'),'blocked');
    await js(`cfg.rowWrite.resolve({status:'success',currentRows:[...cfg.rows,{seqNo:3,rowStatus:'draft'}]});`);await tick();
    assert.equal(await js(`cfg.handle.isTop()&&!cfg.button.disabled&&cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr').length===3`),true);
  });
  await test('拆分份数写入失败保留确认及父稿可重试，取消零额外写入',async()=>{
    await setupRowCount();await js(`cfg.confirmOverlay.querySelector('[data-action="confirm"]').click();cfg.rowWrite.resolve({status:'failed',message:'保存份数失败'});`);await tick();
    assert.match(await js('cfg.top().textContent'),/保存份数失败/);
    await js('cfg.host.closeTop();');
    assert.equal(await js(`cfg.confirm.isTop()&&!cfg.confirmOverlay.querySelector('[data-action="confirm"]').disabled`),true);
    await js(`cfg.rowWrite=cfg.defer();cfg.confirmOverlay.querySelector('[data-action="confirm"]').click();cfg.rowWrite.reject(new Error('连接失败'));`);await tick();
    assert.match(await js('cfg.top().textContent'),/连接失败/);
    await js(`cfg.host.closeTop();cfg.confirmOverlay.querySelector('[data-action="cancel"]').click();`);
    assert.equal(await js(`cfg.handle.isTop()&&cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr').length===2`),true);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='rowCount').length`),2);
    await setupRowCount();await js(`cfg.confirmOverlay.querySelector('[data-action="cancel"]').click();`);
    assert.equal(await js(`cfg.handle.isTop()&&cfg.calls.filter(call=>call.name==='rowCount').length===0`),true);
  });
  await test('拆分份数强制销毁后的后台结算不写旧 DOM、不关闭新窗口',async()=>{
    await setupRowCount();await js(`cfg.confirmOverlay.querySelector('[data-action="confirm"]').click();cfg.handle.dispose();cfg.oldMarkup=cfg.overlay.innerHTML;cfg.newHandle=cfg.bridge.openModal(()=>cfg.dialogs.createAlertDialog('新窗口')).handle;cfg.rowWrite.resolve({status:'success',currentRows:[]});`);await tick();
    assert.deepEqual(await js('({settled:cfg.rowSettled,newTop:cfg.newHandle.isTop(),unchanged:cfg.oldMarkup===cfg.overlay.innerHTML})'),{settled:1,newTop:true,unchanged:true});
  });

  async function setupRowWrites({ groups=[9], completed=false, rules=false, signed=false, signedTargets=null, feeBill=null, feeFormula=null, layoutOptions=null }={}) {
    await setup(layoutOptions);
    await js(`
      cfg.rowTemplate={id:7,name:'删行测试模板',headers:['Currency','Amount']};
      cfg.rows=[{seqNo:1,rowStatus:${JSON.stringify(completed?'completed':'draft')},currencySourceField:'Currency',creditSourceField:'',debitSourceField:''},{seqNo:2,rowStatus:${JSON.stringify(completed?'completed':'draft')},currencySourceField:'Currency',creditSourceField:'',debitSourceField:''}];
      cfg.groups=${JSON.stringify(groups)};cfg.settled=[];cfg.initialRules=${rules?'cfg.rules':'[]'};
      cfg.meta={signedAmountSourceField:${JSON.stringify(signed?'Amount':'')},signedAmountTargetSeqNos:${signedTargets===null?(signed?'[1]':'[]'):JSON.stringify(signedTargets)},byFieldAmountTargetSeqNos:${rules?'[1]':'[]'}};
      ${feeBill===null?'':`cfg.rows.forEach(row=>{row.isFeeBill=row.seqNo===${Number(feeBill)};});`}
      ${feeFormula===null?'':`cfg.meta.feeAmountFormulaEnabled=true;cfg.meta.feeAmountFormula=${JSON.stringify(feeFormula)};`}
      const methodNames={previewDeleteBillSplitRow:'preview',deleteBillSplitRow:'deleteRow',saveBillSplitRow:'saveRow',saveBillSplitRowCount:'rowCount',clearBillSplitMergeGroups:'clearMerge',saveBillSplitMergeGroup:'saveMerge',saveBillSplitMeta:'rowMeta',saveBillSplitAmountRules:'rowRules'};
      for(const [method,name] of Object.entries(methodNames)) cfg.api.templates[method]=payload=>cfg.invoke(name,[structuredClone(payload)],name==='preview'?{status:'success',dissolvedGroups:cfg.groups}:name==='deleteRow'||name==='rowCount'?{status:'success',currentRows:cfg.rows.slice(0,1)}:{status:'success'}).then(result=>{cfg.settled.push(name);return result;});
      cfg.api.templates.getBillSplitConfig=(id,options)=>options&&'activateRestoreSession' in options?cfg.invoke('rowSessionActivate',[id,options.activateRestoreSession],{status:'success',restoreSessionActivated:true}):options&&'endRestoreSession' in options?cfg.invoke('rowSessionEnd',[id,options.endRestoreSession],{status:'success',restoreSessionEnded:true}):cfg.invoke('rowRefresh',[id],{status:'success',billSplitRows:cfg.rows,billSplitAmountRules:cfg.initialRules,billSplitMeta:cfg.meta,restoreToken:'token-7'});
      cfg.openRows=()=>{cfg.parent=cfg.other();cfg.handle=cfg.bridge.pushModal(cfg.parent,()=>cfg.dialogs.createBillSplitRowsDialog({template:cfg.rowTemplate,initialRows:cfg.rows,initialAmountRules:cfg.initialRules,initialBillSplitMeta:cfg.meta,feeFieldMappingTemplateFields:['ValueDate','Description','Payee Name'],restoreToken:'token-7'})).handle;
        cfg.overlay=cfg.top();cfg.deleteButton=cfg.overlay.querySelector('.bill-split-row-delete-btn');};
      cfg.openRows();cfg.writeCount=()=>cfg.calls.filter(call=>['deleteRow','saveRow','rowCount','clearMerge','saveMerge','rowMeta','rowRules'].includes(call.name)).length;
      cfg.beginDelete=()=>cfg.deleteButton.click();cfg.captureConfirm=()=>{cfg.confirm=cfg.host.getTop();cfg.confirmOverlay=cfg.top();cfg.confirmButton=cfg.confirmOverlay.querySelector('[data-action="confirm"]');};void 0;
    `);
  }
  await test('RR01 有合并组删行只发一次原参数，写中父子及根替换/导航均拒绝',async()=>{
    await setupRowWrites();await js('cfg.beginDelete();');await tick();
    assert.match(await js('cfg.top().textContent'),/账单序号 1.*合并组 9/);
    await js('cfg.captureConfirm();cfg.write=cfg.defer();cfg.next.deleteRow=cfg.write;cfg.confirmButton.click();cfg.confirmButton.click();cfg.confirmButton.dispatchEvent(new Event("click"));');
    assert.deepEqual(await js(`({calls:cfg.calls.filter(x=>x.name==='deleteRow').map(x=>x.args),disabled:cfg.confirmButton.disabled,parent:cfg.parent.close().status,rows:cfg.handle.close().status,child:cfg.confirm.close().status,navigation:cfg.host.closeOwner('application','navigation').status,root:cfg.bridge.openModal(()=>cfg.dialogs.createAlertDialog('错误替换')).status})`),
      {calls:[[{templateId:7,seqNo:1}]],disabled:true,parent:'blocked',rows:'blocked',child:'blocked',navigation:'blocked',root:'blocked'});
    await js('cfg.write.resolve({status:"success",currentRows:[{seqNo:1,rowStatus:"draft",currencySourceField:"Currency"}]});');await tick();
    assert.deepEqual(await js('({top:cfg.handle.isTop(),confirmOpen:cfg.confirm.isOpen(),count:cfg.overlay.querySelectorAll("tbody tr").length,n:cfg.overlay.querySelector(".bill-split-row-count-input").value})'),{top:true,confirmOpen:false,count:1,n:'1'});
  });
  await test('RR01 无组有效预检直接删除，重复预检只启动一次删除并锁父层',async()=>{
    await setupRowWrites({groups:[]});await js('cfg.write=cfg.defer();cfg.next.deleteRow=cfg.write;cfg.beginDelete();cfg.beginDelete();');await tick();
    assert.equal(await js('cfg.calls.filter(x=>x.name==="deleteRow").length'),1);
    assert.equal(await js('cfg.handle.close().status'),'blocked');
    await js('cfg.write.resolve({status:"success",currentRows:[]});');await tick();
    assert.equal(await js('cfg.handle.isTop()&&cfg.overlay.querySelectorAll("tbody tr").length===0'),true);
  });
  for (const kind of ['close','replace']) for (const groups of [[],[9]]) {
    await test(`RR01 ${kind}后旧预检${groups.length?'有组':'无组'}晚到，零删除且不操作新栈`,async()=>{
      await setupRowWrites({groups});await js('cfg.read=cfg.defer();cfg.next.preview=cfg.read;cfg.beginDelete();');
      const closed=await js(kind==='close'?'cfg.handle.close().status':'cfg.bridge.openModal(()=>cfg.dialogs.createAlertDialog("替换窗口")).status');
      assert.equal(closed,kind==='close'?'closed':'opened');
      await js(`cfg.nextHandle=cfg.other();cfg.markup=cfg.overlay.innerHTML;cfg.read.resolve({status:'success',dissolvedGroups:${JSON.stringify(groups)}});`);await tick();
      assert.deepEqual(await js('({writes:cfg.writeCount(),newTop:cfg.nextHandle.isTop(),unchanged:cfg.markup===cfg.overlay.innerHTML})'),{writes:0,newTop:true,unchanged:true});
    });
  }
  await test('RR01 不同行预检逆序返回只保留最新预检，旧结果不确认或删除错位序号',async()=>{
    await setupRowWrites();await js('cfg.readA=cfg.defer();cfg.next.preview=cfg.readA;cfg.beginDelete();cfg.readB=cfg.defer();cfg.next.preview=cfg.readB;cfg.overlay.querySelectorAll(".bill-split-row-delete-btn")[1].click();cfg.readB.resolve({status:"success",dissolvedGroups:[8]});');await tick();
    await js('cfg.readA.resolve({status:"success",dissolvedGroups:[]});');await tick();
    assert.equal(await js('cfg.writeCount()'),0);
    assert.match(await js('cfg.top().textContent'),/账单序号 2.*合并组 8/);
    await js('cfg.top().querySelector("[data-action=confirm]").click();');await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="deleteRow").map(x=>x.args)'),[[{templateId:7,seqNo:2}]]);
  });
  await test('RR01 其他行写入开始并结算后，早先未发送删除的预检仍永久失效',async()=>{
    await setupRowWrites({groups:[]});await js('cfg.read=cfg.defer();cfg.next.preview=cfg.read;cfg.beginDelete();cfg.overlay.querySelector(".bill-split-row-complete-btn").click();');await tick();
    await js('cfg.read.resolve({status:"success",dissolvedGroups:[]});');await tick();
    assert.equal(await js('cfg.calls.filter(x=>x.name==="saveRow").length'),1);
    assert.equal(await js('cfg.calls.filter(x=>x.name==="deleteRow").length'),0);
  });
  await test('RR01 预检失败/reject不当作无组合，反馈后允许重新预检并取消',async()=>{
    await setupRowWrites();await js('cfg.next.preview={status:"failed",message:"预检服务失败"};cfg.beginDelete();');await tick();
    assert.equal(await js('cfg.writeCount()'),0);assert.match(await js('cfg.top().textContent'),/预检服务失败/);
    await js('cfg.host.closeTop();cfg.read=cfg.defer();cfg.next.preview=cfg.read;cfg.beginDelete();cfg.read.reject(new Error("预检连接失败"));');await tick();
    assert.equal(await js('cfg.writeCount()'),0);assert.match(await js('cfg.top().textContent'),/预检连接失败/);
    await js('cfg.host.closeTop();cfg.beginDelete();');await tick();
    await js('cfg.top().querySelector("[data-action=cancel]").click();');assert.equal(await js('cfg.handle.isTop()&&cfg.writeCount()===0'),true);
  });
  await test('RR01 删除失败和reject保留父/确认草稿供重试，取消不额外写',async()=>{
    await setupRowWrites();await js('cfg.beginDelete();');await tick();
    await js('cfg.captureConfirm();cfg.next.deleteRow={status:"failed",message:"删除服务失败"};cfg.confirmButton.click();');await tick();
    assert.match(await js('cfg.top().textContent'),/删除服务失败/);
    await js('cfg.host.closeTop();cfg.write=cfg.defer();cfg.next.deleteRow=cfg.write;cfg.confirmButton.click();cfg.write.reject(new Error("删除连接失败"));');await tick();
    assert.match(await js('cfg.top().textContent'),/删除连接失败/);
    await js('cfg.host.closeTop();cfg.confirmOverlay.querySelector("[data-action=cancel]").click();');
    assert.deepEqual(await js('({count:cfg.writeCount(),top:cfg.handle.isTop(),rows:cfg.overlay.querySelectorAll("tbody tr").length})'),{count:2,top:true,rows:2});
  });
  for(const status of ['success','failed','cancelled']) await test(`RR01 已发送删除${status}在force dispose后结算，旧DOM/新窗不续接`,async()=>{
    await setupRowWrites();await js('cfg.beginDelete();');await tick();
    await js(`cfg.captureConfirm();cfg.write=cfg.defer();cfg.next.deleteRow=cfg.write;cfg.confirmButton.click();cfg.handle.dispose();cfg.markup=cfg.overlay.innerHTML;cfg.nextHandle=cfg.other();cfg.write.resolve({status:${JSON.stringify(status)},message:'合成结果',currentRows:[]});`);await tick();
    assert.deepEqual(await js('({settled:cfg.settled.filter(x=>x==="deleteRow").length,writes:cfg.writeCount(),unchanged:cfg.overlay.innerHTML===cfg.markup,newTop:cfg.nextHandle.isTop()})'),{settled:1,writes:1,unchanged:true,newTop:true});
  });
  await test('RR01 行重绘/序号重排后旧行节点事件不再写入或预检',async()=>{
    await setupRowWrites({groups:[]});await js('cfg.oldRow=cfg.overlay.querySelector("tbody tr");cfg.beginDelete();');await tick();
    await js('cfg.callCount=cfg.calls.length;cfg.oldRow.querySelector(".bill-split-row-delete-btn").dispatchEvent(new Event("click"));cfg.oldRow.querySelector(".bill-split-row-complete-btn").dispatchEvent(new Event("click"));');await tick();
    assert.equal(await js('cfg.calls.length===cfg.callCount'),true);
  });
  const rowEntrances=[
    {name:'单行完成',method:'saveRow',action:`cfg.overlay.querySelector('.bill-split-row-complete-btn').click();`,payload:{templateId:7,row:{seqNo:1,rowStatus:'completed',currencySourceField:'Currency',creditSourceField:'',debitSourceField:''}}},
    {name:'取消全部合并组',method:'clearMerge',action:`cfg.merge=cfg.overlay.querySelector('.bill-split-merge-checkbox');cfg.merge.checked=false;cfg.merge.dispatchEvent(new Event('change'));`,payload:{templateId:7}},
    {name:'保存合并组',method:'saveMerge',completed:true,action:`cfg.merge=cfg.overlay.querySelector('.bill-split-merge-checkbox');cfg.merge.checked=true;cfg.merge.dispatchEvent(new Event('change'));cfg.overlay.querySelector('.bill-split-merge-picker-trigger').click();cfg.overlay.querySelectorAll('.bill-split-merge-picker-panel input').forEach(node=>{node.checked=true;node.dispatchEvent(new Event('change'));});cfg.overlay.querySelector('.bill-split-merge-done-btn').click();`,payload:{templateId:7,seqNos:[1,2]}},
    {name:'正负号元信息',method:'rowMeta',action:`cfg.select=cfg.overlay.querySelector('.bill-split-signed-select');cfg.select.value='Amount';cfg.select.dispatchEvent(new Event('change'));`,payload:{templateId:7,signedAmountSourceField:'Amount',signedAmountTargetSeqNos:[],byFieldAmountTargetSeqNos:[]}},
    {name:'指定正负号账单清空',method:'rowMeta',signed:true,action:`cfg.select=cfg.overlay.querySelector('.bill-split-signed-target-seq-checkbox');cfg.select.checked=false;cfg.select.dispatchEvent(new Event('change'));`,payload:{templateId:7,signedAmountSourceField:'Amount',signedAmountTargetSeqNos:[],byFieldAmountTargetSeqNos:[]}},
    {name:'指定字段账单清空',method:'rowMeta',rules:true,action:`cfg.select=cfg.overlay.querySelector('.bill-split-by-field-target-seq-checkbox');cfg.select.checked=false;cfg.select.dispatchEvent(new Event('change'));`,payload:{templateId:7,signedAmountSourceField:'',signedAmountTargetSeqNos:[],byFieldAmountTargetSeqNos:[]}},
    // v3.2.19：费用账单勾选与特殊取值勾选同样共用父写锁
    {name:'费用账单勾选',method:'rowMeta',action:`cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[1];cfg.fee.checked=true;cfg.fee.dispatchEvent(new Event('change'));`,payload:{templateId:7,feeBillSeqNo:2}},
    {name:'费用账单特殊取值勾选',method:'rowMeta',feeBill:2,action:`cfg.select=cfg.overlay.querySelector('.bill-split-fee-formula-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`,payload:{templateId:7,feeAmountFormulaEnabled:true}}
  ];
  for(const entry of rowEntrances) await test(`RR01 ${entry.name}共用父写锁，跨类型写入口受阻且旧DOM不接纳迟到结果`,async()=>{
    await setupRowWrites(entry);await js(`cfg.write=cfg.defer();cfg.next.${entry.method}=cfg.write;${entry.action}`);
    assert.equal(await js('cfg.handle.close().status'),'blocked');
    await js(`cfg.overlay.querySelector('.bill-split-row-delete-btn').dispatchEvent(new Event('click'));cfg.overlay.querySelector('.bill-split-row-complete-btn').dispatchEvent(new Event('click'));cfg.overlay.querySelector('.bill-split-row-count-input').value='3';cfg.overlay.querySelector('.bill-split-row-count-done-btn').dispatchEvent(new Event('click'));`);await tick();
    assert.equal(await js('cfg.writeCount()'),1);assert.equal(await js('cfg.calls.some(x=>x.name==="preview")'),false);
    assert.deepEqual(await js(`cfg.calls.find(x=>x.name===${JSON.stringify(entry.method)}).args`),[entry.payload]);
    await js('cfg.handle.dispose();cfg.markup=cfg.overlay.innerHTML;cfg.nextHandle=cfg.other();cfg.write.resolve({status:"success"});');await tick();
    assert.deepEqual(await js('({unchanged:cfg.markup===cfg.overlay.innerHTML,newTop:cfg.nextHandle.isTop(),refresh:cfg.calls.filter(x=>x.name==="rowRefresh").length})'),{unchanged:true,newTop:true,refresh:0});
  });
  await test('RR01 按字段规则子层保存共享父锁，失败重试成功后返回同一父层',async()=>{
    await setupRowWrites({rules:true});await js('cfg.overlay.querySelector(".bill-split-amount-rules-manage-btn").click();cfg.rulesOverlay=cfg.top();cfg.rulesHandle=cfg.host.getTop();cfg.write=cfg.defer();cfg.next.rowRules=cfg.write;cfg.rulesOverlay.querySelector("[data-action=done]").click();');
    assert.equal(await js('cfg.handle.close().status'),'blocked');assert.equal(await js('cfg.rulesHandle.close().status'),'blocked');
    await js('cfg.write.resolve({status:"failed",message:"规则保存失败"});');await tick();assert.match(await js('cfg.top().textContent'),/规则保存失败/);
    await js('cfg.host.closeTop();cfg.rulesOverlay.querySelector("[data-action=done]").click();');await tick();
    assert.equal(await js('cfg.handle.isTop()&&!cfg.rulesHandle.isOpen()'),true);
    assert.equal(await js('cfg.calls.filter(x=>x.name==="rowRules").length'),2);
  });
  for(const mode of ['signed','clear-rules']) await test(`RR01 ${mode}已发送互斥写链在force dispose后完成配套写，撤销UI续接`,async()=>{
    await setupRowWrites({rules:true});await js(`cfg.write=cfg.defer();cfg.next.rowRules=cfg.write;cfg.select=cfg.overlay.querySelector(${JSON.stringify(mode==='signed'?'.bill-split-signed-select':'.bill-split-by-field-select')});cfg.select.value=${JSON.stringify(mode==='signed'?'Amount':'')};cfg.select.dispatchEvent(new Event('change'));`);
    assert.equal(await js('cfg.handle.close().status'),'blocked');
    await js('cfg.handle.dispose();cfg.markup=cfg.overlay.innerHTML;cfg.nextHandle=cfg.other();cfg.write.resolve({status:"success"});');await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>["rowRules","rowMeta"].includes(x.name)).map(x=>x.name)'),['rowRules','rowMeta']);
    assert.deepEqual(await js('({unchanged:cfg.markup===cfg.overlay.innerHTML,newTop:cfg.nextHandle.isTop()})'),{unchanged:true,newTop:true});
  });
  await test('RR01 清空正负号后准备打开规则窗，force dispose后不新建子层',async()=>{
    await setupRowWrites({signed:true});await js('cfg.write=cfg.defer();cfg.next.rowMeta=cfg.write;cfg.select=cfg.overlay.querySelector(".bill-split-by-field-select");cfg.select.value="是";cfg.select.dispatchEvent(new Event("change"));');
    assert.equal(await js('cfg.handle.close().status'),'blocked');
    await js('cfg.handle.dispose();cfg.markup=cfg.overlay.innerHTML;cfg.nextHandle=cfg.other();cfg.write.resolve({status:"success"});');await tick();
    assert.deepEqual(await js('({writes:cfg.writeCount(),unchanged:cfg.markup===cfg.overlay.innerHTML,newTop:cfg.nextHandle.isTop()})'),{writes:1,unchanged:true,newTop:true});
  });

  // ==================== v3.2.19 发生额取值设置 · 费用账单 ====================
  const FEE_ROW_STATE_JS = `[...cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr')].map(tr=>({
    fee:tr.querySelector('.bill-split-fee-bill-checkbox').checked,
    credit:tr.querySelector('.bill-split-credit-select').disabled,
    debit:tr.querySelector('.bill-split-debit-select').disabled}))`;
  const FEE_FORMULA_UI_JS = `({checked:cfg.overlay.querySelector('.bill-split-fee-formula-checkbox').checked,
    disabled:cfg.overlay.querySelector('.bill-split-fee-formula-checkbox').disabled,
    settings:!cfg.overlay.querySelector('.bill-split-fee-formula-settings-btn').hidden,
    hint:!cfg.overlay.querySelector('.bill-split-fee-formula-hint').hidden})`;
  // v3.2.21：发生额取值两项并排（按字段在右）；新增「费用账单设置」分组（发生额取值特殊处理、字段映射特殊处理）；底部【确认】在【返回】左侧
  await test('FB01 发生额取值设置与费用账单设置文案、费用账单列与底部按钮', async () => {
    await setupRowWrites();
    assert.deepEqual(await js(`({titles:[...cfg.overlay.querySelectorAll('.bill-split-sub-section h3')].map(node=>node.textContent),
      pairs:[...cfg.overlay.querySelectorAll('.bill-split-sub-row-pair')].map(row=>[...row.querySelectorAll(':scope > .bill-split-sub-item > label:first-child')].map(node=>node.textContent)),
      heads:[...cfg.overlay.querySelectorAll('.bill-split-rows-table thead th')].map(node=>node.textContent),
      manage:cfg.overlay.querySelector('.bill-split-amount-rules-manage-btn').textContent,
      footer:[...cfg.overlay.querySelectorAll('.bill-split-rows-footer button')].map(node=>node.textContent),
      fieldMapping:{disabled:cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox').disabled,
        settings:!cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').hidden}})`),
    {titles:['发生额取值设置','费用账单设置'],
      pairs:[['按正负号取发生额','按字段取发生额'],['发生额取值特殊处理','字段映射特殊处理']],
      heads:['账单序号','Currency','Credit Amount','Debit Amount','执行操作','费用账单'],manage:'发生额映射关系管理',
      footer:['确认','返回'],fieldMapping:{disabled:true,settings:false}});
    assert.deepEqual(await js(FEE_FORMULA_UI_JS),{checked:false,disabled:true,settings:false,hint:true});
  });
  await test('FB02 费用账单勾选唯一：立即写入，勾选行 Credit 置灰，以主进程返回的标记为准；失败时按重读的已保存配置显示', async () => {
    await setupRowWrites();
    await js(`cfg.next.rowMeta={status:'success',currentRows:[{seqNo:1,isFeeBill:false},{seqNo:2,isFeeBill:true}]};
      cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[1];cfg.fee.checked=true;cfg.fee.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0])'),[{templateId:7,feeBillSeqNo:2}]);
    assert.deepEqual(await js(FEE_ROW_STATE_JS),[{fee:false,credit:false,debit:false},{fee:true,credit:true,debit:false}]);
    assert.deepEqual(await js(FEE_FORMULA_UI_JS),{checked:false,disabled:false,settings:false,hint:false});
    await js(`cfg.next.rowMeta={status:'success',currentRows:[{seqNo:1,isFeeBill:true},{seqNo:2,isFeeBill:false}]};
      cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[0];cfg.fee.checked=true;cfg.fee.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js(FEE_ROW_STATE_JS),[{fee:true,credit:true,debit:false},{fee:false,credit:false,debit:false}]);
    // 落库后同步阶段失败：不当作回滚，按重读到的已保存配置（库里已取消）显示，保留失败提示
    await js(`cfg.next.rowMeta={status:'failed',message:'费用账单保存失败'};
      cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[0];cfg.fee.checked=false;cfg.fee.dispatchEvent(new Event('change'));`);await tick();
    assert.match(await js('cfg.top().textContent'),/费用账单保存失败/);
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0].feeBillSeqNo)'),[2,1,null]);
    assert.equal(await js('cfg.calls.filter(x=>x.name==="rowRefresh").length'),1);
    assert.deepEqual(await js(FEE_ROW_STATE_JS),[{fee:false,credit:false,debit:false},{fee:false,credit:false,debit:false}]);
  });
  await test('FB07 费用配置保存失败且重读失败：提示关闭重开，暂停本窗口配置写入，关闭、确认与返回仍可用', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.api.templates.getBillSplitConfig=(id,options)=>{if(options&&'activateRestoreSession' in options){cfg.calls.push({name:'rowSessionActivate',args:[id,options.activateRestoreSession]});return Promise.resolve({status:'success',restoreSessionActivated:true});}if(options&&'endRestoreSession' in options){cfg.calls.push({name:'rowSessionEnd',args:[id,options.endRestoreSession]});return Promise.resolve({status:'success',restoreSessionEnded:true});}cfg.calls.push({name:'rowRefresh',args:[id]});return Promise.reject(new Error('读不到'));};
      cfg.next.rowMeta={status:'failed',message:'模板库同步失败'};
      cfg.select=cfg.overlay.querySelector('.bill-split-fee-formula-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    assert.match(await js('cfg.top().textContent'),/模板库同步失败[\s\S]*请关闭后重新打开以确认/);
    await js('cfg.host.closeTop();void 0;');
    assert.deepEqual(await js(`({locked:[...cfg.overlay.querySelectorAll('button, input, select')].filter(node=>!node.matches('.icon-close, .bill-split-rows-done-btn, .bill-split-rows-back-btn')).every(node=>node.disabled),
      close:!cfg.overlay.querySelector('.icon-close').disabled,done:!cfg.overlay.querySelector('.bill-split-rows-done-btn').disabled,
      back:!cfg.overlay.querySelector('.bill-split-rows-back-btn').disabled})`),{locked:true,close:true,done:true,back:true});
    await js(`cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[0];cfg.fee.disabled=false;cfg.fee.checked=true;cfg.fee.dispatchEvent(new Event('change'));`);await tick();
    assert.equal(await js('cfg.calls.filter(x=>x.name==="rowMeta").length'),1);
  });
  await test('FB08 费用行的 Debit 可与停用的 Credit 同列；取消费用账单后按主进程保存的 Credit 显示', async () => {
    await setupRowWrites({feeBill:1});
    await js(`cfg.rows[0].creditSourceField='Amount';cfg.handle.dispose();cfg.openRows();
      cfg.debit=cfg.overlay.querySelector('.bill-split-debit-select');cfg.debit.value='Amount';cfg.debit.dispatchEvent(new Event('change'));void 0;`);await tick();
    assert.equal(await js('cfg.handle.isTop()'),true);
    await js(`cfg.overlay.querySelector('.bill-split-row-complete-btn').click();`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="saveRow").map(x=>[x.args[0].row.creditSourceField,x.args[0].row.debitSourceField])'),[['Amount','Amount']]);
    // 主进程取消费用账单时清掉与 Debit 同列的 Credit
    await js(`cfg.next.rowMeta={status:'success',currentRows:[{seqNo:1,isFeeBill:false,creditSourceField:''},{seqNo:2,isFeeBill:false,creditSourceField:''}]};
      cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[0];cfg.fee.checked=false;cfg.fee.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr')][0].querySelectorAll('.bill-split-row-view-text')[1].textContent`),'');
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr')][0].querySelectorAll('.bill-split-row-view-text')[2].textContent`),'Amount');
  });
  await test('FB06 费用行的 Credit / Debit 只在界面置灰显示为空：关闭特殊取值、取消费用账单后原映射恢复，【完成】按原映射保存', async () => {
    await setupRowWrites({feeBill:1,feeFormula:[{field:'Amount',op:'end'}]});
    await js(`cfg.rows[0].creditSourceField='Amount';cfg.rows[0].debitSourceField='Currency';cfg.handle.dispose();cfg.openRows();void 0;`);
    const cells = `[...cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr')][0]`;
    const view = `({credit:[${cells}.querySelector('.bill-split-credit-select').value,${cells}.querySelector('.bill-split-credit-select').disabled],
      debit:[${cells}.querySelector('.bill-split-debit-select').value,${cells}.querySelector('.bill-split-debit-select').disabled]})`;
    assert.deepEqual(await js(view),{credit:['',true],debit:['',true]});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-formula-checkbox');cfg.select.checked=false;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js(view),{credit:['',true],debit:['Currency',false]});
    await js(`cfg.next.rowMeta={status:'success',currentRows:[{seqNo:1,isFeeBill:false,creditSourceField:'Amount',debitSourceField:'Currency'},{seqNo:2,isFeeBill:false,creditSourceField:''}]};
      cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[0];cfg.fee.checked=false;cfg.fee.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js(view),{credit:['Amount',false],debit:['Currency',false]});
    // 重新勾选后再点【完成】：载荷按原映射保存，不把置灰显示的空值写回
    await js(`cfg.next.rowMeta={status:'success',currentRows:[{seqNo:1,isFeeBill:true},{seqNo:2,isFeeBill:false}]};
      cfg.fee=cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')[0];cfg.fee.checked=true;cfg.fee.dispatchEvent(new Event('change'));`);await tick();
    await js(`cfg.overlay.querySelector('.bill-split-row-complete-btn').click();`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="saveRow").map(x=>[x.args[0].row.creditSourceField,x.args[0].row.debitSourceField,x.args[0].row.rowStatus])'),
      [['Amount','Currency','completed']]);
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.bill-split-rows-table tbody tr')][0].querySelectorAll('.bill-split-row-view-text')[1].textContent`),'');
  });
  await test('FB03 特殊取值勾选即写入，勾选后显示【设置】且费用账单行 Debit 置灰；合并行的费用勾选框禁用', async () => {
    await setupRowWrites({feeBill:2});
    assert.deepEqual(await js(FEE_FORMULA_UI_JS),{checked:false,disabled:false,settings:false,hint:false});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-formula-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0])'),[{templateId:7,feeAmountFormulaEnabled:true}]);
    assert.deepEqual(await js(FEE_FORMULA_UI_JS),{checked:true,disabled:false,settings:true,hint:false});
    assert.deepEqual(await js(FEE_ROW_STATE_JS),[{fee:false,credit:false,debit:false},{fee:true,credit:true,debit:true}]);
    await js(`cfg.select.checked=false;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js(FEE_FORMULA_UI_JS),{checked:false,disabled:false,settings:false,hint:false});
    assert.deepEqual((await js(FEE_ROW_STATE_JS))[1],{fee:true,credit:true,debit:false});

    await setupRowWrites({completed:true,feeBill:1});
    await js(`cfg.rows[0].mergedGroupSeq=1;cfg.rows[1].mergedGroupSeq=1;cfg.handle.dispose();cfg.openRows();void 0;`);
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.bill-split-fee-bill-checkbox')].map(node=>[node.checked,node.disabled])`),[[true,true],[false,true]]);
  });
  await test('FB04 公式弹窗：新增运算字段每次追加一对下拉框，保存校验与载荷，取消不写入', async () => {
    await setupRowWrites({feeBill:2,feeFormula:[]});
    await js(`cfg.overlay.querySelector('.bill-split-fee-formula-settings-btn').click();cfg.formula=cfg.top();cfg.formulaHandle=cfg.host.getTop();void 0;`);
    assert.deepEqual(await js(`({title:cfg.formula.querySelector('.dialog-title').textContent,
      order:[...cfg.formula.querySelector('.bill-split-fee-formula-editor').children].map(node=>node.textContent.trim()),
      actions:[...cfg.formula.querySelectorAll('.dialog-actions button')].map(node=>node.textContent),selects:cfg.formula.querySelectorAll('select').length})`),
    {title:'费用账单发生额设置',order:['新增运算字段','发生额=',''],actions:['保存','取消'],selects:0});
    await js(`cfg.add=()=>cfg.formula.querySelector('.bill-split-fee-formula-add-btn').click();cfg.add();cfg.add();cfg.add();
      cfg.fields=()=>[...cfg.formula.querySelectorAll('.bill-split-fee-formula-field')];cfg.ops=()=>[...cfg.formula.querySelectorAll('.bill-split-fee-formula-operator')];void 0;`);
    assert.deepEqual(await js(`({fields:cfg.fields().length,ops:cfg.ops().length,options:[...cfg.ops()[0].options].map(node=>node.textContent),
      headers:[...cfg.fields()[0].options].map(node=>node.value)})`),
    {fields:3,ops:3,options:['','加','减','乘','除','运算结束'],headers:['','Currency','Amount']});
    // 「运算结束」不在最后一组 → 提示，不写入
    await js(`cfg.fields()[0].value='Amount';cfg.ops()[0].value='end';cfg.fields()[1].value='Currency';cfg.ops()[1].value='end';
      cfg.formula.querySelector('[data-action="save"]').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/「运算结束」只能用在最后一组，第 1 组之后还有运算字段/);
    assert.equal(await js('cfg.calls.filter(x=>x.name==="rowMeta").length'),0);
    // 第 3 组两项空白时忽略
    await js(`cfg.host.closeTop();cfg.ops()[0].value='*';cfg.formula.querySelector('[data-action="save"]').click();`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0])'),
      [{templateId:7,feeAmountFormulaEnabled:true,feeAmountFormula:[{field:'Amount',op:'*'},{field:'Currency',op:'end'}]}]);
    assert.equal(await js('cfg.formulaHandle.isOpen()||!cfg.handle.isTop()'),false);
    // 重开回显已保存的公式；取消不写入
    await js(`cfg.overlay.querySelector('.bill-split-fee-formula-settings-btn').click();cfg.formula=cfg.top();void 0;`);
    assert.deepEqual(await js(`[...cfg.formula.querySelectorAll('select')].map(node=>node.value)`),['Amount','*','Currency','end']);
    await js(`cfg.formula.querySelector('.bill-split-fee-formula-add-btn').click();cfg.formula.querySelector('[data-action="cancel"]').click();`);await tick();
    assert.deepEqual(await js('({calls:cfg.calls.filter(x=>x.name==="rowMeta").length,top:cfg.handle.isTop()})'),{calls:1,top:true});
  });
  await test('FB05 公式弹窗布局：一行 6 个下拉框，第 7 个换行并与首个左对齐，间距一致', async () => {
    await setupRowWrites({feeBill:2,feeFormula:[],layoutOptions:{zoom:1}});
    await js(`cfg.overlay.querySelector('.bill-split-fee-formula-settings-btn').click();cfg.formula=cfg.top();
      for(let i=0;i<4;i+=1) cfg.formula.querySelector('.bill-split-fee-formula-add-btn').click();void 0;`);
    await layout.settle();
    const geometry = await js(`(()=>{const rects=[...cfg.formula.querySelectorAll('.bill-split-fee-formula-grid select')].map(node=>node.getBoundingClientRect());
      const label=cfg.formula.querySelector('.bill-split-fee-formula-label').getBoundingClientRect();
      const card=cfg.formula.querySelector('.modal-card').getBoundingClientRect();
      return {count:rects.length,firstRowTops:new Set(rects.slice(0,6).map(r=>Math.round(r.top))).size,
        wrapped:rects[6].top>rects[0].bottom,alignedLeft:Math.abs(rects[6].left-rects[0].left)<1,
        gap:Math.round(rects[1].left-rects[0].right),labelBeforeGrid:label.right<=rects[0].left,
        insideCard:rects.every(r=>r.right<=card.right&&r.left>=card.left),minWidth:Math.round(Math.min(...rects.map(r=>r.width)))};})()`);
    assert.deepEqual({ ...geometry, minWidth: geometry.minWidth >= 90 }, {count:8,firstRowTops:1,wrapped:true,alignedLeft:true,gap:6,labelBeforeGrid:true,insideCard:true,minWidth:true});
    await js('new Promise(resolve=>setTimeout(resolve,400))');await layout.settle();
    await layout.evidence('bill-split-fee-formula-100', { geometry });
    // Windows 字体下运算符选项（最长「运算结束」）始终完整显示；放大后改为一行两组，字段与运算符不拆开
    await layout.useWindowsFont();
    for (const [zoom, columns] of [[1, 6], [1.25, 4], [1.5, 4]]) {
      await layout.resize(1080, 760, zoom);
      const rows = await js(`(()=>{const rects=[...cfg.formula.querySelectorAll('.bill-split-fee-formula-grid select')].map(node=>node.getBoundingClientRect());
        const card=cfg.formula.querySelector('.modal-card').getBoundingClientRect();
        return {columns:rects.filter(r=>Math.round(r.top)===Math.round(rects[0].top)).length,insideCard:rects.every(r=>r.right<=card.right&&r.left>=card.left)};})()`);
      assert.deepEqual({ ...rows, unfit: await layout.unfitOptions('.bill-split-fee-formula-operator') }, { columns, insideCard: true, unfit: [] }, `缩放 ${zoom}`);
      if (zoom > 1) await layout.evidence(`bill-split-fee-formula-windows-font-${zoom * 100}`, rows);
    }
    await layout.resize(1080, 760, 1); await js('delete document.body.dataset.platform; void 0;');
    await js(`cfg.host.closeTop();void 0;`);await layout.settle();
    await layout.evidence('bill-split-rows-fee-bill-100', {});
  });

  // ==================== v3.2.21 费用账单设置 · 字段映射特殊处理、【确认】/【返回】 ====================
  await test('FB09 字段映射特殊处理：勾选即写入，【设置】弹窗布局与选项顺序、自己输入的输入框、校验与保存载荷，重开回显，取消不写入', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0])'),[{templateId:7,feeFieldMappingEnabled:true}]);
    assert.equal(await js(`!cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').hidden&&cfg.overlay.querySelector('.bill-split-fee-formula-settings-btn').hidden`),true);
    await js(`cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();cfg.mappingHandle=cfg.host.getTop();void 0;`);
    assert.deepEqual(await js(`({title:cfg.mapping.querySelector('.dialog-title').textContent,
      editor:[...cfg.mapping.querySelector('.bill-split-fee-field-mapping-editor').children].map(node=>node.textContent.trim().split(/\\s+/)[0]),
      row:[...cfg.mapping.querySelector('.bill-split-fee-field-mapping-item').children].filter(node=>!node.hidden).map(node=>node.tagName==='SPAN'?node.textContent:node.tagName),
      templateOptions:[...cfg.mapping.querySelector('.bill-split-fee-field-mapping-template-select').options].map(node=>node.textContent),
      valueOptions:[...cfg.mapping.querySelector('.bill-split-fee-field-mapping-value-select').options].map(node=>node.textContent),
      actions:[...cfg.mapping.querySelectorAll('.dialog-actions button')].map(node=>node.textContent)})`),
    {title:'字段映射特殊处理',editor:['新增模板字段','模板字段'],row:['模板字段','SELECT','映射字段','SELECT'],
      templateOptions:['','ValueDate','Description','Payee Name'],valueOptions:['','自己输入','Currency','Amount'],actions:['保存','取消']});
    await js(`cfg.add=()=>cfg.mapping.querySelector('.bill-split-fee-field-mapping-add-btn').click();cfg.add();
      cfg.items=()=>[...cfg.mapping.querySelectorAll('.bill-split-fee-field-mapping-item')];
      cfg.set=(index,field,value,text)=>{const item=cfg.items()[index];item.querySelector('.bill-split-fee-field-mapping-template-select').value=field;
        const select=item.querySelector('.bill-split-fee-field-mapping-value-select');select.value=value;select.dispatchEvent(new Event('change'));
        if(text!==undefined)item.querySelector('.bill-split-fee-field-mapping-input').value=text;};
      cfg.save=()=>cfg.mapping.querySelector('[data-action="save"]').click();
      cfg.set(1,'','input','');void 0;`);
    assert.deepEqual(await js(`({count:cfg.items().length,input:cfg.items().map(item=>!item.querySelector('.bill-split-fee-field-mapping-input').hidden)})`),{count:2,input:[false,true]});
    await js('cfg.save();');await tick();
    assert.match(await js('cfg.top().textContent'),/第 2 行：请选择模板字段[\s\S]*第 2 行：请输入映射值/);
    await js(`cfg.host.closeTop();cfg.set(0,'Description','input','手续费');cfg.set(1,'Description','field:Amount');cfg.save();`);await tick();
    assert.match(await js('cfg.top().textContent'),/第 2 行：模板字段「Description」重复/);
    // v3.2.22 B113：写出边界已转义字面 _xHHHH_，自己输入的这类文本不再在保存前拒绝（只报第 2 行的重复，不报第 1 行）
    await js(`cfg.host.closeTop();cfg.set(0,'Description','input','FEE_X0041_');cfg.set(1,'Description','field:Amount');cfg.save();`);await tick();
    assert.match(await js('cfg.top().textContent'),/第 2 行：模板字段「Description」重复/);
    assert.doesNotMatch(await js('cfg.top().textContent'),/第 1 行|会被改写/);
    await js(`cfg.host.closeTop();cfg.set(0,'Description','input','手续费');cfg.set(1,'Description','field:Amount');cfg.save();`);await tick();
    assert.match(await js('cfg.top().textContent'),/第 2 行：模板字段「Description」重复/);
    assert.equal(await js('cfg.calls.filter(x=>x.name==="rowMeta").length'),1);
    // 第 3 行两个下拉框都为空白：保存时忽略；自己输入的值去首尾空白
    await js(`cfg.host.closeTop();cfg.set(0,'Description','input','  手续费 ');cfg.set(1,'Payee Name','field:Amount');cfg.add();cfg.save();`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0])[1]'),
      {templateId:7,feeFieldMappingEnabled:true,feeFieldMappings:[{templateField:'Description',valueType:'input',value:'手续费'},{templateField:'Payee Name',valueType:'field',value:'Amount'}]});
    assert.equal(await js('cfg.mappingHandle.isOpen()||!cfg.handle.isTop()'),false);
    await js(`cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();void 0;`);
    assert.deepEqual(await js(`[...cfg.mapping.querySelectorAll('.bill-split-fee-field-mapping-item')].map(item=>[item.querySelector('.bill-split-fee-field-mapping-template-select').value,
      item.querySelector('.bill-split-fee-field-mapping-value-select').value,item.querySelector('.bill-split-fee-field-mapping-input').hidden?null:item.querySelector('.bill-split-fee-field-mapping-input').value])`),
    [['Description','input','手续费'],['Payee Name','field:Amount',null]]);
    await js(`cfg.mapping.querySelector('.bill-split-fee-field-mapping-add-btn').click();cfg.mapping.querySelector('[data-action="cancel"]').click();`);await tick();
    assert.deepEqual(await js('({calls:cfg.calls.filter(x=>x.name==="rowMeta").length,top:cfg.handle.isTop()})'),{calls:2,top:true});
  });
  await test('FB10 字段映射特殊处理：已不在可选范围的模板字段与映射字段显示「（已删除）」并标红；名为「自己输入」的表头与选项互不混淆', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.rowTemplate={id:7,name:'删行测试模板',headers:['Currency','自己输入']};cfg.handle.dispose();
      cfg.meta.feeFieldMappingEnabled=true;cfg.meta.feeFieldMappings=[{templateField:'Remark',valueType:'field',value:'旧列'},{templateField:'Description',valueType:'field',value:'自己输入'}];
      cfg.openRows();cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();void 0;`);
    assert.deepEqual(await js(`[...cfg.mapping.querySelectorAll('.bill-split-fee-field-mapping-item')].map(item=>{const t=item.querySelector('.bill-split-fee-field-mapping-template-select');const v=item.querySelector('.bill-split-fee-field-mapping-value-select');
      return [t.selectedOptions[0].textContent,t.classList.contains('is-stale'),v.selectedOptions[0].textContent,v.classList.contains('is-stale'),item.querySelector('.bill-split-fee-field-mapping-input').hidden];})`),
    [['Remark（已删除）',true,'旧列（已删除）',true,true],['Description',false,'自己输入（模板文件字段）',false,true]]);
    assert.deepEqual(await js(`[...cfg.mapping.querySelectorAll('.bill-split-fee-field-mapping-item')[1].querySelectorAll('.bill-split-fee-field-mapping-value-select option')].map(node=>[node.value,node.textContent])`),
      [['blank',''],['input','自己输入'],['field:Currency','Currency'],['field:自己输入','自己输入（模板文件字段）']]);
  });
  await test('FB13 字段映射特殊处理弹窗布局：「新增模板字段」在「模板字段」左侧，各行左对齐、控件不超出卡片，自己输入时输入框在下拉框右侧', async () => {
    await setupRowWrites({feeBill:2,layoutOptions:{zoom:1}});
    await js(`cfg.meta.feeFieldMappingEnabled=true;cfg.meta.feeFieldMappings=[{templateField:'Description',valueType:'input',value:'手续费'},{templateField:'Payee Name',valueType:'field',value:'Amount'},{templateField:'ValueDate',valueType:'blank',value:''}];
      cfg.handle.dispose();cfg.openRows();cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();void 0;`);
    await layout.settle();
    const geometry = await js(`(()=>{const rect=node=>node.getBoundingClientRect();const card=rect(cfg.mapping.querySelector('.modal-card'));
      const add=rect(cfg.mapping.querySelector('.bill-split-fee-field-mapping-add-btn'));
      const items=[...cfg.mapping.querySelectorAll('.bill-split-fee-field-mapping-item')];
      const firstLabel=rect(items[0].querySelector('.bill-split-fee-field-mapping-label'));
      const controls=items.flatMap(item=>[...item.children].filter(node=>!node.hidden).map(rect));
      const firstValue=rect(items[0].querySelector('.bill-split-fee-field-mapping-value-select'));const input=rect(items[0].querySelector('.bill-split-fee-field-mapping-input'));
      return {addBeforeLabel:add.right<=firstLabel.left,sameTop:Math.abs(add.top-firstLabel.top)<12,
        alignedLeft:new Set(items.map(item=>Math.round(rect(item).left))).size,stacked:items.every((item,index)=>index===0||rect(item).top>=rect(items[index-1]).bottom),
        inputRight:input.left>=firstValue.right&&Math.abs(input.top-firstValue.top)<1,
        insideCard:controls.every(r=>r.right<=card.right&&r.left>=card.left)};})()`);
    assert.deepEqual(geometry,{addBeforeLabel:true,sameTop:true,alignedLeft:1,stacked:true,inputRight:true,insideCard:true});
    await js('new Promise(resolve=>setTimeout(resolve,400))');await layout.settle();
    await layout.evidence('bill-split-fee-field-mapping-100', { geometry });
  });
  await test('FB14 字段映射特殊处理：无法识别的取值类型显示为无效并要求重选；改选有效项后取消标红；同名表头只列一次', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.rowTemplate={id:7,name:'删行测试模板',headers:['Currency','参考号','参考号','']};cfg.handle.dispose();
      cfg.meta.feeFieldMappingEnabled=true;cfg.meta.feeFieldMappings=[{templateField:'Description',valueType:'',value:'旧值'},{templateField:'Payee Name',valueType:'field',value:'已删列'}];
      cfg.openRows();cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();
      cfg.items=()=>[...cfg.mapping.querySelectorAll('.bill-split-fee-field-mapping-item')];
      cfg.value=(index)=>cfg.items()[index].querySelector('.bill-split-fee-field-mapping-value-select');void 0;`);
    assert.deepEqual(await js(`({first:[cfg.value(0).selectedOptions[0].textContent,cfg.value(0).classList.contains('is-stale')],
      second:[cfg.value(1).selectedOptions[0].textContent,cfg.value(1).classList.contains('is-stale')],
      options:[...cfg.value(0).options].filter(node=>!node.dataset.stale).map(node=>node.textContent)})`),
    {first:['旧值（无效）',true],second:['已删列（已删除）',true],options:['','自己输入','Currency','参考号']});
    await js(`cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/第 1 行：映射字段无效，请重新选择/);
    assert.equal(await js('cfg.calls.filter(x=>x.name==="rowMeta").length'),0);
    await js(`cfg.host.closeTop();cfg.value(0).value='input';cfg.value(0).dispatchEvent(new Event('change'));
      cfg.value(1).value='field:参考号';cfg.value(1).dispatchEvent(new Event('change'));
      cfg.items()[0].querySelector('.bill-split-fee-field-mapping-input').value='手续费';void 0;`);
    assert.deepEqual(await js(`[cfg.value(0).classList.contains('is-stale'),cfg.value(1).classList.contains('is-stale')]`),[false,false]);
    await js(`cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0].feeFieldMappings)[0]'),
      [{templateField:'Description',valueType:'input',value:'手续费'},{templateField:'Payee Name',valueType:'field',value:'参考号'}]);
  });
  await test('FB15 指定账单序号面板打开时按下【返回】/ ×：不提交面板选择，直接按未修改关闭', async () => {
    for (const selector of ['.bill-split-rows-back-btn', '.icon-close']) {
      await setupRowWrites({signed:true});
      await js(`cfg.trigger=cfg.overlay.querySelector('.bill-split-signed-target-seq-picker .bill-split-target-seq-trigger');cfg.trigger.click();
        cfg.overlay.querySelectorAll('.bill-split-signed-target-seq-panel input').forEach(node=>{node.checked=node.value==='2';});
        cfg.closer=cfg.overlay.querySelector(${JSON.stringify(selector)});
        cfg.closer.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));cfg.closer.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));cfg.closer.click();`);await tick();
      assert.deepEqual(await js('({open:cfg.handle.isOpen(),writes:cfg.writeCount()})'),{open:false,writes:0});
    }
  });
  await test('FB17 打开时主进程没有签发恢复令牌：提示无法建立撤销点，不打开可写入的行管理', async () => {
    await openMappingRows();
    await js(`cfg.rowsHandle.close();cfg.next.rowRefresh={status:'success',billSplitRows:cfg.rows,billSplitAmountRules:[],billSplitMeta:cfg.meta,restoreToken:null};cfg.openRowsButton.click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/无法建立【返回】的撤销点/);
    assert.equal(await js('document.querySelectorAll(".bill-split-rows-card").length'),0);
  });
  await test('FB18 撤销失败后清空合并账单的待提交序号，合并【完成】要求按重读后的行重新选择', async () => {
    await setupRowWrites({completed:true,groups:[]});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.disabled=false;
      cfg.overlay.querySelector('.bill-split-row-count-input').value='3';cfg.overlay.querySelector('.bill-split-row-count-done-btn').click();`);await tick();
    await js(`cfg.merge=cfg.overlay.querySelector('.bill-split-merge-checkbox');cfg.merge.checked=true;cfg.merge.dispatchEvent(new Event('change'));
      cfg.overlay.querySelector('.bill-split-merge-picker-trigger').click();
      cfg.overlay.querySelectorAll('.bill-split-merge-picker-panel input').forEach(node=>{node.checked=true;node.dispatchEvent(new Event('change'));});
      cfg.next.rowMeta={status:'failed',message:'模板库同步失败'};cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/未能撤销本次修改/);
    await js(`cfg.host.closeTop();cfg.overlay.querySelector('.bill-split-merge-done-btn').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/合并账单至少需要选择 2 个账单序号/);
    assert.deepEqual(await js(`({trigger:cfg.overlay.querySelector('.bill-split-merge-picker-trigger').textContent,merges:cfg.calls.filter(x=>x.name==='saveMerge').length})`),
      {trigger:'请选择账单序号',merges:0});
  });
  await test('FB19 字段映射特殊处理：表头含换行时选项值保留原始 CRLF，保存的列名与表头一致', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.rowTemplate={id:7,name:'删行测试模板',headers:['Currency','参考\\r\\n号']};cfg.handle.dispose();
      cfg.meta.feeFieldMappingEnabled=true;cfg.meta.feeFieldMappings=[{templateField:'Description',valueType:'field',value:'参考\\r\\n号'}];
      cfg.openRows();cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();
      cfg.valueSelect=cfg.mapping.querySelector('.bill-split-fee-field-mapping-value-select');void 0;`);
    assert.deepEqual(await js(`({selected:cfg.valueSelect.value,stale:cfg.valueSelect.classList.contains('is-stale'),count:cfg.valueSelect.options.length})`),
      {selected:'field:参考\r\n号',stale:false,count:4});
    await js(`cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0].feeFieldMappings)[0]'),
      [{templateField:'Description',valueType:'field',value:'参考\r\n号'}]);
  });
  await test('FB20 字段映射特殊处理：未编辑的固定值原样保存（保留换行），编辑后以输入为准', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.handle.dispose();cfg.meta.feeFieldMappingEnabled=true;
      cfg.meta.feeFieldMappings=[{templateField:'Description',valueType:'input',value:'手续费\\n第二行'},{templateField:'Payee Name',valueType:'input',value:'银行'}];
      cfg.openRows();cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();
      cfg.inputs=[...cfg.mapping.querySelectorAll('.bill-split-fee-field-mapping-input')];
      cfg.inputs[1].value=' 某银行 ';cfg.inputs[1].dispatchEvent(new Event('input'));
      cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0].feeFieldMappings)[0]'),
      [{templateField:'Description',valueType:'input',value:'手续费\n第二行'},{templateField:'Payee Name',valueType:'input',value:'某银行'}]);
  });
  await test('FB21 撤销令牌失效（模板在打开后被替换）：不提示重试，暂停配置写入，【返回】/ × 只关闭', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    await js(`cfg.next.rowMeta={status:'error',errorCode:'BILL_SPLIT_RESTORE_TOKEN_STALE',message:'撤销修改失败：打开时记下的配置无法核对'};cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/无法核对/);
    assert.equal(await js('/再次点击【返回】重试/.test(cfg.top().textContent)'),false);
    await js('cfg.host.closeTop();void 0;');
    assert.deepEqual(await js(`({reads:cfg.calls.filter(x=>x.name==="rowRefresh").length,
      locked:[...cfg.overlay.querySelectorAll('button, input, select')].filter(node=>!node.matches('.icon-close, .bill-split-rows-done-btn, .bill-split-rows-back-btn')).every(node=>node.disabled)})`),
    {reads:0,locked:true});
    await js(`cfg.overlay.querySelector('.icon-close').click();`);await tick();
    assert.deepEqual(await js('({open:cfg.handle.isOpen(),restores:cfg.calls.filter(x=>x.name==="rowMeta"&&x.args[0].restoreSnapshot).length})'),{open:false,restores:1});
  });
  await test('FB22 保存后重读失败暂停了配置写入：【返回】仍按打开时的快照撤销（不把已落库的修改当作确认保留）', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    await js(`cfg.api.templates.getBillSplitConfig=(id,options)=>{if(options&&'activateRestoreSession' in options){cfg.calls.push({name:'rowSessionActivate',args:[id,options.activateRestoreSession]});return Promise.resolve({status:'success',restoreSessionActivated:true});}if(options&&'endRestoreSession' in options){cfg.calls.push({name:'rowSessionEnd',args:[id,options.endRestoreSession]});return Promise.resolve({status:'success',restoreSessionEnded:true});}cfg.calls.push({name:'rowRefresh',args:[id]});return Promise.reject(new Error('读不到'));};
      cfg.next.rowMeta={status:'failed',message:'模板库同步失败'};
      cfg.select=cfg.overlay.querySelector('.bill-split-fee-formula-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    assert.match(await js('cfg.top().textContent'),/请关闭后重新打开以确认/);
    await js('cfg.host.closeTop();cfg.overlay.querySelector(".bill-split-rows-back-btn").click();');await tick();
    assert.deepEqual(await js('({open:cfg.handle.isOpen(),restores:cfg.calls.filter(x=>x.name==="rowMeta"&&x.args[0].restoreSnapshot).map(x=>x.args[0].restoreToken)})'),
      {open:false,restores:['token-7']});
  });
  await test('FB23 行管理窗口释放即带本窗口令牌结束撤销会话：【确认】、所属窗口整体关闭、根弹窗替换都结束，每个窗口只结束一次', async () => {
    const ends = 'cfg.calls.filter(x=>x.name==="rowSessionEnd").map(x=>x.args)';
    await setupRowWrites({feeBill:2});
    assert.deepEqual(await js(ends), [], '打开期间不结束会话');
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowSessionActivate").map(x=>x.args)'), [[7,'token-7']], '挂载时激活本窗口的撤销会话');
    await js(`cfg.overlay.querySelector('.bill-split-rows-done-btn').click();`);await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),ends:${ends}})`),{open:false,ends:[[7,'token-7']]});
    await setupRowWrites({feeBill:2});
    await js(`cfg.host.closeOwner('application','navigation');void 0;`);await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),ends:${ends}})`),{open:false,ends:[[7,'token-7']]});
    await setupRowWrites({feeBill:2});
    await js(`cfg.bridge.openModal(()=>cfg.dialogs.createAlertDialog('替换'));void 0;`);await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),ends:${ends}})`),{open:false,ends:[[7,'token-7']]});
  });
  await test('FB25 撤销会话激活成功前不写库：激活失败即提示并暂停配置写入，【返回】只关闭不撤销；激活在途时写入等待结果', async () => {
    const reopen = (activation) => js(`cfg.overlay.querySelector('.bill-split-rows-done-btn').click();cfg.calls=[];cfg.next.rowSessionActivate=${activation};cfg.openRows();void 0;`);
    const toggleMapping = 'cfg.select=cfg.overlay.querySelector(".bill-split-fee-field-mapping-checkbox");cfg.select.checked=true;cfg.select.dispatchEvent(new Event("change"));void 0;';
    const state = `({open:cfg.handle.isOpen(),writes:cfg.writeCount(),notice:/未能建立【返回】的撤销点/.test(cfg.top().textContent),
      locked:cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox').disabled,back:cfg.overlay.querySelector('.bill-split-rows-back-btn').disabled})`;
    // 挂载时激活即失败（会话已被迟到的旧打开请求挤掉）：提示并暂停写入，【返回】只关闭
    await setupRowWrites({feeBill:2});await tick();
    await reopen(`{status:'success',restoreSessionActivated:false}`);await tick();
    assert.deepEqual(await js(state),{open:true,writes:0,notice:true,locked:true,back:false});
    await js(`cfg.host.closeTop();`);await tick();
    await js(toggleMapping);await tick();
    assert.equal(await js('cfg.writeCount()'),0,'暂停后不写库');
    await js(`cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),restores:cfg.calls.filter(x=>x.name==="rowMeta").length,ends:cfg.calls.filter(x=>x.name==="rowSessionEnd").map(x=>x.args)})`),
      {open:false,restores:0,ends:[[7,'token-7']]});
    // 激活在途时发起写入：等待激活结果；失败则不写库、提示并暂停
    await setupRowWrites({feeBill:2});await tick();
    await reopen('cfg.act=cfg.defer()');await js(toggleMapping);await tick();
    assert.equal(await js('cfg.writeCount()'),0,'激活在途时写入等待');
    await js(`cfg.act.resolve({status:'success',restoreSessionActivated:false});`);await tick();
    assert.deepEqual(await js(state),{open:true,writes:0,notice:true,locked:true,back:false});
    // 激活在途时更改「按正负号取发生额」、随后激活失败：金额结算回调不解除暂停，选择框还原为已保存值并保持锁定，行控件同样锁定
    await setupRowWrites({feeBill:2});await tick();
    await reopen('cfg.act=cfg.defer()');
    await js(`cfg.signed=cfg.overlay.querySelector('.bill-split-signed-select');cfg.signed.value='Amount';cfg.signed.dispatchEvent(new Event('change'));void 0;`);await tick();
    await js(`cfg.act.resolve({status:'success',restoreSessionActivated:false});`);await tick();
    await js('cfg.host.closeTop();');await tick();
    assert.deepEqual(await js(`({writes:cfg.writeCount(),value:cfg.signed.value,signedLocked:cfg.signed.disabled,
      rowControls:[...cfg.overlay.querySelectorAll('.bill-split-rows-table tbody select, .bill-split-rows-table tbody button')].every(node=>node.disabled),
      back:cfg.overlay.querySelector('.bill-split-rows-back-btn').disabled})`),{writes:0,value:'',signedLocked:true,rowControls:true,back:false});
    // 激活 IPC 异常同样按失败处理
    await setupRowWrites({feeBill:2});await tick();
    await reopen(`{promise:Promise.reject(new Error('ipc'))}`);await tick();
    assert.deepEqual(await js(state),{open:true,writes:0,notice:true,locked:true,back:false});
    // 激活在途时发起写入、随后激活成功：写入照常发出
    await setupRowWrites({feeBill:2});await tick();
    await reopen('cfg.act=cfg.defer()');await js(toggleMapping);await tick();
    assert.equal(await js('cfg.writeCount()'),0);
    await js(`cfg.act.resolve({status:'success',restoreSessionActivated:true});`);await tick();
    assert.deepEqual(await js(`({writes:cfg.writeCount(),notice:/未能建立【返回】的撤销点/.test(document.body.textContent)})`),{writes:1,notice:false});
  });
  await test('FB26 激活在途时窗口被销毁：迟到的激活成功不再发出写入；激活失败时【设置】子窗在顶也提示原因，子窗保存再次提示、不写库', async () => {
    const reopen = (activation) => js(`cfg.overlay.querySelector('.bill-split-rows-done-btn').click();cfg.calls=[];cfg.next.rowSessionActivate=${activation};cfg.openRows();void 0;`);
    await setupRowWrites({feeBill:2});await tick();
    await reopen('cfg.act=cfg.defer()');
    await js('cfg.select=cfg.overlay.querySelector(".bill-split-fee-field-mapping-checkbox");cfg.select.checked=true;cfg.select.dispatchEvent(new Event("change"));void 0;');await tick();
    await js(`cfg.handle.dispose();cfg.act.resolve({status:'success',restoreSessionActivated:true});`);await tick();
    assert.deepEqual(await js(`({writes:cfg.writeCount(),ends:cfg.calls.filter(x=>x.name==="rowSessionEnd").map(x=>x.args)})`),{writes:0,ends:[[7,'token-7']]});
    // 已有字段映射设置：激活回包前打开【设置】，随后激活失败
    await setupRowWrites({feeBill:2});await tick();
    await js(`cfg.meta.feeFieldMappingEnabled=true;cfg.meta.feeFieldMappings=[{templateField:'Description',valueType:'input',value:'手续费'}];`);
    await reopen('cfg.act=cfg.defer()');
    await js(`cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();cfg.mappingHandle=cfg.host.getTop();
      cfg.act.resolve({status:'success',restoreSessionActivated:false});`);await tick();
    assert.deepEqual(await js(`({notice:/未能建立【返回】的撤销点/.test(cfg.top().textContent),mappingOpen:cfg.mappingHandle.isOpen()})`),{notice:true,mappingOpen:true});
    await js('cfg.host.closeTop();');await tick();
    await js(`cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.deepEqual(await js(`({notice:/未能建立【返回】的撤销点/.test(cfg.top().textContent),writes:cfg.writeCount()})`),{notice:true,writes:0});
    await js('cfg.host.closeTop();');await tick();
    await js(`[...cfg.mapping.querySelectorAll('.dialog-actions button')].find(node=>node.textContent==='取消').click();`);await tick();
    assert.deepEqual(await js(`({mappingOpen:cfg.mappingHandle.isOpen(),rowsTop:cfg.handle.isTop(),writes:cfg.writeCount()})`),{mappingOpen:false,rowsTop:true,writes:0});
  });
  await test('FB27 保存已生效但模板库文件同步失败：按已保存处理并提示（设置子窗关闭后在行管理提示）；重读失败后子窗再保存提示暂停原因；两个下拉框各有可访问名称', async () => {
    const SYNC = '已保存，本次设置已生效；模板库文件同步失败，下次启动或修改模板时会重新同步';
    const openSettings = `cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').click();cfg.mapping=cfg.top();cfg.mappingHandle=cfg.host.getTop();
      cfg.item=cfg.mapping.querySelector('.bill-split-fee-field-mapping-item');`;
    // 行管理上的勾选：已保存、提示同步失败
    await setupRowWrites({feeBill:2});
    await js(`cfg.next.rowMeta={status:'success',librarySyncFailed:true,message:${JSON.stringify(SYNC)}};
      cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    assert.deepEqual(await js(`({notice:cfg.top().textContent.includes(${JSON.stringify(SYNC)}),checked:cfg.select.checked,
      settings:!cfg.overlay.querySelector('.bill-split-fee-field-mapping-settings-btn').hidden,writes:cfg.writeCount()})`),{notice:true,checked:true,settings:true,writes:1});
    await js('cfg.host.closeTop();');await tick();
    // 【设置】子窗保存：子窗关闭、行管理提示，设置照常接纳；两个下拉框按 id 关联各自的标签
    await js(openSettings);
    assert.deepEqual(await js(`[...cfg.item.querySelectorAll('select')].map(node=>document.getElementById(node.getAttribute('aria-labelledby'))?.textContent)`),['模板字段','映射字段']);
    await js(`const selects=cfg.item.querySelectorAll('select');selects[0].value='Description';selects[1].value='input';selects[1].dispatchEvent(new Event('change'));
      cfg.item.querySelector('.bill-split-fee-field-mapping-input').value='手续费';
      cfg.next.rowMeta={status:'success',librarySyncFailed:true,message:${JSON.stringify(SYNC)}};cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.deepEqual(await js(`({mappingOpen:cfg.mappingHandle.isOpen(),notice:cfg.top().textContent.includes(${JSON.stringify(SYNC)}),
      rowsUnderNotice:!cfg.handle.isTop()&&cfg.handle.isOpen()})`),{mappingOpen:false,notice:true,rowsUnderNotice:true});
    await js('cfg.host.closeTop();');await tick();
    // 保存失败且重读失败后（暂停配置写入），子窗再次保存提示暂停原因、不写库
    await js(openSettings);
    await js(`cfg.next.rowMeta={status:'error',message:'保存失败'};cfg.next.rowRefresh={status:'error',message:'读取失败'};
      cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/当前配置未能重新读取/);
    await js('cfg.host.closeTop();');await tick();
    const writesBefore = await js('cfg.writeCount()');
    await js(`cfg.mapping.querySelector('[data-action="save"]').click();`);await tick();
    assert.deepEqual(await js(`({notice:/已暂停保存/.test(cfg.top().textContent),writes:cfg.writeCount()})`),{notice:true,writes:writesBefore});
  });
  await test('FB24 【返回】撤销成功但模板库文件同步失败：照常关闭并提示配置已撤销、文件未同步，不重复撤销', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    await js(`cfg.next.rowMeta={status:'success',restored:true,librarySyncFailed:true,message:'已撤销本次修改；模板库文件同步失败，下次启动或修改模板时会重新同步'};
      cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.deepEqual(await js(`({open:cfg.handle.isOpen(),restores:cfg.calls.filter(x=>x.name==="rowMeta"&&x.args[0].restoreSnapshot).length,
      notice:/已撤销本次修改；模板库文件同步失败/.test(cfg.top().textContent),ends:cfg.calls.filter(x=>x.name==="rowSessionEnd").map(x=>x.args)})`),
      {open:false,restores:1,notice:true,ends:[[7,'token-7']]});
    // 撤销在途时原行管理被强制销毁、新窗口已打开：迟到的成功结果不把旧模板的同步提示弹到新窗口
    await setupRowWrites({feeBill:2});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    await js(`cfg.write=cfg.defer();cfg.next.rowMeta=cfg.write;cfg.overlay.querySelector('.bill-split-rows-back-btn').click();
      cfg.handle.dispose();cfg.nextHandle=cfg.other();cfg.nextMarkup=cfg.top().innerHTML;
      cfg.write.resolve({status:'success',restored:true,librarySyncFailed:true,message:'已撤销本次修改；模板库文件同步失败，下次启动或修改模板时会重新同步'});`);await tick();
    assert.deepEqual(await js(`({newTop:cfg.nextHandle.isTop(),unchanged:cfg.nextMarkup===cfg.top().innerHTML,
      notice:/模板库文件同步失败/.test(document.body.textContent)})`),{newTop:true,unchanged:true,notice:false});
  });
  await test('FB11 【返回】/ ×：未写入直接关闭；写入后按打开时的快照恢复再关闭；【确认】保留不恢复', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.deepEqual(await js('({open:cfg.handle.isOpen(),writes:cfg.writeCount()})'),{open:false,writes:0});
    for (const selector of ['.icon-close', '.bill-split-rows-back-btn']) {
      await setupRowWrites({feeBill:2,feeFormula:[{field:'Amount',op:'end'}]});
      await js(`cfg.snapshot=structuredClone({templateId:7,billSplitRows:cfg.rows,billSplitAmountRules:cfg.initialRules,billSplitMeta:cfg.meta});
        cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
      await js(`cfg.write=cfg.defer();cfg.next.rowMeta=cfg.write;cfg.overlay.querySelector(${JSON.stringify(selector)}).click();`);
      // 恢复进行中持父写锁：不能再次关闭或写入
      assert.equal(await js('cfg.handle.close().status'),'blocked');
      await js('cfg.overlay.querySelector(".bill-split-row-complete-btn").dispatchEvent(new Event("click"));cfg.write.resolve({status:"success",restored:true});');await tick();
      assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowMeta").map(x=>x.args[0])[1]'),{templateId:7,restoreSnapshot:await js('cfg.snapshot'),restoreToken:'token-7'});
      assert.deepEqual(await js('({open:cfg.handle.isOpen(),writes:cfg.writeCount()})'),{open:false,writes:2});
    }
    await setupRowWrites({feeBill:2});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    await js(`cfg.overlay.querySelector('.bill-split-rows-done-btn').click();`);await tick();
    assert.deepEqual(await js('({open:cfg.handle.isOpen(),writes:cfg.writeCount()})'),{open:false,writes:1});
  });
  await test('FB12 【返回】恢复失败：提示并留在弹窗，按重读的已保存配置显示，可再次【返回】；重读也失败时暂停配置写入，【返回】只关闭不再写库', async () => {
    await setupRowWrites({feeBill:2});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));`);await tick();
    await js(`cfg.meta={...cfg.meta,feeFieldMappingEnabled:true};cfg.next.rowMeta={status:'failed',message:'模板库同步失败'};cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/未能撤销本次修改：模板库同步失败[\s\S]*再次点击【返回】重试/);
    await js('cfg.host.closeTop();void 0;');
    assert.deepEqual(await js(`({open:cfg.handle.isTop(),reads:cfg.calls.filter(x=>x.name==="rowRefresh").length,
      checked:cfg.overlay.querySelector('.bill-split-fee-field-mapping-checkbox').checked,
      enabled:!cfg.overlay.querySelector('.bill-split-row-count-done-btn').disabled})`),{open:true,reads:1,checked:true,enabled:true});
    await js(`cfg.api.templates.getBillSplitConfig=(id,options)=>{if(options&&'activateRestoreSession' in options){cfg.calls.push({name:'rowSessionActivate',args:[id,options.activateRestoreSession]});return Promise.resolve({status:'success',restoreSessionActivated:true});}if(options&&'endRestoreSession' in options){cfg.calls.push({name:'rowSessionEnd',args:[id,options.endRestoreSession]});return Promise.resolve({status:'success',restoreSessionEnded:true});}cfg.calls.push({name:'rowRefresh',args:[id]});return Promise.reject(new Error('读不到'));};
      cfg.next.rowMeta={status:'failed',message:'撤销服务失败'};cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/未能撤销本次修改：撤销服务失败[\s\S]*请关闭后重新打开以确认/);
    await js('cfg.host.closeTop();void 0;');
    assert.deepEqual(await js(`({locked:[...cfg.overlay.querySelectorAll('button, input, select')].filter(node=>!node.matches('.icon-close, .bill-split-rows-done-btn, .bill-split-rows-back-btn')).every(node=>node.disabled),
      back:!cfg.overlay.querySelector('.bill-split-rows-back-btn').disabled})`),{locked:true,back:true});
    await js(`cfg.overlay.querySelector('.bill-split-rows-back-btn').click();`);await tick();
    assert.deepEqual(await js('({open:cfg.handle.isOpen(),restores:cfg.calls.filter(x=>x.name==="rowMeta"&&x.args[0].restoreSnapshot).length})'),{open:false,restores:2});
  });
  await test('FB16 撤销失败后按重读结果收起指定账单序号面板，之后点【确认】不把面板里已撤销的选择写回', async () => {
    await setupRowWrites({signed:true});
    await js(`cfg.select=cfg.overlay.querySelector('.bill-split-signed-target-seq-checkbox');cfg.select.checked=true;cfg.select.dispatchEvent(new Event('change'));
      cfg.trigger=cfg.overlay.querySelector('.bill-split-signed-target-seq-picker .bill-split-target-seq-trigger');cfg.trigger.click();
      cfg.overlay.querySelectorAll('.bill-split-signed-target-seq-panel input').forEach(node=>{node.checked=node.value==='2';});
      cfg.overlay.querySelector('.bill-split-row-count-input').dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));`);await tick();
    // 已写过一次（序号 2）；再打开面板改选 1，按下【返回】时撤销失败
    await js(`cfg.trigger.click();cfg.overlay.querySelectorAll('.bill-split-signed-target-seq-panel input').forEach(node=>{node.checked=node.value==='1';});
      cfg.next.rowMeta={status:'failed',message:'模板库同步失败'};cfg.back=cfg.overlay.querySelector('.bill-split-rows-back-btn');
      cfg.back.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));cfg.back.click();`);await tick();
    assert.match(await js('cfg.top().textContent'),/未能撤销本次修改/);
    await js('cfg.host.closeTop();void 0;');
    assert.equal(await js(`cfg.overlay.querySelector('.bill-split-signed-target-seq-panel').hidden`),true);
    await js(`cfg.done=cfg.overlay.querySelector('.bill-split-rows-done-btn');cfg.done.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));cfg.done.click();`);await tick();
    assert.deepEqual(await js('({open:cfg.handle.isOpen(),seqWrites:cfg.calls.filter(x=>x.name==="rowMeta"&&x.args[0].signedAmountTargetSeqNos).map(x=>x.args[0].signedAmountTargetSeqNos)})'),
      {open:false,seqWrites:[[2]]});
  });

  async function openMappingRows() {
    await setupRowWrites();
    await js(`cfg.mappingHandle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.rowTemplate,targetFields:['是否拆分/合并明细账单'],mappings:[{templateField:'是否拆分/合并明细账单',mappedField:'是'}],billSplitRows:cfg.rows})).handle;
      cfg.mappingOverlay=cfg.top();cfg.openRowsButton=cfg.mappingOverlay.querySelector('.bill-split-group-btn');cfg.openRowsButton.click();void 0;`);
    await tick();
    await js('cfg.rowsHandle=cfg.host.getTop();cfg.rowsOverlay=cfg.top();void 0;');
  }
  async function setupMappingRowsReturn() {
    await openMappingRows();
    await js(`cfg.calls=[];cfg.returnRead=cfg.defer();cfg.next.rowRefresh=cfg.returnRead;cfg.rowsOverlay.querySelector('.icon-close').click();void 0;`);
  }
  await test('RR01 实际映射→行管理异步返回保持原子层，禁止重复返回及普通关闭旁路',async()=>{
    await setupMappingRowsReturn();
    assert.equal(await js('cfg.rowsHandle.isTop()&&cfg.mappingOverlay.inert'),true);
    await js('cfg.rowsOverlay.querySelector(".icon-close").dispatchEvent(new Event("click"));cfg.rowsOverlay.querySelector(".bill-split-row-complete-btn").dispatchEvent(new Event("click"));');
    assert.deepEqual(await js(`({reads:cfg.calls.filter(x=>x.name==='rowRefresh').length,writes:cfg.writeCount(),rows:cfg.rowsHandle.close().status,submitted:cfg.rowsHandle.close({status:'submitted'}).status,owner:cfg.host.closeOwner('application','navigation').status,parent:cfg.mappingHandle.close().status,escape:cfg.rowsHandle.close({status:'cancelled',reason:'escape'}).status,root:cfg.bridge.openModal(()=>cfg.dialogs.createAlertDialog('错误替换')).status})`),
      {reads:1,writes:0,rows:'blocked',submitted:'blocked',owner:'blocked',parent:'blocked',escape:'blocked',root:'blocked'});
    await js('cfg.returnRead.resolve({status:"success",billSplitRows:cfg.rows});');await tick();
    assert.equal(await js('cfg.mappingHandle.isTop()&&!cfg.rowsHandle.isOpen()'),true);
    await js('cfg.openRowsButton.click();');await tick();await js('cfg.newRows=cfg.host.getTop();void 0;');
    assert.equal(await js('cfg.newRows.isTop()'),true);
  });
  await test('RR01 实际行管理返回读取期间强制销毁，旧回调不能关父层后来新开的行管理',async()=>{
    await setupMappingRowsReturn();
    await js('cfg.rowsHandle.dispose();cfg.openRowsButton.click();');await tick();
    await js('cfg.newRows=cfg.host.getTop();cfg.newMarkup=cfg.top().innerHTML;cfg.returnRead.resolve({status:"success",billSplitRows:[]});');await tick();
    assert.equal(await js('cfg.newRows.isTop()&&cfg.newMarkup===cfg.top().innerHTML'),true);
    await js('cfg.newRows.close();cfg.openRowsButton.click();');await tick();
    assert.equal(await js('cfg.top().querySelectorAll(".bill-split-rows-table tbody tr").length'),2);
  });
  await test('RR01 mousedown收起指定账单面板触发同一meta写锁，结束后旧事件不再写',async()=>{
    await setupRowWrites({signed:true});
    await js(`cfg.trigger=cfg.overlay.querySelector('.bill-split-signed-target-seq-picker .bill-split-target-seq-trigger');cfg.trigger.click();cfg.overlay.querySelectorAll('.bill-split-signed-target-seq-panel input').forEach(node=>{node.checked=node.value==='2';});
      cfg.write=cfg.defer();cfg.next.rowMeta=cfg.write;cfg.outside=cfg.overlay.querySelector('.bill-split-row-count-input');cfg.outside.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));`);
    assert.deepEqual(await js('cfg.calls.find(x=>x.name==="rowMeta").args'),[{templateId:7,signedAmountSourceField:'Amount',signedAmountTargetSeqNos:[2],byFieldAmountTargetSeqNos:[]}]);
    assert.equal(await js('cfg.handle.close().status'),'blocked');
    await js('cfg.write.resolve({status:"success"});');await tick();
    assert.match(await js('cfg.trigger.textContent'),/2/);
    await js('cfg.handle.dispose();cfg.callCount=cfg.calls.length;cfg.markup=cfg.overlay.innerHTML;cfg.outside.dispatchEvent(new MouseEvent("mousedown",{bubbles:true}));');
    assert.equal(await js('cfg.calls.length===cfg.callCount&&cfg.markup===cfg.overlay.innerHTML'),true);
  });

  await test('RR01 返回回调失败解锁并显示错误，原窗口可重试且旧忽略参数回调兼容',async()=>{
    await setupRowWrites();
    await js(`cfg.returnCalls=0;cfg.returnWait=cfg.defer();cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createBillSplitRowsDialog({template:cfg.rowTemplate,initialRows:cfg.rows,restoreToken:'token-7',onClose:()=>{cfg.returnCalls++;return cfg.returnWait.promise;}})).handle;
      cfg.overlay=cfg.top();cfg.closeBtn=cfg.overlay.querySelector('.icon-close');cfg.closeBtn.click();cfg.closeBtn.dispatchEvent(new Event('click'));cfg.returnWait.reject(new Error('返回读取失败'));`);await tick();
    assert.match(await js('cfg.top().textContent'),/返回读取失败/);
    await js('cfg.host.closeTop();');assert.equal(await js('cfg.handle.isTop()&&!cfg.closeBtn.disabled&&cfg.returnCalls===1'),true);
    await js('cfg.returnWait=cfg.defer();cfg.closeBtn.click();cfg.returnWait.resolve();');await tick();
    assert.equal(await js('!cfg.handle.isOpen()&&cfg.returnCalls===2'),true);
  });

  await test('RR01 公共关闭后重开行管理先读Main最新行数，读取失败不复用旧缓存',async()=>{
    await openMappingRows();
    await js('cfg.api.templates.saveBillSplitRowCount=async payload=>{cfg.calls.push({name:"rowCount",args:[payload]});cfg.rows=[...cfg.rows,{seqNo:3,rowStatus:"draft"}];return {status:"success",currentRows:cfg.rows};};cfg.rowsOverlay.querySelector(".bill-split-row-count-input").value="3";cfg.rowsOverlay.querySelector(".bill-split-row-count-done-btn").click();');await tick();
    await js('cfg.rowsHandle.close();cfg.openRowsButton.click();');await tick();
    assert.equal(await js('cfg.top().querySelectorAll(".bill-split-rows-table tbody tr").length'),3);
    await js('cfg.host.closeTop();cfg.next.rowRefresh={status:"failed",message:"配置重读失败"};cfg.openRowsButton.click();');await tick();
    assert.match(await js('cfg.top().textContent'),/配置重读失败/);assert.equal(await js('document.querySelectorAll(".bill-split-rows-card").length'),0);
    await js('cfg.host.closeTop();cfg.openRowsButton.click();');await tick();assert.equal(await js('cfg.top().querySelectorAll(".bill-split-rows-table tbody tr").length'),3);
  });
  await test('RR01 打开行管理的读取乱序/父层结束只接纳当前请求，不打开幽灵子层',async()=>{
    await openMappingRows();await js('cfg.calls=[];cfg.rowsHandle.close();cfg.first=cfg.defer();cfg.next.rowRefresh=cfg.first;cfg.openRowsButton.click();cfg.second=cfg.defer();cfg.next.rowRefresh=cfg.second;cfg.openRowsButton.click();cfg.second.resolve({status:"success",billSplitRows:[...cfg.rows,{seqNo:3,rowStatus:"draft"}],restoreToken:"token-7"});');await tick();
    await js('cfg.first.resolve({status:"success",billSplitRows:[],restoreToken:"token-old"});');await tick();assert.equal(await js('cfg.top().querySelectorAll(".bill-split-rows-table tbody tr").length'),3);
    await js('cfg.host.closeTop();cfg.late=cfg.defer();cfg.next.rowRefresh=cfg.late;cfg.openRowsButton.click();cfg.mappingHandle.close();cfg.nextHandle=cfg.other();cfg.late.resolve({status:"success",billSplitRows:[],restoreToken:"token-late"});');await tick();
    assert.equal(await js('cfg.nextHandle.isTop()&&document.querySelectorAll(".bill-split-rows-card").length===0'),true);
    // v3.2.21：没有挂载行管理的读取（被更新的请求取代、父层已结束）按回包令牌结束主进程已开启的撤销会话；已挂载的窗口在释放时结束
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowSessionEnd").map(x=>x.args)'),
      [[7,'token-7'],[7,'token-old'],[7,'token-7'],[7,'token-late']]);
  });
  await test('RR01 父映射写开始且已结束后旧打开读取仍失效，不仅检查回包时busy',async()=>{
    await openMappingRows();await js('cfg.calls=[];cfg.rowsHandle.close();cfg.late=cfg.defer();cfg.next.rowRefresh=cfg.late;cfg.openRowsButton.click();cfg.next.mappingSave={status:"failed",message:"父映射保存失败"};cfg.mappingOverlay.querySelector("[data-action=done]").click();');await tick();
    assert.match(await js('cfg.top().textContent'),/父映射保存失败/);
    await js('cfg.host.closeTop();cfg.late.resolve({status:"success",billSplitRows:[{seqNo:99,rowStatus:"draft"}],restoreToken:"token-late"});');await tick();
    assert.equal(await js('cfg.mappingHandle.isTop()&&document.querySelectorAll(".bill-split-rows-card").length===0'),true);
    assert.deepEqual(await js('cfg.calls.filter(x=>x.name==="rowSessionEnd").map(x=>x.args)'),[[7,'token-7'],[7,'token-late']],
      '父映射写入使打开读取失效时按回包令牌结束撤销会话');
    await js('cfg.openRowsButton.click();');await tick();assert.equal(await js('cfg.top().querySelectorAll(".bill-split-rows-table tbody tr").length'),2);
  });

  for (const enableAgain of [false,true]) await test(`RR01 打开读取中入口取消${enableAgain?'再启用':''}使旧请求失效，不能复活旧打开意图`,async()=>{
    await openMappingRows();
    await js(`cfg.rowsHandle.close();cfg.late=cfg.defer();cfg.next.rowRefresh=cfg.late;cfg.openRowsButton.click();cfg.toggle=cfg.mappingOverlay.querySelector('[data-template-field="是否拆分/合并明细账单"] .mapping-toggle-checkbox');cfg.toggle.checked=false;cfg.toggle.dispatchEvent(new Event('change'));${enableAgain?"cfg.toggle.checked=true;cfg.toggle.dispatchEvent(new Event('change'));":''}cfg.late.resolve({status:'success',billSplitRows:[]});`);await tick();
    assert.equal(await js('cfg.mappingHandle.isTop()&&document.querySelectorAll(".bill-split-rows-card").length===0'),true);
    if(enableAgain) {await js('cfg.openRowsButton.click();');await tick();assert.equal(await js('cfg.top().querySelectorAll(".bill-split-rows-table tbody tr").length'),2);}
  });

  // R3-01：规则与元信息是两个独立提交；成功阶段改变真实测试存储，失败不回滚前一步。
  async function setupPartialRuleWrite(kind, signedTargets=null) {
    await setupRowWrites({rules:true,signedTargets});
    await js(`
      cfg.calls=[];cfg.commits=[];cfg.readCalls=0;cfg.commitBeforeReply={};
      cfg.store={rules:structuredClone(cfg.initialRules),meta:structuredClone(cfg.meta)};
      cfg.first=cfg.defer();cfg.second=cfg.defer();cfg.gates={rowRules:[cfg.first],rowMeta:[cfg.second]};
      cfg.persist=async(name,payload)=>{
        const frozen=structuredClone(payload);cfg.calls.push({name,args:[frozen]});
        const commit=()=>{
          if(name==='rowRules')cfg.store.rules=structuredClone(frozen.amountSplitRules);
          else {const {templateId,...meta}=frozen;cfg.store.meta=meta;}
          cfg.commits.push({name,payload:frozen});
        };
        // 模拟数据库已提交、后续模板库同步失败；接口返回失败不代表回滚。
        const earlyCommit=cfg.commitBeforeReply[name];if(earlyCommit)commit();
        const gate=cfg.gates[name].shift();const result=gate?await gate.promise:{status:'success'};
        if(result?.status==='success'&&!earlyCommit)commit();
        return result;
      };
      cfg.api.templates.saveBillSplitAmountRules=payload=>cfg.persist('rowRules',payload);
      cfg.api.templates.saveBillSplitMeta=payload=>cfg.persist('rowMeta',payload);
      cfg.sessionEnds=[];cfg.api.templates.getBillSplitConfig=async(id,options)=>{if(options&&'activateRestoreSession' in options)return {status:'success',restoreSessionActivated:true};if(options&&'endRestoreSession' in options){cfg.sessionEnds.push([id,options.endRestoreSession]);return {status:'success',restoreSessionEnded:true};}cfg.readCalls++;if(cfg.configReadGate)await cfg.configReadGate.promise;if(cfg.configReadFailure)throw new Error('配置重读连接失败');return {status:'success',billSplitRows:structuredClone(cfg.rows),billSplitAmountRules:structuredClone(cfg.store.rules),billSplitMeta:structuredClone(cfg.store.meta)};};
      cfg.byField=cfg.overlay.querySelector('.bill-split-by-field-select');
      cfg.signed=cfg.overlay.querySelector('.bill-split-signed-select');
      cfg.manage=cfg.overlay.querySelector('.bill-split-amount-rules-manage-btn');
      // signed 入口在规则存在时通常 disabled；合成 change 覆盖它仍须遵守的相邻写链合同。
      cfg.beginChain=()=>{const select=${kind==='signed'?'cfg.signed':'cfg.byField'};select.value=${JSON.stringify(kind==='signed'?'Amount':'')};select.dispatchEvent(new Event('change'));};
      cfg.chainState=()=>({rules:structuredClone(cfg.store.rules),meta:structuredClone(cfg.store.meta),manageHidden:cfg.manage.hidden,byField:cfg.byField.value,signed:cfg.signed.value,signedDisabled:cfg.signed.disabled,byFieldDisabled:cfg.byField.disabled});
      void 0;
    `);
  }
  const originalRuleMeta={signedAmountSourceField:'',signedAmountTargetSeqNos:[],byFieldAmountTargetSeqNos:[1]};
  async function assertRuleChainSucceeded(kind, signedTargets=[]) {
    const finalMeta={signedAmountSourceField:kind==='signed'?'Amount':'',signedAmountTargetSeqNos:signedTargets,byFieldAmountTargetSeqNos:[]};
    assert.deepEqual(await js('cfg.chainState()'),{rules:[],meta:finalMeta,manageHidden:true,byField:'',signed:finalMeta.signedAmountSourceField,signedDisabled:false,byFieldDisabled:kind==='signed'});
    assert.equal(await js('cfg.handle.isTop()'),true);
    assert.deepEqual(await js('cfg.errors'),[]);
  }
  for(const kind of ['byField','signed']) for(const status of ['failed','reject']) await test(`R3-01 ${kind}首步${status}不提交元信息，独立存储保留原规则并可重试成功`,async()=>{
    await setupPartialRuleWrite(kind);
    await js(`cfg.beginChain();${status==='reject'?"cfg.first.reject(new Error('规则提交连接失败'));":"cfg.first.resolve({status:'failed',message:'规则提交失败'});"}`);await tick();
    assert.match(await js('cfg.top().textContent'),/规则提交.*失败/);
    assert.deepEqual(await js('cfg.store.rules'),await js('cfg.initialRules'));
    assert.deepEqual(await js('cfg.store.meta'),originalRuleMeta);
    assert.equal(await js('cfg.calls.filter(call=>call.name==="rowMeta").length'),0);
    assert.deepEqual(await js('cfg.commits'),[]);
    await js('cfg.host.closeTop();cfg.manage.click();');await tick();
    assert.deepEqual(await js('Array.from(cfg.top().querySelectorAll(".rule-condition-value"),node=>node.value)'),['C','D']);
    await js('cfg.host.closeTop();cfg.beginChain();cfg.second.resolve({status:"success"});');await tick();
    await assertRuleChainSucceeded(kind);
    assert.deepEqual(await js('cfg.commits.map(entry=>entry.name)'),['rowRules','rowMeta']);
  });
  for(const kind of ['byField','signed']) for(const status of ['failed','reject','cancelled']) await test(`R3-01 ${kind}清规则成功后元信息${status}接纳已提交事实，旧规则不复活且能重试`,async()=>{
    const initialMeta={...originalRuleMeta,signedAmountTargetSeqNos:kind==='signed'?[2]:[]};
    await setupPartialRuleWrite(kind,initialMeta.signedAmountTargetSeqNos);
    await js('cfg.beginChain();cfg.first.resolve({status:"success"});');await tick();
    assert.deepEqual(await js('cfg.store'),{rules:[],meta:initialMeta});
    assert.deepEqual(await js('({close:cfg.handle.close().status,parent:cfg.parent.close().status,metaCalls:cfg.calls.filter(call=>call.name==="rowMeta").length})'),{close:'blocked',parent:'blocked',metaCalls:1});
    await js('cfg.beginChain();');
    assert.equal(await js('cfg.calls.filter(call=>call.name==="rowMeta").length'),1);
    await js(status==='reject'?"cfg.second.reject(new Error('元信息提交连接失败'));":`cfg.second.resolve({status:${JSON.stringify(status)},message:'元信息提交${status}'});`);await tick();
    assert.match(await js('cfg.top().textContent'),/元信息提交/);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js('cfg.chainState()'),{rules:[],meta:initialMeta,manageHidden:true,byField:'',signed:'',signedDisabled:false,byFieldDisabled:false});
    assert.deepEqual(await js('Array.from(cfg.overlay.querySelectorAll(".bill-split-credit-select,.bill-split-debit-select"),node=>node.disabled)'),[false,false,false,false]);
    assert.equal(await js('cfg.overlay.querySelector(".bill-split-by-field-target-seq-label").hidden&&cfg.overlay.querySelector(".bill-split-by-field-target-seq-picker").hidden'),true);
    await js('cfg.byField.value="是";cfg.byField.dispatchEvent(new Event("change"));');await tick();
    assert.deepEqual(await js('Array.from(cfg.top().querySelectorAll(".rule-condition-value"),node=>node.value)'),['','']);
    await js('cfg.top().querySelector("[data-action=cancel]").click();cfg.beginChain();');await tick();
    await assertRuleChainSucceeded(kind,initialMeta.signedAmountTargetSeqNos);
    if(kind==='signed') assert.deepEqual(await js('Array.from(cfg.overlay.querySelectorAll(".bill-split-credit-select,.bill-split-debit-select"),node=>node.disabled)'),[false,false,true,true]);
    assert.deepEqual(await js('cfg.commits.map(entry=>entry.name)'),kind==='signed'?['rowRules','rowMeta']:['rowRules','rowRules','rowMeta']);
    assert.equal(await js('cfg.calls.filter(call=>call.name==="rowMeta").length'),2);
  });
  for(const kind of ['byField','signed']) for(const stage of ['rules','meta']) await test(`R3-01 ${kind}在${stage}在途销毁仍完成两次独立提交，旧DOM和新栈不续接`,async()=>{
    await setupPartialRuleWrite(kind);
    await js('cfg.beginChain();');
    if(stage==='meta'){await js('cfg.first.resolve({status:"success"});');await tick();}
    await js('cfg.handle.dispose();cfg.detachedMarkup=cfg.overlay.innerHTML;cfg.detachedState=cfg.chainState();cfg.nextHandle=cfg.other();void 0;');
    if(stage==='rules'){await js('cfg.first.resolve({status:"success"});');await tick();}
    assert.equal(await js('cfg.calls.filter(call=>call.name==="rowMeta").length'),1);
    await js('cfg.second.resolve({status:"success"});');await tick();
    const expectedMeta={signedAmountSourceField:kind==='signed'?'Amount':'',signedAmountTargetSeqNos:[],byFieldAmountTargetSeqNos:[]};
    assert.deepEqual(await js('cfg.store'),{rules:[],meta:expectedMeta});
    assert.deepEqual(await js('cfg.commits.map(entry=>entry.name)'),['rowRules','rowMeta']);
    assert.equal(await js('cfg.readCalls'),0);
    assert.deepEqual(await js('cfg.sessionEnds'),[[7,'token-7']],'强制销毁同样带本窗口令牌结束撤销会话');
    assert.deepEqual(await js('({unchanged:cfg.detachedMarkup===cfg.overlay.innerHTML,newTop:cfg.nextHandle.isTop(),oldOpen:cfg.handle.isOpen(),calls:cfg.calls.map(entry=>entry.name),errors:cfg.errors})'),{unchanged:true,newTop:true,oldOpen:false,calls:['rowRules','rowMeta'],errors:[]});
    assert.deepEqual(await js('({manageHidden:cfg.manage.hidden,byField:cfg.byField.value,signed:cfg.signed.value,signedDisabled:cfg.signed.disabled,byFieldDisabled:cfg.byField.disabled})'),await js('(({manageHidden,byField,signed,signedDisabled,byFieldDisabled})=>({manageHidden,byField,signed,signedDisabled,byFieldDisabled}))(cfg.detachedState)'));
  });

  for(const [kind,status] of [['byField','failed'],['signed','reject']]) await test(`R3-01 ${kind}元信息已落地但返回${status}时重读持久化事实，同时保留原失败`,async()=>{
    await setupPartialRuleWrite(kind);
    await js('cfg.commitBeforeReply.rowMeta=true;cfg.beginChain();cfg.first.resolve({status:"success"});');await tick();
    await js(status==='reject'?"cfg.second.reject(new Error('元信息提交后模板库同步失败'));":"cfg.second.resolve({status:'failed',message:'元信息提交后模板库同步失败'});");await tick();
    assert.match(await js('cfg.top().textContent'),/元信息提交后模板库同步失败/);
    assert.equal(await js('cfg.readCalls'),1);
    await js('cfg.host.closeTop();');
    await assertRuleChainSucceeded(kind);
    assert.deepEqual(await js('cfg.commits.map(entry=>entry.name)'),['rowRules','rowMeta']);
  });
  await test('R3-01 首步已落地但reject不发第二步，重读接受规则已清的真实状态',async()=>{
    await setupPartialRuleWrite('byField');
    await js('cfg.commitBeforeReply.rowRules=true;cfg.beginChain();cfg.first.reject(new Error("规则提交后模板库同步失败"));');await tick();
    assert.match(await js('cfg.top().textContent'),/规则提交后模板库同步失败/);
    assert.deepEqual(await js('cfg.commits.map(entry=>entry.name)'),['rowRules']);
    assert.equal(await js('cfg.calls.filter(entry=>entry.name==="rowMeta").length'),0);
    assert.equal(await js('cfg.readCalls'),1);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js('cfg.chainState()'),{rules:[],meta:originalRuleMeta,manageHidden:true,byField:'',signed:'',signedDisabled:false,byFieldDisabled:false});
  });
  await test('R3-01 部分成功后重读失败保留已确认清规则及原错误，行内未提交草稿不丢失',async()=>{
    await setupPartialRuleWrite('byField');
    await js('cfg.draftCurrency=cfg.overlay.querySelector(".bill-split-currency-select");cfg.draftCurrency.value="Amount";cfg.draftCurrency.dispatchEvent(new Event("change"));cfg.configReadFailure=true;cfg.beginChain();cfg.first.resolve({status:"success"});');await tick();
    await js('cfg.second.resolve({status:"failed",message:"元信息提交失败"});');await tick();
    assert.match(await js('cfg.top().textContent'),/元信息提交失败/);
    assert.match(await js('cfg.top().textContent'),/重读|重新打开/);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js('cfg.chainState()'),{rules:[],meta:originalRuleMeta,manageHidden:true,byField:'',signed:'',signedDisabled:true,byFieldDisabled:true});
    assert.equal(await js('cfg.overlay.querySelector(".bill-split-currency-select").value'),'Amount');
    assert.equal(await js('cfg.readCalls'),1);
    assert.deepEqual(await js('cfg.commits.map(entry=>entry.name)'),['rowRules']);
    assert.equal(await js('Array.from(cfg.overlay.querySelectorAll("button,input,select,textarea")).filter(node=>!node.matches(".icon-close,.bill-split-rows-done-btn,.bill-split-rows-back-btn")).every(node=>node.disabled)'),true);
    assert.equal(await js('!cfg.overlay.querySelector(".icon-close").disabled&&!cfg.overlay.querySelector(".bill-split-rows-done-btn").disabled&&!cfg.overlay.querySelector(".bill-split-rows-back-btn").disabled'),true);
    await js('cfg.beginChain();cfg.overlay.querySelector(".bill-split-row-complete-btn").dispatchEvent(new Event("click"));');await tick();
    assert.equal(await js('cfg.calls.length'),2);
    await js('cfg.overlay.querySelector(".bill-split-rows-done-btn").click();');
    assert.equal(await js('!cfg.handle.isOpen()&&cfg.parent.isTop()'),true);
  });

  await test('R3-01 失败后的配置重读仍持父写锁，force dispose后旧回包不恢复原UI',async()=>{
    await setupPartialRuleWrite('byField');
    await js('cfg.configReadGate=cfg.defer();cfg.beginChain();cfg.first.resolve({status:"success"});');await tick();
    await js('cfg.second.resolve({status:"failed",message:"元信息提交失败"});');await tick();
    assert.equal(await js('cfg.readCalls'),1);
    assert.deepEqual(await js('({own:cfg.handle.close().status,parent:cfg.parent.close().status})'),{own:'blocked',parent:'blocked'});
    await js('cfg.beginChain();');assert.equal(await js('cfg.calls.length'),2);
    await js('cfg.handle.dispose();cfg.detachedMarkup=cfg.overlay.innerHTML;cfg.nextHandle=cfg.other();cfg.configReadGate.resolve();void 0;');await tick();
    assert.deepEqual(await js('({unchanged:cfg.detachedMarkup===cfg.overlay.innerHTML,newTop:cfg.nextHandle.isTop(),oldOpen:cfg.handle.isOpen(),errors:cfg.errors})'),{unchanged:true,newTop:true,oldOpen:false,errors:[]});
    assert.deepEqual(await js('cfg.store'),{rules:[],meta:originalRuleMeta});
  });

  // v3.2.16「字段筛选特征值」；v3.2.18 多特征值：映射行「选择特征值」
  // v3.2.22：【特征值管理】移出映射行，改为「个性化映射设置 → 特征值设置」右侧的【管理】
  const FEATURE = '字段筛选特征值';
  const SERIAL = { id: '1', name: '流水号', sourceField: '附言', separator: 'space', length: 10, letterPrefixCount: 2, digitsOnly: true, sample: 'FT24123456' };
  const ORDER = { id: '2', name: '订单号', sourceField: '附言', separator: 'slash', length: 6, letterPrefixCount: null, digitsOnly: true, sample: '123456' };
  const FEATURE_SETUP_JS = `cfg.tpl={id:9,name:'模板 F',headers:['交易日期','附言','']};
    cfg.row=field=>cfg.top().querySelector('tr[data-template-field="'+field+'"]');
    cfg.pick=(field,value)=>{const select=cfg.row(field).querySelector('select');select.value=value;select.dispatchEvent(new Event('change'));};
    cfg.fv=field=>cfg.row(field).querySelector('.mapping-feature-value-select');
    cfg.fvLabel=field=>cfg.row(field).querySelector('.mapping-feature-value-label');
    cfg.choose=(field,id)=>{const select=cfg.fv(field);select.value=id;select.dispatchEvent(new Event('change'));};
    cfg.fvOptions=field=>Array.from(cfg.fv(field).options).map(option=>[option.value,option.textContent]);
    cfg.settingRow=()=>cfg.top().querySelector('tr[data-role="feature-filter-setting"]');
    cfg.manage=()=>cfg.settingRow().querySelector('.feature-filter-manage-btn');
    cfg.ff=()=>{const card=cfg.top().querySelector('.feature-filter-card');return card&&{card,pick:card.querySelector('.feature-filter-pick'),
      add:card.querySelector('[data-action="add"]'),del:card.querySelector('[data-action="delete"]'),body:card.querySelector('.feature-filter-body'),
      name:card.querySelector('.feature-filter-name'),source:card.querySelector('.feature-filter-source'),separator:card.querySelector('.feature-filter-separator'),
      length:card.querySelector('.feature-filter-length'),prefix:card.querySelector('.feature-filter-prefix'),digits:card.querySelector('.feature-filter-digits'),
      digitsLabel:card.querySelector('.feature-filter-digits-label'),sample:card.querySelector('.feature-filter-sample'),
      partialRow:card.querySelector('[data-role="partial-row"]'),start:card.querySelector('.refund-fv-partial-start'),preview:card.querySelector('[data-role="partial-preview"]'),
      conditions:[...card.querySelectorAll('[data-role="condition"]')],
      save:card.querySelector('[data-action="save"]'),cancel:card.querySelector('[data-action="cancel"]')};};
    cfg.pickFeature=id=>{const pick=cfg.ff().pick;pick.value=id;pick.dispatchEvent(new Event('change'));};
    cfg.type=(input,value)=>{input.value=value;input.dispatchEvent(new Event('input'));};
    cfg.featureSaves=()=>cfg.calls.filter(call=>call.name==='featureSave').map(call=>call.args[0]);void 0;`;
  const openFeatureMapping = (extra = '') => js(`${FEATURE_SETUP_JS}
    cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{...cfg.tpl${extra}},targetFields:['BillDate','Remark','Reference','Currency','Balance','按字段区分发生额'],
      advancedMappingFields:['按字段区分发生额'],mappings:cfg.featureMappings||[],billSplitMappings:cfg.featureSplitMappings||[]})).handle;
    cfg.overlay=cfg.top();void 0;`);

  await test('字段筛选特征值：选中后出现「选择特征值」（默认空白），行内不再有【特征值管理】；「个性化映射设置」第一行为「特征值设置」【管理】；未选时不保存，选定后随映射提交', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL, ORDER])}`);
    const options = await js(`['Remark','Currency','Balance'].map(field=>Array.from(cfg.row(field).querySelector('select').options).map(option=>option.value))`);
    assert.equal(options[0].indexOf(FEATURE), options[0].indexOf('需要拼接字段') + 1);
    assert.equal(options[1].includes(FEATURE), false);
    assert.equal(options[2].includes(FEATURE), false);
    assert.deepEqual(await js(`[cfg.fv('Remark').hidden,cfg.fvLabel('Remark').hidden]`), [true, true]);
    // v3.2.28：这一组按名称字数排列，「特征值设置」（5 个字）是第一行；不是映射行，右侧【管理】始终显示
    assert.deepEqual(await js(`(()=>{const row=cfg.settingRow();return {prev:row.previousElementSibling.textContent.trim(),text:row.cells[0].textContent.trim(),
      buttons:[...row.querySelectorAll('button')].map(button=>[button.textContent.trim(),button.hidden]),templateField:'templateField' in row.dataset};})()`),
      { prev: '个性化映射设置', text: '特征值设置', buttons: [['管理', false]], templateField: false });
    await js(`cfg.pick('Remark','${FEATURE}');cfg.pick('Reference','${FEATURE}');`);
    assert.deepEqual(await js(`[cfg.fv('Remark').hidden,cfg.fvLabel('Remark').hidden,cfg.fv('Reference').hidden]`), [false, false, false]);
    assert.deepEqual(await js(`[cfg.fvLabel('Remark').textContent,cfg.fv('Remark').value]`), ['选择特征值', '']);
    assert.deepEqual(await js(`cfg.fvOptions('Remark')`), [['', ''], ['1', '流水号'], ['2', '订单号']]);
    // 映射字段下拉框 → 文本 → 特征值下拉框；映射行不再有【特征值管理】
    assert.deepEqual(await js(`Array.from(cfg.row('Remark').querySelectorAll('.mapping-field-editor > *, .mapping-feature-value-group > *')).filter(el=>!el.hidden).map(el=>el.className.split(' ').pop())`),
      ['mapping-select', 'mapping-feature-value-group', 'mapping-feature-value-label', 'mapping-feature-value-select']);
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('tr[data-template-field] button')].filter(button=>/特征值管理/.test(button.textContent)).length`), 0);
    assert.equal(await js(`cfg.settingRow().hidden||cfg.manage().hidden`), false);

    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /Remark、Reference 选择了「字段筛选特征值」，请选择特征值/);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    await js('cfg.host.closeTop();');

    await js(`cfg.choose('Remark','1');cfg.choose('Reference','2');`);
    assert.match(await js(`cfg.fv('Reference').title`), /筛选字段：附言；分隔符：\/；长度 6；纯数字/);
    // 切走再切回保留此前的选择
    await js(`cfg.pick('Reference','附言');`);
    assert.deepEqual(await js(`[cfg.fv('Reference').hidden,cfg.fvLabel('Reference').hidden]`), [true, true]);
    await js(`cfg.pick('Reference','${FEATURE}');`);
    assert.equal(await js(`cfg.fv('Reference').value`), '2');

    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    const payload = await js(`(()=>{const args=cfg.calls.filter(call=>call.name==='mappingSave')[0].args[0];
      return {hasFeatureFilter:'featureFilter' in args||'featureFilters' in args,feature:args.mappings.filter(m=>m.mappedField==='${FEATURE}').map(m=>[m.templateField,m.mappedFields])};})()`);
    assert.deepEqual(payload, { hasFeatureFilter: false, feature: [['Remark', ['1']], ['Reference', ['2']]] });
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：【管理】打开后默认选中最早新增的特征值并回显；工具栏与设置区顺序，分隔符含 - _ $，【新增】样例推导后保存立即落库并刷新映射行，【保存】在【返回】左侧', async () => {
    await setup();
    await js(`cfg.featureMappings=[{templateField:'Remark',mappedField:'${FEATURE}',mappedFields:['1']}];void 0;`);
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL])}`);
    assert.equal(await js(`cfg.fv('Remark').value`), '1');
    await js(`cfg.manage().click();`);
    assert.deepEqual(await titleTips('.feature-filter-hint'), { title: '特征值管理', hidden: false, mark: 'Tips',
      bubble: `每个特征值是一套筛选条件：按分隔符把筛选字段拆成多段，取第一个满足条件的片段；或选「取筛选字段的部分值作为特征值」，从左往右数第 N 位开始取到末尾。取不到时留空。选择「${FEATURE}」的字段在「选择特征值」中选用；保存与删除立即生效。`,
      bodyHint: false });
    assert.deepEqual(await js(`Array.from(cfg.ff().card.querySelector('.feature-filter-toolbar').children).map(el=>el.tagName==='SELECT'?'SELECT':el.textContent.trim())`),
      ['新增', '特征值', 'SELECT', '删除']);
    assert.deepEqual(await js(`[cfg.ff().pick.value,Array.from(cfg.ff().pick.options).map(o=>o.textContent),cfg.ff().body.hidden,cfg.ff().name.value,cfg.ff().source.value,cfg.ff().separator.value,cfg.ff().sample.value]`),
      ['1', ['', '流水号'], false, '流水号', '附言', 'space', 'FT24123456']);
    assert.deepEqual(await js(`Array.from(cfg.ff().separator.options).map(o=>[o.value,o.textContent])`), [['', '不拆分（整格匹配）'], ['space', '空格'], ['slash', '/'],
      ['comma', ','], ['dot', '.'], ['backslash', '\\'], ['hyphen', '-'], ['underscore', '_'], ['dollar', '$'], ['partial', '取筛选字段的部分值作为特征值']]);
    // 与后端标签表同键同名（不拆分一项界面另带说明）
    const { FEATURE_FILTER_SEPARATOR_LABELS } = require('../../../src/backend/file-service/feature-filter');
    assert.deepEqual(await js(`Array.from(cfg.ff().separator.options).slice(1).map(o=>[o.value,o.textContent])`), Object.entries(FEATURE_FILTER_SEPARATOR_LABELS).slice(1));
    // v3.2.35：【取消】改为【返回】，行为不变
    assert.deepEqual(await js(`Array.from(cfg.ff().card.querySelectorAll('.dialog-actions button')).map(b=>b.textContent.trim())`), ['保存', '返回']);

    await js('cfg.ff().add.click();');
    assert.deepEqual(await js(`[cfg.ff().body.hidden,cfg.ff().pick.value,cfg.ff().name.value,cfg.ff().separator.value]`), [false, '', '', 'space']);
    assert.deepEqual(await js(`Array.from(cfg.ff().card.querySelectorAll('.feature-filter-grid .feature-filter-label')).map(el=>el.textContent.trim())`),
      ['特征值名', '筛选字段', '输入特征值', '分隔符', '特征长度', '前几位是英文字母', '纯数字']);
    assert.deepEqual(await js(`Array.from(cfg.ff().source.options).map(option=>option.value)`), ['', '交易日期', '附言']);
    await js(`cfg.ff().name.value='订单号';cfg.ff().source.value='附言';cfg.type(cfg.ff().sample,'INV001');`);
    assert.deepEqual(await js(`[cfg.ff().length.value,cfg.ff().prefix.value,cfg.ff().digits.checked,cfg.ff().digitsLabel.textContent]`),
      ['6', '3', true, '前 3 位之后全是数字']);
    await js('cfg.ff().save.click();'); await tick();
    assert.deepEqual(await js('cfg.featureSaves()'), [{ templateId: 9, featureFilters: [SERIAL,
      { name: '订单号', sourceField: '附言', separator: 'space', length: 6, letterPrefixCount: 3, digitsOnly: true, sample: 'INV001' }] }]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.deepEqual(await js(`cfg.fvOptions('Remark')`), [['', ''], ['1', '流水号'], ['2', '订单号']]);
    assert.equal(await js(`cfg.fv('Remark').value`), '1');
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：没有特征值时打开即为新增（设置区显示、光标在特征值名），什么都没填【保存】只关闭；填了就照常校验并保存；点过【新增】的空白不放行', async () => {
    await setup();
    await openFeatureMapping();
    await js('cfg.manage().click();'); await tick();
    const blank = `[cfg.ff().pick.value,Array.from(cfg.ff().pick.options).map(o=>o.value),cfg.ff().body.hidden,cfg.ff().name.value,cfg.ff().source.value,cfg.ff().separator.value,
      cfg.ff().sample.value,cfg.ff().length.value,cfg.ff().prefix.value,cfg.ff().digits.checked,cfg.ff().partialRow.hidden,document.activeElement===cfg.ff().name]`;
    const blankState = ['', [''], false, '', '', 'space', '', '', '', false, true, true];
    assert.deepEqual(await js(blank), blankState);
    await js('cfg.ff().save.click();'); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '没填直接关闭');
    assert.equal(await js('cfg.featureSaves().length'), 0);
    // 手动点【新增】后空着保存：照旧提示必填
    await js('cfg.manage().click();cfg.ff().add.click();cfg.ff().save.click();'); await tick();
    assert.match(await js('cfg.top().textContent'), /请输入特征值名/);
    await js('cfg.host.closeTop();cfg.ff().cancel.click();'); await tick();
    // 自动带出的新增页填了一部分：照常校验；填齐后保存
    await js(`cfg.manage().click();cfg.ff().name.value='流水号';cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请选择筛选字段/);
    assert.equal(await js('cfg.featureSaves().length'), 0);
    await js(`cfg.host.closeTop();cfg.ff().source.value='附言';cfg.type(cfg.ff().sample,'FT24123456');cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves()'), [{ templateId: 9, featureFilters: [
      { name: '流水号', sourceField: '附言', separator: 'space', length: 10, letterPrefixCount: 2, digitsOnly: true, sample: 'FT24123456' }] }]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    // 已有特征值时照旧回显最早新增的一个；删掉最后一个后同样回到新增
    await js('cfg.manage().click();'); await tick();
    assert.deepEqual(await js(`[cfg.ff().pick.value,cfg.ff().name.value,document.activeElement===cfg.ff().name]`), ['1', '流水号', false]);
    await js('cfg.ff().del.click();'); await tick();
    await js(`cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves()[1].featureFilters'), []);
    assert.deepEqual(await js(blank), blankState, '删到没有特征值后直接显示新增');
    await js('cfg.ff().save.click();'); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js('cfg.featureSaves().length'), 2);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：选「取筛选字段的部分值作为特征值」后只填起始位，三项条件隐藏、样例只用于预览；校验、保存、回显、切回拆分', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL])}`);
    await js(`cfg.manage().click();cfg.ff().add.click();cfg.sep=value=>{const s=cfg.ff().separator;s.value=value;s.dispatchEvent(new Event('change'));};void 0;`);
    const mode = `[cfg.ff().partialRow.hidden,cfg.ff().conditions.map(el=>el.hidden),cfg.ff().sample.placeholder]`;
    assert.deepEqual(await js(mode), [true, Array(6).fill(false), '如 FT24123456，输入后自动填写下面的条件']);
    await js(`cfg.sep('partial');`);
    assert.deepEqual(await js(mode), [false, Array(6).fill(true), '如 FT24123456，用于预览选取结果']);
    assert.equal(await js(`cfg.ff().partialRow.textContent.replace(/\\s+/g,' ').trim()`), '选取从左往右数第 位开始往后的值作为特征值 选取特征值样例');
    // 预览：含第 N 位；取不到时说明；起始位无效时不显示。输入特征值不反推条件
    await js(`cfg.type(cfg.ff().sample,' FT24123456 ');`);
    for (const [start, preview] of [['3', '24123456'], ['10', '6'], ['11', '（取不到值）'], ['', ''], ['0', ''], ['201', ''], ['1.5', ''], ['abc', '']]) {
      await js(`cfg.type(cfg.ff().start,${JSON.stringify(start)});`);
      assert.equal(await js('cfg.ff().preview.textContent'), preview, `起始位 ${JSON.stringify(start)}`);
    }
    assert.deepEqual(await js('[cfg.ff().length.value,cfg.ff().prefix.value,cfg.ff().digits.checked]'), ['', '', false]);
    await js(`cfg.ff().name.value='尾号';cfg.ff().source.value='附言';void 0;`);
    for (const [start, sample, pattern] of [['', '', /请填写选取的起始位/], ['0', '', /起始位须为 1–200 的整数/], ['201', '', /起始位须为 1–200 的整数/], ['1.5', '', /起始位须为 1–200 的整数/],
      ['3', 'AB', /输入特征值「AB」不足 3 位，取不到特征值/]]) {
      await js(`cfg.type(cfg.ff().start,${JSON.stringify(start)});cfg.type(cfg.ff().sample,${JSON.stringify(sample)});cfg.ff().save.click();`); await tick();
      assert.match(await js('cfg.top().textContent'), pattern);
      await js('cfg.host.closeTop();');
    }
    assert.equal(await js('cfg.featureSaves().length'), 0);
    await js(`cfg.type(cfg.ff().start,'3');cfg.type(cfg.ff().sample,'FT24123456');cfg.ff().save.click();`); await tick();
    const PARTIAL = { name: '尾号', sourceField: '附言', separator: 'partial', length: null, letterPrefixCount: null, digitsOnly: false, sample: 'FT24123456', partialStart: 3 };
    assert.deepEqual(await js('cfg.featureSaves()'), [{ templateId: 9, featureFilters: [SERIAL, PARTIAL] }], '已有的拆分特征值原样提交，不带起始位');
    // 映射行选用后悬停说明；重新打开回显，未改动不写库
    await js(`cfg.pick('Remark','${FEATURE}');cfg.choose('Remark','2');`);
    assert.match(await js(`cfg.fv('Remark').title`), /筛选字段：附言；取第 3 位开始往后的值/);
    await js(`cfg.manage().click();cfg.pickFeature('2');`);
    assert.deepEqual(await js(`[cfg.ff().separator.value,cfg.ff().start.value,cfg.ff().partialRow.hidden,cfg.ff().preview.textContent]`), ['partial', '3', false, '24123456']);
    await js('cfg.ff().save.click();'); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js('cfg.featureSaves().length'), 1, '未改动不写库');
    // 只改起始位也算改动；切到拆分特征值时起始位行收起，切回拆分模式保存后不带起始位
    await js(`cfg.manage().click();cfg.pickFeature('2');cfg.type(cfg.ff().start,'5');cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves()[1].featureFilters'), [SERIAL, { ...PARTIAL, id: '2', partialStart: 5 }]);
    await js(`cfg.manage().click();`);
    assert.deepEqual(await js('[cfg.ff().separator.value,cfg.ff().partialRow.hidden,cfg.ff().start.value]'), ['space', true, '']);
    await js(`cfg.pickFeature('2');cfg.sep('slash');cfg.type(cfg.ff().sample,'FT24123456');`);
    assert.deepEqual(await js('[cfg.ff().partialRow.hidden,cfg.ff().conditions.some(el=>el.hidden),cfg.ff().length.value,cfg.ff().prefix.value,cfg.ff().digits.checked]'), [true, false, '10', '2', true]);
    await js('cfg.ff().save.click();'); await tick();
    assert.deepEqual(await js('cfg.featureSaves()[2].featureFilters[1]'), { id: '2', name: '尾号', sourceField: '附言', separator: 'slash', length: 10, letterPrefixCount: 2, digitsOnly: true, sample: 'FT24123456' });
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：分隔符切到部分值再切回（或反向）后，已隐藏的输入不算改动：没填的新增区与未改的特征值【保存】只关闭，结果不确定时按原列表提交', async () => {
    const PARTIAL = { id: '2', name: '尾号', sourceField: '附言', separator: 'partial', length: null, letterPrefixCount: null, digitsOnly: false, sample: 'FT24123456', partialStart: 3 };
    const open = async (list) => {
      await setup();
      await openFeatureMapping(list ? `,featureFilters:${JSON.stringify(list)}` : '');
      await js(`cfg.sep=value=>{const s=cfg.ff().separator;s.value=value;s.dispatchEvent(new Event('change'));};cfg.manage().click();`); await tick();
    };
    const closedWith = async (saves, message) => {
      await js('cfg.ff().save.click();'); await tick();
      assert.deepEqual(await js('[cfg.top()===cfg.overlay,cfg.featureSaves().length]'), [true, saves], message);
    };
    await open();
    await js(`cfg.sep('partial');cfg.type(cfg.ff().start,'3');cfg.sep('space');`);
    await closedWith(0, '自动显示的新增区：切走再切回等于没填');
    // 停在部分值上就是改动，照常校验
    await js(`cfg.manage().click();cfg.sep('partial');cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请输入特征值名/);

    await open([SERIAL, PARTIAL]);
    await js(`cfg.sep('partial');cfg.type(cfg.ff().start,'3');cfg.sep('space');`);
    await closedWith(0, '拆分特征值：残留的起始位不算改动');
    await js(`cfg.manage().click();cfg.pickFeature('2');cfg.sep('slash');cfg.type(cfg.ff().length,'9');cfg.type(cfg.ff().prefix,'1');cfg.ff().digits.checked=true;cfg.sep('partial');`);
    await closedWith(0, '部分值特征值：残留的三项条件不算改动');
    // 当前模式用得到的控件改了照常写库
    await js(`cfg.manage().click();cfg.sep('partial');cfg.sep('space');cfg.type(cfg.ff().length,'');`);
    await closedWith(1, '来回切换后改了长度');
    assert.deepEqual(await js('cfg.featureSaves()[0].featureFilters'), [{ ...SERIAL, length: null }, PARTIAL]);

    // 结果不确定：列表为空时提交空列表；引用已删除列、样例含换行的特征值原样提交
    await open();
    await js(`cfg.ff().name.value='发票号';cfg.ff().source.value='附言';cfg.type(cfg.ff().sample,'INV001');
      cfg.next.featureSave={status:'error',message:'同步模板库文件失败（测试）'};cfg.ff().save.click();`); await tick();
    await js('cfg.host.closeTop();cfg.ff().cancel.click();'); await tick();
    await js(`cfg.manage().click();cfg.sep('partial');cfg.type(cfg.ff().start,'3');cfg.sep('space');`);
    await closedWith(2, '列表为空');
    assert.deepEqual(await js('cfg.featureSaves()[1].featureFilters'), []);
    const STALE = { ...SERIAL, sourceField: '流水列', length: 11, digitsOnly: false, sample: 'FT2412\n3456' };
    await open([STALE, PARTIAL]);
    await js(`cfg.pickFeature('2');cfg.ff().del.click();`); await tick();
    await js(`cfg.next.featureSave={status:'error',message:'删除特征值失败（测试）'};cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    await js('cfg.host.closeTop();');
    await js(`cfg.top().querySelector('[data-action="cancel"]').click();`); await tick();
    await js(`cfg.pickFeature('1');cfg.sep('partial');cfg.type(cfg.ff().start,'3');cfg.sep('space');`);
    await closedWith(2, '已删除的筛选字段');
    assert.deepEqual(await js('cfg.featureSaves()[1].featureFilters'), [STALE, PARTIAL]);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：校验提示显示输入的样例，活动日志只记固定文案', async () => {
    await setup();
    await openFeatureMapping();
    await js(`cfg.manage().click();cfg.ff().name.value='卡号样例';cfg.ff().source.value='附言';cfg.ff().separator.value='partial';cfg.ff().separator.dispatchEvent(new Event('change'));
      cfg.type(cfg.ff().sample,'6222020200112233');cfg.type(cfg.ff().start,'20');cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /输入特征值「6222020200112233」不足 20 位，取不到特征值/);
    await js('cfg.host.closeTop();');
    // 拆分模式的样例校验同样不把样例写进日志
    await js(`cfg.ff().separator.value='space';cfg.ff().separator.dispatchEvent(new Event('change'));cfg.type(cfg.ff().sample,'6222020200112233');cfg.type(cfg.ff().length,'5');cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /6222020200112233/);
    assert.deepEqual(await js('cfg.logs.map(entry=>[entry.message,entry.details])'), Array(2).fill(['特征值管理：特征值设置未通过校验，未写库', []]));
    assert.equal(await js('cfg.featureSaves().length'), 0);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：选中已有特征值回显并可改名保存；校验不关闭弹窗；保存失败保留；取消不写库；未改动【保存】不写库', async () => {
    await setup();
    await js(`cfg.featureMappings=[{templateField:'Remark',mappedField:'${FEATURE}',mappedFields:['2']}];void 0;`);
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL, ORDER])}`);
    await js(`cfg.manage().click();`);
    assert.deepEqual(await js(`[cfg.ff().pick.value,cfg.ff().body.hidden,cfg.ff().name.value]`), ['1', false, '流水号'], '默认选中最早新增的特征值');
    await js(`cfg.pickFeature('2');`);
    assert.deepEqual(await js(`[cfg.ff().body.hidden,cfg.ff().name.value,cfg.ff().source.value,cfg.ff().separator.value,cfg.ff().length.value,cfg.ff().prefix.value,cfg.ff().digits.checked,cfg.ff().sample.value,cfg.ff().digitsLabel.textContent]`),
      [false, '订单号', '附言', 'slash', '6', '', true, '123456', '整段都是数字']);
    await js(`cfg.pickFeature('');`);
    assert.equal(await js('cfg.ff().body.hidden'), true);
    await js(`cfg.pickFeature('2');`);

    const expectAlert = async (script, pattern) => {
      await js(`${script};cfg.ff().save.click();`); await tick();
      assert.match(await js('cfg.top().textContent'), pattern);
      await js('cfg.host.closeTop();');
    };
    await expectAlert(`cfg.ff().name.value='流水号'`, /特征值名「流水号」已存在/);
    await expectAlert(`cfg.ff().name.value=' '`, /请输入特征值名/);
    await expectAlert(`cfg.ff().name.value='订单编号';cfg.ff().sample.value='12/3456'`, /输入特征值「12\/3456」不能包含所选分隔符/);
    // v3.2.22 新分隔符：样例含所选分隔符同样拦下（与后端同口径）；之后按 $ 保存
    await expectAlert(`cfg.ff().separator.value='hyphen';cfg.ff().sample.value='12-456'`, /输入特征值「12-456」不能包含所选分隔符/);
    await expectAlert(`cfg.ff().separator.value='underscore';cfg.ff().sample.value='12_456'`, /输入特征值「12_456」不能包含所选分隔符/);
    await expectAlert(`cfg.ff().separator.value='dollar';cfg.ff().sample.value='12$456'`, /输入特征值「12\$456」不能包含所选分隔符/);
    await expectAlert(`cfg.ff().sample.value='AB1234'`, /输入特征值「AB1234」不符合当前筛选条件/);
    await expectAlert(`cfg.ff().sample.value='';cfg.ff().length.value='';cfg.ff().digits.checked=false`, /特征长度、前几位英文、纯数字至少设置一项/);
    await expectAlert(`cfg.ff().source.value='';cfg.ff().length.value='3'`, /请选择筛选字段/);
    assert.equal(await js('cfg.featureSaves().length'), 0);

    await js(`cfg.ff().source.value='附言';cfg.ff().length.value='6';cfg.ff().digits.checked=true;cfg.next.featureSave={status:'error',message:'特征值保存失败（测试）'};cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /特征值保存失败（测试）/);
    await js('cfg.host.closeTop();');
    assert.equal(await js('Boolean(cfg.ff())'), true);

    await js('cfg.ff().save.click();'); await tick();
    assert.deepEqual(await js('cfg.featureSaves()[1].featureFilters.map(item=>[item.id,item.name,item.separator])'), [['1', '流水号', 'space'], ['2', '订单编号', 'dollar']]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.deepEqual(await js(`[cfg.fv('Remark').value,cfg.fv('Remark').selectedOptions[0].textContent]`), ['2', '订单编号']);

    await js(`cfg.manage().click();cfg.ff().add.click();cfg.ff().name.value='不保存';cfg.ff().cancel.click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js('cfg.featureSaves().length'), 2);
    await js(`cfg.manage().click();`);
    assert.deepEqual(await js(`[cfg.ff().pick.value,cfg.ff().body.hidden]`), ['1', false]);
    await js(`cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '默认选中且未改动时【保存】直接关闭');
    assert.equal(await js('cfg.featureSaves().length'), 2);
    await js(`cfg.manage().click();cfg.pickFeature('');cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '设置区隐藏时【保存】直接关闭');
    assert.equal(await js('cfg.featureSaves().length'), 2);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：筛选字段已不在模板字段中时显示「（已删除）」并标红，未改动时【保存】直接关闭，改动后须重新选择才能保存', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([{ ...SERIAL, sourceField: '摘要' }, ORDER])}`);
    await js(`cfg.manage().click();`);
    assert.deepEqual(await js(`(()=>{const s=cfg.ff().source;return [cfg.ff().pick.value,s.value,s.selectedOptions[0].textContent,s.classList.contains('is-stale')];})()`),
      ['1', '摘要', '摘要（已删除）', true]);
    await js(`cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '未改动不按表头拦截，直接关闭');
    assert.equal(await js('cfg.featureSaves().length'), 0);
    await js(`cfg.manage().click();cfg.ff().name.value='流水号A';cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /筛选字段不存在：摘要/);
    assert.equal(await js('cfg.featureSaves().length'), 0);
    await js('cfg.host.closeTop();');
    // 切到另一个特征值不残留「（已删除）」选项与标红；回到原特征值时重新标出
    await js(`cfg.pickFeature('2');`);
    assert.deepEqual(await js(`[cfg.ff().source.value,[...cfg.ff().source.options].some(o=>o.dataset.stale==='true'),cfg.ff().source.classList.contains('is-stale')]`),
      ['附言', false, false]);
    await js(`cfg.pickFeature('1');const s=cfg.ff().source;s.value='附言';s.dispatchEvent(new Event('change'));`);
    assert.equal(await js(`cfg.ff().source.classList.contains('is-stale')`), false);
    await js(`cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js(`cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>[item.id,item.sourceField]))`),
      [[['1', '附言'], ['2', '附言']]]);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：名称含换行、筛选字段为以 __FIXED__: 开头的已删除列时，未改动【保存】直接关闭；只改条件时保留原名', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([{ ...SERIAL, name: '流水\n号', sourceField: '__FIXED__:流水' }])}`);
    await js(`cfg.manage().click();`);
    assert.deepEqual(await js(`(()=>{const s=cfg.ff().source;return [cfg.ff().name.value,s.value,s.selectedOptions[0].textContent,s.classList.contains('is-stale')];})()`),
      ['流水号', '__FIXED__:流水', '__FIXED__:流水（已删除）', true]);
    await js(`cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '未改动直接关闭');
    assert.equal(await js('cfg.featureSaves().length'), 0);
    await js(`cfg.manage().click();const s=cfg.ff().source;s.value='附言';s.dispatchEvent(new Event('change'));cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>[item.id,item.name,item.sourceField]))'),
      [[['1', '流水\n号', '附言']]], '名称未编辑时沿用原名（含换行）');
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：保存失败后把条件改回原值再【保存】仍提交（失败时库中结果不确定）', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL])}`);
    await js(`cfg.manage().click();cfg.ff().length.value='9';cfg.ff().sample.value='';
      cfg.next.featureSave={status:'error',message:'同步模板库文件失败（测试）'};cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /同步模板库文件失败（测试）/);
    await js('cfg.host.closeTop();');
    await js(`cfg.ff().length.value='10';cfg.ff().sample.value='FT24123456';cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>[item.id,item.length,item.sample]))'),
      [[['1', 9, '']], [['1', 10, 'FT24123456']]]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：保存或删除失败后，直接重试、切到别项再选回的【保存】都提交；名称未编辑时每次都沿用原名（含换行）', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([{ ...SERIAL, name: '流水\n号' }, ORDER])}`);
    await js(`cfg.manage().click();cfg.ff().length.value='9';cfg.ff().sample.value='';
      cfg.next.featureSave={status:'busy',message:'正在处理其他任务（测试）'};cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /正在处理其他任务（测试）/);
    await js('cfg.host.closeTop();');
    await js(`cfg.next.featureSave={status:'error',message:'同步模板库文件失败（测试）'};cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /同步模板库文件失败（测试）/);
    await js('cfg.host.closeTop();');
    // 切到别项再选回会重建快照；本次打开期间已有失败，未改动也提交
    await js(`cfg.pickFeature('2');cfg.pickFeature('1');cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>[item.id,item.name,item.length]))'),
      [[['1', '流水\n号', 9], ['2', '订单号', 6]], [['1', '流水\n号', 9], ['2', '订单号', 6]], [['1', '流水\n号', 10], ['2', '订单号', 6]]]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    // 重新打开：未改动直接关闭；删除失败后未改动的【保存】同样提交
    await js(`cfg.manage().click();cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.featureSaves().length'), 3);
    await js(`cfg.manage().click();cfg.pickFeature('2');cfg.ff().del.click();`); await tick();
    await js(`cfg.next.featureSave={status:'error',message:'同步模板库文件失败（测试）'};cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /同步模板库文件失败（测试）/);
    await js('cfg.host.closeTop();');
    await js(`cfg.top().querySelector('[data-action="cancel"]').click();`); await tick();
    await js(`cfg.pickFeature('1');cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves().slice(3).map(payload=>payload.featureFilters.map(item=>[item.id,item.name]))'),
      [[['1', '流水\n号']], [['1', '流水\n号'], ['2', '订单号']]]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：失败后未改动的【保存】按原条目原样提交（已删除的筛选字段不被前端拦下，样例中的换行不被改写）；删除成功后恢复按快照判断', async () => {
    await setup();
    const STALE = { ...SERIAL, sourceField: '流水列', separator: 'hyphen', length: 11, digitsOnly: false, sample: 'FT2412\n3456' };
    await openFeatureMapping(`,featureFilters:${JSON.stringify([STALE, ORDER, { ...ORDER, id: '3', name: '备用' }])}`);
    await js(`cfg.manage().click();cfg.pickFeature('3');cfg.ff().del.click();`); await tick();
    await js(`cfg.next.featureSave={status:'error',message:'特征值「备用」正被 Name 使用，请先改选其他特征值后再删除'};cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    await js('cfg.host.closeTop();');
    await js(`cfg.top().querySelector('[data-action="cancel"]').click();`); await tick();
    await js(`cfg.pickFeature('1');cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.deepEqual(await js('cfg.featureSaves()[1].featureFilters'), [STALE, ORDER, { ...ORDER, id: '3', name: '备用' }]);
    // 删除失败后再删除成功：列表以后端回包为准，未改动【保存】直接关闭
    await js(`cfg.manage().click();cfg.pickFeature('3');cfg.ff().del.click();`); await tick();
    await js(`cfg.next.featureSave={status:'error',message:'删除特征值失败（测试）'};cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    await js('cfg.host.closeTop();');
    await js(`cfg.top().querySelector('[data-action="cancel"]').click();`); await tick();
    await js(`cfg.pickFeature('2');cfg.ff().del.click();`); await tick();
    await js(`cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.deepEqual(await js('[cfg.ff().pick.value,cfg.featureSaves().length]'), ['1', 4]);
    await js('cfg.ff().save.click();'); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js('cfg.featureSaves().length'), 4);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：结果不确定时选空白【保存】同样提交当前列表；首次新增失败后从同一主弹窗重开（列表为空）【保存】提交空列表', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL])}`);
    await js(`cfg.manage().click();cfg.ff().length.value='9';cfg.ff().sample.value='';
      cfg.next.featureSave={status:'busy',message:'正在处理其他任务（测试）'};cfg.ff().save.click();`); await tick();
    await js('cfg.host.closeTop();');
    await js(`cfg.pickFeature('');cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>[item.id,item.length]))'), [[['1', 9]], [['1', 10]]]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    // 成功后空选【保存】直接关闭
    await js(`cfg.manage().click();cfg.pickFeature('');cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.featureSaves().length'), 2);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);

    await setup();
    await openFeatureMapping();
    await js(`cfg.manage().click();cfg.ff().add.click();cfg.ff().name.value='发票号';cfg.ff().source.value='附言';cfg.ff().separator.value='comma';cfg.type(cfg.ff().sample,'INV001');
      cfg.next.featureSave={status:'error',message:'同步模板库文件失败（测试）'};cfg.ff().save.click();`); await tick();
    await js('cfg.host.closeTop();');
    await js('cfg.ff().cancel.click();'); await tick();
    await js('cfg.manage().click();');
    assert.deepEqual(await js('[cfg.ff().pick.value,cfg.ff().body.hidden,cfg.ff().name.value]'), ['', false, '']);
    await js('cfg.ff().save.click();'); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>item.name))'), [['发票号'], []]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：保存失败后关闭，从同一主弹窗重开【管理】时未改动的【保存】仍按界面所示提交；成功后重开恢复按快照判断', async () => {
    await setup();
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL])}`);
    await js(`cfg.manage().click();cfg.ff().separator.value='dollar';
      cfg.next.featureSave={status:'error',message:'同步模板库文件失败（测试）'};cfg.ff().save.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /同步模板库文件失败（测试）/);
    await js('cfg.host.closeTop();');
    await js('cfg.ff().cancel.click();'); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    await js('cfg.manage().click();');
    assert.equal(await js('cfg.ff().separator.value'), 'space');
    await js('cfg.ff().save.click();'); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>[item.id,item.separator]))'), [[['1', 'dollar']], [['1', 'space']]]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    await js('cfg.manage().click();cfg.ff().save.click();'); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js('cfg.featureSaves().length'), 2);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('特征值管理：删除须先选目标；被映射草稿或拆分映射使用时拒绝；未使用时确认后立即落库', async () => {
    await setup();
    await js(`cfg.featureMappings=[{templateField:'Remark',mappedField:'${FEATURE}',mappedFields:['1']}];
      cfg.featureSplitMappings=[{templateField:'Remark',mappedField:'${FEATURE}',mappedFields:['1']}];void 0;`);
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL, ORDER, { ...ORDER, id: '3', name: '备用' }])}`);
    await js(`cfg.manage().click();cfg.pickFeature('');cfg.ff().del.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请选择要删除的特征值/);
    await js('cfg.host.closeTop();');

    await js(`cfg.pickFeature('1');cfg.ff().del.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /特征值「流水号」正被 Remark、Remark（拆分\/合并映射） 使用，请先改选其他特征值后再删除/);
    await js('cfg.host.closeTop();');

    // 映射草稿（未保存）新选用的特征值同样拒绝删除
    await js(`cfg.ff().cancel.click();`); await tick();
    await js(`cfg.pick('Reference','${FEATURE}');cfg.choose('Reference','2');cfg.manage().click();cfg.pickFeature('2');cfg.ff().del.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /特征值「订单号」正被 Reference 使用/);
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.featureSaves().length'), 0);

    await js(`cfg.pickFeature('3');cfg.ff().del.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /确定删除特征值「备用」？/);
    await js(`cfg.top().querySelector('[data-action="cancel"]').click();`); await tick();
    assert.equal(await js('cfg.featureSaves().length'), 0);
    await js(`cfg.ff().del.click();`); await tick();
    await js(`cfg.next.featureSave={status:'error',message:'特征值「备用」正被 Name 使用，请先改选其他特征值后再删除'};cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /正被 Name 使用/);
    await js('cfg.host.closeTop();');
    assert.match(await js('cfg.top().textContent'), /确定删除特征值「备用」？/, '失败时确认框保留');
    await js(`cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>item.id))'), [['1', '2'], ['1', '2']]);
    // 删除后回到剩余中最早新增的特征值
    assert.deepEqual(await js(`[Boolean(cfg.ff()),cfg.ff().pick.value,cfg.ff().body.hidden,cfg.ff().name.value,Array.from(cfg.ff().pick.options).map(o=>o.value)]`),
      [true, '1', false, '流水号', ['', '1', '2']]);
    await js('cfg.ff().cancel.click();'); await tick();
    assert.deepEqual(await js(`cfg.fvOptions('Remark').map(option=>option[0])`), ['', '1', '2']);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('字段筛选特征值：拆分/合并且不复用时主映射残留该值不阻止保存，复用时仍要求选特征值', async () => {
    await setup();
    const open = (reuse) => js(`${FEATURE_SETUP_JS}
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,targetFields:['BillDate','Remark','是否拆分/合并明细账单','复用模块字段的映射关系'],
        mappings:[{templateField:'Remark',mappedField:'${FEATURE}',mappedFields:[]},{templateField:'是否拆分/合并明细账单',mappedField:'是',mappedFields:[]},{templateField:'复用模块字段的映射关系',mappedField:'${reuse}',mappedFields:[]}]})).handle;
      cfg.overlay=cfg.top();cfg.overlay.querySelector('[data-action="done"]').click();void 0;`);
    await open('否'); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 1);
    await js('cfg.host.closeAll?.();');
    await open('是'); await tick();
    assert.match(await js('cfg.top().textContent'), /Remark 选择了「字段筛选特征值」，请选择特征值/);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 1);
  });

  await test('字段筛选特征值：拆分/合并映射弹窗共用特征值列表、只选用（行内无【特征值管理】），选择随拆分映射提交', async () => {
    await setup();
    await js(`${FEATURE_SETUP_JS}cfg.splitDone=[];
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createBillSplitMappingsDialog({template:cfg.tpl,headers:cfg.tpl.headers,targetFields:['BillDate','MerchantId','Reference','Remark','Balance','Currency'],
        initialMappings:[{templateField:'Remark',mappedField:'${FEATURE}',mappedFields:['1']}],featureFilters:${JSON.stringify([SERIAL, ORDER])},
        onDone:mappings=>cfg.splitDone.push(mappings)})).handle;
      cfg.overlay=cfg.top();void 0;`);
    assert.equal(await js(`Array.from(cfg.row('Balance').querySelectorAll('option')).some(option=>option.value==='${FEATURE}')`), false);
    assert.deepEqual(await js(`[cfg.fv('Remark').hidden,cfg.fvLabel('Remark').hidden,cfg.fv('Remark').value]`), [false, false, '1']);
    assert.deepEqual(await js(`[cfg.overlay.querySelectorAll('.mapping-feature-filter-btn').length,
      [...cfg.overlay.querySelectorAll('button')].some(button=>/特征值管理|^管理$/.test(button.textContent.trim()))]`), [0, false]);
    await js(`cfg.pick('Reference','${FEATURE}');cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /Reference 选择了「字段筛选特征值」，请选择特征值/);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='splitMapping').length`), 0);
    await js('cfg.host.closeTop();');

    assert.deepEqual(await js(`cfg.fvOptions('Reference').map(option=>option[1])`), ['', '流水号', '订单号']);
    // 切到拼接再切回：特征值选择保留，拼接字段不混入特征值 id
    await js(`cfg.choose('Reference','2');cfg.pick('Reference','需要拼接字段');cfg.pick('Reference','${FEATURE}');`);
    assert.equal(await js(`cfg.fv('Reference').value`), '2');
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    const saved = await js(`(()=>{const args=cfg.calls.filter(call=>call.name==='splitMapping')[0].args[0];
      return {keys:Object.keys(args).sort(),feature:args.mappings.filter(m=>m.mappedField==='${FEATURE}').map(m=>[m.templateField,m.mappedFields,'featureFilterRef' in m])};})()`);
    assert.deepEqual(saved, { keys: ['mappings', 'templateId'], feature: [['Reference', ['2'], false], ['Remark', ['1'], false]] });
    assert.equal(await js('cfg.featureSaves().length'), 0);
    assert.equal(await js('cfg.splitDone.length'), 1);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('字段筛选特征值：开启拆分/合并（「按字段区分发生额」被互斥禁用）时【管理】仍可用；新增的特征值在同一主弹窗打开的拆分/合并映射弹窗可立即选用，并计入删除保护', async () => {
    await setup();
    await js(`${FEATURE_SETUP_JS}
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{...cfg.tpl,featureFilters:${JSON.stringify([SERIAL])}},
        targetFields:['BillDate','Remark','Reference','Currency','Balance','按字段区分发生额','是否拆分/合并明细账单','复用模块字段的映射关系'],
        advancedMappingFields:['按字段区分发生额'],billSplitGroupFields:['是否拆分/合并明细账单','复用模块字段的映射关系'],
        mappings:[{templateField:'是否拆分/合并明细账单',mappedField:'是',mappedFields:[]},{templateField:'复用模块字段的映射关系',mappedField:'否',mappedFields:[]}]})).handle;
      cfg.overlay=cfg.top();void 0;`);
    assert.deepEqual(await js(`[cfg.row('按字段区分发生额').querySelector('input[type="checkbox"]').disabled,cfg.row('按字段区分发生额').classList.contains('bill-split-merge-disabled'),
      cfg.manage().disabled,cfg.manage().hidden,cfg.settingRow().classList.contains('bill-split-merge-disabled')]`), [true, true, false, false, false]);
    await js(`cfg.manage().click();cfg.ff().add.click();cfg.ff().name.value='发票号';cfg.ff().source.value='附言';cfg.ff().separator.value='comma';cfg.type(cfg.ff().sample,'INV001');cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    await js(`cfg.overlay.querySelector('tr[data-template-field="复用模块字段的映射关系"] .bill-split-group-btn').click();cfg.split=cfg.top();void 0;`); await tick();
    assert.equal(await js('cfg.split!==cfg.overlay&&Boolean(cfg.split.querySelector(".bill-split-mappings-card"))'), true);
    await js(`cfg.pick('Remark','${FEATURE}');`);
    assert.deepEqual(await js(`cfg.fvOptions('Remark')`), [['', ''], ['1', '流水号'], ['2', '发票号']]);
    await js(`cfg.choose('Remark','2');cfg.split.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='splitMapping').map(call=>call.args[0].mappings.filter(m=>m.mappedField==='${FEATURE}').map(m=>[m.templateField,m.mappedFields]))`),
      [[['Remark', ['2']]]]);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    // 拆分映射选用后，主弹窗【管理】删除该特征值被拦下
    await js(`cfg.manage().click();cfg.pickFeature('2');cfg.ff().del.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /特征值「发票号」正被 Remark（拆分\/合并映射） 使用/);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('逻辑取值：从模块映射导入时只复制原本已保存的旧版直接引用（表头有同名列）；带候补字段或刚选尚未设置的都留空并提示', async () => {
    await setup();
    await js(`cfg.tpl={id:1,name:'SCB-GB',headers:['交易日期','附言','对手户名','逻辑取值']};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createBillSplitMappingsDialog({template:cfg.tpl,headers:cfg.tpl.headers,targetFields:['BillDate','Reference','Remark','Payee Name'],
        initialMappings:[],mainTemplateMappings:[
          {templateField:'BillDate',mappedField:'交易日期',mappedFields:[]},
          {templateField:'Reference',mappedField:'逻辑取值',mappedFields:[]},
          {templateField:'Remark',mappedField:'逻辑取值',mappedFields:['附言','对手户名']},
          {templateField:'Payee Name',mappedField:'逻辑取值',mappedFields:[]}],
        savedMainMappings:[{templateField:'Reference',mappedField:'逻辑取值',mappedFields:[]}],
        featureFilters:[],onDone:()=>{}})).handle;
      cfg.overlay=cfg.top();cfg.overlay.querySelector('[data-action="import-main"]').click();void 0;`); await tick();
    assert.match(await js('cfg.top().textContent'), /Remark、Payee Name 在模块映射中使用「逻辑取值」，拆分\/合并账单映射不支持，已留空/);
    assert.doesNotMatch(await js('cfg.top().textContent'), /Reference/);
    await js('cfg.host.closeTop();'); await tick();
    assert.deepEqual(await js(`['BillDate','Reference','Remark','Payee Name'].map(field=>cfg.overlay.querySelector('tr[data-template-field="'+field+'"] .mapping-select').value)`),
      ['交易日期', '逻辑取值', '', '']);
  });

  await test('特征值管理：映射行与弹窗在最小窗口内完整可见、可点保存', async () => {
    await setup({ zoom: 1 });
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL])}`);
    await js(`cfg.pick('Remark','${FEATURE}');cfg.choose('Remark','1');`);
    await layout.settle();
    const rowGeometry = await js(`(() => {
      const editor=cfg.row('Remark').querySelector('.mapping-field-editor').getBoundingClientRect();
      const [select,label,value]=[cfg.row('Remark').querySelector('select'),cfg.fvLabel('Remark'),cfg.fv('Remark')].map(el=>el.getBoundingClientRect());
      const manage=cfg.manage().getBoundingClientRect(),manageEditor=cfg.settingRow().querySelector('.mapping-field-editor').getBoundingClientRect();
      const mid=r=>(r.top+r.bottom)/2;
      return { order: select.right<=label.left&&label.right<=value.left,
        sameLine: [label,value].every(r=>Math.abs(mid(r)-mid(select))<4), inside: value.right<=editor.right+1,
        manageInside: manage.width>0&&manage.left>=manageEditor.left-1&&manage.right<=manageEditor.right+1 };
    })()`);
    assert.deepEqual(rowGeometry, { order: true, sameLine: true, inside: true, manageInside: true });
    await js('new Promise((resolve) => setTimeout(resolve, 250))');
    await layout.evidence('feature-filter-mapping-row', { geometry: rowGeometry });
    await js(`cfg.manage().click();cfg.ff().add.click();`);
    await layout.settle();
    const geometry = await js(`(() => {
      const card=cfg.top().querySelector('.feature-filter-card'), rect=card.getBoundingClientRect();
      const inside=element=>{const r=element.getBoundingClientRect();return r.left>=rect.left&&r.right<=rect.right&&r.top>=rect.top&&r.bottom<=rect.bottom;};
      const toolbar=[...card.querySelectorAll('.feature-filter-toolbar > *')].map(el=>el.getBoundingClientRect());
      const title=card.querySelector('.dialog-title').getBoundingClientRect();
      return { fits: rect.top>=0&&rect.bottom<=innerHeight&&rect.left>=0&&rect.right<=innerWidth,
        toolbarRightOfTitle: toolbar.every(r=>r.left>=title.right), toolbarOneLine: toolbar.every(r=>Math.abs((r.top+r.bottom)/2-(toolbar[0].top+toolbar[0].bottom)/2)<4),
        controls: [...card.querySelectorAll('.feature-filter-toolbar button, .feature-filter-toolbar select, .feature-filter-grid select, .feature-filter-grid input, .dialog-actions button')]
          .filter(element=>element.getClientRects().length).map(inside) };
    })()`);
    assert.deepEqual(geometry, { fits: true, toolbarRightOfTitle: true, toolbarOneLine: true, controls: Array(12).fill(true) });
    await js('new Promise((resolve) => setTimeout(resolve, 250))');
    await layout.evidence('feature-filter-dialog', { geometry });
    // v3.2.35 部分值：起始位行在分隔符正下方、左缘对齐，三项条件不占位，固定选项放得下
    const separatorLeft = await js(`cfg.ff().separator.getBoundingClientRect().left`);
    await js(`(()=>{const f=cfg.ff();f.separator.value='partial';f.separator.dispatchEvent(new Event('change'));cfg.type(f.sample,'FT24123456');cfg.type(f.start,'3');})()`);
    await layout.settle();
    const partial = await js(`(() => {
      const f=cfg.ff(),card=f.card.getBoundingClientRect(),separator=f.separator.getBoundingClientRect(),row=f.partialRow,rect=row.getBoundingClientRect(),preview=f.preview.getBoundingClientRect();
      return { fits: card.top>=0&&card.bottom<=innerHeight&&card.left>=0&&card.right<=innerWidth, separatorLeft: separator.left,
        rowAligned: Math.abs(rect.left-separator.left)<=1&&rect.top>=separator.bottom&&rect.right<=card.right, rowNoOverflow: row.scrollWidth<=row.clientWidth+1,
        conditionsShown: f.conditions.filter(el=>el.getClientRects().length).length, preview: f.preview.textContent, previewInside: preview.width>0&&preview.right<=card.right&&preview.bottom<=card.bottom,
        startShown: f.start.contains(document.elementFromPoint(f.start.getBoundingClientRect().x+8,f.start.getBoundingClientRect().y+8)) };
    })()`);
    await js('new Promise((resolve) => setTimeout(resolve, 250))');
    await layout.evidence('feature-filter-dialog-partial', { partial });
    assert.deepEqual(partial, { fits: true, separatorLeft, rowAligned: true, rowNoOverflow: true, conditionsShown: 0, preview: '24123456', previewInside: true, startShown: true });
    await layout.useWindowsFont();
    assert.deepEqual(await layout.unfitOptions('.feature-filter-separator'), []);
    await js('delete document.body.dataset.platform; void 0;');
    await layout.click('.feature-filter-card [data-action="save"]');
    assert.match(await js('cfg.top().textContent'), /请输入特征值名/);
  });

  // v3.2.16：MerchantId「原始账单仅有币种无账户号」+【映射管理】（spec §4.1、§4.2、D2）
  const CURRENCY_ONLY = '原始账单仅有币种无账户号';
  async function openCurrencyOnlyMapping(layoutOptions = null) {
    await setup(layoutOptions);
    await js(`
      cfg.currencyTemplate={id:9,name:'SCB-GB',headers:['日期','币种','收入']};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.currencyTemplate,targetFields:['MerchantId','Currency'],
        mappings:[{templateField:'MerchantId',mappedField:${JSON.stringify(CURRENCY_ONLY)},mappedFields:[]},{templateField:'Currency',mappedField:'币种',mappedFields:[]}],
        currencyBigAccounts:[{currency:'USD',merchantId:'NET1'}]})).handle;
      cfg.mappingOverlay=cfg.top();
      cfg.row=field=>[...cfg.mappingOverlay.querySelectorAll('tr')].find(row=>row.firstElementChild&&row.firstElementChild.textContent.trim()===field);
      cfg.merchantSelect=cfg.row('MerchantId').querySelector('.mapping-select');
      cfg.manageBtn=cfg.row('MerchantId').querySelector('.mapping-currency-big-account-manage-btn');
      cfg.pairRows=()=>[...cfg.top().querySelectorAll('tr[data-currency-pair-row]')];
      cfg.pairs=()=>cfg.pairRows().map(row=>[row.querySelector('[data-pair-key="currency"]').value,row.querySelector('[data-pair-key="merchantId"]').value]);
      cfg.fill=(index,currency,merchantId)=>{const row=cfg.pairRows()[index];const c=row.querySelector('[data-pair-key="currency"]');c.value=currency;c.dispatchEvent(new Event('input'));row.querySelector('[data-pair-key="merchantId"]').value=merchantId;};
      void 0;`);
  }

  await test('MerchantId 新选项：显示【映射管理】且 Currency 行可见；改选「取清结算系统银行账户信息表」隐藏按钮与 Currency 行，且没有【维护大账号】入口', async () => {
    await openCurrencyOnlyMapping();
    assert.equal(await js('[...cfg.merchantSelect.options].map(option=>option.value).includes("原始账单仅有币种无账户号")'), true);
    assert.deepEqual(await js('({value:cfg.merchantSelect.value,button:cfg.manageBtn.hidden,text:cfg.manageBtn.textContent.trim(),currencyHidden:cfg.row("Currency").hidden})'),
      { value: CURRENCY_ONLY, button: false, text: '映射管理', currencyHidden: false });
    await js('cfg.merchantSelect.value="取清结算系统银行账户信息表";cfg.merchantSelect.dispatchEvent(new Event("change"));');
    assert.deepEqual(await js('({button:cfg.manageBtn.hidden,currencyHidden:cfg.row("Currency").hidden,buttons:[...cfg.row("MerchantId").querySelectorAll("button")].filter(button=>!button.hidden).map(button=>button.textContent.trim())})'),
      { button: true, currencyHidden: true, buttons: [] });
  });

  await test('【映射管理】打开「币种映射账号管理」：新增在当前行下方插入、删除最后一行改为清空；保存带回草稿，映射关系管理【保存】时提交大写配置', async () => {
    await openCurrencyOnlyMapping();
    await js('cfg.manageBtn.click();');
    assert.equal(await js('cfg.top().querySelector(".dialog-title").textContent.trim()'), '币种映射账号管理');
    assert.deepEqual(await js('cfg.pairs()'), [['USD', 'NET1']]);
    await js('cfg.pairRows()[0].querySelector("[data-action=insert-below]").click();cfg.fill(1,"hkd","NET1");cfg.pairRows()[0].querySelector("[data-action=insert-below]").click();');
    assert.deepEqual(await js('cfg.pairs()'), [['USD', 'NET1'], ['', ''], ['hkd', 'NET1']]);
    await js('cfg.pairRows()[1].querySelector("[data-action=delete]").click();');
    assert.deepEqual(await js('cfg.pairs()'), [['USD', 'NET1'], ['hkd', 'NET1']]);
    await js('cfg.top().querySelector("[data-action=save]").click();');
    assert.equal(await js('cfg.handle.isTop()&&cfg.top()===cfg.mappingOverlay'), true);
    assert.equal(await js('cfg.feedback.some(entry=>/点击【保存】后保存到模板/.test(entry[0]))'), true);
    await js('cfg.mappingOverlay.querySelector("[data-action=done]").click();'); await tick();
    assert.deepEqual(await js('cfg.calls.find(call=>call.name==="mappingSave").args[0].currencyBigAccounts'),
      [{ currency: 'USD', merchantId: 'NET1' }, { currency: 'HKD', merchantId: 'NET1' }]);
    assert.equal(await js('cfg.calls.find(call=>call.name==="mappingSave").args[0].mappings.find(m=>m.templateField==="MerchantId").mappedField'), CURRENCY_ONLY);

    await openCurrencyOnlyMapping();
    await js('cfg.manageBtn.click();cfg.pairRows()[0].querySelector("[data-action=delete]").click();');
    assert.deepEqual(await js('cfg.pairs()'), [['', '']]);
  });

  await test('【映射管理】校验一次列出全部问题；【返回】与 × 放弃本次编辑', async () => {
    await openCurrencyOnlyMapping();
    await js('cfg.manageBtn.click();cfg.dialog=cfg.host.getTop();cfg.pairOverlay=cfg.top();cfg.fill(0,"","");cfg.pairOverlay.querySelector("[data-action=save]").click();');
    assert.match(await js('cfg.top().textContent'), /请至少维护 1 组币种与大账号/);
    await js('cfg.host.closeTop();');
    await js('cfg.fill(0,"usd","");cfg.pairRows()[0].querySelector("[data-action=insert-below]").click();cfg.fill(1,"XYZ","N2");cfg.pairRows()[1].querySelector("[data-action=insert-below]").click();cfg.fill(2,"USD","N3");cfg.pairOverlay.querySelector("[data-action=save]").click();');
    const alertText = await js('cfg.top().textContent');
    assert.match(alertText, /第 1 行：请填写大账号/);
    assert.match(alertText, /第 2 行：币种「XYZ」不在币种映射表中/);
    assert.match(alertText, /币种「USD」重复（第 1、3 行），一个币种只能对应一个大账号/);
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.top()===cfg.pairOverlay'), true);
    await js('cfg.pairOverlay.querySelector("[data-action=back]").click();');
    assert.equal(await js('cfg.top()===cfg.mappingOverlay'), true);
    await js('cfg.manageBtn.click();');
    assert.deepEqual(await js('cfg.pairs()'), [['USD', 'NET1']]);
    await js('cfg.fill(0,"EUR","X");cfg.top().querySelector(".icon-close").click();cfg.manageBtn.click();');
    assert.deepEqual(await js('cfg.pairs()'), [['USD', 'NET1']]);
  });

  await test('【映射管理】布局：【新增】在每行最左侧，右下角【保存】在【返回】左侧，币种与大账号各占一半', async () => {
    await openCurrencyOnlyMapping({ zoom: 1 });
    await layout.settle();
    await layout.evidence('currency-big-account-mapping-row', { button: await js('!cfg.manageBtn.hidden') });
    await js('cfg.manageBtn.click();cfg.pairRows()[0].querySelector("[data-action=insert-below]").click();cfg.fill(1,"EUR","NET2");');
    await layout.settle();
    const geometry = await js(`(() => {
      const card=cfg.top().querySelector('.currency-big-account-card'),rect=card.getBoundingClientRect();
      const save=card.querySelector('[data-action=save]').getBoundingClientRect(),back=card.querySelector('[data-action=back]').getBoundingClientRect();
      const row=cfg.pairRows()[0],cells=[...row.children].map(cell=>cell.getBoundingClientRect());
      return { saveLeftOfBack: save.right<=back.left, footerRight: rect.right-back.right<48, footerBottom: save.top>row.getBoundingClientRect().bottom,
        insertFirst: row.children[0].querySelector('[data-action=insert-below]')!==null, deleteLast: row.lastElementChild.querySelector('[data-action=delete]')!==null,
        halves: Math.abs(cells[1].width-cells[2].width)<=1, fits: rect.right<=innerWidth&&rect.bottom<=innerHeight };
    })()`);
    assert.deepEqual(geometry, { saveLeftOfBack: true, footerRight: true, footerBottom: true, insertFirst: true, deleteLast: true, halves: true, fits: true });
    await layout.evidence('currency-big-account-dialog', { geometry });
  });

  // v3.2.18 模板管理【更新】：首槽等宽，渠道行 / 子模板行 / 普通模板行【重命名】左缘对齐；普通模板与子模板有【更新】。
  await test('模板管理执行操作：【更新】在【修改】右侧，各类行【重命名】左缘对齐（100%/125%/150%）', async () => {
    await setup({ zoom: 1 });
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A',bigAccountSummary:'来自账单'});
      cfg.services.applyPreviewTemplates(cfg.templates);cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog({expandChannelId:7})).handle;void 0;`);
    assert.deepEqual(await js(`Array.from(cfg.top().querySelectorAll('tbody tr')).map(row=>[row.className,Array.from(row.querySelectorAll('.manager-row-actions button')).map(button=>button.textContent)])`), [
      ['template-channel-row', ['导入子模板', '重命名', '删除']],
      ['template-child-row', ['修改', '更新', '重命名', '删除']],
      ['', ['修改', '更新', '重命名', '删除']],
      ['', ['修改', '更新', '重命名', '删除']]
    ]);
    const measure = () => js(`(() => {
      const rows=[...cfg.top().querySelectorAll('tbody tr')].filter(row=>row.style.display!=='none');
      const wrapper=cfg.top().querySelector('.table-wrapper');
      return { renameLefts: rows.map(row=>row.querySelector('[data-action="rename"]').getBoundingClientRect().left),
        oneLine: rows.map(row=>{const tops=[...row.querySelectorAll('.manager-row-actions button')].map(button=>Math.round(button.getBoundingClientRect().top));return Math.max(...tops)-Math.min(...tops)<=1;}),
        overflow: wrapper.scrollWidth>wrapper.clientWidth+1 };
    })()`);
    for (const zoom of [1, 1.25, 1.5]) {
      await layout.resize(1080, 760, zoom);
      const metrics = await measure();
      const lefts = metrics.renameLefts;
      assert.ok(Math.max(...lefts) - Math.min(...lefts) <= 0.5, JSON.stringify({ zoom, metrics }));
      assert.equal(metrics.overflow, false, JSON.stringify({ zoom, metrics }));
      if (zoom < 1.5) assert.ok(metrics.oneLine.every(Boolean), JSON.stringify({ zoom, metrics }));
      await layout.evidence(`template-manager-actions-${Math.round(zoom * 100)}`, metrics);
    }
  });
  await test('模板【更新】：取消选择不弹窗；字段变更分组汇总，返回不写入；字段无变化时禁用更新模板', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.managerOverlay=cfg.top();
      cfg.managerOverlay.querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='headerPreview').map(call=>call.args)`), [[1]]);
    assert.equal(await js('cfg.manager.isTop()&&cfg.top()===cfg.managerOverlay'), true);
    await js(`cfg.next.headerPreview={status:'success',templateId:1,templateName:'模板 A',channelId:null,sourceFileName:'模板 A-新版.xlsx',
      expectedHeaders:['日期','金额'],headers:['日期','金额(元)','附言'],diff:{identical:false,added:['金额(元)','附言'],removed:['金额'],orderChanged:false},
      affectedMappings:['Credit Amount ← 金额'],activeStaleCount:1};
      cfg.managerOverlay.querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    const view = await js(`(() => {const card=cfg.top().querySelector('.template-header-update-card');return {
      title: card.querySelector('.dialog-title').firstChild.textContent, tips: card.querySelector('.dialog-title .title-tips-bubble').textContent,
      source: card.querySelector('.template-header-update-source').textContent,
      added: [...card.querySelectorAll('[data-role="added"] .is-added')].map(item=>item.textContent),
      removed: [...card.querySelectorAll('[data-role="removed"] .is-removed')].map(item=>item.textContent),
      order: card.querySelector('[data-role="order"] span:last-child').textContent,
      affected: [...card.querySelectorAll('[data-role="affected"] li')].map(item=>item.textContent),
      buttons: [...card.querySelectorAll('.dialog-actions button')].map(button=>[button.textContent,button.disabled])};})()`);
    assert.deepEqual(view, {
      title: '字段变更', tips: '更新只替换模板字段，映射关系、大账号、字段筛选与拆分规则均保留。', source: '模板「模板 A」← 文件「模板 A-新版.xlsx」',
      added: ['+ 金额(元)', '+ 附言'], removed: ['− 金额'], order: '无变化', affected: ['Credit Amount ← 金额'],
      buttons: [['更新模板', false], ['返回', false]]
    });
    await js(`cfg.top().querySelector('[data-action="back"]').click();`);
    assert.equal(await js('cfg.manager.isTop()&&cfg.top()===cfg.managerOverlay'), true);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='headerUpdate').length`), 0);
    await js(`cfg.next.headerPreview={status:'success',templateId:1,templateName:'模板 A',sourceFileName:'same.xlsx',expectedHeaders:['日期'],headers:['日期'],
      diff:{identical:true,added:[],removed:[],orderChanged:false},affectedMappings:[],activeStaleCount:0};
      cfg.managerOverlay.querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    assert.match(await js(`cfg.top().textContent`), /字段无变化/);
    assert.equal(await js(`cfg.top().querySelector('[data-action="submit"]').disabled`), true);
    await js(`cfg.top().querySelector('[data-action="close"]').click();`);
    assert.equal(await js('cfg.manager.isTop()'), true);
  });
  await test('模板【更新】预览失败：结果弹窗只有【返回】，返回到刷新后的模板管理', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview={status:'error',message:'该文件的表头与已有模板「模板 B」完全相同，无法更新为重复表头的模板。',errorReportReady:true};
      cfg.top().querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    assert.match(await js('cfg.top().textContent'), /模板 B/);
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('.dialog-actions button')].map(button=>button.textContent)`), ['返回']);
    assert.equal(await js(`cfg.feedback.at(-1)[1]`), 'error');
    await js(`cfg.top().querySelector('[data-action="back"]').click();`);
    assert.match(await js('cfg.top().textContent'), /模板管理/);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
  });
  await test('模板【更新模板】：提交表头快照，忙碌时不能关闭或重复提交；成功页【修改映射关系】在【返回】左侧并打开映射弹窗', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview={status:'success',templateId:2,templateName:'模板 B',sourceFileName:'b2.xlsx',expectedHeaders:['日期','金额'],headers:['日期','金额(元)'],
        diff:{identical:false,added:['金额(元)'],removed:['金额'],orderChanged:false},affectedMappings:['Credit Amount ← 金额'],activeStaleCount:1};
      cfg.top().querySelectorAll('[data-action="update-headers"]')[1].click();void 0;`); await tick();
    await js(`cfg.write=cfg.defer();cfg.next.headerUpdate=cfg.write;cfg.submit=cfg.top().querySelector('[data-action="submit"]');cfg.handle=cfg.host.getTop();
      cfg.submit.click();cfg.submit.dispatchEvent(new Event('click'));void 0;`);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='headerUpdate').map(call=>call.args[0])`), [
      { templateId: 2, expectedHeaders: ['日期', '金额'], headers: ['日期', '金额(元)'], sourceFileName: 'b2.xlsx' }
    ]);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    await js(`cfg.write.resolve({status:'success',message:'模板「模板 B」已更新，有 1 处映射引用的字段已删除，修改映射关系前无法用该模板生成账单',
      staleMappings:['Credit Amount ← 金额'],activeStaleCount:1});`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='refresh').length`), 1);
    const result = await js(`(() => {const card=cfg.top().querySelector('.template-header-update-result-card');return {
      message: card.querySelector('[data-role="message"]').textContent,
      stale: [...card.querySelectorAll('li')].map(item=>item.textContent),
      buttons: [...card.querySelectorAll('.dialog-actions button')].map(button=>button.textContent)};})()`);
    assert.deepEqual(result, {
      message: '模板「模板 B」已更新，有 1 处映射引用的字段已删除，修改映射关系前无法用该模板生成账单',
      stale: ['Credit Amount ← 金额'], buttons: ['修改映射关系', '返回']
    });
    assert.equal(await js('cfg.manager.isOpen()'), true);
    await js(`cfg.top().querySelector('[data-action="edit-mappings"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='templateRead').map(call=>call.args)`), [[2]]);
    assert.match(await js('cfg.top().textContent'), /映射关系管理/);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
  });
  await test('模板【更新】：管理窗关闭后迟到的预览不弹窗；提交后窗口被强制结束，迟到成功不接管新窗', async () => {
    await setup();
    await js(`cfg.read=cfg.defer();cfg.next.headerPreview=cfg.read;cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.top().querySelector('[data-action="update-headers"]').click();cfg.manager.close();cfg.newHandle=cfg.other();
      cfg.read.resolve({status:'success',templateId:1,templateName:'模板 A',sourceFileName:'a.xlsx',expectedHeaders:['日期'],headers:['日期','金额'],
        diff:{identical:false,added:['金额'],removed:[],orderChanged:false},affectedMappings:[],activeStaleCount:0});`); await tick();
    assert.equal(await js('cfg.newHandle.isTop()'), true);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview={status:'success',templateId:1,templateName:'模板 A',sourceFileName:'a.xlsx',expectedHeaders:['日期'],headers:['日期','金额'],
        diff:{identical:false,added:['金额'],removed:[],orderChanged:false},affectedMappings:[],activeStaleCount:0};
      cfg.top().querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    await js(`cfg.write=cfg.defer();cfg.next.headerUpdate=cfg.write;cfg.top().querySelector('[data-action="submit"]').click();
      cfg.host.getTop().dispose();cfg.manager.dispose();cfg.newHandle=cfg.other();cfg.write.resolve({status:'success',message:'后台更新完成',staleMappings:[]});`); await tick();
    assert.equal(await js('cfg.newHandle.isTop()'), true);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='refresh').length`), 1);
    assert.deepEqual(await js('cfg.errors'), []);
  });
  await test('映射关系管理：引用已删除字段的映射显示「（已删除）」并保持选中，保存时原值提交由主进程校验拒绝', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:1,name:'模板 A',headers:['日期','金额(元)']},
      targetFields:['BillDate','Credit Amount','Remark'],
      mappings:[{templateField:'BillDate',mappedField:'日期',mappedFields:[]},{templateField:'Credit Amount',mappedField:'金额',mappedFields:[]},
        {templateField:'Remark',mappedField:'需要拼接字段',mappedFields:['日期','附言']}]})).handle;cfg.overlay=cfg.top();void 0;`);
    const state = await js(`(() => {const row=field=>cfg.overlay.querySelector('tr[data-template-field="'+field+'"]');const select=row('Credit Amount').querySelector('.mapping-select');
      return { value: select.value, label: select.selectedOptions[0].textContent, stale: select.classList.contains('is-stale'),
        billDateStale: row('BillDate').querySelector('.mapping-select').classList.contains('is-stale') };})()`);
    assert.deepEqual(state, { value: '金额', label: '金额（已删除）', stale: true, billDateStale: false });
    await js(`cfg.overlay.querySelector('tr[data-template-field="Remark"] .concat-picker-trigger').click();void 0;`);
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('tr[data-template-field="Remark"] .concat-picker-option')].map(option=>[option.textContent,option.classList.contains('is-stale'),option.querySelector('input').checked])`),
      [['1.日期', false, true], ['金额(元)', false, false], ['2.附言（已删除）', true, true]]);
    await js(`cfg.next.mappingSave={status:'error',message:'映射字段不存在：金额'};cfg.overlay.querySelector('[data-action="done"]').click();void 0;`); await tick();
    const saved = await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.filter(item=>['Credit Amount','Remark'].includes(item.templateField)).map(item=>[item.templateField,item.mappedField,item.mappedFields]))`);
    assert.deepEqual(saved, [[['Credit Amount', '金额', []], ['Remark', '需要拼接字段', ['日期', '附言']]]]);
    assert.match(await js('cfg.top().textContent'), /映射字段不存在：金额/);
    await js(`cfg.host.closeTop();const select=cfg.overlay.querySelector('tr[data-template-field="Credit Amount"] .mapping-select');select.value='金额(元)';select.dispatchEvent(new Event('change'));void 0;`);
    assert.equal(await js(`cfg.overlay.querySelector('tr[data-template-field="Credit Amount"] .mapping-select').classList.contains('is-stale')`), false);
  });

  // 回归（review P3）：确认期间模板被删除等失败时，【返回】先重新读取模板列表，不显示已删除的模板。
  await test('模板【更新模板】失败：【返回】重新读取模板列表后回到模板管理', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview={status:'success',templateId:2,templateName:'模板 B',sourceFileName:'b2.xlsx',expectedHeaders:['日期'],headers:['日期','金额'],
        diff:{identical:false,added:['金额'],removed:[],orderChanged:false},affectedMappings:[],activeStaleCount:0};
      cfg.top().querySelectorAll('[data-action="update-headers"]')[1].click();void 0;`); await tick();
    await js(`cfg.templates=cfg.templates.filter(template=>template.id!==2);
      cfg.next.headerUpdate={status:'error',errorCode:'TEMPLATE_NOT_FOUND',message:'模板已被删除，请刷新后重试',errorReportReady:true};
      cfg.top().querySelector('[data-action="submit"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('.template-header-update-result-card .dialog-actions button')].map(button=>button.textContent)`), ['返回']);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='refresh').length`), 0);
    await js(`cfg.top().querySelector('[data-action="back"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='refresh').length`), 1);
    assert.match(await js('cfg.top().textContent'), /模板管理/);
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('tbody tr td:first-child')].map(cell=>cell.textContent.trim())`), ['模板 A']);
  });
  // 回归（review P2）：以 __ 开头的普通列名失效后同样显示「（已删除）」并回传原值，不被当作内部标记静默清空。
  await test('映射关系管理：__ 开头的普通列名失效后显示（已删除）并保留原值', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:1,name:'模板 A',headers:['日期']},
      targetFields:['BillDate','Credit Amount'],
      mappings:[{templateField:'BillDate',mappedField:'日期',mappedFields:[]},{templateField:'Credit Amount',mappedField:'__金额',mappedFields:[]}]})).handle;cfg.overlay=cfg.top();void 0;`);
    assert.deepEqual(await js(`{const select=cfg.overlay.querySelector('tr[data-template-field="Credit Amount"] .mapping-select');[select.value,select.selectedOptions[0].textContent,select.classList.contains('is-stale')];}`),
      ['__金额', '__金额（已删除）', true]);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.find(item=>item.templateField==='Credit Amount').mappedField)`), ['__金额']);
  });

  // 回归（第二轮 review P2）：按币种取大账号标记只在 MerchantId 上是内部值，其他字段上同名的真实列失效后照常标出。
  await test('映射关系管理：非 MerchantId 字段上与币种大账号标记同名的列失效后显示（已删除）并保留原值', async () => {
    await setup();
    await js(`cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:1,name:'模板 A',headers:['日期']},
      targetFields:['BillDate','Credit Amount'],
      mappings:[{templateField:'BillDate',mappedField:'日期',mappedFields:[]},{templateField:'Credit Amount',mappedField:'__CURRENCY_ONLY_BIG_ACCOUNT__',mappedFields:[]}]})).handle;cfg.overlay=cfg.top();void 0;`);
    assert.deepEqual(await js(`{const select=cfg.overlay.querySelector('tr[data-template-field="Credit Amount"] .mapping-select');[select.value,select.classList.contains('is-stale')];}`),
      ['__CURRENCY_ONLY_BIG_ACCOUNT__', true]);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.find(item=>item.templateField==='Credit Amount').mappedField)`), ['__CURRENCY_ONLY_BIG_ACCOUNT__']);
  });
  // 回归（第二轮 review P3）：结果弹窗关闭后，迟到的刷新失败不改写新会话的状态反馈，也不替换新弹窗。
  await test('模板【更新】结果弹窗：关闭后迟到的刷新失败不反馈、不接管新窗', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview={status:'error',message:'模板已被删除，请刷新后重试'};
      cfg.top().querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    await js(`cfg.read=cfg.defer();cfg.next.refresh=cfg.read;cfg.feedbackBefore=cfg.feedback.length;cfg.top().querySelector('[data-action="back"]').click();
      cfg.host.getTop().dispose();cfg.manager.dispose();cfg.newHandle=cfg.other();cfg.read.reject(new Error('旧请求刷新失败'));void 0;`); await tick();
    assert.equal(await js('cfg.newHandle.isTop()'), true);
    assert.equal(await js('cfg.feedback.length===cfg.feedbackBefore'), true);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  // 回归（第四轮 review P2）：更新已成功、模板列表刷新失败时，结果页仍显示「已更新」、失效映射与【修改映射关系】，返回前重新读取列表。
  await test('模板【更新模板】成功后刷新列表失败：保留成功结果，返回时重新读取', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview={status:'success',templateId:1,templateName:'模板 A',sourceFileName:'a.xlsx',expectedHeaders:['日期'],headers:['日期','金额'],
        diff:{identical:false,added:['金额'],removed:[],orderChanged:false},affectedMappings:[],activeStaleCount:0};
      cfg.top().querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    await js(`cfg.next.headerUpdate={status:'success',message:'模板「模板 A」已更新，有 1 处映射引用的字段已删除，修改映射关系前无法用该模板生成账单',staleMappings:['Credit Amount ← 金额'],activeStaleCount:1};
      cfg.failRead=cfg.defer();cfg.next.refresh=cfg.failRead;cfg.top().querySelector('[data-action="submit"]').click();cfg.failRead.reject(new Error('列表读取失败'));void 0;`); await tick();
    const view = await js(`(() => {const card=cfg.top().querySelector('.template-header-update-result-card');return {
      message: card.querySelector('[data-role="message"]').textContent, note: Boolean(card.querySelector('[data-role="refresh-failed"]')),
      stale: [...card.querySelectorAll('li')].map(item=>item.textContent), buttons: [...card.querySelectorAll('.dialog-actions button')].map(button=>button.textContent)};})()`);
    assert.deepEqual(view, { message: '模板「模板 A」已更新，有 1 处映射引用的字段已删除，修改映射关系前无法用该模板生成账单', note: true,
      stale: ['Credit Amount ← 金额'], buttons: ['修改映射关系', '返回'] });
    await js(`cfg.top().querySelector('[data-action="back"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='refresh').length`), 2);
    assert.match(await js('cfg.top().textContent'), /模板管理/);
  });


  // v3.2.19 映射关系管理：【保存】/【返回】、是/否 类映射行改勾选框、「个性化映射设置」、映射字段下拉框减半与弹窗收窄；
  // 币种补全输入（维护大账号、币种映射账号管理）夜间重叠修复。
  const ADVANCED_FIELDS = ['按正负号拆分的发生额', '根据发生额做映射的户名', '根据发生额做映射的账户号', '按字段区分发生额'];
  // v3.2.28（spec changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md §4.1、§4.2）：两处 Tips 的文案
  // v3.2.38：网银模板另有「年月日时分秒」，说明多一条
  const DATE_ORDER_TIPS = ['日在前、月在前只影响带分隔符（/ - .）的文本日期中日、月的先后，如 09/10/2026、09-10-26；不带分隔符的 8 位数字（20260910 按年/月/日、09102026 按日/月/年读取）、四位年份在前的日期（如 2026-09-10）、英文月份和 Excel 日期单元格不受影响。',
    '日在前（不勾选时相同）：按日/月/年读取，这样读不是有效日期时（如 09/13/2026）按月/日/年读取；月在前则相反。',
    '原始账单为 mm/dd/yyyy 时请选月在前，否则日不大于 12 的日期（如 09/10/2026）会读成 10 月 9 日。',
    '年月日时分秒：另认 14 位数字的日期时间（如 20261228181230），只取年月日；月、日、时、分、秒不合理的按无效日期处理。其他写法的日期与不勾选时读法相同。'].join('\n');
  const CROSS_SHEET_TIPS = [['配对方式', '按金额：两边识别出金额后比较，如「Trade - $65.45」与 65.45\n按原值：两边单元格去掉首尾空格后完全相同'],
    ['来源日期格式', '只影响来源 Sheet 中文本形式的日期；Excel 日期单元格不受影响']];
  const DATE_FORMAT_TIPS = '原始账单里带分隔符的文本日期是月在前（mm/dd/yyyy，如 09/10/2026 表示 9 月 10 日）时勾选，并在弹出的窗口里选择日期顺序。不勾选时按日在前读取，读不出有效日期时再按月在前。Excel 日期单元格、8 位数字日期（如 20260910）、年份在前的日期和英文月份不受影响。日期写成 14 位数字的年月日时分秒（如 20261228181230）时也要勾选，并选「年月日时分秒」，不勾选时读不出这种日期。';
  const NEGATIVE_AMOUNT_TIPS = '网银原始账单里作为Credit Amount和Debit Amount的映射字段的值存在负数，且可支持发生额转换。如：一笔退票，对应网银原始账单的Debit Amount=-100，实际应为Credit Amount=100，存在类似情况即可启用该功能，不然网银账单制作可能会报错。';
  const SPLIT_FIELDS = ['是否拆分/合并明细账单', '复用模块字段的映射关系'];
  const TOGGLE_FIELDS = ['按字段区分发生额', ...SPLIT_FIELDS];
  async function openToggleMapping(mappings = [], layoutOptions = null, extraTemplate = '') {
    await setup(layoutOptions);
    await js(`cfg.tpl={id:9,name:'SCB-GB',headers:['交易日期','金额','币种','附言','对手户名']${extraTemplate}};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Remark',...${JSON.stringify(ADVANCED_FIELDS)},...${JSON.stringify(SPLIT_FIELDS)}],
        advancedMappingFields:${JSON.stringify(ADVANCED_FIELDS)},billSplitGroupFields:${JSON.stringify(SPLIT_FIELDS)},mappings:${JSON.stringify(mappings)}})).handle;
      cfg.overlay=cfg.top();
      cfg.row=field=>cfg.overlay.querySelector('tr[data-template-field="'+field+'"]');
      cfg.toggle=field=>cfg.row(field).querySelector('.mapping-toggle-checkbox');
      cfg.setToggle=(field,checked)=>{const box=cfg.toggle(field);box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.toggleBtn=field=>cfg.row(field).querySelector('.mapping-field-editor button');
      cfg.sel=field=>cfg.row(field).querySelector('.mapping-select');
      cfg.saved=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>Object.fromEntries(call.args[0].mappings
        .filter(m=>${JSON.stringify(TOGGLE_FIELDS)}.includes(m.templateField)).map(m=>[m.templateField,m.mappedField])));
      void 0;`);
  }

  await test('映射关系管理：右下角【保存】右侧为【返回】；【返回】放弃编辑回到模板管理，【保存】照常保存', async () => {
    await openToggleMapping();
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.dialog-actions button')].map(button=>[button.dataset.action,button.textContent.trim()])`),
      [['done', '保存'], ['back', '返回']]);
    await js(`cfg.setToggle('是否拆分/合并明细账单',true);cfg.overlay.querySelector('[data-action="back"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    assert.equal(await js(`!document.querySelector('.mapping-card')`), true);
    assert.match(await js('cfg.top().textContent'), /模板管理/);
    await openToggleMapping();
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 1);
    assert.match(await js('cfg.top().textContent'), /模板管理/);
  });

  await test('映射关系管理：是/否 类映射行为勾选框（文字在左），按钮随勾选显示，存储值与互斥规则不变', async () => {
    await openToggleMapping();
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.mapping-section-row strong')].map(item=>item.textContent)`), ['个性化映射设置', '账单拆分合并设置']);
    const rowsJs = `${JSON.stringify(TOGGLE_FIELDS)}.map(field=>({text:cfg.row(field).cells[0].textContent.trim(),select:Boolean(cfg.row(field).querySelector('select')),
      checked:cfg.toggle(field).checked,button:cfg.toggleBtn(field).textContent.trim(),hidden:cfg.toggleBtn(field).hidden}))`;
    assert.deepEqual(await js(rowsJs), [
      { text: '按字段区分发生额', select: false, checked: false, button: '维护发生额映射关系', hidden: true },
      { text: '拆分/合并明细账单', select: false, checked: false, button: '拆分/合并账单映射关系管理', hidden: true },
      { text: '复用模块字段的映射关系', select: false, checked: true, button: '拆分/合并账单映射关系设置', hidden: true }]);
    // v3.2.22：「个性化映射设置」里有「特征值设置」【管理】；v3.2.28：这一组按名称字数从少到多排列，之后仍是「账单拆分合并设置」
    assert.deepEqual(await js(`(()=>{const rows=[...cfg.overlay.querySelectorAll('tbody tr')];const head=rows.findIndex(row=>row.textContent.trim()==='个性化映射设置');
      const end=rows.findIndex((row,index)=>index>head&&row.classList.contains('mapping-section-row'));
      const setting=cfg.overlay.querySelector('tr[data-role="feature-filter-setting"]');
      return {group:rows.slice(head+1,end).map(row=>(row.querySelector('.mapping-toggle-text')||row.cells[0]).textContent.trim()),next:rows[end].textContent.trim(),
        setting:[setting.cells[0].textContent.trim(),setting.querySelector('button').textContent.trim()]};})()`),
      { group: ['特征值设置', '需要币种映射', '存在特殊日期格式', '按字段区分发生额', '模板表头字段不固定', '按正负号拆分的发生额', '根据发生额做映射的户名', '根据发生额做映射的账户号'],
        next: '账单拆分合并设置', setting: ['特征值设置', '管理'] });
    // 勾选按字段区分发生额 → 显示【维护发生额映射关系】，Credit / Debit / 按正负号 禁用；不复用 → 显示【拆分/合并账单映射关系设置】
    await js(`cfg.setToggle('按字段区分发生额',true);cfg.setToggle('复用模块字段的映射关系',false);`);
    assert.deepEqual(await js(`({amountBtn:cfg.toggleBtn('按字段区分发生额').hidden,reuseBtn:cfg.toggleBtn('复用模块字段的映射关系').hidden,
      disabled:['Credit Amount','Debit Amount','按正负号拆分的发生额'].map(field=>cfg.sel(field).disabled)})`), { amountBtn: false, reuseBtn: false, disabled: [true, true, true] });
    // 勾选拆分/合并 → 按字段区分发生额取消勾选、禁用并隐藏按钮；Currency / Credit / Debit / 按正负号 禁用
    await js(`cfg.setToggle('是否拆分/合并明细账单',true);`);
    assert.deepEqual(await js(`({splitBtn:cfg.toggleBtn('是否拆分/合并明细账单').hidden,
      amount:[cfg.toggle('按字段区分发生额').checked,cfg.toggle('按字段区分发生额').disabled,cfg.toggleBtn('按字段区分发生额').hidden],
      disabled:['Currency','Credit Amount','Debit Amount','按正负号拆分的发生额'].map(field=>cfg.sel(field).disabled)})`),
      { splitBtn: false, amount: [false, true, true], disabled: [true, true, true, true] });
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.saved()'), [{ '按字段区分发生额': '', '是否拆分/合并明细账单': '是', '复用模块字段的映射关系': '否' }]);

    // 回显已保存的值；取消拆分/合并后按字段区分发生额恢复可用（保持未勾选），其余行解除禁用
    await openToggleMapping([{ templateField: '按字段区分发生额', mappedField: '是', mappedFields: [] }, { templateField: '复用模块字段的映射关系', mappedField: '否', mappedFields: [] }]);
    assert.deepEqual(await js(`${JSON.stringify(TOGGLE_FIELDS)}.map(field=>[cfg.toggle(field).checked,cfg.toggleBtn(field).hidden])`), [[true, false], [false, true], [false, false]]);
    assert.deepEqual(await js(`['Credit Amount','Debit Amount','按正负号拆分的发生额'].map(field=>cfg.sel(field).disabled)`), [true, true, true]);
    await js(`cfg.setToggle('是否拆分/合并明细账单',true);cfg.setToggle('是否拆分/合并明细账单',false);`);
    assert.deepEqual(await js(`({amount:[cfg.toggle('按字段区分发生额').checked,cfg.toggle('按字段区分发生额').disabled],
      disabled:['Currency','Credit Amount','Debit Amount','按正负号拆分的发生额'].map(field=>cfg.sel(field).disabled)})`), { amount: [false, false], disabled: [false, false, false, false] });
    await js(`cfg.setToggle('复用模块字段的映射关系',true);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.saved()'), [{ '按字段区分发生额': '', '是否拆分/合并明细账单': '', '复用模块字段的映射关系': '是' }]);

    // 已开启拆分/合并的模板：打开即应用互斥
    await openToggleMapping([{ templateField: '是否拆分/合并明细账单', mappedField: '是', mappedFields: [] }]);
    assert.deepEqual(await js(`({split:[cfg.toggle('是否拆分/合并明细账单').checked,cfg.toggleBtn('是否拆分/合并明细账单').hidden],amountDisabled:cfg.toggle('按字段区分发生额').disabled,
      disabled:['Currency','Credit Amount','Debit Amount','按正负号拆分的发生额'].map(field=>cfg.sel(field).disabled)})`), { split: [true, false], amountDisabled: true, disabled: [true, true, true, true] });
  });

  for (const theme of ['light', 'dark']) await test(`映射关系管理布局（${theme}）：映射字段下拉框减半、弹窗收窄，勾选框在文字右侧，标题栏与按钮不换行`, async () => {
    await openToggleMapping([{ templateField: 'MerchantId', mappedField: '取清结算系统银行账户信息表', mappedFields: [] }, { templateField: 'Remark', mappedField: '字段筛选特征值', mappedFields: [] },
      { templateField: '按字段区分发生额', mappedField: '是', mappedFields: [] }], { width: 1440, height: 900, theme, zoom: 1 }, ",channelId:7,channelName:'渠道 A'");
    await layout.settle();
    const geometry = await js(`(() => {
      const card=cfg.overlay.querySelector('.mapping-card'),rect=element=>element.getBoundingClientRect();
      const header=card.querySelector('.dialog-header'),wrapper=card.querySelector('.mapping-wrapper');
      const mainSelects=[...card.querySelectorAll('.mapping-field-editor > .mapping-select')].filter(element=>rect(element).width>0&&!element.closest('[data-template-field="Remark"]'));
      const merchant=cfg.row('MerchantId'),merchantSelect=rect(merchant.querySelector('.mapping-select'));
      const headerItems=[card.querySelector('.dialog-title'),...card.querySelectorAll('.dialog-header-checkboxes > .dialog-checkbox-label'),card.querySelector('[data-role=channel-select]'),card.querySelector('.icon-close')].map(rect).filter(item=>item.width>0);
      const middle=item=>(item.top+item.bottom)/2;
      const gaps=${JSON.stringify(TOGGLE_FIELDS)}.map(field=>rect(cfg.toggle(field)).left-rect(cfg.row(field).querySelector('.mapping-toggle-text')).right);
      const save=rect(card.querySelector('[data-action=done]')),back=rect(card.querySelector('[data-action=back]'));
      const group=rect(cfg.row('Remark').querySelector('.mapping-feature-value-group')),remarkSelect=rect(cfg.row('Remark').querySelector('.mapping-select'));
      const remarkEditor=rect(cfg.row('Remark').querySelector('.mapping-field-editor'));
      return { card: Math.round(rect(card).width), mainSelects: [...new Set(mainSelects.map(element=>Math.round(rect(element).width)))],
        featureValue: Math.round(rect(cfg.row('Remark').querySelector('.mapping-feature-value-select')).width),
        channelKept: rect(card.querySelector('[data-role=channel-select]')).width>=160,
        headerOneLine: headerItems.every(item=>Math.abs(middle(item)-middle(headerItems[0]))<=6)&&header.scrollWidth<=header.clientWidth,
        noHorizontalOverflow: wrapper.scrollWidth<=wrapper.clientWidth,
        // 特征值一组与主下拉框同行；特征值下拉框右边界对齐上方下拉框右边界
        featureGroupSameLine: Math.abs(middle(group)-middle(remarkSelect))<=2&&group.left>remarkSelect.right&&group.right<=remarkEditor.right+1,
        featureAligned: Math.abs(rect(cfg.row('Remark').querySelector('.mapping-feature-value-select')).right-merchantSelect.right)<=1,
        // v3.2.22：「特征值设置」【管理】与上方【维护发生额映射关系】左对齐、行高一致
        featureManageAligned: Math.abs(rect(card.querySelector('.feature-filter-manage-btn')).left-rect(cfg.toggleBtn('按字段区分发生额')).left)<=1
          &&Math.abs(rect(card.querySelector('tr[data-role="feature-filter-setting"]')).height-rect(cfg.row('按字段区分发生额')).height)<=1,
        togglesRightOfText: gaps.every(gap=>gap>0&&gap<=12),
        backRightOfSave: back.left>=save.right };
    })()`);
    assert.deepEqual(geometry, { card: 800, mainSelects: [362], featureValue: 100, channelKept: true, headerOneLine: true, noHorizontalOverflow: true,
      featureGroupSameLine: true, featureAligned: true, featureManageAligned: true, togglesRightOfText: true, backRightOfSave: true });
    await layout.evidence(`mapping-dialog-compact-${theme}`, { geometry });
    await js(`cfg.overlay.querySelector('.mapping-wrapper').scrollTop=1e6;void 0;`); await layout.settle();
    await layout.evidence(`mapping-dialog-compact-${theme}-toggles`, { geometry });
  });

  // v3.2.19 根据字段值过滤账单：分组第三行勾选框 +【过滤规则设置】；勾选后主映射币种与发生额解除互斥；规则随【保存】提交。
  const ROW_FILTER_FIELD = '根据字段值过滤账单';
  // v3.2.21：与 main.js BILL_SPLIT_GROUP_FIELDS 同序——拆分/合并、根据字段值过滤账单、复用模块
  const FILTER_GROUP_FIELDS = [SPLIT_FIELDS[0], ROW_FILTER_FIELD, SPLIT_FIELDS[1]];
  const MAIN_MUTEX_FIELDS = ['Currency', 'Credit Amount', 'Debit Amount', '按正负号拆分的发生额'];
  async function openRowFilterMapping(mappings = [], rowFilterRules = [], layoutOptions = null) {
    await openToggleMapping(mappings, layoutOptions);
    const openError = await js(`(()=>{try{cfg.handle.close({status:'cancelled',reason:'cancel'});
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Remark',...${JSON.stringify(ADVANCED_FIELDS)},...${JSON.stringify(FILTER_GROUP_FIELDS)}],
        advancedMappingFields:${JSON.stringify(ADVANCED_FIELDS)},billSplitGroupFields:${JSON.stringify(FILTER_GROUP_FIELDS)},mappings:${JSON.stringify(mappings)},
        billSplitMeta:{signedAmountSourceField:'',rowFilterRules:${JSON.stringify(rowFilterRules)}}})).handle;
      cfg.overlay=cfg.top();
      cfg.mainState=()=>${JSON.stringify(MAIN_MUTEX_FIELDS)}.map(field=>[cfg.sel(field).disabled,cfg.sel(field).value]).concat([[cfg.toggle('按字段区分发生额').disabled,cfg.toggle('按字段区分发生额').checked]]);
      cfg.filterState=()=>({checked:cfg.toggle('${ROW_FILTER_FIELD}').checked,disabled:cfg.toggle('${ROW_FILTER_FIELD}').disabled,
        button:cfg.toggleBtn('${ROW_FILTER_FIELD}').textContent.trim(),hidden:cfg.toggleBtn('${ROW_FILTER_FIELD}').hidden,buttonDisabled:cfg.toggleBtn('${ROW_FILTER_FIELD}').disabled});
      cfg.openFilter=()=>{cfg.toggleBtn('${ROW_FILTER_FIELD}').click();cfg.filter=cfg.top();};
      cfg.groups=()=>[...cfg.filter.querySelectorAll('.scenario-config-billtype-group')].map(group=>({title:group.querySelector('.scenario-config-billtype-group-title').textContent,
        conditions:[...group.querySelectorAll('.scenario-config-multi-row')].map(row=>[row.querySelector('[data-multi-field=field]').value,row.querySelector('[data-multi-field=op]').value,
          row.querySelector('[data-multi-field=value]').value,row.querySelector('[data-multi-field=value]').style.visibility==='hidden'])}));
      cfg.cond=(g,c)=>cfg.filter.querySelectorAll('.scenario-config-billtype-group')[g].querySelectorAll('.scenario-config-multi-row')[c];
      cfg.setCond=(g,c,key,value)=>{const control=cfg.cond(g,c).querySelector('[data-multi-field='+key+']');control.value=value;
        control.dispatchEvent(new Event(key==='value'?'input':'change',{bubbles:true}));};
      return '';}catch(error){return String(error&&error.stack||error);}})()`);
    assert.equal(openError, '');
  }

  await test('根据字段值过滤账单：未开拆分时置灰；勾选后显示【过滤规则设置】并解除主映射币种与发生额的互斥，取消后恢复互斥', async () => {
    await openRowFilterMapping([{ templateField: 'Currency', mappedField: '币种', mappedFields: [] }, { templateField: 'Credit Amount', mappedField: '金额', mappedFields: [] }]);
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.mapping-section-row strong')].map(item=>item.textContent)`), ['个性化映射设置', '账单拆分合并设置']);
    assert.equal(await js(`cfg.row('${ROW_FILTER_FIELD}').cells[0].textContent.trim()`), ROW_FILTER_FIELD);
    assert.deepEqual(await js('cfg.filterState()'), { checked: false, disabled: true, button: '过滤规则设置', hidden: true, buttonDisabled: true });
    // 勾选拆分：过滤可用，主映射按原规则互斥（清空并禁用）
    await js(`cfg.setToggle('是否拆分/合并明细账单',true);`);
    assert.deepEqual(await js('cfg.filterState()'), { checked: false, disabled: false, button: '过滤规则设置', hidden: true, buttonDisabled: false });
    assert.deepEqual(await js('cfg.mainState()'), [[true, ''], [true, ''], [true, ''], [true, ''], [true, false]]);
    // 勾选过滤：显示按钮，主映射币种与发生额恢复可编辑（主映射内三选一照常）
    await js(`cfg.setToggle('${ROW_FILTER_FIELD}',true);cfg.sel('Currency').value='币种';cfg.sel('Credit Amount').value='金额';cfg.sel('Credit Amount').dispatchEvent(new Event('change'));`);
    assert.deepEqual(await js('cfg.filterState()'), { checked: true, disabled: false, button: '过滤规则设置', hidden: false, buttonDisabled: false });
    assert.deepEqual(await js('cfg.mainState()'), [[false, '币种'], [false, '金额'], [false, ''], [false, ''], [false, false]]);
    await js(`cfg.sel('按正负号拆分的发生额').value='金额';cfg.sel('按正负号拆分的发生额').dispatchEvent(new Event('change'));`);
    assert.deepEqual(await js(`['Credit Amount','Debit Amount'].map(field=>cfg.sel(field).disabled)`), [true, true]);
    await js(`cfg.sel('按正负号拆分的发生额').value='';cfg.sel('按正负号拆分的发生额').dispatchEvent(new Event('change'));`);
    // 取消过滤：恢复拆分互斥；取消拆分：过滤置灰（保留勾选），主映射解除禁用
    await js(`cfg.setToggle('${ROW_FILTER_FIELD}',false);`);
    assert.deepEqual(await js('cfg.mainState()'), [[true, ''], [true, ''], [true, ''], [true, ''], [true, false]]);
    await js(`cfg.setToggle('${ROW_FILTER_FIELD}',true);cfg.setToggle('是否拆分/合并明细账单',false);`);
    assert.deepEqual(await js('cfg.filterState()'), { checked: true, disabled: true, button: '过滤规则设置', hidden: false, buttonDisabled: true });
    assert.deepEqual(await js(`cfg.mainState().map(([disabled])=>disabled)`), [false, false, false, false, false]);

    // 已开启拆分与过滤的模板：打开时主映射不清空、不禁用
    await openRowFilterMapping([{ templateField: '是否拆分/合并明细账单', mappedField: '是', mappedFields: [] }, { templateField: ROW_FILTER_FIELD, mappedField: '是', mappedFields: [] },
      { templateField: 'Currency', mappedField: '币种', mappedFields: [] }, { templateField: 'Debit Amount', mappedField: '金额', mappedFields: [] }]);
    assert.deepEqual(await js('cfg.mainState()'), [[false, '币种'], [false, ''], [false, '金额'], [false, ''], [false, false]]);
    assert.deepEqual(await js('cfg.filterState()'), { checked: true, disabled: false, button: '过滤规则设置', hidden: false, buttonDisabled: false });
  });

  await test('过滤规则设置：组件构成同「账单类型」，【保存】在左；校验后暂存回到映射关系管理，【取消】不改；规则随【保存】提交', async () => {
    await openRowFilterMapping([{ templateField: '是否拆分/合并明细账单', mappedField: '是', mappedFields: [] }, { templateField: ROW_FILTER_FIELD, mappedField: '是', mappedFields: [] },
      { templateField: 'Credit Amount', mappedField: '金额', mappedFields: [] }]);
    await js('cfg.openFilter();');
    assert.deepEqual(await js(`({title:cfg.filter.querySelector('.dialog-title').textContent,label:cfg.filter.querySelector('.scenario-config-label').firstChild.textContent.trim(),
      fieldOptions:[...cfg.cond(0,0).querySelectorAll('[data-multi-field=field] option')].map(option=>option.textContent),
      ops:[...cfg.cond(0,0).querySelectorAll('[data-multi-field=op] option')].map(option=>option.value),
      rowButtons:[...cfg.cond(0,0).querySelectorAll('button')].map(button=>button.textContent.trim()),
      add:cfg.filter.querySelector('[data-action=add-rule]').textContent.trim(),remove:cfg.filter.querySelector('.scenario-config-billtype-remove').textContent.trim(),
      actions:[...cfg.filter.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim())})`), {
      title: '过滤规则设置', label: '过滤规则', fieldOptions: ['请选择字段', '交易日期', '金额', '币种', '附言', '对手户名'],
      ops: ['等于', '不等于', '包含', '不包含', '空值', '非空值', '开头为', '等于（字段）', '不等于（字段）', '包含（字段）', '不包含（字段）'], rowButtons: ['×', '新增'],
      add: '+ 新增过滤规则', remove: '删除该规则', actions: ['保存', '取消'] });
    assert.deepEqual(await js('cfg.groups()'), [{ title: '规则 #1', conditions: [['', '等于', '', false]] }]);
    // 空白规则不能保存
    await js(`cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请至少设置一条过滤规则/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    // 规则 #1：附言 包含 退款，且 币种 非空值；规则 #2：金额 开头为 -
    await js(`cfg.setCond(0,0,'field','附言');cfg.setCond(0,0,'op','包含');cfg.setCond(0,0,'value',' 退款 ');
      cfg.cond(0,0).querySelector('[data-multi-action=add-condition]').click();cfg.setCond(0,1,'field','币种');cfg.setCond(0,1,'op','非空值');
      cfg.filter.querySelector('[data-action=add-rule]').click();cfg.setCond(1,0,'field','金额');cfg.setCond(1,0,'op','开头为');void 0;`);
    assert.deepEqual(await js('cfg.groups()'), [
      { title: '规则 #1', conditions: [['附言', '包含', ' 退款 ', false], ['币种', '非空值', '', true]] },
      { title: '规则 #2', conditions: [['金额', '开头为', '', false]] }]);
    await js(`cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /规则 #2 第 1 个条件：请填写值/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.setCond(1,0,'value','-');cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    const expectedRules = [
      { seq: 1, conditions: [{ field: '附言', op: '包含', value: '退款' }, { field: '币种', op: '非空值', value: '' }] },
      { seq: 2, conditions: [{ field: '金额', op: '开头为', value: '-' }] }];
    // 重开回显；改动后【取消】不保留；删除规则后序号重排
    await js('cfg.openFilter();');
    assert.deepEqual(await js('cfg.groups()'), [
      { title: '规则 #1', conditions: [['附言', '包含', '退款', false], ['币种', '非空值', '', true]] },
      { title: '规则 #2', conditions: [['金额', '开头为', '-', false]] }]);
    await js(`cfg.filter.querySelector('[data-multi-action=remove-rule]').click();`);
    assert.deepEqual(await js('cfg.groups()'), [{ title: '规则 #1', conditions: [['金额', '开头为', '-', false]] }]);
    await js(`cfg.filter.querySelector('[data-action=cancel]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    await js('cfg.openFilter();');
    assert.equal(await js('cfg.groups().length'), 2);
    await js(`cfg.filter.querySelector('.icon-close').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>({rules:call.args[0].billSplitRowFilterRules,
      toggle:call.args[0].mappings.find(m=>m.templateField==='${ROW_FILTER_FIELD}').mappedField}))`), [{ rules: expectedRules, toggle: '是' }]);
  });

  await test('映射关系管理【返回】放弃时不提交暂存的过滤规则；回显已保存的规则', async () => {
    const saved = [{ seq: 1, conditions: [{ field: '附言', op: '等于', value: '代收' }] }];
    await openRowFilterMapping([{ templateField: '是否拆分/合并明细账单', mappedField: '是', mappedFields: [] }, { templateField: ROW_FILTER_FIELD, mappedField: '是', mappedFields: [] }], saved);
    await js('cfg.openFilter();');
    assert.deepEqual(await js('cfg.groups()'), [{ title: '规则 #1', conditions: [['附言', '等于', '代收', false]] }]);
    await js(`cfg.setCond(0,0,'value','代付');cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="back"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    // 未勾选过滤时照常提交已存规则（保留草稿，不生效）
    await openRowFilterMapping([], saved);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].billSplitRowFilterRules)`), [saved]);
  });

  for (const theme of ['light', 'dark']) await test(`过滤规则设置布局（${theme}）：条件控件同一行，【保存】在【取消】左侧，无横向溢出`, async () => {
    await openRowFilterMapping([{ templateField: '是否拆分/合并明细账单', mappedField: '是', mappedFields: [] }, { templateField: ROW_FILTER_FIELD, mappedField: '是', mappedFields: [] }],
      [{ seq: 1, conditions: [{ field: '附言', op: '包含', value: '退款' }, { field: '币种', op: '非空值', value: '' }] },
        { seq: 2, conditions: [{ field: '对手户名', op: '开头为', value: '财付通' }] }], { width: 1440, height: 900, theme, zoom: 1 });
    await js('cfg.openFilter();'); await js('new Promise(resolve=>setTimeout(resolve,400))'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
      const card=cfg.filter.querySelector('.modal-card'),body=card.querySelector('.scenario-config-body');
      const rows=[...card.querySelectorAll('.scenario-config-multi-row')].map(row=>[...row.children].filter(child=>child.style.visibility!=='hidden').map(rect));
      const label=rect(card.querySelector('.scenario-config-label')),wrap=rect(card.querySelector('.scenario-config-multi-wrap'));
      const save=rect(card.querySelector('[data-action=save]')),cancel=rect(card.querySelector('[data-action=cancel]'));
      return {visible:rect(card).width>=600&&rows.flat().every(item=>item.width>0&&item.height>0)&&getComputedStyle(cfg.filter).opacity==='1',
        rowsOneLine:rows.every(items=>items.every(item=>Math.abs(middle(item)-middle(items[0]))<=2)),
        labelLeftOfRules:label.right<=wrap.left,saveLeftOfCancel:save.right<=cancel.left,
        actionsAtRight:card.getBoundingClientRect().right-cancel.right<=40,
        closeAtRight:rect(card).right-rect(card.querySelector('.dialog-header .icon-close')).right<=40,
        insideCard:rows.flat().every(item=>item.left>=rect(card).left&&item.right<=rect(card).right),
        noHorizontalOverflow:body.scrollWidth<=body.clientWidth,
        fieldWidth:rows[0][0].width>=160};})()`);
    assert.deepEqual(geometry, { visible: true, rowsOneLine: true, labelLeftOfRules: true, saveLeftOfCancel: true, actionsAtRight: true, closeAtRight: true, insideCard: true, noHorizontalOverflow: true, fieldWidth: true });
    await layout.evidence(`bill-split-row-filter-${theme}`, { geometry });
    await js('cfg.host.closeTop();void 0;'); await layout.settle();
    await js(`cfg.overlay.querySelector('.mapping-wrapper').scrollTop=1e6;void 0;`); await layout.settle();
    await layout.evidence(`mapping-dialog-row-filter-${theme}`, { geometry });
  });

  // v3.2.19 原始账单预处理：「个性化映射设置」上方的分组，「过滤账单」勾选框 +【规则设置】；规则随【保存】提交。
  //   过滤规则组件新增字段运算（等于（字段）等），值位置换成模板字段单选下拉框，与「根据字段值过滤账单」共用。
  const PREPROCESS_FIELD = '过滤账单';
  async function openPreprocessMapping(mappings = [], preprocessRules = [], layoutOptions = null, headers = null) {
    await openToggleMapping(mappings, layoutOptions);
    const openError = await js(`(()=>{try{cfg.handle.close({status:'cancelled',reason:'cancel'});
      cfg.tpl={...cfg.tpl,${headers ? `headers:${JSON.stringify(headers)},` : ''}preprocessRowFilterRules:${JSON.stringify(preprocessRules)}};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Remark','${PREPROCESS_FIELD}',...${JSON.stringify(ADVANCED_FIELDS)},...${JSON.stringify(FILTER_GROUP_FIELDS)}],
        preprocessFields:['${PREPROCESS_FIELD}'],advancedMappingFields:${JSON.stringify(ADVANCED_FIELDS)},billSplitGroupFields:${JSON.stringify(FILTER_GROUP_FIELDS)},
        mappings:${JSON.stringify(mappings)},billSplitMeta:{signedAmountSourceField:'',rowFilterRules:[]}})).handle;
      cfg.overlay=cfg.top();
      cfg.preState=()=>({checked:cfg.toggle('${PREPROCESS_FIELD}').checked,disabled:cfg.toggle('${PREPROCESS_FIELD}').disabled,
        button:cfg.toggleBtn('${PREPROCESS_FIELD}').textContent.trim(),hidden:cfg.toggleBtn('${PREPROCESS_FIELD}').hidden,buttonDisabled:cfg.toggleBtn('${PREPROCESS_FIELD}').disabled});
      cfg.openFilter=()=>{cfg.toggleBtn('${PREPROCESS_FIELD}').click();cfg.filter=cfg.top();};
      cfg.groups=()=>[...cfg.filter.querySelectorAll('.scenario-config-billtype-group')].map(group=>({title:group.querySelector('.scenario-config-billtype-group-title').textContent,
        conditions:[...group.querySelectorAll('.scenario-config-multi-row')].map(row=>{const value=row.querySelector('[data-multi-field=value]');
          return [row.querySelector('[data-multi-field=field]').value,row.querySelector('[data-multi-field=op]').value,value.value,value.tagName==='SELECT'?'select':(value.style.visibility==='hidden'?'hidden':'input')];})}));
      cfg.cond=(g,c)=>cfg.filter.querySelectorAll('.scenario-config-billtype-group')[g].querySelectorAll('.scenario-config-multi-row')[c];
      cfg.setCond=(g,c,key,value)=>{const control=cfg.cond(g,c).querySelector('[data-multi-field='+key+']');control.value=value;
        control.dispatchEvent(new Event(key==='value'&&control.tagName==='INPUT'?'input':'change',{bubbles:true}));};
      cfg.savedPre=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>({rules:call.args[0].preprocessRowFilterRules,
        toggle:call.args[0].mappings.find(m=>m.templateField==='${PREPROCESS_FIELD}').mappedField,splitRules:call.args[0].billSplitRowFilterRules}));
      return '';}catch(error){return String(error&&error.stack||error);}})()`);
    assert.equal(openError, '');
  }

  await test('原始账单预处理：分组在「个性化映射设置」上方，「过滤账单」勾选后显示【规则设置】，与拆分/合并无关', async () => {
    await openPreprocessMapping();
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.mapping-section-row strong')].map(item=>item.textContent)`),
      ['原始账单预处理', '个性化映射设置', '账单拆分合并设置']);
    // 分组标题紧接在「过滤账单」行之前，其后是「个性化映射设置」
    assert.deepEqual(await js(`(()=>{const rows=[...cfg.overlay.querySelectorAll('tbody tr')];const index=rows.indexOf(cfg.row('${PREPROCESS_FIELD}'));
      return [rows[index-1].querySelector('strong').textContent.trim(),rows[index+1].textContent.trim(),rows[index-2].dataset.templateField];})()`),
      ['原始账单预处理', '个性化映射设置', 'Remark']);
    assert.equal(await js(`cfg.row('${PREPROCESS_FIELD}').cells[0].textContent.trim()`), PREPROCESS_FIELD);
    assert.deepEqual(await js('cfg.preState()'), { checked: false, disabled: false, button: '规则设置', hidden: true, buttonDisabled: false });
    await js(`cfg.setToggle('${PREPROCESS_FIELD}',true);`);
    assert.deepEqual(await js('cfg.preState()'), { checked: true, disabled: false, button: '规则设置', hidden: false, buttonDisabled: false });
    // 不影响拆分/合并与主映射的互斥
    assert.deepEqual(await js(`['Currency','Credit Amount','Debit Amount'].map(field=>cfg.sel(field).disabled)`), [false, false, false]);
    await js(`cfg.setToggle('是否拆分/合并明细账单',true);`);
    assert.deepEqual(await js('cfg.preState()'), { checked: true, disabled: false, button: '规则设置', hidden: false, buttonDisabled: false });
    // 拆分/合并映射关系设置弹窗不列出预处理行
    await js(`cfg.setToggle('复用模块字段的映射关系',false);cfg.toggleBtn('复用模块字段的映射关系').click();`); await tick();
    assert.equal(await js(`[...cfg.top().querySelectorAll('tbody tr')].some(row=>row.textContent.includes('${PREPROCESS_FIELD}'))`), false);
  });

  await test('规则设置：字段运算的值换成模板字段下拉框，校验比较字段；规则随映射【保存】提交，【返回】放弃', async () => {
    await openPreprocessMapping([{ templateField: PREPROCESS_FIELD, mappedField: '是', mappedFields: [] }]);
    await js('cfg.openFilter();');
    assert.deepEqual(await js(`({title:cfg.filter.querySelector('.dialog-title').textContent,tip:cfg.filter.querySelector('.scenario-config-label .title-tips').dataset.floatingTips})`), {
      title: '过滤规则设置',
      tip: '同一规则内的条件需全部满足；满足任一规则的账单保留为原始账单加工表，用于生成明细/余额账单，其余账单不参与生成。运算带「（字段）」时与同一账单行另一字段的值比较（被比较字段为空时不算包含）'
    });
    await js(`cfg.setCond(0,0,'field','附言');cfg.setCond(0,0,'value','退款');cfg.setCond(0,0,'op','包含（字段）');void 0;`);
    // 切到字段运算：值清空并换成下拉框（选项为模板字段）
    assert.deepEqual(await js('cfg.groups()'), [{ title: '规则 #1', conditions: [['附言', '包含（字段）', '', 'select']] }]);
    assert.deepEqual(await js(`[...cfg.cond(0,0).querySelectorAll('[data-multi-field=value] option')].map(option=>option.textContent)`),
      ['请选择比较字段', '交易日期', '金额', '币种', '附言', '对手户名']);
    await js(`cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /规则 #1 第 1 个条件：请选择比较字段/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    // 切回文本运算：值清空并恢复输入框；再切回字段运算
    await js(`cfg.setCond(0,0,'value','对手户名');cfg.setCond(0,0,'op','等于');void 0;`);
    assert.deepEqual(await js('cfg.groups()'), [{ title: '规则 #1', conditions: [['附言', '等于', '', 'input']] }]);
    await js(`cfg.setCond(0,0,'op','不等于（字段）');cfg.setCond(0,0,'value','对手户名');
      cfg.cond(0,0).querySelector('[data-multi-action=add-condition]').click();cfg.setCond(0,1,'field','币种');cfg.setCond(0,1,'op','非空值');void 0;`);
    assert.deepEqual(await js('cfg.groups()'), [{ title: '规则 #1', conditions: [['附言', '不等于（字段）', '对手户名', 'select'], ['币种', '非空值', '', 'hidden']] }]);
    await js(`cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedPre()'), [{
      rules: [{ seq: 1, conditions: [{ field: '附言', op: '不等于（字段）', value: '对手户名' }, { field: '币种', op: '非空值', value: '' }] }],
      toggle: '是', splitRules: [] }]);

    // 回显已保存的规则；比较字段已不在模板表头时显示「（已删除）」；【返回】不提交暂存的规则
    const saved = [{ seq: 1, conditions: [{ field: '附言', op: '包含（字段）', value: '旧户名' }] }];
    await openPreprocessMapping([{ templateField: PREPROCESS_FIELD, mappedField: '是', mappedFields: [] }], saved);
    await js('cfg.openFilter();');
    assert.deepEqual(await js(`({groups:cfg.groups(),stale:cfg.cond(0,0).querySelector('[data-multi-field=value]').classList.contains('is-stale'),
      label:cfg.cond(0,0).querySelector('[data-multi-field=value] option:checked').textContent})`),
      { groups: [{ title: '规则 #1', conditions: [['附言', '包含（字段）', '旧户名', 'select']] }], stale: true, label: '旧户名（已删除）' });
    await js(`cfg.setCond(0,0,'value','对手户名');cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="back"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    // 未勾选时照常提交已存规则（保留草稿，不生效）
    await openPreprocessMapping([], saved);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedPre()'), [{ rules: saved, toggle: '', splitRules: [] }]);
  });

  // v3.2.26「单一日期文件过滤原始账单」：只在「过滤账单」的规则设置里显示；勾了可以没有规则；随映射【保存】提交。
  const SINGLE_DATE_SELECTOR = '[data-role=single-date-filter]';
  const SINGLE_DATE_FILTER_TIPS = '每个文件、每个账户最晚一天的明细一定保留。更早的明细，如果那天的账单已经做过（余额管理里已有当天余额，或同批另一个文件就是那天的账单）就去掉，没做过就保留。去掉的明细会在导入后列出，请核对。';
  const savedSingleDate = () => js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>[call.args[0].preprocessSingleDateFilter,call.args[0].preprocessRowFilterRules])`);
  await test('单一日期文件过滤原始账单：默认不勾选，没勾时仍至少一条规则；勾选后可以没有规则，随【保存】提交', async () => {
    const enabled = [{ templateField: PREPROCESS_FIELD, mappedField: '是', mappedFields: [] }];
    await openPreprocessMapping(enabled);
    await js('cfg.openFilter();');
    assert.deepEqual(await js(`(()=>{const box=cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}');return [box.checked,box.nextElementSibling.firstChild.textContent.trim()];})()`),
      [false, '单一日期文件过滤原始账单']);
    assert.match(await js(`cfg.filter.querySelector('.single-date-filter-row .title-tips').dataset.floatingTips`), /最晚一天的明细一定保留.*已经做过.*就去掉，没做过就保留.*请核对/);
    await js(`cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请至少设置一条过滤规则/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}').click();cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    // 再次打开回显暂存的勾选
    await js('cfg.openFilter();');
    assert.equal(await js(`cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}').checked`), true);
    await js(`cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await savedSingleDate(), [[true, []]]);
    // 没写完的规则照常校验；【取消】不改勾选
    await openPreprocessMapping(enabled);
    await js(`cfg.openFilter();cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}').click();cfg.setCond(0,0,'field','附言');cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.filter'), false);
    assert.match(await js('cfg.top().textContent'), /规则 #1 第 1 个条件/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.filter.querySelector('[data-action=cancel]').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await savedSingleDate(), [[false, []]]);
  });

  await test('单一日期文件过滤原始账单：回显已保存的勾选；「根据字段值过滤账单」的规则设置里不显示', async () => {
    const rules = [{ seq: 1, conditions: [{ field: '币种', op: '非空值', value: '' }] }];
    await openPreprocessMapping([{ templateField: PREPROCESS_FIELD, mappedField: '是', mappedFields: [] }], rules);
    await js(`cfg.handle.close({status:'cancelled',reason:'cancel'});cfg.tpl={...cfg.tpl,preprocessSingleDateFilter:true};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,targetFields:['BillDate','Currency','${PREPROCESS_FIELD}'],
        preprocessFields:['${PREPROCESS_FIELD}'],advancedMappingFields:[],billSplitGroupFields:[],
        mappings:[{templateField:'${PREPROCESS_FIELD}',mappedField:'是',mappedFields:[]}],billSplitMeta:{signedAmountSourceField:'',rowFilterRules:[]}})).handle;cfg.overlay=cfg.top();void 0;`);
    await js('cfg.openFilter();');
    assert.equal(await js(`cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}').checked`), true);
    await js(`cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}').click();cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await savedSingleDate(), [[false, rules]]);
    await openRowFilterMapping([{ templateField: '是否拆分/合并明细账单', mappedField: '是', mappedFields: [] }, { templateField: ROW_FILTER_FIELD, mappedField: '是', mappedFields: [] }]);
    await js('cfg.openFilter();');
    assert.deepEqual(await js(`[cfg.filter.querySelector('.dialog-title').textContent,cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}')]`), ['过滤规则设置', null]);
  });

  for (const theme of ['light', 'dark']) await test(`单一日期文件过滤原始账单布局（${theme}）：勾选框、文字与 Tips 同一行，悬停显示说明，按钮可见`, async () => {
    await openPreprocessMapping([{ templateField: PREPROCESS_FIELD, mappedField: '是', mappedFields: [] }],
      [{ seq: 1, conditions: [{ field: '附言', op: '等于', value: '货款' }] }], { width: 1080, height: 760, theme, zoom: 1 });
    await js('cfg.openFilter();'); await js('new Promise(resolve=>setTimeout(resolve,400))'); await layout.settle();
    await js(`cfg.filter.querySelector('.single-date-filter-row').scrollIntoView({block:'nearest'});`); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
      const card=cfg.filter.querySelector('.modal-card'),box=cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}');
      const range=document.createRange();range.selectNodeContents(box.nextElementSibling.firstChild);const text=range,save=cfg.filter.querySelector('[data-action=save]');
      const body=card.querySelector('.scenario-config-body');
      return {oneLine:Math.abs(middle(rect(box))-middle(rect(text)))<=2,boxVisible:rect(box).width>=12&&rect(box).height>=12,
        noHintBlock:!cfg.filter.querySelector('.single-date-filter-row .notice-box'),
        saveVisible:rect(save).bottom<=innerHeight&&rect(save).top>=0,noHorizontalOverflow:body.scrollWidth<=body.clientWidth};})()`);
    assert.deepEqual(geometry, { oneLine: true, boxVisible: true, noHintBlock: true, saveVisible: true, noHorizontalOverflow: true });
    await tipsCheck.checkLabelTips(`cfg.filter.querySelector('.single-date-filter-row')`, [['单一日期文件过滤原始账单', SINGLE_DATE_FILTER_TIPS]], { evidence: `single-date-filter-${theme}` });
    // 点图案不改勾选
    const before = await js(`cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}').checked`);
    await layout.click('.single-date-filter-row .title-tips-mark');
    assert.equal(await js(`cfg.filter.querySelector('${SINGLE_DATE_SELECTOR}').checked`), before);
  });

  for (const theme of ['light', 'dark']) await test(`规则设置布局（${theme}）：字段运算行控件同一行、运算符不截断，映射弹窗显示「原始账单预处理」分组`, async () => {
    await openPreprocessMapping([{ templateField: PREPROCESS_FIELD, mappedField: '是', mappedFields: [] }],
      [{ seq: 1, conditions: [{ field: '附言', op: '不包含（字段）', value: '对手户名' }, { field: '币种', op: '非空值', value: '' }] },
        { seq: 2, conditions: [{ field: '对手户名', op: '开头为', value: '财付通' }] }], { width: 1440, height: 900, theme, zoom: 1 });
    await layout.settle();
    await layout.evidence(`mapping-dialog-preprocess-${theme}`, {});
    await js('cfg.openFilter();'); await js('new Promise(resolve=>setTimeout(resolve,400))'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
      const card=cfg.filter.querySelector('.modal-card'),body=card.querySelector('.scenario-config-body');
      const rows=[...card.querySelectorAll('.scenario-config-multi-row')].map(row=>[...row.children].filter(child=>child.style.visibility!=='hidden').map(rect));
      const op=card.querySelector('[data-multi-field=op]');
      const probe=document.createElement('span');probe.style.cssText='position:absolute;visibility:hidden;white-space:nowrap;font:'+getComputedStyle(op).font;
      probe.textContent='不包含（字段）';document.body.appendChild(probe);const textWidth=probe.getBoundingClientRect().width;probe.remove();
      const style=getComputedStyle(op),contentWidth=rect(op).width-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
      return {visible:rect(card).width>=600&&rows.flat().every(item=>item.width>0&&item.height>0)&&getComputedStyle(cfg.filter).opacity==='1',
        rowsOneLine:rows.every(items=>items.every(item=>Math.abs(middle(item)-middle(items[0]))<=2)),
        compareIsSelect:card.querySelector('.scenario-config-multi-row [data-multi-field=value]').tagName==='SELECT',
        opTextFits:textWidth<=contentWidth,
        insideCard:rows.flat().every(item=>item.left>=rect(card).left&&item.right<=rect(card).right),
        noHorizontalOverflow:body.scrollWidth<=body.clientWidth};})()`);
    assert.deepEqual(geometry, { visible: true, rowsOneLine: true, compareIsSelect: true, opTextFits: true, insideCard: true, noHorizontalOverflow: true });
    await layout.evidence(`preprocess-row-filter-${theme}`, { geometry });
  });

  for (const theme of ['light', 'dark']) await test(`币种补全输入（${theme}）：维护大账号、币种映射账号管理中补全层与输入框完全重合，无底色/边框外露，补全提示可见`, async () => {
    const probe = `(() => {
      const shell=cfg.top().querySelector('.big-account-currency-input-shell');
      const ghost=shell.querySelector('.big-account-currency-ghost'),input=shell.querySelector('.big-account-currency-input');
      const g=ghost.getBoundingClientRect(),a=input.getBoundingClientRect(),gs=getComputedStyle(ghost),as=getComputedStyle(input),ss=getComputedStyle(shell);
      const clear=value=>value==='rgba(0, 0, 0, 0)'||value==='transparent';
      return { overlap: ['left','top','width','height'].every(key=>Math.abs(g[key]-a[key])<=0.5),
        sameText: gs.fontSize===as.fontSize&&gs.fontFamily===as.fontFamily&&gs.paddingLeft===as.paddingLeft,
        ghostClear: clear(gs.backgroundColor)&&clear(gs.borderTopColor), inputClear: clear(as.backgroundColor),
        shellFilled: !clear(ss.backgroundColor), uppercase: as.textTransform==='uppercase', hint: ghost.value };
    })()`;
    const expected = { overlap: true, sameText: true, ghostClear: true, inputClear: true, shellFilled: true, uppercase: true, hint: 'USD' };
    const typeUs = `{const input=cfg.top().querySelector('.big-account-currency-input');input.value='us';input.dispatchEvent(new Event('input'));}void 0;`;
    await setup({ theme, zoom: 1 });
    await js(`cfg.bridge.openModal(()=>cfg.dialogs.createCurrencyBigAccountMappingDialog({pairs:[],onDone(){},onCancel(){}}));${typeUs}`);
    await layout.settle();
    assert.deepEqual(await js(probe), expected);
    await layout.evidence(`currency-big-account-input-${theme}`, {});
    await js('cfg.host.closeTop();');
    await js(`cfg.bridge.openModal(()=>cfg.dialogs.createBigAccountManagerDialog({bigAccounts:[],templateId:1,templateName:'模板 A'}));${typeUs}`);
    await layout.settle();
    assert.deepEqual(await js(probe), expected);
    await layout.evidence(`big-account-currency-input-${theme}`, {});
  });

  // v3.2.19 原始账单预处理「重复账单过滤」：只有勾选框的行，随【保存】提交。
  const DUPLICATE_FIELD = '重复账单过滤';
  async function openDuplicateToggleMapping(mappings = [], layoutOptions = null) {
    await openToggleMapping(mappings, layoutOptions);
    const openError = await js(`(()=>{try{cfg.handle.close({status:'cancelled',reason:'cancel'});
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Remark','${PREPROCESS_FIELD}','${DUPLICATE_FIELD}',...${JSON.stringify(ADVANCED_FIELDS)},...${JSON.stringify(FILTER_GROUP_FIELDS)}],
        preprocessFields:['${PREPROCESS_FIELD}','${DUPLICATE_FIELD}'],advancedMappingFields:${JSON.stringify(ADVANCED_FIELDS)},billSplitGroupFields:${JSON.stringify(FILTER_GROUP_FIELDS)},
        mappings:${JSON.stringify(mappings)},billSplitMeta:{signedAmountSourceField:'',rowFilterRules:[]}})).handle;
      cfg.overlay=cfg.top();
      cfg.savedDup=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.find(m=>m.templateField==='${DUPLICATE_FIELD}').mappedField);
      return '';}catch(error){return String(error&&error.stack||error);}})()`);
    assert.equal(openError, '');
  }

  await test('重复账单过滤：在「过滤账单」下方，只有勾选框没有按钮，默认不勾选；勾选随【保存】提交', async () => {
    await openDuplicateToggleMapping();
    assert.deepEqual(await js(`(()=>{const rows=[...cfg.overlay.querySelectorAll('tbody tr')];const index=rows.indexOf(cfg.row('${DUPLICATE_FIELD}'));
      return {previous:rows[index-1].dataset.templateField,label:cfg.row('${DUPLICATE_FIELD}').cells[0].textContent.trim(),
        checked:cfg.toggle('${DUPLICATE_FIELD}').checked,buttons:cfg.row('${DUPLICATE_FIELD}').querySelectorAll('button').length};})()`),
      { previous: PREPROCESS_FIELD, label: DUPLICATE_FIELD, checked: false, buttons: 0 });
    await js(`cfg.setToggle('${DUPLICATE_FIELD}',true);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedDup()'), ['是']);
    await openDuplicateToggleMapping([{ templateField: DUPLICATE_FIELD, mappedField: '是', mappedFields: [] }]);
    assert.equal(await js(`cfg.toggle('${DUPLICATE_FIELD}').checked`), true);
    await js(`cfg.setToggle('${DUPLICATE_FIELD}',false);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedDup()'), ['']);
  });

  // v3.2.21 映射关系管理：「原始账单预处理」标题行的「启用」列（暗绿、竖线贯穿到最后一个勾选行、勾选框居中）、
  //   拆分合并分组排序、勾选行固定行高、模板字段列加宽后 Windows 字体下英文字段名不换行。
  const ENABLE_TOGGLE_FIELDS = [PREPROCESS_FIELD, DUPLICATE_FIELD, '按字段区分发生额', ...FILTER_GROUP_FIELDS];
  async function openEnableColumnMapping(mappings = [], layoutOptions = null, platform = '') {
    await openToggleMapping([], layoutOptions);
    const openError = await js(`(()=>{try{cfg.handle.close({status:'cancelled',reason:'cancel'});
      ${platform ? `document.body.dataset.platform=${JSON.stringify(platform)};` : ''}
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Transaction Description','By Order Of/Beneficiary','Remark',
          '${PREPROCESS_FIELD}','${DUPLICATE_FIELD}',...${JSON.stringify(ADVANCED_FIELDS)},...${JSON.stringify(FILTER_GROUP_FIELDS)}],
        preprocessFields:['${PREPROCESS_FIELD}','${DUPLICATE_FIELD}'],advancedMappingFields:${JSON.stringify(ADVANCED_FIELDS)},billSplitGroupFields:${JSON.stringify(FILTER_GROUP_FIELDS)},
        mappings:${JSON.stringify(mappings)},billSplitMeta:{signedAmountSourceField:'',rowFilterRules:[]}})).handle;
      cfg.overlay=cfg.top();
      return '';}catch(error){return String(error&&error.stack||error);}})()`);
    assert.equal(openError, '');
  }
  // 各勾选行高度（勾选前后不变）与「启用」列几何；v3.2.22 起列两侧没有竖线（首列单元格无 ::after 边框）
  const ENABLE_GEOMETRY_JS = `(() => {
    const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2,center=item=>(item.left+item.right)/2;
    const near=(a,b,tolerance=1)=>Math.abs(a-b)<=tolerance;
    const head=cfg.overlay.querySelector('.mapping-enable-head'),headRect=rect(head),headStyle=getComputedStyle(head);
    const sectionTitle=head.parentElement.querySelector('strong'),titleStyle=getComputedStyle(sectionTitle);
    const spanRows=[...cfg.overlay.querySelectorAll('tbody tr.mapping-enable-span')];
    const noLine=row=>{const style=getComputedStyle(row.cells[0],'::after');
      return ['none','normal'].includes(style.content)||(parseFloat(style.borderLeftWidth)===0&&parseFloat(style.borderRightWidth)===0);};
    const preprocessButton=rect(cfg.toggleBtn('${PREPROCESS_FIELD}'));
    const lastRow=cfg.row(${JSON.stringify(FILTER_GROUP_FIELDS[2])});
    const toggles=${JSON.stringify(ENABLE_TOGGLE_FIELDS)}.map(field=>({field,box:rect(cfg.toggle(field)),row:rect(cfg.row(field))}));
    return {
      head: head.textContent, headFontSize: headStyle.fontSize===titleStyle.fontSize, headColor: headStyle.color,
      headSameLine: near(middle(headRect),middle(rect(sectionTitle)),2),
      headRightAtRuleButton: near(headRect.right,preprocessButton.left),
      spanFirst: spanRows[0]===head.closest('tr'), spanLast: spanRows[spanRows.length-1]===lastRow,
      noLines: spanRows.every(noLine),
      togglesCentered: toggles.filter(item=>!(near(center(item.box),center(headRect))&&near(middle(item.box),middle(item.row)))).map(item=>item.field),
      labelsClearOfColumn: toggles.every(item=>rect(cfg.row(item.field).querySelector('.mapping-toggle-text')).right<headRect.left),
      rowHeights: [...new Set(toggles.map(item=>Math.round(item.row.height)))]
    };
  })()`;

  for (const theme of ['light', 'dark']) await test(`映射关系管理「启用」列（${theme}）：暗绿列头对齐【规则设置】左侧，列两侧无竖线，勾选框居中（至「复用模块字段的映射关系」），勾选前后行高不变`, async () => {
    await openEnableColumnMapping([], { width: 1440, height: 1100, theme, zoom: 1 });
    await layout.settle();
    // 拆分合并分组自上而下：拆分/合并、根据字段值过滤账单、复用模块
    assert.deepEqual(await js(`(()=>{const rows=[...cfg.overlay.querySelectorAll('tbody tr')];const index=rows.findIndex(row=>row.textContent.trim()==='账单拆分合并设置');
      return rows.slice(index+1).map(row=>row.cells[0].textContent.trim());})()`), ['拆分/合并明细账单', ROW_FILTER_FIELD, '复用模块字段的映射关系']);
    const heightsBefore = await js(`${JSON.stringify(ENABLE_TOGGLE_FIELDS)}.map(field=>Math.round(cfg.row(field).getBoundingClientRect().height))`);
    // 勾选「过滤账单」显示【规则设置】，量取列头对齐；其余勾选行逐个切换，行高不变
    await js(`cfg.setToggle('${PREPROCESS_FIELD}',true);cfg.setToggle('${DUPLICATE_FIELD}',true);cfg.setToggle('按字段区分发生额',true);
      cfg.setToggle('复用模块字段的映射关系',false);void 0;`);
    await layout.settle();
    const heightsAfter = await js(`${JSON.stringify(ENABLE_TOGGLE_FIELDS)}.map(field=>Math.round(cfg.row(field).getBoundingClientRect().height))`);
    assert.deepEqual(heightsAfter, heightsBefore);
    const geometry = await js(ENABLE_GEOMETRY_JS);
    assert.deepEqual(geometry, { head: '启用', headFontSize: true, headColor: theme === 'light' ? 'rgb(0, 100, 0)' : 'rgb(127, 207, 151)',
      headSameLine: true, headRightAtRuleButton: true, spanFirst: true, spanLast: true, noLines: true,
      togglesCentered: [], labelsClearOfColumn: true, rowHeights: [heightsBefore[0]] });
    // 点击居中的勾选框照常切换并随【保存】提交
    await js(`cfg.toggle('${DUPLICATE_FIELD}').click();cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>Object.fromEntries(call.args[0].mappings
      .filter(m=>${JSON.stringify(ENABLE_TOGGLE_FIELDS)}.includes(m.templateField)).map(m=>[m.templateField,m.mappedField])))`),
      [{ [PREPROCESS_FIELD]: '是', [DUPLICATE_FIELD]: '', '按字段区分发生额': '是', '是否拆分/合并明细账单': '', [ROW_FILTER_FIELD]: '', '复用模块字段的映射关系': '否' }]);
    await openEnableColumnMapping([], { width: 1440, height: 1100, theme, zoom: 1 });
    await js(`cfg.setToggle('${PREPROCESS_FIELD}',true);void 0;`);
    await layout.settle();
    await layout.evidence(`mapping-dialog-enable-column-${theme}`, { geometry });
    await js(`cfg.overlay.querySelector('.mapping-wrapper').scrollTop=1e6;void 0;`); await layout.settle();
    await layout.evidence(`mapping-dialog-enable-column-${theme}-bottom`, { geometry });
  });

  await test('映射关系管理：Windows 字体（英文 Courier New）下「Transaction Description」「By Order Of/Beneficiary」不换行，弹窗加宽到 800px', async () => {
    await openEnableColumnMapping([], { width: 1440, height: 1100, theme: 'light', zoom: 1 }, 'win32');
    await layout.settle();
    const geometry = await js(`(()=>{const lines=field=>{const cell=cfg.row(field).cells[0],range=document.createRange();range.selectNodeContents(cell);
        return new Set([...range.getClientRects()].filter(item=>item.width>0).map(item=>Math.round(item.top))).size;};
      const card=cfg.overlay.querySelector('.mapping-card'),wrapper=card.querySelector('.mapping-wrapper');
      return {font:getComputedStyle(cfg.row('Transaction Description').cells[0]).fontFamily.split(',')[0].replace(/"/g,'').trim(),
        card:Math.round(card.getBoundingClientRect().width),fieldColumn:Math.round(cfg.row('Transaction Description').cells[0].getBoundingClientRect().width),
        lines:['Transaction Description','By Order Of/Beneficiary'].map(lines),noHorizontalOverflow:wrapper.scrollWidth<=wrapper.clientWidth};})()`);
    assert.deepEqual(geometry, { font: 'Courier New', card: 800, fieldColumn: 240, lines: [1, 1], noHorizontalOverflow: true });
    await js(`cfg.setToggle('${PREPROCESS_FIELD}',true);void 0;`);
    await layout.settle();
    const enable = await js(ENABLE_GEOMETRY_JS);
    assert.deepEqual({ headRightAtRuleButton: enable.headRightAtRuleButton, togglesCentered: enable.togglesCentered, labelsClearOfColumn: enable.labelsClearOfColumn },
      { headRightAtRuleButton: true, togglesCentered: [], labelsClearOfColumn: true });
    await layout.evidence('mapping-dialog-enable-column-win32-font', { geometry, enable });
    await js(`cfg.overlay.querySelector('.mapping-wrapper').scrollTop=1e6;void 0;`); await layout.settle();
    await layout.evidence('mapping-dialog-enable-column-win32-font-bottom', { geometry, enable });
  });

  // v3.2.21 原始账单预处理「跨 Sheet 回填」：「重复账单过滤」下方的勾选框 +【规则设置】；待回填行条件复用过滤规则设置弹窗（子弹窗）；
  //   规则【保存】只暂存，随映射【保存】提交；校验与主进程 validateCrossSheetBackfillRule 同口径。
  const BACKFILL_FIELD = '跨 Sheet 回填';
  async function openBackfillMapping(mappings = [], rule = null, layoutOptions = null) {
    await openToggleMapping(mappings, layoutOptions);
    const openError = await js(`(()=>{try{cfg.handle.close({status:'cancelled',reason:'cancel'});
      cfg.tpl={...cfg.tpl,crossSheetBackfillRule:${JSON.stringify(rule)}};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Remark','${PREPROCESS_FIELD}','${DUPLICATE_FIELD}','${BACKFILL_FIELD}',...${JSON.stringify(ADVANCED_FIELDS)},...${JSON.stringify(FILTER_GROUP_FIELDS)}],
        preprocessFields:['${PREPROCESS_FIELD}','${DUPLICATE_FIELD}','${BACKFILL_FIELD}'],advancedMappingFields:${JSON.stringify(ADVANCED_FIELDS)},billSplitGroupFields:${JSON.stringify(FILTER_GROUP_FIELDS)},
        mappings:${JSON.stringify(mappings)},billSplitMeta:{signedAmountSourceField:'',rowFilterRules:[]}})).handle;
      cfg.overlay=cfg.top();
      cfg.openBackfill=()=>{cfg.toggleBtn('${BACKFILL_FIELD}').click();cfg.backfill=cfg.top();};
      cfg.bf=selector=>cfg.backfill.querySelector(selector);
      cfg.fire=control=>control.dispatchEvent(new Event(control.tagName==='INPUT'?'input':'change',{bubbles:true}));
      cfg.setBf=(field,value)=>{const control=cfg.bf('[data-field='+field+']');control.value=value;cfg.fire(control);};
      cfg.bfRow=index=>cfg.backfill.querySelectorAll('[data-role=backfill-fields] .scenario-config-multi-row')[index];
      cfg.bfRows=()=>[...cfg.backfill.querySelectorAll('[data-role=backfill-fields] .scenario-config-multi-row')]
        .map(row=>[row.querySelector('select').value,row.querySelector('input').value]);
      cfg.setBfRow=(index,key,value)=>{const control=cfg.bfRow(index).querySelector('[data-backfill-field='+key+']');control.value=value;cfg.fire(control);};
      cfg.bfState=()=>({sheet:cfg.bf('[data-field=sourceSheetName]').value,summary:cfg.bf('[data-role=condition-summary]').textContent,
        matchMode:cfg.bf('[data-field=matchMode]').value,matchField:cfg.bf('[data-field=matchField]').value,
        sourceMatchField:cfg.bf('[data-field=sourceMatchField]').value,dateOrder:cfg.bf('[data-field=sourceDateOrder]').value,rows:cfg.bfRows()});
      cfg.openConditions=()=>{cfg.bf('[data-action=edit-conditions]').click();cfg.filter=cfg.top();};
      cfg.cond=(g,c)=>cfg.filter.querySelectorAll('.scenario-config-billtype-group')[g].querySelectorAll('.scenario-config-multi-row')[c];
      cfg.setCond=(g,c,key,value)=>{const control=cfg.cond(g,c).querySelector('[data-multi-field='+key+']');control.value=value;cfg.fire(control);};
      cfg.savedBackfill=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>({rule:call.args[0].crossSheetBackfillRule,
        toggle:call.args[0].mappings.find(m=>m.templateField==='${BACKFILL_FIELD}').mappedField}));
      return '';}catch(error){return String(error&&error.stack||error);}})()`);
    assert.equal(openError, '');
  }
  const BACKFILL_MAIN_MAPPINGS = [
    { templateField: 'Credit Amount', mappedField: '金额', mappedFields: [] },
    { templateField: 'Currency', mappedField: '币种', mappedFields: [] }
  ];
  const BACKFILL_RULE = {
    sourceSheetName: 'USD',
    rowRules: [{ seq: 1, conditions: [{ field: '交易日期', op: '空值', value: '' }] }],
    matchMode: 'amount',
    matchField: '附言',
    sourceMatchField: 'Credit Amount',
    sourceDateOrder: 'MDY',
    backfillFields: [{ targetField: '交易日期', sourceField: 'ValueDate' }, { targetField: '对手户名', sourceField: 'Channel' }]
  };

  await test('跨 Sheet 回填：在「重复账单过滤」下方，勾选后显示【规则设置】；规则弹窗校验与主进程同口径，待回填行条件复用过滤规则编辑器，【保存】暂存随映射提交', async () => {
    await openBackfillMapping(BACKFILL_MAIN_MAPPINGS);
    assert.deepEqual(await js(`(()=>{const rows=[...cfg.overlay.querySelectorAll('tbody tr')];const index=rows.indexOf(cfg.row('${BACKFILL_FIELD}'));
      return {previous:rows[index-1].dataset.templateField,next:rows[index+1].textContent.trim(),label:cfg.row('${BACKFILL_FIELD}').cells[0].textContent.trim(),
        checked:cfg.toggle('${BACKFILL_FIELD}').checked,button:cfg.toggleBtn('${BACKFILL_FIELD}').textContent.trim(),hidden:cfg.toggleBtn('${BACKFILL_FIELD}').hidden};})()`),
      { previous: DUPLICATE_FIELD, next: '个性化映射设置', label: BACKFILL_FIELD, checked: false, button: '规则设置', hidden: true });
    await js(`cfg.setToggle('${BACKFILL_FIELD}',true);`);
    assert.equal(await js(`cfg.toggleBtn('${BACKFILL_FIELD}').hidden`), false);
    await js('cfg.openBackfill();');
    assert.deepEqual(await js(`({title:cfg.bf('.dialog-title').childNodes[0].textContent,tips:cfg.bf('.dialog-title .title-tips .title-tips-mark')!==null,
      labels:[...cfg.backfill.querySelectorAll('.scenario-config-label')].map(item=>item.firstChild.textContent.trim()),
      matchModes:[...cfg.bf('[data-field=matchMode]').options].map(option=>option.textContent),
      dateOrders:[...cfg.bf('[data-field=sourceDateOrder]').options].map(option=>option.textContent),
      matchFields:[...cfg.bf('[data-field=matchField]').options].map(option=>option.textContent),
      actions:[...cfg.backfill.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim())})`), {
      title: BACKFILL_FIELD,
      tips: true,
      labels: ['来源 Sheet', '待回填行条件', '配对方式', '本表配对字段', '来源配对字段', '来源日期格式', '回填字段'],
      matchModes: ['按金额', '按原值'],
      dateOrders: ['自动', '日在前（dd/mm/yyyy）', '月在前（mm/dd/yyyy）'],
      matchFields: ['（请选择）', '交易日期', '金额', '币种', '附言', '对手户名'],
      actions: ['保存', '取消']
    });
    assert.deepEqual(await js('cfg.bfState()'), { sheet: '', summary: '未设置', matchMode: 'amount',
      matchField: '', sourceMatchField: '', dateOrder: 'auto', rows: [['', '']] });
    await js(`cfg.setBf('matchMode','exact');`);
    // 说明收进标签旁的 Tips，两种配对方式一次写全，不随选择变化
    assert.deepEqual(await js(`[...cfg.backfill.querySelectorAll('.title-tips[data-floating-tips]')].map(tips=>[tips.previousSibling.textContent.trim(),tips.dataset.floatingTips])`), CROSS_SHEET_TIPS);
    await js(`cfg.setBf('matchMode','amount');cfg.bf('[data-action=save]').click();`); await tick();
    assert.deepEqual(await js(`cfg.top().querySelector('.alert-message').innerHTML.split('<br>').map(line=>line.trim())`), [
      '跨 Sheet 回填：请填写来源 Sheet 名',
      '跨 Sheet 回填：请至少设置一条待回填行条件',
      '跨 Sheet 回填：请选择本表配对字段',
      '跨 Sheet 回填：请填写来源配对字段',
      '跨 Sheet 回填：请至少设置一个回填字段'
    ]);
    await js(`cfg.top().querySelector('button').click();`); await tick();

    // 待回填行条件：子弹窗为过滤规则编辑器，标题与提示为本功能；不设置条件时提示本功能的文案
    await js('cfg.openConditions();');
    assert.deepEqual(await js(`({title:cfg.filter.querySelector('.dialog-title').textContent,label:cfg.filter.querySelector('.scenario-config-label').childNodes[0].textContent.trim(),
      add:cfg.filter.querySelector('[data-action=add-rule]').textContent})`), { title: '待回填行条件', label: '待回填行条件', add: '+ 新增条件规则' });
    await js(`cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /跨 Sheet 回填：请至少设置一条待回填行条件/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.setCond(0,0,'field','交易日期');cfg.setCond(0,0,'op','空值');cfg.filter.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.backfill'), true);
    assert.equal(await js(`cfg.bf('[data-role=condition-summary]').textContent`), '交易日期 空值');

    // 回填目标不能是发生额 / 币种所用的源列，也不能重复
    await js(`cfg.setBf('sourceSheetName','   ');cfg.bf('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /跨 Sheet 回填：请填写来源 Sheet 名/, '全为空白视为未填写');
    await js(`cfg.top().querySelector('button').click();`); await tick();
    // Sheet 名按原文保存（工作簿可同时有「USD」与「USD 」两张表，与主进程同口径）
    await js(`cfg.setBf('sourceSheetName','USD ');cfg.setBf('matchField','附言');cfg.setBf('sourceMatchField','Credit Amount');cfg.setBf('sourceDateOrder','MDY');
      cfg.setBfRow(0,'targetField','交易日期');cfg.setBfRow(0,'sourceField','ValueDate');cfg.bf('[data-action=add-field]').click();
      cfg.setBfRow(1,'targetField','金额');cfg.setBfRow(1,'sourceField','Channel');cfg.bf('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /跨 Sheet 回填：「金额」用于发生额、余额、币种或账户映射，不能作为回填字段/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.setBfRow(1,'targetField','交易日期');cfg.bf('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /跨 Sheet 回填：本表字段「交易日期」重复设置/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    // MerchantId 所用的源列同样不能回填（按保存时映射表的当前选择判断）
    await js(`(()=>{const select=cfg.sel('MerchantId');select.value='对手户名';select.dispatchEvent(new Event('change',{bubbles:true}));
      cfg.setBfRow(1,'targetField','对手户名');cfg.bf('[data-action=save]').click();})()`); await tick();
    assert.match(await js('cfg.top().textContent'), /跨 Sheet 回填：「对手户名」用于发生额、余额、币种或账户映射，不能作为回填字段/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`(()=>{const select=cfg.sel('MerchantId');select.value='';select.dispatchEvent(new Event('change',{bubbles:true}));
      cfg.setBfRow(1,'targetField','交易日期');})()`);
    // v3.2.27：明细+余额账单的「Balance（余额校验）」所选的列也是余额源列，同样不能回填（它不是映射行，另行取值）
    await js(`(()=>{const dialog=cfg.sel('MerchantId').closest('.modal-card');cfg.typeBox=dialog.querySelector('[data-role="is-child"]');
      cfg.typeSelect=dialog.querySelector('[data-role="template-type"]');cfg.checkSelect=dialog.querySelector('[data-role="balance-check-select"]');
      cfg.setType=(checked,type)=>{cfg.typeBox.checked=checked;cfg.typeBox.dispatchEvent(new Event('change'));
        cfg.typeSelect.value=type;cfg.typeSelect.dispatchEvent(new Event('change'));};
      cfg.setType(true,'detail-balance');cfg.checkSelect.value='对手户名';
      cfg.setBfRow(1,'targetField','对手户名');cfg.bf('[data-action=save]').click();})()`); await tick();
    assert.match(await js('cfg.top().textContent'), /跨 Sheet 回填：「对手户名」用于发生额、余额、币种或账户映射，不能作为回填字段/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    // 模板类型不是明细+余额账单时，该行不显示、所选的列不算
    await js(`cfg.setType(true,'detail');cfg.bf('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.backfill'), false, '改回明细账单后该列可以回填，回填设置保存成功');
    await js(`(()=>{cfg.checkSelect.value='';cfg.setType(false,'detail');
      cfg.overlayOfMapping=cfg.sel('MerchantId').closest('.modal-overlay');})()`);
    await js(`cfg.sel('MerchantId').closest('.modal-card').querySelector('.cross-sheet-backfill-btn').click();cfg.backfill=cfg.top();void 0;`); await tick();
    await js(`cfg.setBfRow(1,'targetField','交易日期');`);
    // 删除 / 新增回填行；删到最后一行保留空白行
    await js(`cfg.bf('[data-action=add-field]').click();cfg.bfRow(2).querySelector('[data-backfill-action=remove]').click();void 0;`);
    assert.deepEqual(await js('cfg.bfRows()'), [['交易日期', 'ValueDate'], ['交易日期', 'Channel']]);
    await js(`cfg.setBfRow(1,'targetField','对手户名');cfg.bf('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedBackfill()'), [{ rule: { ...BACKFILL_RULE, sourceSheetName: 'USD ' }, toggle: '是' }]);
  });

  await test('跨 Sheet 回填：回显已保存的规则，字段已不在模板表头时显示「（已删除）」；【取消】与【返回】不提交，未勾选时保留草稿', async () => {
    const staleRule = { ...BACKFILL_RULE, matchField: '旧描述', backfillFields: [{ targetField: '旧日期', sourceField: 'ValueDate' }] };
    await openBackfillMapping([...BACKFILL_MAIN_MAPPINGS, { templateField: BACKFILL_FIELD, mappedField: '是', mappedFields: [] }], staleRule);
    assert.equal(await js(`cfg.toggle('${BACKFILL_FIELD}').checked`), true);
    await js('cfg.openBackfill();');
    assert.deepEqual(await js(`({state:cfg.bfState(),matchStale:cfg.bf('[data-field=matchField]').classList.contains('is-stale'),
      matchLabel:cfg.bf('[data-field=matchField] option:checked').textContent,rowStale:cfg.bfRow(0).querySelector('select').classList.contains('is-stale'),
      rowLabel:cfg.bfRow(0).querySelector('select option:checked').textContent})`), {
      state: { sheet: 'USD', summary: '交易日期 空值', matchMode: 'amount',
        matchField: '旧描述', sourceMatchField: 'Credit Amount', dateOrder: 'MDY', rows: [['旧日期', 'ValueDate']] },
      matchStale: true, matchLabel: '旧描述（已删除）', rowStale: true, rowLabel: '旧日期（已删除）'
    });
    // 【取消】不改暂存；回填行与条件编辑都只作用于本次打开的草稿
    await js(`cfg.setBf('sourceSheetName','EUR');cfg.bf('[data-action=cancel]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    await js('cfg.openBackfill();');
    assert.equal(await js(`cfg.bf('[data-field=sourceSheetName]').value`), 'USD');
    await js(`cfg.bf('.icon-close').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="back"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    // 未勾选：照常提交已存规则（保留草稿，不生效）；从未设置时提交 {}
    await openBackfillMapping(BACKFILL_MAIN_MAPPINGS, BACKFILL_RULE);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedBackfill()'), [{ rule: BACKFILL_RULE, toggle: '' }]);
    await openBackfillMapping(BACKFILL_MAIN_MAPPINGS);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedBackfill()'), [{ rule: {}, toggle: '' }]);
  });

  for (const theme of ['light', 'dark']) await test(`跨 Sheet 回填规则设置布局（${theme}）：各行控件同一行、不超出弹窗，条件摘要可见`, async () => {
    await openBackfillMapping([...BACKFILL_MAIN_MAPPINGS, { templateField: BACKFILL_FIELD, mappedField: '是', mappedFields: [] }],
      BACKFILL_RULE, { width: 1440, height: 900, theme, zoom: 1 });
    await layout.settle();
    await layout.evidence(`mapping-dialog-cross-sheet-backfill-${theme}`, {});
    await js('cfg.openBackfill();'); await js('new Promise(resolve=>setTimeout(resolve,400))'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
      const card=cfg.backfill.querySelector('.modal-card'),body=card.querySelector('.scenario-config-body');
      const lines=[...card.querySelectorAll('.scenario-config-row:not(.scenario-config-row-multi)')].map(row=>[...row.children].map(rect))
        .concat([...card.querySelectorAll('[data-role=backfill-fields] .scenario-config-multi-row')].map(row=>[...row.children].map(rect)));
      const summary=card.querySelector('[data-role=condition-summary]'),dateOrder=card.querySelector('[data-field=sourceDateOrder]');
      const probe=document.createElement('span');probe.style.cssText='position:absolute;visibility:hidden;white-space:nowrap;font:'+getComputedStyle(dateOrder).font;
      probe.textContent='日在前（dd/mm/yyyy）';document.body.appendChild(probe);const textWidth=probe.getBoundingClientRect().width;probe.remove();
      const style=getComputedStyle(dateOrder),contentWidth=rect(dateOrder).width-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
      return {visible:rect(card).width>=600&&lines.flat().every(item=>item.width>0&&item.height>0)&&getComputedStyle(cfg.backfill).opacity==='1',
        rowsOneLine:lines.every(items=>items.every(item=>Math.abs(middle(item)-middle(items[0]))<=2)),
        summaryVisible:rect(summary).width>=80&&summary.textContent==='交易日期 空值',
        dateOrderTextFits:textWidth<=contentWidth,
        controlsAligned:(lefts=>Math.max(...lefts)-Math.min(...lefts)<=1)([...card.querySelectorAll('.scenario-config-row:not(.scenario-config-row-multi)')].map(row=>rect(row.children[1]).left)),
        insideCard:lines.flat().every(item=>item.left>=rect(card).left&&item.right<=rect(card).right),
        noHorizontalOverflow:body.scrollWidth<=body.clientWidth};})()`);
    assert.deepEqual(geometry, { visible: true, rowsOneLine: true, summaryVisible: true, dateOrderTextFits: true, controlsAligned: true, insideCard: true, noHorizontalOverflow: true });
    await tipsCheck.checkLabelTips('cfg.backfill', CROSS_SHEET_TIPS, { evidence: `cross-sheet-backfill-${theme}` });
  });

  // v3.2.19 映射字段「逻辑取值」：位于「需要拼接字段」上方，选中后显示【设置】；候补字段弹窗参考月度 pending「对账字段」。
  async function openLogicValueDialog() {
    await js(`cfg.sel('Remark').value='逻辑取值';cfg.sel('Remark').dispatchEvent(new Event('change'));
      cfg.row('Remark').querySelector('.mapping-logic-value-btn').click();cfg.logic=cfg.top();
      cfg.logicRows=()=>[...cfg.logic.querySelectorAll('.logic-value-row')].map(row=>[row.querySelector('.logic-value-serial').textContent,
        row.querySelector('select').value,row.querySelector('.logic-value-row-btn').textContent.trim()]);
      cfg.setLogic=(index,value)=>{const select=cfg.logic.querySelectorAll('.logic-value-select')[index];select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));};
      void 0;`);
  }

  await test('逻辑取值：选项在「需要拼接字段」上方，选中显示【设置】；弹窗默认两个下拉框，首行新增、其余删除，序号即优先级；【保存】暂存随映射提交', async () => {
    await openToggleMapping();
    const options = await js(`[...cfg.sel('Remark').options].map(option=>option.value)`);
    assert.equal(options.indexOf('逻辑取值') + 1, options.indexOf('需要拼接字段'));
    assert.equal(await js(`[...cfg.sel('Balance').options].some(option=>option.value==='逻辑取值')`), false);
    assert.equal(await js(`[...cfg.sel('Currency').options].some(option=>option.value==='逻辑取值')`), false);
    assert.equal(await js(`cfg.row('Remark').querySelector('.mapping-logic-value-btn').hidden`), true);
    await openLogicValueDialog();
    assert.deepEqual(await js(`({title:cfg.logic.querySelector('.dialog-title').textContent,label:cfg.logic.querySelector('.logic-value-label').childNodes[0].textContent,
      tips:cfg.logic.querySelector('.logic-value-label .title-tips.title-tips-inline .title-tips-mark')!==null,
      actions:[...cfg.logic.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim())})`),
      { title: '逻辑取值', label: '候补字段取值', tips: true, actions: ['保存', '取消'] });
    assert.deepEqual(await js('cfg.logicRows()'), [['1.', '', '新增'], ['2.', '', '删除']]);
    // 校验：少于 2 个、重复
    await js(`cfg.setLogic(0,'对手户名');cfg.logic.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /请至少选择 2 个候补字段/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.setLogic(1,'对手户名');cfg.logic.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /候补字段不能重复：对手户名/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    // 新增在末尾追加，删除后序号重排
    await js(`cfg.logic.querySelector('.logic-value-row-btn[data-role=add]').click();cfg.setLogic(1,'附言');cfg.setLogic(2,'金额');void 0;`);
    assert.deepEqual(await js('cfg.logicRows()'), [['1.', '对手户名', '新增'], ['2.', '附言', '删除'], ['3.', '金额', '删除']]);
    await js(`cfg.logic.querySelectorAll('.logic-value-row-btn')[2].click();`);
    assert.deepEqual(await js('cfg.logicRows()'), [['1.', '对手户名', '新增'], ['2.', '附言', '删除']]);
    await js(`cfg.logic.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.equal(await js(`cfg.row('Remark').querySelector('.mapping-logic-value-preview').textContent`), '1. 对手户名 → 2. 附言');
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.find(m=>m.templateField==='Remark'))
      .map(m=>[m.mappedField,m.mappedFields])`), [['逻辑取值', ['对手户名', '附言']]]);
  });

  // v3.2.21：逻辑取值候补可选特征值（存 `__FEATURE_FILTER__:<id>`，显示名称）
  await test('逻辑取值：候补下拉框分「源字段」「特征值」两组，特征值候补显示名称并随映射提交；特征值改名后预览跟着变，被候补引用时不能删除', async () => {
    const LOGIC_FEATURE = id => `\u0000__FEATURE_FILTER__:${id}`;
    await setup();
    await js(`cfg.featureMappings=[{templateField:'Reference',mappedField:'逻辑取值',mappedFields:[${JSON.stringify(LOGIC_FEATURE(1))},'附言']}];void 0;`);
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL, ORDER])}`);
    const preview = `cfg.overlay.querySelector('tr[data-template-field="Reference"] .mapping-logic-value-preview').textContent`;
    assert.equal(await js(preview), '1. 流水号（特征值） → 2. 附言');
    await js(`cfg.row('Reference').querySelector('.mapping-logic-value-btn').click();cfg.logic=cfg.top();
      cfg.setLogic=(index,value)=>{const select=cfg.logic.querySelectorAll('.logic-value-select')[index];select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));};void 0;`);
    assert.deepEqual(await js(`(()=>{const select=cfg.logic.querySelectorAll('.logic-value-select')[0];
      return {groups:[...select.querySelectorAll('optgroup')].map(group=>[group.label,[...group.children].map(option=>[option.value,option.textContent])]),
        values:[...cfg.logic.querySelectorAll('.logic-value-select')].map(item=>item.value),stale:select.classList.contains('is-stale')};})()`), {
      groups: [['源字段', [['交易日期', '交易日期'], ['附言', '附言']]], ['特征值', [[LOGIC_FEATURE(1), '流水号'], [LOGIC_FEATURE(2), '订单号']]]],
      values: [LOGIC_FEATURE(1), '附言'], stale: false });
    // 重复的特征值候补按名称提示
    await js(`cfg.setLogic(1,${JSON.stringify(LOGIC_FEATURE(1))});cfg.logic.querySelector('[data-action=save]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /候补字段不能重复：流水号（特征值）/);
    await js(`cfg.top().querySelector('button').click();`); await tick();
    await js(`cfg.setLogic(1,${JSON.stringify(LOGIC_FEATURE(2))});cfg.logic.querySelector('.logic-value-row-btn[data-role=add]').click();cfg.setLogic(2,'交易日期');
      cfg.logic.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js(preview), '1. 流水号（特征值） → 2. 订单号（特征值） → 3. 交易日期');
    // 特征值管理：被逻辑取值候补引用的特征值不能删除；改名后预览跟着变
    await js(`cfg.manage().click();cfg.pickFeature('2');cfg.ff().del.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /特征值「订单号」正被 Reference（逻辑取值） 使用，请先改选其他特征值后再删除/);
    await js('cfg.host.closeTop();');
    await js(`cfg.pickFeature('1');cfg.type(cfg.ff().name,'流水号A');cfg.ff().save.click();`); await tick();
    assert.equal(await js(preview), '1. 流水号A（特征值） → 2. 订单号（特征值） → 3. 交易日期');
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.find(m=>m.templateField==='Reference'))
      .map(m=>[m.mappedField,m.mappedFields])`), [['逻辑取值', [LOGIC_FEATURE(1), LOGIC_FEATURE(2), '交易日期']]]);
    assert.deepEqual(await js('cfg.errors'), []);
  });

  // v3.2.21：在【设置】中临时选中（未保存）的特征值候补，行切到其他映射值后不算引用、特征值可被删除；删除后去掉该候补，
  //   之后新建的特征值复用同一 id 时不会被当成原先的选择
  await test('逻辑取值：暂存的特征值候补在特征值被删除后去掉，复用同一 id 的新特征值不会被绑定', async () => {
    const LOGIC_FEATURE = id => `\u0000__FEATURE_FILTER__:${id}`;
    await setup();
    // 已保存的映射不引用特征值（真实后端只按已保存映射拦截删除）
    await js(`cfg.featureMappings=[{templateField:'Reference',mappedField:'逻辑取值',mappedFields:['附言','交易日期']}];void 0;`);
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL, ORDER])}`);
    const preview = `cfg.overlay.querySelector('tr[data-template-field="Reference"] .mapping-logic-value-preview').textContent`;
    await js(`cfg.row('Reference').querySelector('.mapping-logic-value-btn').click();cfg.logic=cfg.top();
      const select=cfg.logic.querySelectorAll('.logic-value-select')[0];select.value=${JSON.stringify(LOGIC_FEATURE(2))};select.dispatchEvent(new Event('change',{bubbles:true}));
      cfg.logic.querySelector('[data-action=save]').click();`); await tick();
    assert.equal(await js(preview), '1. 订单号（特征值） → 2. 交易日期');
    // 切到其他映射值：暂存保留但不算引用，可以删除「订单号」（id 2）
    await js(`cfg.pick('Reference','');cfg.manage().click();cfg.pickFeature('2');cfg.ff().del.click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /确定删除特征值「订单号」？/);
    await js(`cfg.top().querySelector('[data-action="confirm"]').click();`); await tick();
    assert.equal(await js(preview), '1. 交易日期');
    // 新建的特征值复用 id 2；切回逻辑取值后候补里没有它
    await js(`cfg.ff().add.click();cfg.ff().name.value='发票号';cfg.ff().source.value='附言';cfg.ff().separator.value='comma';cfg.type(cfg.ff().sample,'INV001');cfg.ff().save.click();`); await tick();
    assert.deepEqual(await js('cfg.featureSaves().map(payload=>payload.featureFilters.map(item=>[item.id||"",item.name]))'),
      [[['1', '流水号']], [['1', '流水号'], ['', '发票号']]]);
    await js(`cfg.pick('Reference','逻辑取值');`);
    assert.deepEqual(await js(`[${preview},JSON.parse(cfg.overlay.querySelector('tr[data-template-field="Reference"]').dataset.logicValueFields)]`),
      ['1. 交易日期', ['交易日期']]);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /Reference 选择了「逻辑取值」，请点击【设置】选择至少 2 个候补字段/);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
  });

  // v3.2.21：仍选着逻辑取值的行只刷新预览，不存在的特征值候补保留（显示「（已删除）」，由保存时校验要求重选），不被静默去掉
  await test('逻辑取值：仍选着逻辑取值的行在特征值改名后保留不存在的特征值候补并标为已删除', async () => {
    const LOGIC_FEATURE = id => `\u0000__FEATURE_FILTER__:${id}`;
    await setup();
    await js(`cfg.featureMappings=[{templateField:'Reference',mappedField:'逻辑取值',mappedFields:[${JSON.stringify(LOGIC_FEATURE(9))},'附言','交易日期']}];void 0;`);
    await openFeatureMapping(`,featureFilters:${JSON.stringify([SERIAL, ORDER])}`);
    const state = `[cfg.overlay.querySelector('tr[data-template-field="Reference"] .mapping-logic-value-preview').textContent,
      JSON.parse(cfg.overlay.querySelector('tr[data-template-field="Reference"]').dataset.logicValueFields)]`;
    const expected = ['（含已删除的特征值，请重新设置）1. 特征值（已删除） → 2. 附言 → 3. 交易日期', [LOGIC_FEATURE(9), '附言', '交易日期']];
    assert.deepEqual(await js(state), expected);
    assert.equal(await js(`cfg.overlay.querySelector('tr[data-template-field="Reference"] .mapping-logic-value-preview').classList.contains('is-stale')`), true);
    await js(`cfg.manage().click();cfg.pickFeature('1');cfg.type(cfg.ff().name,'流水号A');cfg.ff().save.click();`); await tick();
    assert.equal(await js('cfg.featureSaves().length'), 1);
    assert.deepEqual(await js(state), expected);
  });

  await test('逻辑取值：回显已存候补，已删除字段标红；【取消】不改暂存；未设置候补时【保存】映射被拦下', async () => {
    await openToggleMapping([{ templateField: 'Remark', mappedField: '逻辑取值', mappedFields: ['对手户名', '旧字段'] }]);
    assert.equal(await js(`cfg.row('Remark').querySelector('.mapping-logic-value-btn').hidden`), false);
    await js(`cfg.row('Remark').querySelector('.mapping-logic-value-btn').click();cfg.logic=cfg.top();void 0;`);
    assert.deepEqual(await js(`[...cfg.logic.querySelectorAll('.logic-value-select')].map(select=>[select.value,select.classList.contains('is-stale'),select.selectedOptions[0].textContent])`),
      [['对手户名', false, '对手户名'], ['旧字段', true, '旧字段（已删除）']]);
    await js(`const select=cfg.logic.querySelectorAll('.logic-value-select')[1];select.value='附言';select.dispatchEvent(new Event('change',{bubbles:true}));
      cfg.logic.querySelector('[data-action=cancel]').click();`); await tick();
    assert.equal(await js(`cfg.row('Remark').querySelector('.mapping-logic-value-preview').textContent`), '1. 对手户名 → 2. 旧字段');
    // 新选「逻辑取值」但未设置：保存被拦下
    await openToggleMapping();
    await js(`cfg.sel('Remark').value='逻辑取值';cfg.sel('Remark').dispatchEvent(new Event('change'));cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /Remark 选择了「逻辑取值」，请点击【设置】选择至少 2 个候补字段/);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);

    // 模板表头里真有一列叫「逻辑取值」（旧版本直接映射该列）：没有候补字段时按该列保存，不拦下
    await openToggleMapping([{ templateField: 'Remark', mappedField: '逻辑取值', mappedFields: [] }], null, ".concat(['逻辑取值'])");
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.filter(m=>m.templateField==='Remark')
      .map(m=>[m.mappedField,m.mappedFields]))`), [[['逻辑取值', []]]]);
    // 不支持逻辑取值的行（如 Currency、Balance）不列出同名的表头选项（选中后无法保存）；支持的行只有一个「逻辑取值」选项
    assert.deepEqual(await js(`({currency:[...cfg.sel('Currency').options].filter(o=>o.value==='逻辑取值').length,
      balance:[...cfg.sel('Balance').options].filter(o=>o.value==='逻辑取值').length,
      remark:[...cfg.sel('Remark').options].filter(o=>o.value==='逻辑取值').length})`), { currency: 0, balance: 0, remark: 1 });
    // 表头有同名列，但该行原本没有这样保存（新选「逻辑取值」）：仍须设置候补字段，不因表头同名放行
    await openToggleMapping([], null, ".concat(['逻辑取值'])");
    await js(`cfg.sel('Remark').value='逻辑取值';cfg.sel('Remark').dispatchEvent(new Event('change'));cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.match(await js('cfg.top().textContent'), /Remark 选择了「逻辑取值」，请点击【设置】选择至少 2 个候补字段/);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
  });

  await test('逻辑取值：开启拆分/合并互斥清空映射时同步隐藏【设置】与候补预览，关闭互斥后不能打开已清空行的【设置】', async () => {
    await openToggleMapping([{ templateField: 'Credit Amount', mappedField: '逻辑取值', mappedFields: ['对手户名', '附言'] }]);
    const editor = () => js(`({btn:cfg.row('Credit Amount').querySelector('.mapping-logic-value-btn').hidden,preview:cfg.row('Credit Amount').querySelector('.mapping-logic-value-preview').hidden,value:cfg.sel('Credit Amount').value})`);
    assert.deepEqual(await editor(), { btn: false, preview: false, value: '逻辑取值' });
    await js(`cfg.setToggle('是否拆分/合并明细账单',true);void 0;`); await tick();
    assert.deepEqual(await editor(), { btn: true, preview: true, value: '' }, '互斥清空后隐藏');
    await js(`cfg.setToggle('是否拆分/合并明细账单',false);void 0;`); await tick();
    assert.deepEqual(await editor(), { btn: true, preview: true, value: '' }, '解除互斥后仍按当前（已清空的）值隐藏');
  });

  for (const theme of ['light', 'dark']) await test(`逻辑取值布局（${theme}）：序号、下拉框与新增/删除同一行，Tips 可见，【保存】在【取消】左侧`, async () => {
    await openToggleMapping([{ templateField: 'Remark', mappedField: '逻辑取值', mappedFields: ['对手户名', '附言'] }], { width: 1440, height: 900, theme, zoom: 1 });
    await layout.settle();
    await layout.evidence(`mapping-dialog-logic-value-${theme}`, {});
    await js(`cfg.row('Remark').querySelector('.mapping-logic-value-btn').click();cfg.logic=cfg.top();void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,400))'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
      const card=cfg.logic.querySelector('.modal-card');const body=card.querySelector('.scenario-config-body');
      const rows=[...card.querySelectorAll('.logic-value-row')].map(row=>[...row.children].map(rect));
      const mark=card.querySelector('.title-tips-mark');const actions=[...card.querySelectorAll('.dialog-actions button')].map(rect);
      return {visible:rows.flat().every(item=>item.width>0&&item.height>0)&&rect(mark).width>=12&&getComputedStyle(cfg.logic).opacity==='1',
        rowsOneLine:rows.every(items=>items.every(item=>Math.abs(middle(item)-middle(items[0]))<=2)),
        saveLeftOfCancel:actions[0].right<=actions[1].left,
        insideCard:rows.flat().every(item=>item.left>=rect(card).left&&item.right<=rect(card).right),
        noHorizontalOverflow:body.scrollWidth<=body.clientWidth};})()`);
    assert.deepEqual(geometry, { visible: true, rowsOneLine: true, saveLeftOfCancel: true, insideCard: true, noHorizontalOverflow: true });
    await layout.evidence(`logic-value-dialog-${theme}`, { geometry });
  });

  // v3.2.19 重复账单提醒：按组列出文件、行号、账户号、账期，【确认】在右下、【取消】在其右侧。
  const REVIEW = {
    status: 'duplicate-review', contextId: 'review-1', reviewKind: 'file-import', totalGroups: 2, droppedRowCount: 2, truncated: false,
    groups: [
      { seq: 1, accountLabel: 'ACC1（USD）', billDate: '2026-11-01', rows: [{ fileName: 'a.xlsx', sourceRowNumber: 2, kept: true }, { fileName: 'a.xlsx', sourceRowNumber: 4, kept: false }] },
      { seq: 2, accountLabel: 'ACC1（USD）', billDate: '2026-11-02', rows: [{ fileName: 'a.xlsx', sourceRowNumber: 6, kept: true }, { fileName: 'b.xlsx', sourceRowNumber: 2, kept: false }] }
    ]
  };
  // 怎样算重复、【取消】的作用收进标题 Tips；组数、去除行数与【确认】的后果随数据变化且影响明细和余额，常驻页面
  const REVIEW_TIPS = '同一模板或同一渠道内，整行内容完全相同，且账户号、币种、账期也相同的明细行，算作一组重复。点击【取消】返回主页面，不生成账单。';
  async function openReview(review = REVIEW, layoutOptions = null) {
    await setup(layoutOptions);
    await js(`cfg.api.files.importFile=payload=>cfg.invoke('importFile',[payload],{status:'success',message:'明细账单可导出；已去除重复账单行 2 行'});
      cfg.api.files.completeBigAccountSelection=payload=>cfg.invoke('complete',[payload],{status:'success',message:'ok'});
      cfg.api.files.cancelBigAccountSelection=contextId=>cfg.invoke('cancelReview',[contextId],{status:'success'});
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createDuplicateRowsReviewDialog(${JSON.stringify(review)})).handle;cfg.review=cfg.top();void 0;`);
  }

  await test('重复账单提醒：按组列出文件、行号、账户号、账期与保留/去除；【确认】按导入通道续跑，【取消】清除待确认不生成', async () => {
    await openReview();
    // bodyHint：正文除摘要与表格外没有别的说明块（规则说明只在 Tips 里）
    assert.deepEqual(await titleTips('.duplicate-rows-review-body > :not(.duplicate-rows-review-summary):not(.table-wrapper)'), { title: '重复账单提醒', hidden: false, mark: 'Tips', bubble: REVIEW_TIPS, bodyHint: false });
    assert.deepEqual(await js(`({rows:[...cfg.review.querySelectorAll('tbody tr')].map(row=>[...row.cells].map(cell=>cell.textContent.trim())),
      actions:[...cfg.review.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim()),
      summary:cfg.review.querySelector('.duplicate-rows-review-summary').textContent})`), {
      rows: [
        ['#1', 'a.xlsx', '2', 'ACC1（USD）', '2026-11-01', '保留'], ['a.xlsx', '4', '去除'],
        ['#2', 'a.xlsx', '6', 'ACC1（USD）', '2026-11-02', '保留'], ['b.xlsx', '2', '去除']
      ],
      actions: ['确认', '取消'],
      summary: '共 2 组重复。点击【确认】后每组只保留第一行，其余 2 行不参与生成原始账单加工表与网银账单。'
    });
    await js(`cfg.review.querySelector('[data-action=confirm]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>['importFile','complete','cancelReview'].includes(call.name)).map(call=>[call.name,call.args[0]])`),
      [['importFile', { duplicateReviewContextId: 'review-1' }]]);
    assert.equal(await js(`!document.querySelector('.duplicate-rows-review-card')`), true);
    assert.equal(await js('cfg.applied'), 1);

    // 大账号选择后的复核走大账号完成通道
    await openReview({ ...REVIEW, reviewKind: 'big-account' });
    await js(`cfg.review.querySelector('[data-action=confirm]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>['importFile','complete'].includes(call.name)).map(call=>[call.name,call.args[0]])`),
      [['complete', { duplicateReviewContextId: 'review-1' }]]);

    // 【取消】与 × 一样：清除待确认，不生成；不改状态框与会话（上一批的导出与补录入口保持可用）
    for (const selector of ['[data-action=cancel]', '.icon-close']) {
      await openReview();
      await js(`cfg.review.querySelector('${selector}').click();`); await tick();
      assert.deepEqual(await js(`cfg.calls.filter(call=>['importFile','complete','cancelReview'].includes(call.name)).map(call=>[call.name,call.args[0]])`),
        [['cancelReview', 'review-1']], selector);
      assert.equal(await js('cfg.applied'), 0, selector);
      assert.equal(await js(`!document.querySelector('.duplicate-rows-review-card')`), true, selector);
      assert.deepEqual(await js('cfg.feedback'), [], selector);
    }
  });

  await test('重复账单提醒：【确认】提交中锁住关闭、取消、导航与替换，重复点击只续跑一次；结果只由原窗口续接', async () => {
    await openReview();
    await js(`cfg.write=cfg.defer();cfg.next.importFile=cfg.write;const confirm=cfg.review.querySelector('[data-action=confirm]');confirm.click();confirm.dispatchEvent(new Event('click'));`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='importFile').length`), 1);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    assert.equal(await js('cfg.host.closeTop().status'), 'blocked');
    await js(`cfg.review.querySelector('.icon-close').click();cfg.review.querySelector('[data-action=cancel]').click();`);
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='cancelReview').length`), 0);
    assert.equal(await js('cfg.handle.isTop()&&Boolean(document.querySelector(".duplicate-rows-review-card"))'), true);
    // 生成失败：错误替换在原窗口位置，关闭后不回到已提交的提醒
    await js(`cfg.write.resolve({status:'error',message:'重复账单与确认时不一致，请重新导入文件'});`); await tick();
    assert.equal(await js('cfg.applied'), 1);
    // 确认没有成功（可能未进入执行）：按 contextId 释放主进程中的待确认数据（已执行时为空操作）
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='cancelReview').map(call=>call.args[0])`), ['review-1']);
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.match(await js('cfg.top().textContent'), /重复账单与确认时不一致/);
    assert.equal(await js(`!document.querySelector('.duplicate-rows-review-card')`), true);

    // 提交前被强制结束（如卸载）：迟到的结果只接纳会话，不在新窗口上续接
    await openReview();
    await js(`cfg.write=cfg.defer();cfg.next.importFile=cfg.write;cfg.review.querySelector('[data-action=confirm]').click();cfg.handle.dispose();cfg.newHandle=cfg.other();
      cfg.write.resolve({status:'error',message:'迟到的错误'});`); await tick();
    assert.equal(await js('cfg.newHandle.isTop()'), true);
    assert.doesNotMatch(await js('cfg.top().textContent'), /迟到的错误/);
  });

  await test('重复账单提醒：【确认】未开始生成就被拒绝（配置已修改、源文件已变化、任务未能开始）时只提示原因，不按失败的导入处理', async () => {
    for (const rejected of [
      { status: 'error', message: '等待确认期间模板、渠道或账户映射已修改，请重新导入文件', errorCode: 'DUPLICATE_REVIEW_CONFIG_CHANGED', preservesSession: true },
      { status: 'error', message: '网银明细源文件在确认期间已变化，请重新选择', errorCode: 'BANK_STATEMENT_SOURCE_CHANGED_DURING_CONFIRMATION' },
      { status: 'failed', message: '文件 evidence 采集失败', code: 'ARCHIVE_INPUT_EVIDENCE_FAILED' }
    ]) {
      await openReview();
      await js(`cfg.next.importFile=${JSON.stringify(rejected)};cfg.review.querySelector('[data-action=confirm]').click();`); await tick();
      assert.equal(await js('cfg.applied'), 0, rejected.message);
      assert.match(await js('cfg.top().textContent'), new RegExp(rejected.message.slice(0, 8)), rejected.message);
      assert.equal(await js(`!document.querySelector('.duplicate-rows-review-card')`), true);
      assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='cancelReview').map(call=>call.args[0])`), ['review-1'], '释放待确认数据');
    }
    // IPC 本身抛错且主进程仍持有待确认数据（释放成功，任务在 prepare 前被拒绝）：没有开始生成，按未开始处理
    await openReview();
    await js(`cfg.write=cfg.defer();cfg.next.importFile=cfg.write;cfg.review.querySelector('[data-action=confirm]').click();cfg.write.reject(new Error('恢复保护中，暂不能开始任务'));`); await tick();
    assert.equal(await js('cfg.applied'), 0);
    assert.match(await js('cfg.top().textContent'), /恢复保护中/);
    // IPC 抛错但待确认数据已被执行阶段取走（释放不到，如生成后归档终态写入失败）：无法确认是否已生成，按普通导入失败处理
    await openReview();
    await js(`cfg.next.cancelReview={status:'not-active'};cfg.write=cfg.defer();cfg.next.importFile=cfg.write;cfg.review.querySelector('[data-action=confirm]').click();cfg.write.reject(new Error('File Task 终态意图未形成持久记录'));`); await tick();
    assert.equal(await js('cfg.applied'), 1, '按失败的导入更新状态（不保留上一批的导出与补录入口）');
    assert.match(await js('cfg.top().textContent'), /终态意图未形成持久记录.*无法确认本次是否已生成/);
    assert.equal(await js(`!document.querySelector('.duplicate-rows-review-card')`), true);
  });

  await test('重复账单提醒：超出显示上限时列出前面的行并说明总数，组内未列出的行另起一行标注，表格下方列出全部去除的行号', async () => {
    await openReview({ ...REVIEW, totalGroups: 3, totalRowCount: 6, droppedRowCount: 3, truncated: true,
      dropPlanLines: ['第 1 个文件 a.xlsx：第 4 行（1 行）', '第 2 个文件 b.xlsx：第 2-3 行（2 行）'],
      groups: [REVIEW.groups[0], { ...REVIEW.groups[1], rows: REVIEW.groups[1].rows.slice(0, 1), hiddenRowCount: 1 }] });
    assert.deepEqual(await js(`({truncated:cfg.review.querySelector('.duplicate-rows-review-truncated').textContent,
      hidden:[...cfg.review.querySelectorAll('tr.duplicate-rows-review-hidden td')].map(cell=>cell.textContent.trim()),
      dropPlan:[...cfg.review.querySelectorAll('.duplicate-rows-review-drop-plan > div')].map(line=>line.textContent.trim())})`), {
      truncated: '仅列出前 3 行，共 3 组 6 行；全部去除的行号见表格下方清单。',
      hidden: ['该组其余 1 行未列出', '去除'],
      dropPlan: ['全部去除的行号', '第 1 个文件 a.xlsx：第 4 行（1 行）', '第 2 个文件 b.xlsx：第 2-3 行（2 行）']
    });
    // 未截断时不显示清单
    await openReview();
    assert.equal(await js(`document.querySelector('.duplicate-rows-review-drop-plan')`), null);
  });

  await test('重复账单提醒：被导航或其他根弹窗关闭时释放主进程待确认数据；【取消】只释放一次，【确认】提交后不再释放', async () => {
    await openReview();
    assert.equal(await js('cfg.host.closeTop().status'), 'closed');
    await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='cancelReview').map(call=>call.args[0])`), ['review-1']);

    await openReview();
    await js(`cfg.newHandle=cfg.other();void 0;`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='cancelReview').map(call=>call.args[0])`), ['review-1'], '根弹窗替换时释放');

    await openReview();
    await js(`cfg.review.querySelector('[data-action=cancel]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='cancelReview').length`), 1, '【取消】只发一次');

    await openReview();
    await js(`cfg.review.querySelector('[data-action=confirm]').click();`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.deepEqual(await js(`cfg.calls.filter(call=>['importFile','cancelReview'].includes(call.name)).map(call=>call.name)`), ['importFile'], '【确认】提交后关闭不释放');
  });

  for (const theme of ['light', 'dark']) await test(`重复账单提醒布局（${theme}）：表格在卡片内可滚动，【确认】在右下、【取消】在其右侧`, async () => {
    const groups = Array.from({ length: 30 }, (_value, index) => ({ seq: index + 1, accountLabel: '6222000000000001（USD）', billDate: '2026-11-01',
      rows: [{ fileName: 'SCB-GB-11月.xlsx', sourceRowNumber: 2 + index, kept: true }, { fileName: 'SCB-GB-11月（副本）.xlsx', sourceRowNumber: 2 + index, kept: false }] }));
    await openReview({ ...REVIEW, groups, totalGroups: 30, droppedRowCount: 30 }, { width: 1440, height: 900, theme, zoom: 1 });
    await js('new Promise(resolve=>setTimeout(resolve,400))'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect();
      const card=cfg.review.querySelector('.modal-card');const wrapper=card.querySelector('.duplicate-rows-review-table-wrapper');
      const [confirm,cancel]=[...card.querySelectorAll('.dialog-actions button')].map(rect);
      return {visible:rect(card).width>0&&getComputedStyle(cfg.review).opacity==='1',
        cardInViewport:rect(card).bottom<=innerHeight&&rect(card).right<=innerWidth,
        tableScrolls:wrapper.scrollHeight>wrapper.clientHeight,
        confirmLeftOfCancel:confirm.right<=cancel.left,
        actionsBottomRight:cancel.right>=rect(card).right-48&&cancel.top>=rect(wrapper).bottom,
        noHorizontalOverflow:wrapper.scrollWidth<=wrapper.clientWidth};})()`);
    assert.deepEqual(geometry, { visible: true, cardInViewport: true, tableScrolls: true, confirmLeftOfCancel: true, actionsBottomRight: true, noHorizontalOverflow: true });
    await layout.evidence(`duplicate-rows-review-${theme}`, { geometry });
  });

  // 等弹窗动画结束、当前字体加载完再量
  const settleReview = async (font) => {
    if (font === 'windows') await layout.useWindowsFont();
    await js('new Promise(resolve=>setTimeout(resolve,400)).then(()=>document.fonts.ready).then(()=>void 0)'); await layout.settle();
  };
  for (const [name, width, height, zoom] of [['default', 1240, 860, 1], ['minimum', 1080, 760, 1], ['minimum-zoomed', 1080, 760, 1.5]]) {
    await test(`重复账单提醒布局（${name}）：超出显示上限时说明与清单和标题左对齐、右侧留边，表格与清单都能滚到最后一行，按钮始终完整可点`, async () => {
      const groups = Array.from({ length: 30 }, (_value, index) => ({ seq: index + 1, accountLabel: '6222000000000001（USD）', billDate: '2026-11-01',
        rows: [{ fileName: 'SCB-GB-11月.xlsx', sourceRowNumber: 2 + index, kept: true }, { fileName: 'SCB-GB-11月（副本）.xlsx', sourceRowNumber: 2 + index, kept: false }] }));
      const review = { ...REVIEW, groups, totalGroups: 1234, totalRowCount: 6912, droppedRowCount: 5678, truncated: true,
        dropPlanLines: Array.from({ length: 12 }, (_value, index) => `第 ${index + 1} 个文件 SCB-GB-11月（副本${index}）.xlsx：第 ${Array.from({ length: 40 }, (_v, row) => 2 + row * 3).join('、')} 行（40 行）`) };
      // 用真实滚轮滚：overflow 误写成 hidden 时脚本仍能改 scrollTop，用户却滚不动
      const wheelUntil = async (selector, done, message) => {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          if (await js(done)) return;
          await layout.wheel(selector);
          await js('new Promise(resolve=>setTimeout(resolve,40))');
        }
        assert.fail(message);
      };
      for (const font of ['default', 'windows']) {
        await openReview(review, { width, height, theme: 'light', zoom });
        await settleReview(font);
        await js(`cfg.rect=element=>element.getBoundingClientRect();cfg.card=cfg.review.querySelector('.modal-card');cfg.find=selector=>cfg.card.querySelector(selector);
          cfg.body=cfg.find('.duplicate-rows-review-body');cfg.table=cfg.find('.duplicate-rows-review-table-wrapper');cfg.plan=cfg.find('.duplicate-rows-review-drop-plan');
          cfg.within=(inner,outer)=>cfg.rect(inner).top>=cfg.rect(outer).top-1&&cfg.rect(inner).bottom<=cfg.rect(outer).bottom+1;
          cfg.buttonsUsable=()=>[...cfg.card.querySelectorAll('.dialog-actions button')].map(button=>{const box=cfg.rect(button),card=cfg.rect(cfg.card),x=(box.left+box.right)/2;
            return box.width>20&&box.height>20&&box.left>=card.left&&box.right<=card.right&&box.bottom<=card.bottom-8&&card.bottom<=innerHeight&&card.right<=innerWidth
              &&[box.top+3,box.bottom-3].every(y=>button.contains(document.elementFromPoint(x,y)));});void 0;`);
        const geometry = await js(`(()=>{const {rect,card,find,body,table,plan}=cfg;
          const text=element=>{const range=document.createRange();range.selectNodeContents(element);const boxes=[...range.getClientRects()].filter(box=>box.width>1);
            return {left:Math.min(...boxes.map(box=>box.left)),right:Math.max(...boxes.map(box=>box.right)),top:Math.min(...boxes.map(box=>box.top)),bottom:Math.max(...boxes.map(box=>box.bottom))};};
          const title=text(find('.dialog-title').firstChild).left,summary=find('.duplicate-rows-review-summary'),truncated=find('.duplicate-rows-review-truncated');
          return {misplaced:[summary,truncated,...plan.children].filter(element=>{const box=text(element);return Math.abs(box.left-title)>1||box.right>rect(card).right-24;}).map(element=>element.className||element.textContent.slice(0,8)),
            summaryClear:text(summary).top-rect(find('.dialog-header')).bottom>=8&&text(summary).bottom<=text(truncated).top,
            bodyOverflows:body.scrollHeight>body.clientHeight+1,tableUsable:Math.min(rect(table).bottom,rect(body).bottom)-rect(table).top>=100,
            tableFitsWidth:table.scrollWidth<=table.clientWidth,buttons:cfg.buttonsUsable()};})()`);
        await layout.evidence(`duplicate-rows-review-truncated-${name}-${font}`, { geometry });
        assert.deepEqual(geometry, { misplaced: [], summaryClear: true, bodyOverflows: zoom > 1, tableUsable: true, tableFitsWidth: true, buttons: [true, true] }, font);
        await wheelUntil('.duplicate-rows-review-summary', 'cfg.body.scrollTop+cfg.body.clientHeight>=cfg.body.scrollHeight-1', `${font}：正文滚不到底`);
        await wheelUntil('.duplicate-rows-review-table-wrapper', `cfg.within(cfg.table.querySelector('tbody tr:last-child'),cfg.table)`, `${font}：表格滚不到最后一行`);
        await wheelUntil('.duplicate-rows-review-drop-plan', 'cfg.within(cfg.plan.lastElementChild,cfg.plan)', `${font}：清单滚不到最后一行`);
        assert.deepEqual(await js('({planInBody:cfg.within(cfg.plan,cfg.body),buttons:cfg.buttonsUsable()})'), { planInBody: true, buttons: [true, true] }, `${font}：滚到底后`);
      }
    });
  }

  await test('重复账单提醒：真实悬停标题 Tips 时说明完整显示，最小窗口放大到 200% 也不被卡片裁切', async () => {
    const tipsCheck = require('../tips-check')({ js, assert, layout });
    // 放大到 200% 时真实页面自带纵向滚动条，弹窗可用宽度再少十几像素：夹具页面没有滚动条，窗口按此收窄
    for (const [theme, zoom, width] of [['light', 1, 1080], ['dark', 1, 1080], ['light', 1.5, 1080], ['light', 2, 1060]]) for (const font of ['default', 'windows']) {
      await openReview({ ...REVIEW, groups: REVIEW.groups.slice(0, 1), totalGroups: 1, droppedRowCount: 1 }, { width, height: 760, theme, zoom, productionMinimum: false });
      await settleReview(font);
      await tipsCheck.checkTitleTips('cfg.review', '重复账单提醒', REVIEW_TIPS, { evidence: `duplicate-rows-review-tips-${theme}-${zoom * 100}-${font}` });
    }
  });

  // v3.2.21 模板日期格式：「个性化映射设置」第一行「日期格式」勾选框，不勾选 = auto；勾选即弹出【日期格式】选日在前 / 月在前，
  //   结果随映射【保存】提交 dateFormat，不是映射行。
  async function openDateFormatMapping(dateFormat, { layoutOptions = null, withAdvanced = true } = {}) {
    await setup(layoutOptions);
    const advanced = withAdvanced ? ADVANCED_FIELDS : [];
    await js(`cfg.tpl={id:9,name:'SCB-GB',headers:['交易日期','金额','币种','附言','对手户名']};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Remark',...${JSON.stringify(advanced)},...${JSON.stringify(SPLIT_FIELDS)}],
        advancedMappingFields:${JSON.stringify(advanced.length ? advanced : ['__无__'])},billSplitGroupFields:${JSON.stringify(SPLIT_FIELDS)},mappings:[]
        ${dateFormat === undefined ? '' : `,dateFormat:${JSON.stringify(dateFormat)}`}})).handle;
      cfg.overlay=cfg.top();
      cfg.dateRow=()=>cfg.overlay.querySelector('tr[data-role="date-format"]');
      cfg.dateBox=()=>cfg.dateRow().querySelector('.mapping-toggle-checkbox');
      cfg.setDate=checked=>{const box=cfg.dateBox();box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.dateState=()=>({checked:cfg.dateBox().checked,button:cfg.dateRow().querySelector('.mapping-date-format-btn').hidden?null:cfg.dateRow().querySelector('.mapping-date-format-btn').textContent.trim(),
        preview:cfg.dateRow().querySelector('.mapping-date-format-preview').hidden?null:cfg.dateRow().querySelector('.mapping-date-format-preview').textContent});
      cfg.savedDate=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>({has:Object.prototype.hasOwnProperty.call(call.args[0],'dateFormat'),
        value:call.args[0].dateFormat,rows:call.args[0].mappings.filter(m=>m.templateField==='日期格式').length}));
      void 0;`);
  }

  // Codex 审查第 9 轮：余额校验读取账单日期同样按模板的日期格式，余额账单模板下「日期格式」行照常显示，分组标题等其余行隐藏
  await test('日期格式：模板类型选余额账单时「日期格式」行照常显示，可在保存前设置', async () => {
    await openDateFormatMapping();
    await js(`cfg.flip=(role,checked)=>{const box=cfg.overlay.querySelector('[data-role="'+role+'"]');box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.flip('is-child',true);
      cfg.type=cfg.overlay.querySelector('[data-role="template-type"]');cfg.type.value='balance';cfg.type.dispatchEvent(new Event('change'));void 0;`);
    assert.deepEqual(await js(`[cfg.dateRow().classList.contains('mapping-row-balance-hidden'),
      [...cfg.overlay.querySelectorAll('tbody tr')].find(row=>row.textContent.trim()==='个性化映射设置').classList.contains('mapping-row-balance-hidden'),
      cfg.overlay.querySelector('tr[data-template-field="Remark"]').classList.contains('mapping-row-balance-hidden')]`), [false, true, true]);
    await js('cfg.host.closeAll?.();');
  });

  await test('存在特殊日期格式：「个性化映射设置」里按字数排在「特征值设置」「需要币种映射」之后的勾选框；勾选即弹窗选日期顺序，首次【取消】恢复不勾选；随映射【保存】提交，不是映射行', async () => {
    await openDateFormatMapping();
    // v3.2.28：行名改为「存在特殊日期格式」（8 个字，排在 5 个字的「特征值设置」之后、同为 8 个字的「按字段区分发生额」之前）；
    //   v3.2.38：6 个字的「需要币种映射」排在两者之间
    assert.deepEqual(await js(`(()=>{const rows=[...cfg.overlay.querySelectorAll('tbody tr')];const head=rows.findIndex(row=>row.textContent.trim()==='个性化映射设置');
      return {first:rows[head+1].dataset.role,second:rows[head+2].dataset.role,next:rows[head+3].dataset.role,text:rows[head+3].querySelector('.mapping-toggle-text').textContent.trim(),
        tips:rows[head+3].querySelector('.title-tips').dataset.floatingTips,after:rows[head+4].dataset.templateField};})()`),
      { first: 'feature-filter-setting', second: 'currency-value-mapping', next: 'date-format', text: '存在特殊日期格式', tips: DATE_FORMAT_TIPS, after: '按字段区分发生额' });
    assert.deepEqual(await js('cfg.dateState()'), { checked: false, button: null, preview: null });
    // 勾选 → 立即弹窗，默认月在前；首次【取消】恢复不勾选
    await js(`cfg.setDate(true);cfg.dateDialog=cfg.top();void 0;`);
    assert.deepEqual(await js(`({title:cfg.dateDialog.querySelector('.dialog-title').textContent.trim(),
      options:[...cfg.dateDialog.querySelectorAll('[data-role=date-format-select] option')].map(option=>[option.value,option.textContent]),
      value:cfg.dateDialog.querySelector('[data-role=date-format-select]').value,
      hints:cfg.dateDialog.querySelector('.date-format-label .title-tips').dataset.floatingTips.split('\\n').length,
      advice:cfg.dateDialog.querySelector('.date-format-label .title-tips').dataset.floatingTips.includes('原始账单为 mm/dd/yyyy 时请选月在前')})`),
      { title: '日期格式', options: [['DMY', '日在前（dd/mm/yyyy）'], ['MDY', '月在前（mm/dd/yyyy）'], ['YMDHMS', '年月日时分秒（yyyymmddhhmmss）']], value: 'MDY', hints: 4, advice: true });
    await js(`cfg.dateDialog.querySelector('[data-action=cancel]').click();`); await tick();
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    assert.deepEqual(await js('cfg.dateState()'), { checked: false, button: null, preview: null });
    // × 同【取消】
    await js(`cfg.setDate(true);cfg.top().querySelector('.icon-close').click();`); await tick();
    assert.deepEqual(await js('cfg.dateState()'), { checked: false, button: null, preview: null });
    // 勾选 →【保存】月在前 → 显示【设置】与预览；映射【保存】提交 MDY，mappings 里没有该行
    await js(`cfg.setDate(true);cfg.top().querySelector('[data-action=save]').click();`); await tick();
    assert.deepEqual(await js('cfg.dateState()'), { checked: true, button: '设置', preview: '月在前（mm/dd/yyyy）' });
    // 【设置】再次打开回显当前选择；改选日在前后【取消】不改暂存
    await js(`cfg.dateRow().querySelector('.mapping-date-format-btn').click();cfg.dateDialog=cfg.top();
      const select=cfg.dateDialog.querySelector('[data-role=date-format-select]');cfg.reopened=select.value;select.value='DMY';cfg.dateDialog.querySelector('[data-action=cancel]').click();`); await tick();
    assert.equal(await js('cfg.reopened'), 'MDY');
    assert.deepEqual(await js('cfg.dateState()'), { checked: true, button: '设置', preview: '月在前（mm/dd/yyyy）' });
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedDate()'), [{ has: true, value: 'MDY', rows: 0 }]);

    // 回显：MDY / DMY 勾选并显示预览；取消勾选后提交 auto
    await openDateFormatMapping('DMY');
    assert.deepEqual(await js('cfg.dateState()'), { checked: true, button: '设置', preview: '日在前（dd/mm/yyyy）' });
    await js(`cfg.setDate(false);void 0;`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '取消勾选不弹窗');
    assert.deepEqual(await js('cfg.dateState()'), { checked: false, button: null, preview: null });
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedDate()'), [{ has: true, value: 'auto', rows: 0 }]);
    // v3.2.38：选「年月日时分秒」后提交 YMDHMS；重新打开时勾选并回显，不动它直接保存也不会变回自动
    await openDateFormatMapping();
    await js(`cfg.setDate(true);cfg.top().querySelector('[data-role=date-format-select]').value='YMDHMS';cfg.top().querySelector('[data-action=save]').click();`); await tick();
    assert.deepEqual(await js('cfg.dateState()'), { checked: true, button: '设置', preview: '年月日时分秒（yyyymmddhhmmss）' });
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedDate()'), [{ has: true, value: 'YMDHMS', rows: 0 }]);
    await openDateFormatMapping('YMDHMS');
    assert.deepEqual(await js('cfg.dateState()'), { checked: true, button: '设置', preview: '年月日时分秒（yyyymmddhhmmss）' });
    await js(`cfg.dateRow().querySelector('.mapping-date-format-btn').click();cfg.reopened=cfg.top().querySelector('[data-role=date-format-select]').value;cfg.top().querySelector('[data-action=cancel]').click();`); await tick();
    assert.equal(await js('cfg.reopened'), 'YMDHMS');
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedDate()'), [{ has: true, value: 'YMDHMS', rows: 0 }]);
    // 缺省与未知值：不勾选，按 auto 提交
    for (const value of [undefined, 'auto', 'XYZ']) {
      await openDateFormatMapping(value);
      assert.deepEqual(await js('cfg.dateState()'), { checked: false, button: null, preview: null }, String(value));
      await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
      assert.deepEqual(await js('cfg.savedDate()'), [{ has: true, value: 'auto', rows: 0 }], String(value));
    }
    // 映射【返回】放弃
    await openDateFormatMapping('auto');
    await js(`cfg.setDate(true);cfg.top().querySelector('[data-action=save]').click();`); await tick();
    await js(`cfg.overlay.querySelector('[data-action="back"]').click();`); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0);
    // 没有「个性化映射设置」分组的旧载荷：不渲染该行，也不提交 dateFormat
    await openDateFormatMapping('MDY', { withAdvanced: false });
    assert.equal(await js(`Boolean(cfg.overlay.querySelector('tr[data-role="date-format"]'))`), false);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedDate()'), [{ has: false, value: undefined, rows: 0 }]);
  });

  // v3.2.27：头部在「渠道」右侧多了「模板类型」下拉框（本机实测时勾选框文字曾被挤成两行；勾选框文案同版由「设为子模板」改为「子模板」）
  for (const theme of ['light', 'dark']) await test(`映射关系管理头部布局（${theme}）：勾选「子模板」后渠道、模板类型同一行，「渠道」左沿对齐「映射字段」列，文字不换行，不压住关闭按钮；渠道名很长时下拉框限宽`, async () => {
    await setup({ width: 1440, height: 900, theme, zoom: 1 });
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A'},
        {id:4,name:'长名渠道',channelId:8,channelName:'名称特别特别特别长的示例渠道银行股份有限公司-新加坡'});
      cfg.services.applyPreviewTemplates(cfg.templates);
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:9,name:'渠道 A-全量',headers:['日期','账户','日终余额']},
        targetFields:['BillDate','MerchantId','Currency','Credit Amount','Debit Amount','Balance','Remark'],mappings:[]})).handle;
      cfg.overlay=cfg.top();cfg.headerBox=cfg.overlay.querySelector('.dialog-header-checkboxes');
      cfg.headerGeometry=()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
        const visible=Array.from(cfg.headerBox.children).filter(item=>getComputedStyle(item).display!=='none'&&item.dataset.slot!=='share-locations');
        // v3.2.31「不同地区共用该模板」：未勾选子模板时与前两项同行；勾选后换到第二行，左沿对齐「映射字段」列
        const share=rect(cfg.headerBox.querySelector('[data-slot="share-locations"]'));
        const boxes=visible.map(rect),close=rect(cfg.overlay.querySelector('.dialog-header .icon-close')),title=rect(cfg.overlay.querySelector('.dialog-title'));
        const label=rect(cfg.overlay.querySelector('[data-role="is-child"]').closest('label'));
        const column=cfg.overlay.querySelector('.mapping-wrapper thead th:nth-child(2)');
        const columnTextLeft=rect(column).left+parseFloat(getComputedStyle(column).paddingLeft);
        return {count:visible.length,labelOneLine:label.height<=24,secondAlignedWithMappingColumn:Math.abs(boxes[1].left-columnTextLeft)<=1,
          oneLine:boxes.every(item=>Math.abs(middle(item)-middle(boxes[0]))<=3),
          ordered:boxes.every((item,index)=>index===0||item.left>=boxes[index-1].right),
          clearOfTitle:boxes[0].left>=title.right,clearOfClose:Math.max(share.right,boxes[boxes.length-1].right)<=close.left,
          shareSameLine:Math.abs(middle(share)-middle(boxes[0]))<=3&&share.left>=boxes[boxes.length-1].right,
          shareSecondLine:share.top>=Math.max(...boxes.map(item=>item.bottom))-2&&Math.abs(share.left-columnTextLeft)<=1};};void 0;`);
    await layout.settle();
    const ok = { labelOneLine: true, secondAlignedWithMappingColumn: true, oneLine: true, ordered: true, clearOfTitle: true, clearOfClose: true };
    const unchecked = await js('cfg.headerGeometry()');
    assert.deepEqual(unchecked, { count: 2, ...ok, shareSameLine: true, shareSecondLine: false });
    await js(`(()=>{const box=cfg.overlay.querySelector('[data-role="is-child"]');box.checked=true;box.dispatchEvent(new Event('change'));
      const type=cfg.overlay.querySelector('[data-role="template-type"]');type.value='detail-balance';type.dispatchEvent(new Event('change'));})()`);
    await layout.settle();
    const checked = await js('cfg.headerGeometry()');
    assert.deepEqual(checked, { count: 3, ...ok, shareSameLine: false, shareSecondLine: true });
    await layout.evidence(`mapping-dialog-template-type-${theme}`, { unchecked, checked });
    await js(`(()=>{const select=cfg.overlay.querySelector('[data-role="channel-select"]');select.value='8';select.dispatchEvent(new Event('change'));})()`);
    await layout.settle();
    const longChannel = await js('cfg.headerGeometry()');
    assert.deepEqual(longChannel, { count: 3, ...ok, shareSameLine: false, shareSecondLine: true });
    await layout.evidence(`mapping-dialog-template-type-long-channel-${theme}`, { longChannel });
    await js('cfg.host.closeAll?.();');
  });

  await test('明细+余额账单：「Balance（余额校验）」所选的列已不在表头里时回显为「X（已删除）」并标红，改选后去掉标红', async () => {
    await setup({ width: 1440, height: 900, theme: 'light', zoom: 1 });
    await js(`cfg.templates.push({id:3,name:'渠道 A',channelId:7,channelName:'渠道 A'},
        {id:9,name:'渠道 A-全量',channelId:7,channelName:'渠道 A',templateType:'detail-balance'});
      cfg.services.applyPreviewTemplates(cfg.templates);
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({
        template:{id:9,name:'渠道 A-全量',headers:['日期','账户','账面余额'],balanceCheckField:'旧余额',
          channelId:7,channelName:'渠道 A',templateType:'detail-balance'},
        targetFields:['BillDate','MerchantId','Currency','Credit Amount','Debit Amount','Balance','Remark'],mappings:[]})).handle;
      cfg.overlay=cfg.top();cfg.checkSelect=cfg.overlay.querySelector('[data-role="balance-check-select"]');void 0;`);
    await layout.settle();
    // 这一行对用户可见、下拉框点得到（已归属渠道的明细+余额账单模板）
    assert.deepEqual(await js(`(()=>{const box=cfg.checkSelect.getBoundingClientRect();
      const top=document.elementFromPoint((box.left+box.right)/2,(box.top+box.bottom)/2);
      return {type:cfg.overlay.querySelector('[data-role="template-type"]').value,visible:box.width>0&&box.height>0,hit:top===cfg.checkSelect};})()`),
    { type: 'detail-balance', visible: true, hit: true });
    assert.deepEqual(await js(`({value:cfg.checkSelect.value,text:cfg.checkSelect.selectedOptions[0].textContent,stale:cfg.checkSelect.classList.contains('is-stale')})`),
      { value: '旧余额', text: '旧余额（已删除）', stale: true });
    await js(`cfg.checkSelect.value='账面余额';cfg.checkSelect.dispatchEvent(new Event('change',{bubbles:true}));`);
    assert.equal(await js(`cfg.checkSelect.classList.contains('is-stale')`), false);
    await js('cfg.host.closeAll?.();');
  });

  await test('映射关系管理头部布局（最小窗口、150% 缩放）：渠道名很长时模板类型下拉框收窄，不压住关闭按钮，各控件仍可点到', async () => {
    await setup({ width: 1080, height: 720, theme: 'light', zoom: 1.5 });
    await js(`cfg.templates.push({id:4,name:'长名渠道',channelId:8,channelName:'名称特别特别特别长的示例渠道银行股份有限公司-新加坡'});
      cfg.services.applyPreviewTemplates(cfg.templates);
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{id:9,name:'渠道 A-全量',headers:['日期','账户','日终余额']},
        targetFields:['BillDate','MerchantId','Currency','Credit Amount','Debit Amount','Balance','Remark'],mappings:[]})).handle;
      cfg.overlay=cfg.top();
      (()=>{const box=cfg.overlay.querySelector('[data-role="is-child"]');box.checked=true;box.dispatchEvent(new Event('change'));
        const select=cfg.overlay.querySelector('[data-role="channel-select"]');select.value='8';select.dispatchEvent(new Event('change'));
        const type=cfg.overlay.querySelector('[data-role="template-type"]');type.value='detail-balance';type.dispatchEvent(new Event('change'));})();void 0;`);
    await layout.settle();
    const narrow = await js(`(()=>{const rect=element=>element.getBoundingClientRect();
      const close=cfg.overlay.querySelector('.dialog-header .icon-close'),type=cfg.overlay.querySelector('[data-role="template-type"]'),
        channel=cfg.overlay.querySelector('[data-role="channel-select"]'),header=cfg.overlay.querySelector('.dialog-header');
      const hit=element=>{const box=rect(element);const top=document.elementFromPoint((box.left+box.right)/2,(box.top+box.bottom)/2);return top===element||element.contains(top);};
      return {typeClearOfClose:rect(type).right<=rect(close).left,channelBeforeType:rect(channel).right<=rect(type).left,
        typeWideEnough:rect(type).width>=108,closeInside:rect(close).right<=rect(header).right+1,
        hitClose:hit(close),hitType:hit(type),hitChannel:hit(channel)};})()`);
    assert.deepEqual(narrow, { typeClearOfClose: true, channelBeforeType: true, typeWideEnough: true, closeInside: true,
      hitClose: true, hitType: true, hitChannel: true });
    await layout.evidence('mapping-dialog-template-type-narrow', { narrow });
    await js('cfg.host.closeAll?.();');
  });

  // v3.2.38：按最长的一项（年月日时分秒）核对预览与下拉框放得下
  for (const theme of ['light', 'dark']) await test(`日期格式布局（${theme}）：Tips 图案在行名右上方、勾选框在图案右侧，【设置】与预览同一行；弹窗控件同一行、说明在下拉框下方且正文无滚动条、【保存】在【取消】左侧`, async () => {
    await openDateFormatMapping('YMDHMS', { layoutOptions: { width: 1440, height: 900, theme, zoom: 1 } });
    await layout.settle();
    const rowGeometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
      const row=cfg.dateRow(),other=cfg.overlay.querySelector('tr[data-template-field="按字段区分发生额"]');
      const box=rect(cfg.dateBox()),text=rect(row.querySelector('.mapping-toggle-text')),button=rect(row.querySelector('.mapping-date-format-btn')),
        preview=rect(row.querySelector('.mapping-date-format-preview')),tips=rect(row.querySelector('.title-tips')),mark=rect(row.querySelector('.title-tips-mark'));
      const wrapper=cfg.overlay.querySelector('.mapping-wrapper');
      return {tipsUpperRightOfText:mark.left>=text.right-1&&mark.left-text.right<=8&&mark.top>=text.top-2&&middle(mark)<middle(text),
        boxRightOfTips:box.left>tips.right&&box.left-tips.right<=12,
        editorOneLine:Math.abs(middle(button)-middle(preview))<=2&&preview.left>button.right,
        previewFull:row.querySelector('.mapping-date-format-preview').scrollWidth<=row.querySelector('.mapping-date-format-preview').clientWidth,
        textOneLine:text.height<=24,
        sameCellLeftAsOther:Math.abs(rect(row.cells[1]).left-rect(other.cells[1]).left)<=1,
        noHorizontalOverflow:wrapper.scrollWidth<=wrapper.clientWidth,
        raw:{text:[text.left,text.top,text.right,text.bottom],mark:[mark.left,mark.top,mark.right,mark.bottom],tips:[tips.left,tips.right],box:[box.left,box.right]}};})()`);
    const { raw, ...rowChecks } = rowGeometry;
    assert.deepEqual(rowChecks, { tipsUpperRightOfText: true, boxRightOfTips: true, editorOneLine: true, previewFull: true, textOneLine: true, sameCellLeftAsOther: true, noHorizontalOverflow: true }, JSON.stringify(raw));
    await layout.evidence(`mapping-dialog-date-format-${theme}`, { geometry: rowGeometry });
    await js(`cfg.dateRow().querySelector('.mapping-date-format-btn').click();cfg.dateDialog=cfg.top();void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,400))'); await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),middle=item=>(item.top+item.bottom)/2;
      const card=cfg.dateDialog.querySelector('.modal-card');const body=card.querySelector('.scenario-config-body');
      const items=[card.querySelector('.date-format-label'),card.querySelector('[data-role=date-format-select]')].map(rect);
      const actions=[...card.querySelectorAll('.dialog-actions button')].map(rect);
      const select=card.querySelector('[data-role=date-format-select]');
      return {visible:items.every(item=>item.width>0&&item.height>0)&&getComputedStyle(cfg.dateDialog).opacity==='1',
        rowOneLine:Math.abs(middle(items[0])-middle(items[1]))<=2,
        compact:rect(card).height<300,
        saveLeftOfCancel:actions[0].right<=actions[1].left,
        insideCard:items.every(item=>item.left>=rect(card).left&&item.right<=rect(card).right),
        selectTextFits:(()=>{const style=getComputedStyle(select),canvas=document.createElement('canvas').getContext('2d');canvas.font=style.font;
          const text=canvas.measureText(select.selectedOptions[0].textContent).width,room=select.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
          return text<=room||{text,room};})(),
        noHorizontalOverflow:body.scrollWidth<=body.clientWidth,
        noVerticalScroll:body.scrollHeight<=body.clientHeight+1};})()`);
    assert.deepEqual(geometry, { visible: true, rowOneLine: true, compact: true, saveLeftOfCancel: true, insideCard: true, selectTextFits: true, noHorizontalOverflow: true, noVerticalScroll: true });
    await tipsCheck.checkLabelTips('cfg.dateDialog', [['日期顺序', DATE_ORDER_TIPS]], { evidence: `date-format-dialog-${theme}` });
  });

  // ---------------------------------------------------------------------------
  // v3.2.28（spec：changes/v3.2.28/feat/statement-negative-amount-template-export/spec.md）
  // 「个性化映射设置」按名称字数排列（D7）、「发生额存在负数」勾选行（D2）、两处浮动 Tips（§4.1）、导出模板配置先选渠道与模板（D6）
  const MAIN_ADVANCED_FIELDS = readMainAdvancedMappingFields();
  // v3.2.35：新增「存在Pending账单」；三个下拉框行移到「采用双向子串识别账户号」下方；v3.2.37：新增「需要生成自有及其他账户账单」
  // v3.2.37：新增「模板表头字段不固定」（不是映射字段）与固定在「优先识读文件名/sheet名」正上方的「只识读文件名」，专项用例见 variable-header-dialog.js
  // v3.2.38：新增「原始账单为CP932 编码」与「需要币种映射」（不是映射字段），专项用例见 currency-value-mapping-dialog.js
  const PERSONALIZED_ORDER = ['特征值设置', '需要币种映射', '发生额存在负数', '存在特殊日期格式', '按字段区分发生额', '币种取自账单内容', '模板表头字段不固定', '存在Pending账单',
    '需要生成自有及其他账户账单', '原始账单为CP932 编码', '只识读文件名', '优先识读文件名/sheet名', '采用双向子串识别账户号', '按正负号拆分的发生额', '根据发生额做映射的户名', '根据发生额做映射的账户号'];
  // v3.2.30（spec：changes/v3.2.30/fix/big-account-exact-match/spec.md §4.2）：「采用双向子串识别账户号」的 Tips
  const BIDIRECTIONAL_ACCOUNT_MATCH_TIPS = '提取大账号时，默认只认与大账号或账户映射里的网银账单账户号完全相同的单元格。账单里账号与其他文字写在同一格、带分隔符或写不全（只显示尾号、存成数字丢了前导 0）时勾选：完全相同的仍优先，找不到时改为单元格与账号互相包含即算识别到，可能把交易笔数等短数字误认成账号，提取后请逐个核对。';
  // 与主进程 buildManagedMappingFields 同序：映射字段 → 原始账单预处理 → 个性化映射设置 → 账单拆分合并设置
  const PREPROCESS_FIELDS = ['过滤账单', '重复账单过滤', '跨 Sheet 回填'];
  async function openPersonalizedMapping({ advanced = MAIN_ADVANCED_FIELDS, mappings = [], layoutOptions = null } = {}) {
    await setup(layoutOptions);
    await js(`cfg.tpl={id:9,name:'SCB-GB',headers:['交易日期','金额','币种','附言','对手户名']};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:cfg.tpl,
        targetFields:['BillDate','Credit Amount','Debit Amount','Balance','MerchantId','Currency','Remark',...${JSON.stringify(PREPROCESS_FIELDS)},...${JSON.stringify(advanced)},...${JSON.stringify(SPLIT_FIELDS)}],
        preprocessFields:${JSON.stringify(PREPROCESS_FIELDS)},
        advancedMappingFields:${JSON.stringify(advanced)},billSplitGroupFields:${JSON.stringify(SPLIT_FIELDS)},mappings:${JSON.stringify(mappings)}})).handle;
      cfg.overlay=cfg.top();cfg.wrapper=cfg.overlay.querySelector('.mapping-wrapper');
      cfg.rowName=row=>(row.querySelector('.mapping-toggle-text')||row.cells[0]).textContent.trim();
      cfg.group=()=>{const rows=[...cfg.overlay.querySelectorAll('tbody tr')];const head=rows.findIndex(row=>row.textContent.trim()==='个性化映射设置');
        const end=rows.findIndex((row,index)=>index>head&&row.classList.contains('mapping-section-row'));return rows.slice(head+1,end<0?rows.length:end);};
      cfg.negRow=()=>cfg.overlay.querySelector('tr[data-template-field="发生额存在负数"]');
      cfg.negBox=()=>cfg.negRow().querySelector('.mapping-toggle-checkbox');
      cfg.setNeg=checked=>{const box=cfg.negBox();box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.savedNegative=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.filter(m=>m.templateField==='发生额存在负数').map(m=>m.mappedField));
      void 0;`);
  }

  await test('个性化映射设置：勾选行按名称字数从少到多排列，字数相同保持原先后，「采用双向子串识别账户号」固定在勾选行最后，其下是三个下拉框行；余额账单模板这一组只显示「需要币种映射」「存在特殊日期格式」；载荷没有「按字段区分发生额」时不渲染「特征值设置」', async () => {
    assert.deepEqual([...MAIN_ADVANCED_FIELDS].sort(), PERSONALIZED_ORDER.filter(name => !['特征值设置', '需要币种映射', '存在特殊日期格式', '模板表头字段不固定'].includes(name)).sort());
    await openPersonalizedMapping();
    const names = await js('cfg.group().map(cfg.rowName)');
    assert.deepEqual(names, PERSONALIZED_ORDER);
    const lengths = names.map(name => Array.from(name).length);
    assert.deepEqual(lengths, [5, 6, 7, 8, 8, 8, 9, 11, 13, 13, 6, 14, 11, 10, 11, 12]);
    // 余额账单模板：按 data-role / data-template-field 判定，与顺序无关
    await js(`{const flip=(role,checked)=>{const box=cfg.overlay.querySelector('[data-role="'+role+'"]');box.checked=checked;box.dispatchEvent(new Event('change'));};
      flip('is-child',true);const type=cfg.overlay.querySelector('[data-role="template-type"]');type.value='balance';type.dispatchEvent(new Event('change'));}void 0;`);
    assert.deepEqual(await js(`cfg.group().filter(row=>!row.classList.contains('mapping-row-balance-hidden')).map(cfg.rowName)`), ['需要币种映射', '存在特殊日期格式']);
    await openPersonalizedMapping({ advanced: MAIN_ADVANCED_FIELDS.filter(field => field !== '按字段区分发生额') });
    assert.equal(await js(`Boolean(cfg.overlay.querySelector('tr[data-role="feature-filter-setting"]'))`), false);
    assert.deepEqual(await js('cfg.group().map(cfg.rowName)'), PERSONALIZED_ORDER.filter(name => !['特征值设置', '按字段区分发生额'].includes(name)));
  });

  await test('发生额存在负数：勾选行带 Tips（说明不在行内文字里），默认不勾选、没有按钮；勾选保存「是」，已勾选的模板打开为勾选，取消勾选保存空', async () => {
    await openPersonalizedMapping();
    assert.deepEqual(await js(`(()=>{const row=cfg.negRow(),tips=row.querySelector('.title-tips');
      return {name:cfg.rowName(row),checked:cfg.negBox().checked,tips:tips.dataset.floatingTips,inLabel:tips.parentElement.classList.contains('mapping-toggle-label'),
        bubbleInRow:Boolean(row.querySelector('.title-tips-bubble')),textHasTips:row.textContent.includes('一笔退票'),
        values:[cfg.negBox().dataset.checkedValue,cfg.negBox().dataset.uncheckedValue],button:Boolean(row.querySelector('.mapping-field-editor button'))};})()`),
      { name: '发生额存在负数', checked: false, tips: NEGATIVE_AMOUNT_TIPS, inLabel: true, bubbleInRow: false, textHasTips: false, values: ['是', ''], button: false });
    await js(`cfg.setNeg(true);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedNegative()'), [['是']]);
    await openPersonalizedMapping({ mappings: [{ templateField: '发生额存在负数', mappedField: '是', mappedFields: [] }] });
    assert.equal(await js('cfg.negBox().checked'), true);
    await js(`cfg.setNeg(false);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedNegative()'), [['']]);
  });

  await test('需要生成自有及其他账户账单（v3.2.37）：勾选行带 Tips，默认不勾选、没有按钮；勾选保存「是」，已勾选的模板打开为勾选，取消勾选保存空', async () => {
    const FIELD = '需要生成自有及其他账户账单';
    const prepare = `cfg.allRow=()=>cfg.overlay.querySelector('tr[data-template-field="${FIELD}"]');
      cfg.setAll=checked=>{const box=cfg.allRow().querySelector('.mapping-toggle-checkbox');box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.savedAll=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.filter(m=>m.templateField==='${FIELD}').map(m=>m.mappedField));void 0;`;
    const state = `(()=>{const row=cfg.allRow(),tips=row.querySelector('.title-tips').dataset.floatingTips;
      return {name:cfg.rowName(row),checked:row.querySelector('.mapping-toggle-checkbox').checked,button:Boolean(row.querySelector('.mapping-field-editor button')),
        tips:['自有账户','不看是否参与对账','Billflow 任务无法手动选择','优先识读文件名/sheet名'].filter(text=>!tips.includes(text))};})()`;
    await openPersonalizedMapping(); await js(prepare);
    assert.deepEqual(await js(state), { name: FIELD, checked: false, button: false, tips: [] });
    await js(`cfg.setAll(true);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedAll()'), [['是']]);
    await openPersonalizedMapping({ mappings: [{ templateField: FIELD, mappedField: '是', mappedFields: [] }] }); await js(prepare);
    assert.equal((await js(state)).checked, true);
    await js(`cfg.setAll(false);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedAll()'), [['']]);
  });

  // v3.2.38（spec：changes/v3.2.38/feat/statement-cp932-source/spec.md §3.1、§3.3）
  const CP932_FIELD = '原始账单为CP932 编码';
  const GARBLED = '\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD';
  // 主进程返回的列名改正预览
  const fixPreview = (overrides = {}) => ({ status: 'success', templateId: 1, templateName: '模板 A', channelId: null, sourceFileName: 'bill.csv',
    expectedHeaders: [GARBLED, 'Ref', '\uFFFDc\uFFFD\uFFFD'], headers: ['取引日', 'Ref', '残高'],
    diff: { identical: false, added: ['取引日', '残高'], removed: [GARBLED, '\uFFFDc\uFFFD\uFFFD'], orderChanged: false }, affectedMappings: [], activeStaleCount: 0, variableHeaderNote: '',
    encodingFix: { renames: [{ from: GARBLED, to: '取引日', column: 1 }, { from: '\uFFFDc\uFFFD\uFFFD', to: '残高', column: 3 }], notes: [] }, ...overrides });
  const readFixDialog = `(()=>{const card=cfg.top().querySelector('.template-header-update-card'),texts=selector=>[...card.querySelectorAll(selector)].map(item=>item.textContent);return {
    title:card.querySelector('.dialog-title').firstChild.textContent,source:card.querySelector('.template-header-update-source').textContent,
    renames:[...card.querySelectorAll('[data-role="renames"] tbody tr')].map(row=>[...row.cells].map(cell=>cell.textContent)),
    labels:texts('.template-header-update-label'),notes:texts('[data-role="fix-notes"] li'),
    groups:['added','removed','order'].filter(role=>card.querySelector('[data-role="'+role+'"]')),buttons:texts('.dialog-actions button')};})()`;

  await test('原始账单为CP932 编码（v3.2.38）：勾选行带 Tips，默认不勾选、没有按钮；勾选保存「是」，已勾选的模板打开为勾选，取消勾选保存空', async () => {
    const prepare = `cfg.cpRow=()=>cfg.overlay.querySelector('tr[data-template-field="${CP932_FIELD}"]');
      cfg.setCp=checked=>{const box=cfg.cpRow().querySelector('.mapping-toggle-checkbox');box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.savedCp=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.filter(m=>m.templateField==='${CP932_FIELD}').map(m=>m.mappedField));void 0;`;
    const state = `(()=>{const row=cfg.cpRow(),tips=row.querySelector('.title-tips').dataset.floatingTips;
      return {name:cfg.rowName(row),checked:row.querySelector('.mapping-toggle-checkbox').checked,button:Boolean(row.querySelector('.mapping-field-editor button')),
        tips:['Shift-JIS','原文件不改动','xlsx、xls 不受影响','只给 CP932 编码的账单勾选','有一个字读不出，整份就不导入','选一份原始账单改正列名'].filter(text=>!tips.includes(text))};})()`;
    await openPersonalizedMapping(); await js(prepare);
    assert.deepEqual(await js(state), { name: CP932_FIELD, checked: false, button: false, tips: [] });
    await js(`cfg.setCp(true);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedCp()'), [['是']]);
    // 列名没有乱码：保存后直接回到模板管理，不提示
    assert.match(await js(`cfg.top().querySelector('.dialog-title').textContent`), /模板管理/);
    assert.equal(await js('document.getElementById("modalRoot").children.length'), 1);
    await openPersonalizedMapping({ mappings: [{ templateField: CP932_FIELD, mappedField: '是', mappedFields: [] }] }); await js(prepare);
    assert.equal((await js(state)).checked, true);
    await js(`cfg.setCp(false);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedCp()'), [['']]);
  });

  await test('勾选后保存、列名还是乱码：回到模板管理并提示选原始账单；【稍后处理】只关提示，【选择原始账单】接着列出乱码与正确列名的对照，确认后提交改正', async () => {
    const save = async () => {
      await openPersonalizedMapping();
      await js(`cfg.next.mappingSave={status:'success',message:'模板映射保存成功',template:{id:9,name:'SCB-JP',channelId:null},headerEncodingFixNeeded:true};
        cfg.overlay.querySelector('[data-action="done"]').click();void 0;`); await tick(); await tick();
    };
    await save();
    assert.deepEqual(await js(`({message:cfg.top().querySelector('[data-role="message"]').textContent,buttons:[...cfg.top().querySelectorAll('.dialog-actions button')].map(button=>button.textContent),
      layers:document.getElementById('modalRoot').children.length,below:document.getElementById('modalRoot').firstElementChild.querySelector('.dialog-title').textContent.trim()})`),
    { message: '模板「SCB-JP」的列名还是乱码，改正后才能导入账单', buttons: ['选择原始账单', '稍后处理'], layers: 2, below: '模板管理' });
    await js(`cfg.top().querySelector('[data-action="later"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`[document.getElementById('modalRoot').children.length,cfg.calls.filter(call=>call.name==='headerPreview').length]`), [1, 0]);

    await save();
    await js(`cfg.next.headerPreview=${JSON.stringify(fixPreview({ templateId: 9, templateName: 'SCB-JP',
      encodingFix: { ...fixPreview().encodingFix, notes: ['第 1、4 列的乱码相同', '条件值是乱码'] }
    }))};cfg.top().querySelector('[data-action="select-file"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='headerPreview').map(call=>call.args)`), [[9]]);
    assert.deepEqual(await js(readFixDialog), {
      title: '列名改正', source: '模板「SCB-JP」← 文件「bill.csv」', renames: [['1', GARBLED, '取引日'], ['3', '\uFFFDc\uFFFD\uFFFD', '残高']],
      labels: ['列名改正（2）', '仍要改选的映射（0）', '需要核对（2）'], notes: ['第 1、4 列的乱码相同', '条件值是乱码'], groups: [], buttons: ['改正列名', '返回']
    });
    await js(`cfg.next.headerUpdate={status:'success',message:'模板「SCB-JP」的 2 个乱码列名已改正，映射关系已保留',staleMappings:[],activeStaleCount:0,encodingFixNotes:['条件值是乱码']};
      cfg.top().querySelector('[data-action="submit"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='headerUpdate').map(call=>call.args[0])`), [
      { templateId: 9, expectedHeaders: fixPreview().expectedHeaders, headers: fixPreview().headers, sourceFileName: 'bill.csv', encodingFix: true }
    ]);
    assert.deepEqual(await js(`(()=>{const card=cfg.top().querySelector('.template-header-update-result-card');return {message:card.querySelector('[data-role="message"]').textContent,
      notes:[...card.querySelectorAll('[data-role="fix-notes"] li')].map(item=>item.textContent)};})()`),
    { message: '模板「SCB-JP」的 2 个乱码列名已改正，映射关系已保留', notes: ['条件值是乱码'] });
    assert.deepEqual(await js('cfg.errors'), []);
  });

  await test('勾选后保存、列名只是可能是乱码：写明是哪几列、本来就是这样的不用处理，两个按钮照旧', async () => {
    await openPersonalizedMapping();
    await js(`cfg.next.mappingSave={status:'success',message:'模板映射保存成功',template:{id:9,name:'SCB-JP',channelId:null},headerEncodingFixNeeded:true,doubtfulHeaders:['Amount(±)','<b>Ҳ</b>']};
      cfg.overlay.querySelector('[data-action="done"]').click();void 0;`); await tick(); await tick();
    const view = await js(`({message:cfg.top().querySelector('[data-role="message"]').textContent,help:cfg.top().querySelector('.template-header-update-result-label').textContent,
      buttons:[...cfg.top().querySelectorAll('.dialog-actions button')].map(button=>button.textContent),layers:document.getElementById('modalRoot').children.length})`);
    assert.deepEqual([view.message, view.buttons, view.layers], ['模板「SCB-JP」的列名「Amount(±)」「<b>Ҳ</b>」可能是乱码', ['选择原始账单', '稍后处理'], 2]);
    assert.match(view.help, /^账单里的列名本来就是这样的，不用处理。是乱码的，请选一份该银行的原始 csv 账单/);
    await js(`cfg.top().querySelector('[data-action="later"]').click();void 0;`); await tick();
    assert.deepEqual(await js(`[document.getElementById('modalRoot').children.length,cfg.errors]`), [1, []]);
  });

  await test('模板【更新】：列名还是乱码而所选文件对不上时，按普通更新显示并说明不能自动改正，提交时不带改正标记', async () => {
    await setup();
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview=${JSON.stringify(fixPreview({ encodingFix: undefined, encodingFixMissingNote: '模板的列名还是乱码，但所选文件里没有对应的表头，不能自动改正' }))};
      cfg.top().querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    assert.match(await js(`cfg.top().querySelector('[data-role="encoding-fix-missing"]').textContent`), /不能自动改正/);
    const view = await js(readFixDialog);
    assert.deepEqual([view.title, view.groups, view.renames, view.buttons], ['字段变更', ['added', 'removed', 'order'], [], ['更新模板', '返回']]);
    await js(`cfg.top().querySelector('[data-action="submit"]').click();void 0;`); await tick();
    assert.equal(await js(`Object.hasOwn(cfg.calls.find(call=>call.name==='headerUpdate').args[0],'encodingFix')`), false);
  });

  for (const theme of ['light', 'dark']) await test(`列名改正弹窗布局（${theme}）：二十列、长列名在最小窗口与放大时不横向溢出，按钮始终可见`, async () => {
    await setup({ width: 1080, height: 760, theme });
    const renames = Array.from({ length: 20 }, (_unused, index) => ({ from: index % 5 === 4 ? '\uFFFD'.repeat(60) : GARBLED, to: index % 5 === 4 ? '入出金先内容'.repeat(8) : '取引日', column: index + 1 }));
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.next.headerPreview=${JSON.stringify(fixPreview({ encodingFix: { renames, notes: ['有 3 笔「存在Pending账单」记录的识别值是乱码，与之后的账单对不上，请在【Pending账单记录】里核对'] } }))};
      cfg.top().querySelector('[data-action="update-headers"]').click();void 0;`); await tick();
    for (const zoom of [1, 1.5]) {
      await layout.resize(1080, 760, zoom);
      const metrics = await js(`(()=>{const card=cfg.top().querySelector('.template-header-update-card'),body=card.querySelector('.template-header-update-body'),table=card.querySelector('.template-header-rename-table');
        const rect=node=>node.getBoundingClientRect(),actions=rect(card.querySelector('.dialog-actions'));
        return {bodyFits:body.scrollWidth<=body.clientWidth+1,tableFits:rect(table).right<=rect(body).right+1,actionsVisible:actions.top>=0&&actions.bottom<=innerHeight+1,
          scrolls:body.scrollHeight>body.clientHeight,numberOneLine:rect(table.querySelector('th')).height<40};})()`);
      assert.deepEqual(metrics, { bodyFits: true, tableFits: true, actionsVisible: true, scrolls: true, numberOneLine: true }, JSON.stringify({ zoom, metrics }));
      await layout.evidence(`header-encoding-fix-${theme}-${Math.round(zoom * 100)}`, metrics);
    }
  });

  await test('采用双向子串识别账户号：勾选行带 Tips，默认不勾选、没有按钮；勾选保存「是」，已勾选的模板打开为勾选，取消勾选保存空', async () => {
    const FIELD = '采用双向子串识别账户号';
    const prepare = `cfg.biRow=()=>cfg.overlay.querySelector('tr[data-template-field="${FIELD}"]');
      cfg.biBox=()=>cfg.biRow().querySelector('.mapping-toggle-checkbox');
      cfg.setBi=checked=>{const box=cfg.biBox();box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.savedBi=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings.filter(m=>m.templateField==='${FIELD}').map(m=>m.mappedField));void 0;`;
    await openPersonalizedMapping(); await js(prepare);
    assert.deepEqual(await js(`(()=>{const row=cfg.biRow(),tips=row.querySelector('.title-tips');
      return {name:cfg.rowName(row),checked:cfg.biBox().checked,tips:tips.dataset.floatingTips,inLabel:tips.parentElement.classList.contains('mapping-toggle-label'),
        bubbleInRow:Boolean(row.querySelector('.title-tips-bubble')),textHasTips:row.textContent.includes('完全相同'),
        values:[cfg.biBox().dataset.checkedValue,cfg.biBox().dataset.uncheckedValue],button:Boolean(row.querySelector('.mapping-field-editor button'))};})()`),
      { name: FIELD, checked: false, tips: BIDIRECTIONAL_ACCOUNT_MATCH_TIPS, inLabel: true, bubbleInRow: false, textHasTips: false, values: ['是', ''], button: false });
    await js(`cfg.setBi(true);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedBi()'), [['是']]);
    await openPersonalizedMapping({ mappings: [{ templateField: FIELD, mappedField: '是', mappedFields: [] }] }); await js(prepare);
    assert.equal(await js('cfg.biBox().checked'), true);
    await js(`cfg.setBi(false);cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedBi()'), [['']]);
  });

  // 「币种取自账单内容」（spec changes/v3.2.31/feat/statement-filename-account-row-currency/spec.md §3.1）
  await test('币种取自账单内容：勾选行带 Tips、默认不勾选；MerchantId 为「取清结算系统银行账户信息表」时勾选才显示 Currency 行，随映射保存「是」与 Currency', async () => {
    await openPersonalizedMapping({ mappings: [{ templateField: 'MerchantId', mappedField: '取清结算系统银行账户信息表', mappedFields: [] }] });
    await js(`cfg.rcRow=()=>cfg.overlay.querySelector('tr[data-template-field="币种取自账单内容"]');cfg.rcBox=()=>cfg.rcRow().querySelector('.mapping-toggle-checkbox');
      cfg.setRc=checked=>{const box=cfg.rcBox();box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.currencyRow=()=>cfg.overlay.querySelector('tr[data-template-field="Currency"]');void 0;`);
    assert.deepEqual(await js(`({name:cfg.rowName(cfg.rcRow()),checked:cfg.rcBox().checked,tips:Boolean(cfg.rcRow().querySelector('.title-tips')),
      values:[cfg.rcBox().dataset.checkedValue,cfg.rcBox().dataset.uncheckedValue],currencyHidden:cfg.currencyRow().hidden})`),
    { name: '币种取自账单内容', checked: false, tips: true, values: ['是', ''], currencyHidden: true });
    await js('cfg.setRc(true);');
    assert.equal(await js('cfg.currencyRow().hidden'), false);
    await js(`{const select=cfg.currencyRow().querySelector('.mapping-select');select.value='币种';select.dispatchEvent(new Event('change'));}
      cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='mappingSave').map(call=>call.args[0].mappings
      .filter(m=>['币种取自账单内容','Currency'].includes(m.templateField)).map(m=>[m.templateField,m.mappedField]))`),
    [[['Currency', '币种'], ['币种取自账单内容', '是']]]);
    // 取消勾选：「取清结算系统银行账户信息表」的 Currency 行重新隐藏（币种由大账号决定）
    await js('cfg.setRc(false);');
    assert.equal(await js('cfg.currencyRow().hidden'), true);
  });

  for (const theme of ['light', 'dark']) await test(`个性化映射设置的 Tips（${theme}）：行名单行、图案在行名右上方；悬停时说明浮在弹窗上、不出视口、不撑大滚动区域且只有一个；靠底时朝上；滚轮与按下鼠标收起；点图案不勾选、不打开子窗口`, async () => {
    await openPersonalizedMapping({ layoutOptions: { width: 1440, height: 900, theme, zoom: 1 } });
    await layout.settle();
    const DATE_MARK = 'tr[data-role="date-format"] .title-tips-mark';
    const NEG_MARK = 'tr[data-template-field="发生额存在负数"] .title-tips-mark';
    const rowGeometry = await js(`[cfg.overlay.querySelector('tr[data-role="date-format"]'),cfg.negRow()].map(row=>{const rect=element=>element.getBoundingClientRect();
      const text=rect(row.querySelector('.mapping-toggle-text')),mark=rect(row.querySelector('.title-tips-mark')),box=rect(row.querySelector('.mapping-toggle-checkbox'));
      return {textOneLine:text.height<=24,markUpperRight:mark.left>=text.right-1&&mark.left-text.right<=8&&(mark.top+mark.bottom)/2<(text.top+text.bottom)/2,boxRightOfMark:box.left>mark.right};})`);
    assert.deepEqual(rowGeometry, [{ textOneLine: true, markUpperRight: true, boxRightOfMark: true }, { textOneLine: true, markUpperRight: true, boxRightOfMark: true }]);
    const before = await js('({height:cfg.wrapper.scrollHeight,width:cfg.wrapper.scrollWidth})');
    const bubbleState = () => js(`(()=>{const bubbles=[...document.querySelectorAll('.title-tips-floating')];const bubble=bubbles[0];
      if(!bubble)return {count:0};const rect=bubble.getBoundingClientRect();
      return {count:bubbles.length,parentIsOverlay:bubble.parentElement===cfg.overlay,position:getComputedStyle(bubble).position,text:bubble.textContent,
        inViewport:rect.left>=0&&rect.top>=0&&rect.right<=innerWidth&&rect.bottom<=innerHeight,scroll:{height:cfg.wrapper.scrollHeight,width:cfg.wrapper.scrollWidth},
        rect:[rect.left,rect.top,rect.right,rect.bottom].map(Math.round)};})()`);
    const markRect = selector => js(`(()=>{const rect=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return [rect.left,rect.top,rect.right,rect.bottom].map(Math.round);})()`);
    // 这一行滚到表格中部，悬停「存在特殊日期格式」的图案：说明在图案下方
    await js(`cfg.overlay.querySelector('tr[data-role="date-format"]').scrollIntoView({block:'center'});void 0;`); await layout.settle();
    await layout.hover(DATE_MARK);
    const dateBubble = await bubbleState();
    const dateMark = await markRect(DATE_MARK);
    const { rect: dateRect, ...dateChecks } = dateBubble;
    assert.deepEqual(dateChecks, { count: 1, parentIsOverlay: true, position: 'fixed', text: DATE_FORMAT_TIPS, inViewport: true, scroll: before });
    assert.ok(dateRect[1] >= dateMark[3], `说明应在图案下方：${JSON.stringify({ bubble: dateRect, mark: dateMark })}`);
    await layout.evidence(`personalized-mapping-tips-${theme}`, { dateBubble, dateMark, rowGeometry });
    // 移到「发生额存在负数」的图案：仍只有一个说明，换成这一行的文字
    await layout.hover(NEG_MARK);
    const { rect: _negRect, ...negChecks } = await bubbleState();
    assert.deepEqual(negChecks, { count: 1, parentIsOverlay: true, position: 'fixed', text: NEGATIVE_AMOUNT_TIPS, inViewport: true, scroll: before });
    // 滚动到这一行贴近表格底部，再悬停：下方放不下时说明在图案上方
    await js(`cfg.negRow().scrollIntoView({block:'end'});void 0;`); await layout.settle();
    assert.equal((await bubbleState()).count, 0);
    await layout.hover(NEG_MARK);
    const upBubble = await bubbleState();
    const upMark = await markRect(NEG_MARK);
    const viewportHeight = await js('innerHeight');
    assert.ok(upMark[3] + 8 + (upBubble.rect[3] - upBubble.rect[1]) > viewportHeight - 12, `用例需要图案贴近窗口底部：${JSON.stringify({ mark: upMark, bubble: upBubble.rect, viewportHeight })}`);
    assert.equal(upBubble.count, 1);
    assert.equal(upBubble.inViewport, true);
    assert.ok(upBubble.rect[3] <= upMark[1], `说明应在图案上方：${JSON.stringify({ bubble: upBubble.rect, mark: upMark })}`);
    await layout.evidence(`personalized-mapping-tips-up-${theme}`, { upBubble, upMark });
    // 滚轮收起（向上滚，指针下方换成「特征值设置」等不带 Tips 的行）
    await layout.wheel(NEG_MARK, 120);
    assert.equal((await bubbleState()).count, 0);
    // 点图案：按下鼠标即收起，不勾选，也不打开【日期格式】子窗口
    await js(`cfg.overlay.querySelector('tr[data-role="date-format"]').scrollIntoView({block:'center'});void 0;`); await layout.settle();
    await layout.click(DATE_MARK);
    await layout.click(NEG_MARK);
    assert.deepEqual(await js(`({count:document.querySelectorAll('.title-tips-floating').length,date:cfg.overlay.querySelector('tr[data-role="date-format"] .mapping-toggle-checkbox').checked,
      negative:cfg.negBox().checked,top:cfg.handle.isTop()})`), { count: 0, date: false, negative: false, top: true });
  });

  // 导出模板配置：渠道 A（子模板 3、4）、空渠道 B、普通模板 1、2
  async function openBundleExport({ longName = false } = {}) {
    await js(`cfg.templates=[{id:1,name:${JSON.stringify(longName ? '跨境收款-悉尼汇丰银行-美元结算主账户-2026年度对账专用模板（含手续费拆分与退票冲正）' : '模板 A')},headers:['Currency']},
        {id:2,name:'模板 B',headers:['Currency'],templateType:'balance'},
        {id:3,name:'渠道 A-子模板-1',headers:['Currency'],channelId:7,channelName:'渠道 A'},
        {id:4,name:'渠道 A-子模板-2',headers:['Currency'],channelId:7,channelName:'渠道 A',templateType:'detail-balance'}];
      cfg.channels=[{id:7,name:'渠道 A',templateCount:2},{id:8,name:'渠道 B',templateCount:0}];void 0;`);
    await js('cfg.services.refreshTemplates().then(()=>true)');
    await js(`cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;
      cfg.top().querySelector('[data-action="export-bundle"]').click();
      cfg.handle=cfg.host.getTop();cfg.overlay=cfg.top();
      cfg.box=(role,id)=>cfg.overlay.querySelector('input[data-role="'+role+'"][data-id="'+id+'"]');
      cfg.selectAll=cfg.overlay.querySelector('[data-role="select-all"]');cfg.exportBtn=cfg.overlay.querySelector('[data-action="confirm-export"]');
      cfg.state=()=>({all:[cfg.selectAll.checked,cfg.selectAll.indeterminate],channels:[7,8].map(id=>[cfg.box('channel',id).checked,cfg.box('channel',id).indeterminate]),
        templates:[3,4,1,2].map(id=>cfg.box('template',id).checked),exportDisabled:cfg.exportBtn.disabled});
      cfg.exports=()=>cfg.calls.filter(call=>call.name==='export').map(call=>call.args[0]);
      void 0;`);
  }

  await test('导出模板配置：按渠道分组的勾选表默认全选、渠道收起；渠道三态、表头全选；全不选时【导出】不可用，只勾空渠道也能导出', async () => {
    await setup();
    await openBundleExport();
    assert.deepEqual(await js(`({title:cfg.overlay.querySelector('.dialog-title').textContent.trim(),
      head:[...cfg.overlay.querySelectorAll('thead th')].map(th=>th.textContent.trim()),
      rows:[...cfg.overlay.querySelectorAll('tbody tr')].map(row=>[row.className,row.cells[1].textContent.replace(/\\s+/g,' ').trim(),row.cells[2].textContent.trim(),row.style.display]),
      buttons:[...cfg.overlay.querySelectorAll('.dialog-actions button')].map(button=>button.textContent.trim())})`), {
      title: '导出模板配置', head: ['', '渠道 / 模板名称', '模板类型'],
      rows: [['template-channel-row', '▶ 渠道 A', '', ''], ['template-child-row', '└ 渠道 A-子模板-1', '明细账单', 'none'], ['template-child-row', '└ 渠道 A-子模板-2', '明细+余额账单', 'none'],
        ['template-channel-row', '▶ 渠道 B', '', ''], ['', '模板 A', '明细账单', ''], ['', '模板 B', '余额账单', '']],
      buttons: ['导出', '取消'] });
    // 有子模板的渠道：箭头是可聚焦的原生按钮（键盘可展开），带展开状态与名称；空渠道的箭头只作占位
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.template-channel-row .template-toggle-btn')].map(el=>[el.tagName,el.getAttribute('aria-expanded'),el.getAttribute('aria-label')])`),
      [['BUTTON', 'false', '展开渠道 渠道 A'], ['SPAN', null, null]]);
    await js(`cfg.overlay.querySelector('.template-channel-row .template-toggle-btn').focus();`);
    assert.equal(await js(`document.activeElement === cfg.overlay.querySelector('.template-channel-row .template-toggle-btn')`), true);
    await js(`cfg.overlay.querySelector('.template-channel-row .template-toggle-btn').click();`);
    assert.deepEqual(await js(`[...cfg.overlay.querySelectorAll('.template-child-row')].map(row=>row.style.display)`), ['', '']);
    assert.deepEqual(await js(`[cfg.overlay.querySelector('.template-channel-row .template-toggle-btn').getAttribute('aria-expanded'),cfg.overlay.querySelector('.template-channel-row .template-toggle-btn').getAttribute('aria-label')]`),
      ['true', '收起渠道 渠道 A']);
    assert.deepEqual(await js('cfg.state()'), { all: [true, false], channels: [[true, false], [true, false]], templates: [true, true, true, true], exportDisabled: false });
    // 取消一个子模板：渠道 A 与表头半选
    await js(`cfg.box('template',3).click();`);
    assert.deepEqual(await js('cfg.state()'), { all: [false, true], channels: [[false, true], [true, false]], templates: [false, true, true, true], exportDisabled: false });
    // 点半选的渠道：整组勾选
    await js(`cfg.box('channel',7).click();`);
    assert.deepEqual(await js('cfg.state()'), { all: [true, false], channels: [[true, false], [true, false]], templates: [true, true, true, true], exportDisabled: false });
    // 表头取消：全不选，【导出】不可用，点击也不提交
    await js(`cfg.selectAll.click();`);
    assert.deepEqual(await js('cfg.state()'), { all: [false, false], channels: [[false, false], [false, false]], templates: [false, false, false, false], exportDisabled: true });
    await js(`cfg.exportBtn.click();cfg.exportBtn.dispatchEvent(new Event('click'));`); await tick();
    assert.deepEqual(await js('cfg.exports()'), []);
    // 只勾空渠道 B
    await js(`cfg.box('channel',8).click();`);
    assert.deepEqual(await js('cfg.state()'), { all: [false, true], channels: [[false, false], [true, false]], templates: [false, false, false, false], exportDisabled: false });
    await js(`cfg.exportBtn.click();`); await tick();
    assert.deepEqual(await js('cfg.exports()'), [{ templateIds: [], channelIds: [8] }]);
  });

  await test('导出模板配置：提交所选模板与整组勾选的渠道；导出中不可关闭、不重复提交；取消保存窗口时保留本窗口与勾选；失败与 IPC 断开弹提示后回到本窗口；成功后关闭并提示', async () => {
    await setup();
    await openBundleExport();
    await js(`cfg.write=cfg.defer();cfg.next.export=cfg.write;cfg.exportBtn.click();cfg.exportBtn.dispatchEvent(new Event('click'));void 0;`);
    assert.deepEqual(await js('cfg.exports()'), [{ templateIds: [3, 4, 1, 2], channelIds: [7, 8] }]);
    assert.equal(await js('cfg.handle.close().status'), 'blocked');
    assert.equal(await js(`[...cfg.overlay.querySelectorAll('.modal-card input, .modal-card button')].every(element=>element.disabled)`), true);
    await js(`cfg.write.resolve({status:'cancelled'});`); await tick();
    assert.equal(await js('cfg.handle.isTop()&&!cfg.exportBtn.disabled&&!cfg.selectAll.disabled'), true);
    assert.deepEqual(await js('cfg.feedback'), []);
    // 只选渠道 A 的子模板 4 与普通模板 B：渠道 A 半选，不算整组
    await js(`cfg.selectAll.click();cfg.box('template',4).click();cfg.box('template',2).click();
      cfg.next.export={status:'error',message:'所选的渠道或模板已不存在，请重新打开导出窗口后再选择'};cfg.exportBtn.click();`); await tick();
    assert.deepEqual(await js('cfg.exports()[1]'), { templateIds: [4, 2], channelIds: [] });
    assert.match(await js('cfg.top().textContent'), /所选的渠道或模板已不存在/);
    await js('cfg.host.closeTop();');
    assert.equal(await js('cfg.handle.isTop()'), true);
    assert.deepEqual(await js('cfg.state()'), { all: [false, true], channels: [[false, true], [false, false]], templates: [false, true, false, true], exportDisabled: false });
    await js(`cfg.write=cfg.defer();cfg.next.export=cfg.write;cfg.exportBtn.click();cfg.write.reject(new Error('IPC 断开'));`); await tick();
    assert.match(await js('cfg.top().textContent'), /IPC 断开/);
    await js('cfg.host.closeTop();');
    assert.deepEqual(await js('cfg.errors'), []);
    await js(`cfg.exportBtn.click();`); await tick();
    assert.equal(await js('cfg.handle.isOpen()'), false);
    assert.equal(await js('cfg.manager.isTop()'), true);
    assert.deepEqual(await js(`cfg.feedback.map(entry=>entry.slice(0,2))`), [['所选的渠道或模板已不存在，请重新打开导出窗口后再选择', 'error'], ['IPC 断开', 'error'], ['模板配置导出成功', 'success']]);
  });

  await test('导出模板配置：没有任何模板与渠道时显示「暂无模板」，【导出】不可用', async () => {
    await setup();
    await js(`cfg.templates=[];cfg.services.applyPreviewTemplates([]);
      cfg.manager=cfg.bridge.openModal(()=>cfg.dialogs.createTemplateManagerDialog()).handle;cfg.top().querySelector('[data-action="export-bundle"]').click();
      cfg.overlay=cfg.top();void 0;`);
    assert.deepEqual(await js(`({rows:[...cfg.overlay.querySelectorAll('tbody tr')].map(row=>row.textContent.trim()),all:cfg.overlay.querySelector('[data-role="select-all"]').checked,
      disabled:cfg.overlay.querySelector('[data-action="confirm-export"]').disabled})`), { rows: ['暂无模板'], all: false, disabled: true });
  });

  for (const theme of ['light', 'dark']) await test(`导出模板配置布局（${theme}）：卡片在窗口内；长模板名在名称列内换行、不挤占类型列；勾选框成一列；【导出】在【取消】左侧`, async () => {
    await setup({ width: 1440, height: 900, theme, zoom: 1 });
    await openBundleExport({ longName: true });
    await js(`cfg.overlay.querySelector('.template-channel-row .template-toggle-btn').click();`);
    await layout.settle();
    const geometry = await js(`(()=>{const rect=element=>element.getBoundingClientRect();const card=rect(cfg.overlay.querySelector('.modal-card'));
      const wrapper=cfg.overlay.querySelector('.table-wrapper');const longRow=cfg.box('template',1).closest('tr');
      const name=longRow.cells[1],type=longRow.cells[2];const boxes=[cfg.selectAll,...cfg.overlay.querySelectorAll('tbody input[type="checkbox"]')].map(rect);
      const exportRect=rect(cfg.exportBtn),cancelRect=rect(cfg.overlay.querySelector('[data-action="cancel-export"]'));
      return {insideViewport:card.left>=0&&card.top>=0&&card.right<=innerWidth&&card.bottom<=innerHeight,
        noHorizontalOverflow:wrapper.scrollWidth<=wrapper.clientWidth,
        longNameWraps:rect(name).height>rect(cfg.box('template',2).closest('tr').cells[1]).height&&name.scrollWidth<=name.clientWidth&&rect(name).right<=rect(type).left+1,
        typeOneLine:rect(type).height<=rect(name).height&&type.scrollWidth<=type.clientWidth,
        checkboxColumn:boxes.every(box=>Math.abs(box.left-boxes[0].left)<=1),
        exportLeftOfCancel:exportRect.right<=cancelRect.left&&Math.abs(exportRect.top-cancelRect.top)<=1,
        width:Math.round(card.width)};})()`);
    const { width, ...checks } = geometry;
    assert.deepEqual(checks, { insideViewport: true, noHorizontalOverflow: true, longNameWraps: true, typeOneLine: true, checkboxColumn: true, exportLeftOfCancel: true });
    assert.equal(width, 640);
    await layout.evidence(`template-bundle-export-${theme}`, { geometry });
  });

  // ---------------------------------------------------------------------------
  // v3.2.35「存在Pending账单」（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §4）
  const PENDING_FIELD = '存在Pending账单';
  const PENDING_FEATURES = [{ id: '1', name: '状态码', sourceField: '附言', separator: 'space', length: 4, letterPrefixCount: 4, digitsOnly: false, sample: 'PAID' }];
  const PENDING_CONFIG = {
    identityFields: ['交易日期', '币种'],
    rules: { pending: [{ seq: 1, conditions: [{ field: '附言', op: '等于', value: 'pending' }] }], clear: [], reverse: [{ seq: 1, conditions: [{ field: '附言', op: '等于', value: 'cancel' }] }] }
  };
  async function openPendingMapping({ checked = false, config = null, layoutOptions = null } = {}) {
    await setup(layoutOptions);
    await js(`cfg.tpl={id:9,name:'SCB-GB',headers:['交易日期','金额','币种','附言','对手户名']};
      cfg.handle=cfg.bridge.openModal(()=>cfg.dialogs.createMappingDialog({template:{...cfg.tpl,featureFilters:${JSON.stringify(PENDING_FEATURES)}},pendingBillConfig:${JSON.stringify(config)},
        targetFields:['BillDate','Remark',...${JSON.stringify(PREPROCESS_FIELDS)},...${JSON.stringify(MAIN_ADVANCED_FIELDS)},...${JSON.stringify(SPLIT_FIELDS)}],
        preprocessFields:${JSON.stringify(PREPROCESS_FIELDS)},advancedMappingFields:${JSON.stringify(MAIN_ADVANCED_FIELDS)},billSplitGroupFields:${JSON.stringify(SPLIT_FIELDS)},
        mappings:${JSON.stringify(checked ? [{ templateField: PENDING_FIELD, mappedField: '是', mappedFields: [] }] : [])}})).handle;
      cfg.overlay=cfg.top();
      cfg.pendingRow=()=>cfg.overlay.querySelector('tr[data-template-field="${PENDING_FIELD}"]');
      cfg.pendingBox=()=>cfg.pendingRow().querySelector('.mapping-toggle-checkbox');
      cfg.setPending=checked=>{const box=cfg.pendingBox();box.checked=checked;box.dispatchEvent(new Event('change'));};
      cfg.pendingButtons=()=>[...cfg.pendingRow().querySelectorAll('button')].map(button=>[button.textContent.trim(),button.hidden]);
      cfg.openPending=()=>{cfg.pendingRow().querySelector('.pending-bill-settings-btn').click();cfg.dlg=cfg.top();cfg.identity=cfg.dlg.querySelector('[data-role="identity"]');};
      cfg.pickIdentity=label=>{const option=[...cfg.identity.options].find(item=>item.textContent===label);cfg.identity.value=option.value;cfg.identity.dispatchEvent(new Event('change'));};
      cfg.concat=label=>{const option=[...cfg.dlg.querySelectorAll('.concat-picker-panel label')].find(item=>item.lastElementChild.textContent===label);option.querySelector('input').click();};
      cfg.group=key=>cfg.dlg.querySelector('[data-rule-group="'+key+'"]');
      cfg.cond=(key,label,op,value,index=0)=>{const field=(name)=>cfg.group(key).querySelectorAll('.scenario-config-multi-row')[index].querySelector('[data-multi-field="'+name+'"]');
        const set=(control,next)=>{control.value=next;control.dispatchEvent(new Event(control.tagName==='INPUT'?'input':'change',{bubbles:true}));};
        set(field('field'),[...field('field').options].find(item=>item.textContent===label).value);set(field('op'),op);set(field('value'),value);};
      cfg.savePending=()=>cfg.dlg.querySelector('[data-action="save"]').click();
      cfg.savedPending=()=>cfg.calls.filter(call=>call.name==='mappingSave').map(call=>[call.args[0].mappings.filter(m=>m.templateField==='${PENDING_FIELD}').map(m=>m.mappedField),call.args[0].pendingBillConfig]);
      void 0;`);
  }

  await test('存在Pending账单：默认不勾选、按钮隐藏；勾选后右侧为【设置】【Pending账单记录】，取消勾选隐藏；勾选与设置随映射【保存】提交，【取消】不改设置', async () => {
    await openPendingMapping();
    assert.deepEqual(await js('[cfg.pendingBox().checked,cfg.pendingButtons()]'), [false, [['设置', true], ['Pending账单记录', true]]]);
    await js('cfg.setPending(true);');
    assert.deepEqual(await js('cfg.pendingButtons()'), [['设置', false], ['Pending账单记录', false]]);
    await js('cfg.setPending(false);');
    assert.deepEqual(await js('cfg.pendingButtons()'), [['设置', true], ['Pending账单记录', true]]);
    await openPendingMapping({ checked: true, config: PENDING_CONFIG });
    assert.deepEqual(await js('[cfg.pendingBox().checked,cfg.pendingButtons().map(item=>item[1])]'), [true, [false, false]]);
    await js(`cfg.openPending();cfg.pickIdentity('金额');cfg.dlg.querySelector('[data-action="cancel"]').click();`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
    await js(`cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    assert.deepEqual(await js('cfg.savedPending()'), [[['是'], PENDING_CONFIG]]);
  });

  await test('Pending账单设置：识别字段与判定规则分成两块；识别字段可选源字段、特征值与「需要拼接字段」；判定规则三组，字段含特征值；保存后随映射提交', async () => {
    await openPendingMapping({ checked: true });
    await js('cfg.openPending();');
    assert.deepEqual(await js(`({title:cfg.dlg.querySelector('.dialog-title').textContent,labels:[...cfg.dlg.querySelectorAll('.scenario-config-label')].map(item=>item.firstChild.textContent.trim()),
      groups:[...cfg.dlg.querySelectorAll('.pending-bill-rule-group h4')].map(item=>item.textContent),identity:[...cfg.identity.options].map(item=>item.textContent),
      optgroups:[...cfg.identity.querySelectorAll('optgroup')].map(item=>item.label),fields:[...cfg.group('pending').querySelector('[data-multi-field="field"]').options].map(item=>item.textContent),
      picker:cfg.dlg.querySelector('.concat-field-picker').hidden,actions:[...cfg.dlg.querySelectorAll('.dialog-actions button')].map(item=>item.textContent.trim())})`), {
      title: 'Pending账单设置', labels: ['识别字段', '判定规则'], groups: ['过渡态', '终态（仅消除）', '终态（生成反向账单）'],
      identity: ['请选择字段', '需要拼接字段', '交易日期', '金额', '币种', '附言', '对手户名', '状态码（特征值）'], optgroups: ['源字段', '特征值'],
      fields: ['请选择字段', '交易日期', '金额', '币种', '附言', '对手户名', '状态码（特征值）'], picker: true, actions: ['保存', '取消']
    });
    // 拼接：按勾选顺序
    await js(`cfg.pickIdentity('需要拼接字段');cfg.dlg.querySelector('.concat-picker-trigger').click();cfg.concat('对手户名');cfg.concat('交易日期');void 0;`);
    assert.deepEqual(await js(`[cfg.dlg.querySelector('.concat-field-picker').hidden,cfg.dlg.querySelector('.concat-preview').textContent]`), [false, '对手户名 交易日期']);
    await js(`cfg.cond('pending','状态码（特征值）','等于','PEND');cfg.cond('clear','状态码（特征值）','等于','PAID');cfg.cond('reverse','附言','包含','cancel');cfg.savePending();void 0;`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true, '设置通过校验后回到映射弹窗');
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='mappingSave').length`), 0, '未随【设置】落库');
    // 再次打开回显刚才的草稿
    await js('cfg.openPending();');
    assert.deepEqual(await js(`[cfg.identity.selectedOptions[0].textContent,cfg.dlg.querySelector('.concat-preview').textContent,cfg.group('pending').querySelector('[data-multi-field="field"]').selectedOptions[0].textContent]`),
      ['需要拼接字段', '对手户名 交易日期', '状态码（特征值）']);
    await js(`cfg.dlg.querySelector('.icon-close').click();cfg.overlay.querySelector('[data-action="done"]').click();`); await tick();
    const [[flag, config]] = await js('cfg.savedPending()');
    const feature = config.rules.pending[0].conditions[0].field;
    assert.deepEqual([flag, config.identityFields, feature.charCodeAt(0), feature.endsWith('1'), config.rules.clear[0].conditions[0].value, config.rules.reverse[0].conditions[0]],
      [['是'], ['对手户名', '交易日期'], 0, true, 'PAID', { field: '附言', op: '包含', value: 'cancel' }]);
  });

  await test('Pending账单设置：缺识别字段、过渡态或终态时不能保存；识别字段与判定规则用到同一源字段（含特征值的筛选字段）时指明字段并拦截', async () => {
    await openPendingMapping({ checked: true });
    await js('cfg.openPending();cfg.savePending();');
    const text = await js('cfg.top().textContent');
    ['请选择识别字段', '请设置「过渡态」的判定规则', '请至少设置一种终态的判定规则'].forEach((message) => assert.match(text, new RegExp(message)));
    await js(`cfg.top().querySelector('button.primary-btn,.dialog-actions button').click();`);
    assert.equal(await js('cfg.top()===cfg.dlg'), true, '提示关闭后仍在设置页');
    // 状态取自「附言」提取的特征值，识别字段选「附言」：同一个源字段
    await js(`cfg.pickIdentity('附言');cfg.cond('pending','状态码（特征值）','等于','PEND');cfg.cond('reverse','状态码（特征值）','等于','CANC');cfg.savePending();void 0;`);
    assert.match(await js('cfg.top().textContent'), /识别字段「附言」也用在了判定规则里/);
    await js(`cfg.top().querySelector('button.primary-btn,.dialog-actions button').click();cfg.pickIdentity('对手户名');cfg.savePending();`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
  });

  const PENDING_ROWS = `cfg.pendingRows=(count,section='open')=>Array.from({length:count},(_,index)=>({id:index+1,updatedAt:'2026-12-18T01:00:0'+(index%10)+'.000Z',billDate:'2026-12-18',merchantId:'ACC-DEMO-'+(index+1),currency:'USD',creditAmount:'100',debitAmount:'',
    identityLabel:'TX-'+(index+1),pendingStateText:'pending',finalStateText:section==='open'?'':'cancel',reversalDate:section==='open'?'':'2026-12-20',stateKey:section==='open'?(index?'open':'review'):'reversed',
    stateText:section==='open'?(index?'等待终态':'需核对'):'已冲销',note:section==='open'&&!index?'收支金额、账户或币种与记录不一致':'',recordedAtText:'2026-12-18 09:00',resolvedAtText:section==='open'?'':'2026-12-20 09:00'}));void 0;`;
  async function openPendingRecords({ rows = 2, layoutOptions = null } = {}) {
    await openPendingMapping({ checked: true, config: PENDING_CONFIG, layoutOptions });
    await js(PENDING_ROWS);
    await js(`cfg.next.pendingList={status:'success',total:${rows},rows:cfg.pendingRows(${Math.min(rows, 200)})};cfg.pendingRow().querySelector('.pending-bill-records-btn').click();
      cfg.rec=cfg.top();cfg.headers=()=>[...cfg.rec.querySelectorAll('thead th')].map(item=>item.textContent);cfg.nav=label=>[...cfg.rec.querySelectorAll('[data-section]')].find(item=>item.textContent===label).click();
      cfg.act=(index,label)=>[...cfg.rec.querySelectorAll('tbody tr')[index].querySelectorAll('button')].find(item=>item.textContent===label).click();cfg.queries=()=>cfg.calls.filter(call=>call.name==='pendingList').map(call=>call.args[0]);void 0;`);
    await tick();
  }

  await test('Pending账单记录：左侧两栏、右上日期与查询、底部导出与返回；切栏与筛选按条件查询，滚动续载，空列表时【导出】不可用', async () => {
    await openPendingRecords({ rows: 201 });
    assert.deepEqual(await js(`({nav:[...cfg.rec.querySelectorAll('[data-section]')].map(item=>[item.textContent,item.classList.contains('active')]),headers:cfg.headers(),count:cfg.rec.querySelector('[data-role="count"]').textContent,
      states:[...cfg.rec.querySelectorAll('tbody tr')].slice(0,2).map(row=>row.querySelector('.amazon-inbounds-state').textContent),footer:[...cfg.rec.querySelectorAll('.dialog-actions button')].map(item=>[item.textContent,item.disabled])})`), {
      nav: [['未消除', true], ['已消除', false]], headers: ['账单日期', '账户号', '币种', '收入', '支出', '识别值', '过渡态的值', '记录时间', '状态', '操作'],
      count: '共 201 条，已显示 200 条', states: ['需核对', '等待终态'], footer: [['导出', false], ['返回', false]]
    });
    await js(`cfg.next.pendingList={status:'success',total:201,rows:[{...cfg.pendingRows(1)[0],id:201}]};cfg.rec.querySelector('[data-role="scroller"]').dispatchEvent(new Event('scroll'));`); await tick();
    assert.deepEqual(await js(`[cfg.rec.querySelectorAll('tbody tr').length,cfg.queries().at(-1).offset]`), [201, 200]);
    await js(`cfg.next.pendingList={status:'success',total:1,rows:cfg.pendingRows(1,'resolved')};cfg.nav('已消除');`); await tick();
    assert.deepEqual(await js(`[cfg.headers().slice(6,10),cfg.rec.querySelector('tbody tr').cells[6].textContent,cfg.rec.querySelector('.amazon-inbounds-state').textContent]`),
      [['状态变化', '变更时间', '反向账单日期', '处理结果'], 'pending → cancel', '已冲销']);
    await js(`{const date=cfg.rec.querySelector('[data-field="date"]');date.value='2026-12-19';date.dispatchEvent(new Event('change'));}`); await tick();
    await js(`{const search=cfg.rec.querySelector('[data-field="search"]');search.value='TX-9';search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));}`); await tick();
    assert.deepEqual(await js('cfg.queries().at(-1)'), { templateId: 9, status: 'resolved', date: '2026-12-19', query: 'TX-9', offset: 0, limit: 200 });
    assert.deepEqual(await js(`[cfg.rec.querySelector('.amazon-inbounds-empty').textContent,cfg.rec.querySelector('[data-action="export"]').disabled]`), ['没有符合条件的记录', true]);
    await js(`cfg.rec.querySelector('[data-action="return"]').click();`);
    assert.equal(await js('cfg.top()===cfg.overlay'), true);
  });

  await test('Pending账单记录：【查看】并排两份明细；【导出】按当前筛选；【标记已处理】先确认，取消不提交，失败给出原因；导出期间不能关闭', async () => {
    await openPendingRecords();
    await js(`cfg.next.pendingGet={status:'success',record:{stateText:'已冲销',note:'已变为终态，已生成反向明细',reversalDate:'2026-12-20',recordedAtText:'2026-12-18 09:00',resolvedAtText:'2026-12-20 09:00'},fields:['流水号','状态'],
      pendingRow:{流水号:'TX-1',状态:'pending'},finalRow:{流水号:'TX-1',状态:'cancel'}};cfg.act(0,'查看');`); await tick();
    assert.deepEqual(await js(`[...cfg.top().querySelectorAll('tbody tr')].map(row=>[row.classList.contains('is-changed'),...[...row.cells].map(cell=>cell.textContent)])`),
      [[false, '流水号', 'TX-1', 'TX-1'], [true, '状态', 'pending', 'cancel']]);
    await js(`cfg.top().querySelector('[data-action="return"]').click();cfg.exporting=cfg.defer();cfg.next.pendingExport=cfg.exporting;cfg.rec.querySelector('[data-action="export"]').click();cfg.rec.querySelector('.icon-close').click();`);
    assert.deepEqual(await js(`[cfg.top()===cfg.rec,cfg.rec.querySelector('[data-action="return"]').disabled]`), [true, true]);
    await js(`cfg.exporting.resolve({status:'success',filePath:'/导出/记录.xlsx',rowCount:2});`); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='pendingExport').map(call=>call.args[0])`), [{ templateId: 9, status: 'open', date: '', query: '' }]);
    await js(`if(cfg.top()!==cfg.rec)cfg.top().querySelector('.dialog-actions button').click();cfg.act(1,'标记已处理');`);
    assert.match(await js('cfg.top().textContent'), /TX-2.*标记为已处理/);
    const press = (label) => js(`[...cfg.top().querySelectorAll('.dialog-actions button')].find(item=>item.textContent.trim()==='${label}').click();`);
    await press('取消'); await tick();
    assert.equal(await js(`cfg.calls.filter(call=>call.name==='pendingHandle').length`), 0);
    await js(`cfg.next.pendingHandle={status:'error',message:'记录已变化，请刷新'};cfg.act(1,'标记已处理');`);
    await press('标记已处理'); await tick();
    assert.deepEqual(await js(`cfg.calls.filter(call=>call.name==='pendingHandle').map(call=>call.args[0])`), [{ id: 2, updatedAt: '2026-12-18T01:00:01.000Z' }]);
    assert.match(await js('cfg.top().textContent'), /记录已变化，请刷新/);
  });

  for (const theme of ['light', 'dark']) await test(`Pending账单设置与记录布局（${theme}）：弹窗在窗口内，记录表操作列完整可见，长识别值不撑宽其他列`, async () => {
    const layoutOptions = { width: 1180, height: 760, theme, zoom: 1 };
    await openPendingMapping({ checked: true, config: PENDING_CONFIG, layoutOptions });
    await js('cfg.openPending();'); await layout.settle();
    const settings = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),card=rect(cfg.dlg.querySelector('.modal-card')),body=cfg.dlg.querySelector('.dialog-body');
      return {inside:card.left>=0&&card.top>=0&&card.right<=innerWidth&&card.bottom<=innerHeight,noOverflow:body.scrollWidth<=body.clientWidth,
        labelLeftOfRules:rect(cfg.dlg.querySelectorAll('.scenario-config-label')[1]).right<=rect(cfg.group('pending')).left+1};})()`);
    assert.deepEqual(settings, { inside: true, noOverflow: true, labelLeftOfRules: true });
    await layout.evidence(`pending-bill-settings-${theme}`, { settings });
    await openPendingRecords({ rows: 30, layoutOptions });
    await js(`cfg.rec.querySelector('tbody tr .pending-bill-identity').textContent='LONG-'.repeat(40);`); await layout.settle();
    const records = await js(`(()=>{const rect=element=>element.getBoundingClientRect(),card=rect(cfg.rec.querySelector('.modal-card')),pane=rect(cfg.rec.querySelector('[data-role="scroller"]'));
      const buttons=[...cfg.rec.querySelectorAll('tbody tr:first-child [data-row-action]')].map(rect);
      return {inside:card.left>=0&&card.top>=0&&card.right<=innerWidth&&card.bottom<=innerHeight,actionsVisible:buttons.every(item=>item.left>=pane.left&&item.right<=pane.right+1),oneLine:Math.abs(buttons[0].top-buttons[1].top)<=1};})()`);
    assert.deepEqual(records, { inside: true, actionsVisible: true, oneLine: true });
    await layout.evidence(`pending-bill-records-${theme}`, { records });
  });

};
