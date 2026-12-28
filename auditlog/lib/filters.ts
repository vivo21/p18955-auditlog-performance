// lib/filters.ts —— 查询参数解析与校验（六分支逐字节一致：参数契约是题面的一部分）。
// 解析失败时返回 { status, code, message }，由路由转成 { error: { code, message } }。
export interface Filters {
  tenantId: number;
  action: string | null;
  actorId: number | null;
  from: string | null;
  to: string | null;
  q: string | null;
}

export interface Err {
  ok: false;
  status: number;
  code: string;
  message: string;
}

export const TENANT_IDS = [1, 2, 3, 4, 5, 6];

// 24 个动作 code（与 migrations/seed 的 actions 表一致；校验用常量，避免每个请求多查一次字典）
export const ACTION_CODES = [
  "view_report", "login", "download_file", "export_report", "update_profile", "view_user",
  "create_project", "update_settings", "invite_member", "change_role", "share_link", "upload_file",
  "revoke_share", "create_api_key", "revoke_api_key", "enable_mfa", "disable_mfa",
  "add_payment_method", "remove_payment_method", "approve_request", "reject_request",
  "archive_project", "update_billing", "delete_user",
] as const;
const ACTION_SET = new Set<string>(ACTION_CODES);

export const ACTOR_MIN = 1;
export const ACTOR_MAX = 400;
export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_DAILY_TO = "2026-12-20";
export const DEFAULT_DAILY_DAYS = 30;
export const MAX_DAILY_DAYS = 200;

export function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 合法 YYYY-MM-DD 且是真实日历日（2026-02-31 之类拒绝）。 */
export function parseDay(s: string): number | null {
  if (!DATE_RE.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number);
  const ms = Date.UTC(y, m - 1, d);
  if (Number.isNaN(ms)) return null;
  if (new Date(ms).toISOString().slice(0, 10) !== s) return null;
  return ms;
}

export function dayString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export interface ParsedFilters {
  ok: true;
  value: Filters;
}

function parseCommon(sp: URLSearchParams): ParsedFilters | Err {
  const rawTenant = sp.get("tenant_id") ?? "";
  if (!/^\d+$/.test(rawTenant) || !TENANT_IDS.includes(Number(rawTenant))) {
    return { ok: false, status: 422, code: "invalid_tenant", message: "tenant_id 必须是 1-6 的整数" };
  }
  const tenantId = Number(rawTenant);

  let action: string | null = null;
  const rawAction = sp.get("action");
  if (rawAction !== null && rawAction !== "") {
    if (!ACTION_SET.has(rawAction)) {
      return { ok: false, status: 422, code: "invalid_action", message: "未知的动作：" + rawAction };
    }
    action = rawAction;
  }

  let actorId: number | null = null;
  const rawActor = sp.get("actor_id");
  if (rawActor !== null && rawActor !== "") {
    if (!/^\d+$/.test(rawActor) || Number(rawActor) < ACTOR_MIN || Number(rawActor) > ACTOR_MAX) {
      return { ok: false, status: 422, code: "invalid_actor", message: "actor_id 必须是 1-400 的整数" };
    }
    actorId = Number(rawActor);
  }

  let from: string | null = null;
  let to: string | null = null;
  const rawFrom = sp.get("from");
  if (rawFrom !== null && rawFrom !== "") {
    if (parseDay(rawFrom) === null) {
      return { ok: false, status: 422, code: "invalid_date_range", message: "from 必须是 YYYY-MM-DD" };
    }
    from = rawFrom;
  }
  const rawTo = sp.get("to");
  if (rawTo !== null && rawTo !== "") {
    if (parseDay(rawTo) === null) {
      return { ok: false, status: 422, code: "invalid_date_range", message: "to 必须是 YYYY-MM-DD" };
    }
    to = rawTo;
  }
  if (from && to && from > to) {
    return { ok: false, status: 422, code: "invalid_date_range", message: "from 不能晚于 to" };
  }

  let q: string | null = null;
  const rawQ = sp.get("q");
  if (rawQ !== null && rawQ.trim() !== "") q = rawQ.trim();

  return { ok: true, value: { tenantId, action, actorId, from, to, q } };
}

export function parseFilters(sp: URLSearchParams): ParsedFilters | Err {
  return parseCommon(sp);
}

export interface ParsedList {
  ok: true;
  value: { filters: Filters; page: number; pageSize: number; cursor: string | null };
}

export function parseListParams(sp: URLSearchParams): ParsedList | Err {
  const base = parseCommon(sp);
  if (!base.ok) return base;

  let page = 1;
  const rawPage = sp.get("page");
  if (rawPage !== null && rawPage !== "") {
    if (!/^\d+$/.test(rawPage) || Number(rawPage) < 1) {
      return { ok: false, status: 422, code: "invalid_page", message: "page 必须是正整数" };
    }
    page = Number(rawPage);
  }

  let pageSize = DEFAULT_PAGE_SIZE;
  const rawSize = sp.get("page_size");
  if (rawSize !== null && rawSize !== "") {
    if (!/^\d+$/.test(rawSize) || Number(rawSize) < 1 || Number(rawSize) > MAX_PAGE_SIZE) {
      return { ok: false, status: 422, code: "invalid_page_size", message: "page_size 必须在 1-100 之间" };
    }
    pageSize = Number(rawSize);
  }

  let cursor: string | null = null;
  const rawCursor = sp.get("cursor");
  if (rawCursor !== null && rawCursor !== "") cursor = rawCursor;

  return { ok: true, value: { filters: base.value, page, pageSize, cursor } };
}

export interface ParsedDaily {
  ok: true;
  value: { tenantId: number; from: string; to: string };
}

/** 按日统计只接受 tenant_id / from / to；from 缺省为 to 往前 29 天。 */
export function parseDailyParams(sp: URLSearchParams): ParsedDaily | Err {
  const rawTenant = sp.get("tenant_id") ?? "";
  if (!/^\d+$/.test(rawTenant) || !TENANT_IDS.includes(Number(rawTenant))) {
    return { ok: false, status: 422, code: "invalid_tenant", message: "tenant_id 必须是 1-6 的整数" };
  }
  const tenantId = Number(rawTenant);

  let to = DEFAULT_DAILY_TO;
  const rawTo = sp.get("to");
  if (rawTo !== null && rawTo !== "") {
    if (parseDay(rawTo) === null) {
      return { ok: false, status: 422, code: "invalid_date_range", message: "to 必须是 YYYY-MM-DD" };
    }
    to = rawTo;
  }
  let from: string;
  const rawFrom = sp.get("from");
  if (rawFrom !== null && rawFrom !== "") {
    if (parseDay(rawFrom) === null) {
      return { ok: false, status: 422, code: "invalid_date_range", message: "from 必须是 YYYY-MM-DD" };
    }
    from = rawFrom;
  } else {
    from = dayString((parseDay(to) as number) - (DEFAULT_DAILY_DAYS - 1) * 86400000);
  }
  if (from > to) {
    return { ok: false, status: 422, code: "invalid_date_range", message: "from 不能晚于 to" };
  }
  const span = Math.round(((parseDay(to) as number) - (parseDay(from) as number)) / 86400000) + 1;
  if (span > MAX_DAILY_DAYS) {
    return { ok: false, status: 422, code: "invalid_date_range", message: "按日统计跨度最多 200 天" };
  }
  return { ok: true, value: { tenantId, from, to } };
}

/** 筛选指纹：游标绑定筛选条件，换筛选带旧游标必须被拒绝。 */
export function filterFingerprint(f: Filters): string {
  return [f.tenantId, f.action ?? "", f.actorId ?? "", f.from ?? "", f.to ?? "", f.q ?? ""].join("|");
}
