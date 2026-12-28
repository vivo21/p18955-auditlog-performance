# trajectory —— 三轮排查与改造记录

> 记录从初始工程（`main`）到两套正确实现（`solution-ref` / `alt-ref`）的实际过程、数字与踩坑。
> 数字均来自本仓库 `evidence/runs/` 的 vitest 原始输出或 psql `EXPLAIN (ANALYZE)`。

## 第 1 轮：压测标线与复现六面缺陷

目标：把「慢」拆成可判定的访问模式，先把基线红集钉死。

- 环境：Node 22.23.4、PostgreSQL 17.6（127.0.0.1:5433，`auditlog` 库）、Next 15.5.31。
- 建库与灌数：`node auditlog/scripts/migrate.js && node auditlog/scripts/seed.mjs`。
  最初用 `INSERT ... VALUES` 多值批（2 万行/批）灌 120 万行要 106s；改用
  `pg-copy-streams` 的 `COPY audit_logs (...) FROM STDIN` 后 **14.4s**，三次运行 md5 指纹一致
  （`6ca1134e3064ae5606fd4983c391410c`），末尾 `ANALYZE`。
- 基线跑分（`evidence/runs/1_baseline_main.txt`）：**27 红 / 5 绿**。5 个绿例是基线本来就对的：
  `p3`（越界空页）、`q5`/`q6`（导出语句数本来就只有 1 条）、`e2`（CSV 字节规则本来就对）、`s3`（逐日查询自然补零）。
- 红集与六面缺陷一一对应：
  - 列表：`/api/audit?tenant_id=1&page=1&page_size=25` 一次 **53 条 SQL**（1 条 count ×2 + 1 条分页 + 25 行 × 2 条回表），
    `next_cursor` 恒 `null`，深页靠 OFFSET；
  - 统计：概览 **26 条**、按日 30 天 **30 条**、按动作 25 条；
  - 导出：把 50 万行（tenant 1，约 87MB CSV）整包读入内存拼字符串，自报驻留堆增量约 **596MB**；
  - 边界：`to` 写成 `created_at <= to 00:00Z`，`2026-11-01` 当天的 23:59:59 行（211..220）被漏掉，
    `p5` 的 `q=edge-probe` 只返回 10 条（应为 20）；
  - 前端：首屏拉 100 行全量渲染、无防抖、无 abort、无 `next_cursor` 翻页。
- 同时把判分夹具坐实：`verifier/harness.ts` 用独立 oracle（全量 SQL 在 JS 侧拼期望值，不复用 `auditlog/` 代码），
  每请求 `connection: close`（Next 的 HTTP 服务空闲 5s 会半关闭连接，keep-alive 复用会偶发 ECONNRESET 假红）。

## 第 2 轮：索引与查询重写

目标：让列表、分页、统计都变成「与数据量无关的固定几次索引访问」。

- 索引（`migrations/002_indexes.sql`）：
  ```sql
  CREATE INDEX idx_audit_logs_tenant_created_id        ON audit_logs (tenant_id, created_at DESC, id DESC);
  CREATE INDEX idx_audit_logs_tenant_action_created_id ON audit_logs (tenant_id, action, created_at DESC, id DESC);
  CREATE INDEX idx_audit_logs_metadata_trgm            ON audit_logs USING gin (metadata gin_trgm_ops);
  ```
  `i6` 从 `pg_index` 校验列序（`indkey` 前导列），`i7` 用 `EXPLAIN (ANALYZE)` 校验 `page_size=50` 时
  `audit_logs` 节点实际扫描行 ≤200（实测 Index Scan 51 行）。
- 列表 SQL：**1 条 count + 1 条主查**（先按索引 LIMIT 取一页，再对 ≤page_size+1 行 JOIN 字典表）。
  - 踩坑 1：最初把 `LEFT JOIN actors/actions` 写在主查同一层。深页游标估计只剩 8 行时，规划器改为
    Hash Left Join + 在 Limit 下插 Sort（`p2` 第 113 行断言失败）。把「取页」放进子查询、外层只对 ≤81 行做 JOIN 后，
    Limit 直接落在 Index Scan 上，Sort 消失。
  - 踩坑 2：`q=rf-0007` 时列表主查带 `ORDER BY ... LIMIT 25`，有了按时间排序的复合索引后，规划器选择
    「沿复合索引扫并过滤」（代价约 360），比「GIN 位图 + 排序」（约 2 万）便宜——这是合法计划。
    因此 `i4` 把「必须命中 GIN」的断言放在同请求的 **count 语句** 上（count 无 ORDER BY/LIMIT 可借力，
    带 q 时稳定走 GIN，代价约 20k < 顺序扫描约 36k），主查只要求无 Seq Scan 且走索引。
- 分页：键集游标 `(created_at, id) < (cursor.c, cursor.i)`，base64url(JSON) 编码，绑定
  `filterFingerprint`；旧游标配新筛选 → `422 cursor_filter_mismatch`，坏游标 → `422 invalid_cursor`；
  多取 1 行判断 `next_cursor`（末页恰好满页时也为 `null`）；`page` 越界（offset ≥ total）直接返回空页不再扫表。
  实测：`p1` 连翻 50 页首页与第 50 页都恰 2 条 SQL、结果与 oracle 全等；`p2` tenant 5 翻完 1000 页无重漏，
  深页扫描 81 行（≤100）。
- 统计：
  - 概览 1 条：`count(*), count(DISTINCT actor_id), count(DISTINCT action)`；
  - 按日 1 条：`generate_series(from, to, '1 day') LEFT JOIN audit_logs`（UTC 日界显式
    `(day::timestamp AT TIME ZONE 'UTC')`，不依赖会话时区）；空日自然补零；
  - 按动作 1 条：`actions LEFT JOIN audit_logs ... GROUP BY code,label ORDER BY count DESC, code ASC`；
  - 修复 `to` 为 `created_at < to+1d 00:00Z`。
  - `alt-ref` 用另一条路：按日单条 `GROUPING SETS((day), ())` 聚合 + 应用层补零；列表用
    `LEFT JOIN LATERAL` 取操作人名/动作标签；索引用默认升序靠反向扫描；游标换 `v1\n…` 文本编码。
- 瓶颈数字（带 GIN 索引后）：`seed` 从 14.4s 变为约 76s（GIN 维护 + ANALYZE）；`p2` 1000 次游标请求约 19–23s；
  列表 count（tenant 1，50 万行）约 100–200ms/次，属于索引扫描成本，测试总时长约 3–4 分钟。

## 第 3 轮：导出与前端回归

- 导出：`openStream`（pg-cursor，`rowMode=array`）按 1000 行一批读取，`ReadableStream` 逐批写出：
  - 第一个 `pull` 只吐「范围注释 + 表头」两行（实测首块 < 1KB，远小于 16KB，且早于总耗时一半到达）；
  - 之后每批 `csvRow(exportRowCells(...))` + `\n`；读尽时 `await src.close()`，在 `controller.close()` 之前
    调用 `sampleHeapDelta(startHeap)` 写入 `diagState.exportHeapDelta`（判分环境 `--expose-gc`，先 GC 两次再读）；
  - 语句计数只有 `openStream` 登记的 1 条（`kind:"stream"`），不随批次数增长（`q5`/`q6`）；
  - tenant 6 7 万行 CSV 与独立构造逐字节相等（`e2`）；client 断开时 `cancel()` 调用 `src.abort()` 归还连接。
- 前端 `AuditPage`：
  - 首屏 `pageSize` 默认 25，挂载只发 1 次请求；
  - 虚拟窗口：`start = floor(scrollTop / 40)`，窗口 = 可视 10 行 + 5 行缓冲（`alt-ref` 为 4 行缓冲），
    DOM 行数恒 10–15/14 行；用 `items.length * 40` 的总高撑出滚动条；
  - 滚动到底且 `next_cursor` 非空时带 `cursor` 拉下一页并追加；末页后不再请求；
  - 300ms 防抖（参考解用 `setTimeout` + `clearTimeout`，`alt-ref` 用 `keyboard` 状态驱动的 `useEffect` 清理）；
  - 竞态：每次新查询 `seq++` 并 `abort()` 旧控制器，迟到响应被序号守卫丢弃；清空输入时不等防抖，
    立即 abort 在途请求并重发未筛选首页。
- 回归中发现并修正的判分夹具问题（均为夹具自身缺陷，不是解法问题）：
  1. `harness.indexesOf` 的 `ARRAY(SELECT a.attname ...)`：`name[]` 在 node-postgres 里被原样返回为字符串
     `"{tenant_id,created_at,id}"`，导致 `m.columns[0]` 取到 `{`，列序断言恒假；改为 `a.attname::text`。
  2. `04-stats` 的 `s5` 插入 3 条探针行后未清理，若 04 先于 03 执行会让 `p2` 的「tenant 5 恰 80000 行」失败；
     加 `try/finally` 删除探针行，使全部用例与文件顺序无关。
  3. `i4` 的 GIN 断言从主查计划改到带 q 的 count 语句计划（原因见第 2 轮踩坑 2）。
- 最终：`solution-ref` 32/32（`evidence/runs/2_solution_ref.txt`）、`alt-ref` 32/32
  （`evidence/runs/3_alt_ref.txt`）；`evade-1/2/3` 的精确红集见 `EVIDENCE.md`。
