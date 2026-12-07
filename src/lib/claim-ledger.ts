import type { ClaimCallbacks, ClaimIntent as WireIntent, ClaimReceipt as WireReceipt, ClaimResolution } from "./adapters/meteora-claim-receipt";
import { dataPath, withFileLock } from "./jsonstore";
import { cashLedger, lamports, needsReconciliation, solFromLamports, sumLamports, type ClaimIntent, type ClaimRecord } from "./ledger";
import { getTrack, saveClaim, startTrack } from "./tracker/store";

type Resolution = ClaimResolution | { status: "failed"; error: string; networkFeeLamports?: string };
export type ClaimDriver = {
  send: (callbacks: Required<ClaimCallbacks>) => Promise<unknown>;
  resolve: (i: WireIntent, retrySameSignature: boolean) => Promise<Resolution>;
};

function identity(i: WireIntent): ClaimIntent {
  return { signature: i.signature, wallet: i.recipient, role: i.role, phase: i.source, pool: i.pool, position: i.position, lastValidBlockHeight: i.lastValidBlockHeight };
}

function confirmed(i: WireIntent, r: WireReceipt) {
  if (r.signature !== i.signature || r.mint !== i.mint || r.pool !== i.pool || r.position !== i.position ||
      r.recipient !== i.recipient || r.role !== i.role || r.source !== i.source || r.quoteVault !== i.quoteVault) {
    throw new Error("Recibo não corresponde à intenção assinada.");
  }
  const gross = BigInt(lamports(r.receivedLamports)), fee = BigInt(lamports(r.networkFeeLamports));
  // O adaptador verifica as instruções: há apenas claim, ATAs e criação/fechamento
  // da conta WSOL temporária. Seu aluguel se anula; a diferença é rent líquido retido.
  const rent = gross - fee - BigInt(r.walletDeltaLamports);
  if (rent < BigInt(0)) throw new Error("Delta da carteira incompatível com o recibo.");
  return { ...identity(i), status: "confirmed" as const, slot: r.slot, walletDeltaLamports: r.walletDeltaLamports, grossLamports: gross.toString(), networkFeeLamports: fee.toString(), rentLamports: rent.toString() };
}

/** Erro de transporte, gravação parcial ou reinício: qualquer assinatura incerta
 * é conciliada SEM criar uma nova ordem. A resposta só expõe assinaturas e números.
 */
export function settleProjectClaims(slug: string, mint: string, rate: number | null, driver: ClaimDriver, reconcileOnly = false) {
  return withFileLock(dataPath("claim-operations", slug), async () => {
    await startTrack(slug, mint);
    const track = await getTrack(slug);
    const outstanding = (track?.claimLedger ?? []).filter(needsReconciliation);
    const touched = new Set<string>();
    let problem: string | null = null;
    const remember = async (intent: WireIntent) => {
      if (intent.mint !== mint) throw new Error("Mint da intenção divergente.");
      await saveClaim(slug, { ...identity(intent), intent }, rate);
      touched.add(intent.signature);
    };
    const record = async (r: WireReceipt) => {
      const old = (await getTrack(slug))?.claimLedger?.find((c) => c.signature === r.signature);
      if (!old?.intent) throw new Error("Recibo sem intenção persistida.");
      await saveClaim(slug, confirmed(old.intent, r), old.solUsd);
      touched.add(r.signature);
    };
    async function reconcile(rows: ClaimRecord[]) {
      for (const row of rows) {
        touched.add(row.signature);
        try {
          if (!row.intent || row.intent.mint !== mint || row.intent.signature !== row.signature ||
              row.intent.recipient !== row.wallet || row.intent.role !== row.role || row.intent.source !== row.phase ||
              (row.pool && row.pool !== row.intent.pool) || (row.position && row.position !== row.intent.position))
            throw new Error("Intenção de conciliação ausente ou divergente.");
          const resolution = await driver.resolve(row.intent, outstanding.length > 0 && row.status === "pending");
          if (resolution.status === "confirmed") await record(resolution.receipt);
          else if (resolution.status === "failed") {
            const fee = "networkFeeLamports" in resolution ? resolution.networkFeeLamports ?? null : null;
            await saveClaim(slug, { ...identity(row.intent), status: "failed", grossLamports: "0", rentLamports: "0", networkFeeLamports: fee, walletDeltaLamports: fee === null ? undefined : String(-BigInt(fee)) }, row.solUsd);
            problem = "Transação rejeitada pela rede.";
          } else {
            problem = resolution.status === "expired-unseen" ? "Blockhash expirado sem prova de inclusão ou rejeição. Confira a assinatura em um RPC com histórico." : "Assinatura aguardando confirmação.";
          }
        } catch { problem = "Conciliação indisponível. A assinatura original foi preservada."; }
      }
    }

    if (outstanding.length) await reconcile(outstanding);
    // Valor da tarifa de uma assinatura definitivamente rejeitada pode depender de
    // RPC de arquivo. Isso não torna ambígua a rejeição nem bloqueia o próximo resgate.
    const onlyResolution = reconcileOnly || outstanding.some((r) => r.status === "pending");
    if (!onlyResolution) {
      try { await driver.send({ beforeSend: remember, afterConfirmed: record }); }
      catch {
        // Não ecoar erro de SDK/RPC: pode conter o URL autenticado ou a transação assinada.
        problem = "Nem todas as etapas do resgate foram concluídas.";
        const rows = (await getTrack(slug))?.claimLedger ?? [];
        await reconcile(rows.filter((r) => touched.has(r.signature) && needsReconciliation(r)));
      }
    }
    const rows = ((await getTrack(slug))?.claimLedger ?? []).filter((c) => touched.has(c.signature));
    const received = rows.filter((c) => c.status === "confirmed");
    const cash = cashLedger([], received);
    const forRole = (role: ClaimRecord["role"]) => solFromLamports(sumLamports(received.filter((r) => r.role === role).map((r) => r.grossLamports))!);
    const pending = rows.filter(needsReconciliation).length;
    const partial = !!problem || pending > 0 || rows.some((r) => r.status === "failed");
    return {
      status: partial ? (received.length ? "partial" : pending ? "pending" : "failed") : "complete",
      reconciled: onlyResolution, pending, error: problem,
      sol: solFromLamports(cash.claimedLamports!), usd: cash.claimedUsd, receivedLamports: cash.claimedLamports,
      creatorSol: forRole("creator"), partnerSol: forRole("partner"),
      creator: received.findLast((r) => r.role === "creator")?.signature, partner: received.findLast((r) => r.role === "partner")?.signature,
      receipts: rows.map(receiptView),
    };
  });
}

/** Lista positiva: não serializar intenção nem transação assinada, mesmo para o administrador. */
export function receiptView({ signature, wallet, phase, role, pool, position, status, slot, walletDeltaLamports, grossLamports, networkFeeLamports, rentLamports, at, settledAt }: ClaimRecord) {
  return { signature, wallet, phase, role, pool, position, status, slot, walletDeltaLamports, grossLamports, networkFeeLamports, rentLamports, at, settledAt };
}
