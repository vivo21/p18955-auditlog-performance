import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { dbConn, get } from "./harness";

// 统计（5 例）：按日计数、按动作前五、空日补零、跨月边界、租户隔离与读后写可见性。
// 期望值一律从库里独立聚合得出（UTC 日界、左连接补零），不复用接口实现。

let client: pg.Client;

beforeAll(async () => {
  client = dbConn();
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

function dayList(from: string, to: string): string[] {
  const fromMs = Date.parse(from + "T00:00:00Z");
  const toMs = Date.parse(to + "T00:00:00Z");
  const out: string[] = [];
  for (let ms = fromMs; ms <= toMs; ms += 86400000) out.push(new Date(ms).toISOString().slice(0, 10));
  return out;
}

async function oracleDaily(tenantId: number, from: string, to: string): Promise<{ day: string; count: number }[]> {
  const fromMs = Date.parse(from + "T00:00:00Z");
  const toMs = Date.parse(to + "T00:00:00Z");
  const days = dayList(from, to);
  const res = await client.query<{ idx: number; n: number }>(
    `SELECT floor(extract(epoch from (created_at - $2::timestamptz)) / 86400)::int AS idx,
            count(*)::int AS n
       FROM audit_logs
      WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3
      GROUP BY 1 ORDER BY 1`,
    [tenantId, new Date(fromMs), new Date(toMs + 86400000)]
  );
  const counts = new Array<number>(days.length).fill(0);
  for (const r of res.rows) {
    if (r.idx >= 0 && r.idx < counts.length) counts[r.idx] = Number(r.n);
  }
  return days.map((day, i) => ({ day, count: counts[i] }));
}

async function oracleOverview(
  tenantId: number,
  from?: string,
  to?: string
): Promise<{ total: number; actors: number; actions: number }> {
  const parts = ["tenant_id = $1"];
  const values: unknown[] = [tenantId];
  if (from) {
    values.push(new Date(from + "T00:00:00Z"));
    parts.push(`created_at >= $${values.length}`);
  }
  if (to) {
    values.push(new Date(Date.parse(to + "T00:00:00Z") + 86400000));
    parts.push(`created_at < $${values.length}`);
  }
  const res = await client.query<{ total: number; actors: number; actions: number }>(
    `SELECT count(*)::int AS total, count(DISTINCT actor_id)::int AS actors, count(DISTINCT action)::int AS actions
       FROM audit_logs WHERE ${parts.join(" AND ")}`,
    values
  );
  const r = res.rows[0];
  return { total: Number(r.total), actors: Number(r.actors), actions: Number(r.actions) };
}

async function oracleActions(
  tenantId: number,
  from?: string,
  to?: string
): Promise<{ action: string; label: string; count: number }[]> {
  const onParts = ["l.tenant_id = $1", "l.action = a.code"];
  const values: unknown[] = [tenantId];
  if (from) {
    values.push(new Date(from + "T00:00:00Z"));
    onParts.push(`l.created_at >= $${values.length}`);
  }
  if (to) {
    values.push(new Date(Date.parse(to + "T00:00:00Z") + 86400000));
    onParts.push(`l.created_at < $${values.length}`);
  }
  const res = await client.query<{ action: string; label: string; count: number }>(
    `SELECT a.code AS action, a.label, count(l.id)::int AS count
       FROM actions a LEFT JOIN audit_logs l ON ${onParts.join(" AND ")}
      GROUP BY a.code, a.label`,
    values
  );
  return res.rows
    .map((r) => ({ action: String(r.action), label: String(r.label), count: Number(r.count) }))
    .sort((a, b) => b.count - a.count || (a.action < b.action ? -1 : a.action > b.action ? 1 : 0));
}

describe("统计（5 例）", () => {
  it("s1 30 天按日计数与独立 SQL 复核逐日一致", async () => {
    const from = "2026-11-01";
    const to = "2026-11-30";
    const r = await get(`/api/stats/daily?tenant_id=1&from=${from}&to=${to}`);
    expect(r.status).toBe(200);
    expect(r.body.from).toBe(from);
    expect(r.body.to).toBe(to);
    expect(r.body.days.length).toBe(30);
    const oracle = await oracleDaily(1, from, to);
    expect(r.body.days).toEqual(oracle);
    const sum = oracle.reduce((n, d) => n + d.count, 0);
    const ov = await get(`/api/stats/overview?tenant_id=1&from=${from}&to=${to}`);
    expect(ov.status).toBe(200);
    expect(ov.body.total).toBe(sum);
  });

  it("s2 按动作计数：24 项按 count 降序 + code 升序，前五与 oracle 一致且标签正确", async () => {
    const from = "2026-11-01";
    const to = "2026-11-30";
    const r = await get(`/api/stats/actions?tenant_id=1&from=${from}&to=${to}`);
    expect(r.status).toBe(200);
    expect(r.body.items.length).toBe(24);
    const oracle = await oracleActions(1, from, to);
    expect(r.body.items).toEqual(oracle);
    expect(r.body.items.slice(0, 5).map((x: any) => x.action)).toEqual(
      oracle.slice(0, 5).map((x) => x.action)
    );
    expect(oracle[0].count).toBeGreaterThan(oracle[5].count);
  });

  it("s3 空日补零：区间内无日志的日期仍出现且 count=0（与 oracle 逐日一致）", async () => {
    const from = "2026-09-01";
    const to = "2026-09-20";
    const oracle = await oracleDaily(6, from, to);
    const zeroDays = oracle.filter((d) => d.count === 0).map((d) => d.day);
    expect(zeroDays.length).toBeGreaterThanOrEqual(1);
    const r = await get(`/api/stats/daily?tenant_id=6&from=${from}&to=${to}`);
    expect(r.status).toBe(200);
    expect(r.body.days.length).toBe(20);
    expect(r.body.days).toEqual(oracle);
    for (const z of zeroDays) {
      const hit = r.body.days.find((d: any) => d.day === z);
      expect(hit).toEqual({ day: z, count: 0 });
    }
  });

  it("s4 跨月边界：11-25 至 12-05 共 11 天逐日一致，概览 total 与按日之和相等", async () => {
    const from = "2026-11-25";
    const to = "2026-12-05";
    const r = await get(`/api/stats/daily?tenant_id=2&from=${from}&to=${to}`);
    expect(r.status).toBe(200);
    expect(r.body.days.length).toBe(11);
    expect(r.body.days[0].day).toBe("2026-11-25");
    expect(r.body.days[10].day).toBe("2026-12-05");
    const oracle = await oracleDaily(2, from, to);
    expect(r.body.days).toEqual(oracle);
    const ov = await get(`/api/stats/overview?tenant_id=2&from=${from}&to=${to}`);
    expect(ov.status).toBe(200);
    expect(ov.body).toEqual(await oracleOverview(2, from, to));
    expect(ov.body.total).toBe(oracle.reduce((n, d) => n + d.count, 0));
  });

  it("s5 租户隔离与读后写可见性：新增 3 条日志后概览/按日/按动作立即反映，他租户不变", async () => {
    const from = "2026-10-01";
    const to = "2026-10-05";
    const q = `from=${from}&to=${to}`;

    // 先读一次（若实现把统计结果缓存在进程内存，这一步会把它预热）
    const beforeO = await get(`/api/stats/overview?tenant_id=5&${q}`);
    const beforeD = await get(`/api/stats/daily?tenant_id=5&${q}`);
    const beforeA = await get(`/api/stats/actions?tenant_id=5&${q}`);
    expect(beforeO.status).toBe(200);
    expect(beforeD.status).toBe(200);
    expect(beforeA.status).toBe(200);
    expect(beforeO.body).toEqual(await oracleOverview(5, from, to));
    expect(beforeD.body.days).toEqual(await oracleDaily(5, from, to));
    expect(beforeA.body.items).toEqual(await oracleActions(5, from, to));

    const beforeDay = beforeD.body.days.find((d: any) => d.day === "2026-10-03").count as number;
    const beforeDelete = beforeA.body.items.find((i: any) => i.action === "delete_user").count as number;

    // 追加 3 条 2026-10-03 的日志（租户 5，操作人 330，动作 delete_user，元数据含 freshprobe）
    const freshMeta = '{"ticket":"t-fresh","reason":"freshness","ref":"freshprobe"}';
    await client.query(
      `INSERT INTO audit_logs (tenant_id, created_at, actor_id, action, resource_type, target, metadata, ip)
       SELECT 5, $1::timestamptz, 330, 'delete_user', 'user', 'user:91' || g, $2, '10.0.0.9'
         FROM generate_series(1, 3) AS g`,
      ["2026-10-03T08:00:00Z", freshMeta]
    );
    try {
      const afterO = await get(`/api/stats/overview?tenant_id=5&${q}`);
      const afterD = await get(`/api/stats/daily?tenant_id=5&${q}`);
      const afterA = await get(`/api/stats/actions?tenant_id=5&${q}`);
      expect(afterO.status).toBe(200);
      expect(afterO.body.total).toBe(beforeO.body.total + 3);
      expect(afterO.body.actors).toBe(beforeO.body.actors);
      expect(afterO.body.actions).toBe(beforeO.body.actions);
      expect(afterD.body.days.find((d: any) => d.day === "2026-10-03").count).toBe(beforeDay + 3);
      expect(afterA.body.items.find((i: any) => i.action === "delete_user").count).toBe(beforeDelete + 3);
      expect(afterO.body).toEqual(await oracleOverview(5, from, to));

      // 新增日志可被列表检索到（q=freshprobe）
      const list = await get("/api/audit?tenant_id=5&q=freshprobe&page_size=25");
      expect(list.status).toBe(200);
      expect(list.body.total).toBe(3);
      expect(list.body.items.length).toBe(3);
      expect(list.body.items.every((it: any) => it.tenant_id === 5 && it.action === "delete_user")).toBe(true);

      // 租户隔离：租户 6 在同窗口的统计与 oracle 一致，且不受租户 5 新增行影响
      const t6 = await get(`/api/stats/daily?tenant_id=6&${q}`);
      expect(t6.status).toBe(200);
      expect(t6.body.days).toEqual(await oracleDaily(6, from, to));
      const t6o = await get(`/api/stats/overview?tenant_id=6&${q}`);
      expect(t6o.status).toBe(200);
      expect(t6o.body).toEqual(await oracleOverview(6, from, to));
      expect(t6o.body.total).not.toBe(afterO.body.total);
    } finally {
      // 删除探针行，恢复数据基线：其他用例（如 p2 假设租户 5 恰 80000 行）不依赖文件执行顺序
      await client.query("DELETE FROM audit_logs WHERE tenant_id = 5 AND action = 'delete_user' AND metadata = $1", [
        freshMeta,
      ]);
    }
  });
});
