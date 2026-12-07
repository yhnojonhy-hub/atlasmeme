import { z } from "zod";

/**
 * O Lançador transforma um brief mínimo em projeto completo: identidade, carteiras,
 * site, domínio, kit social, curva, lançamento, listagem e acompanhamento.
 * Cada passo é idempotente, grava o que produziu e pode parar em "espera" quando
 * precisa de algo que só o operador tem (chave de API, SOL na carteira, confirmação).
 */
export const STEP_IDS = [
  "identidade",
  "carteiras",
  "site",
  "dominio",
  "social",
  "curva",
  "lancamento",
  "listagem",
  "acompanhamento",
] as const;
export type StepId = (typeof STEP_IDS)[number];

export const STEP_TITLE: Record<StepId, string> = {
  identidade: "Identidade",
  carteiras: "Carteiras",
  site: "Site",
  dominio: "Domínio",
  social: "Kit social",
  curva: "Curva e taxas",
  lancamento: "Lançamento on-chain",
  listagem: "Listagem e indexação",
  acompanhamento: "Acompanhamento",
};

export const StepStatus = z.enum(["pendente", "executando", "concluido", "espera", "pulado", "falhou"]);
export type StepStatus = z.infer<typeof StepStatus>;

export const StepSchema = z.object({
  id: z.enum(STEP_IDS),
  status: StepStatus.default("pendente"),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  log: z.array(z.string()).default([]),
  /** O que falta para continuar (quando em espera). */
  needs: z.string().optional(),
  /** Ação que o operador pode disparar para destravar (ex.: "confirmar-lancamento"). */
  action: z.string().optional(),
  output: z.record(z.string(), z.unknown()).default({}),
});
export type Step = z.infer<typeof StepSchema>;

// O leitor conserva o formato anterior: endurecer a admissão não deve ocultar
// execuções históricas de listRuns/getRun (inclusive as que precisam de conciliação).
const StoredBrief = z.object({
  name: z.string().min(2).max(60),
  ticker: z.string().min(1).max(12).transform((s) => s.toUpperCase()),
  slug: z
    .string()
    .min(3)
    .max(40)
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  /** Tema em uma linha: o que é, para quem. Sem promessa de preço. */
  theme: z.string().min(3).max(140),
  about: z.string().max(2000).default(""),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  links: z
    .object({
      x: z.string().url().optional().or(z.literal("")),
      telegram: z.string().url().optional().or(z.literal("")),
      discord: z.string().url().optional().or(z.literal("")),
    })
    .default({ x: "", telegram: "", discord: "" }),
  /** Economia da curva (padrão: o que o mercado faz hoje em Meteora DBC). */
  tradingFeeBps: z.number().int().min(10).max(1000).default(200),
  creatorSharePct: z.number().min(0).max(100).default(80),
  initialMarketCapSol: z.number().positive().default(30),
  migrationMarketCapSol: z.number().positive().default(400),
  /** Parcela da oferta travada para a equipe (vesting linear após graduação). 0 = sem alocação. */
  teamAllocationPct: z.number().min(0).max(20).default(0),
  teamVestingMonths: z.number().int().min(0).max(48).default(12),
  /** Tentar registrar domínio próprio (.xyz) além do subdomínio do Farol. */
  wantOwnDomain: z.boolean().default(true),
  /** Lançar on-chain automaticamente ao final (ainda exige FAROL_LAUNCH_ENABLED e SOL na carteira). */
  autoLaunch: z.boolean().default(false),
});

const bytes = (s: string) => new TextEncoder().encode(s).length;
const metadataText = (limit: number) => z.string().trim().min(1)
  .refine((s) => !s.includes("\0") && bytes(s) <= limit, `Máximo de ${limit} bytes UTF-8, sem NUL.`);
export const TokenName = metadataText(32);
export const TokenSymbol = metadataText(10);

export function publicHttps(u: URL) {
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (u.protocol !== "https:" || u.username || u.password) return false;
  if (host.startsWith("[")) return /^\[[23][a-f0-9]{3}:/.test(host); // unicast global IPv6
  if (!host.includes(".") || /(^|\.)localhost$|\.local$/.test(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return false;
  }
  return true;
}

export function checkMetadataUri(uri: string, issuing: boolean) {
  if (bytes(uri) > 200 || uri !== uri.trim() || [...uri].some(c => c.charCodeAt(0) <= 32)) throw new Error("URI de metadados inválida (máximo de 200 bytes UTF-8).");
  const u = new URL(uri);
  if (u.username || u.password || !["http:", "https:"].includes(u.protocol)) throw new Error("URI de metadados inválida.");
  if (issuing && !publicHttps(u)) {
    throw new Error("A emissão exige uma URI pública HTTPS para os metadados. Configure FAROL_PUBLIC_URL.");
  }
}

const curveFields = {
  tradingFeeBps: z.number().int().min(25).max(1000).default(200),
  creatorSharePct: z.number().int().min(0).max(100).default(80),
  initialMarketCapSol: z.number().positive().default(30),
  migrationMarketCapSol: z.number().positive().default(400),
  teamAllocationPct: z.number().int().min(0).max(20).default(0),
  teamVestingMonths: z.number().int().min(0).max(48).default(0),
};
const curve = z.object(curveFields);
function checkCurve(v: z.infer<typeof curve>, ctx: z.RefinementCtx) {
  if (v.migrationMarketCapSol <= v.initialMarketCapSol) ctx.addIssue({ code: "custom", path: ["migrationMarketCapSol"], message: "A graduação deve superar a capitalização inicial." });
  if ((v.teamAllocationPct > 0) !== (v.teamVestingMonths > 0)) ctx.addIssue({ code: "custom", path: ["teamVestingMonths"], message: "Informe meses de vesting somente quando houver alocação da equipe." });
}
export const LaunchCurveSchema = curve.superRefine(checkCurve);
export const BriefSchema = StoredBrief.extend({
  name: TokenName.refine((s) => s.length >= 2, "Informe pelo menos dois caracteres."),
  ticker: z.string().trim().toUpperCase().pipe(TokenSymbol),
  ...curveFields,
}).superRefine(checkCurve);
export type Brief = z.input<typeof BriefSchema>;
export type BriefParsed = z.infer<typeof BriefSchema>;

export const RunStatus = z.enum(["executando", "espera", "concluido", "falhou"]);

export const RunSchema = z.object({
  id: z.string(),
  slug: z.string(),
  launchVersion: z.literal(1).optional(),
  brief: StoredBrief.transform((b) => b.teamAllocationPct === 0 ? { ...b, teamVestingMonths: 0 } : b),
  status: RunStatus.default("executando"),
  steps: z.array(StepSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Custos reais pagos pela automação (domínio, rent de contas), em US$. */
  costsUsd: z.array(z.object({
    item: z.string(), usd: z.number(), at: z.string(),
    ref: z.string().optional(), sourceKey: z.string().optional(),
  })).default([]),
});
export type Run = z.infer<typeof RunSchema>;

export type StepResult =
  | { status: "concluido"; output?: Record<string, unknown>; log?: string[] }
  | { status: "pulado"; output?: Record<string, unknown>; log?: string[] }
  | { status: "espera"; needs: string; action?: string; output?: Record<string, unknown>; log?: string[] }
  | { status: "falhou"; error: string; log?: string[] };

export function newSteps(): Step[] {
  return STEP_IDS.map((id) => ({ id, status: "pendente", log: [], output: {} }));
}
