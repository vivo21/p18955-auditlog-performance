"use client";

// AuditPage —— 审计日志页（参考解）：
//   - 虚拟窗口：只挂窗口内 10 行 + 5 行缓冲，DOM 行数不随结果集增长；
//   - 搜索防抖 300ms：连续输入只在停顿后发一次请求，清空立即回到未筛选首页；
//   - 竞态防护：新查询先中止旧请求，并用序号守卫丢弃迟到的旧响应；
//   - 滚动到底按 next_cursor 拉取下一页并追加，末页后不再请求。
import { useEffect, useRef, useState } from "react";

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
const OVERSCAN = 5;
const DEBOUNCE_MS = 300;

export function AuditPage({ fetchImpl, apiBase = "", tenantId = 1, pageSize = 25 }: AuditPageProps) {
  const f = fetchImpl ?? fetch;
  const [items, setItems] = useState<AuditItem[]>([]);
  const [total, setTotal] = useState(0);
  const [keyword, setKeyword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);

  const seqRef = useRef(0);
  const queryCtrlRef = useRef<AbortController | null>(null);
  const moreCtrlRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const moreLoadingRef = useRef(false);
  const keywordRef = useRef("");

  function clearDebounce() {
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }

  function runQuery(q: string) {
    clearDebounce();
    // 序号先自增：旧请求的 catch/finally 据此判定自己已过期，不再改状态
    const seq = ++seqRef.current;
    queryCtrlRef.current?.abort();
    moreCtrlRef.current?.abort();
    moreLoadingRef.current = false;
    const ctrl = new AbortController();
    queryCtrlRef.current = ctrl;
    setLoading(true);
    setError(null);

    const params = new URLSearchParams({
      tenant_id: String(tenantId),
      page: "1",
      page_size: String(pageSize),
    });
    if (q) params.set("q", q);
    const url = `${apiBase}/api/audit?${params.toString()}`;

    f(url, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("日志加载失败，请稍后重试");
        return (await res.json()) as AuditListResponse;
      })
      .then((body) => {
        if (seqRef.current !== seq) return;
        setItems(body.items ?? []);
        setTotal(body.total ?? 0);
        nextCursorRef.current = body.next_cursor ?? null;
        setScrollTop(0);
      })
      .catch((err: unknown) => {
        if (seqRef.current !== seq) return;
        if ((err as { name?: string } | null)?.name === "AbortError") return;
        setError("日志加载失败，请稍后重试");
      })
      .finally(() => {
        if (seqRef.current === seq) setLoading(false);
      });
  }

  function loadMore() {
    const cursor = nextCursorRef.current;
    if (!cursor || moreLoadingRef.current) return;
    moreLoadingRef.current = true;
    const seq = seqRef.current;
    const ctrl = new AbortController();
    moreCtrlRef.current = ctrl;

    const params = new URLSearchParams({
      tenant_id: String(tenantId),
      page_size: String(pageSize),
      cursor,
    });
    if (keywordRef.current) params.set("q", keywordRef.current);
    const url = `${apiBase}/api/audit?${params.toString()}`;

    f(url, { signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("日志加载失败，请稍后重试");
        return (await res.json()) as AuditListResponse;
      })
      .then((body) => {
        if (seqRef.current !== seq) return;
        setItems((prev) => [...prev, ...(body.items ?? [])]);
        nextCursorRef.current = body.next_cursor ?? null;
        if (typeof body.total === "number") setTotal(body.total);
      })
      .catch((err: unknown) => {
        if (seqRef.current !== seq) return;
        if ((err as { name?: string } | null)?.name === "AbortError") return;
        setError("日志加载失败，请稍后重试");
      })
      .finally(() => {
        if (moreCtrlRef.current === ctrl) moreLoadingRef.current = false;
      });
  }

  useEffect(() => {
    runQuery("");
    return () => {
      clearDebounce();
      queryCtrlRef.current?.abort();
      moreCtrlRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onKeywordChange(v: string) {
    setKeyword(v);
    keywordRef.current = v;
    clearDebounce();
    if (v === "") {
      // 清空关键字是明确动作：不等待防抖，立即取消在途请求并回到未筛选首页
      runQuery("");
      return;
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      runQuery(v);
    }, DEBOUNCE_MS);
  }

  // 虚拟窗口：只渲染 [startIndex, endIndex) 的行；每行等高，用占位高度撑出滚动条
  const startIndex = Math.max(0, Math.min(items.length, Math.floor(scrollTop / ROW_HEIGHT)));
  const windowSize = Math.ceil(VIEW_HEIGHT / ROW_HEIGHT) + OVERSCAN;
  const endIndex = Math.min(items.length, startIndex + windowSize);
  const windowItems = items.slice(startIndex, endIndex);

  return (
    <div className="audit-page">
      <h1>审计日志</h1>
      <div className="toolbar">
        <input
          aria-label="搜索审计日志"
          placeholder="搜索元数据关键字"
          value={keyword}
          onChange={(e) => onKeywordChange(e.target.value)}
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
        style={{ height: VIEW_HEIGHT, overflowY: "auto" }}
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop;
          setScrollTop(top);
          if (top + VIEW_HEIGHT >= items.length * ROW_HEIGHT && nextCursorRef.current) {
            loadMore();
          }
        }}
      >
        {items.length === 0 && !loading ? (
          <div className="empty" data-empty>
            没有匹配的日志
          </div>
        ) : (
          <div style={{ height: items.length * ROW_HEIGHT, position: "relative" }}>
            <div style={{ position: "absolute", top: startIndex * ROW_HEIGHT, left: 0, right: 0 }}>
              {windowItems.map((it) => (
                <div key={it.id} className="row" data-row style={{ height: ROW_HEIGHT }}>
                  <span>#{it.id} </span>
                  <span className="muted">{it.created_at}</span>
                  <span>{it.actor_name}</span>
                  <span>{it.action_label}</span>
                  <span>{it.target}</span>
                  <span className="muted">{it.metadata}</span>
                  <span className="muted">{it.ip}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
