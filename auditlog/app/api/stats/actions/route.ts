import { withTrace } from "../../../../lib/db";
import { jsonError, parseFilters } from "../../../../lib/filters";
import { actionStats } from "../../../../lib/repo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withTrace(req, async () => {
    const url = new URL(req.url);
    const parsed = parseFilters(url.searchParams);
    if (!parsed.ok) return jsonError(parsed.status, parsed.code, parsed.message);
    return Response.json(await actionStats(parsed.value));
  });
}
