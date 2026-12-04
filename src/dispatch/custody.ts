
import type { Command } from '../contracts/commands.js';
import type { Context, Receipt, ReceiptLine, Shipment, ShipmentLine } from '../contracts/model.js';
import { check, sum } from '../shared.js';
import { freshAt, lookup, outlet, quarantine, warehouse } from '../depot/inventory.js';
import { recordSiteOpening } from '../depot/packing.js';
import { demandLine, updateDemand } from './allocation.js';

type Depart=Extract<Command,{type:'shipment.depart'}>;
type RecordReceipt=Extract<Command,{type:'shipment.receipt'}>;
type Close=Extract<Command,{type:'shipment.close'}>;
type Recover=Extract<Command,{type:'shipment.recover'}>;

export function lineOn(shipment: Shipment, key: string): ShipmentLine {
  const item=shipment.lines.find(line=>line.id===key);
  check(item,'NOT_FOUND','发运行 '+key+' 不存在',404);
  return item;
}

export function processed(line: ShipmentLine): number {
  return line.accepted+line.refused+line.missing;
}

export function depart(context: Context, command: Depart) {
  const {book,at}=context;
  const shipment=lookup(book.shipments,command.shipment,'发运');
  check(shipment.status==='loading','STATE_NOT_LOADING','出库前必须处于待装载状态');
  check(at<shipment.plannedArrival,'DEPARTED_TOO_LATE','当前已超过预计到达时间，取消后重新安排');
  warehouse(book,shipment.depot);
  outlet(book,shipment.destination);
  check(![...book.shipments.values()].some(o=>o.status==='transit' && o.loadLabel===command.loadLabel),
    'LOAD_ALREADY_IN_TRANSIT','该装车编号仍在运输中');
  for (const portion of shipment.lines) {
    const lot=lookup(book.lots,portion.lot,'批号');
    lot.reserved-=portion.quantity;
    lot.transit+=portion.quantity;
    if (portion.packing) {
      const pc=lookup(book.cases,portion.packing.caseId,'整箱');
      check(pc.state==='committed' && pc.shipment===shipment.id && pc.line===portion.id,
        'CASE_LINK_MISMATCH','整箱 '+pc.id+' 的承诺凭据与发运不一致');
      pc.state='transit';
    }
  }
  shipment.status='transit';
  shipment.departedAt=at;
  shipment.carrier=command.carrier;
  shipment.loadLabel=command.loadLabel;
  context.emit('shipment.depart',shipment.id,
    [shipment.demand,shipment.destination,...shipment.lines.map(line=>line.lot),
      ...shipment.lines.filter(line=>line.packing).map(line=>line.packing!.caseId)],{
    carrier:shipment.carrier,loadLabel:shipment.loadLabel,total:sum(shipment.lines,line=>line.quantity),
    sealedCases:shipment.lines.filter(line=>line.packing).map(line=>line.packing!.caseId),
  });
  return shipment;
}

function applyDisposition(context: Context, shipment: Shipment, disposition: ReceiptLine): string|null {
  const {book}=context;
  const portion=lineOn(shipment,disposition.line);
  const lot=lookup(book.lots,portion.lot,'批号');
  const article=lookup(book.articles,lot.article,'物资');
  const demand=lookup(book.demands,shipment.demand,'需求');
  const wanted=demandLine(demand,portion.demandLine);
  const total=disposition.accepted+disposition.refused+disposition.missing;
  check(total<=portion.quantity-processed(portion),'RECEIPT_OVERAGE','累计签收和差异超过发运量');

  const link=portion.packing;
  if (link) {
    // 整箱行：一只箱只能选择一种履约方式，且一次性结清，杜绝同一箱既记原封签收又记散件收下。
    const pc=lookup(book.cases,link.caseId,'整箱');
    check(pc.lot===portion.lot && pc.declared===portion.quantity,'CASE_LINK_MISMATCH','发运行整箱凭据不一致');
    check(processed(portion)===0,'CASE_SETTLED_ONCE','原封整箱只能一次签收，不能分批重复登记');
    check(pc.state==='transit','CASE_NOT_IN_TRANSIT','整箱 '+pc.id+' 不在运输状态，不能签收');
    // 兼容旧签收格式：未显式给 settlement 且整箱整量收下时，按原封签收登记。
    if (disposition.settlement==='loose' && disposition.opening===null
      && disposition.accepted===portion.quantity && disposition.refused===0 && disposition.missing===0) {
      disposition.settlement='sealed';
    }
    if (disposition.settlement==='sealed') {
      check(disposition.opening===null,'SEALED_SETTLEMENT_CONFLICT','原封签收不能同时登记现场开箱');
      check(disposition.accepted===portion.quantity && disposition.refused===0 && disposition.missing===0,
        'SEALED_RECEIPT_FULL','原封箱签收须按标示含量整箱收下，差异请改按现场开验登记');
    } else if (disposition.settlement==='opened') {
      const detail=disposition.opening!;
      check(detail!==null,'OPENING_EVIDENCE_REQUIRED','现场开验签收必须附开箱核对结果');
      check(total===portion.quantity,'OPENED_RECEIPT_FULL','现场开验须一次性核对整箱全部标示含量');
      check(disposition.missing===portion.quantity-detail.counted,'OPEN_SHORT_MISMATCH',
        '开箱少于标示的差额必须登记为 missing，不得记作收下或库存');
    } else {
      check(false,'PACKING_SETTLEMENT_REQUIRED','整箱发运行必须选择 sealed（原封签收）或 opened（现场开验）',409);
    }
  } else {
    check(disposition.settlement==='loose' && disposition.opening===null,
      'SETTLEMENT_MISMATCH','没有包装层级的发运行只能按散件签收');
  }

  check(disposition.accepted===0 || freshAt(lot,article,context.at),'NOT_FRESH_AT_RECEIPT',
    '实到批号不满足最短可使用时长，须按差异处理');
  portion.accepted+=disposition.accepted;
  portion.refused+=disposition.refused;
  portion.missing+=disposition.missing;
  lot.transit-=total;
  lot.delivered+=disposition.accepted;
  lot.held+=disposition.refused;
  // Unlocated goods remain part of the lot's accounted total. Recovery moves
  // them from this loss bucket to the receiver's quarantine.
  lot.lost+=disposition.missing;
  wanted.delivered+=disposition.accepted;
  wanted.committed-=total;
  let exceptionId: string|null=null;
  if (disposition.refused) {
    exceptionId=quarantine(context,{
      lot:lot.id,shipment:shipment.id,line:portion.id,origin:'receipt',reason:disposition.reason!,
      total:disposition.refused,
    }).id;
  }
  if (link) {
    const pc=lookup(book.cases,link.caseId,'整箱');
    if (disposition.settlement==='sealed') {
      pc.state='sealed-received';
    } else if (disposition.opening) {
      const opening=recordSiteOpening(context,{
        detail:disposition.opening,
        receiver:shipment.destination,
        shipment,
        portion,
        counted:disposition.opening.counted,
        damaged:disposition.refused,
        usable:disposition.accepted,
      });
      opening.exception=exceptionId;
    }
  }
  return exceptionId;
}

export function receipt(context: Context, command: RecordReceipt) {
  const {book,at}=context;
  const shipment=lookup(book.shipments,command.shipment,'发运');
  check(!book.receipts.has(command.receipt),'ALREADY_EXISTS','签收单编号已出现');
  check(shipment.status==='transit','STATE_NOT_IN_TRANSIT','只能签收已出库且未关闭的发运');
  const receiver=outlet(book,command.receiver,false);
  check(receiver.id===shipment.destination,'WRONG_RECEIVER','签收点与原发运接收点不同');
  const exceptions=[];
  for (const row of command.lines) {
    const item=applyDisposition(context,shipment,row);
    if (item) {
      exceptions.push(item);
    }
  }
  const evidence: Receipt={
    id:command.receipt,shipment:shipment.id,receiver:receiver.id,recordedAt:at,
    lines:command.lines.map(row=>({...row})),
  };
  book.receipts.set(evidence.id,evidence);
  const demand=lookup(book.demands,shipment.demand,'需求');
  updateDemand(demand);
  context.emit('shipment.receipt',shipment.id,[demand.id,receiver.id,evidence.id,
    ...command.lines.map(line=>lineOn(shipment,line.line).lot),
    ...shipment.lines.filter(line=>line.packing).map(line=>line.packing!.caseId),
    ...command.lines.filter(line=>line.opening).map(line=>line.opening!.id)],{
    receipt:evidence.id,lines:evidence.lines,exceptions,demandStatus:demand.status,
  });
  return {receipt:evidence,shipment,demand,exceptions};
}

export function close(context: Context, command: Close) {
  const shipment=lookup(context.book.shipments,command.shipment,'发运');
  check(shipment.status==='transit','STATE_NOT_IN_TRANSIT','发运不在运输或签收阶段');
  const outstanding=shipment.lines.filter(line=>processed(line)!==line.quantity).map(line=>line.id);
  check(!outstanding.length,'UNRECONCILED_LOAD','还有未说明去向的行 '+outstanding.join('、'));
  shipment.status='closed';
  shipment.closedAt=context.at;
  context.emit('shipment.close',shipment.id,[shipment.demand,...shipment.lines.map(line=>line.lot)],{
    accepted:sum(shipment.lines,line=>line.accepted),
    refused:sum(shipment.lines,line=>line.refused),
    missing:sum(shipment.lines,line=>line.missing-line.recovered),
  });
  return shipment;
}

export function recover(context: Context, command: Recover) {
  const shipment=lookup(context.book.shipments,command.shipment,'发运');
  check(shipment.status==='closed' || shipment.status==='transit','STATE_NOT_IN_TRANSIT','尚未出库的发运不能找回短少');
  const portion=lineOn(shipment,command.line);
  check(command.quantity<=portion.missing-portion.recovered,
    'RECOVERY_OVERAGE','找回量超出仍未定位的实物');
  const lot=lookup(context.book.lots,portion.lot,'批号');
  portion.recovered+=command.quantity;
  lot.lost-=command.quantity;
  lot.held+=command.quantity;
  const item=quarantine(context,{
    lot:lot.id,shipment:shipment.id,line:portion.id,origin:'recovered',reason:command.note,total:command.quantity,
  });
  context.emit('shipment.recover',shipment.id,[shipment.demand,lot.id,item.id],{
    portion:portion.id,quantity:command.quantity,stillMissing:portion.missing-portion.recovered,
  });
  return {shipment,exception:item};
}
