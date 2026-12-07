import { cached, TTL, type CacheStamp } from "../cache";
import { fetchJson, isMint, timed, type Result } from "./types";

/**
 * RPC Solana (Helius quando houver chave; público como contingência).
 * Papel no Farol: ler o mint — oferta, decimais, autoridades, programa.
 * Não envia transações. Nenhuma chave privada passa por aqui.
 */
export const SOLANA_RPC = {
  name: "Solana RPC",
  url: "https://www.helius.dev/docs",
  role: "Leitura on-chain do mint: oferta, autoridades e programa do token.",
};

/** Variável de ambiente vazia (ex.: `SOLANA_RPC_URL=` no .env) conta como ausente. */
function env(name: string) {
  const v = process.env[name]?.trim();
  return v ? v : undefined;
}

export function rpcUrl() {
  const key = env("HELIUS_API_KEY");
  if (key) return `https://mainnet.helius-rpc.com/?api-key=${key}`;
  return env("SOLANA_RPC_URL") ?? "https://api.mainnet-beta.solana.com";
}

export function rpcLabel() {
  if (env("HELIUS_API_KEY")) return "Helius (chave configurada)";
  if (env("SOLANA_RPC_URL")) return "RPC próprio (SOLANA_RPC_URL)";
  return "RPC público (sem chave)";
}

type RpcResp<T> = { result?: T; error?: { message: string } };

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const body = { jsonrpc: "2.0", id: 1, method, params };
  const r = await fetchJson<RpcResp<T>>(rpcUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs: 7000,
  });
  if (r.error) throw new Error(r.error.message);
  if (r.result === undefined) throw new Error("Resposta RPC vazia");
  return r.result;
}

export type MintInfo = {
  mint: string;
  slot: number;
  program: "spl-token" | "token-2022";
  decimals: number;
  supplyRaw: string;
  supplyUi: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  extensions: string[];
};

type ParsedAccount = {
  context: { slot: number };
  value: null | {
    owner: string;
    data: {
      program?: string;
      parsed?: {
        type?: string;
        info?: {
          decimals: number;
          supply: string;
          mintAuthority: string | null;
          freezeAuthority: string | null;
          extensions?: { extension: string }[];
        };
      };
    };
  };
};

const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

/** Um RPC personalizado pode apontar para outra rede mesmo com mint e PDA idênticos. */
export async function assertMarketMainnet() {
  await cached(`rpc:genesis:${rpcUrl()}`, TTL.mint, async () => {
    if (await rpc<string>("getGenesisHash", []) !== MAINNET_GENESIS) throw new Error("RPC fora da Solana mainnet-beta");
    return true;
  });
}

export async function getMintInfo(mint: string): Promise<Result<MintInfo>> {
  let stamp: CacheStamp | undefined;
  return timed(
    `${SOLANA_RPC.name} — ${rpcLabel()}`,
    SOLANA_RPC.url,
    async () => {
      const r = await cached(`rpc:mint:${mint}:${rpcUrl()}`, TTL.mint, async () => {
        await assertMarketMainnet();
        const acc = await rpc<ParsedAccount>("getAccountInfo", [
          mint,
          { encoding: "jsonParsed", commitment: "finalized" },
        ]);
        if (!acc.value) throw new Error("Conta não encontrada na mainnet");
        const info = acc.value.data.parsed?.info;
        if (!info || acc.value.data.parsed?.type !== "mint")
          throw new Error("Endereço não é um mint de token");
        if (!Number.isSafeInteger(acc.context?.slot) || acc.context.slot < 0 ||
          !Number.isInteger(info.decimals) || info.decimals < 0 || info.decimals > 255 ||
          typeof info.supply !== "string" || !/^\d{1,20}$/.test(info.supply) ||
          (info.mintAuthority !== null && !isMint(info.mintAuthority)) ||
          (info.freezeAuthority !== null && !isMint(info.freezeAuthority)))
          throw new Error("Resposta de mint incompleta no RPC");
        if (acc.value.owner !== TOKEN && acc.value.owner !== TOKEN_2022)
          throw new Error("Conta não pertence a um programa de token suportado");
        const program = acc.value.owner === TOKEN_2022 ? "token-2022" : "spl-token";
        const supplyUi = Number(info.supply) / 10 ** info.decimals;
        return {
          mint,
          slot: acc.context.slot,
          program,
          decimals: info.decimals,
          supplyRaw: info.supply,
          supplyUi,
          mintAuthority: info.mintAuthority,
          freezeAuthority: info.freezeAuthority,
          extensions: (info.extensions ?? []).map((e) => e.extension),
        } satisfies MintInfo;
      });
      stamp = r;
      return r.value;
    },
    () => stamp,
  );
}

export async function pingRpc(): Promise<Result<{ slot: number; endpoint: string }>> {
  return timed(`${SOLANA_RPC.name} — ${rpcLabel()}`, SOLANA_RPC.url, async () => {
    await assertMarketMainnet();
    const slot = await rpc<number>("getSlot", [{ commitment: "processed" }]);
    if (!Number.isSafeInteger(slot) || slot <= 0) throw new Error("RPC não confirmou o slot da rede.");
    return { slot, endpoint: rpcLabel() };
  });
}
