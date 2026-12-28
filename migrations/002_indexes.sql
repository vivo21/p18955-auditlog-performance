-- 002_indexes.sql —— 第二套正确实现的索引布局：
-- 与参考解不同，btree 用默认升序（列表按反向索引扫描读取），并保留动作前缀与 trigram GIN。
CREATE INDEX IF NOT EXISTS idx_alt_audit_tenant_time_id
  ON audit_logs (tenant_id, created_at, id);

CREATE INDEX IF NOT EXISTS idx_alt_audit_tenant_action_time_id
  ON audit_logs (tenant_id, action, created_at, id);

CREATE INDEX IF NOT EXISTS idx_alt_audit_metadata_trgm
  ON audit_logs USING gin (metadata gin_trgm_ops);
