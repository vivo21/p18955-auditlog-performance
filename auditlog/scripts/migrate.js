// 建库 + 顺序执行 migrations/*.sql（幂等：CREATE TABLE/INDEX IF NOT EXISTS）。
// 用法：node auditlog/scripts/migrate.js
// 连接参数默认 127.0.0.1:5433 postgres/clawhunt123 auditlog，可用 PG* 环境变量覆盖。
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const HOST = process.env.PGHOST || "127.0.0.1";
const PORT = Number(process.env.PGPORT || 5433);
const USER = process.env.PGUSER || "postgres";
const PASSWORD = process.env.PGPASSWORD || "clawhunt123";
const DB = process.env.PGDATABASE || "auditlog";

async function ensureDatabase() {
  const admin = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: "postgres" });
  await admin.connect();
  // 库名来自固定默认值或调用方环境变量，标识符直接拼接前先做白名单校验
  if (!/^[a-z_][a-z0-9_]*$/.test(DB)) throw new Error("非法库名：" + DB);
  const r = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [DB]);
  if (r.rowCount === 0) await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
}

async function main() {
  await ensureDatabase();
  const client = new Client({ host: HOST, port: PORT, user: USER, password: PASSWORD, database: DB });
  await client.connect();
  const dir = path.join(__dirname, "..", "..", "migrations");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const f of files) {
    const sql = fs.readFileSync(path.join(dir, f), "utf8");
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("COMMIT");
      console.log("applied", f);
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    }
  }
  await client.end();
  console.log("migrate done:", files.join(", "));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
