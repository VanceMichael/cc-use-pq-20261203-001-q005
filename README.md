
# 救援物资调度与签收台

适用于有多个本地仓库和接收点的物资调度。服务将预留、车辆交接、实际签收和差异处理登记为不同状态，支持按批号追查去向。

除按固定单位记录的普通物资外，同一批号还可以存在包装层级：物资先声明“整箱含量”（基础散件单位，如每箱 24 件），入库时登记一只只具编号的原封箱与已开箱散件。原封箱是可单独承诺、装车和签收的具体实物；仓内拆箱必须登记实点散件、确认损坏和少于标示的差额。库存、承诺、签收、开箱记录和流水都带批号与箱编号，可从任一入口追到批次和开箱依据。没有声明整箱含量的物资继续按单一单位使用，行为与旧版完全一致。

## 启动和检查

使用 Node.js 22.13 或更新版本。TypeScript 编译器版本在锁文件中固定。

    npm ci
    npm run build
    npm start

服务默认监听 127.0.0.1:3100，环境变量 PORT、HOST 和 RELIEF_DATABASE 可指定监听方式和 SQLite 路径。默认数据库位于 data/relief.sqlite。服务用于受控本机或内网环境，假设访问者是有权操作的值班人员。独立演示使用临时数据库。

    npm test
    npm run acceptance

验收会通过 HTTP 完成一笔真实的入库、预留、出库与签收。最后将拒收部分和后来找回的短少留在隔离状态，再重开台账核对。

同一验收入口还会核对一笔跨班包装办理：同批生活用品先保留一箱原封货按带货标签发往下一班交接点并原封签收；再安排拆另一箱（少量确认损坏），散件不足时拆第三箱补货（其中一箱少于标示含量，差额只记损耗）；随后同批散件单独发运签收；另有一笔出库后现场开验签收，区分原封箱与现场收下的散件。脚本会经 `/api/cases`、`/api/openings`、批号视图、时间线和库存流水追到开箱依据、损坏明细与剩余，并在重开数据库后核对完整性。

## 登记和写入

POST /api/commands 接受 JSON 对象。外层 key 是全服务唯一的请求编号，command 包含业务操作及参数，ifRevision 可要求从指定台账版本办理。成功新建返回 201，完全相同的请求重试返回原回执和 200，复用编号改内容或过时版本返回 409。响应 ETag 提供台账版本，时间使用精确到秒的 UTC。

| 操作 | 主要字段 |
| --- | --- |
| site.register | site、label、kind（depot 或 distribution）、destination（general、shelter 或 clinic） |
| site.toggle | site、enabled |
| article.register | article、label、kind（food、drinking-water 或 shelter-supply）、unit（散件/基础单位）、minimumSecondsAtDelivery；有包装层级时再加 caseUnit（如“箱”）与 caseContent（每箱标示的基础单位数），或用 packing:{caseUnit,content} |
| lot.receive | lot、depot、article、donatedBy、expiresAt、allowed（接收类别数组）、quantity、condition（available 或 held），隔离需有 reason；包装批次加 packing:{cases:[箱编号…],loose:已开箱散件数}，且 quantity 必须等于 箱数×caseContent+loose |
| lot.hold | lot、quantity、reason |
| exception.decide | exception、quantity、decision（release 或 dispose）、note |
| demand.open | demand、destination、due、notes、lines（每行的 line、article、quantity） |
| demand.cancel | demand、reason |
| shipment.reserve | shipment、demand、depot、plannedArrival、selection（散件行给 line、quantity；原封箱行给 line、cases:[具体箱编号]，quantity 可省略或等于所选箱标示含量合计）、partial |
| shipment.depart | shipment、carrier、loadLabel |
| shipment.cancel | shipment、reason |
| shipment.receipt | shipment、receipt、receiver、lines（每行的 line、accepted、refused、missing），拒收需给 reason（damaged、expired 或 wrong-label）；整箱行用 settlement：sealed（按标示量原封收下，只能整行一次）或 opened（现场开验，另附 opening:{id,counted,damages:[{item,quantity,reason}],basis}，并使 counted=accepted+refused、missing=标示量-counted、损坏明细合计=refused）；省略 settlement 的整箱整量收下按 sealed 处理 |
| shipment.close | shipment |
| shipment.recover | shipment、line、quantity、note |
| case.open | opening（开箱记录编号）、case（具体可调原封箱编号，别名 caseId/carton）、counted（实点总数，≤标示含量）、damages（确认损坏物品明细 [{item,quantity,reason}]）、reason/basis（开箱依据）、demand（可选关联需求）、operator（可选）。仓内开箱把标示量从 sealed 桶转出：实际可用散件计入 available，损坏计入 held 并开 case-opening 隔离，少于标示的差额计入 lost；只按实际可用散件兑现 |

同一批号可拆给多个需求，预留按可满足用途及送达时效的批号尽早到期排序。待出库发运可以整笔取消。已出库只有最终说明各行实物去向才可关闭。确认的短少找回后进入接收点隔离，需求只有实际签收后才扣减未收货量。停用接收点不能接新单，但已经发出的货依然可以据实登记。仓内隔离只在尚未过期且仓库可受理时可以放行。接收点隔离品只办理就地处置。

包装层级的守恒规则：批号账面在原有 available/held/reserved/transit/delivered/disposed/lost 之外增加 sealed（仍为原封箱的折合基础单位），恒等式为 total = available + sealed + held + reserved + transit + delivered + disposed + lost。点名整箱的预留把对应箱从 sealed 锁到 reserved 并在箱台账上写明发运与行；出库后到 transit；原封签收后箱为 sealed-received，现场开验或仓内开箱后箱为 opened 并挂开箱记录。只有 state 为 sealed 的箱可被 `case.open` 拆箱或被新预留点名；已承诺、在途、已签收或已开的箱都会返回 CASE_NOT_CALLABLE，因此同一个整箱不可能先作为原封承诺给一站、再作为散件答应给另一站。开箱实点少于标示时，差额进 lost 而不是 available 或 delivered，未满足的需求行保持 open，可再拆别的可调箱或补散件后继续预留。

## 查询

- GET /api/directory 读取地点和物资配置（含每个物资的 pack 整箱声明）。
- GET /api/inventory 可按 depot、article 筛选，GET /api/ledger 核对各类存量及差额（含 sealed 原封箱桶）。
- GET /api/lots/{id}、/api/demands/{id}、/api/shipments/{id}、/api/exceptions/{id} 查看跟踪详情；批号详情同时返回 cases（箱台账及开箱摘要）、openings（开箱记录）、exceptions 和 transfers。
- GET /api/cases、/api/cases/{id}（别名 /api/cartons）查看具体整箱的状态、所属批号、承诺发运行、签收方式与开箱记录；GET /api/openings、/api/openings/{id} 查看开箱依据、标示/实点/损坏/可用/差额、损坏物品明细和隔离记录，列表可用 ?lot= 按批号过滤。
- GET /api/shipments/{id}/manifest 查看装车单（整箱行带 packing.caseId 与交付方式，包装分组给出箱数和折合件数）。
- GET /api/boards/{site}?through=... 看接收点当班货物，GET /api/depot-board?depot=...&until=... 看仓内和装车状态，两者可给 at。视图按当前台账解释观察时刻，不提供历史状态。
- GET /api/forecast?depots=...&horizon=... 可给 at 和 leadSeconds，按期限试算余量，逗号分隔仓库编号。试算没有预留效力。GET /api/availability?depot=...&demand=...&arrival=... 查看单仓可用性。
- GET /api/stock-flow?lot=...&from=...&until=... 读指定时段（含起点、不含终点）的库存流水和期初期末，支持 after、limit。每个事件的多个去向会一起返回。
- GET /api/timeline 可按 subject 查业务记账，after 是上页返回的游标，limit 控制每页条数。GET /api/integrity 核对当前业务快照和流水的完整性。
