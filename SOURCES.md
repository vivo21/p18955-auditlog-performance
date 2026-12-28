# SOURCES —— 依赖来源、许可证与数据声明

## 1. 运行时与开发依赖（全部来自 npm 公共注册表，锁定于 package-lock.json）

| 依赖 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| next | 15.5.31 | MIT | App Router、Route Handlers、`next start` |
| react / react-dom | 19.0.0 | MIT | 前端组件 |
| pg | 8.13.1 | MIT | PostgreSQL 客户端（连接池、参数化查询） |
| pg-cursor | 2.22.1 | MIT | 游标分批读取（流式导出） |
| pg-copy-streams | ^6.0.6 | MIT | `COPY ... FROM STDIN` 快速灌数（仅 seed 脚本） |
| typescript | 5.7.2 | Apache-2.0 | 类型检查与构建 |
| @types/node | 22.10.2 | MIT | Node 类型声明 |
| @types/pg | 8.11.10 | MIT | `pg` 类型声明 |
| @types/react / @types/react-dom | 19.0.2 | MIT | React 类型声明 |
| vitest | 2.1.8 | MIT | 判分测试运行器 |
| jsdom | 25.0.1 | MIT | 前端用例的 DOM 环境 |
| @testing-library/react | 16.1.0 | MIT | 组件渲染与事件 |
| @testing-library/dom | 10.4.0 | MIT | DOM 查询与事件工具 |

说明：`package-lock.json` 中出现的间接依赖同样均为 MIT / ISC / Apache-2.0 / BSD 系许可证。
交付前的禁用词扫描（六词口径，词表与逐条申报见 `SELF-CHECK.md` §4）：
文档正文 0 命中；`package-lock.json`、源码与判分器中的命中均为非填充性的第三方包名、
标准属性名与测试替身命名，已在 `SELF-CHECK.md` §4 逐条申报。

## 2. 数据库与扩展

| 组件 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| PostgreSQL | 17.6（127.0.0.1:5433） | PostgreSQL License | 业务库（120 万行 `audit_logs`） |
| pg_trgm | PostgreSQL 17 自带 contrib 1.6 | PostgreSQL License | `gin_trgm_ops` trigram 索引，支撑 `metadata ILIKE '%…%'` |
| Node.js | 22.23.4 | MIT | 运行时 |

## 3. 数据声明

- 全部数据由 `auditlog/scripts/seed.mjs` 以固定种子 `SEED=20261227` 公式化生成，**全合成**，不含任何真实用户、
  企业或第三方语料；两次运行逐行一致（seed 摘要 `fingerprint = 6ca1134e3064ae5606fd4983c391410c`）。
- 规模：6 租户（1:500000 / 2:250000 / 3:200000 / 4:100000 / 5:80000 / 6:70000 行）、400 操作人、24 动作、
  12 资源类型、180 个 UTC 日（2026-06-24 起）；锚点行（id 1..230）用于边界与同一时间戳并列用例。
- 未使用外部数据集、未下载网络语料；`node_modules` 仅通过 `npm ci` 由 `package-lock.json` 还原。
