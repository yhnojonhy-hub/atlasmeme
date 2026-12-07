import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { dataPath, readJson, withFileLock } from "./jsonstore";
import { applyClaim, type ClaimIntent, type ClaimReceipt, type ClaimRecord } from "./ledger";

// Separado dos snapshots: o monitor compacta os dados de mercado e nunca deve
// reescrever a intenção assinada nem apagar uma baixa já feita pelo resgate.
const dir = () => dataPath("ledger", "claims");
const file = (slug: string) => path.join(dir(), `${slug}.json`);
export function readClaimJournal(slug: string, legacy: ClaimRecord[] = []) {
  return readJson<ClaimRecord[]>(file(slug), legacy);
}

export async function persistClaim(slug: string, input: ClaimIntent | ClaimReceipt, rate: number | null, legacy: ClaimRecord[] = []) {
  return withFileLock(file(slug), async () => {
    const old = await readClaimJournal(slug, legacy);
    const next = applyClaim(old, input, rate, new Date().toISOString());
    await fs.mkdir(dir(), { recursive: true, mode: 0o700 });
    const tmp = `${file(slug)}.${randomUUID()}.tmp`;
    const fd = await fs.open(tmp, "wx", 0o600);
    try {
      try { await fd.writeFile(JSON.stringify(next)); await fd.sync(); } finally { await fd.close(); }
      await fs.rename(tmp, file(slug));
      if (process.platform !== "win32") {
        const handle = await fs.open(dir(), "r");
        try { await handle.sync(); } finally { await handle.close(); }
      }
    } finally { await fs.rm(tmp, { force: true }); }
    return next;
  });
}
