import { NextResponse } from "next/server";
import { getSolUsd } from "@/lib/adapters/dexscreener";
import { authEnabled } from "@/lib/auth";
import { claimsEnabled } from "@/lib/env";
import { claimFeesForProject } from "@/lib/launcher/steps";
import { apiSession } from "@/lib/session";

export const dynamic = "force-dynamic";

/** Reclama as taxas da curva para as carteiras do projeto e lança em caixa. Transação real. */
export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  if (!authEnabled() || (await apiSession(req))?.role !== "admin") {
    return NextResponse.json({ ok: false, error: "O resgate exige autenticação de administrador." }, { status: 403 });
  }
  const reconcileOnly = new URL(req.url).searchParams.get("reconcile") === "1";
  if (!reconcileOnly && !claimsEnabled()) {
    return NextResponse.json({ ok: false, error: "Resgate desligado (FAROL_CLAIM_ENABLED)." }, { status: 403 });
  }
  try {
    const solUsd = reconcileOnly ? null : await getSolUsd().catch(() => null);
    const r = await claimFeesForProject(slug, solUsd, reconcileOnly);
    return NextResponse.json({ ok: r.status === "complete", ...r }, {
      status: r.status === "failed" ? 409 : r.status === "pending" ? 202 : r.status === "partial" ? 207 : 200,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "Erro" }, { status: 400 });
  }
}
