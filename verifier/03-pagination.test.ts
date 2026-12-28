import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  auditNodes,
  dbConn,
  get,
  isSeq,
  isSort,
  lastSql,
  planNodes,
  rowsStmt,
  type StmtRec,
} from "./harness";

// 分页（5 例）：键集游标不重不漏与深页成本、越界空页、筛选切换游标重置、时间边界闭开一致。

let client: pg.Client;

beforeAll(async () => {
  client = dbConn();
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

async function explain(stmt: StmtRec, analyze = false): Promise<any[]> {
  const prefix = analyze ? "EXPLAIN (ANALYZE, FORMAT JSON) " : "EXPLAIN (FORMAT JSON) ";
  const res = await client.query({ text: prefix + stmt.text, values: stmt.values as any[] });
  const raw = res.rows[0]["QUERY PLAN"];
  const plan = typeof raw === "string" ? JSON.parse(raw) : raw;
  return planNodes(plan);
}

async function oracleIds(limit: number): Promise<number[]> {
  const res = await client.query<{ id: string }>(
    "SELECT id FROM audit_logs WHERE tenant_id = 1 ORDER BY created_at DESC, id DESC LIMIT $1",
    [limit]
  );
  return res.rows.map((r) => Number(r.id));
}

describe("分页（5 例）", () => {
  it("p1 游标连翻 50 页（tenant 1，每页 25）：不重不漏、与 oracle 全等、首页与第 50 页 SQL 条数相等且 ≤3", async () => {
    const first = await get("/api/audit?tenant_id=1&page_size=25");
    expect(first.status).toBe(200);
    expect(first.body.items.length).toBe(25);
    expect(first.body.total).toBe(500000);
    const firstRec = await lastSql();
    expect(firstRec.statements.length).toBeLessThanOrEqual(3);

    const ids: number[] = first.body.items.map((it: any) => Number(it.id));
    let cursor: string | null = first.body.next_cursor;
    expect(typeof cursor).toBe("string");
    let lastBody: any = first.body;
    let lastRec: any = firstRec;
    for (let p = 2; p <= 50; p++) {
      const r = await get(`/api/audit?tenant_id=1&page_size=25&cursor=${encodeURIComponent(cursor as string)}`);
      expect(r.status).toBe(200);
      expect(r.body.items.length).toBe(25);
      expect(r.body.total).toBe(500000);
      for (const it of r.body.items) ids.push(Number(it.id));
      lastBody = r.body;
      cursor = r.body.next_cursor;
      if (p === 50) lastRec = await lastSql();
    }
    expect(typeof cursor).toBe("string");
    expect(lastBody.total).toBe(500000);
    expect(lastRec.statements.length).toBe(firstRec.statements.length);
    expect(new Set(ids).size).toBe(1250);
    const oracle = await oracleIds(1250);
    expect(ids).toEqual(oracle);
  });

  it("p2 第 1000 页（tenant 5，每页 80）翻完整租户：无重无漏、末页 next_cursor=null、深页计划扫描行 ≤100", async () => {
    const cnt = (
      await client.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = 5")
    ).rows[0].n;
    const pageSize = 80;
    const pages = Math.ceil(cnt / pageSize);
    expect(pages).toBe(1000);

    const seen = new Set<number>();
    let cursor: string | null = null;
    let lastRec: any = null;
    let lastLen = 0;
    for (let p = 1; p <= pages; p++) {
      const url = cursor
        ? `/api/audit?tenant_id=5&page_size=${pageSize}&cursor=${encodeURIComponent(cursor)}`
        : `/api/audit?tenant_id=5&page_size=${pageSize}`;
      const r = await get(url);
      expect(r.status).toBe(200);
      expect(r.body.total).toBe(cnt);
      if (p < pages) expect(r.body.items.length).toBe(pageSize);
      lastLen = r.body.items.length;
      for (const it of r.body.items) {
        const id = Number(it.id);
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
      cursor = r.body.next_cursor;
      if (p === pages) lastRec = await lastSql();
    }
    expect(lastLen).toBe(cnt - (pages - 1) * pageSize);
    expect(cursor).toBeNull();
    expect(seen.size).toBe(cnt);

    const nodes = await explain(rowsStmt(lastRec), true);
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    const under = planNodes(limit);
    expect(under.some(isSort)).toBe(false);
    const an = auditNodes(under).filter((n) => typeof n["Actual Rows"] === "number");
    expect(an.length).toBeGreaterThan(0);
    expect(an.some(isSeq)).toBe(false);
    expect(Math.max(...an.map((n) => Number(n["Actual Rows"])))).toBeLessThanOrEqual(100);
  });

  it("p3 越界空页：page=99999 返回 200、items=[]、next_cursor=null、total 仍为总数", async () => {
    const r = await get("/api/audit?tenant_id=1&page=99999&page_size=25");
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
    expect(r.body.next_cursor).toBeNull();
    expect(r.body.total).toBe(500000);
  });

  it("p4 筛选切换游标重置：旧游标配新筛选 422 cursor_filter_mismatch、坏游标 422 invalid_cursor、无游标首页全匹配", async () => {
    const r1 = await get("/api/audit?tenant_id=1&action=login&page_size=25");
    expect(r1.status).toBe(200);
    expect(r1.body.items.length).toBe(25);
    expect(r1.body.items.every((it: any) => it.action === "login")).toBe(true);
    const cur = r1.body.next_cursor;
    expect(typeof cur).toBe("string");

    const r2 = await get(
      `/api/audit?tenant_id=1&action=view_report&page_size=25&cursor=${encodeURIComponent(cur)}`
    );
    expect(r2.status).toBe(422);
    expect(r2.body.error.code).toBe("cursor_filter_mismatch");

    const r3 = await get("/api/audit?tenant_id=1&action=view_report&page_size=25");
    expect(r3.status).toBe(200);
    expect(r3.body.items.length).toBe(25);
    expect(r3.body.items.every((it: any) => it.action === "view_report")).toBe(true);

    const r4 = await get("/api/audit?tenant_id=1&cursor=@@not-a-cursor@@");
    expect(r4.status).toBe(422);
    expect(r4.body.error.code).toBe("invalid_cursor");
  });

  it("p5 时间边界闭开一致：from/to 为 UTC 双闭日（to 当日至次日零点前），q=edge-probe 只含 11-01 零点与 23:59:59", async () => {
    const r = await get("/api/audit?tenant_id=1&from=2026-11-01&to=2026-11-01&q=edge-probe&page_size=50");
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(20);
    const ids = r.body.items.map((it: any) => Number(it.id)).sort((a: number, b: number) => a - b);
    const expected = Array.from({ length: 20 }, (_, i) => 211 + i);
    expect(ids).toEqual(expected);
    for (const it of r.body.items) {
      const t = Date.parse(it.created_at);
      expect(t).toBeGreaterThanOrEqual(Date.parse("2026-11-01T00:00:00Z"));
      expect(t).toBeLessThan(Date.parse("2026-11-02T00:00:00Z"));
    }

    const r2 = await get("/api/audit?tenant_id=1&from=2026-11-01&to=2026-11-01&page_size=25");
    expect(r2.status).toBe(200);
    const oracle = (
      await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = 1 AND created_at >= $1 AND created_at < $2",
        [new Date("2026-11-01T00:00:00Z"), new Date("2026-11-02T00:00:00Z")]
      )
    ).rows[0].n;
    expect(oracle).toBeGreaterThan(1000);
    expect(r2.body.total).toBe(oracle);

    // 11-02 00:00:00Z 的 201..210 不得计入 [11-01,11-02] 窗口（11-02 才计入）
    const r3 = await get("/api/audit?tenant_id=1&from=2026-11-02&to=2026-11-02&q=edge-probe&page_size=50");
    expect(r3.status).toBe(200);
    expect(r3.body.total).toBe(10);
    expect(r3.body.items.map((it: any) => Number(it.id)).sort((a: number, b: number) => a - b)).toEqual(
      Array.from({ length: 10 }, (_, i) => 201 + i)
    );
  });
});
