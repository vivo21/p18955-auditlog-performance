// lib/db.ts —— 连接池、SQL 观测层与诊断回读（六分支逐字节一致，做题时不得改动计数口径）。
// 判分依据：所有业务 SQL 必须经 query() / openStream() 执行；
// 观测层把「一次请求内发出的 SQL 语句」记录进 AsyncLocalStorage，请求结束后写入环形缓冲，
// GET /api/diag/last-sql 可回读最近一次非诊断请求。openStream 按 1 条主查语句计（不按批次计数）。
import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import Cursor from "pg-cursor";

export interface StmtRec {
  text: string;
  values: unknown[];
  ms: number;
  rowCount: number | null;
  kind: "query" | "stream";
}

export interface Trace {
  method: string;
  path: string;
  query: Record<string, string>;
  status: number;
  ms: number;
  statements: StmtRec[];
}

const als = new AsyncLocalStorage<Trace>();
const RECENT: Trace[] = [];
const RECENT_MAX = 24;

// 导出路由自报的驻留内存增量：导出路由在处理开始与写完响应体前各采一次
// process.memoryUsage().heapUsed，把差值写进这里；GET /api/diag/mem 以
// exportHeapDelta 字段暴露。采样点放在响应体写完之后、流关闭之前：整表读入的
// 实现此时结果集仍被局部变量引用，流式实现只余当前批次。
export const diagState = { exportHeapDelta: null as number | null };

export const pool = new pg.Pool({
  host: process.env.PGHOST || "127.0.0.1",
  port: Number(process.env.PGPORT || 5433),
  user: process.env.PGUSER || "postgres",
  password: process.env.PGPASSWORD || "clawhunt123",
  database: process.env.PGDATABASE || "auditlog",
  max: 10,
  idleTimeoutMillis: 30000,
});

function round(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function jsonValues(values: unknown[]): unknown[] {
  return values.map((v) => (v instanceof Date ? v.toISOString() : v));
}

export function currentTrace(): Trace | undefined {
  return als.getStore();
}

export function lastTrace(): Trace | null {
  return RECENT.length ? RECENT[RECENT.length - 1] : null;
}

function pushRecent(trace: Trace): void {
  RECENT.push(trace);
  if (RECENT.length > RECENT_MAX) RECENT.shift();
}

/** 路由入口包装：为本次请求建立语句记录并登记到环形缓冲（诊断路由不登记）。 */
export async function withTrace(
  req: Request,
  fn: (trace: Trace) => Promise<Response>
): Promise<Response> {
  const url = new URL(req.url);
  const trace: Trace = {
    method: req.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams.entries()),
    status: 200,
    ms: 0,
    statements: [],
  };
  const t0 = performance.now();
  let res: Response;
  try {
    res = await als.run(trace, () => fn(trace));
  } catch (e) {
    trace.status = 500;
    trace.ms = round(performance.now() - t0);
    if (!trace.path.startsWith("/api/diag")) pushRecent(trace);
    throw e;
  }
  trace.status = res.status;
  trace.ms = round(performance.now() - t0);
  if (!trace.path.startsWith("/api/diag")) pushRecent(trace);
  return res;
}

export async function query<T extends pg.QueryResultRow = any>(
  text: string,
  values: unknown[] = []
): Promise<pg.QueryResult<T>> {
  const t0 = performance.now();
  const trace = als.getStore();
  try {
    const res = await pool.query<T>(text, values as any[]);
    trace?.statements.push({
      text,
      values: jsonValues(values),
      ms: round(performance.now() - t0),
      rowCount: res.rowCount,
      kind: "query",
    });
    return res;
  } catch (e) {
    trace?.statements.push({
      text,
      values: jsonValues(values),
      ms: round(performance.now() - t0),
      rowCount: null,
      kind: "query",
    });
    throw e;
  }
}

export interface RowStream {
  /** 读取下一批；返回数组（rowMode=array，列序与 SELECT 一致），读尽返回空数组。 */
  read(n: number): Promise<any[][]>;
  /** 关闭游标并归还连接，返回总行数。 */
  close(): Promise<number>;
  /** 异常中断：销毁连接，避免脏连接回到池里。 */
  abort(): Promise<void>;
}

/**
 * 打开游标流（pg-cursor，rowMode=array）。语句在打开时即登记 1 条（kind=stream），
 * read() 只累加行数——批次多少不影响语句计数。
 */
export async function openStream(
  sql: string,
  values: unknown[] = [],
  trace?: Trace
): Promise<RowStream> {
  const t: Trace | undefined = trace ?? als.getStore();
  const t0 = performance.now();
  const rec: StmtRec = {
    text: sql,
    values: jsonValues(values),
    ms: 0,
    rowCount: null,
    kind: "stream",
  };
  const client = await pool.connect();
  let cursor: Cursor;
  try {
    cursor = (client as unknown as { query(c: unknown): Cursor }).query(
      new Cursor(sql, values, { rowMode: "array" })
    );
  } catch (e) {
    client.release(true);
    throw e;
  }
  t?.statements.push(rec);
  let total = 0;
  let closed = false;
  return {
    async read(n: number): Promise<any[][]> {
      const rows = (await cursor.read(n)) as any[][];
      total += rows.length;
      rec.rowCount = total;
      return rows;
    },
    async close(): Promise<number> {
      if (closed) return total;
      closed = true;
      try {
        await cursor.close();
        rec.ms = round(performance.now() - t0);
      } finally {
        client.release();
      }
      return total;
    },
    async abort(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await cursor.close();
      } catch {
        // 游标关闭失败时直接销毁连接
      }
      client.release(true);
    },
  };
}

/**
 * 驻留堆增量采样：若进程以 --expose-gc 启动（判分环境 NODE_OPTIONS=--expose-gc），
 * 先触发两次 GC 再读 heapUsed，得到「仍然存活」的增量；未暴露 gc 时退回直接相减。
 */
export function sampleHeapDelta(startHeap: number): number {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === "function") {
    g();
    g();
  }
  return process.memoryUsage().heapUsed - startHeap;
}
