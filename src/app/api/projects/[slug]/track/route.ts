import { NextResponse } from "next/server";
import { getSolUsd } from "@/lib/adapters/dexscreener";
import { authEnabled } from "@/lib/auth";
import { receiptView } from "@/lib/claim-ledger";
import { claimsEnabled } from "@/lib/env";
import { readFinance } from "@/lib/finance";
import { listRuns } from "@/lib/launcher/store";
import { quote } from "@/lib/ledger";
import { projectLaunchCosts } from "@/lib/ledger-launch";
import { claimRegistration, isRehearsal } from "@/lib/projects/schema";
import { getProject } from "@/lib/projects/store";
import { apiSession } from "@/lib/session";
import { getMarketTrack, getTrack, marketSnapshot, publicSummary, summarize } from "@/lib/tracker/store";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const p = await getProject(slug);
  if (!p) return NextResponse.json({ ok: false, error: "Projeto não encontrado." }, { status: 404 });
  const search = new URL(req.url).searchParams;
  const internal = search.get("view") === "internal" && authEnabled() && (await apiSession(req))?.role === "admin";
  const headers = { "Cache-Control": "private, no-store", Vary: "Cookie, X-Farol-Token" };
  const saved = internal ? await getTrack(slug) : await getMarketTrack(slug);
  if (!saved) {
    const registration = internal ? claimRegistration(p, await listRuns()) : null;
    return NextResponse.json({ ok: true, tracking: p.tracking, track: null, summary: null, snapshots: [],
      ...(internal && { internal: true, claimEnabled: claimsEnabled() && !!(registration?.proof || registration?.legacy) }),
    }, { headers });
  }
  // Não atribuir o mercado do acompanhamento antigo a um mint manual reeditado.
  const t = (p.mint && saved.mint !== p.mint) || isRehearsal(p) ? { ...saved, snapshots: [], events: [] } : saved;
  const solUsd = quote(await getSolUsd().catch(() => null));
  const n = Number(search.get("hours") ?? 48);
  const hours = Number.isFinite(n) ? Math.min(24 * 30, Math.max(0, n)) : 48;
  const cut = Date.now() - hours * 3600_000;
  const base = { ok: true, tracking: p.tracking, solUsd, snapshots: t.snapshots.filter((s) => Date.parse(s.at) >= cut).map(marketSnapshot), startedAt: t.startedAt };
  if (!internal) return NextResponse.json({ ...base, summary: publicSummary(t, solUsd) }, { headers });
  const [runs, finance] = await Promise.all([listRuns(), readFinance()]);
  const projectRuns = runs.filter((r) => r.slug === slug);
  const launch = await projectLaunchCosts(p, projectRuns, solUsd);
  const manual = finance.entries.filter((c) => c.slug === slug).reduce((a,c) => a + c.usd, 0);
  const { proof, legacy, conflict } = claimRegistration(p, projectRuns);
  const readable = !isRehearsal(p) && !conflict;
  const enabled = claimsEnabled() && readable;
  return NextResponse.json({ ...base, internal: true, claimEnabled: enabled && t.mint === p.mint && !!(proof || legacy),
    reconcileEnabled: readable && !!t.claimLedger?.some(c => c.intent),
    summary: summarize({ ...t, costsUsd: [...t.costsUsd, ...launch] }, solUsd, projectRuns, manual), costs: t.costsUsd,
    claims: t.claimsUsd.map((c) => c.sol > 0 && c.usd === 0 ? { ...c, usd: null, legacyUsd: c.usd } : c),
    receipts: (t.claimLedger ?? []).map(receiptView),
  }, { headers });
}
