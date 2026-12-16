'use strict';

module.exports = async ({ js, load, reset, assert, test }) => {
  async function setup() {
    await reset(`<div id="modalRoot"></div>
      <section id="fixtureVccPanel"><button id="vccFinancialOpImportBtn"></button><button id="vccFinancialOpRunBtn"></button>
      <button id="vccFinancialOpExportBtn"></button><button id="vccFinancialOpDataManagerBtn"></button>
      <div id="vccFinancialOpStatusBox"><span class="status-box-text"></span></div>
      </section><section id="fixturePositionPanel"><select id="positionReconciliationFunctionSelect"><option value="position-fund-nature-check">性质</option></select>
      <button id="positionReconciliationRunBtn"></button><button id="positionReconciliationTableManagerBtn"></button>
      <button id="positionReconciliationLinkedTableManagerBtn"></button><button id="positionReconciliationConfigBtn"></button>
      <button id="positionReconciliationExportBtn"></button><div id="positionReconciliationStatusBox"><span class="status-box-text"></span></div></section>`);
    await js(`window.fixture = {
      counts: { months: 0, imports: 0, archived: 0 },
      deferred() { let resolve, reject; const promise = new Promise((yes, no) => {resolve=yes; reject=no;}); return {promise, resolve, reject}; },
      node() { const overlay=document.createElement('div'); overlay.className='modal-overlay'; overlay.innerHTML='<section class="modal-card"><button>替代页</button></section>'; return overlay; },
      tick: () => new Promise(resolve => setTimeout(resolve, 0)),
      clickText(text, root=document.getElementById('modalRoot')) { const button=[...root.querySelectorAll('button')].find(item=>item.textContent===text); if(!button)throw new Error('Missing button '+text); button.click(); }
    };
    window.desktopApi = { previewCapture: true, app: { reportLog(){} }, vccFinancialOp: {
      listArchivedResultMonths: async()=>{fixture.counts.archived++;return [];},
      listImportMonths: async()=>{fixture.counts.months++;return fixture.months?.promise || [];},
      listImportRecords: async()=>[], listOverview: async()=>[], listRunOverview: async()=>[],
      listDeleteTargets: async()=>({status:'success',targets:[]}),
      previewDatasetExport: async()=>({status:'success',exportable:true,dataCount:10})
    }};
    void 0;`);
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await load('src/renderer-position-reconciliation.js');
    await js(`fixture.dialogs = window.__createTestRendererDialogs({ state:{}, elements:{ modalRoot:document.getElementById('modalRoot') },
      desktopApi:window.desktopApi, modalBridge:window.__rendererModalBridge });
      fixture.ui=window.__positionReconciliation.createPositionReconciliationUI({panel:document.getElementById("fixturePositionPanel"),
        modalHost:window.__rendererModalHost,modalBridge:window.__rendererModalBridge,
        createAlertDialog:fixture.dialogs.createAlertDialog}); void 0;`);
    await load('src/shared/vcc-review-projection.js');
    await load('src/shared/vcc-financial-op-difference.js');
    await load('src/renderer-vcc-financial-op.js');
    await js(`fixture.vcc=window.__vccFinancialOpController.createVccFinancialOpController({
      api:window.desktopApi.vccFinancialOp,panel:document.getElementById('fixtureVccPanel'),
      modalHost:window.__rendererModalHost,differenceApi:window.__vccFinancialOpDifference,
      reviewProjection:window.__vccReviewProjection,previewEnabled:true});
      fixture.beforeEnter={...fixture.counts}; Promise.all([fixture.ui.enter(),fixture.vcc.enter()]);`);
  }

  await test('VCC 月份 Promise 在公共替换后恰好以取消收尾', async () => {
    await setup();
    const result = await js(`(async()=>{
      let settlements=0; const pending=window.__vccFinancialOpPreview.openRunMonth().then(value=>{settlements++;return value;});
      const old=window.__rendererModalHost.getTop();
      const opened=window.__rendererModalBridge.openModal(()=>fixture.node(),{owner:'another-domain'});
      const value=await pending;
      old.close(); await fixture.tick();
      return {value,settlements,status:opened.status,count:document.getElementById('modalRoot').children.length};
    })()`);
    assert.deepEqual(result, { value: null, settlements: 1, status: 'opened', count: 1 });
  });

  await test('VCC 根入口被忙碌窗口拒绝时不发列表 IPC、不构建窗口', async () => {
    await setup();
    const result = await js(`(async()=>{
      const busy=window.__rendererModalHost.openRoot(()=>{const overlay=fixture.node();return {overlay,dialog:overlay.firstElementChild,canClose:()=>false};},{owner:'busy'});
      document.getElementById('vccFinancialOpDataManagerBtn').click();
      document.getElementById('vccFinancialOpRunBtn').click();
      await fixture.tick();
      return {months:fixture.counts.months,owner:window.__rendererModalHost.getTop().owner,count:document.getElementById('modalRoot').children.length};
    })()`);
    assert.deepEqual(result, { months: 0, owner: 'busy', count: 1 });
  });

  await test('VCC 管理读取晚到后不更新旧节点或重开弹窗', async () => {
    await setup();
    const result = await js(`(async()=>{
      fixture.months=fixture.deferred(); document.getElementById('vccFinancialOpDataManagerBtn').click();
      const old=document.getElementById('modalRoot').firstElementChild;
      const before=old.innerHTML;
      window.__rendererModalBridge.openModal(()=>fixture.node(),{owner:'another-domain'});
      fixture.months.resolve(['2026-06']); await fixture.tick(); await fixture.tick();
      return {unchanged:old.innerHTML===before,connected:old.isConnected,owner:window.__rendererModalHost.getTop().owner,errors:window.__testErrors};
    })()`);
    assert.deepEqual(result, { unchanged: true, connected: false, owner: 'another-domain', errors: [] });
  });

  await test('VCC 真实结果导出忙碌时拒绝根替换，强制销毁退订一次', async () => {
    await setup();
    const result = await js(`(async()=>{
      fixture.export=fixture.deferred();let subscribe=0,unsubscribe=0;
      window.desktopApi.vccFinancialOp.exportReviewTable=()=>fixture.export.promise;
      window.desktopApi.vccFinancialOp.onOperationProgress=()=>{subscribe++;return ()=>unsubscribe++;};
      fixture.review=window.__vccFinancialOpPreview.openResult();
      document.querySelector('[data-action="export-review"]').click();await fixture.tick();
      const blocked=window.__rendererModalBridge.openModal(()=>fixture.node(),{owner:'another-domain'});
      window.__rendererModalHost.dispose();await fixture.review;
      fixture.export.resolve({status:'cancelled'});await fixture.tick();await fixture.tick();
      return {blocked:blocked.status,subscribe,unsubscribe,count:document.getElementById('modalRoot').children.length,errors:window.__testErrors};
    })()`);
    assert.deepEqual(result, { blocked: 'blocked', subscribe: 1, unsubscribe: 1, count: 0, errors: [] });
  });

  await test('VCC 预览定时选项在弹窗关闭时停止且只返回快照', async () => {
    await setup();
    const result = await js(`(async()=>{
      const pending=window.__vccFinancialOpPreview.openDeleteFirstMonth();
      const old=document.getElementById('modalRoot').firstElementChild;
      const before=old.innerHTML;
      window.__rendererModalHost.closeTop();
      const snapshot=await pending;await fixture.tick();
      return {snapshot,unchanged:before===old.innerHTML,count:document.getElementById('modalRoot').children.length};
    })()`);
    assert.deepEqual(result, { snapshot: { modalPresent: false }, unchanged: true, count: 0 });
  });

  await test('VCC 解归档成功后的父窗刷新晚到不能复活告警', async () => {
    await setup();
    const result = await js(`(async()=>{
      await window.__vccFinancialOpPreview.openDataManager();
      window.desktopApi.vccFinancialOp.previewUnarchive=async()=>({status:'success',canUnarchive:true,previewToken:'token',taskGeneration:2});
      window.desktopApi.vccFinancialOp.unarchiveMonth=async()=>({status:'success',targetMonth:'2026-06'});
      fixture.archives=fixture.deferred();window.desktopApi.vccFinancialOp.listArchivedResultMonths=()=>fixture.archives.promise;
      document.querySelector('[data-action="unarchive"]').click();await fixture.tick();await fixture.tick();
      const checkbox=document.querySelector('[data-field="archive-picker-confirm"]');checkbox.checked=true;checkbox.dispatchEvent(new Event('change'));
      document.querySelector('[data-action="archive-picker-confirm"]').click();await fixture.tick();
      window.__rendererModalBridge.openModal(()=>fixture.node(),{owner:'another-domain'});
      fixture.archives.resolve([]);await fixture.tick();await fixture.tick();
      return {owner:window.__rendererModalHost.getTop().owner,count:document.getElementById('modalRoot').children.length,errors:window.__testErrors};
    })()`);
    assert.deepEqual(result, { owner: 'another-domain', count: 1, errors: [] });
  });

  await test('Position 占位按钮只弹后续开放提示，重复 enter 不累积监听，离开时关闭提示', async () => {
    await setup();
    const result = await js(`(async()=>{
      const root=document.getElementById('modalRoot');
      const entered=fixture.ui.enter().status;fixture.ui.enter();
      const labels=[];
      for (const id of ['positionReconciliationRunBtn','positionReconciliationTableManagerBtn','positionReconciliationLinkedTableManagerBtn','positionReconciliationConfigBtn','positionReconciliationExportBtn']) {
        document.getElementById(id).click();await fixture.tick();
        labels.push({count:root.children.length,text:root.textContent.replace(/\\s+/g,'')});
        window.__rendererModalHost.getTop().close();await fixture.tick();
      }
      document.getElementById('positionReconciliationRunBtn').click();await fixture.tick();
      const owner=window.__rendererModalHost.getTop().owner;const open=root.children.length;
      const left=fixture.ui.leave().status;await fixture.tick();const afterLeave=root.children.length;
      document.getElementById('positionReconciliationRunBtn').click();await fixture.tick();
      return {entered,labels,owner,open,left,afterLeave,inactive:root.children.length,status:document.getElementById('positionReconciliationStatusBox').textContent,errors:window.__testErrors};
    })()`);
    assert.equal(result.entered,'ready');
    assert.deepEqual(result.labels.map(item=>item.count),[1,1,1,1,1]);
    for (const [index,name] of ['开始运行','对账数据管理','链接表管理','对账配置管理','结果确认'].entries()) {
      assert.ok(result.labels[index].text.includes(`「${name}」功能将在后续版本开放，敬请期待。`),result.labels[index].text);
    }
    assert.deepEqual({owner:result.owner,open:result.open,left:result.left,afterLeave:result.afterLeave,inactive:result.inactive,status:result.status,errors:result.errors},
      {owner:'position-reconciliation-process',open:1,left:'left',afterLeave:0,inactive:0,status:'',errors:[]});
  });

  await test('Position 占位与 VCC 工厂构造不读 Main，重复 enter 不累积按钮监听，dispose 后按钮无效', async () => {
    await setup();
    const result = await js(`(async()=>{
      const initial=fixture.beforeEnter.archived;
      await fixture.ui.enter();await fixture.vcc.enter();
      fixture.ui.dispose();fixture.vcc.dispose();
      const before=JSON.stringify(fixture.counts);
      document.getElementById('vccFinancialOpDataManagerBtn').click();document.getElementById('positionReconciliationTableManagerBtn').click();
      await fixture.tick();
      return {initial,noCalls:before===JSON.stringify(fixture.counts),count:document.getElementById('modalRoot').children.length,position:(await fixture.ui.enter()).status,vcc:(await fixture.vcc.enter()).status,errors:window.__testErrors};
    })()`);
    assert.deepEqual(result,{initial:0,noCalls:true,count:0,position:'stale',vcc:'stale',errors:[]});
  });

  await test('VCC A/B/A 旧归档状态不关闭新的导出入口；busy 月份执行阻止导航', async () => {
    await setup();
    const result = await js(`(async()=>{
      fixture.first=fixture.deferred();fixture.second=fixture.deferred();let reads=0;
      window.desktopApi.vccFinancialOp.listArchivedResultMonths=()=>++reads===1?fixture.first.promise:fixture.second.promise;
      const old=fixture.vcc.enter();fixture.vcc.leave();const latest=fixture.vcc.enter();
      fixture.second.resolve([{targetMonth:'2026-08',runId:11}]);await latest;
      fixture.first.resolve([]);const late=await old;
      const exportDisabled=document.getElementById('vccFinancialOpExportBtn').disabled;
      await fixture.vcc.preview.openUnarchiveExecuting();const left=fixture.vcc.leave();fixture.vcc.dispose();
      return {late:late.status,exportDisabled,left:left.status,count:document.getElementById('modalRoot').children.length,errors:window.__testErrors};
    })()`);
    assert.deepEqual(result,{late:'stale',exportDisabled:false,left:'blocked',count:0,errors:[]});
  });

  await test('VCC 新访问早于后台文件识别完成，只重读当前归档状态，不续开旧导入确认', async () => {
    await setup();
    const result = await js(`(async()=>{
      fixture.picking=fixture.deferred();window.desktopApi.vccFinancialOp.pickFiles=()=>fixture.picking.promise;
      let stop=0;window.desktopApi.vccFinancialOp.onImportProgress=()=>()=>stop++;
      const importing=fixture.vcc.commands.import();document.querySelector('[data-field="import-year"]').value=String(new Date().getFullYear());document.querySelector('[data-field="import-month"]').value='09';document.querySelector('[data-action="confirm"]').click();await fixture.tick();
      const left=fixture.vcc.leave();await fixture.vcc.enter();
      fixture.picking.resolve({status:'error',message:'旧识别失败'});await importing;await fixture.tick();
      return {left:left.status,stop,archived:fixture.counts.archived,disabled:document.getElementById('vccFinancialOpImportBtn').disabled,label:document.getElementById('vccFinancialOpImportBtn').textContent,count:document.getElementById('modalRoot').children.length,status:document.getElementById('vccFinancialOpStatusBox').textContent,errors:window.__testErrors};
    })()`);
    assert.equal(result.left,'left');assert.equal(result.stop,1);assert.equal(result.archived,3);
    assert.equal(result.disabled,false);assert.equal(result.label,'导入文件');assert.equal(result.count,0);
    assert.doesNotMatch(result.status,/旧识别失败/);assert.deepEqual(result.errors,[]);
  });

  for (const [label,hook,method,selector] of [
    ['删除','openDeleteResult','deleteDataTarget','confirm-delete'],
    ['数据导出','openExport','exportDataset','confirm-export']
  ]) {
    await test(`VCC ${label}窗口强制销毁并重进后，后台完成释放busy且不续开旧弹窗`, async () => {
      await setup();
      const result = await js(`(async()=>{
        fixture.work=fixture.deferred();let submitted=0,cancelled=0;
        window.desktopApi.vccFinancialOp['${method}']=()=>{submitted++;return fixture.work.promise;};
        window.desktopApi.vccFinancialOp.cancelTask=async()=>{cancelled++;return {status:'cancelled'};};
        await fixture.vcc.preview['${hook}']();document.querySelector('[data-action="${selector}"]').click();await fixture.tick();
        const blocked=fixture.vcc.leave();window.__rendererModalHost.getTop().dispose();
        const left=fixture.vcc.leave();await fixture.vcc.enter();
        fixture.work.resolve({status:'success',targetMonth:'2026-06'});await fixture.tick();await fixture.tick();
        return {blocked:blocked.status,left:left.status,submitted,cancelled,importDisabled:document.getElementById('vccFinancialOpImportBtn').disabled,runDisabled:document.getElementById('vccFinancialOpRunBtn').disabled,count:document.getElementById('modalRoot').children.length,errors:window.__testErrors};
      })()`);
      assert.deepEqual(result,{blocked:'blocked',left:'left',submitted:1,cancelled:0,importDisabled:false,runDisabled:false,count:0,errors:[]});
    });
  }

  await test('期初余额漏填：必填提示在固定底栏里，焦点落到第一个空的币种', async () => {
    await setup();
    const result = await js(`(async()=>{
      window.__vccFinancialOpPreview.openOpening();
      const dialog=document.querySelector('.vcc-fin-op-opening-dialog'),inputs=[...dialog.querySelectorAll('[data-opening-currency]')];
      inputs.forEach((input,index)=>{input.value=index===4?' ':'0';});
      const error=dialog.querySelector('[data-role="error"]'),before=error.hidden;
      dialog.querySelector('[data-action="initialize"]').click();await fixture.tick();
      return {before,hidden:error.hidden,text:error.textContent,inFooter:error.parentElement.parentElement===dialog&&error.parentElement.classList.contains('dialog-actions'),
        focused:inputs.indexOf(document.activeElement),open:dialog.isConnected,errors:window.__testErrors};
    })()`);
    assert.deepEqual(result,{before:true,hidden:false,text:'九个币种余额均需填写，零余额请填写 0',inFooter:true,focused:4,open:true,errors:[]});
  });

  await test('数据管理栏目读取失败：错误放进可滚动的错误区，不按空状态显示', async () => {
    await setup();
    const result = await js(`(async()=>{
      window.desktopApi.vccFinancialOp.listImportMonths=async()=>['2026-06'];
      window.desktopApi.vccFinancialOp.listImportRecords=async()=>{throw new Error('读取失败 '+'长路径/'.repeat(200));};
      window.desktopApi.vccFinancialOp.dataManagerOverview=async()=>({status:'error',message:'读取失败 '+'长路径/'.repeat(200)});
      document.getElementById('vccFinancialOpDataManagerBtn').click();
      for(let i=0;i<20&&!document.querySelector('.vcc-fin-op-manager-load-error');i++)await fixture.tick();
      const box=document.querySelector('.vcc-fin-op-manager-content > .vcc-fin-op-manager-load-error');
      return {shown:Boolean(box&&box.textContent.includes('读取失败')),empty:Boolean(document.querySelector('.vcc-fin-op-manager-content > .vcc-fin-op-empty')),errors:window.__testErrors};
    })()`);
    assert.deepEqual(result,{shown:true,empty:false,errors:[]});
  });

};
