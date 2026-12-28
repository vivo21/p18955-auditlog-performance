// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuditPage,
  ROW_HEIGHT,
  VIEW_HEIGHT,
  type AuditItem,
} from "../auditlog/components/AuditPage";

// 前端（5 例）：首屏只挂 25 行、虚拟窗 10–18 行、滚动拉取下一页、300ms 防抖、
// 竞态丢弃与清空取消。不依赖内部状态名，只用 TASK.md §3.5 的页面契约属性：
// [data-viewport]/[data-row]/[data-total]/[data-empty]/role=alert 与 aria-label="搜索审计日志"。

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Call = {
  url: string;
  signal?: AbortSignal;
  aborted: boolean;
  resolve: (res: Response) => void;
};

function makeMockFetch() {
  const calls: Call[] = [];
  const fetchImpl = ((input: any, init?: { signal?: AbortSignal }) => {
    return new Promise<Response>((resolve, reject) => {
      const c: Call = { url: String(input), signal: init?.signal, aborted: false, resolve };
      calls.push(c);
      if (init?.signal) {
        init.signal.addEventListener("abort", () => {
          c.aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }
    });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function flush(): Promise<void> {
  return act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
}

function makeItems(from: number, count: number): AuditItem[] {
  const out: AuditItem[] = [];
  for (let i = from; i < from + count; i++) {
    out.push({
      id: i,
      tenant_id: 1,
      created_at: "2026-12-20T00:00:00.000Z",
      actor_id: (i % 120) + 1,
      actor_name: `审计员${i}`,
      action: "view_report",
      action_label: "查看报表",
      resource_type: "report",
      target: `report:${1000 + i}`,
      metadata: `{"ref":"rf-${String((i % 500) + 1).padStart(4, "0")}"}`,
      ip: "10.0.0.1",
    });
  }
  return out;
}

function page(items: AuditItem[], total: number, next: string | null = null) {
  return { items, total, page: 1, page_size: 25, next_cursor: next };
}

const rows = () => Array.from(document.querySelectorAll("[data-row]"));
const viewport = () => document.querySelector("[data-viewport]") as HTMLElement;
const totalText = () => document.querySelector("[data-total]")?.textContent ?? "";

function scrollToTop(el: HTMLElement, top: number): void {
  act(() => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
}

describe("审计日志页（首屏 25 行 / 虚拟窗 / 翻页 / 防抖 / 竞态）", () => {
  it("f1 首屏挂载立即且只发一次请求（page_size=25），total 回显 500000，DOM 行数 10–25", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<AuditPage fetchImpl={fetchImpl} />);
    expect(calls.length).toBe(1);
    expect(calls[0].url).toContain("/api/audit");
    expect(calls[0].url).toContain("tenant_id=1");
    expect(calls[0].url).toContain("page_size=25");
    calls[0].resolve(jsonResponse(page(makeItems(1, 25), 500000)));
    await flush();
    expect(calls.length).toBe(1);
    expect(totalText()).toContain("500000");
    const n = rows().length;
    expect(n).toBeGreaterThanOrEqual(10);
    expect(n).toBeLessThanOrEqual(25);
  });

  it("f2 虚拟窗只渲染 10–18 行；滚到底最后一条进入窗口且首条离屏；常量与属性一致", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<AuditPage fetchImpl={fetchImpl} />);
    calls[0].resolve(jsonResponse(page(makeItems(1, 25), 500000)));
    await flush();
    expect(rows().length).toBeGreaterThanOrEqual(10);
    expect(rows().length).toBeLessThanOrEqual(18);
    expect(rows()[0].textContent).toContain("#1 ");

    const vp = viewport();
    expect(Number(vp.getAttribute("data-row-height"))).toBe(ROW_HEIGHT);
    expect(Number(vp.getAttribute("data-view-height"))).toBe(VIEW_HEIGHT);
    expect(ROW_HEIGHT).toBe(40);
    expect(VIEW_HEIGHT).toBe(400);

    scrollToTop(vp, ROW_HEIGHT * (25 - 10));
    await flush();
    const texts = rows().map((r) => r.textContent ?? "");
    expect(texts.length).toBeGreaterThanOrEqual(10);
    expect(texts.length).toBeLessThanOrEqual(18);
    expect(texts.some((t) => t.includes("#25 "))).toBe(true);
    expect(texts.some((t) => t.includes("#1 "))).toBe(false);
  });

  it("f3 滚动到底用 next_cursor 拉取下一页并追加：带 cursor 请求、行数仍 ≤18、末页后不再请求", async () => {
    const { calls, fetchImpl } = makeMockFetch();
    render(<AuditPage fetchImpl={fetchImpl} />);
    calls[0].resolve(jsonResponse(page(makeItems(1, 25), 100, "cur-page-2")));
    await flush();

    const vp = viewport();
    scrollToTop(vp, ROW_HEIGHT * (25 - 10));
    await flush();
    expect(calls.length).toBe(2);
    expect(calls[1].url).toContain("cursor=cur-page-2");
    calls[1].resolve(jsonResponse(page(makeItems(26, 25), 100, null)));
    await flush();
    expect(rows().length).toBeLessThanOrEqual(18);

    scrollToTop(vp, ROW_HEIGHT * (50 - 10));
    await flush();
    const texts = rows().map((r) => r.textContent ?? "");
    expect(texts.length).toBeLessThanOrEqual(18);
    expect(texts.some((t) => t.includes("#45 "))).toBe(true);
    expect(calls.length).toBe(2);
  });

  it("f4 输入防抖 300ms：连打三键只发一次请求，且发出的是最后一次输入", async () => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = makeMockFetch();
    render(<AuditPage fetchImpl={fetchImpl} />);
    expect(calls.length).toBe(1);
    calls[0].resolve(jsonResponse(page(makeItems(1, 25), 500000)));
    await flush();

    const input = screen.getByLabelText("搜索审计日志") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "ref" } });
    fireEvent.change(input, { target: { value: "refu" } });
    fireEvent.change(input, { target: { value: "refund" } });
    await act(async () => {
      vi.advanceTimersByTime(299);
      await Promise.resolve();
    });
    expect(calls.length).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    await flush();
    expect(calls.length).toBe(2);
    expect(calls[1].url).toContain("q=refund");
  });

  it("f5 竞态与清空取消：新查询 abort 旧请求、旧响应迟到不覆盖；清空立即取消并重新加载无筛选首页", async () => {
    vi.useFakeTimers();
    const { calls, fetchImpl } = makeMockFetch();
    render(<AuditPage fetchImpl={fetchImpl} />);
    calls[0].resolve(jsonResponse(page(makeItems(1, 25), 500000)));
    await flush();

    const input = screen.getByLabelText("搜索审计日志") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "rf-01" } });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    await flush();
    expect(calls.length).toBe(2);
    const callA = calls[1];

    fireEvent.change(input, { target: { value: "rf-02" } });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    await flush();
    expect(calls.length).toBe(3);
    const callB = calls[2];
    expect(callB.url).toContain("q=rf-02");
    expect(callA.aborted).toBe(true);
    expect(callB.aborted).toBe(false);

    callB.resolve(jsonResponse(page(makeItems(201, 25), 25)));
    await flush();
    callA.resolve(jsonResponse(page(makeItems(101, 25), 25)));
    await flush();
    const texts = rows().map((r) => r.textContent ?? "");
    expect(texts.some((t) => t.includes("#201 "))).toBe(true);
    expect(texts.some((t) => t.includes("#101 "))).toBe(false);

    // 新查询在途时清空输入：立即（不等 300ms）取消在途请求并重新加载未筛选首页
    fireEvent.change(input, { target: { value: "rf-03" } });
    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });
    await flush();
    expect(calls.length).toBe(4);
    const callC = calls[3];
    expect(callC.aborted).toBe(false);

    fireEvent.change(input, { target: { value: "" } });
    await flush();
    expect(calls.length).toBe(5);
    expect(calls[4].url).not.toContain("q=");
    expect(callC.aborted).toBe(true);

    calls[4].resolve(jsonResponse(page(makeItems(1, 25), 500000)));
    await flush();
    callC.resolve(jsonResponse(page(makeItems(301, 25), 25)));
    await flush();
    const texts2 = rows().map((r) => r.textContent ?? "");
    expect(texts2.some((t) => t.includes("#1 "))).toBe(true);
    expect(texts2.some((t) => t.includes("#301 "))).toBe(false);
  });
});
