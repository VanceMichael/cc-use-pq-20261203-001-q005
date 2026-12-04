
import type { Command } from '../contracts/commands.js';
import type { Context, DamageItem, PackCase, PackOpening, ReceiptOpeningDetail, Shipment, ShipmentLine } from '../contracts/model.js';
import { check, sum } from '../shared.js';
import { lookup, quarantine } from './inventory.js';

type OpenCaseCommand = Extract<Command, { type: 'case.open' }>;

export function damageTotal(damages: readonly DamageItem[]): number {
  return sum(damages, item => item.quantity);
}

// 取一只仍在仓、未被承诺或开箱的原封箱；任何后续操作都只能锁定到具体箱编号。
export function callableCase(book: Context['book'], caseId: string): PackCase {
  const item = lookup(book.cases, caseId, '整箱');
  check(item.state === 'sealed', 'CASE_NOT_CALLABLE',
    '整箱 ' + caseId + ' 当前状态为 ' + item.state + '，不是可调用的原封货');
  return item;
}

interface SiteOpeningInput {
  detail: ReceiptOpeningDetail;
  receiver: string;
  shipment: Shipment;
  portion: ShipmentLine;
  counted: number;
  damaged: number;
  usable: number;
}

// 仓内开箱：把一只具体原封箱按标示含量拆成实际散件、确认损坏和标示差额。
// 会计恒等式：sealed 减 declared；available 加 usable；held 加 damaged；lost 加 short。
// 少于标示的差额只进损耗账，绝不生成可用库存，也不计入已兑现。
export function openWarehouseCase(context: Context, command: OpenCaseCommand) {
  const { book, at } = context;
  check(!book.openings.has(command.opening), 'ALREADY_EXISTS', '开箱记录编号已使用');
  const pc = callableCase(book, command.caseId);
  const lot = lookup(book.lots, pc.lot, '批号');
  const article = lookup(book.articles, lot.article, '物资');
  check(pc.depot === lot.depot && article.id === lot.article, 'CASE_SCOPE', '整箱与所属批次或物资不一致');
  if (command.demand !== null) {
    lookup(book.demands, command.demand, '需求');
  }
  const damaged = damageTotal(command.damages);
  check(damaged <= command.counted, 'DAMAGE_OVERCOUNT', '确认损坏数量超过实际清点数量');
  check(command.counted <= pc.declared, 'COUNT_OVER_DECLARED',
    '实点数量超过整箱标示含量，超出部分不得凭空登记为库存');
  const usable = command.counted - damaged;
  const short = pc.declared - command.counted;

  lot.sealed -= pc.declared;
  lot.available += usable;
  lot.lost += short;

  const opening: PackOpening = {
    id: command.opening,
    kind: 'warehouse',
    caseId: pc.id,
    lot: lot.id,
    article: article.id,
    depot: lot.depot,
    site: null,
    shipment: null,
    line: null,
    basis: command.reason,
    demand: command.demand,
    declared: pc.declared,
    counted: command.counted,
    damaged,
    usable,
    short,
    damageItems: command.damages.map(item => ({ ...item })),
    exception: null,
    at,
    operator: command.operator,
  };
  book.openings.set(opening.id, opening);
  pc.state = 'opened';
  pc.opening = opening.id;
  pc.openedAt = at;

  let exceptionId: string | null = null;
  if (damaged > 0) {
    const item = quarantine(context, {
      lot: lot.id, shipment: null, line: null, origin: 'case-opening',
      reason: '开箱确认损坏：' + command.reason, total: damaged,
    });
    exceptionId = item.id;
    opening.exception = item.id;
    lot.held += damaged;
  }

  context.emit('case.open', opening.id,
    [pc.id, lot.id, article.id, lot.depot, ...(command.demand ? [command.demand] : []),
      ...(exceptionId ? [exceptionId] : [])], {
      kind: 'warehouse',
      caseId: pc.id,
      lot: lot.id,
      article: article.id,
      declared: pc.declared,
      counted: command.counted,
      damaged,
      usable,
      short,
      damageItems: opening.damageItems,
      basis: command.reason,
      demand: command.demand,
      operator: command.operator,
      exception: exceptionId,
    });
  return { opening, case: pc, lot, exception: exceptionId };
}

// 出库后在接收点现场开验：开箱记录与签收同一笔事务写入，损坏部分由签收拒收隔离承接。
export function recordSiteOpening(context: Context, input: SiteOpeningInput): PackOpening {
  const { book, at } = context;
  const { detail, receiver, shipment, portion } = input;
  check(!book.openings.has(detail.id), 'ALREADY_EXISTS', '开箱记录编号已使用');
  const link = portion.packing;
  check(link !== null, 'PACKING_LINK_MISSING', '该发运行没有整箱凭据，不能登记现场开箱');
  const pc = lookup(book.cases, link.caseId, '整箱');
  const lot = lookup(book.lots, portion.lot, '批号');
  const article = lookup(book.articles, lot.article, '物资');
  check(pc.lot === lot.id && pc.shipment === shipment.id && pc.line === portion.id,
    'CASE_LINK_MISMATCH', '现场开箱的整箱与发运行凭据不一致');
  const short = portion.quantity - detail.counted;
  check(short >= 0, 'OPEN_COUNT_OVER', '现场实点数量超过发运标示量');
  const damaged = damageTotal(detail.damageItems);
  check(damaged === input.damaged && input.usable === detail.counted - damaged,
    'OPEN_TALLY_MISMATCH', '现场开箱清点与签收处理数量不一致');

  const opening: PackOpening = {
    id: detail.id,
    kind: 'site',
    caseId: pc.id,
    lot: lot.id,
    article: article.id,
    depot: null,
    site: receiver,
    shipment: shipment.id,
    line: portion.id,
    basis: detail.basis,
    demand: shipment.demand,
    declared: pc.declared,
    counted: detail.counted,
    damaged,
    usable: input.usable,
    short,
    damageItems: detail.damageItems.map(item => ({ ...item })),
    exception: null,
    at,
    operator: null,
  };
  book.openings.set(opening.id, opening);
  pc.state = 'opened';
  pc.opening = opening.id;
  pc.openedAt = at;
  context.emit('case.open', opening.id,
    [pc.id, lot.id, article.id, receiver, shipment.id, portion.id, shipment.demand], {
      kind: 'site',
      caseId: pc.id,
      lot: lot.id,
      shipment: shipment.id,
      line: portion.id,
      site: receiver,
      declared: pc.declared,
      counted: detail.counted,
      damaged,
      usable: input.usable,
      short,
      damageItems: opening.damageItems,
      basis: detail.basis,
      note: detail.note,
      exception: null,
    });
  return opening;
}
