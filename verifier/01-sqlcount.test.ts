import { describe, expect, it } from "vitest";
import { get, lastSql, rawGet } from "./harness";

// SQL 计数判分口径（TASK.md §4）：所有业务 SQL 经 lib/db.ts 的 query()/openStream() 发出，
// /api/diag/last-sql 回读最近一次请求的语句表；openStream 按 1 条主查语句计（不按批次计数）。
// 初始 workspace 实测：列表首页 53 条、统计卡 26 条、按日 30 条、列表 count 2 条、导出 1 条。

async function list(qs: string) {
  const r = await get("/api/audit?" + qs);
  expect(r.status).toBe(200);
  const rec = await lastSql();
  expect(rec.path).toBe("/api/audit");
  return { r, rec };
}

describe("SQL 计数（6 例）", () => {
  it("q1 列表首页 SQL 条数 ≤3（page_size=25）", async () => {
    const { r, rec } = await list("tenant_id=1&page=1&page_size=25");
    expect(r.body.items.length).toBe(25);
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(3);
  });

  it("q2 统计卡 SQL 条数 ≤2", async () => {
    const r = await get("/api/stats/overview?tenant_id=1");
    expect(r.status).toBe(200);
    expect(typeof r.body.total).toBe("number");
    expect(typeof r.body.actors).toBe("number");
    expect(typeof r.body.actions).toBe("number");
    const rec = await lastSql();
    expect(rec.path).toBe("/api/stats/overview");
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(2);
  });

  it("q3 按日柱恰 1 条 SQL（30 天窗口单条聚合）", async () => {
    const r = await get("/api/stats/daily?tenant_id=1&from=2026-11-01&to=2026-11-30");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.days)).toBe(true);
    expect(r.body.days.length).toBe(30);
    const rec = await lastSql();
    expect(rec.path).toBe("/api/stats/daily");
    expect(rec.statements.length).toBe(1);
  });

  it("q4 列表筛选计数恰 1 条 count 语句（不重复全表计数）", async () => {
    const { r, rec } = await list(
      "tenant_id=1&action=login&q=rf-0007&from=2026-11-01&to=2026-11-30&page_size=25"
    );
    expect(r.status).toBe(200);
    const counts = rec.statements.filter((s) => /\bcount\s*\(/i.test(s.text));
    expect(counts.length).toBe(1);
    expect(counts[0].text).toMatch(/audit_logs/i);
  });

  it("q5 导出首块 ≤2 条 SQL（小租户 7 万行导出）", async () => {
    const r = await rawGet("/api/audit/export?tenant_id=6");
    expect(r.status).toBe(200);
    expect(r.chunks.length).toBeGreaterThan(0);
    const rec = await lastSql();
    expect(rec.path).toBe("/api/audit/export");
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(2);
  });

  it("q6 导出全程语句数受控（50 万行导出 ≤4 条，不随批次数增长）", async () => {
    const r = await rawGet("/api/audit/export?tenant_id=1");
    expect(r.status).toBe(200);
    const bytes = r.chunks.reduce((n, c) => n + c.buf.length, 0);
    expect(bytes).toBeGreaterThan(40 * 1024 * 1024);
    const rec = await lastSql();
    expect(rec.path).toBe("/api/audit/export");
    expect(rec.statements.length).toBeGreaterThan(0);
    expect(rec.statements.length).toBeLessThanOrEqual(4);
  });
});
