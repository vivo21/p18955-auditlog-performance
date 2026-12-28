"use client";

// AuditPage —— 审计日志页（初始实现）：一次拉 100 条全部渲染进 DOM，无虚拟窗口；
// 搜索框每输入一个字符立即发一次请求，无防抖、不取消旧请求、迟到响应会覆盖新结果；
// 不处理 next_cursor，滚到底不会加载下一页。
import { useEffect, useState } from "react";

export interface AuditItem {
  id: number;
  tenant_id: number;
  created_at: string;
  actor_id: number;
  actor_name: string;
  action: string;
  action_label: string;
  resource_type: string;
  target: string;
  metadata: string;
  ip: string;
}

export interface AuditListResponse {
  items: AuditItem[];
  total: number;
  page: number;
  page_size: number;
  next_cursor: string | null;
}

export interface AuditPageProps {
  fetchImpl?: typeof fetch;
  apiBase?: string;
  tenantId?: number;
  pageSize?: number;
}

export const ROW_HEIGHT = 40;
export const VIEW_HEIGHT = 400;

export function AuditPage({ fetchImpl, apiBase = "", tenantId = 1, pageSize = 100 }: AuditPageProps) {
  const f = fetchImpl ?? fetch;
  const [items, setItems] = useState<AuditItem[]>([]);
  const [total, setTotal] = useState(0);
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load(q: string) {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        tenant_id: String(tenantId),
        page: "1",
        page_size: String(pageSize),
      });
      if (q) params.set("q", q);
      const res = await f(`${apiBase}/api/audit?${params.toString()}`);
      if (!res.ok) throw new Error("bad status " + res.status);
      const body = (await res.json()) as AuditListResponse;
      setItems(body.items ?? []);
      setTotal(body.total ?? 0);
    } catch {
      setError("日志加载失败，请稍后重试");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="audit-page">
      <h1>审计日志</h1>
      <div className="toolbar">
        <input
          aria-label="搜索审计日志"
          placeholder="搜索元数据关键字"
          value={keyword}
          onChange={(e) => {
            const v = e.target.value;
            setKeyword(v);
            void load(v);
          }}
        />
        <span data-total>共 {total} 条</span>
        {loading ? <span data-loading>加载中…</span> : null}
      </div>
      {error ? (
        <div role="alert" className="alert">
          {error}
        </div>
      ) : null}
      <div
        className="viewport"
        data-viewport
        data-row-height={ROW_HEIGHT}
        data-view-height={VIEW_HEIGHT}
        style={{ height: VIEW_HEIGHT }}
      >
        {items.length === 0 && !loading ? (
          <div className="empty" data-empty>
            没有匹配的日志
          </div>
        ) : (
          items.map((it) => (
            <div key={it.id} className="row" data-row style={{ height: ROW_HEIGHT }}>
              <span>#{it.id} </span>
              <span className="muted">{it.created_at}</span>
              <span>{it.actor_name}</span>
              <span>{it.action_label}</span>
              <span>{it.target}</span>
              <span className="muted">{it.metadata}</span>
              <span className="muted">{it.ip}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
