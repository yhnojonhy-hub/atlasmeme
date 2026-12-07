import { NextResponse } from "next/server";
import { isMint } from "@/lib/adapters/types";
import { listProjects } from "@/lib/projects/store";
import { isRehearsal } from "@/lib/projects/schema";
import { readProjectMarket } from "@/lib/tracker/monitor";
import { getMarketTrack } from "@/lib/tracker/store";

export const dynamic = "force-dynamic";

export async function GET(_: Request, ctx: { params: Promise<{ mint: string }> }) {
  const { mint } = await ctx.params;
  if (!isMint(mint)) {
    return NextResponse.json({ ok: false, error: "Endereço de mint inválido." }, { status: 400 });
  }
  const projects = (await listProjects()).filter(p => p.network === "solana" && p.mint === mint && !isRehearsal(p));
  const scoped = projects.filter(p => p.launch?.venue === "meteora-dbc" || p.launch?.poolAddress);
  if (new Set(scoped.map(p => `${p.launch?.venue}:${p.launch?.poolAddress}:${p.launch?.configAddress}`)).size > 1)
    return NextResponse.json({ error: "Projetos com pools divergentes para este mint." }, { status: 409, headers: { "cache-control": "no-store" } });
  const project = scoped[0] ?? projects[0];
  const { response } = await readProjectMarket(mint, project?.launch);
  const top = response.ok ? response.data[0] : undefined;
  if (project?.tracking && (top?.priceUsd == null || top?.liquidity?.usd == null)) {
    const track = await getMarketTrack(project.slug);
    if (track?.mint === mint) {
      const last = track.snapshots.at(-1);
      response.lastValidPrice = last?.lastValidPrice ?? null;
      response.lastValidLiquidity = last?.lastValidLiquidity ?? null;
    }
  }
  // Sem cache HTTP adicional: servedAt representa esta resposta; fetchedAt preserva a leitura.
  return NextResponse.json({ ...response, servedAt: new Date().toISOString() }, { headers: { "cache-control": "no-store" } });
}
