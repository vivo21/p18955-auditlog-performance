// 判分共享夹具：起服/停服、建库灌数、HTTP 客户端、诊断回读、独立 oracle 与执行计划工具。
// 期望值一律由 TASK.md 契约与「从库里全量读出的原始行」在 JS 侧独立推出，
// 不复用 auditlog/ 下的任何函数，也不信任接口自己返回的数字。
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import pg from "pg";

export const ROOT = process.cwd();
export const PORT = Number(process.env.AUDITLOG_PORT || 8216);
export const BASE = `http://127.0.0.1:${PORT}`;
export const DB_NAME = process.env.AUDITLOG_DB || "auditlog";
export const PG = { host: "127.0.0.1", port: 5433, user: "postgres", password: "clawhunt123" };

export function dbConn(): pg.Client {
  return new pg.Client({ ...PG, database: DB_NAME, application_name: "auditlog-verifier" });
}

export function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(700);
    s.on("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.on("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}

// ---------- 服务进程 ----------
export function startServer(logFile: string): ChildProcess {
  const sink = fs.createWriteStream(logFile, { flags: "w" });
  const child = spawn("npm", ["start", "--", "--port", String(PORT)], {
    cwd: ROOT,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: "1",
      // 判分环境暴露 gc：导出路由在采样驻留增量前可先触发 GC（未暴露时退回直接相减）。
      NODE_OPTIONS: "--expose-gc",
    },
  });
  child.stdout?.pipe(sink);
  child.stderr?.pipe(sink);
  return child;
}

export function stopServer(child: ChildProcess | null): void {
  if (!child || child.killed || !child.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    spawnSync("pkill", ["-P", String(child.pid)], { stdio: "ignore" });
    try {
      child.kill("SIGKILL");
    } catch {
      /* 已退出 */
    }
  }
}

export async function waitForHealth(ms = 45000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`, { headers: { connection: "close" } });
      if (r.ok) return;
    } catch {
      /* 还没起来 */
    }
    await new Promise((s) => setTimeout(s, 300));
  }
  throw new Error(`服务在 ${ms}ms 内没有就绪：${BASE}/api/health`);
}

// ---------- 建库 / 灌数 ----------
export function runScript(rel: string, args: string[] = []): string {
  const r = spawnSync(process.execPath, [path.join(ROOT, rel), ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      PGHOST: PG.host,
      PGPORT: String(PG.port),
      PGUSER: PG.user,
      PGPASSWORD: PG.password,
      PGDATABASE: DB_NAME,
    },
    encoding: "utf8",
    timeout: 240000,
  });
  if (r.status !== 0) {
    throw new Error(`${rel} 退出码 ${r.status}：${(r.stderr || r.stdout || "").trim().slice(-800)}`);
  }
  return (r.stdout ?? "").trim();
}

export async function resetDatabase(): Promise<void> {
  const admin = new pg.Client({ ...PG, database: "postgres", application_name: "auditlog-admin" });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.end();
  runScript("auditlog/scripts/migrate.js");
  runScript("auditlog/scripts/seed.mjs");
}

// ---------- HTTP 客户端 ----------
export interface HttpResp {
  status: number;
  body: any;
  text: string;
  headers: Record<string, string>;
}

export async function get(pathname: string): Promise<HttpResp> {
  // 逐请求 connection: close：Next 的 HTTP 服务空闲 5s 会半关闭连接，
  // 用例之间的空闲间隙复用旧连接会偶发 ECONNRESET 假红。
  const r = await fetch(`${BASE}${pathname}`, { headers: { connection: "close" } });
  const text = await r.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => {
    headers[k] = v;
  });
  return { status: r.status, body, text, headers };
}

export interface RawChunk {
  t: number;
  buf: Buffer;
}

export interface RawResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  chunks: RawChunk[];
  totalMs: number;
}

/** 原始 HTTP GET：记录每个数据块的到达时刻与内容（流式导出判分用）。 */
export function rawGet(pathname: string): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const req = http.get(
      { host: "127.0.0.1", port: PORT, path: pathname, agent: false, headers: { connection: "close" } },
      (res) => {
        const chunks: RawChunk[] = [];
        res.on("data", (c: Buffer) => chunks.push({ t: Date.now() - t0, buf: Buffer.from(c) }));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            chunks,
            totalMs: Date.now() - t0,
          })
        );
        res.on("error", reject);
      }
    );
    req.on("error", reject);
  });
}

// ---------- 诊断回读 ----------
export interface StmtRec {
  text: string;
  values: unknown[];
  ms: number;
  rowCount: number | null;
  kind: "query" | "stream";
}

export interface ReqRec {
  method: string;
  path: string;
  query: Record<string, string>;
  status: number;
  ms: number;
  statements: StmtRec[];
}

export async function lastSql(): Promise<ReqRec> {
  const r = await get("/api/diag/last-sql");
  if (r.status !== 200 || !r.body || !r.body.record) throw new Error("诊断接口 /api/diag/last-sql 无记录");
  return r.body.record as ReqRec;
}

// ---------- 独立 oracle ----------
export const HEADER =
  "id,created_at,tenant_id,actor_id,actor_name,action,action_label,resource_type,target,metadata,ip";

export interface OracleFilter {
  tenantId: number;
  action?: string | null;
  actorId?: number | null;
  from?: string | null;
  to?: string | null;
  q?: string | null;
}

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, "\\$&");
}

/** 独立 WHERE 构造（UTC 双闭日：created_at >= from 00:00Z 且 < (to+1d) 00:00Z）。 */
export function whereOf(f: OracleFilter): { sql: string; values: unknown[] } {
  const parts: string[] = ["l.tenant_id = $1"];
  const values: unknown[] = [f.tenantId];
  if (f.action) {
    values.push(f.action);
    parts.push(`l.action = $${values.length}`);
  }
  if (f.actorId !== undefined && f.actorId !== null) {
    values.push(f.actorId);
    parts.push(`l.actor_id = $${values.length}`);
  }
  if (f.from) {
    values.push(new Date(f.from + "T00:00:00.000Z"));
    parts.push(`l.created_at >= $${values.length}`);
  }
  if (f.to) {
    values.push(new Date(Date.parse(f.to + "T00:00:00.000Z") + 86400000));
    parts.push(`l.created_at < $${values.length}`);
  }
  if (f.q) {
    values.push("%" + escapeLike(f.q) + "%");
    parts.push(`l.metadata ILIKE $${values.length} ESCAPE '\\'`);
  }
  return { sql: parts.join(" AND "), values };
}

export function oracleComment(f: OracleFilter): string {
  return (
    `# auditlog-export tenant_id=${f.tenantId}` +
    ` from=${f.from ?? "*"}` +
    ` to=${f.to ?? "*"}` +
    ` action=${f.action ?? "*"}` +
    ` actor=${f.actorId ?? "*"}` +
    ` q=${f.q ?? "*"}`
  );
}

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  const s = String(v);
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function csvRow(cells: unknown[]): string {
  return cells.map(csvCell).join(",");
}

export function isoOf(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return new Date(String(v)).toISOString();
}

// ---------- 执行计划工具 ----------
export function planNodes(v: any, out: any[] = []): any[] {
  if (Array.isArray(v)) {
    for (const x of v) planNodes(x, out);
    return out;
  }
  if (v && typeof v === "object") {
    if (typeof v["Node Type"] === "string") {
      out.push(v);
      for (const key of ["Plans", "InitPlan", "SubPlan"]) if (v[key]) planNodes(v[key], out);
      return out;
    }
    for (const key of Object.keys(v)) if (v[key] && typeof v[key] === "object") planNodes(v[key], out);
  }
  return out;
}

export const auditNodes = (nodes: any[]): any[] => nodes.filter((n) => n["Relation Name"] === "audit_logs");
export const isSeq = (n: any): boolean => String(n["Node Type"]).includes("Seq Scan");
export const isSort = (n: any): boolean => String(n["Node Type"]).includes("Sort");

/** 列表主查语句：触及 audit_logs、带 LIMIT、且不是纯 count 语句。 */
export function rowsStmt(rec: ReqRec): StmtRec {
  const cands = rec.statements.filter(
    (s) =>
      /from\s+audit_logs\b/i.test(s.text) &&
      /\blimit\b/i.test(s.text) &&
      !/^\s*select\s+count\s*\(/i.test(s.text.trim())
  );
  if (cands.length === 0) throw new Error("未找到列表主查语句（需同时含 FROM audit_logs 与 LIMIT）");
  return cands[cands.length - 1];
}

export interface IndexMeta {
  name: string;
  am: string;
  columns: string[];
  def: string;
}

export async function indexesOf(client: pg.Client, table: string): Promise<IndexMeta[]> {
  const res = await client.query(
    `SELECT i.relname AS name, am.amname AS am, pg_get_indexdef(i.oid) AS def,
            ARRAY(
              SELECT a.attname::text
                FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
               WHERE k.ord <= ix.indnkeyatts
               ORDER BY k.ord
            ) AS columns
       FROM pg_index ix
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_am am ON am.oid = i.relam
      WHERE t.relname = $1
      ORDER BY i.relname`,
    [table]
  );
  return res.rows.map((r: any) => ({
    name: String(r.name),
    am: String(r.am),
    columns: (r.columns as string[]) ?? [],
    def: String(r.def),
  }));
}
