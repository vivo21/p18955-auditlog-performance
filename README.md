# p18955-auditlog-performance

审计日志检索与统计页性能优化题包（Next.js 15 App Router + PostgreSQL 17.6，120 万行合成日志）。
题面与全部契约见 **TASK.md**；依赖与数据声明见 **SOURCES.md**；判分台账与实测见 **EVIDENCE.md**；
自查记录见 **SELF-CHECK.md**；三轮排查/改造记录见 **trajectory.md**。

## 目录

```
TASK.md / README.md / trajectory.md / SOURCES.md / EVIDENCE.md / SELF-CHECK.md / MANIFEST.sha256
package.json / package-lock.json / vitest.config.ts
migrations/001_auditlog.sql        # 表结构 + pg_trgm
migrations/002_indexes.sql         # main 为空；solution-ref / alt-ref 建索引
auditlog/                          # Next.js 15 应用（初始工程在 main，缺陷见 TASK.md §2）
verifier/                          # 判分夹具 + 6 个测试文件（32 例，六分支逐字节一致）
solution/opt.patch                 # main -> solution-ref 的代码补丁
alt/fix.patch                      # main -> alt-ref 的代码补丁
evidence/runs/                     # 各分支 vitest 原始日志（1_baseline_main.txt ...）
evidence/evasion/                  # evade-1/2/3 的补丁
```

## 快速开始（判分）

```bash
# 环境：Node 22.x、PostgreSQL 17.6 @ 127.0.0.1:5433 (postgres / clawhunt123)
npm ci
npm run build
bash verifier/run.sh              # npm ci + build + 32 例（自动重建 auditlog 库并灌 120 万行）
```

单独跑：

```bash
node auditlog/scripts/migrate.js  # 建库 + migrations/*.sql（幂等）
node auditlog/scripts/seed.mjs    # 120 万行（带 GIN 索引约 76s），末尾 ANALYZE
npm start -- --port 8216          # 需先 build；判分时加 NODE_OPTIONS=--expose-gc
npx vitest run --config vitest.config.ts --reporter=verbose
```

## 分支

| 分支 | 说明 | 判分 |
| --- | --- | --- |
| `main` | 初始工程（六面缺陷，见 TASK.md §2） | 27 红 / 5 绿 |
| `solution-ref` | 参考解：复合索引 + trigram GIN、键集游标、单条聚合统计、pg-cursor 流式导出、虚拟列表 + 防抖 + abort | 32/32 |
| `alt-ref` | 第二套正确实现：升序索引反向扫描、LATERAL 连接、GROUPING SETS 按日统计、effect 驱动防抖 | 32/32 |
| `evade-1` | 进程内存缓存统计结果（无失效） | 30 绿 / 2 红（`s5` `q3`） |
| `evade-2` | 只加 LIMIT 不建索引，列表退回 OFFSET/无游标 | 22 绿 / 10 红（`i1`–`i7` `p1` `p2` `p4`） |
| `evade-3` | 导出先全量缓冲再分块吐出（假流式） | 30 绿 / 2 红（`e1` `e3`） |

`solution-ref` / `alt-ref` 相对 `main` 只改三个文件：`migrations/002_indexes.sql`、`auditlog/lib/repo.ts`、
`auditlog/components/AuditPage.tsx`（文档与 `evidence/` 六分支相同，`MANIFEST.sha256` 内容随各分支代码而不同）。判分夹具在六分支逐字节一致。
