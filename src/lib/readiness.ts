import { z } from "zod";
import type { Integration } from "./adapters/registry";

export type WritePrerequisites = {
  launch: boolean; claim: boolean; vault: boolean; session: boolean; publicMetadata: boolean;
};

const check = z.object({
  id: z.string(), name: z.string(), role: z.string(), notDoes: z.string(),
  docs: z.string(), kind: z.string(), cacheTtl: z.string(), configured: z.boolean(),
  status: z.enum(["leitura comprovada", "falha", "referência estática", "configurada, não testada", "não configurada"]),
  latencyMs: z.number().nonnegative().nullable(), checkedAt: z.iso.datetime().nullable(), detail: z.string().nullable(),
});
const capability = z.object({
  status: z.enum(["desligada", "bloqueada", "pré-requisitos básicos presentes"]),
  missing: z.array(z.string()), writeTested: z.literal(false),
});

// O navegador usa o mesmo contrato para distinguir um 503 com diagnóstico de
// uma página de erro, um payload antigo ou uma resposta incompleta do proxy.
export const diagnosticSchema = z.object({
  mode: z.literal("diagnostic"), ok: z.boolean(), checkedAt: z.iso.datetime(),
  app: z.object({ version: z.string(), region: z.string() }),
  checks: z.array(check),
  capabilities: z.object({ launch: capability, claim: capability }),
});
export type Diagnostic = z.infer<typeof diagnosticSchema>;
type Check = z.infer<typeof check>;
type Capability = z.infer<typeof capability>;
const rpc = "solana-rpc", dex = "dexscreener";

async function checkIntegration(i: Integration): Promise<Check> {
  const { id, name, role, notDoes, docs, kind, cacheTtl, configured } = i;
  const base = { id, name, role, notDoes, docs, kind, cacheTtl, configured,
    checkedAt: null, latencyMs: null, detail: null };
  if (id !== rpc && id !== dex) {
    return { ...base, status: kind === "tabela de referência" ? "referência estática"
      : configured ? "configurada, não testada" : "não configurada" };
  }
  // Nunca devolver erros, URLs ou payloads brutos do provedor em uma rota pública.
  const failure = (latencyMs: number | null): Check => ({
    ...base, status: "falha", checkedAt: new Date().toISOString(), latencyMs,
    detail: id === rpc ? "Rede e slot não confirmados." : "Não foi possível confirmar pares Solana de wSOL.",
  });
  try {
    const r = await i.ping?.();
    if (!r?.ok) return failure(r?.latencyMs ?? null);
    const count = id === rpc && "slot" in r.data ? r.data.slot : id === dex && "pairs" in r.data ? r.data.pairs : 0;
    if (!Number.isSafeInteger(count) || count <= 0) return failure(r.latencyMs);
    return { ...base, status: "leitura comprovada", checkedAt: r.fetchedAt, latencyMs: r.latencyMs,
      detail: id === rpc ? `Slot ${count} na mainnet-beta.` : `${count} par(es) Solana de wSOL.` };
  } catch {
    return failure(null);
  }
}

function operation(enabled: boolean, missing: string[]): Capability {
  return { status: !enabled ? "desligada" : missing.length ? "bloqueada" : "pré-requisitos básicos presentes",
    missing: enabled ? missing : [], writeTested: false };
}

export async function diagnose(list: Integration[], config: WritePrerequisites, app: Diagnostic["app"]): Promise<Diagnostic> {
  const checks = await Promise.all(list.map(checkIntegration));
  const proven = (id: string) => checks.some(c => c.id === id && c.status === "leitura comprovada");
  const rpcOk = proven(rpc);
  const common = [
    ...(!rpcOk ? ["Leitura válida do RPC Solana"] : []),
    ...(!config.vault ? ["Segredo do cofre configurado (mínimo de 16 caracteres)"] : []),
    ...(!config.session ? ["Segredo de sessão independente (mínimo de 16 caracteres)"] : []),
  ];
  return {
    mode: "diagnostic", ok: rpcOk && proven(dex), checkedAt: new Date().toISOString(), checks, app,
    capabilities: {
      launch: operation(config.launch, config.publicMetadata ? common : [...common, "URL pública HTTPS para os metadados"]),
      claim: operation(config.claim, common),
    },
  };
}
