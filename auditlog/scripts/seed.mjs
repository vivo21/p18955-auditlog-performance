// 合成数据灌入：SEED=20261227，6 租户 / 400 操作人 / 24 动作 / 12 资源类型 / 120 万行审计日志（180 天）。
// 全部公式化生成（无随机库），两次运行逐行一致；口径（见 TASK.md §3.1）：
// - 租户按 id 分段：1..500000→1，..750000→2，..950000→3，..1050000→4，..1130000→5，..1200000→6；
// - 时间：锚点行 id 1..200 固定 2026-12-20T00:00:00Z（同时间戳并列靠 id 决胜）；
//   id 201..210 固定 2026-11-02T00:00:00Z、211..220 固定 2026-11-01T23:59:59Z、
//   221..230 固定 2026-11-01T00:00:00Z（时间边界与 q=edge-probe 用例锚点）；
// - 其余行落在 2026-06-24 起 180 个 UTC 日上（秒级粒度）；租户 6 逢 day%17==0 顺延一天（制造空日）；
// - 租户 1 含 50 万行，租户 6 含 7 万行（导出/分页判分的大、小样本）。
// 用法：node auditlog/scripts/seed.mjs
import pg from "pg";
import { from as copyFrom } from "pg-copy-streams";

const { Client } = pg;

const SEED = 20261227;
const TOTAL = 1200000;
const DAYS = 180;
const BASE_MS = Date.UTC(2026, 5, 24); // 2026-06-24T00:00:00Z = day 0

const HOST = process.env.PGHOST || "127.0.0.1";
const PORT = Number(process.env.PGPORT || 5433);
const USER = process.env.PGUSER || "postgres";
const PASSWORD = process.env.PGPASSWORD || "clawhunt123";
const DB = process.env.PGDATABASE || "auditlog";

// ---------- 确定性原语 ----------
function h32(i) {
  // 32 位混合（xorshift 乘法），同一 id 恒定
  let x = (i ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 2246822519) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 3266489917) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}
function mix(g, salt) {
  return h32((Math.imul(g, 2654435761) ^ salt) >>> 0);
}

// ---------- 维度数据 ----------
const TENANTS = [
  [1, "北辰物流", "beichen", "team"],
  [2, "云杉科技", "yunshan", "team"],
  [3, "海岳建设", "haiyue", "enterprise"],
  [4, "青禾生物", "qinghe", "enterprise"],
  [5, "同辉能源", "tonghui", "enterprise"],
  [6, "明远传媒", "mingyuan", "free"],
];
const TENANT_CUM = [500000, 750000, 950000, 1050000, 1130000, 1200000];
const ACTOR_START = { 1: 1, 2: 121, 3: 201, 4: 271, 5: 321, 6: 366 };
const ACTOR_COUNT = { 1: 120, 2: 80, 3: 70, 4: 50, 5: 45, 6: 35 };

const SURNAMES = "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎".split("");
const GIVENS = "伟芳娜敏静丽强磊军洋勇艳杰娟涛明超秀霞平刚桂英华建国文博思远雨桐子涵欣怡浩然梓轩诗涵家豪".split("");
const ROLES = ["管理员", "审计员", "开发者", "只读成员"];

// 24 个动作：code / 中文标签 / 分类 / 权重（合计 100）
const ACTIONS = [
  ["view_report", "查看报表", "report", 18],
  ["login", "登录认证", "session", 14],
  ["download_file", "下载文件", "file", 11],
  ["export_report", "导出报表", "report", 9],
  ["update_profile", "修改资料", "user", 7],
  ["view_user", "查看成员", "user", 6],
  ["create_project", "创建项目", "project", 5],
  ["update_settings", "修改设置", "setting", 4],
  ["invite_member", "邀请成员", "invitation", 3],
  ["change_role", "变更角色", "role", 3],
  ["share_link", "分享链接", "link", 3],
  ["upload_file", "上传文件", "file", 3],
  ["revoke_share", "撤销分享", "link", 2],
  ["create_api_key", "创建密钥", "api_key", 2],
  ["revoke_api_key", "吊销密钥", "api_key", 1],
  ["enable_mfa", "开启多因素", "setting", 1],
  ["disable_mfa", "关闭多因素", "setting", 1],
  ["add_payment_method", "添加支付方式", "billing", 1],
  ["remove_payment_method", "移除支付方式", "billing", 1],
  ["approve_request", "通过申请", "request", 1],
  ["reject_request", "驳回申请", "request", 1],
  ["archive_project", "归档项目", "project", 1],
  ["update_billing", "修改账单", "billing", 1],
  ["delete_user", "删除成员", "user", 1],
];
const ACTION_CODES = ACTIONS.map((a) => a[0]);
const ACTION_CUM = [];
{
  let acc = 0;
  for (const [, , , w] of ACTIONS) {
    acc += w;
    ACTION_CUM.push(acc);
  }
}
if (ACTION_CUM[ACTION_CUM.length - 1] !== 100) throw new Error("动作权重合计必须为 100");

const RESOURCE_TYPES = [
  "session", "user", "project", "report", "file", "link",
  "billing", "api_key", "setting", "role", "invitation", "request",
];
const REASONS = [
  "refund", "chargeback", "audit", "approval", "cleanup", "policy",
  "access", "export", "retention", "review", "escalation", "dispute",
];

function tenantOf(g) {
  for (let i = 0; i < TENANT_CUM.length; i++) if (g <= TENANT_CUM[i]) return i + 1;
  return 6;
}

function buildActors() {
  const rows = [];
  for (const [tid, name, slug] of TENANTS) {
    const start = ACTOR_START[tid];
    const count = ACTOR_COUNT[tid];
    for (let k = 0; k < count; k++) {
      const id = start + k;
      const a = h32(id * 31 + 7);
      const nm = SURNAMES[a % 40] + GIVENS[(a >>> 8) % 40] + GIVENS[(a >>> 16) % 40];
      rows.push([id, tid, nm, `actor${id}@${slug}.example`, ROLES[id % 4]]);
    }
  }
  return rows;
}

// ---------- 单行生成 ----------
const pad = (n, w) => String(n).padStart(w, "0");

function rowOf(g) {
  const tenant = tenantOf(g);
  const actorId = ACTOR_START[tenant] + (mix(g, 0x1a2b) % ACTOR_COUNT[tenant]);
  const ar = mix(g, 0x2c3d) % 100;
  let ai = 0;
  while (ai < ACTION_CUM.length - 1 && ar >= ACTION_CUM[ai]) ai++;
  const action = ACTION_CODES[ai];
  const resourceType = RESOURCE_TYPES[mix(g, 0x3e4f) % RESOURCE_TYPES.length];
  const target = `${resourceType}:${1000 + (mix(g, 0x4a5b) % 9000)}`;
  let metadata;
  if (g >= 201 && g <= 230) {
    metadata = '{"ticket":"t-edge","reason":"boundary","ref":"edge-probe"}';
  } else {
    const ticket = 1000 + (mix(g, 0x5c6d) % 9000);
    const reason = REASONS[mix(g, 0x6e7f) % REASONS.length];
    const ref = "rf-" + pad(1 + (mix(g, 0x7a8b) % 500), 4);
    metadata = `{"ticket":"t-${ticket}","reason":"${reason}","ref":"${ref}"}`;
  }
  const ip = `10.${mix(g, 0x8c9d) % 250}.${mix(g, 0x9eaf) % 250}.${1 + (mix(g, 0xa0b1) % 254)}`;

  let ms;
  if (g <= 200) ms = Date.UTC(2026, 11, 20, 0, 0, 0);
  else if (g <= 210) ms = Date.UTC(2026, 10, 2, 0, 0, 0);
  else if (g <= 220) ms = Date.UTC(2026, 10, 1, 23, 59, 59);
  else if (g <= 230) ms = Date.UTC(2026, 10, 1, 0, 0, 0);
  else {
    let day = mix(g, 0xb1c2) % DAYS;
    if (tenant === 6 && day % 17 === 0) day += 1;
    const sec = mix(g, 0xc3d4) % 86400;
    ms = BASE_MS + (day * 86400 + sec) * 1000;
  }
  return [g, tenant, new Date(ms).toISOString(), actorId, action, resourceType, target, metadata, ip];
}


async function insertRows(client, table, cols, rows) {
  const params = [];
  const tuples = rows
    .map((r) => "(" + r.map((v) => { params.push(v); return "$" + params.length; }).join(",") + ")")
    .join(",");
  await client.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES ${tuples}`, params);
}

async function copyAuditLogs(client) {
  // COPY FROM STDIN 文本格式：字段制表符分隔、换行分段；数据无制表符/换行/反斜杠，直接写原文。
  const stream = client.query(
    copyFrom("COPY audit_logs (id, tenant_id, created_at, actor_id, action, resource_type, target, metadata, ip) FROM STDIN")
  );
  const finished = new Promise((resolve, reject) => {
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
  let chunk = [];
  for (let g = 1; g <= TOTAL; g++) {
    chunk.push(rowOf(g).join("\t"));
    if (chunk.length === 5000) {
      if (!stream.write(chunk.join("\n") + "\n")) {
        await new Promise((r) => stream.once("drain", r));
      }
      chunk = [];
    }
  }
  if (chunk.length) stream.write(chunk.join("\n") + "\n");
  stream.end();
  await finished;
}

async function main() {
  const t0 = Date.now();
  const client = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: DB });
  await client.connect();
  await client.query("TRUNCATE audit_logs, actors, actions, tenants RESTART IDENTITY");

  await insertRows(client, "tenants", ["id", "name", "slug", "plan"], TENANTS);
  await insertRows(client, "actors", ["id", "tenant_id", "name", "email", "role"], buildActors());
  await insertRows(
    client,
    "actions",
    ["code", "label", "category", "sort_no"],
    ACTIONS.map((a, i) => [a[0], a[1], a[2], i + 1])
  );

  await copyAuditLogs(client);
  await client.query("SELECT setval(pg_get_serial_sequence('audit_logs','id'), $1, true)", [TOTAL]);

  await client.query("ANALYZE tenants");
  await client.query("ANALYZE actors");
  await client.query("ANALYZE actions");
  await client.query("ANALYZE audit_logs");

  const summary = await client.query(
    "SELECT tenant_id, count(*)::int AS cnt, min(created_at) AS min_ts, max(created_at) AS max_ts FROM audit_logs GROUP BY tenant_id ORDER BY tenant_id"
  );
  const anchor = await client.query(
    "SELECT count(*)::int AS cnt FROM audit_logs WHERE created_at = '2026-12-20T00:00:00Z'"
  );
  const edge = await client.query(
    "SELECT count(*)::int AS cnt FROM audit_logs WHERE metadata LIKE '%edge-probe%'"
  );
  const fp = await client.query(
    `SELECT md5(string_agg(
        id::text || '|' || tenant_id || '|' ||
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '|' ||
        actor_id || '|' || action || '|' || resource_type || '|' || target || '|' || metadata || '|' || ip,
        E'\n' ORDER BY id)) AS fp
       FROM audit_logs`
  );
  await client.end();
  console.log(
    JSON.stringify({
      seed: SEED,
      audit_logs: TOTAL,
      by_tenant: Object.fromEntries(
        summary.rows.map((r) => [String(r.tenant_id), { count: r.cnt, min: r.min_ts, max: r.max_ts }])
      ),
      actors: 400,
      actions: ACTIONS.length,
      tenants: TENANTS.length,
      anchor_tie_2026_12_20: anchor.rows[0].cnt,
      edge_rows: edge.rows[0].cnt,
      fingerprint: fp.rows[0].fp,
      elapsed_ms: Date.now() - t0,
    })
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
