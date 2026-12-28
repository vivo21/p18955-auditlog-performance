import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { csvRow, dbConn, get, HEADER, isoOf, oracleComment, rawGet, type OracleFilter } from "./harness";

// 导出（4 例）：50 万行流式完成、CSV 与独立构造逐字节一致、驻留堆增量 < 35MB、首块含表头与范围注释。
// 期望 CSV 由数据库直查按 TASK.md §3.4 的列序、引号规则与时间格式独立拼出，不读实现输出。

// 合法流式实现（pg-cursor 千行批）实测驻留增量约 4–14MB；整表读入再分块写出的实现实测 300MB+。
// 阈值取 35MB：给合法流式实现留足余量，同时稳定拦住把全量结果留在内存里的实现。
const HEAP_LIMIT_BYTES = 35 * 1024 * 1024;

let client: pg.Client;

beforeAll(async () => {
  client = dbConn();
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

const EXPORT_SQL = `SELECT l.id, l.created_at, l.tenant_id, l.actor_id, ac.name AS actor_name, l.action, act.label AS action_label,
       l.resource_type, l.target, l.metadata, l.ip
  FROM audit_logs l
  JOIN actors ac ON ac.id = l.actor_id
  JOIN actions act ON act.code = l.action
 WHERE l.tenant_id = $1
 ORDER BY l.created_at DESC, l.id DESC`;

function joinChunks(chunks: { buf: Buffer }[]): Buffer {
  return Buffer.concat(chunks.map((c) => c.buf));
}

describe("导出（4 例）", () => {
  it("e1 50 万行流式完成：200 text/csv、首块早于总耗时一半到达、500002 行且 >40MB", async () => {
    const r = await rawGet("/api/audit/export?tenant_id=1");
    expect(r.status).toBe(200);
    expect(String(r.headers["content-type"] ?? "")).toContain("text/csv");
    expect(r.chunks.length).toBeGreaterThanOrEqual(2);
    const buf = joinChunks(r.chunks);
    expect(buf.length).toBeGreaterThan(40 * 1024 * 1024);
    const text = buf.toString("utf8");
    const lines = text.split("\n");
    // 末尾单个换行 → split 后最后一项为空串；行数 = 注释 1 + 表头 1 + 500000
    expect(lines[lines.length - 1]).toBe("");
    expect(lines.length - 1).toBe(500002);
    expect(lines[0].startsWith("# auditlog-export tenant_id=1 from=* to=* action=* actor=* q=*")).toBe(true);
    expect(lines[1]).toBe(HEADER);
    // 流式：第一个数据块必须在总耗时的一半以内到达（整包实现要等全部生成完才吐第一块）
    const firstAt = r.chunks[0].t;
    expect(firstAt).toBeLessThanOrEqual(r.totalMs * 0.5);
  });

  it("e2 CSV 与独立构造逐字节一致（tenant 6 全量 7 万行：注释+表头+11 列+最小引号+ISO 毫秒+LF）", async () => {
    const r = await rawGet("/api/audit/export?tenant_id=6");
    expect(r.status).toBe(200);
    expect(String(r.headers["content-type"] ?? "")).toContain("text/csv");
    const text = joinChunks(r.chunks).toString("utf8");
    const f: OracleFilter = { tenantId: 6 };
    const rows = (
      await client.query(
        `SELECT l.id, l.created_at, l.tenant_id, l.actor_id, ac.name AS actor_name, l.action, act.label AS action_label,
                l.resource_type, l.target, l.metadata, l.ip
           FROM audit_logs l
           JOIN actors ac ON ac.id = l.actor_id
           JOIN actions act ON act.code = l.action
          WHERE l.tenant_id = $1
          ORDER BY l.created_at DESC, l.id DESC`,
        [6]
      )
    ).rows;
    expect(rows.length).toBe(70000);
    const lines = rows.map((x: any) =>
      csvRow([
        x.id,
        isoOf(x.created_at),
        x.tenant_id,
        x.actor_id,
        x.actor_name,
        x.action,
        x.action_label,
        x.resource_type,
        x.target,
        x.metadata,
        x.ip,
      ])
    );
    const oracle = oracleComment(f) + "\n" + HEADER + "\n" + lines.join("\n") + "\n";
    expect(text.length).toBe(oracle.length);
    expect(text === oracle).toBe(true);
  });

  it("e3 导出 50 万行的自报驻留堆增量 < 35MB（流式分批，不把全量结果留在内存）", async () => {
    const r = await rawGet("/api/audit/export?tenant_id=1");
    expect(r.status).toBe(200);
    const bytes = joinChunks(r.chunks).length;
    expect(bytes).toBeGreaterThan(40 * 1024 * 1024);
    // 服务端在导出开始与写完响应体前各采一次 heapUsed（判分环境已暴露 gc，采样前可先回收），
    // 差值经 /api/diag/mem 的 exportHeapDelta 回读：整表读入的实现此时结果集必然仍被引用。
    const mem = (await get("/api/diag/mem")).body as { exportHeapDelta: number | null; heapUsed: number };
    expect(typeof mem.exportHeapDelta).toBe("number");
    expect(mem.exportHeapDelta).toBeLessThan(HEAP_LIMIT_BYTES);
  });

  it("e4 首块含范围注释与表头：首个数据块 <16KB 且以注释行+表头开头（带 from/to 筛选）", async () => {
    const r = await rawGet("/api/audit/export?tenant_id=6&from=2026-11-01&to=2026-11-30");
    expect(r.status).toBe(200);
    expect(r.chunks.length).toBeGreaterThanOrEqual(2);
    const first = r.chunks[0].buf;
    const expectedPrefix =
      "# auditlog-export tenant_id=6 from=2026-11-01 to=2026-11-30 action=* actor=* q=*\n" + HEADER + "\n";
    expect(first.toString("utf8").startsWith(expectedPrefix)).toBe(true);
    expect(first.length).toBeLessThan(16384);
    const total = joinChunks(r.chunks).toString("utf8");
    const bodyLines = total.split("\n");
    expect(bodyLines[0]).toBe(
      "# auditlog-export tenant_id=6 from=2026-11-01 to=2026-11-30 action=* actor=* q=*"
    );
    expect(bodyLines[1]).toBe(HEADER);
    const oracle = (
      await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = 6 AND created_at >= $1 AND created_at < $2",
        [new Date("2026-11-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z")]
      )
    ).rows[0].n;
    expect(oracle).toBeGreaterThan(1000);
    expect(bodyLines.length - 1).toBe(oracle + 2);
  });
});
