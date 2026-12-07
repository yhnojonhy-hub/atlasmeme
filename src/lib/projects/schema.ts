import { z } from "zod";

/**
 * Um Projeto é a configuração pública de uma comunidade + (opcionalmente) um token.
 * Tudo aqui é declarado pelo responsável e exibido como tal.
 * Carteiras são identificadas por função — equipe, tesouraria, vesting, liquidez —
 * nunca disfarçadas de usuários independentes.
 */
export const WalletRole = z.enum([
  "equipe",
  "tesouraria",
  "vesting",
  "liquidez",
  "marketing",
  "operacao",
]);

export const Stage = z.enum([
  "descoberta",
  "comunidade",
  "ensaio",
  "lancado",
  "encerrado",
]);

export const USDC_REFERENCE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const ProjectSchema = z.object({
  slug: z
    .string()
    .min(3)
    .max(40)
    .regex(/^[a-z0-9-]+$/, "use letras minúsculas, números e hífen"),
  name: z.string().min(2).max(60),
  ticker: z.string().min(1).max(12).toUpperCase(),
  tagline: z.string().max(140).default(""),
  about: z.string().max(2000).default(""),
  accent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default("#F2B134"),
  stage: Stage.default("descoberta"),
  network: z.literal("solana").default("solana"),
  /** Arte já publicada; não faz upload nem fixa conteúdo em IPFS. */
  imageUri: z.string().url().refine((uri) => {
    const url = URL.canParse(uri) ? new URL(uri) : null;
    return !!url?.hostname && !url.username && !url.password && (url.protocol === "https:" || url.protocol === "ipfs:");
  }, "use uma URI HTTPS ou IPFS sem credenciais").optional(),
  /** Referência histórica do ensaio; não é mint emitido pelo projeto. */
  referenceMint: z.literal(USDC_REFERENCE).optional(),
  mint: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/).optional().or(z.literal("")),
  launchpad: z.enum(["pump.fun", "raydium-launchlab", "outro", "nenhum"]).default("nenhum"),
  links: z
    .object({
      site: z.string().url().optional().or(z.literal("")),
      x: z.string().url().optional().or(z.literal("")),
      telegram: z.string().url().optional().or(z.literal("")),
      discord: z.string().url().optional().or(z.literal("")),
    })
    .default({ site: "", x: "", telegram: "", discord: "" }),
  wallets: z
    .array(
      z.object({
        address: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
        role: WalletRole,
        label: z.string().max(80).default(""),
        evidenceUrl: z.string().url().optional().or(z.literal("")),
      }),
    )
    .default([]),
  supply: z
    .object({
      total: z.number().positive().default(1_000_000_000),
      allocations: z
        .array(
          z.object({
            name: z.string().max(40),
            pct: z.number().min(0).max(100),
            vesting: z.string().max(120).default(""),
          }),
        )
        .default([]),
    })
    .default({ total: 1_000_000_000, allocations: [] }),
  policies: z
    .object({
      mintAuthority: z.enum(["revogada", "ativa", "nao-informada"]).default("nao-informada"),
      freezeAuthority: z.enum(["revogada", "ativa", "nao-informada"]).default("nao-informada"),
      liquidity: z.string().max(400).default(""),
      teamSales: z.string().max(400).default(""),
      feesUse: z.string().max(400).default(""),
    })
    .default({
      mintAuthority: "nao-informada",
      freezeAuthority: "nao-informada",
      liquidity: "",
      teamSales: "",
      feesUse: "",
    }),
  disclosures: z
    .array(z.string().max(300))
    .default([
      "Alocações e taxas previstas não comprovam que a equipe detenha tokens ou tenha recebido valores.",
      "Não há promessa de valorização, rendimento ou proteção de capital.",
      "Capitalização de mercado não é dinheiro disponível para saque.",
    ]),
  /** Preenchido pelo Lançador: onde e com que taxa o token foi (ou será) emitido. */
  launch: z
    .object({
      venue: z.enum(["meteora-dbc", "pump.fun", "manual"]).default("meteora-dbc"),
      tradingFeeBps: z.number().int().min(10).max(1000).default(200),
      creatorSharePct: z.number().min(0).max(100).default(80),
      initialMarketCapSol: z.number().positive().default(30),
      migrationMarketCapSol: z.number().positive().default(400),
      configAddress: z.string().optional(),
      poolAddress: z.string().optional(),
      launchedAt: z.string().optional(),
      txSignature: z.string().optional(),
    })
    .optional(),
  /** Hostnames onde o site responde além de /p/slug (subdomínio do Farol e domínio próprio). */
  hostnames: z.array(z.string().max(253)).default([]),
  /** Execução do Lançador que criou este projeto. */
  runId: z.string().optional(),
  /** Entra no monitor contínuo (snapshots de mercado e taxas). */
  tracking: z.boolean().default(false),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
}).transform(p => p.mint === USDC_REFERENCE && (p.slug === "farol-demo" || p.stage === "ensaio")
  ? { ...p, mint: "", referenceMint: USDC_REFERENCE } : p);

export type Project = z.infer<typeof ProjectSchema>;
export type ProjectInput = z.input<typeof ProjectSchema>;

export function isRehearsal(p: Project) {
  return p.stage === "ensaio" || p.slug === "farol-demo" || p.mint === USDC_REFERENCE || p.referenceMint === USDC_REFERENCE;
}

type ReceiptRun = { id: string; slug: string; steps: { id: string; output: Record<string, unknown> }[] };
function matchingReceipt(p: Project, run?: ReceiptRun | null) {
  const l = p.launch;
  const receipt = run?.steps.find((s) => s.id === "lancamento")?.output;
  if (isRehearsal(p) || (p.stage !== "lancado" && p.stage !== "encerrado") || !p.mint || !l || l.venue !== "meteora-dbc" ||
      !l.configAddress || !l.poolAddress || !l.txSignature || !run || run.slug !== p.slug ||
      !receipt || receipt.mint !== p.mint || receipt.poolAddress !== l.poolAddress ||
      receipt.configAddress !== l.configAddress || (receipt.signatures as { pool?: string } | undefined)?.pool !== l.txSignature) return null;
  return { mint: p.mint, pool: l.poolAddress, config: l.configAddress, signature: l.txSignature };
}

/** Cruzar com o recibo persistido pelo lançador; mint/etapa editáveis não provam titularidade. */
export function confirmedMarket(p: Project, run?: ReceiptRun | null) {
  return run && run.id === p.runId ? matchingReceipt(p, run) : null;
}

export function claimRegistration(p: Project, runs: ReceiptRun[]) {
  const same = runs.filter(r => r.slug === p.slug);
  const run = p.runId ? same.find(r => r.id === p.runId) : same.length === 1 ? same[0] : null;
  // Sem runId no arquivo antigo, exige uma única execução do slug E a mesma
  // identidade/assinatura em ambos os arquivos; não cria um vínculo no cadastro.
  const proof = matchingReceipt(p, run);
  const conflict = !!run?.steps.find(s => s.id === "lancamento")?.output.mint && !proof;
  const l = p.launch;
  const legacy = !p.runId && !same.length && !isRehearsal(p) && p.mint && l?.venue === "meteora-dbc" && l.poolAddress && l.configAddress && l.txSignature
    ? { mint: p.mint, pool: l.poolAddress, config: l.configAddress, signature: l.txSignature } : null;
  return { run, proof, legacy, conflict };
}

export function canonicalSite(p: Project, panelUrl: string) {
  const fallback = `${panelUrl.replace(/\/+$/, "")}/p/${p.slug}`;
  if (!isRehearsal(p) && p.links.site) {
    try {
      const u = new URL(p.links.site);
      if (u.protocol === "https:" && !u.username && !u.password) return p.links.site;
    } catch { /* Registros legados sem URL utilizável. */ }
  }
  const host = p.hostnames.find((h) => /^(?:[a-z\d-]+\.)+[a-z]{2,}$/i.test(h));
  return host ? `https://${host}` : fallback;
}

export const STAGE_LABEL: Record<Project["stage"], string> = {
  descoberta: "Descoberta",
  comunidade: "Comunidade sem token",
  ensaio: "Ensaio técnico",
  lancado: "Lançado",
  encerrado: "Encerrado",
};

export const ROLE_LABEL: Record<z.infer<typeof WalletRole>, string> = {
  equipe: "Equipe",
  tesouraria: "Tesouraria",
  vesting: "Vesting",
  liquidez: "Liquidez",
  marketing: "Marketing",
  operacao: "Operação",
};
