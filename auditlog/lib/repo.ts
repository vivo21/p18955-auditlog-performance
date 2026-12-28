// lib/repo.ts —— 审计日志数据访问层（初始实现：功能可跑，性能与边界有缺陷）。
// 初始缺陷（见 TASK.md §2）：
//   1) 列表每页 25 行逐行回表查操作人名与动作标签（N+1），并且同一筛选重复 count 两次；
//   2) 列表只支持 OFFSET 深翻页，不接受游标；
//   3) 按日统计对每一天各发一条 count（30 天 = 30 条 SQL），概览按动作逐个计数；
//   4) 导出把整个结果集读进内存拼成 CSV 一次性返回；
//   5) 时间上界写成 created_at <= to（当日零点），带 to 的筛选少算整天数据。
import { diagState, query, sampleHeapDelta } from "./db";
import { csvRow, EXPORT_HEADER, exportComment, exportRowCells } from "./csv";
import type { Filters } from "./filters";
import { dayString, parseDay } from "./filters";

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
    values.push(new Date(f.from + "T00:00:00.000Z"));
    parts.push(`l.created_at >= $${values.length}`);
  }
  if (f.to) {
    values.push(new Date(f.to + "T00:00:00.000Z"));
    parts.push(`l.created_at <= $${values.length}`);
  }
  if (f.q) {
    values.push("%" + escapeLike(f.q) + "%");
    parts.push(`l.metadata ILIKE $${values.length} ESCAPE '\\'`);
  }
  return { where: parts.join(" AND "), values };
}

export async function listAudit(
  f: Filters,
  page: number,
  pageSize: number,
  _cursor: string | null
): Promise<ListOutcome> {
  const { where, values } = buildWhere(f);
  const total = (
    await query<{ total: number }>(`SELECT count(*)::int AS total FROM audit_logs l WHERE ${where}`, values)
  ).rows[0].total;
  // 初始实现：分页前再统计一次（重复的全表计数）
  await query<{ total: number }>(`SELECT count(*)::int AS total FROM audit_logs l WHERE ${where}`, values);

  const offset = (page - 1) * pageSize;
  const rows = (
    await query(
      `SELECT l.* FROM audit_logs l WHERE ${where} ORDER BY l.created_at DESC, l.id DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, pageSize, offset]
    )
  ).rows as Array<Record<string, any>>;

  const items: AuditItem[] = [];
  for (const r of rows) {
    const actor = (await query("SELECT name FROM actors WHERE id = $1", [r.actor_id])).rows[0] as
      | { name: string }
      | undefined;
    const act = (await query("SELECT label FROM actions WHERE code = $1", [r.action])).rows[0] as
      | { label: string }
      | undefined;
    items.push({
      id: Number(r.id),
      tenant_id: Number(r.tenant_id),
      created_at: new Date(r.created_at).toISOString(),
      actor_id: Number(r.actor_id),
      actor_name: actor?.name ?? "",
      action: String(r.action),
      action_label: act?.label ?? "",
      resource_type: String(r.resource_type),
      target: String(r.target),
      metadata: String(r.metadata),
      ip: String(r.ip),
    });
  }
  return { ok: true, body: { items, total, page, page_size: pageSize, next_cursor: null } };
}

export async function overviewStats(f: Filters): Promise<OverviewBody> {
  const { where, values } = buildWhere(f);
  const total = (
    await query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs l WHERE ${where}`, values)
  ).rows[0].n;
  const codes = (await query<{ code: string }>("SELECT code FROM actions ORDER BY sort_no")).rows;
  let activeActions = 0;
  for (const c of codes) {
    const n = (
      await query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs l WHERE ${where} AND l.action = $${values.length + 1}`, [...values, c.code])
    ).rows[0].n;
    if (n > 0) activeActions++;
  }
  const actors = (
    await query<{ n: number }>(`SELECT count(DISTINCT l.actor_id)::int AS n FROM audit_logs l WHERE ${where}`, values)
  ).rows[0].n;
  return { total, actors, actions: activeActions };
}

export async function dailyStats(tenantId: number, from: string, to: string): Promise<DailyBody> {
  const fromMs = parseDay(from) as number;
  const toMs = parseDay(to) as number;
  const days: { day: string; count: number }[] = [];
  for (let ms = fromMs; ms <= toMs; ms += 86400000) {
    const next = ms + 86400000;
    const n = (
      await query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_logs l WHERE l.tenant_id = $1 AND l.created_at >= $2 AND l.created_at < $3`,
        [tenantId, new Date(ms), new Date(next)]
      )
    ).rows[0].n;
    days.push({ day: dayString(ms), count: n });
  }
  return { days, from, to };
}

export async function actionStats(f: Filters): Promise<{ items: ActionCountItem[] }> {
  const { where, values } = buildWhere(f);
  const acts = (await query<{ code: string; label: string }>("SELECT code, label FROM actions ORDER BY sort_no")).rows;
  const items: ActionCountItem[] = [];
  for (const a of acts) {
    const n = (
      await query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs l WHERE ${where} AND l.action = $${values.length + 1}`, [...values, a.code])
    ).rows[0].n;
    items.push({ action: a.code, label: a.label, count: n });
  }
  items.sort((a, b) => b.count - a.count || (a.action < b.action ? -1 : a.action > b.action ? 1 : 0));
  return { items };
}

const EXPORT_SQL = `SELECT l.id, l.created_at, l.tenant_id, l.actor_id, ac.name AS actor_name, l.action, act.label AS action_label,
       l.resource_type, l.target, l.metadata, l.ip
  FROM audit_logs l
  JOIN actors ac ON ac.id = l.actor_id
  JOIN actions act ON act.code = l.action`;

export async function exportCsv(f: Filters): Promise<Response> {
  const startHeap = process.memoryUsage().heapUsed;
  const { where, values } = buildWhere(f);
  const rows = (
    await query(`${EXPORT_SQL} WHERE ${where} ORDER BY l.created_at DESC, l.id DESC`, values)
  ).rows as Array<Record<string, any>>;
  const lines = rows.map((r) =>
    csvRow(
      exportRowCells([
        r.id,
        r.created_at,
        r.tenant_id,
        r.actor_id,
        r.actor_name,
        r.action,
        r.action_label,
        r.resource_type,
        r.target,
        r.metadata,
        r.ip,
      ])
    )
  );
  const text =
    exportComment(f) + "\n" + EXPORT_HEADER + "\n" + (lines.length ? lines.join("\n") + "\n" : "");
  diagState.exportHeapDelta = sampleHeapDelta(startHeap);
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store" },
  });
}
