import { createHash, createHmac, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Keypair } from "@solana/web3.js";
import { z } from "zod";
import { dataPath } from "../jsonstore";

export type Phase = "config" | "pool";
export class LaunchPending extends Error {}
export class LaunchConflict extends Error {}
export class LaunchRejected extends Error {}
const pub = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const attempt = z.object({
  signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/),
  blockhash: pub, lastValidBlockHeight: z.number().int().nonnegative(),
  state: z.enum(["pending", "confirmed", "failed", "expired"]),
});
const record = z.object({
  version: z.literal(1), owner: z.string(), genesis: z.string(), termsHash: z.string().regex(/^[a-f0-9]{64}$/),
  payer: pub, treasury: pub, metadataUri: z.string().url(),
  configAddress: pub, mint: pub, poolAddress: pub,
  config: attempt.optional(), pool: attempt.optional(), registeredAt: z.string().optional(),
});
export type LaunchRecord = z.infer<typeof record>;
export type Attempt = z.infer<typeof attempt>;
export const digest = (s: string) => createHash("sha256").update(s).digest("hex");

// HMAC usa a semente ed25519 de alta entropia já cifrada no cofre, nunca uma
// senha humana. Os rótulos e o namespace são separados; nada privado vai ao WAL.
export function launchKeys(creator: Keypair, namespace: string) {
  const key = (label: Phase) => Keypair.fromSeed(createHmac("sha256", creator.secretKey.subarray(0, 32))
    .update(JSON.stringify(["atlas/dbc/signers/v1", namespace, label])).digest());
  return { config: key("config"), baseMint: key("pool") };
}

async function syncDir(dir: string) {
  // Windows não oferece fsync de diretório via Node. O conteúdo é sincronizado
  // antes da publicação; em POSIX sincronizamos também a entrada de diretório.
  if (process.platform === "win32") return;
  const fd = await fs.open(dir, "r");
  try { await fd.sync(); } finally { await fd.close(); }
}

export async function openLaunchJournal(namespace: string) {
  // Um diretório único e revisões imutáveis: link(2) publica sem substituir.
  // Um worker atrasado não consegue enviar depois de perder o compare-and-swap.
  const dir = dataPath("launch-journal");
  const prefix = digest(namespace) + "-";
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await syncDir(path.dirname(dir));
  const revisions = (await fs.readdir(dir)).filter(n => n.startsWith(prefix) && n.endsWith(".json")).sort();
  const filename = (rev: number) => prefix + String(rev).padStart(10, "0") + ".json";
  if (revisions.some((f, index) => f !== filename(index + 1))) throw new LaunchConflict("Diário de lançamento incompleto; concilie antes de continuar.");
  let rev = revisions.length;
  let current = rev ? record.parse(JSON.parse(await fs.readFile(path.join(dir, filename(rev)), "utf8"))) : null;
  return {
    get current() { return current; },
    async save(value: LaunchRecord) {
      const next = record.parse(value);
      const tmp = path.join(dir, `${prefix}${randomUUID()}.tmp`);
      const fd = await fs.open(tmp, "wx", 0o600);
      try {
        try { await fd.writeFile(JSON.stringify(next)); await fd.sync(); } finally { await fd.close(); }
        try { await fs.link(tmp, path.join(dir, filename(rev + 1))); }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new LaunchPending("Outra execução avançou o lançamento. Repita para conciliar.");
          throw e;
        }
        await syncDir(dir);
        rev++;
        current = next;
      } finally { await fs.unlink(tmp); }
    },
  };
}

export type LaunchJournal = Awaited<ReturnType<typeof openLaunchJournal>>;
export function recordedLaunch(r: LaunchRecord) {
  if (r.config?.state !== "confirmed" || r.pool?.state !== "confirmed") return null;
  return { mint: r.mint, configAddress: r.configAddress, poolAddress: r.poolAddress,
    signatures: { config: r.config.signature, pool: r.pool.signature } };
}
