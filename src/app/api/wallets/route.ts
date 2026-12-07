import { NextResponse } from "next/server";
import { z } from "zod";
import { authorizeApi } from "@/lib/session";
import { exportSecret, listWallets, VaultExportDenied, vaultReady } from "@/lib/wallets/vault";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const { denied } = await authorizeApi(req);
  if (denied) return denied;
  const slug = new URL(req.url).searchParams.get("projeto") ?? undefined;
  return NextResponse.json({ ready: vaultReady(), wallets: await listWallets(slug) });
}

const Body = z.object({ pubkey: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/), secret: z.string().min(16) });

/** Exporta a chave privada (base58) de uma carteira do cofre. Exige o segredo mestre no corpo. */
export async function POST(req: Request) {
  const { denied, session } = await authorizeApi(req, "admin");
  if (denied) return denied;
  const body = Body.safeParse(await req.json().catch(() => ({})));
  if (!body.success) return NextResponse.json({ ok: false, error: "Informe pubkey e segredo." }, { status: 400 });
  try {
    const secretKey = await exportSecret(body.data.pubkey, body.data.secret, session.uid);
    return NextResponse.json({ ok: true, pubkey: body.data.pubkey, secretKey }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return NextResponse.json({ ok: false, error: "Exportação não realizada." }, { status: e instanceof VaultExportDenied ? 403 : 503 });
  }
}
