import { DEXSCREENER, normalizePairs, WSOL } from "./dexscreener";
import { METEORA_DBC } from "./meteora";
import { PORKBUN, porkbunConfigured } from "./porkbun";
import { PUMP_FEES } from "./pumpfees";
import { pingRpc, SOLANA_RPC } from "./solana";
import { fetchJson, timed, type Result } from "./types";
import { X_API, xConfigured } from "./x";
import { adminToken } from "../auth";
import { claimsEnabled, env, envBool } from "../env";
import { checkMetadataUri } from "../launcher/types";
import { vaultReady } from "../wallets/vault";

// O ping de perfis não comprova que o indexador consegue ler pares Solana.
// Consulta sem cache para que outra visita ao painel também possa detectar queda.
function pingDexPairs() {
  return timed(DEXSCREENER.name, DEXSCREENER.url, async () => {
    const raw = await fetchJson<unknown>(`https://api.dexscreener.com/token-pairs/v1/solana/${WSOL}`, { timeoutMs: 4000 });
    const pairs = normalizePairs(raw, WSOL).length;
    if (!pairs) throw new Error("Nenhum par de wSOL confirmado.");
    return { pairs };
  });
}

/** Apenas configuração básica do painel; não abre o cofre nem emite sessão/transação. */
export function writePrerequisites() {
  const sessionKey = env("FAROL_SESSION_SECRET");
  const publicUrl = env("FAROL_PUBLIC_URL");
  let publicMetadata = false;
  if (publicUrl) {
    try {
      const base = new URL(publicUrl);
      checkMetadataUri(`${publicUrl.replace(/\/+$/, "")}/api/projects/abc/metadata`, true);
      publicMetadata = !/[?#]/.test(base.href);
    } catch { /* URL ausente/incompatível com emissão. */ }
  }
  return {
    launch: envBool("FAROL_LAUNCH_ENABLED"),
    claim: claimsEnabled(),
    vault: vaultReady(),
    // Mesmas regras de independência e comprimento da chave de login em auth.ts.
    session: !!sessionKey && sessionKey.length >= 16 && sessionKey !== env("FAROL_SECRET") && sessionKey !== adminToken(),
    publicMetadata,
  };
}

/**
 * Registro das integrações. Cada uma declara o que faz e o que NÃO faz.
 * A aba "APIs" renderiza isto; não há integração escondida.
 */
export type Integration = {
  id: string;
  name: string;
  role: string;
  notDoes: string;
  docs: string;
  kind: "leitura on-chain" | "indexador" | "tabela de referência" | "interno" | "escrita on-chain" | "serviço externo";
  cacheTtl: string;
  requiresKey: boolean;
  configured: boolean;
  ping?: () => Promise<Result<{ slot: number } | { pairs: number }>>;
};

export function integrations(): Integration[] {
  const list: Integration[] = [
    {
      id: "solana-rpc",
      name: SOLANA_RPC.name,
      role: SOLANA_RPC.role,
      notDoes: "Não assina nem envia transações; não guarda chaves.",
      docs: SOLANA_RPC.url,
      kind: "leitura on-chain",
      cacheTtl: "5 min (mint)",
      requiresKey: false,
      configured: true,
      ping: pingRpc,
    },
    {
      id: "dexscreener",
      name: DEXSCREENER.name,
      role: DEXSCREENER.role,
      notDoes: "Não compra listagem, perfil ou boost; não garante cobertura.",
      docs: DEXSCREENER.url,
      kind: "indexador",
      cacheTtl: "15 s (pares)",
      requiresKey: false,
      configured: true,
      ping: pingDexPairs,
    },
    {
      id: "pump-fees",
      name: PUMP_FEES.name,
      role: PUMP_FEES.role,
      notDoes: "Não executa claim nem lê saldo do cofre; tabela de referência versionada.",
      docs: PUMP_FEES.url,
      kind: "tabela de referência",
      cacheTtl: `estática (${PUMP_FEES.updatedAt})`,
      requiresKey: false,
      configured: true,
    },
    {
      id: "meteora-dbc",
      name: METEORA_DBC.name,
      role: METEORA_DBC.role,
      notDoes: "Não compra o próprio token nem opera carteiras de terceiros; só cria config/pool, lê e reclama taxas das carteiras declaradas.",
      docs: METEORA_DBC.url,
      kind: "escrita on-chain",
      cacheTtl: "sem cache (transações) · leitura por ciclo do monitor",
      requiresKey: true,
      configured: envBool("FAROL_LAUNCH_ENABLED") || claimsEnabled(),
    },
    {
      id: "vault",
      name: "Cofre de carteiras",
      role: "Guarda as carteiras cifradas. O diagnóstico verifica apenas a configuração do segredo, sem abrir nem testar o cofre.",
      notDoes: "Não cria carteiras disfarçadas de usuários; toda carteira é declarada no site por função.",
      docs: "/app/carteiras",
      kind: "interno",
      cacheTtl: "arquivo cifrado em disco (volume)",
      requiresKey: true,
      configured: vaultReady(),
    },
    {
      id: "porkbun",
      name: PORKBUN.name,
      role: PORKBUN.role,
      notDoes: "Não renova sozinho; não registra acima de PORKBUN_MAX_USD.",
      docs: PORKBUN.url,
      kind: "serviço externo",
      cacheTtl: "sem cache",
      requiresKey: true,
      configured: porkbunConfigured(),
    },
    {
      id: "x-api",
      name: X_API.name,
      role: X_API.role,
      notDoes: "Não cria contas, não segue nem comenta em massa; publica só o que o kit gerou.",
      docs: X_API.url,
      kind: "serviço externo",
      cacheTtl: "sem cache",
      requiresKey: true,
      configured: xConfigured(),
    },
    {
      id: "projects-store",
      name: "Registro de projetos",
      role: "Guarda a configuração pública de cada projeto: token, carteiras declaradas, políticas e canais.",
      notDoes: "Não custodia ativos; não movimenta carteiras.",
      docs: "/app/apis",
      kind: "interno",
      cacheTtl: "arquivo em disco (volume)",
      requiresKey: false,
      configured: true,
    },
  ];
  return list;
}
