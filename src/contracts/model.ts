
export const destinations = ['general', 'shelter', 'clinic'] as const;
export type Destination = typeof destinations[number];
export type HeldState = 'held' | 'available';
export type Refusal = 'damaged' | 'expired' | 'wrong-label';
export type Resolution = 'release' | 'dispose';
export type DispatchStatus = 'loading' | 'transit' | 'closed' | 'cancelled';
export type DemandStatus = 'open' | 'cancelled' | 'fulfilled';
export type ContainerKind = 'food' | 'drinking-water' | 'shelter-supply';

// 包装层级：物资的基础单位是散件单位（如“包”），整箱按 caseUnit 计数，
// 每箱标示含量 content 个基础单位。未声明 pack 的物资继续按单一单位使用。
export interface PackSpec {
  caseUnit: string;
  content: number;
}

// 整箱实例的生命周期。原封箱是可调用的具体实物，承诺、出库、签收都锁定到箱编号。
export type CaseState = 'sealed' | 'committed' | 'transit' | 'sealed-received' | 'opened';
export type OpeningKind = 'warehouse' | 'site';
// 签收时对一笔发运行的履约方式：普通散件、原封整箱签收、现场开验后收散件。
export type Settlement = 'loose' | 'sealed' | 'opened';

export interface DamageItem {
  item: string;
  quantity: number;
  reason: string | null;
}

export interface PackCase {
  id: string;
  lot: string;
  article: string;
  depot: string;
  caseUnit: string;
  declared: number;
  state: CaseState;
  shipment: string | null;
  line: string | null;
  opening: string | null;
  openedAt: string | null;
}

export interface PackOpening {
  id: string;
  kind: OpeningKind;
  caseId: string;
  lot: string;
  article: string;
  depot: string | null;
  site: string | null;
  shipment: string | null;
  line: string | null;
  basis: string;
  demand: string | null;
  declared: number;
  counted: number;
  damaged: number;
  usable: number;
  short: number;
  damageItems: DamageItem[];
  exception: string | null;
  at: string;
  operator: string | null;
}

// 发运行携带的整箱承诺凭据：一行对应一只具体原封箱。
export interface PackingLink {
  mode: 'sealed';
  caseId: string;
  caseUnit: string;
  declared: number;
}

export interface Site {
  id: string;
  label: string;
  kind: 'depot' | 'distribution';
  destination: Destination;
  enabled: boolean;
}

export interface Article {
  id: string;
  label: string;
  kind: ContainerKind;
  minimumSecondsAtDelivery: number;
  unit: string;
  pack: PackSpec | null;
}

export interface Lot {
  id: string;
  article: string;
  depot: string;
  donatedBy: string;
  allowed: Destination[];
  expiresAt: string;
  arrivedAt: string;
  total: number;
  available: number;
  // 仍以原封整箱形式在仓、尚未被承诺的折合基础单位数（每箱按标示含量计）。
  sealed: number;
  held: number;
  reserved: number;
  transit: number;
  delivered: number;
  disposed: number;
  lost: number;
}

export interface DemandLine {
  id: string;
  article: string;
  requested: number;
  committed: number;
  delivered: number;
}

export interface Demand {
  id: string;
  destination: string;
  due: string;
  raisedAt: string;
  notes: string;
  status: DemandStatus;
  lines: DemandLine[];
}

export interface ShipmentLine {
  id: string;
  demandLine: string;
  lot: string;
  quantity: number;
  accepted: number;
  refused: number;
  missing: number;
  recovered: number;
  packing: PackingLink | null;
}

export interface ReceiptLine {
  line: string;
  accepted: number;
  refused: number;
  missing: number;
  reason: Refusal | null;
  settlement: Settlement;
  opening: ReceiptOpeningDetail | null;
}

export interface ReceiptOpeningDetail {
  id: string;
  counted: number;
  damageItems: DamageItem[];
  basis: string;
  note: string | null;
}

export interface Shipment {
  id: string;
  demand: string;
  depot: string;
  destination: string;
  plannedArrival: string;
  createdAt: string;
  departedAt: string | null;
  closedAt: string | null;
  loadLabel: string | null;
  carrier: string | null;
  status: DispatchStatus;
  lines: ShipmentLine[];
}

export interface Exception {
  id: string;
  lot: string;
  shipment: string | null;
  line: string | null;
  openedAt: string;
  origin: 'depot-intake' | 'depot-inspection' | 'case-opening' | 'receipt' | 'recovered';
  reason: string;
  total: number;
  remaining: number;
  released: number;
  disposed: number;
  closedAt: string | null;
}

export interface ReceiptLine {
  line: string;
  accepted: number;
  refused: number;
  missing: number;
  reason: Refusal | null;
}

export interface Receipt {
  id: string;
  shipment: string;
  receiver: string;
  recordedAt: string;
  lines: ReceiptLine[];
}

export interface Book {
  version: 1;
  revision: number;
  events: number;
  lastTime: string | null;
  sites: Map<string, Site>;
  articles: Map<string, Article>;
  lots: Map<string, Lot>;
  demands: Map<string, Demand>;
  shipments: Map<string, Shipment>;
  exceptions: Map<string, Exception>;
  receipts: Map<string, Receipt>;
  cases: Map<string, PackCase>;
  openings: Map<string, PackOpening>;
}

export interface Event {
  seq: number;
  revision: number;
  kind: string;
  at: string;
  subject: string;
  links: string[];
  details: unknown;
}

export interface Context {
  book: Book;
  at: string;
  emit(kind: string, subject: string, links: string[], details: unknown): void;
}

export function empty(): Book {
  return {
    version: 1, revision: 0, events: 0, lastTime: null,
    sites: new Map(),
    articles: new Map(),
    lots: new Map(),
    demands: new Map(),
    shipments: new Map(),
    exceptions: new Map(),
    receipts: new Map(),
    cases: new Map(),
    openings: new Map(),
  };
}

type BookFields = Omit<Book, 'version' | 'revision' | 'events' | 'lastTime'>;
type EntryType<T> = T extends Map<string, infer Value> ? Value : never;
type Serialized = Pick<Book, 'version' | 'revision' | 'events' | 'lastTime'>
  & { [K in keyof BookFields]: [string, EntryType<BookFields[K]>][] };

function sorted<T>(source: Map<string, T>): [string, T][] {
  return [...source].sort(([a], [b]) => a.localeCompare(b, 'en'));
}

// 快照可能来自包装层级上线前的台账；补齐新字段的默认值，使旧库仍可重开核对。
function migrate(book: Book): Book {
  for (const article of book.articles.values()) {
    if (article.pack === undefined) {
      article.pack = null;
    }
  }
  for (const lot of book.lots.values()) {
    if (typeof lot.sealed !== 'number') {
      lot.sealed = 0;
    }
  }
  for (const shipment of book.shipments.values()) {
    for (const line of shipment.lines) {
      if (line.packing === undefined) {
        line.packing = null;
      }
    }
  }
  for (const receipt of book.receipts.values()) {
    for (const line of receipt.lines) {
      if (line.settlement === undefined) {
        line.settlement = 'loose';
      }
      if (line.opening === undefined) {
        line.opening = null;
      }
    }
  }
  return book;
}

export function encode(book: Book): Serialized {
  return {
    version: 1,
    revision: book.revision,
    events: book.events,
    lastTime: book.lastTime,
    sites: sorted(book.sites),
    articles: sorted(book.articles),
    lots: sorted(book.lots),
    demands: sorted(book.demands),
    shipments: sorted(book.shipments),
    exceptions: sorted(book.exceptions),
    receipts: sorted(book.receipts),
    cases: sorted(book.cases),
    openings: sorted(book.openings),
  };
}

export function decode(source: string): Book {
  const data = JSON.parse(source) as Partial<Serialized> & {
    version?: number;
    revision?: number;
    events?: number;
    lastTime?: string | null;
  };
  if (data.version !== 1) {
    throw new Error('不支持的台账版本');
  }
  return migrate({
    version: 1,
    revision: data.revision ?? 0,
    events: data.events ?? 0,
    lastTime: data.lastTime ?? null,
    sites: new Map(data.sites ?? []),
    articles: new Map(data.articles ?? []),
    lots: new Map(data.lots ?? []),
    demands: new Map(data.demands ?? []),
    shipments: new Map(data.shipments ?? []),
    exceptions: new Map(data.exceptions ?? []),
    receipts: new Map(data.receipts ?? []),
    cases: new Map(data.cases ?? []),
    openings: new Map(data.openings ?? []),
  });
}
