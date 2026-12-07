import type { Snapshot } from "./store";

export function validSlot(slot: number | null | undefined): slot is number {
  return slot != null && Number.isSafeInteger(slot) && slot >= 0;
}

/** Mesma interpretação para API, financeiro e painel (inclusive resposta antiga
 * em cache). Um primeiro snapshot pode comprovar o estado, mas não uma transição. */
export function observedPhase(s?: Snapshot | null) {
  const dbc = !!s?.chainReadAt && Number.isFinite(Date.parse(s.chainReadAt)) &&
    !!s.dbcPool && !!s.dbcConfig && validSlot(s.dbcSlot);
  const damm = dbc && s.phase === "damm-v2" && !!s.poolAddress && s.migrated === true && validSlot(s.dammSlot);
  const curve = dbc && ((s.phase === "dbc" && s.poolAddress === s.dbcPool) || s.phase === "migracao");
  return {
    curveProgress: curve ? s.curveProgress ?? null : null,
    curveComplete: curve || damm ? s.curveComplete ?? null : null,
    migrated: damm ? true : curve ? false : null,
    lpLockVerified: damm && typeof s.lpLockVerified === "boolean" ? s.lpLockVerified : null,
  };
}
