
import assert from 'node:assert/strict';
import test from 'node:test';
import type { PackOpening, Shipment } from '../src/contracts/model.js';
import { view } from '../src/depot/queries.js';
import { exec, hour, inspect, session } from './setup.js';

const PACKED_ARTICLE = {
  article: 'daily', label: '生活日用品', kind: 'shelter-supply', unit: '件',
  minimumSecondsAtDelivery: 0, caseUnit: '箱', caseContent: 24,
} as const;

function packingFacility(store: ReturnType<typeof session>['store']) {
  exec(store, 'site.register', { site: 'pdepot', label: '生活用品仓', kind: 'depot', destination: 'general' }, 'p-site-depot');
  exec(store, 'site.register', { site: 'phand', label: '跨班交接点', kind: 'distribution', destination: 'general' }, 'p-site-hand');
  exec(store, 'site.register', { site: 'psmall', label: '临时小站', kind: 'distribution', destination: 'shelter' }, 'p-site-small');
  exec(store, 'article.register', PACKED_ARTICLE, 'p-article-daily');
}

function receiveBatch(store: ReturnType<typeof session>['store'], overrides: Record<string, unknown> = {}) {
  return exec(store, 'lot.receive', {
    lot: 'pq-batch', depot: 'pdepot', article: 'daily', donatedBy: '街道统捐',
    expiresAt: hour(20), allowed: ['general', 'shelter', 'clinic'],
    quantity: 76, condition: 'available',
    packing: { cases: ['carton-seal', 'carton-open', 'carton-refill'], loose: 4 },
    ...overrides,
  }, 'p-receive-batch');
}

function openCase(store: ReturnType<typeof session>['store'], values: Record<string, unknown>, key: string) {
  return inspect<{ opening: PackOpening; exception: string | null }>(
    exec(store, 'case.open', { reason: '散件短缺，安排拆箱核对', ...values }, key).acknowledgement.result);
}

test('articles without packaging hierarchy keep the single-unit flow unchanged', t => {
  const { store } = session();
  t.after(() => store.close());
  exec(store, 'site.register', { site: 'hub', label: '仓', kind: 'depot', destination: 'general' }, 'u-site');
  exec(store, 'site.register', { site: 'camp', label: '点', kind: 'distribution', destination: 'shelter' }, 'u-out');
  exec(store, 'article.register', { article: 'plain', label: '单一物资', kind: 'shelter-supply', unit: '顶', minimumSecondsAtDelivery: 0 }, 'u-art');
  exec(store, 'lot.receive', { lot: 'plain-lot', depot: 'hub', article: 'plain', donatedBy: '捐', expiresAt: hour(20), allowed: ['shelter'], quantity: 3, condition: 'available' }, 'u-rec');
  const article = store.read(b => b.articles.get('plain')!);
  assert.equal(article.pack, null);
  assert.equal(store.read(b => b.lots.get('plain-lot')!.sealed), 0);
  exec(store, 'demand.open', { demand: 'u-need', destination: 'camp', due: hour(12), notes: '当班需求说明', lines: [{ line: 'l', article: 'plain', quantity: 3 }] }, 'u-demand');
  const reserved = inspect<{ shipment: Shipment }>(exec(store, 'shipment.reserve', {
    shipment: 'u-ship', demand: 'u-need', depot: 'hub', plannedArrival: hour(9), partial: false,
    selection: [{ line: 'l', quantity: 3 }],
  }, 'u-reserve').acknowledgement.result);
  assert.equal(reserved.shipment.lines[0].packing, null);
  exec(store, 'shipment.depart', { shipment: 'u-ship', carrier: '司机', loadLabel: 'u-load' }, 'u-depart');
  exec(store, 'shipment.receipt', { shipment: 'u-ship', receipt: 'u-proof', receiver: 'camp', lines: [{ line: 'line-1', accepted: 3, refused: 0, missing: 0 }] }, 'u-receipt');
  assert.equal(store.read(b => b.demands.get('u-need')!.status), 'fulfilled');
  assert.equal(store.inspectIntegrity().ok, true);
});

test('lot receive declares case content and reconciles cases plus loose units', t => {
  const { store } = session();
  t.after(() => store.close());
  packingFacility(store);
  receiveBatch(store);
  const lot = store.read(b => b.lots.get('pq-batch')!);
  assert.deepEqual([lot.total, lot.available, lot.sealed, lot.held], [76, 4, 72, 0]);
  const cases = store.read(b => ['carton-seal', 'carton-open', 'carton-refill'].map(id => {
    const c = b.cases.get(id)!;
    return [c.id, c.declared, c.state, c.caseUnit];
  }));
  assert.deepEqual(cases, [
    ['carton-seal', 24, 'sealed', '箱'],
    ['carton-open', 24, 'sealed', '箱'],
    ['carton-refill', 24, 'sealed', '箱'],
  ]);
  assert.equal(store.read(b => b.articles.get('daily')!.pack?.content), 24);
  // 总量与包装明细不符必须整笔拒绝，且不留任何实体。
  assert.throws(() => exec(store, 'lot.receive', {
    lot: 'pq-bad', depot: 'pdepot', article: 'daily', donatedBy: '街道统捐', expiresAt: hour(20),
    allowed: ['general', 'shelter', 'clinic'], quantity: 70, condition: 'available',
    packing: { cases: ['carton-seal'], loose: 4 },
  }, 'p-receive-bad'), /与整箱明细/);
  assert.equal(store.read(b => b.lots.has('pq-bad')), false);
  assert.equal(store.read(b => b.cases.has('carton-seal')), true); // 原批次箱编号不受失败请求影响
  // 没有包装声明的物资不能登记整箱明细。
  exec(store, 'article.register', { article: 'loose-only', label: '无层级', kind: 'shelter-supply', unit: '包', minimumSecondsAtDelivery: 0 }, 'p-art-loose');
  assert.throws(() => exec(store, 'lot.receive', {
    lot: 'loose-lot', depot: 'pdepot', article: 'loose-only', donatedBy: '捐', expiresAt: hour(20),
    allowed: ['general'], quantity: 10, condition: 'available', packing: { cases: ['x1'], loose: 0 },
  }, 'p-rec-bad'), /没有声明整箱含量/);
  assert.equal(store.inspectIntegrity().ok, true);
});

test('a sealed case promised to one station is locked and cannot be opened or re-promised', t => {
  const { store } = session();
  t.after(() => store.close());
  packingFacility(store);
  receiveBatch(store);
  exec(store, 'demand.open', { demand: 'need-box', destination: 'phand', due: hour(12), notes: '跨班整箱', lines: [{ line: 'box-line', article: 'daily', quantity: 24 }] }, 'd-box');
  const out = inspect<{ shipment: Shipment }>(exec(store, 'shipment.reserve', {
    shipment: 'ship-box', demand: 'need-box', depot: 'pdepot', plannedArrival: hour(9), partial: false,
    selection: [{ line: 'box-line', quantity: 24, cases: ['carton-seal'] }],
  }, 'r-box').acknowledgement.result);
  assert.equal(out.shipment.lines[0].packing?.caseId, 'carton-seal');
  const lot = store.read(b => b.lots.get('pq-batch')!);
  assert.deepEqual([lot.available, lot.sealed, lot.reserved], [4, 48, 24]);
  assert.equal(store.read(b => b.cases.get('carton-seal')!.state), 'committed');
  // 已承诺的箱不能在仓拆箱。
  assert.throws(() => openCase(store, { opening: 'open-blocked', case: 'carton-seal', counted: 24, reason: '尝试拆承诺箱' }, 'open-blocked'),
    /不是可调用的原封货/);
  // 同一箱不能再承诺给另一个站。
  exec(store, 'demand.open', { demand: 'need-other', destination: 'psmall', due: hour(12), notes: '当班需求说明', lines: [{ line: 'l', article: 'daily', quantity: 24 }] }, 'd-other');
  assert.throws(() => exec(store, 'shipment.reserve', {
    shipment: 'ship-other', demand: 'need-other', depot: 'pdepot', plannedArrival: hour(9), partial: false,
    selection: [{ line: 'l', quantity: 24, cases: ['carton-seal'] }],
  }, 'r-other'), /已承诺、在途或已开箱/);
  // 散件预留只能用真正的散件量，不能把原封箱含量当作散件。
  const partial = inspect<{ shortfalls: { line: string; reserved: number; reason: string }[] }>(
    exec(store, 'shipment.reserve', {
      shipment: 'ship-loose-try', demand: 'need-other', depot: 'pdepot', plannedArrival: hour(9), partial: true,
      selection: [{ line: 'l', quantity: 100 }],
    }, 'r-loose-try').acknowledgement.result);
  assert.deepEqual(partial.shortfalls, [{ line: 'l', requested: 100, reserved: 4, reason: 'stock' }]);
  // 取消整箱预留后箱子回到可调用状态，桶位守恒。
  exec(store, 'shipment.cancel', { shipment: 'ship-box', reason: '换班调整' }, 'cancel-box');
  exec(store, 'shipment.cancel', { shipment: 'ship-loose-try', reason: '试探单取消' }, 'cancel-loose-try');
  assert.equal(store.read(b => b.cases.get('carton-seal')!.state), 'sealed');
  const after = store.read(b => b.lots.get('pq-batch')!);
  assert.deepEqual([after.available, after.sealed, after.reserved], [4, 72, 0]);
  assert.equal(store.inspectIntegrity().ok, true);
});

test('warehouse opening records actual loose output, confirmed damage and label shortfall', t => {
  const { store } = session();
  t.after(() => store.close());
  packingFacility(store);
  receiveBatch(store);
  exec(store, 'demand.open', { demand: 'need-loose', destination: 'psmall', due: hour(12), notes: '小站散件', lines: [{ line: 'loose-line', article: 'daily', quantity: 40 }] }, 'd-loose');
  const first = openCase(store, {
    opening: 'open-1', case: 'carton-open', counted: 24,
    damages: [{ item: 'daily', quantity: 2, reason: '外箱挤压，两件破损' }],
    demand: 'need-loose',
  }, 'open-1');
  assert.deepEqual([first.opening.declared, first.opening.counted, first.opening.damaged, first.opening.usable, first.opening.short],
    [24, 24, 2, 22, 0]);
  assert.equal(first.opening.damageItems[0]!.item, 'daily');
  assert.ok(first.exception);
  assert.equal(store.read(b => b.exceptions.get(first.exception!)!.origin), 'case-opening');
  let lot = store.read(b => b.lots.get('pq-batch')!);
  assert.deepEqual([lot.sealed, lot.available, lot.held, lot.lost], [48, 26, 2, 0]);

  // 第二箱少于标示：实点 20，其中 2 件损坏 → 18 件可用，4 件差额进损耗，绝不添库存。
  const second = openCase(store, {
    opening: 'open-2', case: 'carton-refill', counted: 20,
    damages: [{ item: 'daily', quantity: 2, reason: '开箱发现压坏' }],
    demand: 'need-loose',
  }, 'open-2');
  assert.deepEqual([second.opening.counted, second.opening.damaged, second.opening.usable, second.opening.short], [20, 2, 18, 4]);
  lot = store.read(b => b.lots.get('pq-batch')!);
  // carton-seal 仍是保留的原封箱（24）；另两箱已拆：散件 44、损坏隔离 4、标示差额 4。
  assert.deepEqual([lot.sealed, lot.available, lot.held, lot.lost], [24, 44, 4, 4]);
  assert.equal(store.inspectIntegrity().ok, true);

  // 流水能按批号追到三次箱内去向。
  const flow = store.stockFlow('pq-batch', { from: hour(5), until: hour(12), after: 0, limit: 50 });
  const openingMoves = flow.movements.filter(m => m.operation === 'case.open');
  const actualMoves = openingMoves.map(m => [m.from, m.to, m.count]).sort();
  const expectedMoves = [
    ['sealed', 'available', 22], ['sealed', 'available', 18],
    ['sealed', 'held', 2], ['sealed', 'held', 2], ['sealed', 'lost', 4],
  ].sort();
  assert.deepEqual(actualMoves, expectedMoves);
  assert.equal(flow.closing.sealed, 24);
  assert.equal(flow.closing.available, 44);
});

test('short opening only fulfills with real loose units and the residual commitment keeps replenishing', t => {
  const { store } = session();
  t.after(() => store.close());
  exec(store, 'site.register', { site: 'pdepot', label: '仓', kind: 'depot', destination: 'general' }, 's1');
  exec(store, 'site.register', { site: 'psmall', label: '小站', kind: 'distribution', destination: 'shelter' }, 's2');
  exec(store, 'article.register', PACKED_ARTICLE, 'a1');
  exec(store, 'lot.receive', {
    lot: 'short-batch', depot: 'pdepot', article: 'daily', donatedBy: '捐', expiresAt: hour(20),
    allowed: ['shelter'], quantity: 48, condition: 'available',
    packing: { cases: ['c1', 'c2'], loose: 0 },
  }, 'r1');
  exec(store, 'demand.open', { demand: 'need-short', destination: 'psmall', due: hour(12), notes: '当班需求说明', lines: [{ line: 'l', article: 'daily', quantity: 30 }] }, 'd1');
  // c1 标示 24 但只点到 20，无损坏 → 只有 20 件散件可用，4 件差额记损耗。
  openCase(store, { opening: 'o1', case: 'c1', counted: 20, damages: [], reason: '开箱核对少于标示' }, 'o1');
  const partial = inspect<{ shipment: Shipment; shortfalls: unknown[] }>(exec(store, 'shipment.reserve', {
    shipment: 'ship-1', demand: 'need-short', depot: 'pdepot', plannedArrival: hour(9), partial: true,
    selection: [{ line: 'l', quantity: 30 }],
  }, 'res1').acknowledgement.result);
  assert.equal(partial.shipment.lines[0]!.quantity, 20);
  exec(store, 'shipment.depart', { shipment: 'ship-1', carrier: '司机', loadLabel: 'load-1' }, 'dep1');
  exec(store, 'shipment.receipt', { shipment: 'ship-1', receipt: 'rc1', receiver: 'psmall', lines: [{ line: 'line-1', accepted: 20, refused: 0, missing: 0 }] }, 'rc1');
  const afterFirst = store.read(b => b.demands.get('need-short')!.lines[0]!);
  assert.deepEqual([afterFirst.requested, afterFirst.delivered, afterFirst.committed], [30, 20, 0]);
  assert.equal(store.read(b => b.demands.get('need-short')!.status), 'open');
  // 继续拆第二箱补货，剩余 10 件承诺由新发运兑现。
  openCase(store, { opening: 'o2', case: 'c2', counted: 24, damages: [], reason: '补拆一箱' }, 'o2');
  exec(store, 'shipment.reserve', {
    shipment: 'ship-2', demand: 'need-short', depot: 'pdepot', plannedArrival: hour(10), partial: false,
    selection: [{ line: 'l', quantity: 10 }],
  }, 'res2');
  exec(store, 'shipment.depart', { shipment: 'ship-2', carrier: '司机', loadLabel: 'load-2' }, 'dep2');
  exec(store, 'shipment.receipt', { shipment: 'ship-2', receipt: 'rc2', receiver: 'psmall', lines: [{ line: 'line-1', accepted: 10, refused: 0, missing: 0 }] }, 'rc2');
  const demand = store.read(b => b.demands.get('need-short')!);
  assert.equal(demand.status, 'fulfilled');
  assert.deepEqual(demand.lines.map(l => [l.delivered, l.committed]), [[30, 0]]);
  const lot = store.read(b => b.lots.get('short-batch')!);
  assert.deepEqual([lot.total, lot.available, lot.sealed, lot.delivered, lot.lost], [48, 14, 0, 30, 4]);
  assert.equal(store.inspectIntegrity().ok, true);
});

test('sealed case receipt and on-site opened receipt are mutually exclusive settlements', t => {
  const { store } = session();
  t.after(() => store.close());
  packingFacility(store);
  receiveBatch(store, { lot: 'site-batch', quantity: 24, packing: { cases: ['site-case'], loose: 0 } });
  // receiveBatch 默认编号 pq-batch；这里改用独立批次名与箱号。
  exec(store, 'demand.open', { demand: 'need-site', destination: 'psmall', due: hour(12), notes: '当班需求说明', lines: [{ line: 'l', article: 'daily', quantity: 24 }] }, 'd-site');
  exec(store, 'shipment.reserve', {
    shipment: 'ship-site', demand: 'need-site', depot: 'pdepot', plannedArrival: hour(9), partial: false,
    selection: [{ line: 'l', quantity: 24, cases: ['site-case'] }],
  }, 'r-site');
  exec(store, 'shipment.depart', { shipment: 'ship-site', carrier: '司机', loadLabel: 'load-site' }, 'dep-site');
  // 现场开验：实点 22，2 件损坏拒收，2 件少于标示记 missing；收下 20 件散件。
  const result = inspect<{ exceptions: string[] }>(exec(store, 'shipment.receipt', {
    shipment: 'ship-site', receipt: 'proof-site', receiver: 'psmall',
    lines: [{
      line: 'line-1', accepted: 20, refused: 2, missing: 2, reason: 'damaged', settlement: 'opened',
      opening: { id: 'site-open-1', counted: 22, basis: '到站现场拆箱核验',
        damages: [{ item: 'daily', quantity: 2, reason: '运输压损' }] },
    }],
  }, 'rc-site').acknowledgement.result);
  assert.equal(result.exceptions.length, 1);
  const pc = store.read(b => b.cases.get('site-case')!);
  assert.equal(pc.state, 'opened');
  assert.equal(pc.opening, 'site-open-1');
  const opening = store.read(b => b.openings.get('site-open-1')!);
  assert.equal(opening.kind, 'site');
  assert.deepEqual([opening.counted, opening.damaged, opening.usable, opening.short], [22, 2, 20, 2]);
  assert.equal(opening.exception, result.exceptions[0]);
  const lot = store.read(b => b.lots.get('site-batch')!);
  assert.deepEqual([lot.transit, lot.delivered, lot.held, lot.lost], [0, 20, 2, 2]);
  // 同一箱不能再补一笔“原封签收”满足。
  assert.throws(() => exec(store, 'shipment.receipt', {
    shipment: 'ship-site', receipt: 'proof-again', receiver: 'psmall',
    lines: [{ line: 'line-1', accepted: 24, refused: 0, missing: 0, settlement: 'sealed' }],
  }, 'rc-again'), /超过发运量|只能一次签收/);
  exec(store, 'shipment.close', { shipment: 'ship-site' }, 'close-site');
  assert.equal(store.inspectIntegrity().ok, true);

  // 原封签收路径：另起一会话式批次在同一 store 内用新箱新单验证。
  exec(store, 'lot.receive', {
    lot: 'sealed-ok-batch', depot: 'pdepot', article: 'daily', donatedBy: '捐', expiresAt: hour(20),
    allowed: ['general', 'shelter'], quantity: 24, condition: 'available',
    packing: { cases: ['sealed-ok-case'], loose: 0 },
  }, 'r-sealed-ok-rec');
  exec(store, 'demand.open', { demand: 'need-sealed-ok', destination: 'phand', due: hour(12), notes: '原封签收', lines: [{ line: 'l', article: 'daily', quantity: 24 }] }, 'd-sealed-ok');
  exec(store, 'shipment.reserve', {
    shipment: 'ship-sealed-ok', demand: 'need-sealed-ok', depot: 'pdepot', plannedArrival: hour(9), partial: false,
    selection: [{ line: 'l', quantity: 24, cases: ['sealed-ok-case'] }],
  }, 'r-sealed-ok-res');
  exec(store, 'shipment.depart', { shipment: 'ship-sealed-ok', carrier: '司机', loadLabel: 'load-sealed-ok' }, 'dep-sealed-ok');
  exec(store, 'shipment.receipt', {
    shipment: 'ship-sealed-ok', receipt: 'proof-sealed-ok', receiver: 'phand',
    lines: [{ line: 'line-1', accepted: 24, refused: 0, missing: 0, settlement: 'sealed' }],
  }, 'rc-sealed-ok');
  assert.equal(store.read(b => b.cases.get('sealed-ok-case')!.state), 'sealed-received');
  assert.equal(store.read(b => b.demands.get('need-sealed-ok')!.status), 'fulfilled');
  assert.equal(store.inspectIntegrity().ok, true);
});

test('case and opening views expose batch, basis and remainder for traceability', t => {
  const { store } = session();
  t.after(() => store.close());
  packingFacility(store);
  receiveBatch(store);
  openCase(store, { opening: 'trace-open', case: 'carton-open', counted: 23, damages: [{ item: 'daily', quantity: 1, reason: '边角破损' }], reason: '跨班交接前拆验', demand: null }, 'trace-open');
  const caseView = store.read(b => view(b, { kind: 'case', caseId: 'carton-open' })) as {
    case: { id: string; lot: string; opening: string | null; openingRecord: { id: string } | null };
    opening: { opening: PackOpening } | null;
  };
  assert.equal(caseView.case.lot, 'pq-batch');
  assert.equal(caseView.case.opening, 'trace-open');
  assert.equal(caseView.case.openingRecord?.id, 'trace-open');
  assert.equal(caseView.opening!.opening.basis, '跨班交接前拆验');
  assert.equal(caseView.opening!.opening.short, 1);
  const openingView = store.read(b => view(b, { kind: 'opening', opening: 'trace-open' })) as {
    opening: PackOpening; exception: { id: string; origin: string } | null;
  };
  assert.equal(openingView.opening.caseId, 'carton-open');
  assert.equal(openingView.exception?.origin, 'case-opening');
  const lotView = store.read(b => view(b, { kind: 'lot', lot: 'pq-batch' })) as {
    cases: { id: string; state: string }[]; openings: PackOpening[]; exceptions: unknown[];
  };
  assert.equal(lotView.cases.length, 3);
  assert.equal(lotView.openings[0]!.id, 'trace-open');
  assert.equal(lotView.exceptions.length, 1);
});

test('alternative command and field aliases reach the same packaging ledger', t => {
  const { store } = session();
  t.after(() => store.close());
  exec(store, 'site.register', { site: 'd', label: '仓', kind: 'depot', destination: 'general' }, 'alt-site-d');
  exec(store, 'site.register', { site: 's', label: '站', kind: 'distribution', destination: 'shelter' }, 'alt-site-s');
  // 包装声明走 packing 对象别名。
  exec(store, 'article.register', {
    article: 'alt-art', label: '别名生活用品', kind: 'shelter-supply', unit: '包',
    minimumSecondsAtDelivery: 0, packing: { caseUnit: '箱', content: 10 },
  }, 'alt-art');
  // 整箱明细直接放在 lot.receive 顶层（cases/loose 别名）。
  exec(store, 'lot.receive', {
    lot: 'alt-lot', depot: 'd', article: 'alt-art', donatedBy: '捐赠', expiresAt: hour(20),
    allowed: ['shelter'], quantity: 25, condition: 'available', cases: ['a', 'b'], loose: 5,
  }, 'alt-rec');
  assert.equal(store.read(b => b.articles.get('alt-art')!.pack?.content), 10);
  assert.deepEqual(store.read(b => [b.lots.get('alt-lot')!.available, b.lots.get('alt-lot')!.sealed]), [5, 20]);
  exec(store, 'demand.open', {
    demand: 'alt-need', destination: 's', due: hour(12), notes: '别名流程',
    lines: [{ line: 'l', article: 'alt-art', quantity: 10 }],
  }, 'alt-demand');
  // 预留行用 caseIds 别名点名具体箱。
  exec(store, 'shipment.reserve', {
    shipment: 'alt-ship', demand: 'alt-need', depot: 'd', plannedArrival: hour(9), partial: false,
    selection: [{ line: 'l', quantity: 10, caseIds: ['a'] }],
  }, 'alt-reserve');
  exec(store, 'shipment.depart', { shipment: 'alt-ship', carrier: '司机', loadLabel: 'alt-load' }, 'alt-depart');
  // 旧签收格式（无 settlement）对整箱整量收下自动按原封签收处理。
  exec(store, 'shipment.receipt', {
    shipment: 'alt-ship', receipt: 'alt-proof', receiver: 's',
    lines: [{ line: 'line-1', accepted: 10, refused: 0, missing: 0 }],
  }, 'alt-receipt');
  assert.equal(store.read(b => b.cases.get('a')!.state), 'sealed-received');
  assert.equal(store.read(b => b.receipts.get('alt-proof')!.lines[0]!.settlement), 'sealed');
  // 开箱命令走 carton.open 别名，字段用 carton/actual/damageItems/basis。
  exec(store, 'carton.open', {
    opening: 'alt-open', carton: 'b', actual: 8,
    damageItems: [{ article: 'alt-art', quantity: 1, reason: '别名入口登记破损' }], basis: '别名跨班核对',
  }, 'alt-open-key');
  const opening = store.read(b => b.openings.get('alt-open')!);
  assert.deepEqual([opening.declared, opening.counted, opening.damaged, opening.usable, opening.short], [10, 8, 1, 7, 2]);
  assert.equal(opening.kind, 'warehouse');
  const lot = store.read(b => b.lots.get('alt-lot')!);
  assert.deepEqual([lot.available, lot.sealed, lot.held, lot.lost, lot.delivered], [12, 0, 1, 2, 10]);
  assert.equal(store.inspectIntegrity().ok, true);
});
