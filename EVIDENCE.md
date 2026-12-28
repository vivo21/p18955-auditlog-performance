# EVIDENCE.md — 验收标准 ↔ 实测证据对照（p18955 审计日志性能优化）

> 所有数字都来自本仓库 `evidence/` 下的原始输出或可复现命令；`文件:行号` 指向本仓库内证据文件的行位置。
> 判分环境（`evidence/versions.txt`）：Node v22.23.4、npm 10.9.9、PostgreSQL 17.6（x86_64-windows，127.0.0.1:5433，库 `auditlog`）、
> pg_trgm 1.6；next 15.5.31、react 19.0.0、typescript 5.7.2、pg 8.13.1、pg-cursor 2.22.1、pg-copy-streams 6.0.6、vitest 2.1.8、jsdom 25.0.1、@testing-library/react 16.1.0。
> 种子数据：`audit_logs` 1,200,000 行（`evidence/versions.txt:16`），SEED=20261227，6 租户 / 400 操作人 / 24 动作 / 12 资源类型 / 180 天。

## 1. AC1 交付文件清单

| 交付物 | 位置 / 证据 |
| --- | --- |
| TASK.md（题面与契约）、README.md、SOURCES.md、trajectory.md（3 轮）、EVIDENCE.md、SELF-CHECK.md | 仓库根目录 |
| `migrations/001_auditlog.sql`（表结构 + pg_trgm）、`migrations/002_indexes.sql`（main 为空注释；solution-ref / alt-ref 各自索引） | `git ls-tree -r --name-only main migrations` 等 |
| `auditlog/` 初始工程（main）与两套实现（solution-ref / alt-ref） | 三处分支 `git ls-tree -r --name-only <branch> auditlog | wc -l` 均为 23（21 个 `*.ts|*.tsx|*.js|*.mjs|*.css` + `package.json` + `tsconfig.json`），差异在文件内容 |
| `solution/opt.patch`（main → solution-ref 三文件 diff，652 行）、`alt/fix.patch`（main → alt-ref，616 行） | 本仓库文件；适用性见 §7 |
| `evidence/evasion/evade-1.patch`(131 行) / `evade-2.patch`(131 行) / `evade-3.patch`(89 行)，基座均为 `solution-ref` | 本仓库文件；适用性见 §7 |
| `verifier/` 8 文件 32 例：`run.sh`、`global-setup.mts`、`harness.ts`、`01-sqlcount.test.ts`(6)、`02-indexplan.test.ts`(7)、`03-pagination.test.ts`(5)、`04-stats.test.ts`(5)、`05-export.test.ts`(4)、`06-web.test.tsx`(5) | `verifier/` 目录；六分支逐字节一致（§8） |
| `run.sh` | `verifier/run.sh`：`npm ci` → `NEXT_TELEMETRY_DISABLED=1 npm run build` → `npx vitest run --config vitest.config.ts --reporter=verbose` |
| 判分原始日志 `evidence/runs/1..6`、克隆复验 `evidence/clone/*`、等价性 `evidence/equiv_*.json`、`evidence/versions.txt`、`evidence/tools/equiv_capture.mjs` | `evidence/` |
| `MANIFEST.sha256` | 每个分支根目录一份（该分支全部受控文件、不含 MANIFEST 自身、按路径排序），§8 给出校验结果 |

## 2. AC2 独立启动

命令与结果（全新空目录克隆 `D:/ClawHunt/var/audit_p18955/clone_main`，`git clone --branch main` @ `33d87ce`，完整日志 `evidence/clone/clone_summary.txt`）：

```
npm ci --no-audit --no-fund               -> exit 0，added 175 packages in 33s   (evidence/clone/npm_ci.txt:3-4)
npm ci --offline --no-audit --no-fund     -> exit 0，added 175 packages in 37s   (evidence/clone/npm_ci_offline.txt:3-4，离线缓存可用)
NEXT_TELEMETRY_DISABLED=1 npm run build   -> build_exit=0                         (evidence/clone/build_main.txt:43)
npx vitest run --config vitest.config.ts  -> 27 failed | 5 passed                 (evidence/clone/baseline_main.txt:687-692)
git apply solution/opt.patch              -> applied（3 文件）                     (evidence/clone/patch_check.txt:8-11)
npm run build（先把旧 .next 移出目录，见 §10）-> build_exit=0                    (evidence/clone/build_solution.txt:43)
npx vitest run --config vitest.config.ts  -> 32 passed (32)，154.19s               (evidence/clone/solution_patch.txt:40-45)
```

`global-setup` 每次重建库并灌 120 万行（`evidence/runs/2_solution_ref.txt:5-6`）：
`[global-setup] auditlog 库已重建并灌入 120 万行`、`[global-setup] auditlog 已就绪 http://127.0.0.1:8216`。
服务启动：`npm start -- --port 8216`，环境变量 `NEXT_TELEMETRY_DISABLED=1`、`NODE_OPTIONS=--expose-gc`（`verifier/harness.ts` 的 `startServer`）。
`migrate.js` 幂等建库并顺序执行 `migrations/001`、`002`；`seed.mjs` 用 pg-copy-streams 批量写入 1,200,000 行并 `ANALYZE`。

## 3. AC3 32 例分布与六分支判分台账

台账（`evidence/runs/`，均为 `npx vitest run --config vitest.config.ts --reporter=verbose` 原始输出，ANSI 颜色码已剥离，行数不变）：

| # | 分支 | 日志 | 结果 | 汇总行 |
| --- | --- | --- | --- | --- |
| 1 | `main`（基线） | `1_baseline_main.txt` | **27 红 / 5 绿**，89.03s | `:687-690` |
| 2 | `solution-ref` | `2_solution_ref.txt` | **32/32**，200.17s | `:40-43` |
| 3 | `alt-ref` | `3_alt_ref.txt` | **32/32**，256.52s | `:40-43` |
| 4 | `evade-1`（内存缓存） | `4_evade1.txt` | **2 红 / 30 绿**，112.80s | `:82-85` |
| 5 | `evade-2`（只加 LIMIT 不建索引） | `5_evade2.txt` | **10 红 / 22 绿**，67.95s | `:236-239` |
| 6 | `evade-3`（整包缓冲假流式） | `6_evade3.txt` | **2 红 / 30 绿**，131.88s | `:68-71` |

基线 `main` 逐组（`1_baseline_main.txt`）：
- 01-sqlcount：4 红（q1 q2 q3 q4），2 绿（q5 `:54`、q6 `:55`）
- 02-indexplan：7 红（i1–i7，全部计划/索引断言）
- 03-pagination：4 红（p1 p2 p4 p5），1 绿（p3 `:20`）
- 04-stats：4 红（s1 s2 s4 s5），1 绿（s3 `:11`）
- 05-export：3 红（e1 e3 e4），1 绿（e2 `:41`）
- 06-web：5 红（f1–f5）

两套正确实现 32/32 全绿；`solution-ref` 的 32 条逐例清单见 `2_solution_ref.txt:7-38`，`alt-ref` 见 `3_alt_ref.txt:7-38`。

## 4. AC4 区分度：三类规避被对应断言拦住 + 第二实现全绿

| 规避分支 | 做法（相对 solution-ref） | 实测红集 | 拦住它的断言（原文见日志） |
| --- | --- | --- | --- |
| `evade-1` | 在 repo.ts 加模块级 `Map` 缓存 `overviewStats`/`dailyStats`/`actionStats`（无失效） | `s5`、`q3`（`4_evade1.txt:11,31`） | s5：插入 3 条探针日志后概览 `expected 2260 to be 2263`（`4_evade1.txt:12`，读后写不可见）；q3：30 天按日统计命中缓存后发 0 条 SQL，`expected +0 to be 1`（`4_evade1.txt:32`） |
| `evade-2` | `migrations/002_indexes.sql` 清空为注释；`listAudit` 退回 OFFSET、忽略游标、`next_cursor` 恒 null | `i1`–`i7`、`p1`、`p2`、`p4`（`5_evade2.txt:12-32`） | i1–i7：无索引 → Seq Scan / Sort / 扫描行超限 / `pg_index` 缺索引；p1、p4：`next_cursor` 为 null 且旧游标不返回 422（`5_evade2.txt:187-221`） |
| `evade-3` | `exportCsv` 先用 pg-cursor 把 50 万行全读进 `all[]` 拼成行数组，再经 `ReadableStream` 每 500 行分块吐出，堆采样时数组仍被闭包引用 | `e3`、`e1`（`6_evade3.txt:24,27`） | e3：自报驻留堆增量 `148912552` B ≥ `36700160` B（`6_evade3.txt:28`）；e1：首块 `3393ms` > 总耗时一半 `2045.5ms`（`6_evade3.txt:25`） |

第二套正确实现 `alt-ref`（升序复合索引反向扫描、LATERAL 连接取操作人/动作标签、单条 GROUPING SETS 按日聚合 + 应用层补零、文本行游标编码、effect 驱动防抖）同跑 32 例全过：`3_alt_ref.txt:40-43`；与 `solution-ref` 的补丁差异规模为 `git diff solution-ref alt-ref --stat` 见 §7（两套实现差异真实存在）。

## 5. 等价性：两套正确实现的对外结果逐字节一致

工具：`evidence/tools/equiv_capture.mjs`（抓取后按键序规范化再 sha256）。抓取内容：`/api/stats/daily?tenant_id=1&from=2026-11-01&to=2026-11-30` 与 `/api/audit?tenant_id=1&page_size=25` 起连翻 50 页（含 total/page/page_size/items，不含 next_cursor 字符串本体——两实现游标编码不同，游标只需要各自能续翻）。

| 文件 | 抓取对象 | sha256（规范化 JSON） | 字节 | 说明 |
| --- | --- | --- | --- | --- |
| `evidence/equiv_solution.json` | `solution-ref` 服务（同库 120 万行） | `ac13084f57d72f9f87ce0d8eb4aeef84bdbc18deeee608c29783b6181e41be6b` | 390,664 | 30 天合计 82,980；50 页 1,250 行、1,250 个不同 id |
| `evidence/equiv_alt.json` | `alt-ref` 服务（同库） | `ac13084f57d72f9f87ce0d8eb4aeef84bdbc18deeee608c29783b6181e41be6b` | 390,664 | 同上 |

两次抓取的摘要 JSON 逐字节相同（`diff` 无输出），规范载荷哈希相同。两实现仅游标字符串与内部 SQL/组件写法不同，对外数据一致。

## 6. AC5 来源授权

`SOURCES.md`：依赖许可证表（next/react/react-dom/pg/pg-cursor/pg-copy-streams/typescript/vitest/jsdom/@testing-library 均为 MIT 或 Apache-2.0；PostgreSQL License；Node MIT；pg_trgm 随 PostgreSQL 发行）+ 合成数据声明（SEED=20261227、6 租户 / 400 操作人 / 24 动作 / 12 资源 / 180 天 / 1,200,000 行，锚点行分布，全部程序生成、无真实个人信息）。文档正文禁用词 0 命中；`package-lock.json`、源码与判分器中的残留均为第三方包名、标准属性名与测试替身命名的非填充性用法，已在 `SELF-CHECK.md` §4 逐条申报（六词口径，词表与分类见该节）。

## 7. 补丁适用性（全新克隆内复核）

`evidence/clone/patch_check.txt`（clone @ `33d87ce`）：
- `git apply --check alt/fix.patch` → OK（`:2-3`）
- `git apply --check evidence/evasion/evade-1.patch` 在 main 树上失败（`:4-6`）——预期，evade 补丁基座是 `solution-ref`
- `git apply solution/opt.patch` → applied，3 文件（`:8-11`）
- 应用后 `git diff --stat origin/solution-ref -- auditlog migrations | wc -l` → `0`（`:12-14`），与 `origin/alt-ref` 差 `4` 行（`:15-17`，两实现确有差异）
- 在参考解树上 `evade-1/2/3.patch` 的 `git apply --check` 全 OK（`:18-23`）

## 8. 夹具修正、自检与六分支一致性

夹具在冻结前修正过三处（均为测量正确性修正，不是放宽标准），修正后 `solution-ref` 与 `alt-ref` 全量重跑均 32/32：
1. `verifier/harness.ts` 的 `indexesOf`：`ARRAY(SELECT a.attname …)` 被 node-pg 原样返回为 `"{...}"` 字符串，导致 i6 列序断言恒假 → 改为 `SELECT a.attname::text` 逐行取列名。
2. `verifier/04-stats.test.ts` s5：插入 3 条探针行会污染 p2 依赖的「tenant 5 恰 80,000 行」→ 探针行包进 `try/finally` 按 metadata 精确删除。
3. `verifier/02-indexplan.test.ts` i4：带 `q` 的主查在 LIMIT 下规划器稳定选择复合索引 + Filter 而非 GIN（EXPLAIN 实测 cost 360 对两万），原断言要求主查走 GIN 属口径错误 → 断言改为「主查无 Seq Scan 且走索引（任意索引）」+「带 q 的 `count(*)` 语句计划无 Seq 且命中 `gin_trgm_ops` GIN」，结果仍与 oracle 逐行一致。该口径已写入 `TASK.md §4`。

`verifier/` 六分支逐字节一致：`git diff main <branch> -- verifier/ | wc -l` 六个分支两两为 0；`git rev-parse <branch>:verifier` 六个分支同一 tree 哈希（见 `SELF-CHECK.md` §2）。
`lib/db.ts`、`lib/filters.ts`、`lib/csv.ts`、`scripts/seed.mjs` 与 `verifier/` 同样在六分支逐字节一致（`SELF-CHECK.md` §2）。

## 9. 偏差与口径申报

见 `TASK.md §9`：① 基线失败面比投标预估更宽（实测 27 红 5 绿：sqlcount 4/6、indexplan 7/7、pagination 4/5、stats 4/5、export 3/4、web 5/5；投标文字为 2/6、1/7、1/5、1/5、1/4、1/5）；
② `evade-3` 实际红 2 例（e1 首块迟到 + e3 堆增量），`evade-1` 红 2 例（s5 + q3），`evade-2` 红 10 例（i1–i7 + p1 p2 p4）；
③ 夹具三处修正（§8）；④ 源文件数口径（实测 23 个受控文件/分支，投标写 30/38）。

## 10. 环境注记（测量条件，非题包缺陷）

- 本机沙箱 `node-safe-delete` 垫片会把 `next build` 清理旧 `.next` 的操作送进 D 盘回收站，回收站累积到 26GB / 90 万文件时该操作 15s 超时
  （`[safe-delete] spawnSync genie-trash ... ETIMEDOUT`）。复验时改为在重编前 `mv` 旧 `.next`（不改受控文件），或在干净目录直接构建。
- PostgreSQL 17.6 为共用实例（5433）：判分 `global-setup` 每次 `DROP/CREATE DATABASE auditlog` 后重建灌数，串行跑分（`fileParallelism: false`）避免同库并发互相干扰。
- 判分只看访问模式（SQL 条数、计划节点、索引目录、堆增量、CSV 字节、DOM 行数、请求次数），不看墙钟毫秒；各例耗时仅随机器负载浮动，判分账不依赖耗时。
