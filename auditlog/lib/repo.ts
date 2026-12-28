// lib/repo.ts —— 审计日志数据访问层（第二套正确实现，与参考解路径不同）：
//   - 列表：先按索引取一页（子查询 LIMIT），再对最多 pageSize+1 行用 LATERAL 连接取操作人名与动作标签；
//   - 游标：以纯文本三段（指纹/时间/ID）转 base64url，绑定筛选指纹；
//   - 按日统计：单条 GROUPING SETS 聚合（按日 + 合计），缺失日期在应用层补零；
//   - 导出：pg-cursor 分批读（每批 512 行），边读边写响应流，写完前采样驻留堆增量。
import { diagState, openStream, query, sampleHeapDelta } from "./db";
import { csvRow, EXPORT_HEADER, exportComment, exportRowCells } from "./csv";
import type { Filters } from "./filters";
import { dayString, filterFingerprint, parseDay } from "./filters";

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

export interface AuditListBody {
  items: AuditItem[];
  total: number;
  page: number;
  page_size: number;
  next_cursor: string | null;
}

export type ListOutcome =
  | { ok: true; body: AuditListBody }
  | { ok: false; status: number; code: string; message: string };

export interface OverviewBody {
  total: number;
  actors: number;
  actions: number;
}

export interface DailyBody {
  days: { day: string; count: number }[];
  from: string;
  to: string;
}

export interface ActionCountItem {
  action: string;
  label: string;
  count: number;
}

interface Where {
  where: string;
  values: unknown[];
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

function buildWhere(f: Filters): Where {
  const parts: string[] = ["l.tenant_id = $1"];
  const values: unknown[] = [f.tenantId];
  if (f.action) {
    values.push(f.action);
    parts.push(`l.action = $${values.length}`);
  }
  if (f.actorId !== null) {
    values.push(f.actorId);
    parts.push(`l.actor_id = $${values.length}`);
  }
  if (f.from) {
    values.push(new Date(parseDay(f.from) as number));
    parts.push(`l.created_at >= $${values.length}`);
  }
  if (f.to) {
    // to 为闭日：换算为次日零点前的半开区间
    values.push(new Date((parseDay(f.to) as number) + 86400000));
    parts.push(`l.created_at < $${values.length}`);
  }
  if (f.q) {
    values.push("%" + escapeLike(f.q) + "%");
    parts.push(`l.metadata ILIKE $${values.length} ESCAPE '\\'`);
  }
  return { where: parts.join(" AND "), values };
}

// 游标格式（与参考解不同）：base64url("v1\n<指纹>\n<ISO时间>\n<id>")
function packCursor(fp: string, createdAt: Date | string, id: number): string {
  const iso = createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString();
  return Buffer.from(["v1", fp, iso, String(id)].join("\n"), "utf8").toString("base64url");
}

function unpackCursor(raw: string): { fp: string; c: string; i: number } | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parts = Buffer.from(raw, "base64url").toString("utf8").split("\n");
    if (parts.length !== 4 || parts[0] !== "v1") return null;
    const idNum = Number(parts[3]);
    if (!Number.isInteger(idNum) || idNum <= 0) return null;
    if (Number.isNaN(Date.parse(parts[2]))) return null;
    return { fp: parts[1], c: parts[2], i: idNum };
  } catch {
    return null;
  }
}

export async function listAudit(
  f: Filters,
  page: number,
  pageSize: number,
  cursor: string | null
): Promise<ListOutcome> {
  const fp = filterFingerprint(f);
  let cur: { fp: string; c: string; i: number } | null = null;
  if (cursor !== null) {
    cur = unpackCursor(cursor);
    if (!cur) {
      return { ok: false, status: 422, code: "invalid_cursor", message: "游标无效，请从第一页重新查询" };
    }
    if (cur.fp !== fp) {
      return {
        ok: false,
        status: 422,
        code: "cursor_filter_mismatch",
        message: "游标与当前筛选条件不一致，请从第一页重新查询",
      };
    }
  }

  const base = buildWhere(f);
  const total = (
    await query<{ total: number }>(
      `SELECT count(*)::int AS total FROM audit_logs l WHERE ${base.where}`,
      base.values
    )
  ).rows[0].total;

  let offset = 0;
  if (!cur && page > 1) {
    offset = (page - 1) * pageSize;
    if (offset >= total) {
      return { ok: true, body: { items: [], total, page, page_size: pageSize, next_cursor: null } };
    }
  }

  const conds = [base.where];
  const values = [...base.values];
  if (cur) {
    values.push(new Date(cur.c));
    const tIdx = values.length;
    values.push(cur.i);
    const iIdx = values.length;
    conds.push(`(l.created_at, l.id) < ($${tIdx}::timestamptz, $${iIdx}::bigint)`);
  }
  const limitIdx = values.length + 1;
  values.push(pageSize + 1);
  let tail = "";
  if (offset > 0) {
    values.push(offset);
    tail = ` OFFSET $${values.length}`;
  }

  const rows = (
    await query(
      `SELECT p.id, p.tenant_id, p.created_at, p.actor_id, ac.actor_name,
              p.action, act.action_label, p.resource_type, p.target, p.metadata, p.ip
         FROM (
           SELECT l.id, l.tenant_id, l.created_at, l.actor_id, l.action,
                  l.resource_type, l.target, l.metadata, l.ip
             FROM audit_logs l
            WHERE ${conds.join(" AND ")}
            ORDER BY l.created_at DESC, l.id DESC
            LIMIT $${limitIdx}${tail}
         ) p
         LEFT JOIN LATERAL (SELECT a.name AS actor_name FROM actors a WHERE a.id = p.actor_id) ac ON true
         LEFT JOIN LATERAL (SELECT x.label AS action_label FROM actions x WHERE x.code = p.action) act ON true
        ORDER BY p.created_at DESC, p.id DESC`,
      values
    )
  ).rows as Array<Record<string, any>>;

  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  const items: AuditItem[] = pageRows.map((r) => ({
    id: Number(r.id),
    tenant_id: Number(r.tenant_id),
    created_at: new Date(r.created_at).toISOString(),
    actor_id: Number(r.actor_id),
    actor_name: r.actor_name === null || r.actor_name === undefined ? "" : String(r.actor_name),
    action: String(r.action),
    action_label: r.action_label === null || r.action_label === undefined ? "" : String(r.action_label),
    resource_type: String(r.resource_type),
    target: String(r.target),
    metadata: String(r.metadata),
    ip: String(r.ip),
  }));

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1];
    nextCursor = packCursor(fp, last.created_at, Number(last.id));
  }
  return { ok: true, body: { items, total, page, page_size: pageSize, next_cursor: nextCursor } };
}

export async function overviewStats(f: Filters): Promise<OverviewBody> {
  const { where, values } = buildWhere(f);
  const r = (
    await query<{ total: number; actors: number; actions: number }>(
      `SELECT count(*)::int AS total,
              count(DISTINCT l.actor_id)::int AS actors,
              count(DISTINCT l.action)::int AS actions
         FROM audit_logs l
        WHERE ${where}`,
      values
    )
  ).rows[0];
  return { total: Number(r.total), actors: Number(r.actors), actions: Number(r.actions) };
}

export async function dailyStats(tenantId: number, from: string, to: string): Promise<DailyBody> {
  const fromMs = parseDay(from) as number;
  const toMs = parseDay(to) as number;
  // 单条 GROUPING SETS：按 UTC 日分组 + 一个合计分组（day 为 NULL）；缺日由应用层补零
  const res = await query<{ day: string | null; n: number; is_total: number }>(
    `SELECT to_char(date_trunc('day', l.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
            count(*)::int AS n,
            grouping(date_trunc('day', l.created_at AT TIME ZONE 'UTC'))::int AS is_total
       FROM audit_logs l
      WHERE l.tenant_id = $1
        AND l.created_at >= $2
        AND l.created_at < $3
      GROUP BY GROUPING SETS (
        (date_trunc('day', l.created_at AT TIME ZONE 'UTC')),
        ()
      )`,
    [tenantId, new Date(fromMs), new Date(toMs + 86400000)]
  );
  const byDay = new Map<string, number>();
  for (const row of res.rows) {
    if (row.day !== null) byDay.set(String(row.day), Number(row.n));
  }
  const days: { day: string; count: number }[] = [];
  for (let ms = fromMs; ms <= toMs; ms += 86400000) {
    const key = dayString(ms);
    days.push({ day: key, count: byDay.get(key) ?? 0 });
  }
  return { days, from, to };
}

export async function actionStats(f: Filters): Promise<{ items: ActionCountItem[] }> {
  const { where, values } = buildWhere(f);
  const res = await query<{ action: string; label: string; count: number }>(
    `SELECT a.code AS action, a.label AS label, count(l.id)::int AS count
       FROM actions a
       LEFT JOIN audit_logs l
         ON l.action = a.code AND ${where}
      GROUP BY a.code, a.label
      ORDER BY count(l.id) DESC, a.code ASC`,
    values
  );
  return {
    items: res.rows.map((r) => ({
      action: String(r.action),
      label: String(r.label),
      count: Number(r.count),
    })),
  };
}

const EXPORT_SQL = `SELECT l.id, l.created_at, l.tenant_id, l.actor_id, ac.name AS actor_name, l.action, act.label AS action_label,
       l.resource_type, l.target, l.metadata, l.ip
  FROM audit_logs l
  JOIN actors ac ON ac.id = l.actor_id
  JOIN actions act ON act.code = l.action`;

const ALT_BATCH = 512;

export async function exportCsv(f: Filters): Promise<Response> {
  const startHeap = process.memoryUsage().heapUsed;
  const { where, values } = buildWhere(f);
  const sql = `${EXPORT_SQL} WHERE ${where} ORDER BY l.created_at DESC, l.id DESC`;
  const src = await openStream(sql, values);
  const enc = new TextEncoder();
  let state: "header" | "rows" | "done" = "header";

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (state === "header") {
          state = "rows";
          controller.enqueue(enc.encode(`${exportComment(f)}\n${EXPORT_HEADER}\n`));
          return;
        }
        if (state === "done") return;
        const rows = await src.read(ALT_BATCH);
        if (rows.length === 0) {
          state = "done";
          await src.close();
          diagState.exportHeapDelta = sampleHeapDelta(startHeap);
          controller.close();
          return;
        }
        const buf: string[] = [];
        for (const r of rows) {
          buf.push(
            csvRow(exportRowCells([r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10]]))
          );
        }
        controller.enqueue(enc.encode(buf.join("\n") + "\n"));
      } catch (e) {
        state = "done";
        try {
          await src.abort();
        } catch {
          // 连接已不可用时忽略
        }
        controller.error(e);
      }
    },
    async cancel() {
      if (state === "done") return;
      state = "done";
      await src.abort();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" },
  });
}
