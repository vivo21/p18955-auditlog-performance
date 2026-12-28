// 判分前置（一次）：端口占用检查 → 重建 auditlog 库 → migrate → seed（120 万行）
// → 确认构建产物 → 拉起 next start（NODE_OPTIONS=--expose-gc）。任何一步失败直接终止并给出可操作错误。
import fs from "node:fs";
import path from "node:path";
import * as H from "./harness";

export default async function setup(): Promise<() => Promise<void>> {
  if (await H.portOpen(H.PORT)) {
    throw new Error(`端口 ${H.PORT} 已被占用：判分固定端口（8216）必须先释放`);
  }

  await H.resetDatabase();
  process.stdout.write(`[global-setup] ${H.DB_NAME} 库已重建并灌入 120 万行\n`);

  if (!fs.existsSync(path.join(H.ROOT, "auditlog", ".next", "BUILD_ID"))) {
    throw new Error("缺少 auditlog/.next：先执行 npm run build（或直接跑 verifier/run.sh）");
  }

  const server = H.startServer(path.join(H.ROOT, ".verifier-server.log"));
  try {
    await H.waitForHealth();
    process.stdout.write(`[global-setup] auditlog 已就绪 ${H.BASE}\n`);
  } catch (e) {
    H.stopServer(server);
    throw new Error(`${(e as Error).message}\n服务日志见 .verifier-server.log`);
  }

  return async () => {
    H.stopServer(server);
  };
}
