// 等价性抓取：对运行中的服务抓同一组输出（30 天按日统计 + tenant 1 连翻 50 页列表），
// 规范化（键序排序）后算 sha256 落盘，用于比对 solution-ref 与 alt-ref 的对外结果是否逐字节一致。
// 用法：node evidence/tools/equiv_capture.mjs <输出 json 路径>
import crypto from "node:crypto";
import fs from "node:fs";

const BASE = process.env.AUDITLOG_BASE || "http://127.0.0.1:8216";
const outPath = process.argv[2];
if (!outPath) {
  console.error("用法：node evidence/tools/equiv_capture.mjs <输出 json 路径>");
  process.exit(2);
}

async function getJson(p) {
  // 逐请求 connection: close，避免 keep-alive 半关连接造成的偶发 ECONNRESET
  const r = await fetch(BASE + p, { headers: { connection: "close" } });
  if (!r.ok) throw new Error(`${p} -> ${r.status}`);
  return r.json();
}

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canon(v[k]);
    return o;
  }
  return v;
}

const daily30 = await getJson("/api/stats/daily?tenant_id=1&from=2026-11-01&to=2026-11-30");

const pages = [];
let cursor = null;
for (let p = 1; p <= 50; p++) {
  const q =
    p === 1
      ? "/api/audit?tenant_id=1&page_size=25"
      : `/api/audit?tenant_id=1&page_size=25&cursor=${encodeURIComponent(cursor)}`;
  const b = await getJson(q);
  pages.push({ total: b.total, page: b.page, page_size: b.page_size, items: b.items });
  cursor = b.next_cursor;
  if (!cursor && p < 50) throw new Error(`第 ${p} 页 next_cursor 为空，未到 50 页`);
}

const payload = { daily30, pages50: pages };
const canonStr = JSON.stringify(canon(payload));
const sha256 = crypto.createHash("sha256").update(canonStr).digest("hex");

const summary = {
  sha256,
  bytes: Buffer.byteLength(canonStr),
  daily30: {
    days: daily30.days.length,
    sum: daily30.days.reduce((a, d) => a + d.count, 0),
    from: daily30.from,
    to: daily30.to,
  },
  pages50: {
    pages: pages.length,
    rows: pages.reduce((a, pg) => a + pg.items.length, 0),
    distinct_ids: new Set(pages.flatMap((pg) => pg.items.map((it) => it.id))).size,
    first_item: pages[0].items[0],
    last_item: pages[49].items[pages[49].items.length - 1],
  },
};
fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n");
console.log(sha256, "bytes=" + summary.bytes, "rows=" + summary.pages50.rows);
