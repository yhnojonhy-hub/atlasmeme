import { NextResponse } from "next/server";
import { PUBLIC_URL } from "@/lib/env";
import { getRun } from "@/lib/launcher/store";
import { canonicalSite, confirmedMarket, isRehearsal } from "@/lib/projects/schema";
import { getProject } from "@/lib/projects/store";
import { getMarketTrack, marketSnapshot } from "@/lib/tracker/store";

export const dynamic = "force-dynamic";

/** Metadados off-chain do token (padrão Metaplex), apontados pela URI do mint. */
export async function GET(_: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const p = await getProject(slug);
  if (!p) return NextResponse.json({ error: "not found" }, { status: 404 });
  const site = canonicalSite(p, PUBLIC_URL);
  const url = new URL(site);
  // Um site externo (p.ex. Pages) não hospeda a API do motor.
  const imageBase = p.hostnames.some((h) => h.toLowerCase() === url.hostname) ? url.origin : PUBLIC_URL.replace(/\/+$/, "");
  const demo = isRehearsal(p);
  const receipt = confirmedMarket(p, !demo && p.runId ? await getRun(p.runId) : null);
  const track = receipt ? await getMarketTrack(p.slug) : null;
  const raw = track && track.mint === receipt?.mint ? track.snapshots.at(-1) : null;
  const snap = raw && marketSnapshot(raw);
  const observed = receipt && snap?.migrated && snap.dbcPool === receipt.pool && snap.dbcConfig === receipt.config &&
    typeof snap.lpLockVerified === "boolean" ? snap : null;
  return NextResponse.json(
    {
      name: p.name,
      symbol: p.ticker,
      description: `${p.tagline} ${demo ? "Ensaio de publicação, sem token próprio para negociação." : "Informações declaradas pelo projeto."}`,
      image: p.imageUri ?? `${imageBase}/api/projects/${p.slug}/image`,
      external_url: site,
      attributes: [
        { trait_type: "stage", value: demo ? "ensaio" : p.stage },
        ...(!demo && p.launch ? [
          { trait_type: "planned_venue", value: p.launch.venue },
          { trait_type: "planned_trading_fee_bps", value: p.launch.tradingFeeBps },
          ...(p.launch.venue === "meteora-dbc" ? [{ trait_type: "liquidity_policy", value: "Permanent lock planned for migrated liquidity only if graduation occurs" }] : []),
        ] : []),
        { trait_type: "liquidity_lock_observation", value: !observed ? "not verified" : observed.lpLockVerified ? "permanent lock observed" : "full lock not observed" },
        ...(observed ? [
          { trait_type: "lock_observed_at", value: observed.chainReadAt },
          { trait_type: "lock_observed_pool", value: observed.poolAddress },
          { trait_type: "lock_observed_slot", value: observed.dammSlot },
        ] : []),
      ],
      extensions: {
        website: site,
        ...(!demo && { twitter: p.links.x || undefined, telegram: p.links.telegram || undefined, discord: p.links.discord || undefined }),
      },
    },
    { headers: { "cache-control": "public, max-age=300" } },
  );
}
