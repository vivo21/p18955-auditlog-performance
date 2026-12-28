# TASK：审计日志检索与统计页性能优化（Next.js 15 + PostgreSQL 17，120 万行）

> 题包编号 p18955-auditlog-performance。本文件是题面与契约（判分只看本文件写明的口径）。
> 分支：`main` 为带缺陷的初始工程；`solution-ref`、`alt-ref` 为两套正确实现；`evade-1/2/3` 为三类典型规避写法。

## 1. 背景与目标

`auditlog/` 是一个 Next.js 15 App Router 应用（TypeScript 5.7 + React 19 + `pg` + `pg-cursor`），
后端是 PostgreSQL 17.6 的 `audit_logs` 表（120 万行、6 个租户、180 天）。
功能都能跑，但性能与边界存在六面缺陷。目标：在不改变对外契约的前提下，把读写路径改造成可随数据量伸缩的实现。

判分不看毫秒，只看**访问模式**：每条请求发出的 SQL 条数、执行计划节点（Seq Scan / Sort / 索引名与列序）、
索引目录（`pg_index`）、导出时的驻留堆增量、CSV 字节、前端 DOM 行数与请求次数。

## 2. 初始工程结构与缺陷清单

```
package.json / package-lock.json      # workspaces: auditlog
vitest.config.ts                      # 判分配置（alias、jsdom、globalSetup）
migrations/001_auditlog.sql           # 表结构 + CREATE EXTENSION pg_trgm
migrations/002_indexes.sql            # 初始为空（只有一行注释）：走查索引由解法补
auditlog/next.config.mjs              # serverExternalPackages: ["pg","pg-cursor"]
auditlog/scripts/migrate.js           # 建库 + 顺序执行 migrations/*.sql（幂等）
auditlog/scripts/seed.mjs             # 确定性灌数 120 万行（SEED=20261227，pg-copy-streams）
auditlog/lib/db.ts                    # 连接池、SQL 观测层（withTrace/query/openStream）、堆采样
auditlog/lib/filters.ts               # 参数解析与校验、筛选指纹（契约，不得改）
auditlog/lib/csv.ts                   # CSV 头/范围注释/最小引号/列元组（契约，不得改）
auditlog/lib/repo.ts                  # 数据访问层（初始实现：性能与边界缺陷都在这里）
auditlog/lib/pg-cursor.d.ts
auditlog/app/api/audit/route.ts            # 列表
auditlog/app/api/audit/export/route.ts     # CSV 导出
auditlog/app/api/stats/overview/route.ts   # 统计卡
auditlog/app/api/stats/daily/route.ts      # 按日柱
auditlog/app/api/stats/actions/route.ts    # 按动作计数
auditlog/app/api/diag/last-sql/route.ts    # 回读最近一次非诊断请求的语句表
auditlog/app/api/diag/mem/route.ts         # 回读 exportHeapDelta
auditlog/app/api/health/route.ts
auditlog/app/layout.tsx / page.tsx / globals.css
auditlog/components/AuditPage.tsx     # 前端审计页（初始实现无虚拟化/防抖/取消）
verifier/                             # 判分夹具与 6 个测试文件（32 例，六分支逐字节一致）
```

初始实现的缺陷（`main` 分支实测 27 红 / 5 绿，见 `evidence/runs/1_baseline_main.txt`）：

1. **列表 N+1 与重复计数**：每页 25 行逐行回表查 `actors.name` 与 `actions.label`（每页 1+2+25×2=53 条 SQL）；
   同一筛选连续发两条相同的 `count(*)`。
2. **深翻页**：只支持 `LIMIT/OFFSET`，`next_cursor` 恒为 `null`；越深越慢且无法与筛选绑定。
3. **统计逐日逐动作**：按日统计对每天发一条 `count`（30 天 = 30 条）；概览按动作逐个计数（26 条）；
   按动作计数 25 条。
4. **导出整包缓冲**：`SELECT` 全量进内存拼成一个大字符串一次性返回（50 万行时驻留堆增量数百 MB），
   没有流式输出。
5. **时间上界错**：`to` 写成 `created_at <= to 00:00:00Z`，把 `to` 当天整天漏掉。
6. **前端**：首屏拉 100 行全部渲染；每个按键立即发请求、无防抖、不取消旧请求、迟到响应覆盖新结果；
   不处理 `next_cursor`。

## 3. 对外契约

### 3.1 数据与种子

- 表：`tenants(id,name,slug,plan)`、`actors(id,tenant_id,name,email,role)`、`actions(code,label,category,sort_no)`、
  `audit_logs(id bigserial, tenant_id int, created_at timestamptz, actor_id int, action text,
  resource_type text, target text, metadata text, ip text)`。
- 数据全合成、确定性：`SEED=20261227`，`auditlog/scripts/seed.mjs` 用公式哈希生成
  6 租户 / 400 操作人 / 24 动作 / 12 资源类型 / 1,200,000 行日志（180 天 UTC）。
  租户行数：1→500000、2→250000、3→200000、4→100000、5→80000、6→70000。
  指纹：`md5` 摘要 `6ca1134e3064ae5606fd4983c391410c`（seed 输出 `fingerprint` 字段，两次运行一致）。
- 边界锚点：id 1..200 固定 `2026-12-20T00:00:00Z`（同时间戳靠 id 决胜）；201..210 固定 `2026-11-02T00:00:00Z`；
  211..220 固定 `2026-11-01T23:59:59Z`；221..230 固定 `2026-11-01T00:00:00Z`；
  211..230 的 metadata 含 `edge-probe`；租户 6 逢 `day%17==0` 顺延一天制造空日。

### 3.2 列表 API `GET /api/audit`

参数（`auditlog/lib/filters.ts` 解析，校验失败返回 `422 {error:{code,message}}`）：

| 参数 | 规则 | 错误码 |
| --- | --- | --- |
| `tenant_id` | 必填，1–6 整数 | `invalid_tenant` |
| `action` | 可空，24 个动作 code 之一 | `invalid_action` |
| `actor_id` | 可空，1–400 整数 | `invalid_actor` |
| `from` / `to` | 可空，`YYYY-MM-DD` 真实日历日，`from <= to`；**UTC 双闭日**：`created_at >= from 00:00Z` 且 `created_at < (to+1d) 00:00Z` | `invalid_date_range` |
| `q` | 可空，去首尾空白后非空才生效；对 `metadata` 做 `ILIKE '%…%'`（`\ % _` 转义） | — |
| `page` | 可空，正整数（无游标时的 OFFSET 兼容入口） | `invalid_page` |
| `page_size` | 可空，1–100，默认 25 | `invalid_page_size` |
| `cursor` | 可空，键集游标（不透明字符串）；与筛选条件绑定 | `invalid_cursor` / `cursor_filter_mismatch` |

响应 200：`{ items, total, page, page_size, next_cursor }`

- `items[]` 字段：`id, tenant_id, created_at(ISO 毫秒 UTC), actor_id, actor_name, action, action_label,
  resource_type, target, metadata, ip`；顺序固定 `created_at DESC, id DESC`。
- `total`：同一筛选条件下的总行数（不含游标条件），每次请求都是当前库里的一致结果（新增日志立即可见）。
- `next_cursor`：本页之后还有数据时为不透明字符串；已到末页（包括恰好满页且无更多行）时为 `null`。
- 游标翻页：带 `cursor` 时返回紧接上一页末行之后的 `page_size` 行；`total` 与首页一致；
  游标绑定筛选指纹（`tenant_id|action|actorId|from|to|q`），换筛选带旧游标必须 `422 cursor_filter_mismatch`；
  格式非法必须 `422 invalid_cursor`。
- 越界页（`page` 过大）：200、`items=[]`、`next_cursor=null`、`total` 仍为总数。

### 3.3 统计 API

- `GET /api/stats/overview?tenant_id=&action=&actor_id=&from=&to=&q=`
  → `{ total, actors, actions }`：`total`=行数，`actors`=不同 `actor_id` 数，`actions`=不同 `action` 数。
- `GET /api/stats/daily?tenant_id=&from=&to=`：`from` 缺省为 `to` 往前 29 天，`to` 缺省 `2026-12-20`，
  跨度最多 200 天（超限 `422 invalid_date_range`）。→ `{ days:[{day:"YYYY-MM-DD",count}], from, to }`，
  按 UTC 日连续列出区间内每一天，**空日补零**。
- `GET /api/stats/actions?tenant_id=&action=&actor_id=&from=&to=&q=`
  → `{ items:[{action,label,count}] }`，恒 24 项（无日志的动作 count=0）；
  排序 `count DESC, action ASC`。
- 读后写可见：任何统计结果不得被进程内存缓存，新增日志后同一查询必须立即反映。

### 3.4 导出 API `GET /api/audit/export`

- 参数同列表筛选（`tenant_id` 必填 + `action/actor_id/from/to/q`），顺序 `created_at DESC, id DESC`。
- 响应 `200 text/csv; charset=utf-8`，流式输出，内容逐字节满足：
  - 第 1 行范围注释：`# auditlog-export tenant_id=<id> from=<from|*> to=<to|*> action=<action|*> actor=<actor_id|*> q=<q|*>`
  - 第 2 行表头：`id,created_at,tenant_id,actor_id,actor_name,action,action_label,resource_type,target,metadata,ip`
  - 之后每行一条日志，11 列；换行 LF；最小引号（字段含 `,` `"` `\n` `\r` 才用双引号包裹，内部 `"` 翻倍）；
    `created_at` 为 ISO 毫秒 UTC。
  - 首个数据块必须只含注释+表头（<16KB），不得等全量生成完才吐第一块。
- 驻留堆：路由在导出开始与写完响应体前各采一次 `heapUsed`（判分环境 `NODE_OPTIONS=--expose-gc`，
  采样前 `sampleHeapDelta` 会先触发两次 GC），差值写入 `diagState.exportHeapDelta`，
  由 `GET /api/diag/mem` 以 `exportHeapDelta` 暴露。50 万行导出须 `< 35MB`。

### 3.5 前端 `auditlog/components/AuditPage.tsx`

`"use client"` 组件，导出 `AuditPage`、`ROW_HEIGHT=40`、`VIEW_HEIGHT=400` 与类型。

- Props：`{ fetchImpl?, apiBase?, tenantId=1, pageSize=25 }`（默认 `pageSize` 必须为 25）。
- DOM 契约：
  - 搜索框 `aria-label="搜索审计日志"`；
  - `[data-total]` 文本含总数（`共 N 条`）；
  - `[data-loading]` 加载中提示；
  - 错误 `role="alert"` 文本 `日志加载失败，请稍后重试`；
  - `[data-viewport]` 带 `data-row-height={ROW_HEIGHT}`、`data-view-height={VIEW_HEIGHT}`，`scrollTop` 可滚动；
  - 行元素 `[data-row]`，文本含 `#<id> ` 及 created_at / actor_name / action_label / target / metadata / ip；
  - 空态 `[data-empty]` 文本 `没有匹配的日志`。
- 行为契约：
  - 挂载后立即且只发 1 次请求 `GET {apiBase}/api/audit?tenant_id=<id>&page=1&page_size=<size>`（无 `q`）；
  - 虚拟窗口：DOM 中 `[data-row]` 数量只与视口有关（首屏与滚动后均 10–18 行），不随已加载条数增长；
  - 滚动到底（`scrollTop + VIEW_HEIGHT >= 已加载行数*ROW_HEIGHT`）且 `next_cursor` 非空时，
    带 `cursor=<next_cursor>` 拉下一页并追加；`next_cursor=null` 后不再请求；
  - 搜索输入 300ms 防抖：连续输入只在停顿 300ms 后发一次请求，参数为最后一次输入；
  - 清空输入是明确动作：不等防抖，立即取消在途请求并重新加载未筛选首页（URL 不含 `q=`）；
  - 新查询开始时中止（abort）在途旧请求；迟到的旧响应不得覆盖新结果。

### 3.6 观测层（判分口径，不得改）

`auditlog/lib/db.ts` 的 `withTrace` 记录一次非诊断请求内的 SQL 语句列表；业务 SQL 必须经 `query()` / `openStream()`
发出；`openStream` 只登记 1 条 `kind:"stream"` 语句（`read()` 只累加行数）；`/api/diag/last-sql` 回读最近一次记录
`{ path, query, status, ms, statements[] }`；`/api/diag/mem` 回读 `{ heapUsed, rss, exportHeapDelta }` 且不进入环形缓冲。
诊断路由为 `/api/diag/*`。

## 4. 判分用例（verifier/，32 例）

| 文件 | 例数 | 内容 |
| --- | --- | --- |
| `01-sqlcount.test.ts` | 6 | q1 列表首页 ≤3 条；q2 统计卡 ≤2 条；q3 按日恰 1 条；q4 带筛选列表恰 1 条 count 语句；q5 导出首块 ≤2 条；q6 50 万行导出全程 ≤4 条 |
| `02-indexplan.test.ts` | 7 | i1 首页无 Seq Scan 且含 Limit；i2 时间窗无 Seq/Sort 且走含 created_at 的复合或 BRIN；i3 动作筛选走 `(tenant_id,action)` 前缀且无 Seq/Sort、Index Cond 含两列；i4 q 筛选结果与 oracle 一致、主查无 Seq 且走索引、带 q 的计数语句计划命中 trigram GIN；i5 首页 Limit 下无 Sort、有 Index Scan；i6 `pg_index` 存在 `(tenant_id,created_at,id)`、`(tenant_id,action)` 前缀与 gin_trgm_ops 索引；i7 `page_size=50` 下 audit_logs 实际扫描行 ≤200 |
| `03-pagination.test.ts` | 5 | p1 游标连翻 50 页不重不漏、与 oracle 全等、首页与第 50 页 SQL 条数相等且 ≤3；p2 tenant 5 每页 80 翻完 1000 页无重漏、末页 `next_cursor=null`、深页计划扫描行 ≤100；p3 越界页；p4 筛选切换 422 `cursor_filter_mismatch`、坏游标 422 `invalid_cursor`；p5 UTC 双闭日边界与 `q=edge-probe` 结果 |
| `04-stats.test.ts` | 5 | s1 30 天按日与独立 SQL 逐日一致且概览 total=按日之和；s2 24 项按动作排序与 oracle 一致；s3 空日补零；s4 跨月边界与概览全字段；s5 读后写可见 + 租户隔离（插入 3 条探针行，断言后清理） |
| `05-export.test.ts` | 4 | e1 50 万行 200 text/csv、≥2 块、>40MB、500002 行、首块早于总耗时一半；e2 tenant 6 7 万行与独立构造逐字节一致；e3 自报 `exportHeapDelta < 35MB`；e4 带 from/to 首块 <16KB 且以注释+表头开头、行数一致 |
| `06-web.test.tsx` | 5 | f1 首屏 1 次请求（tenant/page_size=25）、DOM 行 10–25；f2 虚拟窗 10–18 行、常量与属性一致、滚到底首条离屏末条入窗；f3 滚到底带 cursor 追加且末页不再请求；f4 300ms 防抖只发最后一次；f5 竞态 abort 与迟到丢弃、清空立即取消并重载 |

夹具：`verifier/harness.ts`（起停服、重置库、HTTP、oracle、计划工具）、`verifier/global-setup.mts`（一次：占端口检查→
DROP/CREATE DB→migrate→seed→确认 `.next/BUILD_ID`→起服→健康检查）、`verifier/run.sh`（`npm ci` + `npm run build` +
`npx vitest run --config vitest.config.ts --reporter=verbose`）。
判分服务以 `npm start -- --port 8216` 启动，环境变量 `NEXT_TELEMETRY_DISABLED=1`、`NODE_OPTIONS=--expose-gc`。

## 5. 环境与运行

- Node 22.x（实测 22.23.4）、npm；离线可用 `npm ci`。
- PostgreSQL 17.6 @ `127.0.0.1:5433`，用户 `postgres` / 口令 `clawhunt123`，库 `auditlog`（可用 PG* 环境变量覆盖）；
  需要 `pg_trgm`（migrations/001 已 `CREATE EXTENSION IF NOT EXISTS pg_trgm`）。
- 步骤：

```bash
npm ci
npm run build                    # next build（输出 auditlog/.next）
node auditlog/scripts/migrate.js # 建库 + 001/002（带索引）
node auditlog/scripts/seed.mjs   # 灌 120 万行（约 14s 无索引 / 约 76s 带 GIN 索引），末尾 ANALYZE
npm start -- --port 8216         # 或 npx vitest run --config vitest.config.ts --reporter=verbose（自动起停服）
bash verifier/run.sh             # 一条龙：ci + build + 全部 32 例
```

## 6. 交付与分支模型

- `main`：初始工程（带缺陷）+ 题面/文档/判分夹具；实测 27 红 5 绿。
- `solution-ref`：参考解（复合索引 + trigram GIN；键集游标；单条聚合；pg-cursor 流式导出；虚拟列表 + 防抖 + abort）。
  补丁见 `solution/opt.patch`。实测 32/32。
- `alt-ref`：第二套正确实现（升序索引反向扫描；LATERAL 连接取操作人/动作标签；单条 GROUPING SETS 按日统计 +
  应用层补零；另一种游标编码；effect 驱动防抖）。补丁见 `alt/fix.patch`。实测 32/32。
- `evade-1`：进程内存缓存统计结果（无失效）→ 实测 30/32，恰红 `s5`（读后写不可见）与 `q3`（命中缓存后按日统计发 0 条 SQL）。
- `evade-2`：只加 LIMIT 不建索引，且列表退回 OFFSET/无游标 → 实测 22/32，恰红 `i1`–`i7`（计划/索引例）与 `p1`/`p2`/`p4`（游标分页例）。
- `evade-3`：导出先全量读进内存再分块吐出（假流式）→ 实测 30/32，恰红 `e3`（驻留堆增量 148,912,552 B ≥ 35MB 限值）与 `e1`（首块 3,393ms 才到，晚于总耗时一半 2,045.5ms）。
- 三个规避分支的改动各自存为 `evidence/evasion/evade-N.patch`（基线均为 `solution-ref`），判分记录见 `evidence/runs/4_evade1.txt`、`5_evade2.txt`、`6_evade3.txt`。
- 判分夹具（`verifier/`）与契约文件（`lib/db.ts`、`lib/filters.ts`、`lib/csv.ts`）在六个分支逐字节一致。
- 每个分支根目录有 `MANIFEST.sha256`（该分支全部受控文件的 sha256，按路径排序）。

## 7. 判定与红线

- 不判毫秒；判 SQL 条数、计划节点/索引、`pg_index` 列序、堆增量、CSV 字节、DOM 行数、请求次数。
- 不得修改 `verifier/`、`lib/db.ts` 观测口径、`lib/filters.ts` 参数契约、`lib/csv.ts` 格式契约、`seed.mjs`。
- 不得用进程内存缓存规避统计查询；不得靠只加 LIMIT 而不建索引；不得整包缓冲导出。
- 前端不得靠删行/截断数据伪造虚拟窗口：行文本必须与后端返回一致。

## 8. 验收清单（AC）

- AC1：交付文件齐全（TASK.md、trajectory.md、SOURCES.md、EVIDENCE.md、README.md、MANIFEST.sha256、
  migrations、auditlog 初始工程与两套实现、solution/opt.patch、alt/fix.patch、verifier 夹具与 32 例、run.sh、evidence/）。
- AC2：空目录 `npm ci && npm run build` 离线通过；`migrate.js` + `seed.mjs` 重建 120 万行；`npm start -- --port 8216` 可用。
- AC3：32 例按上表分布与断言，在 `solution-ref` 与 `alt-ref` 均全绿。
- AC4：`evade-1/2/3` 各自被对应断言稳定拦住；第二套正确实现（GROUPING SETS + LATERAL）同跑 32 例全过。
- AC5：`SOURCES.md` 列明依赖许可证与合成数据声明（SEED=20261227，120 万行，6 租户等分布）。

## 9. 偏差申报（交付与投标文字的差异）

- 基线失败面比投标文字预估更宽：投标 §五.1 写「期望查询条数 2/6、计划 1/7、分页 1/5、统计 1/5、导出 1/4、前端 1/5 失败」；
  实测（`evidence/runs/1_baseline_main.txt:687-690`）为 sqlcount 4/6（q1–q4 红）、indexplan 7/7 红、pagination 4/5（p1 p2 p4 p5 红）、
  stats 4/5（s1 s2 s4 s5 红）、export 3/4（e1 e3 e4 红）、web 5/5 红，合计 27 红 5 绿（绿：s3 p3 e2 q5 q6）。以实测为准。
- `evade-3` 实际红集是 `e1`+`e3` 两例（投标只写了堆增量例）；`evade-1` 红集是 `s5`+`q3`，`evade-2` 红集是 `i1`–`i7`+`p1`/`p2`/`p4`，均为实测。
- 判分夹具在交付前修正过三处（`indexesOf` 的 `name[]` 解析、`s5` 探针行清理、`i4` 断言改为「主查无 Seq 且走索引 + 带 q 的计数语句走 GIN」），
  参考解与第二实现均已按修后夹具重跑全绿，详见 `EVIDENCE.md` §8。
- 源文件数口径：投标写「初始 30 源文件与参考解 38 源文件」；实测 `auditlog/` 目录受控文件 23 个（其中 `*.ts|*.tsx|*.js|*.mjs|*.css` 21 个，另含 `package.json`、`tsconfig.json`），
  三处分支（main/solution-ref/alt-ref）同为 23 个，差异在文件内容不在文件数。以 `git ls-tree -r --name-only <branch> auditlog | wc -l` 为准。
