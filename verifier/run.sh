#!/usr/bin/env bash
# p18955 判分器唯一入口：6 个测试文件 32 例（查询条数 6 / 计划与索引 7 / 分页 5 / 统计 5 / 导出 4 / 前端 5）。
# 前置：本机 PostgreSQL 17 在 127.0.0.1:5433（postgres/clawhunt123），判分端口 8216 空闲。
# 建库、建表、灌数与起服由 global-setup 自动完成（幂等）。
set -uo pipefail
cd "$(dirname "$0")/.."

npm ci --no-audit --no-fund
NEXT_TELEMETRY_DISABLED=1 npm run build

npx vitest run --config vitest.config.ts --reporter=verbose
echo "exit=$?"
