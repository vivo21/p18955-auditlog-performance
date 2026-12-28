import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  auditNodes,
  dbConn,
  get,
  indexesOf,
  isSeq,
  isSort,
  lastSql,
  planNodes,
  rowsStmt,
  type IndexMeta,
  type StmtRec,
} from "./harness";

// 计划与索引（7 例）：对接口当场发出的真实 SQL 取计划（EXPLAIN 绑定同一组参数值），
// 判断依据是计划节点（audit_logs 的 Seq Scan / Sort / Index Cond）与 pg_index 目录，
// 不依赖索引名。毫秒数不参与判分。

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

let indexCache: IndexMeta[] | null = null;
async function metas(): Promise<IndexMeta[]> {
  if (!indexCache) indexCache = await indexesOf(client, "audit_logs");
  return indexCache;
}

function usedIndexNames(nodes: any[]): string[] {
  return nodes.map((n) => n["Index Name"]).filter(Boolean).map(String);
}

describe("计划与索引（7 例）", () => {
  it("i1 列表首页计划无 audit_logs 顺序扫描且含 Limit", async () => {
    const r = await get("/api/audit?tenant_id=1&page=1&page_size=25");
    expect(r.status).toBe(200);
    const nodes = await explain(rowsStmt(await lastSql()));
    const an = auditNodes(nodes);
    expect(an.length).toBeGreaterThan(0);
    expect(an.some(isSeq)).toBe(false);
    expect(nodes.some((n) => n["Node Type"] === "Limit")).toBe(true);
  });

  it("i2 时间范围无顺序扫描、Limit 下无 Sort，走含 created_at 的复合索引或 BRIN", async () => {
    const r = await get("/api/audit?tenant_id=1&from=2026-11-01&to=2026-11-30&page_size=25");
    expect(r.status).toBe(200);
    const nodes = await explain(rowsStmt(await lastSql()));
    expect(auditNodes(nodes).some(isSeq)).toBe(false);
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    const under = planNodes(limit);
    expect(under.some(isSort)).toBe(false);
    const used = usedIndexNames(under);
    expect(used.length).toBeGreaterThan(0);
    const all = await metas();
    const ok = used.some((nm) => {
      const m = all.find((x) => x.name === nm);
      if (!m) return false;
      return (
        (m.am === "brin" && m.columns.includes("created_at")) ||
        (m.columns[0] === "tenant_id" && m.columns[1] === "created_at")
      );
    });
    expect(ok).toBe(true);
  });

  it("i3 租户+动作筛选走复合前缀索引：无顺序扫描、无 Sort、索引条件含 action 与 tenant_id", async () => {
    const r = await get("/api/audit?tenant_id=1&action=login&page_size=25");
    expect(r.status).toBe(200);
    expect(r.body.items.length).toBe(25);
    const nodes = await explain(rowsStmt(await lastSql()));
    const an = auditNodes(nodes);
    expect(an.some(isSeq)).toBe(false);
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    const under = planNodes(limit);
    expect(under.some(isSort)).toBe(false);
    const cond = an.map((n) => String(n["Index Cond"] ?? "")).join(" | ");
    expect(cond).toMatch(/action/);
    expect(cond).toMatch(/tenant_id/);
    const all = await metas();
    const used = usedIndexNames(under);
    const prefixOk = used.some((nm) => {
      const m = all.find((x) => x.name === nm);
      return !!m && m.columns[0] === "tenant_id" && m.columns[1] === "action";
    });
    expect(prefixOk).toBe(true);
  });

  it("i4 关键字筛选：结果与 oracle 一致、无顺序扫描；带 q 的计数语句命中 trigram GIN 索引", async () => {
    const r = await get("/api/audit?tenant_id=1&q=rf-0007&page_size=25");
    expect(r.status).toBe(200);
    expect(r.body.items.length).toBe(25);
    for (const it of r.body.items) expect(String(it.metadata)).toContain("rf-0007");
    const oracle = (
      await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND metadata ILIKE '%rf-0007%'",
        [1]
      )
    ).rows[0].n;
    expect(oracle).toBeGreaterThan(50);
    expect(r.body.total).toBe(oracle);
    const rec = await lastSql();

    // 主查：不得顺序扫描；带 LIMIT 时沿时间序复合索引扫描并过滤，或走 GIN 位图后排序，两种计划都合法
    const rowsNodes = await explain(rowsStmt(rec));
    expect(auditNodes(rowsNodes).some(isSeq)).toBe(false);
    expect(usedIndexNames(rowsNodes).length).toBeGreaterThan(0);

    // 计数语句没有 ORDER BY / LIMIT 可借力，带 q 时必须靠 trigram GIN 收敛，否则会退化为整表或整租户扫描
    const countStmt = rec.statements.find(
      (s) => /^\s*select\s+count\s*\(/i.test(s.text.trim()) && /from\s+audit_logs\b/i.test(s.text)
    );
    expect(countStmt).toBeTruthy();
    const countNodes = await explain(countStmt as StmtRec);
    expect(auditNodes(countNodes).some(isSeq)).toBe(false);
    const all = await metas();
    const used = usedIndexNames(countNodes);
    const gin = used.some((nm) => {
      const m = all.find((x) => x.name === nm);
      return !!m && m.am === "gin" && /gin_trgm_ops/.test(m.def);
    });
    expect(gin).toBe(true);
  });

  it("i5 列表首页排序走索引：Limit 下无 Sort、无 Seq Scan、有 Index Scan", async () => {
    const r = await get("/api/audit?tenant_id=1&page=1&page_size=25");
    expect(r.status).toBe(200);
    const nodes = await explain(rowsStmt(await lastSql()));
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    const under = planNodes(limit);
    expect(under.some(isSort)).toBe(false);
    const an = auditNodes(under);
    expect(an.length).toBeGreaterThan(0);
    expect(an.some(isSeq)).toBe(false);
    expect(an.some((n) => /Index( Only)? Scan/.test(String(n["Node Type"])))).toBe(true);
  });

  it("i6 pg_index 列序断言：存在 (tenant_id,created_at,id) 与 (tenant_id,action) 前缀索引及 gin_trgm_ops 索引", async () => {
    const all = await metas();
    const btree = all.filter((m) => m.am === "btree");
    const hasPrefix = (p: string[]) => btree.some((m) => p.every((c, i) => m.columns[i] === c));
    expect(hasPrefix(["tenant_id", "created_at", "id"])).toBe(true);
    expect(hasPrefix(["tenant_id", "action"])).toBe(true);
    expect(all.some((m) => m.am === "gin" && /gin_trgm_ops/.test(m.def))).toBe(true);
  });

  it("i7 每页 50 条的 Limit 下 audit_logs 实际扫描行 ≤200（4×50）", async () => {
    const r = await get("/api/audit?tenant_id=1&page=1&page_size=50");
    expect(r.status).toBe(200);
    expect(r.body.items.length).toBe(50);
    const nodes = await explain(rowsStmt(await lastSql()), true);
    const limit = nodes.find((n) => n["Node Type"] === "Limit");
    expect(limit).toBeTruthy();
    const under = planNodes(limit);
    expect(under.some(isSort)).toBe(false);
    const an = auditNodes(under).filter((n) => typeof n["Actual Rows"] === "number");
    expect(an.length).toBeGreaterThan(0);
    expect(an.some(isSeq)).toBe(false);
    expect(Math.max(...an.map((n) => Number(n["Actual Rows"])))).toBeLessThanOrEqual(200);
  });
});
