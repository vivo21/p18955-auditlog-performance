// lib/csv.ts —— 导出 CSV 的格式口径（六分支逐字节一致：格式是题面契约）。
import type { Filters } from "./filters";

export const EXPORT_HEADER =
  "id,created_at,tenant_id,actor_id,actor_name,action,action_label,resource_type,target,metadata,ip";

/**
 * 范围注释行（导出第一行）：
 * `# auditlog-export tenant_id=<id> from=<from|*> to=<to|*> action=<action|*> actor=<actor_id|*> q=<q|*>`
 */
export function exportComment(f: Filters): string {
  return (
    `# auditlog-export tenant_id=${f.tenantId}` +
    ` from=${f.from ?? "*"}` +
    ` to=${f.to ?? "*"}` +
    ` action=${f.action ?? "*"}` +
    ` actor=${f.actorId ?? "*"}` +
    ` q=${f.q ?? "*"}`
  );
}

/** 最小引号：仅当字段含逗号、双引号、换行时用双引号包裹，内部双引号翻倍。 */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(",");
}

export type ExportRow = [
  number | string, // id
  Date | string, // created_at
  number, // tenant_id
  number, // actor_id
  string, // actor_name
  string, // action
  string, // action_label
  string, // resource_type
  string, // target
  string, // metadata
  string, // ip
];

export function exportRowCells(r: ExportRow): unknown[] {
  const created = r[1] instanceof Date ? r[1].toISOString() : new Date(String(r[1])).toISOString();
  return [r[0], created, r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10]];
}
