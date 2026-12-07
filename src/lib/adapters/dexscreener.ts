import { cached, TTL, type CacheStamp } from "../cache";
import { fetchJson, isMint, timed, type Result } from "./types";

/**
 * DEX Screener — indexador público de pares. Só leitura, sem chave.
 * Papel no Farol: preço indicativo, liquidez, volume e estado de indexação do pool.
 * Não é aprovação, listagem paga nem garantia de cobertura.
 */
export const DEXSCREENER = {
  name: "DEX Screener",
  url: "https://docs.dexscreener.com/api/reference",
  role: "Preço, liquidez, volume e indexação de pares (leitura pública).",
};

export type Pair = {
  chainId: string;
  orientation?: "direto" | "invertido";
  dexId: string;
  pairAddress: string;
  url: string;
  baseToken: { address: string; name?: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  priceUsd?: string;
  priceNative?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
  fdv?: number;
  marketCap?: number;
  volume?: { h24?: number; h6?: number; h1?: number; m5?: number };
  priceChange?: { h24?: number; h6?: number; h1?: number; m5?: number };
  txns?: { h24?: { buys: number; sells: number } };
  pairCreatedAt?: number;
  labels?: string[];
};

function amount(n: unknown): number | undefined {
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

function price(n: unknown): number | undefined {
  if (typeof n === "string" && /^\d+(\.\d+)?(e[+-]?\d+)?$/i.test(n)) return amount(Number(n));
  return amount(n);
}

export const WSOL = "So11111111111111111111111111111111111111112";

/** O resultado sempre orienta base, preço e lado das negociações para o mint consultado. */
export function normalizePairs(rows: unknown, mint: string): Pair[] {
  if (!Array.isArray(rows)) throw new Error("Indexador não retornou uma lista de pares");
  const result = new Map<string, Pair>();
  for (const p of rows as Pair[]) {
    if (!p || typeof p.chainId !== "string") throw new Error("Par sem identificação de rede");
    if (p.chainId !== "solana") continue;
    if (!isMint(p.pairAddress) || !isMint(p.baseToken?.address) || !isMint(p.quoteToken?.address) || typeof p.dexId !== "string" || !p.dexId)
      throw new Error("Par Solana sem identidade completa");
    const flipped = p.quoteToken.address === mint;
    if ((!flipped && p.baseToken.address !== mint) || p.baseToken.address === p.quoteToken.address) continue;
    const usd = price(p.priceUsd), native = price(p.priceNative);
    const mintUsd = flipped ? (usd != null && native ? amount(usd / native) : undefined) : usd;
    const buys = amount(p.txns?.h24?.buys), sells = amount(p.txns?.h24?.sells);
    const token = (t: Pair["baseToken"]) => ({ address: t.address, symbol: typeof t.symbol === "string" ? t.symbol : "—",
      ...(typeof t.name === "string" ? { name: t.name } : {}) });
    const windows = ["m5", "h1", "h6", "h24"] as const;
    result.set(p.pairAddress, {
      chainId: "solana", dexId: p.dexId, pairAddress: p.pairAddress,
      url: `https://dexscreener.com/solana/${p.pairAddress}`,
      orientation: flipped ? "invertido" : "direto",
      baseToken: token(flipped ? p.quoteToken : p.baseToken), quoteToken: token(flipped ? p.baseToken : p.quoteToken),
      priceUsd: mintUsd?.toString(),
      priceNative: (flipped ? (native ? amount(1 / native) : undefined) : native)?.toString(),
      liquidity: { usd: amount(p.liquidity?.usd), base: amount(flipped ? p.liquidity?.quote : p.liquidity?.base),
        quote: amount(flipped ? p.liquidity?.base : p.liquidity?.quote) },
      // FDV, MC e variação reportados pelo indexador pertencem apenas ao base original.
      fdv: flipped ? undefined : amount(p.fdv), marketCap: flipped ? undefined : amount(p.marketCap),
      priceChange: !flipped && p.priceChange ? Object.fromEntries(windows.map(w => [w, Number.isFinite(p.priceChange?.[w]) ? p.priceChange?.[w] : undefined])) : undefined,
      volume: Object.fromEntries(windows.map(w => [w, amount(p.volume?.[w])])),
      txns: buys == null || sells == null ? undefined : { h24: flipped ? { buys: sells, sells: buys } : { buys, sells } },
      pairCreatedAt: amount(p.pairCreatedAt), labels: Array.isArray(p.labels) ? p.labels.filter(l => typeof l === "string") : undefined,
    });
  }
  return [...result.values()].sort((a, b) => (b.liquidity?.usd ?? -1) - (a.liquidity?.usd ?? -1) || a.pairAddress.localeCompare(b.pairAddress));
}

export async function getPairs(mint: string): Promise<Result<Pair[]>> {
  let stamp: CacheStamp | undefined;
  return timed(
    DEXSCREENER.name,
    DEXSCREENER.url,
    async () => {
      const r = await cached(`dex:pairs:${mint}`, TTL.pairs, async () =>
        normalizePairs(await fetchJson<unknown>(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`), mint),
      );
      stamp = r;
      return r.value;
    },
    () => stamp,
  );
}

/** Cotação indicativa do wSOL por reserva USD reportada; sem dado não há conversão. */
export async function getSolUsd(): Promise<number | null> {
  const r = await getPairs(WSOL);
  const best = r.ok && r.data.find(p => Number(p.priceUsd) > 0 && (p.liquidity?.usd ?? 0) > 0);
  return best ? Number(best.priceUsd) : null;
}

export async function pingDexscreener(): Promise<Result<{ status: string }>> {
  return timed(DEXSCREENER.name, DEXSCREENER.url, async () => {
    // Endpoint leve de perfis; serve como verificação de disponibilidade.
    await fetchJson<unknown>("https://api.dexscreener.com/token-profiles/latest/v1", {
      timeoutMs: 4000,
    });
    return { status: "online" };
  });
}
