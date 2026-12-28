import { diagState } from "../../../../lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const mem = process.memoryUsage();
  return Response.json({
    heapUsed: mem.heapUsed,
    rss: mem.rss,
    exportHeapDelta: diagState.exportHeapDelta,
  });
}
