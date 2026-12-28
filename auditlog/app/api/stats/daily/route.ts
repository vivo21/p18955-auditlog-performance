import { withTrace } from "../../../../lib/db";
import { jsonError, parseDailyParams } from "../../../../lib/filters";
import { dailyStats } from "../../../../lib/repo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withTrace(req, async () => {
    const url = new URL(req.url);
    const parsed = parseDailyParams(url.searchParams);
    if (!parsed.ok) return jsonError(parsed.status, parsed.code, parsed.message);
    const { tenantId, from, to } = parsed.value;
    return Response.json(await dailyStats(tenantId, from, to));
  });
}
