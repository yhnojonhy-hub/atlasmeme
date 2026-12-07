import { promises as fs } from "node:fs";
import { Connection, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { DYNAMIC_BONDING_CURVE_PROGRAM_ID } from "@meteora-ag/dynamic-bonding-curve-sdk";
import { rpcUrl } from "./adapters/solana";
import { dataPath, readJson, withFileLock, writeJson } from "./jsonstore";
import { digest, type LaunchRecord } from "./launcher/launch-journal";
import type { Run } from "./launcher/types";
import { solFromLamports, valueUsd, type Cost } from "./ledger";
import { isRehearsal, type Project } from "./projects/schema";

type Target = { phase: "config" | "pool"; signature: string; account: string; payer: string; at: string };
const sig = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const failedRead = new Map<string, number>();
const nonnegative = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** Nada é lançado pelo orçamento do brief. O débito, a tarifa e o SOL nas contas
 * criadas vêm da mesma transação; outros débitos (ex.: Metaplex) não viram rent. */
export function launchCostReceipt(t: Target, tx: ParsedTransactionWithMeta, rate: number | null, observedAt: number): Cost[] | null {
  const { meta, transaction: tr } = tx;
  const keys = tr.message.accountKeys.map((k) => String(k.pubkey));
  if (!meta || tr.signatures[0] !== t.signature || keys[0] !== t.payer || !keys.includes(t.account) ||
      !tr.message.instructions.some((i) => i.programId.equals(DYNAMIC_BONDING_CURVE_PROGRAM_ID)) ||
      !nonnegative(meta.preBalances[0]) || !nonnegative(meta.postBalances[0]) || !nonnegative(meta.fee)) return null;
  const debit = BigInt(meta.preBalances[0]) - BigInt(meta.postBalances[0]);
  const fee = BigInt(meta.fee);
  if (debit < fee || (meta.err && debit !== fee)) return null;
  let rent = BigInt(0);
  const seen = new Set<string>();
  for (const ix of meta.err ? [] : [...tr.message.instructions, ...(meta.innerInstructions ?? []).flatMap((i) => i.instructions)]) {
    if (!("parsed" in ix) || ix.program !== "system" || !["createAccount", "createAccountWithSeed"].includes(ix.parsed?.type)) continue;
    const info = ix.parsed.info, index = keys.indexOf(info.newAccount);
    if (info.source !== t.payer || !nonnegative(info.lamports) || !(info.space > 0) || index < 0 ||
        meta.preBalances[index] !== 0 || meta.postBalances[index] !== info.lamports || seen.has(info.newAccount)) continue;
    rent += BigInt(info.lamports); seen.add(info.newAccount);
  }
  const other = debit - fee - rent;
  if (other < BigInt(0)) return null;
  const atMs = tx.blockTime == null ? null : tx.blockTime * 1000;
  const at = atMs === null ? t.at : new Date(atMs).toISOString();
  // Não usar o preço de hoje para o lançamento de ontem.
  const contemporaneous = atMs !== null && Math.abs(observedAt - atMs) <= 60_000 ? rate : null;
  const row = (key: string, label: string, n: bigint): Cost => ({
    sourceKey: `launch:${t.signature}:${key}`, signature: t.signature, item: `${label} (${t.phase})`,
    lamports: String(n), usd: valueUsd(solFromLamports(String(n)), contemporaneous), at,
  });
  return [row("fee", "Tarifa da rede no lançamento", fee),
    ...(rent > BigInt(0) ? [row("rent", "Depósito nas contas criadas (rent)", rent)] : []),
    ...(other > BigInt(0) ? [row("other", "Outros débitos do lançamento não discriminados", other)] : [])];
}

/** O WAL de lançamento é imutável. Ler também as revisões anteriores para que
 * uma tentativa rejeitada (com tarifa) não desapareça ao receber nova assinatura. */
async function targets(project: Project, runs: Run[]) {
  const refs = new Map<string, Target>();
  const add = (phase: Target["phase"], signature: unknown, account: unknown, run: Run) => {
    const payer = run.steps.find((s) => s.id === "carteiras")?.output.creator;
    if (typeof signature === "string" && sig.test(signature) && typeof account === "string" && typeof payer === "string") {
      refs.set(signature, { phase, signature, account, payer, at: run.createdAt });
    }
  };
  for (const run of runs) {
    const step = run.steps.find((s) => s.id === "lancamento"), o = step?.output;
    const signatures = o?.signatures as { config?: unknown; pool?: unknown } | undefined;
    add("config", signatures?.config, o?.configAddress, run); add("pool", signatures?.pool, o?.poolAddress, run);
    for (const line of step?.log ?? []) {
      const m = /\bConfig ([1-9A-HJ-NP-Za-km-z]+) \(tx ([1-9A-HJ-NP-Za-km-z]+)\)/.exec(line);
      if (m) add("config", m[2], m[1], run);
      const pool = /\bPool ([1-9A-HJ-NP-Za-km-z]+) · mint ([1-9A-HJ-NP-Za-km-z]+) \(tx ([1-9A-HJ-NP-Za-km-z]+)\)/.exec(line);
      if (pool) add("pool", pool[3], pool[1], run);
    }
    // O cadastro editável sozinho não identifica o custo. Sem recibo na execução
    // ou no diário abaixo, a linha do projeto permanece "a conciliar".
  }
  const dir = dataPath("launch-journal"), prefix = digest(`project:${project.slug}`) + "-";
  const files = await fs.readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [] as string[];
    throw e;
  });
  for (const f of files.filter((n) => n.startsWith(prefix) && n.endsWith(".json")).sort()) {
    const j = await readJson<LaunchRecord | null>(dataPath("launch-journal", f), null);
    const r = j && runs.find((r) => r.id === j.owner);
    if (!j || !r) continue;
    for (const phase of ["config", "pool"] as const) {
      const a = j[phase];
      if (a?.state === "expired") refs.delete(a.signature);
      else if (a) add(phase, a.signature, phase === "config" ? j.configAddress : j.poolAddress, r);
    }
  }
  return [...refs.values()];
}

/** Importação somente leitura na rede, persistente e idempotente por assinatura. */
export async function projectLaunchCosts(p: Project, runs: Run[], rate: number | null): Promise<Cost[]> {
  if (isRehearsal(p)) return [];
  const wanted = runs.length ? await targets(p, runs) : [];
  const missing: Cost[] = [];
  if (p.launch?.venue === "meteora-dbc" && p.launch.txSignature) {
    for (const phase of ["config", "pool"] as const) {
      const account = phase === "config" ? p.launch.configAddress : p.launch.poolAddress;
      if (!wanted.some((t) => t.phase === phase && t.account === account)) missing.push({
        item: `Débito de ${phase} sem identificação suficiente para conciliar`, usd: null,
        at: p.launch.launchedAt ?? p.createdAt ?? "", sourceKey: `launch:${p.launch.txSignature}:${phase}:unknown`,
      });
    }
  }
  if (!wanted.length) return missing;
  const file = dataPath("ledger", `${p.slug}-launch.json`);
  return withFileLock(file, async () => {
    const cached = await readJson<Record<string, Cost[]>>(file, {});
    const rows: Cost[] = [...missing];
    let dirty = false;
    for (const target of wanted) {
      let costs = cached[target.signature];
      if (!costs && (failedRead.get(target.signature) ?? 0) <= Date.now()) {
        const c = new Connection(rpcUrl(), "finalized");
        const now = Date.now();
        const tx = await c.getParsedTransaction(target.signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 }).catch(() => null);
        const receipt = tx && launchCostReceipt(target, tx, rate, now);
        if (receipt) { costs = cached[target.signature] = receipt; dirty = true; failedRead.delete(target.signature); }
        else failedRead.set(target.signature, Date.now() + 60_000);
      }
      rows.push(...(costs ?? [{ item: `Débito do lançamento a conciliar (${target.phase})`, signature: target.signature, sourceKey: `launch:${target.signature}:pending`, at: target.at, usd: null }]));
    }
    if (dirty) await writeJson(file, cached);
    return rows;
  });
}
