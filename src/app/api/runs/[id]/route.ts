import { NextResponse } from "next/server";
import { getRun } from "@/lib/launcher/store";
import { getProject } from "@/lib/projects/store";
import { authorizeApi } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { denied } = await authorizeApi(req);
  if (denied) return denied;
  const { id } = await ctx.params;
  const run = await getRun(id);
  if (!run) return NextResponse.json({ ok: false, error: "Execução não encontrada." }, { status: 404 });
  return NextResponse.json({ ...run, projectStage: (await getProject(run.slug))?.stage ?? null }, { headers: { "Cache-Control": "no-store" } });
}
