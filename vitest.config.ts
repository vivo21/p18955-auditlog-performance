import { defineConfig } from "vitest/config";
import path from "node:path";

// 判分跑在根 workspace：react/react-dom 强制解析到根 node_modules 单例，
// 否则前端用例会因双份 React 假红（Invalid hook call）。
export default defineConfig({
  resolve: {
    alias: {
      react: path.resolve(__dirname, "node_modules/react"),
      "react-dom": path.resolve(__dirname, "node_modules/react-dom"),
    },
  },
  esbuild: {
    jsx: "automatic",
  },
  test: {
    include: ["verifier/*.test.ts", "verifier/*.test.tsx"],
    globalSetup: ["verifier/global-setup.mts"],
    // 六组用例共用同一个 auditlog 库与同一个被测服务：按文件编号顺序串行执行，
    // 且访问模式断言依赖 /api/diag/last-sql 的「最近一次请求」记录。
    fileParallelism: false,
    testTimeout: 180000,
    hookTimeout: 300000,
    pool: "threads",
  },
});
