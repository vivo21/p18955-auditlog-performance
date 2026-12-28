-- 001_auditlog.sql —— auditlog 审计日志检索题包基础表结构（六分支逐字节一致）
-- 维度表：tenants(6) / actors(400) / actions(24)；事实表：audit_logs(120 万行)。
-- created_at 为 UTC 时间点；metadata 存 JSON 文本（关键字筛选按文本子串匹配）。
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS tenants (
  id int PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  plan text NOT NULL
);

CREATE TABLE IF NOT EXISTS actors (
  id int PRIMARY KEY,
  tenant_id int NOT NULL,
  name text NOT NULL,
  email text NOT NULL,
  role text NOT NULL
);

CREATE TABLE IF NOT EXISTS actions (
  code text PRIMARY KEY,
  label text NOT NULL,
  category text NOT NULL,
  sort_no int NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigserial PRIMARY KEY,
  tenant_id int NOT NULL,
  created_at timestamptz NOT NULL,
  actor_id int NOT NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  target text NOT NULL,
  metadata text NOT NULL,
  ip text NOT NULL
);
