import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "审计日志",
  description: "租户审计日志检索与统计",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
