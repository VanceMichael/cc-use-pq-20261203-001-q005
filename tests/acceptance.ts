
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { application } from '../src/http.js';
import { listen, shutdown } from './client.js';
import { Store } from '../src/store.js';

const t=(hour:number)=>'2026-12-03T'+String(hour).padStart(2,'0')+':00:00Z';
const home=mkdtempSync(join(tmpdir(),'depot-demo-'));
const filename=join(home,'duty.sqlite');
const store=new Store(filename,()=>new Date(t(6)));
const server=application(store);
try {
  const url=await listen(server);
  let last=0;
  const act=async(command:Record<string,unknown>)=>{
    const response=await fetch(url+'/api/commands',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({key:'demo-'+last,ifRevision:last,command}),
    });
    const result=await response.json();
    assert.equal(response.status,201,JSON.stringify(result));
    last=result.acknowledgement.revision;
    return result.acknowledgement.result;
  };
  await act({type:'site.register',site:'depot-a',label:'北仓',kind:'depot',destination:'general'});
  await act({type:'site.register',site:'outlet-a',label:'临时安置点',kind:'distribution',destination:'shelter'});
  await act({type:'article.register',article:'water',label:'饮用水',kind:'drinking-water',unit:'箱',minimumSecondsAtDelivery:3600});
  await act({type:'lot.receive',lot:'water-01',depot:'depot-a',article:'water',donatedBy:'社区捐赠',
    expiresAt:t(12),allowed:['shelter'],quantity:20,condition:'available'});
  await act({type:'demand.open',demand:'need-a',destination:'outlet-a',due:t(11),notes:'当班饮用水补充',
    lines:[{line:'supply',article:'water',quantity:12}]});
  await act({type:'shipment.reserve',shipment:'truck-a',demand:'need-a',depot:'depot-a',plannedArrival:t(9),
    selection:[{line:'supply',quantity:12}],partial:false});
  await act({type:'shipment.depart',shipment:'truck-a',carrier:'模拟承运',loadLabel:'load-a'});
  const processed=await act({type:'shipment.receipt',shipment:'truck-a',receipt:'proof-a',receiver:'outlet-a',
    lines:[{line:'line-1',accepted:9,refused:2,missing:1,reason:'damaged'}]});
  assert.equal(processed.demand.lines[0].delivered,9);
  assert.equal(processed.demand.lines[0].committed,0);
  await act({type:'shipment.close',shipment:'truck-a'});
  await act({type:'shipment.recover',shipment:'truck-a',line:'line-1',quantity:1,note:'在车厢中找到，等待就地处理'});
  const state=await fetch(url+'/api/lots/water-01').then(r=>r.json());
  assert.equal(state.value.lot.held,3);
  assert.equal(state.value.lot.lost,0);
  assert.equal(state.value.lot.available,8);
  const journal=await fetch(url+'/api/stock-flow?'+new URLSearchParams({lot:'water-01',from:t(5),until:t(10)})).then(r=>r.json());
  assert.equal(journal.closing.delivered,9);
  assert.equal(journal.closing.held,3);
  assert.equal(journal.closing.total,20);
  // ── 包装层级跨班办理：同批三箱 + 散件，先留一箱原封承诺，再拆两箱（含损坏与少于标示），
  //    散件不足继续补货；最后原封箱与同批散件分别签收，并经 HTTP 追开箱依据与剩余。 ──
  const getJson=async(path:string)=>{
    const response=await fetch(url+path);
    return {status:response.status,body:await response.json() as Record<string,any>};
  };
  const postRaw=async(command:Record<string,unknown>,key:string)=>{
    const response=await fetch(url+'/api/commands',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({key,ifRevision:last,command})});
    return {status:response.status,body:await response.json() as {error?:string;message?:string}};
  };

  await act({type:'site.register',site:'pq-depot',label:'跨班生活用品仓',kind:'depot',destination:'general'});
  await act({type:'site.register',site:'pq-hand',label:'带货交接点',kind:'distribution',destination:'general'});
  await act({type:'site.register',site:'pq-small',label:'临时小站',kind:'distribution',destination:'shelter'});
  await act({type:'article.register',article:'pq-daily',label:'生活日用品',kind:'shelter-supply',
    unit:'件',minimumSecondsAtDelivery:0,caseUnit:'箱',caseContent:24});
  const received=await act({type:'lot.receive',lot:'pq-batch-001',depot:'pq-depot',article:'pq-daily',
    donatedBy:'同一批统捐生活用品',expiresAt:t(20),allowed:['general','shelter'],quantity:76,
    condition:'available',packing:{cases:['pq-case-keep','pq-case-open','pq-case-refill'],loose:4}});
  assert.equal(received.cases.length,3);

  // 1) 先保留一箱原封货，按带货标签发给跨班交接点，原封签收后单独履约。
  await act({type:'demand.open',demand:'pq-need-box',destination:'pq-hand',due:t(14),
    notes:'下一班按带货标签接收原封整箱',lines:[{line:'pq-box-line',article:'pq-daily',quantity:24}]});
  const boxReserve=await act({type:'shipment.reserve',shipment:'pq-ship-box',demand:'pq-need-box',
    depot:'pq-depot',plannedArrival:t(9),
    selection:[{line:'pq-box-line',quantity:24,cases:['pq-case-keep']}],partial:false});
  assert.equal(boxReserve.shipment.lines[0].packing.caseId,'pq-case-keep');
  assert.equal(boxReserve.shipment.lines[0].quantity,24);
  await act({type:'shipment.depart',shipment:'pq-ship-box',carrier:'跨班承运车',loadLabel:'pq-load-shift-001'});
  const boxReceipt=await act({type:'shipment.receipt',shipment:'pq-ship-box',receipt:'pq-proof-box',
    receiver:'pq-hand',lines:[{line:'line-1',accepted:24,refused:0,missing:0,settlement:'sealed'}]});
  assert.equal(boxReceipt.demand.lines[0].delivered,24);
  assert.equal(boxReceipt.demand.status,'fulfilled');
  await act({type:'shipment.close',shipment:'pq-ship-box'});
  const keptCase=await getJson('/api/cases/pq-case-keep');
  assert.equal(keptCase.body.value.case.state,'sealed-received');
  assert.equal(keptCase.body.value.case.shipment,'pq-ship-box');
  const boxShip=await getJson('/api/shipments/pq-ship-box');
  assert.equal(boxShip.body.value.shipment.lines[0].packing.mode,'sealed');
  assert.equal(boxShip.body.value.receipts[0].lines[0].settlement,'sealed');

  // 2) 临时小站开散件需求。库内只有 4 件散件时，整单散件预留必须报缺口，不得动用原封箱。
  await act({type:'demand.open',demand:'pq-need-loose',destination:'pq-small',due:t(15),
    notes:'临时小站需要散件',lines:[{line:'pq-loose-line',article:'pq-daily',quantity:40}]});
  const looseGuard=await postRaw({type:'shipment.reserve',shipment:'pq-ship-loose-guard',
    demand:'pq-need-loose',depot:'pq-depot',plannedArrival:t(10),
    selection:[{line:'pq-loose-line',quantity:40}],partial:false},'pq-guard-loose');
  assert.equal(looseGuard.status,409);
  assert.equal(looseGuard.body.error,'SHORTFALL');
  // 已完整承诺并原封签收的箱不能被临时拆给别站。
  const keepOpenGuard=await postRaw({type:'case.open',opening:'pq-guard-open-kept',case:'pq-case-keep',
    counted:24,damages:[],reason:'试图拆已签收的原封箱'},'pq-guard-open-kept');
  assert.equal(keepOpenGuard.status,409);
  assert.equal(keepOpenGuard.body.error,'CASE_NOT_CALLABLE');

  // 3) 安排拆第一箱：标示 24，实点 24，其中 2 件确认损坏 → 22 件可用散件、2 件隔离。
  const open1=await act({type:'case.open',opening:'pq-open-1',case:'pq-case-open',counted:24,
    damages:[{item:'pq-daily',quantity:2,reason:'外箱挤压，两件确认损坏'}],
    reason:'小站散件短缺，拆可调箱 pq-case-open 核对',demand:'pq-need-loose'});
  assert.deepEqual([open1.opening.declared,open1.opening.counted,open1.opening.damaged,
    open1.opening.usable,open1.opening.short],[24,24,2,22,0]);
  assert.ok(open1.exception);

  // 4) 散件仍不够（4+22=26 < 40），再拆第二箱补货：少于标示 4 件，且 2 件损坏；
  //    只用实际可用的 18 件，差额 4 进损耗，不送不添库存。
  const open2=await act({type:'case.open',opening:'pq-open-2',case:'pq-case-refill',counted:20,
    damages:[{item:'pq-daily',quantity:2,reason:'标示24实点20，其中2件压坏'}],
    reason:'第一次拆箱后散件仍不足，再拆可调箱 pq-case-refill',demand:'pq-need-loose'});
  assert.deepEqual([open2.opening.counted,open2.opening.damaged,open2.opening.usable,open2.opening.short],
    [20,2,18,4]);

  // 5) 同批散件凑足 40 件后单独发运、签收履约。
  const looseReserve=await act({type:'shipment.reserve',shipment:'pq-ship-loose',demand:'pq-need-loose',
    depot:'pq-depot',plannedArrival:t(10),
    selection:[{line:'pq-loose-line',quantity:40}],partial:false});
  assert.equal(looseReserve.shortfalls.length,0);
  assert.equal(looseReserve.shipment.lines[0].lot,'pq-batch-001');
  assert.equal(looseReserve.shipment.lines[0].packing,null);
  assert.equal(looseReserve.shipment.lines[0].quantity,40);
  await act({type:'shipment.depart',shipment:'pq-ship-loose',carrier:'散件配送员',loadLabel:'pq-load-loose-001'});
  const looseReceipt=await act({type:'shipment.receipt',shipment:'pq-ship-loose',receipt:'pq-proof-loose',
    receiver:'pq-small',lines:[{line:'line-1',accepted:40,refused:0,missing:0}]});
  assert.equal(looseReceipt.demand.lines[0].delivered,40);
  assert.equal(looseReceipt.demand.status,'fulfilled');
  await act({type:'shipment.close',shipment:'pq-ship-loose'});
  // 确认损坏的 4 件经隔离记录就地销毁，全程可查。
  await act({type:'exception.decide',exception:open1.exception,quantity:2,decision:'dispose',note:'损坏物品复核后销毁'});
  await act({type:'exception.decide',exception:open2.exception,quantity:2,decision:'dispose',note:'损坏物品复核后销毁'});

  // 6) 出库后现场开验签收：另一只同批外的箱在小站现场拆验，区分原封签收与散件收下。
  await act({type:'lot.receive',lot:'pq-batch-site',depot:'pq-depot',article:'pq-daily',
    donatedBy:'同一批统捐生活用品',expiresAt:t(20),allowed:['shelter'],quantity:24,
    condition:'available',packing:{cases:['pq-case-site'],loose:0}});
  await act({type:'demand.open',demand:'pq-need-site',destination:'pq-small',due:t(16),
    notes:'到站现场开验签收核对',lines:[{line:'pq-site-line',article:'pq-daily',quantity:24}]});
  await act({type:'shipment.reserve',shipment:'pq-ship-site',demand:'pq-need-site',depot:'pq-depot',
    plannedArrival:t(11),selection:[{line:'pq-site-line',quantity:24,cases:['pq-case-site']}],partial:false});
  await act({type:'shipment.depart',shipment:'pq-ship-site',carrier:'现场配送',loadLabel:'pq-load-site-001'});
  const siteReceipt=await act({type:'shipment.receipt',shipment:'pq-ship-site',receipt:'pq-proof-site',
    receiver:'pq-small',lines:[{line:'line-1',accepted:19,refused:3,missing:2,reason:'damaged',
      settlement:'opened',opening:{id:'pq-site-open-1',counted:22,basis:'小站到站后现场拆箱核验',
        damages:[{item:'pq-daily',quantity:3,reason:'现场发现运输破损'}]}}]});
  assert.equal(siteReceipt.exceptions.length,1);
  const siteOpen=await getJson('/api/openings/pq-site-open-1');
  assert.equal(siteOpen.body.value.opening.kind,'site');
  assert.equal(siteOpen.body.value.opening.site,'pq-small');
  assert.equal(siteOpen.body.value.opening.shipment,'pq-ship-site');
  assert.equal(siteOpen.body.value.exception.origin,'receipt');
  // 同一箱已按现场开验收下，不能再补一笔原封签收形成重复满足。
  const doubleSettle=await postRaw({type:'shipment.receipt',shipment:'pq-ship-site',receipt:'pq-proof-site-2',
    receiver:'pq-small',lines:[{line:'line-1',accepted:24,refused:0,missing:0,settlement:'sealed'}]},
    'pq-guard-double-settle');
  assert.equal(doubleSettle.status,409);
  await act({type:'shipment.close',shipment:'pq-ship-site'});
  await act({type:'exception.decide',exception:siteReceipt.exceptions[0],quantity:3,
    decision:'dispose',note:'现场破损品就地销毁'});

  // 7) 从库存、承诺、实收回到同一批次，并核对开箱依据与剩余。
  const lotView=await getJson('/api/lots/pq-batch-001');
  const pqLot=lotView.body.value.lot as Record<string,number>;
  assert.deepEqual([pqLot.total,pqLot.available,pqLot.sealed,pqLot.held,pqLot.reserved,
    pqLot.transit,pqLot.delivered,pqLot.disposed,pqLot.lost],
    [76,4,0,0,0,0,64,4,4]);
  assert.equal(pqLot.total===pqLot.available+pqLot.sealed+pqLot.held+pqLot.reserved
    +pqLot.transit+pqLot.delivered+pqLot.disposed+pqLot.lost,true);
  const caseStates=Object.fromEntries(lotView.body.value.cases.map((c:any)=>[c.id,c.state]));
  assert.deepEqual(caseStates,{
    'pq-case-keep':'sealed-received',
    'pq-case-open':'opened',
    'pq-case-refill':'opened',
  });
  assert.equal(lotView.body.value.openings.length,2);
  assert.equal(lotView.body.value.exceptions.length,2);
  const open1View=await getJson('/api/openings/pq-open-1');
  assert.equal(open1View.body.value.opening.caseId,'pq-case-open');
  assert.equal(open1View.body.value.exception.origin,'case-opening');
  const open2View=await getJson('/api/openings/pq-open-2');
  assert.equal(open2View.body.value.opening.short,4);
  assert.equal(open2View.body.value.opening.usable,18);
  const refillCase=await getJson('/api/cases/pq-case-refill');
  assert.equal(refillCase.body.value.case.state,'opened');
  assert.equal(refillCase.body.value.case.opening,'pq-open-2');
  const lotTimeline=await fetch(url+'/api/timeline?subject=pq-batch-001&limit=200').then(r=>r.json());
  const lotKinds=lotTimeline.events.map((e:any)=>e.kind) as string[];
  for (const kind of ['case.receive','lot.receive','case.open','shipment.reserve',
    'shipment.depart','shipment.receipt','exception.decide']) {
    assert.ok(lotKinds.includes(kind),'批次时间线缺少事件 '+kind);
  }
  const caseTimeline=await fetch(url+'/api/timeline?subject=pq-case-open&limit=50').then(r=>r.json());
  const caseKinds=caseTimeline.events.map((e:any)=>e.kind) as string[];
  assert.ok(caseKinds.includes('case.receive') && caseKinds.includes('case.open'));
  const pqFlow=await fetch(url+'/api/stock-flow?'+new URLSearchParams({
    lot:'pq-batch-001',from:t(5),until:t(12),limit:'200'})).then(r=>r.json());
  assert.equal(pqFlow.closing.delivered,64);
  assert.equal(pqFlow.closing.disposed,4);
  assert.equal(pqFlow.closing.lost,4);
  assert.equal(pqFlow.closing.available,4);
  assert.equal(pqFlow.closing.sealed,0);
  assert.ok(pqFlow.movements.some((m:any)=>m.operation==='case.open'&&m.to==='available'&&m.count===22));
  const pqIntegrity=await fetch(url+'/api/integrity').then(r=>r.json());
  assert.equal(pqIntegrity.ok,true);

  const reopened=new Store(filename);
  try {
    assert.equal(reopened.inspectIntegrity().revision,last);
  } finally {
    reopened.close();
  }
  console.log(JSON.stringify({
    accepted:9,held:3,available:8,missingAfterRecovery:0,revision:last,
    packingCrossShift:{
      revision:last,
      sameBatch:'pq-batch-001',
      sealedCase:{id:'pq-case-keep',loadLabel:'pq-load-shift-001',receipt:'pq-proof-box',
        settlement:'sealed',accepted:24,state:'sealed-received'},
      warehouseOpenings:[
        {id:'pq-open-1',case:'pq-case-open',declared:24,counted:24,damaged:2,usable:22,short:0,
          damageItems:open1.opening.damageItems,exception:open1.exception},
        {id:'pq-open-2',case:'pq-case-refill',declared:24,counted:20,damaged:2,usable:18,short:4,
          damageItems:open2.opening.damageItems,exception:open2.exception},
      ],
      looseReceipt:{shipment:'pq-ship-loose',receipt:'pq-proof-loose',accepted:40,demandFulfilled:true},
      siteOpenedReceipt:{opening:'pq-site-open-1',accepted:19,refusedDamaged:3,missingShort:2,
        caseState:'opened',guardDoubleSettleStatus:doubleSettle.status},
      batchFinal:pqLot,
      integrity:pqIntegrity.ok,
    },
  },null,2));
} finally {
  await shutdown(server);
  store.close();
  rmSync(home,{recursive:true,force:true});
}
