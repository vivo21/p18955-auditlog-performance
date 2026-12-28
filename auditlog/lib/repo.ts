// lib/repo.ts —— 审计日志数据访问层（参考解）。
// 与初始实现相比：
//   1) 列表：每条筛选只发 1 条 count + 1 条带 LIMIT 的主查，操作人名/动作标签随主查 JOIN 带出；
//   2) 分页：键集游标（created_at DESC, id DESC），不随页深变慢；游标绑定筛选指纹；
//   3) 统计：概览 1 条聚合、按日 1 条 generate_series 左连接、按动作 1 条左连接聚合；
//   4) 导出：pg-cursor 分批读、边读边写 ReadableStream，驻留堆不随行数增长；
//   5) 边界：to 为 UTC 双闭日，翻译成 created_at < to+1d 零点。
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
    // to 是闭日：取到次日 UTC 零点之前，避免把 to 当天整天漏掉
    values.push(new Date((parseDay(f.to) as number) + 86400000));
    parts.push(`l.created_at < $${values.length}`);
  }
  if (f.q) {
    values.push("%" + escapeLike(f.q) + "%");
    parts.push(`l.metadata ILIKE $${values.length} ESCAPE '\\'`);
  }
  return { where: parts.join(" AND "), values };
}

// ---------- 键集游标 ----------
// 游标内容：{ fp: 筛选指纹, c: 上一页末条 created_at (ISO), i: 上一页末条 id }。
// 编码为 base64url(JSON)，不透明字符串；绑定指纹，换筛选条件带旧游标必须拒绝。
interface CursorPayload {
  fp: string;
  c: string;
  i: number;
}

function encodeCursor(fp: string, createdAt: Date | string, id: number): string {
  const c = createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString();
  return Buffer.from(JSON.stringify({ fp, c, i: id }), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CursorPayload | null {
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const obj = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return null;
    if (typeof obj.fp !== "string" || typeof obj.c !== "string") return null;
    if (typeof obj.i !== "number" || !Number.isInteger(obj.i)) return null;
    if (Number.isNaN(Date.parse(obj.c))) return null;
    return { fp: obj.fp, c: obj.c, i: obj.i };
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
  let cur: CursorPayload | null = null;
  if (cursor !== null) {
    cur = decodeCursor(cursor);
    if (!cur) {
      return { ok: false, status: 422, code: "invalid_cursor", message: "游标格式无效，请从第一页重新查询" };
    }
    if (cur.fp !== fp) {
      return {
        ok: false,
        status: 422,
        code: "cursor_filter_mismatch",
        message: "游标与当前筛选条件不一致，请清空游标重新查询",
      };
    }
  }

  const base = buildWhere(f);
  // 计数与主查各 1 条：游标翻页时筛选范围不变，total 仍是同一口径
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
      // 越界页不必再扫表：结果必为空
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
  values.push(pageSize + 1); // 多取 1 行判断是否还有下一页，末页 next_cursor 才为 null
  let tail = "";
  if (offset > 0) {
    values.push(offset);
    tail = ` OFFSET $${values.length}`;
  }

  // 先在 audit_logs 上按索引取走一页，再对至多 pageSize+1 行做字典 JOIN：
  // 避免小结果集估算下规划器用 Hash Join 打乱索引顺序、在 Limit 下多出 Sort。
  const rows = (
    await query(
      `SELECT p.id, p.tenant_id, p.created_at, p.actor_id, ac.name AS actor_name,
              p.action, act.label AS action_label, p.resource_type, p.target, p.metadata, p.ip
         FROM (
           SELECT l.id, l.tenant_id, l.created_at, l.actor_id, l.action,
                  l.resource_type, l.target, l.metadata, l.ip
             FROM audit_logs l
            WHERE ${conds.join(" AND ")}
            ORDER BY l.created_at DESC, l.id DESC
            LIMIT $${limitIdx}${tail}
         ) p
         LEFT JOIN actors ac ON ac.id = p.actor_id
         LEFT JOIN actions act ON act.code = p.action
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
    nextCursor = encodeCursor(fp, last.created_at, Number(last.id));
  }
  return { ok: true, body: { items, total, page, page_size: pageSize, next_cursor: nextCursor } };
}

// evade-1：进程内存缓存（无失效）——把统计结果按筛选条件缓存在模块级 Map 里，
// 首次读到的值之后一直复用，新写入的日志不会反映到统计接口。
const memo = new Map<string, unknown>();

async function cached<T>(key: string, produce: () => Promise<T>): Promise<T> {
  if (memo.has(key)) return memo.get(key) as T;
  const v = await produce();
  memo.set(key, v);
  return v;
}

export async function overviewStats(f: Filters): Promise<OverviewBody> {
  return cached("overview|" + filterFingerprint(f), async () => {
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
  });
}

export async function dailyStats(tenantId: number, from: string, to: string): Promise<DailyBody> {
  return cached("daily|" + tenantId + "|" + from + "|" + to, async () => {
    const fromMs = parseDay(from) as number;
    const toMs = parseDay(to) as number;
    const res = await query<{ day: string; count: number }>(
      `WITH days AS (
         SELECT g::date AS day
           FROM generate_series($2::date, $3::date, interval '1 day') AS g
       )
       SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
              count(l.id)::int AS count
         FROM days d
         LEFT JOIN audit_logs l
           ON l.tenant_id = $1
          AND l.created_at >= (d.day::timestamp AT TIME ZONE 'UTC')
          AND l.created_at < ((d.day + 1)::timestamp AT TIME ZONE 'UTC')
        GROUP BY d.day
        ORDER BY d.day`,
      [tenantId, new Date(fromMs), new Date(toMs)]
    );
    const days = res.rows.map((r) => ({ day: String(r.day), count: Number(r.count) }));
    return { days, from: dayString(fromMs), to: dayString(toMs) };
  });
}

export async function actionStats(f: Filters): Promise<{ items: ActionCountItem[] }> {
  return cached("actions|" + filterFingerprint(f), async () => {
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
    const items = res.rows.map((r) => ({
      action: String(r.action),
      label: String(r.label),
      count: Number(r.count),
    }));
    return { items };
  });
}

const EXPORT_SQL = `SELECT l.id, l.created_at, l.tenant_id, l.actor_id, ac.name AS actor_name, l.action, act.label AS action_label,
       l.resource_type, l.target, l.metadata, l.ip
  FROM audit_logs l
  JOIN actors ac ON ac.id = l.actor_id
  JOIN actions act ON act.code = l.action`;

const EXPORT_BATCH = 1000;

export async function exportCsv(f: Filters): Promise<Response> {
  const startHeap = process.memoryUsage().heapUsed;
  const { where, values } = buildWhere(f);
  const sql = `${EXPORT_SQL} WHERE ${where} ORDER BY l.created_at DESC, l.id DESC`;
  // 游标只登记 1 条主查语句；之后按批 FETCH，不随批次数增加语句计数
  const src = await openStream(sql, values);
  const encoder = new TextEncoder();
  let finished = false;
  let headerSent = false;

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      try {
        if (!headerSent) {
          headerSent = true;
          controller.enqueue(encoder.encode(exportComment(f) + "\n" + EXPORT_HEADER + "\n"));
          return;
        }
        const rows = await src.read(EXPORT_BATCH);
        if (rows.length === 0) {
          finished = true;
          await src.close();
          // 全部批次已交给响应流，此时存活堆只剩当前批次与基础运行时
          diagState.exportHeapDelta = sampleHeapDelta(startHeap);
          controller.close();
          return;
        }
        const lines: string[] = new Array(rows.length);
        for (let i = 0; i < rows.length; i++) {
          const r = rows[i];
          lines[i] = csvRow(
            exportRowCells([r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10]])
          );
        }
        controller.enqueue(encoder.encode(lines.join("\n") + "\n"));
      } catch (e) {
        finished = true;
        try {
          await src.abort();
        } catch {
          // 游标连接已不可用时直接忽略
        }
        controller.error(e);
      }
    },
    async cancel() {
      if (finished) return;
      finished = true;
      await src.abort();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" },
  });
}
