import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Mark } from "@/components/Logo";
import { MarketView } from "@/components/MarketView";
import { TrackPanel } from "@/components/TrackPanel";
import { Pill, Section } from "@/components/ui";
import { fmt } from "@/lib/format";
import { PUBLIC_URL } from "@/lib/env";
import { getRun } from "@/lib/launcher/store";
import { canonicalSite, confirmedMarket, isRehearsal, ROLE_LABEL, STAGE_LABEL, USDC_REFERENCE } from "@/lib/projects/schema";
import { getProject } from "@/lib/projects/store";
import { readProjectMarket } from "@/lib/tracker/monitor";
import { validSlot } from "@/lib/tracker/phase-evidence";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const p = await getProject(slug);
  if (!p) return { title: "Projeto não encontrado" };
  const canonical = canonicalSite(p, PUBLIC_URL);
  const title = `${p.name} ($${p.ticker})${isRehearsal(p) ? " — ensaio" : ""}`;
  return { title, description: p.tagline, alternates: { canonical }, openGraph: { url: canonical, title, description: p.tagline } };
}

export default async function ProjectSite({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const p = await getProject(slug);
  if (!p) notFound();

  const demo = isRehearsal(p);
  const market = confirmedMarket(p, !demo && p.runId ? await getRun(p.runId) : null);
  const reading = market ? await readProjectMarket(market.mint, p.launch) : null;
  const phase = reading?.response.market;
  const tradeUrl = phase?.poolAddress && (phase.phase === "dbc" || phase.phase === "damm-v2")
    ? `https://www.meteora.ag/${phase.phase === "dbc" ? "dbc" : "dammv2"}/${phase.poolAddress}` : null;
  const lock = phase?.phase === "damm-v2" && phase.phaseReadAt && validSlot(phase.dbcSlot) && validSlot(phase.dammSlot) && typeof reading?.chain?.lpLockVerified === "boolean"
    ? `${reading.chain.lpLockVerified ? "Bloqueio permanente confirmado" : "Bloqueio integral não constatado"} na leitura DAMM v2, slot ${phase.dammSlot} (${phase.phaseReadAt}).`
    : "Sem comprovação de lock na leitura disponível.";
  const mint = !demo && p.mint;
  const links = demo ? [] : Object.entries(p.links).filter(([, v]) => v && /^https?:\/\//i.test(v)) as [string, string][];

  return (
    <div className="min-h-dvh" style={{ ["--accent" as string]: p.accent }}>
      <header className="border-b border-line bg-paper">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-5 py-4">
          <div className="flex items-center gap-3">
            <span className="grid h-10 w-10 place-items-center rounded-xl text-lg font-bold text-ink" style={{ backgroundColor: p.accent }}>
              {p.ticker.slice(0, 2)}
            </span>
            <div>
              <div className="display text-lg font-bold leading-tight">{p.name}</div>
              <div className="text-xs text-mist">${p.ticker} · Solana</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Pill tone="tide">{demo ? "Ensaio técnico" : !market && p.stage === "lancado" ? "Lançamento declarado" : STAGE_LABEL[p.stage]}</Pill>
            <Link href={PUBLIC_URL} className="hidden items-center gap-1 text-xs text-mist sm:inline-flex" title="Publicado com o AtlasMeme">
              <Mark size={18} /> AtlasMeme
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-12 px-5 py-10">
        {p.stage === "encerrado" && <p className="card p-4">Operação encerrada pela equipe. O histórico continua público; esta ação não fecha o pool, não vende tokens nem movimenta fundos.</p>}
        <section>
          <h1 className="display text-4xl font-bold leading-tight sm:text-5xl">{p.tagline || p.name}</h1>
          {p.about && <p className="mt-4 max-w-2xl whitespace-pre-line text-ink-soft">{p.mint === USDC_REFERENCE || p.referenceMint ? "O USDC foi usado como referência técnica; não foi emitido por este projeto." : p.about}</p>}
          {links.length > 0 && (
            <div className="mt-5 flex flex-wrap gap-2">
              {links.map(([k, v]) => (
                <a key={k} href={v} target="_blank" rel="noreferrer" className="btn btn-ghost text-sm">
                  {k === "x" ? "X" : k[0].toUpperCase() + k.slice(1)}
                </a>
              ))}
            </div>
          )}
        </section>

        <Section title="Token" lead={demo ? "Ensaio de publicação. Esta página não oferece um token para negociação." : mint ? "A identidade técnica é o endereço do mint, não o nome." : "Ainda sem token próprio publicado."}>
          {demo ? <div className="card p-5 text-sm">Dados ilustrativos, não um lançamento. Nenhum mercado próprio confirmado.</div> : mint ? (
            <>
              <div className="card flex flex-wrap items-center justify-between gap-3 p-4">
                <div>
                  <div className="text-xs text-mist">{market ? "Mint confirmado no lançamento" : "Mint declarado pelo responsável; mercado não confirmado"}</div>
                  <div className="mono">{mint}</div>
                </div>
                <div className="flex gap-2 text-sm">
                  <a className="underline" href={`https://solscan.io/token/${p.mint}`} target="_blank" rel="noreferrer">
                    Solscan
                  </a>
                  {tradeUrl && <a className="underline" href={tradeUrl} target="_blank" rel="noreferrer">Abrir negociação no pool do projeto</a>}
                </div>
              </div>
              {market && <MarketView mint={market.mint} />}
              {market && p.launch && (
                <p className="text-xs text-mist">
                  Lançado na Meteora DBC em {p.launch.launchedAt ? new Date(p.launch.launchedAt).toLocaleString("pt-BR") : "—"} · taxa {p.launch.tradingFeeBps / 100}% por negociação ·{" "}
                  <a className="underline" href={`https://solscan.io/account/${p.launch.poolAddress}`} target="_blank" rel="noreferrer">
                    pool
                  </a>
                  {p.launch.txSignature && (
                    <>
                      {" · "}
                      <a className="underline" href={`https://solscan.io/tx/${p.launch.txSignature}`} target="_blank" rel="noreferrer">
                        transação
                      </a>
                    </>
                  )}
                </p>
              )}
              {market && p.tracking && <TrackPanel slug={p.slug} publicView />}
            </>
          ) : (
            <div className="card p-5 text-sm text-ink-soft">
              Plataforma prevista: <strong>{p.launchpad === "nenhum" ? "ainda não definida" : p.launchpad}</strong>. Quando o token for lançado, o mint entra aqui e esta seção passa a ler preço, liquidez e autoridades ao vivo.
            </div>
          )}
        </Section>

        {!demo && <>
        <Section title="Tesouraria e carteiras da equipe" lead="Carteiras declaradas pelo responsável e identificadas por função.">
          {p.wallets.length === 0 ? (
            <div className="card p-5 text-sm text-mist">Nenhuma carteira declarada ainda.</div>
          ) : (
            <div className="card overflow-x-auto">
              <table className="data">
                <thead>
                  <tr>
                    <th>Função</th>
                    <th>Rótulo</th>
                    <th>Endereço</th>
                    <th>Evidência</th>
                  </tr>
                </thead>
                <tbody>
                  {p.wallets.map((w) => (
                    <tr key={w.address}>
                      <td>
                        <Pill tone={w.role === "tesouraria" ? "tide" : w.role === "equipe" ? "beam" : "neutral"}>{ROLE_LABEL[w.role]}</Pill>
                      </td>
                      <td>{w.label || "—"}</td>
                      <td>
                        <a className="mono underline-offset-2 hover:underline" href={`https://solscan.io/account/${w.address}`} target="_blank" rel="noreferrer">
                          {w.address}
                        </a>
                      </td>
                      <td>
                        {w.evidenceUrl ? (
                          <a className="underline" href={w.evidenceUrl} target="_blank" rel="noreferrer">
                            abrir
                          </a>
                        ) : (
                          <span className="text-mist">pendente</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        <Section title="Oferta e alocações" lead={`Oferta total declarada: ${fmt.num(p.supply.total)} tokens.`}>
          <div className="card p-5">
            <div className="flex h-4 overflow-hidden rounded-full bg-foam-2">
              {p.supply.allocations.map((a, i) => (
                <div key={a.name} style={{ width: `${a.pct}%`, backgroundColor: i % 3 === 0 ? "var(--tide)" : i % 3 === 1 ? p.accent : "var(--ink-soft)" }} title={`${a.name}: ${a.pct}%`} />
              ))}
            </div>
            <ul className="mt-4 grid gap-2 sm:grid-cols-2">
              {p.supply.allocations.map((a) => (
                <li key={a.name} className="flex items-start justify-between gap-3 rounded-lg bg-foam px-3 py-2 text-sm">
                  <span>
                    <span className="font-medium">{a.name}</span>
                    {a.vesting && <span className="block text-xs text-mist">{a.vesting}</span>}
                  </span>
                  <span className="num font-semibold">{a.pct}%</span>
                </li>
              ))}
            </ul>
          </div>
        </Section>

        <Section title="Políticas declaradas" lead="O plano da equipe não é prova de execução. Autoridades reais dependem da leitura do mint; a criação do pool não comprova o bloqueio da liquidez.">
          <dl className="grid gap-3 sm:grid-cols-2">
            {[
              ["Autoridade de emissão (declaração)", mint ? p.policies.mintAuthority.replace("nao-informada", "não informada") : "Sem mint; não observada."],
              ["Autoridade de congelamento (declaração)", mint ? p.policies.freezeAuthority.replace("nao-informada", "não informada") : "Sem mint; não observada."],
              ["Política prevista de liquidez", p.launch?.venue === "meteora-dbc" ? "A configuração prevê bloqueio permanente da liquidez migrada para DAMM v2, se houver graduação." : p.policies.liquidity || "Não informada."],
              ["Bloqueio observado na rede", lock],
              ["Vendas da equipe", p.policies.teamSales || "não informada"],
              ["Uso das taxas do criador", p.policies.feesUse || "não informado"],
            ].map(([t, d]) => (
              <div key={t} className="card p-4">
                <dt className="text-sm text-mist">{t}</dt>
                <dd className="mt-1 text-sm">{d}</dd>
              </div>
            ))}
          </dl>
        </Section>
        </>}

        <Section title="Avisos">
          <ul className="card list-disc space-y-1 p-5 pl-9 text-sm text-ink-soft">
            {(demo ? ["Ensaio sem oferta de compra ou venda. Valores, alocações e ativos de referência não são posições do projeto."] : p.disclosures).map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        </Section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-5 py-6 text-xs text-mist">
          <span>
            Atualizado em {p.updatedAt ? new Date(p.updatedAt).toLocaleDateString("pt-BR") : "—"} · publicado com{" "}
            <Link href={PUBLIC_URL} className="underline">
              AtlasMeme
            </Link>
          </span>
          <span>Dados de terceiros podem atrasar; a hora da leitura aparece ao lado de cada número.</span>
        </div>
      </footer>
    </div>
  );
}
