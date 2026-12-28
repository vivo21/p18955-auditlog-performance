-- 002_indexes.sql —— 走查索引（参考解）：
--   1) 列表与键集游标按 (tenant_id, created_at DESC, id DESC) 顺序扫，避免排序与深 OFFSET；
--   2) 动作筛选在租户内按 action 前缀收敛，再沿 (created_at, id) 续扫；
--   3) metadata 关键字 ILIKE '%…%' 走 trigram GIN 位图索引扫描。
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_created_id
  ON audit_logs (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant_action_created_id
  ON audit_logs (tenant_id, action, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_metadata_trgm
  ON audit_logs USING gin (metadata gin_trgm_ops);
