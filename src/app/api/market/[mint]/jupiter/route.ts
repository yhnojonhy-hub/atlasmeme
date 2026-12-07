import { readJupiter } from "@/lib/adapters/jupiter";
import { isMint } from "@/lib/adapters/types";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function GET(_: Request, ctx: { params: Promise<{ mint: string }> }) {
  const { mint } = await ctx.params;
  if (!isMint(mint)) {
    return Response.json({ error: "Endereço de mint inválido.", servedAt: new Date().toISOString() }, { status: 400, headers });
  }
  // Credencial opcional lida apenas no servidor; nenhum parâmetro ou header do cliente é repassado.
  return Response.json(await readJupiter(mint, process.env.JUPITER_API_KEY?.trim() || undefined), { headers });
}
