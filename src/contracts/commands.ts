
import { check, count, id, indexOfUnique, instant, keys, label, list, object, pick } from '../shared.js';
import { destinations, type Article, type DamageItem, type DemandLine, type HeldState, type ReceiptOpeningDetail, type ReceiptLine, type Refusal, type Resolution, type Settlement, type Site } from './model.js';

export interface DamageInput extends DamageItem {}

export interface LotPackingInput {
  cases: string[];
  loose: number;
}

export interface SelectionRow {
  line: string;
  // 散件行：必填，按基础单位计数；整箱行：为 null，数量由具体箱的标示含量决定。
  quantity: number | null;
  cases: string[];
}

export type Command =
  | { type: 'site.register'; site: Site }
  | { type: 'site.toggle'; site: string; enabled: boolean }
  | { type: 'article.register'; article: Article }
  | { type: 'lot.receive'; lot: string; depot: string; article: string; donatedBy: string;
      expiresAt: string; allowed: Site['destination'][]; quantity: number; condition: HeldState; reason: string | null;
      packing: LotPackingInput | null }
  | { type: 'lot.hold'; lot: string; quantity: number; reason: string }
  | { type: 'exception.decide'; exception: string; quantity: number; decision: Resolution; note: string }
  | { type: 'demand.open'; demand: string; destination: string; due: string; notes: string; lines: DemandLine[] }
  | { type: 'demand.cancel'; demand: string; reason: string }
  | { type: 'shipment.reserve'; shipment: string; demand: string; depot: string; plannedArrival: string;
      selection: SelectionRow[]; partial: boolean }
  | { type: 'shipment.depart'; shipment: string; carrier: string; loadLabel: string }
  | { type: 'shipment.cancel'; shipment: string; reason: string }
  | { type: 'shipment.receipt'; shipment: string; receipt: string; receiver: string; lines: ReceiptLine[] }
  | { type: 'shipment.close'; shipment: string }
  | { type: 'shipment.recover'; shipment: string; line: string; quantity: number; note: string }
  | { type: 'case.open'; opening: string; caseId: string; counted: number;
      damages: DamageInput[]; reason: string; demand: string | null; operator: string | null };

export interface Envelope {
  key: string;
  ifRevision: number | null;
  command: Command;
}

function flag(value: unknown, name: string): boolean {
  check(typeof value === 'boolean', 'INVALID_INPUT', name + ' 需要 true 或 false', 400);
  return value;
}

function uniqueArray<T>(value: unknown, name: string, maximum: number, parse: (value: unknown) => T,
                         getKey: (entry: T) => string): T[] {
  const entries = list(value, name, maximum).map(parse);
  indexOfUnique(entries, getKey, name);
  return entries;
}

function siteCommand(raw: Record<string, unknown>): Command {
  keys(raw, ['type','site','label','kind','destination']);
  return {
    type:'site.register',
    site:{
      id:id(raw.site,'site'),
      label:label(raw.label,'label'),
      kind:pick(raw.kind,['depot','distribution'],'kind'),
      destination:pick(raw.destination,destinations,'destination'),
      enabled:true,
    },
  };
}

function caseRef(value: unknown, name: string): string {
  if (typeof value==='string') {
    return id(value,name);
  }
  const row=object(value,name);
  return id(row.id ?? row.case ?? row.caseId ?? row.carton ?? row.packId,name);
}

function parseDamageList(value: unknown, name: string): DamageInput[] {
  if (value===undefined || value===null) {
    return [];
  }
  if (Array.isArray(value) && value.length===0) {
    return [];
  }
  return uniqueArray(value, name, 24, entry=>{
    const row=object(entry,name+' 条目');
    const itemValue=row.item ?? row.label ?? row.article ?? row.name;
    const item=label(itemValue,name+' 损坏物品',64);
    const quantity=count(row.quantity ?? row.amount,name+' 损坏数量',1);
    const reasonValue=row.reason ?? row.note ?? row.detail;
    const reason=reasonValue===undefined || reasonValue===null ? null : label(reasonValue,name+' 损坏说明',160);
    return {item,quantity,reason};
  }, entry=>entry.item+'\u0000'+(entry.reason??''));
}

function parsePack(raw: Record<string, unknown>): Article['pack'] {
  let caseUnit: unknown = raw.caseUnit ?? raw.packUnit ?? raw.caseName ?? raw.boxUnit ?? raw.cartonUnit;
  let content: unknown = raw.caseContent ?? raw.packContent ?? raw.caseQuantity ?? raw.packSize
    ?? raw.unitsPerCase ?? raw.content;
  const packing=raw.packing;
  if (packing!==undefined && packing!==null) {
    const pack=object(packing,'packing');
    keys(pack,['caseUnit','unit','caseUnitName','caseName','boxUnit','content','caseContent',
      'caseQuantity','packSize','unitsPerCase','quantity']);
    caseUnit = caseUnit ?? pack.caseUnit ?? pack.unit ?? pack.caseUnitName ?? pack.caseName ?? pack.boxUnit;
    content = content ?? pack.content ?? pack.caseContent ?? pack.caseQuantity
      ?? pack.packSize ?? pack.unitsPerCase ?? pack.quantity;
  }
  const hasUnit=caseUnit!==undefined && caseUnit!==null;
  const hasContent=content!==undefined && content!==null;
  check(hasUnit===hasContent,'INVALID_INPUT','整箱单位与整箱含量必须同时声明',400);
  if (!hasUnit) {
    return null;
  }
  return {caseUnit:label(caseUnit,'caseUnit',24), content:count(content,'caseContent',1)};
}

function articleCommand(raw: Record<string, unknown>): Command {
  keys(raw,['type','article','label','kind','unit','minimumSecondsAtDelivery',
    'caseUnit','caseContent','packUnit','packContent','caseQuantity','packSize','packing']);
  return {
    type:'article.register',
    article:{
      id:id(raw.article,'article'),
      label:label(raw.label,'label'),
      kind:pick(raw.kind,['food','drinking-water','shelter-supply'],'kind'),
      unit:label(raw.unit,'unit',24),
      minimumSecondsAtDelivery:count(raw.minimumSecondsAtDelivery,'minimumSecondsAtDelivery',0,31_536_000),
      pack:parsePack(raw),
    },
  };
}

function parseLotPacking(value: unknown): LotPackingInput | null {
  if (value===undefined || value===null) {
    return null;
  }
  const pack=object(value,'packing');
  keys(pack,['cases','caseIds','cartons','boxIds','packs','loose','looseUnits','looseQuantity']);
  const rawCases=pack.cases ?? pack.caseIds ?? pack.cartons ?? pack.boxIds ?? pack.packs;
  const cases=rawCases===undefined ? [] : uniqueArray(rawCases,'packing.cases',240,
    entry=>caseRef(entry,'case'), value=>value);
  const looseValue=pack.loose ?? pack.looseUnits ?? pack.looseQuantity ?? 0;
  const loose=count(looseValue,'packing.loose',0);
  check(cases.length>0 || loose>0,'INVALID_INPUT','包装明细至少包含一只整箱或若干散件',400);
  return {cases,loose};
}

function lotCommand(raw: Record<string, unknown>): Command {
  keys(raw,['type','lot','depot','article','donatedBy','expiresAt','allowed','quantity','condition','reason',
    'packing','cases','caseIds','cartons','boxIds','loose','looseQuantity']);
  const condition=pick(raw.condition,['available','held'],'condition');
  check(condition==='held' || raw.reason===undefined, 'INVALID_INPUT','可入库物资无需冻结说明',400);
  let packing=parseLotPacking(raw.packing);
  if (packing===null && (raw.cases!==undefined || raw.caseIds!==undefined || raw.cartons!==undefined
    || raw.boxIds!==undefined || raw.loose!==undefined || raw.looseQuantity!==undefined)) {
    packing=parseLotPacking({
      cases:raw.cases ?? raw.caseIds ?? raw.cartons ?? raw.boxIds,
      loose:raw.loose ?? raw.looseQuantity ?? 0,
    });
  }
  check(packing===null || condition==='available','INVALID_INPUT','带包装明细的批次只能按可用入库，隔离请先按总量登记',400);
  return {
    type:'lot.receive',
    lot:id(raw.lot,'lot'),
    depot:id(raw.depot,'depot'),
    article:id(raw.article,'article'),
    donatedBy:label(raw.donatedBy,'donatedBy'),
    expiresAt:instant(raw.expiresAt,'expiresAt'),
    allowed:uniqueArray(raw.allowed,'allowed',destinations.length,v=>pick(v,destinations,'allowed'),v=>v).sort(),
    quantity:count(raw.quantity,'quantity'),
    condition,
    reason:condition==='held'?label(raw.reason,'reason'):null,
    packing,
  };
}

function demandCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','demand','destination','due','notes','lines']);
  return {
    type:'demand.open',
    demand:id(raw.demand,'demand'),
    destination:id(raw.destination,'destination'),
    due:instant(raw.due,'due'),
    notes:label(raw.notes,'notes',320),
    lines:uniqueArray(raw.lines,'lines',24,entry=>{
      const line=object(entry,'line');
      keys(line,['line','article','quantity']);
      return { id:id(line.line,'line'),article:id(line.article,'article'),requested:count(line.quantity,'quantity'),
        committed:0,delivered:0 };
    },line=>line.id).sort((a,b)=>a.id.localeCompare(b.id,'en')),
  };
}

function parseSelectionRow(entry: unknown): SelectionRow {
  const row=object(entry,'selection');
  keys(row,['line','quantity','cases','caseIds','cartons','boxIds','packs','case','caseId','carton','packId']);
  const line=id(row.line,'line');
  const caseValues: unknown[] = [
    ...(Array.isArray(row.cases)?row.cases:[]),
    ...(Array.isArray(row.caseIds)?row.caseIds:[]),
    ...(Array.isArray(row.cartons)?row.cartons:[]),
    ...(Array.isArray(row.boxIds)?row.boxIds:[]),
    ...(Array.isArray(row.packs)?row.packs:[]),
  ];
  for (const singular of [row.case, row.caseId, row.carton, row.packId]) {
    if (singular!==undefined && singular!==null) {
      caseValues.push(singular);
    }
  }
  const cases=caseValues.length===0 ? [] : uniqueArray(caseValues,'selection.cases',24,
    value=>caseRef(value,'case'), value=>value);
  const hasQuantity=row.quantity!==undefined && row.quantity!==null;
  if (cases.length>0) {
    check(!hasQuantity || typeof row.quantity==='number' && Number.isSafeInteger(row.quantity) && row.quantity>=1,
      'INVALID_INPUT','整箱选择行的数量须为正整数或省略（按箱内标示含量）',400);
    return {line, quantity:hasQuantity?count(row.quantity,'quantity'):null, cases};
  }
  check(hasQuantity,'INVALID_INPUT','散件选择行需要数量',400);
  return {line, quantity:count(row.quantity,'quantity'), cases:[]};
}

function reserveCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','shipment','demand','depot','plannedArrival','selection','partial']);
  return {
    type:'shipment.reserve',
    shipment:id(raw.shipment,'shipment'),
    demand:id(raw.demand,'demand'),
    depot:id(raw.depot,'depot'),
    plannedArrival:instant(raw.plannedArrival,'plannedArrival'),
    selection:uniqueArray(raw.selection,'selection',24,parseSelectionRow,row=>row.line)
      .sort((a,b)=>a.line.localeCompare(b.line,'en')),
    partial:flag(raw.partial,'partial'),
  };
}

function parseSettlement(value: unknown, hasOpening: boolean): Settlement {
  if (value===undefined || value===null) {
    return hasOpening ? 'opened' : 'loose';
  }
  if (value==='loose' || value==='single' || value==='pieces') {
    return 'loose';
  }
  if (value==='sealed' || value==='case' || value==='intact' || value==='unopened' || value==='original') {
    return 'sealed';
  }
  if (value==='opened' || value==='site-open' || value==='inspected' || value==='loose-after-open'
    || value==='on-site-open' || value==='opened-on-site') {
    return 'opened';
  }
  if (value==='case-sealed' || value==='box-sealed' || value==='sealed-case') {
    return 'sealed';
  }
  check(false,'INVALID_INPUT','settlement 只能是 loose、sealed 或 opened',400);
  return 'loose';
}

function parseReceiptOpening(value: unknown): ReceiptOpeningDetail {
  const raw=object(value,'opening');
  keys(raw,['id','opening','openId','counted','actual','damages','damageItems','losses','lossItems',
    'basis','reason','note']);
  const idValue=raw.id ?? raw.opening ?? raw.openId;
  const openingId=id(idValue,'opening');
  const counted=count(raw.counted ?? raw.actual,'opening.counted',0);
  const damages=parseDamageList(raw.damages ?? raw.damageItems ?? raw.losses ?? raw.lossItems,'opening.damages');
  const basisValue=raw.basis ?? raw.reason ?? raw.note;
  const basis=label(basisValue,'opening.basis',320);
  const note=raw.note===undefined || raw.note===null ? null : label(raw.note,'opening.note',160);
  return {id:openingId,counted,damageItems:damages,basis,note};
}

function receiptCommand(raw:Record<string,unknown>):Command {
  keys(raw,['type','shipment','receipt','receiver','lines']);
  return {
    type:'shipment.receipt',
    shipment:id(raw.shipment,'shipment'),
    receipt:id(raw.receipt,'receipt'),
    receiver:id(raw.receiver,'receiver'),
    lines:uniqueArray(raw.lines,'lines',120,entry=>{
      const row=object(entry,'receipt line');
      keys(row,['line','accepted','refused','missing','reason','settlement','mode','receiptType',
        'deliveryMode','opening','open','inspection','caseOpening']);
      const accepted=count(row.accepted,'accepted',0);
      const refused=count(row.refused,'refused',0);
      const missing=count(row.missing,'missing',0);
      check(accepted+refused+missing>0 && accepted+refused+missing<=1_000_000,
        'INVALID_INPUT','签收行处理数量不在范围内',400);
      check(refused>0 || row.reason===undefined,'INVALID_INPUT','没有拒收数量时不能填写拒收原因',400);
      const openingValue=row.opening ?? row.open ?? row.inspection ?? row.caseOpening;
      const opening=openingValue===undefined || openingValue===null ? null : parseReceiptOpening(openingValue);
      const settlement=parseSettlement(
        row.settlement ?? row.mode ?? row.receiptType ?? row.deliveryMode, opening!==null);
      check(settlement!=='opened' || opening!==null,'INVALID_INPUT','现场开验签收必须附带开箱核对结果',400);
      check(settlement!=='sealed' || (!opening && refused===0 && missing===0),
        'INVALID_INPUT','原封箱签收只能整箱按标示量收下，不能同时登记拒收、短少或现场开箱',400);
      if (opening) {
        const damaged=opening.damageItems.reduce((sum,item)=>sum+item.quantity,0);
        check(damaged===refused,'INVALID_INPUT','开箱损坏明细数量与拒收数量不一致',400);
        check(opening.counted===accepted+refused,'INVALID_INPUT','开箱实点数量须等于收下散件与损坏数量之和',400);
        check(refused>0 === (row.reason!==undefined && row.reason!==null),'INVALID_INPUT','损坏拒收需要原因',400);
      }
      return {
        line:id(row.line,'line'),
        accepted,refused,missing,
        reason:refused>0?pick<Refusal>(row.reason,['damaged','expired','wrong-label'],'reason'):null,
        settlement,
        opening,
      } satisfies ReceiptLine;
    },row=>row.line).sort((a,b)=>a.line.localeCompare(b.line,'en')),
  };
}

function openCaseCommand(raw: Record<string,unknown>): Command {
  keys(raw,['type','opening','id','case','caseId','carton','pack','packId','box','boxId',
    'counted','actual','loose','usable','looseCount','damages','damageItems','losses','lossItems',
    'reason','basis','demand','operator','operatorName','note']);
  const opening=id(raw.opening ?? raw.id,'opening');
  const caseValue=raw.case ?? raw.caseId ?? raw.carton ?? raw.pack ?? raw.packId ?? raw.box ?? raw.boxId;
  check(caseValue!==undefined && caseValue!==null,'INVALID_INPUT','case 需要指定要拆开的具体整箱编号',400);
  const caseId=caseRef(caseValue,'case');
  const damages=parseDamageList(raw.damages ?? raw.damageItems ?? raw.losses ?? raw.lossItems,'damages');
  let countedValue: unknown = raw.counted ?? raw.actual;
  if (countedValue===undefined || countedValue===null) {
    const looseValue=raw.loose ?? raw.usable ?? raw.looseCount;
    if (looseValue!==undefined && looseValue!==null) {
      countedValue=count(looseValue,'loose',0)+damages.reduce((sum,item)=>sum+item.quantity,0);
    }
  }
  const counted=countedValue===undefined ? 0 : count(countedValue,'counted',0);
  const reason=label(raw.reason ?? raw.basis ?? raw.note,'reason',320);
  const demand=raw.demand===undefined || raw.demand===null ? null : id(raw.demand,'demand');
  const operatorValue=raw.operator ?? raw.operatorName;
  const operator=operatorValue===undefined || operatorValue===null ? null : label(operatorValue,'operator',64);
  return {type:'case.open',opening,caseId,counted,damages,reason,demand,operator};
}

export function parseCommand(input: unknown): Command {
  const raw=object(input,'command');
  switch(raw.type) {
    case 'site.register':
      return siteCommand(raw);
    case 'site.toggle':
      keys(raw,['type','site','enabled']);
      return {type:raw.type,site:id(raw.site,'site'),enabled:flag(raw.enabled,'enabled')};
    case 'article.register':
      return articleCommand(raw);
    case 'lot.receive':
      return lotCommand(raw);
    case 'lot.hold':
      keys(raw,['type','lot','quantity','reason']);
      return {type:raw.type,lot:id(raw.lot,'lot'),quantity:count(raw.quantity,'quantity'),reason:label(raw.reason,'reason')};
    case 'exception.decide':
      keys(raw,['type','exception','quantity','decision','note']);
      return {type:raw.type,exception:id(raw.exception,'exception'),quantity:count(raw.quantity,'quantity'),
        decision:pick(raw.decision,['release','dispose'],'decision'),note:label(raw.note,'note')};
    case 'demand.open':
      return demandCommand(raw);
    case 'demand.cancel':
      keys(raw,['type','demand','reason']);
      return {type:raw.type,demand:id(raw.demand,'demand'),reason:label(raw.reason,'reason')};
    case 'shipment.reserve':
      return reserveCommand(raw);
    case 'shipment.depart':
      keys(raw,['type','shipment','carrier','loadLabel']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment'),carrier:label(raw.carrier,'carrier'),
        loadLabel:id(raw.loadLabel,'loadLabel')};
    case 'shipment.cancel':
      keys(raw,['type','shipment','reason']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment'),reason:label(raw.reason,'reason')};
    case 'shipment.receipt':
      return receiptCommand(raw);
    case 'shipment.close':
      keys(raw,['type','shipment']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment')};
    case 'shipment.recover':
      keys(raw,['type','shipment','line','quantity','note']);
      return {type:raw.type,shipment:id(raw.shipment,'shipment'),line:id(raw.line,'line'),
        quantity:count(raw.quantity,'quantity'),note:label(raw.note,'note')};
    case 'case.open':
    case 'carton.open':
    case 'pack.open':
    case 'box.open':
      return openCaseCommand(raw);
    default:
      check(false,'UNKNOWN_COMMAND','无法识别的业务操作',400);
  }
}

export function parseEnvelope(input: unknown): Envelope {
  const raw=object(input,'request');
  keys(raw,['key','ifRevision','command']);
  return {
    key:id(raw.key,'key'),
    ifRevision:raw.ifRevision===undefined || raw.ifRevision===null ? null : count(raw.ifRevision,'ifRevision',0,Number.MAX_SAFE_INTEGER),
    command:parseCommand(raw.command),
  };
}
