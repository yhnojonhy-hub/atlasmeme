import {
  CP_AMM_PROGRAM_ID, CpAmm, derivePoolAuthority, derivePositionAddress,
  derivePositionNftAccount, deriveTokenVaultAddress, getTokenProgram, getUnClaimLpFee,
  type PoolState, type PositionState,
} from "@meteora-ag/cp-amm-sdk";
import {
  DAMM_V2_MIGRATION_FEE_ADDRESS, deriveDammV2PoolAddress, MigrationOption, type PoolConfig,
} from "@meteora-ag/dynamic-bonding-curve-sdk";
import { NATIVE_MINT, TOKEN_2022_PROGRAM_ID, unpackAccount, unpackMint } from "@solana/spl-token";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import BN from "bn.js";

type Info = AccountInfo<Buffer> | null;
export type FeeRole = "creator" | "partner";
export type DammPosition = {
  position: string; nftMint: string; nftAccount: string; owner: string; role: FeeRole | null;
  permanent: string; vested: string; unlocked: string;
  unclaimedQuoteLamports: string; claimedQuoteLamports: string; unclaimedBaseUnits: string;
};
export type DammEvidence = {
  pool: string; config: string; slot: number; liquidity: string; permanent: string;
  program: string; baseMint: string; quoteMint: string; baseVault: string; quoteVault: string;
  totalLpQuoteLamports: string; totalProtocolQuoteLamports: string;
  /** O contador histórico segue o NFT quando ele muda de titular; não é caixa recebido pela carteira atual. */
  claimedScope: "position-lifetime";
  positions: DammPosition[] | null; lpLockVerified: boolean | null; problem?: string;
};

export class DammProofError extends Error {}
export const proofProblem = (e: unknown) => e instanceof DammProofError ? e.message : "Não foi possível verificar as contas DAMM no RPC.";
function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new DammProofError(message);
}
function decode<T>(cp: CpAmm, name: string, a: Info): T {
  assert(a && a.owner.equals(CP_AMM_PROGRAM_ID) && !a.executable, `Conta DAMM ${name} ausente ou de outro programa.`);
  return cp._program.coder.accounts.decode(name, a.data);
}
function nftHolder(key: PublicKey, a: Info, mint: PublicKey) {
  if (!a) return null;
  const token = unpackAccount(key, a, TOKEN_2022_PROGRAM_ID);
  return token.isInitialized && token.mint.equals(mint) && token.amount === BigInt(1) ? token.owner : null;
}

// Uma prova de lock não deve somar numeradores e denominador de slots diferentes.
async function snapshot(c: Connection, addresses: PublicKey[]) {
  const keys = [...new Map(addresses.map(k => [k.toBase58(), k])).values()];
  const batches = await Promise.all(Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) =>
    c.getMultipleAccountsInfoAndContext(keys.slice(i * 100, i * 100 + 100), "confirmed")));
  const slot = batches[0].context.slot;
  assert(batches.every(b => b.context.slot === slot), "Contas observadas em slots diferentes; repetir leitura.");
  const accounts = batches.flatMap(b => b.value);
  const map = new Map(keys.map((k, i) => [k.toBase58(), accounts[i]]));
  return { slot, get: (k: PublicKey) => map.get(k.toBase58()) ?? null };
}

/** Migrado só quando o marcador DBC foi observado pelo chamador e este pool canônico existe. */
export async function inspectDamm(c: Connection, mint: PublicKey, cfg: PoolConfig, creator: PublicKey) {
  assert(cfg.migrationOption === MigrationOption.MET_DAMM_V2, "Configuração DBC não migra para DAMM v2.");
  const config = DAMM_V2_MIGRATION_FEE_ADDRESS[cfg.migrationFeeOption];
  assert(config && cfg.quoteMint.equals(NATIVE_MINT), "Config DAMM ou moeda de cotação não suportada.");
  const cp = new CpAmm(c);
  const pool = deriveDammV2PoolAddress(config, mint, NATIVE_MINT);
  const va = deriveTokenVaultAddress(mint, pool), vb = deriveTokenVaultAddress(NATIVE_MINT, pool);
  const baseKeys = [pool, va, vb];
  const verifyPool = (snap: Awaited<ReturnType<typeof snapshot>>) => {
    const s = decode<PoolState>(cp, "pool", snap.get(pool));
    assert(s.tokenAMint.equals(mint) && s.tokenBMint.equals(NATIVE_MINT) &&
      s.tokenAVault.equals(va) && s.tokenBVault.equals(vb), "Mints ou cofres não correspondem ao pool DAMM derivado.");
    for (const [k, m, flag] of [[va, mint, s.tokenAFlag], [vb, NATIVE_MINT, s.tokenBFlag]] as const) {
      const vault = unpackAccount(k, snap.get(k), getTokenProgram(flag));
      assert(vault.isInitialized && vault.mint.equals(m) && vault.owner.equals(derivePoolAuthority()), "Cofre DAMM inválido.");
    }
    return s;
  };
  const first = await snapshot(c, baseKeys);
  let state = verifyPool(first);
  const amounts = (s: PoolState) => ({ liquidity: s.liquidity.toString(), permanent: s.permanentLockLiquidity.toString(),
    totalLpQuoteLamports: s.metrics.totalLpBFee.toString(), totalProtocolQuoteLamports: s.metrics.totalProtocolBFee.toString() });
  const evidence: DammEvidence = { pool: pool.toBase58(), config: config.toBase58(), slot: first.slot,
    program: String(CP_AMM_PROGRAM_ID), baseMint: String(mint), quoteMint: String(NATIVE_MINT), baseVault: String(va), quoteVault: String(vb),
    ...amounts(state), claimedScope: "position-lifetime", positions: null, lpLockVerified: null };
  try {
    // GPA com filtro de pool, não um índice externo. O NFT pode ter mudado de token account.
    const rows = await cp.getAllPositionsByPool(pool);
    const entries = await Promise.all(rows.map(async ({ publicKey, account }) => {
      const m = account.nftMint;
      let holderAccount = derivePositionNftAccount(m);
      if (!nftHolder(holderAccount, await c.getAccountInfo(holderAccount, "confirmed"), m)) {
        const { value } = await c.getTokenLargestAccounts(m, "confirmed");
        const holders = value.filter(x => x.amount === "1");
        assert(holders.length === 1, "Não foi possível localizar o titular do NFT DAMM.");
        holderAccount = holders[0].address;
      }
      return { key: publicKey, mint: m, holderAccount };
    }));
    const snap = await snapshot(c, [...baseKeys, ...entries.flatMap(e => [e.key, e.mint, e.holderAccount])]);
    state = verifyPool(snap);
    assert(new Set(entries.map(e => e.key.toBase58())).size === entries.length &&
      state.metrics.totalPosition.eqn(entries.length), "Enumeração de posições DAMM incompleta.");
    const positions = entries.map(({ key, mint: m, holderAccount }): DammPosition => {
      const p = decode<PositionState>(cp, "position", snap.get(key));
      assert(p.pool.equals(pool) && p.nftMint.equals(m) && derivePositionAddress(m).equals(key), "Posição DAMM não canônica.");
      const nft = unpackMint(m, snap.get(m), TOKEN_2022_PROGRAM_ID);
      const owner = nftHolder(holderAccount, snap.get(holderAccount), m);
      assert(nft.isInitialized && nft.decimals === 0 && nft.supply === BigInt(1) && owner, "Titularidade do NFT DAMM não verificada.");
      const f = getUnClaimLpFee(state, p);
      return { position: key.toBase58(), nftMint: m.toBase58(), nftAccount: holderAccount.toBase58(), owner: owner.toBase58(),
        role: owner.equals(cfg.feeClaimer) ? "partner" : owner.equals(creator) ? "creator" : null,
        permanent: p.permanentLockedLiquidity.toString(), vested: p.vestedLiquidity.toString(), unlocked: p.unlockedLiquidity.toString(),
        unclaimedQuoteLamports: f.feeTokenB.toString(), claimedQuoteLamports: p.metrics.totalClaimedBFee.toString(), unclaimedBaseUnits: f.feeTokenA.toString() };
    });
    const locked = positions.reduce((sum, p) => sum.add(new BN(p.permanent)), new BN(0));
    Object.assign(evidence, { slot: snap.slot, ...amounts(state), positions,
      lpLockVerified: state.liquidity.gtn(0) && locked.eq(state.liquidity) && locked.eq(state.permanentLockLiquidity) &&
        positions.every(p => p.vested === "0" && p.unlocked === "0") });
  } catch (e) {
    // Identidade do pool comprovada; titularidade/posição/leitura de taxas indisponíveis, nunca zero.
    evidence.problem = proofProblem(e);
  }
  return { cp, pool, state, evidence };
}
