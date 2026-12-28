import { withTrace } from "../../../lib/db";
import { jsonError, parseListParams } from "../../../lib/filters";
import { listAudit } from "../../../lib/repo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withTrace(req, async () => {
    const url = new URL(req.url);
    const parsed = parseListParams(url.searchParams);
    if (!parsed.ok) return jsonError(parsed.status, parsed.code, parsed.message);
    const { filters, page, pageSize, cursor } = parsed.value;
    const out = await listAudit(filters, page, pageSize, cursor);
    if (!out.ok) return jsonError(out.status, out.code, out.message);
    return Response.json(out.body);
  });
}
