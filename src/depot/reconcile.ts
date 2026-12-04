
import type { Book, Demand, DemandLine, Exception, PackOpening, PackCase, Lot, Shipment, ShipmentLine, ReceiptLine } from '../contracts/model.js';
import { processed } from '../dispatch/custody.js';
import { sum } from '../shared.js';

type StockTotals=Pick<Lot,'held'|'sealed'|'reserved'|'transit'|'delivered'|'disposed'|'lost'>;
interface DemandTotals {
  committed: number;
  delivered: number;
}
interface ReceiptCounts {
  accepted: number;
  refused: number;
  missing: number;
}
interface TransferChecks {
  receipts: Map<string,Map<string,ReceiptCounts>>;
  cases: Map<string,Map<string,{refused: number; recovered: number}>>;
  lots: Map<string,StockTotals>;
  demands: Map<string,Map<string,DemandTotals>>;
}

export class LedgerMismatch extends Error {
  constructor(readonly entity: string, detail: string) {
    super('台账不平衡 '+entity+' · '+detail);
  }
}

function ensure(ok: unknown, key: string, detail: string): asserts ok {
  if (!ok) {
    throw new LedgerMismatch(key,detail);
  }
}

function numbered(values: number[], key: string): void {
  ensure(values.every(n=>Number.isSafeInteger(n) && n>=0),key,'计数量必须为非负整数');
}

function blankStock(): StockTotals {
  return {held:0,sealed:0,reserved:0,transit:0,delivered:0,disposed:0,lost:0};
}

function receiptRowFor(book: Book, shipmentId: string, portionId: string): ReceiptLine | undefined {
  for (const receipt of book.receipts.values()) {
    if (receipt.shipment!==shipmentId) {
      continue;
    }
    const row=receipt.lines.find(item=>item.line===portionId);
    if (row) {
      return row;
    }
  }
  return undefined;
}

function checkCase(book: Book, pc: PackCase, checked: TransferChecks): void {
  const lot=book.lots.get(pc.lot);
  const article=book.articles.get(pc.article);
  ensure(lot && article && pc.depot===lot.depot && pc.article===lot.article,
    pc.id,'整箱缺少一致的批次、物资或仓库');
  ensure(article.pack!==null && pc.declared===article.pack.content && pc.caseUnit===article.pack.caseUnit,
    pc.id,'整箱标示含量与物资的整箱声明不一致');
  numbered([pc.declared],pc.id);
  ensure(pc.declared>0,pc.id,'整箱标示含量必须为正整数');
  const totals=index(checked.lots,pc.lot,blankStock);

  if (pc.state==='sealed') {
    ensure(pc.shipment===null && pc.line===null && pc.opening===null && pc.openedAt===null,
      pc.id,'原封箱带有承诺或开箱凭据');
    totals.sealed+=pc.declared;
    return;
  }

  if (pc.state==='opened') {
    const opening=pc.opening?book.openings.get(pc.opening):undefined;
    ensure(opening && opening.caseId===pc.id && pc.openedAt!==null,pc.id,'已开箱的整箱缺少开箱记录');
    if (opening!.kind==='warehouse') {
      ensure(pc.shipment===null && pc.line===null
        && opening!.shipment===null && opening!.line===null && opening!.depot===pc.depot,
        pc.id,'仓内开箱记录带有发运凭据');
    } else {
      const shipment=pc.shipment?book.shipments.get(pc.shipment):undefined;
      const portion=shipment?.lines.find(line=>line.id===pc.line);
      ensure(shipment && portion && portion.packing?.caseId===pc.id
        && opening!.shipment===shipment.id && opening!.line===pc.line && opening!.site===shipment.destination,
        pc.id,'现场开箱缺少一致的发运凭据');
      const row=receiptRowFor(book,shipment!.id,pc.line!);
      ensure(row?.settlement==='opened' && row.opening?.id===opening!.id,
        pc.id,'现场开箱缺少对应的开验签收行');
    }
    return;
  }

  const shipment=pc.shipment?book.shipments.get(pc.shipment):undefined;
  const portion=shipment?.lines.find(line=>line.id===pc.line);
  ensure(shipment && portion && pc.line!==null && portion.packing?.caseId===pc.id && portion.lot===pc.lot,
    pc.id,'承诺整箱缺少一致的发运行凭据');
  if (pc.state==='committed') {
    ensure(shipment!.status==='loading' && pc.opening===null && pc.openedAt===null,
      pc.id,'已承诺整箱与待装载发运状态不符');
  } else if (pc.state==='transit') {
    ensure(shipment!.status==='transit' && pc.opening===null,pc.id,'在途整箱与发运状态不符');
  } else if (pc.state==='sealed-received') {
    ensure(shipment!.status==='transit' || shipment!.status==='closed',pc.id,'原封签收整箱的发运状态异常');
    ensure(pc.opening===null,pc.id,'原封签收整箱不应有开箱记录');
    const row=receiptRowFor(book,shipment!.id,pc.line!);
    ensure(row?.settlement==='sealed' && row.accepted===portion!.quantity
      && row.refused===0 && row.missing===0,pc.id,'原封签收缺少整箱收下的签收行');
  } else {
    ensure(false,pc.id,'整箱状态未知');
  }
}

function checkOpening(book: Book, opening: PackOpening, checked: TransferChecks): void {
  const pc=book.cases.get(opening.caseId);
  const lot=book.lots.get(opening.lot);
  ensure(pc && lot && pc.lot===opening.lot && opening.article===lot.article,
    opening.id,'开箱记录缺少一致的整箱或批次');
  numbered([opening.declared,opening.counted,opening.damaged,opening.usable,opening.short],opening.id);
  ensure(opening.declared===pc!.declared && opening.counted<=opening.declared,
    opening.id,'开箱实点超过或偏离标示含量');
  const damaged=sum(opening.damageItems,item=>item.quantity);
  ensure(damaged===opening.damaged && opening.usable===opening.counted-opening.damaged
    && opening.short===opening.declared-opening.counted,opening.id,'开箱清点、损坏与差额未守恒');
  ensure(opening.damageItems.every(item=>Number.isSafeInteger(item.quantity) && item.quantity>0 && item.item.length>0),
    opening.id,'损坏物品明细无效');
  ensure(opening.at>=lot!.arrivedAt,opening.id,'开箱时间早于批次入库');
  if (opening.kind==='warehouse') {
    // 仓内开箱的标示差额没有发运行承载，直接计入该批号的损耗下游累计。
    index(checked.lots,opening.lot,blankStock).lost+=opening.short;
  }
  if (opening.damaged>0) {
    const item=opening.exception?book.exceptions.get(opening.exception):undefined;
    ensure(item && item.lot===opening.lot && item.total===opening.damaged,
      opening.id,'开箱确认损坏缺少等额隔离记录');
    if (opening.kind==='warehouse') {
      ensure(item!.origin==='case-opening' && item!.shipment===null && item!.line===null,
        opening.id,'仓内开箱损坏的隔离来源异常');
    } else {
      ensure(item!.origin==='receipt' && item!.shipment===opening.shipment && item!.line===opening.line,
        opening.id,'现场开箱损坏未进入签收拒收隔离');
    }
  } else {
    ensure(opening.exception===null,opening.id,'没有损坏数量时不应挂隔离记录');
  }
}

function index<T>(index: Map<string,T>, key: string, blank: ()=>T): T {
  const current=index.get(key);
  if (current) {
    return current;
  }
  const value=blank();
  index.set(key,value);
  return value;
}

function receiptLineAt(data: TransferChecks['receipts'], shipment: string, portion: string): ReceiptCounts {
  const lines=index(data,shipment,()=>new Map());
  return index(lines,portion,()=>({accepted:0,refused:0,missing:0}));
}

function exceptionLineAt(data: TransferChecks['cases'], shipment: string, portion: string) {
  const lines=index(data,shipment,()=>new Map());
  return index(lines,portion,()=>({refused:0,recovered:0}));
}

function demandLineAt(data: TransferChecks['demands'], demand: string, line: string): DemandTotals {
  const lines=index(data,demand,()=>new Map());
  return index(lines,line,()=>({committed:0,delivered:0}));
}

function addReceipts(book: Book, checked: TransferChecks): void {
  const shipmentLines=new Map<string,Set<string>>();
  for (const receipt of book.receipts.values()) {
    const shipment=book.shipments.get(receipt.shipment);
    ensure(shipment && shipment.destination===receipt.receiver && shipment.departedAt!==null,
      receipt.id,'签收须有发运和接收点');
    ensure(receipt.recordedAt>=shipment.departedAt,receipt.id,'签收时间早于出库');
    ensure(shipment.closedAt===null || receipt.recordedAt<=shipment.closedAt,receipt.id,'签收时间晚于关闭');
    const lines=index(shipmentLines,shipment.id,()=>new Set(shipment.lines.map(line=>line.id)));
    const distinct=new Set<string>();
    for (const row of receipt.lines) {
      ensure(lines.has(row.line) && !distinct.has(row.line),receipt.id,'签收行不存在或重复');
      distinct.add(row.line);
      numbered([row.accepted,row.refused,row.missing],receipt.id);
      ensure((row.refused>0)===(row.reason!==null),receipt.id,'拒收原因与数量不一致');
      const portion=shipment.lines.find(line=>line.id===row.line)!;
      if (portion.packing) {
        ensure(row.settlement==='sealed' || row.settlement==='opened',receipt.id,'整箱签收方式无效');
        if (row.settlement==='sealed') {
          ensure(row.opening===null && row.accepted===portion.quantity
            && row.refused===0 && row.missing===0,receipt.id,'原封签收须整箱按标示量收下');
        } else {
          ensure(row.opening!==null && book.openings.has(row.opening.id),
            receipt.id,'现场开验签收缺少可核对的开箱记录');
          ensure(row.accepted+row.refused+row.missing===portion.quantity,
            receipt.id,'现场开验须一次性结清整箱');
        }
      } else {
        ensure(row.settlement==='loose' && row.opening===null,receipt.id,'无包装层级行不能携带整箱签收方式');
      }
      const values=receiptLineAt(checked.receipts,shipment.id,row.line);
      values.accepted+=row.accepted;
      values.refused+=row.refused;
      values.missing+=row.missing;
    }
  }
}

function checkException(book: Book, item: Exception, checked: TransferChecks): void {
  const lot=book.lots.get(item.lot);
  ensure(lot,item.id,'隔离记录缺少原批号');
  numbered([item.total,item.remaining,item.released,item.disposed],item.id);
  ensure(item.total>0 && item.remaining+item.released+item.disposed===item.total,item.id,'隔离数量未守恒');
  ensure((item.remaining===0)===(item.closedAt!==null),item.id,'隔离状态与剩余数量冲突');
  ensure(item.openedAt>=lot.arrivedAt && (item.closedAt===null || item.closedAt>=item.openedAt),
    item.id,'隔离与处置时间异常');
  const totals=index(checked.lots,lot.id,blankStock);
  totals.held+=item.remaining;
  totals.disposed+=item.disposed;
  if (!item.shipment) {
    ensure(!item.line && (item.origin==='depot-intake' || item.origin==='depot-inspection' || item.origin==='case-opening'),
      item.id,'仓内隔离来源异常');
    return;
  }
  const shipment=book.shipments.get(item.shipment);
  const line=shipment?.lines.find(line=>line.id===item.line);
  ensure(line?.lot===lot.id && item.line!==null && shipment?.departedAt && shipment.departedAt<=item.openedAt,
    item.id,'目的地隔离无有效发运证明');
  ensure(item.released===0 && (item.origin==='receipt' || item.origin==='recovered'),
    item.id,'目的地隔离不可恢复为仓内可用量');
  const counts=exceptionLineAt(checked.cases,shipment.id,item.line);
  counts[item.origin==='receipt'?'refused':'recovered']+=item.total;
}

function checkPortion(book: Book, shipment: Shipment, portion: ShipmentLine, demand: Demand, checked:TransferChecks) {
  const lot=book.lots.get(portion.lot);
  const wanted=demand.lines.find(line=>line.id===portion.demandLine);
  ensure(lot && wanted && lot.depot===shipment.depot && lot.article===wanted.article,
    shipment.id,'分配行的物资、仓库或需求行不一致');
  numbered([portion.quantity,portion.accepted,portion.refused,portion.missing,portion.recovered],shipment.id);
  const accounted=processed(portion);
  ensure(portion.quantity>0 && accounted<=portion.quantity && portion.recovered<=portion.missing,
    shipment.id,'发运行数量与处置异常');
  const values=index(checked.lots,lot.id,blankStock);
  const quantities=demandLineAt(checked.demands,demand.id,wanted.id);
  if (shipment.status==='loading') {
    values.reserved+=portion.quantity;
    quantities.committed+=portion.quantity;
  } else if (shipment.status==='transit') {
    values.transit+=portion.quantity-accounted;
    quantities.committed+=portion.quantity-accounted;
  }
  if (shipment.status==='closed') {
    ensure(accounted===portion.quantity,shipment.id,'关闭后还有未核实的运输量');
  }
  if (shipment.status==='loading' || shipment.status==='cancelled') {
    ensure(accounted===0,shipment.id,'未出库却有确认过的货物');
  }
  const recorded=receiptLineAt(checked.receipts,shipment.id,portion.id);
  const cases=exceptionLineAt(checked.cases,shipment.id,portion.id);
  ensure(recorded.accepted===portion.accepted && recorded.refused===portion.refused && recorded.missing===portion.missing,
    shipment.id,'签收单累计值与发运行不一致');
  ensure(cases.refused===portion.refused && cases.recovered===portion.recovered,
    shipment.id,'拒收或找回的货物去向无隔离记录');
  if (portion.packing) {
    const receiptRows=[...book.receipts.values()].flatMap(receipt=>
      receipt.shipment===shipment.id ? receipt.lines.filter(row=>row.line===portion.id) : []);
    ensure(receiptRows.length<=1,shipment.id,'整箱发运行被多次签收，可能重复履约');
    const pc=book.cases.get(portion.packing.caseId);
    if (shipment.status==='cancelled') {
      ensure(pc && pc.state==='sealed' && pc.shipment===null && pc.line===null,
        shipment.id,'已取消的整箱发运未释放具体箱凭据');
    } else {
      ensure(pc && pc.line===portion.id && pc.shipment===shipment.id,
        shipment.id,'发运行的整箱凭据与箱台账不一致');
    }
  }
  values.lost+=portion.missing-portion.recovered;
  values.delivered+=portion.accepted;
  quantities.delivered+=portion.accepted;
}

function checkShipment(book:Book, shipment:Shipment, checked:TransferChecks, liveLoads:Set<string>) {
  const demand=book.demands.get(shipment.demand);
  ensure(demand && demand.destination===shipment.destination,shipment.id,'发运与需求接收点不一致');
  const departed=shipment.status==='transit' || shipment.status==='closed';
  const ended=shipment.status==='cancelled' || shipment.status==='closed';
  ensure(departed===(shipment.departedAt!==null && shipment.loadLabel!==null && shipment.carrier!==null),
    shipment.id,'运输状态缺少装车凭据或有不应出现的凭据');
  ensure(ended===(shipment.closedAt!==null),shipment.id,'关闭时间与发运状态不一致');
  if (shipment.status==='transit') {
    ensure(!liveLoads.has(shipment.loadLabel!),shipment.id,'装车编号同时用于多笔运输');
    liveLoads.add(shipment.loadLabel!);
  }
  const distinct=new Set(shipment.lines.map(line=>line.id));
  ensure(distinct.size===shipment.lines.length && distinct.size>0,shipment.id,'发运行编号重复或为空');
  for (const line of shipment.lines) {
    checkPortion(book,shipment,line,demand,checked);
  }
}

function checkLot(book: Book, lot: Lot, totals: StockTotals): void {
  ensure(book.articles.has(lot.article) && book.sites.get(lot.depot)?.kind==='depot',lot.id,'来件缺少物资或仓库定义');
  const allocations=Object.entries(totals) as [keyof StockTotals,number][];
  for (const [field,expected] of allocations) {
    ensure(lot[field]===expected,lot.id,'批号账面字段 '+field+' 不等于下游累计值');
  }
  numbered([lot.total,lot.available,...allocations.map(([key])=>lot[key])],lot.id);
  ensure(lot.total===lot.available+sum(allocations,([key])=>lot[key]),lot.id,'来件与所有去向数量不守恒');
}

function checkDemand(book:Book, demand:Demand, checked:Map<string,DemandTotals>|undefined) {
  ensure(book.sites.get(demand.destination)?.kind==='distribution',demand.id,'需求接收点未登记');
  const ids=new Set(demand.lines.map(line=>line.id));
  ensure(ids.size===demand.lines.length && ids.size>0,demand.id,'需求行重复或为空');
  for (const line of demand.lines) {
    const total=checked?.get(line.id)??{committed:0,delivered:0};
    numbered([line.requested,line.delivered,line.committed],demand.id);
    ensure(line.requested>0 && line.delivered+line.committed<=line.requested,demand.id,'到货或承诺超出所需数量');
    ensure(line.delivered===total.delivered && line.committed===total.committed,
      demand.id,'需求累计与发运不一致');
    ensure(demand.status!=='cancelled' || line.committed===0,demand.id,'取消需求仍占用在途或预留量');
  }
  ensure((demand.status==='fulfilled')===demand.lines.every(line=>line.delivered===line.requested),
    demand.id,'完成状态与各行签收不符');
}

export function reconcile(book: Book): void {
  const checked:TransferChecks={receipts:new Map(),cases:new Map(),lots:new Map(),demands:new Map()};
  addReceipts(book,checked);
  for (const item of book.exceptions.values()) {
    checkException(book,item,checked);
  }
  for (const opening of book.openings.values()) {
    checkOpening(book,opening,checked);
  }
  for (const pc of book.cases.values()) {
    checkCase(book,pc,checked);
  }
  const liveLoads=new Set<string>();
  for (const shipment of book.shipments.values()) {
    checkShipment(book,shipment,checked,liveLoads);
  }
  for (const lot of book.lots.values()) {
    checkLot(book,lot,checked.lots.get(lot.id)??blankStock());
  }
  for (const demand of book.demands.values()) {
    checkDemand(book,demand,checked.demands.get(demand.id));
  }
}
