import Link from "next/link";
import { RiskCalc } from "@/components/RiskCalc";
import { Section } from "@/components/ui";

export const metadata = { title: "Risco" };

const CHECKS = [
  ["Autoridade de emissão", "Revogada e verificável no mint. Revogar emissão não prova liquidez bloqueada."],
  ["Autoridade de congelamento", "Revogada, salvo justificativa publicada."],
  ["Token-2022", "Sem hooks de transferência ou taxa no token, salvo documentado."],
  ["Concentração conhecida", "Carteiras da equipe e tesouraria declaradas; top 10 fora do pool dentro da política."],
  ["Liquidez", "Identifique a curva DBC ou o pool graduado DAMM v2. Confira as posições e o bloqueio de liquidez com evidência, não pela capitalização."],
  ["Desbloqueios", "Calendário de vesting público com datas e quantidades."],
  ["Dados", "Hora da leitura visível; divergência entre fontes gera alerta, não silêncio."],
  ["Provedores", "RPC e indexador com estado na aba APIs; falha não vira “token morto”."],
  ["Custódia e governança", "Identifique carteiras, controladores e regras de aprovação. Separe saldos livres, compromissos e ativos de terceiros da liquidez do pool."],
];

export default function Page() {
  return (
    <>
      <div>
        <h1 className="text-3xl font-bold">Risco</h1>
        <p className="mt-1 max-w-2xl text-ink-soft">
          Capitalização é preço marginal multiplicado pela oferta em circulação, não dinheiro em custódia.
          Compare a reserva de cotação com uma venda hipotética. Para dados observados de um mint, consulte
          {" "}<Link className="underline" href="/app/mercado">Mercado</Link>.
        </p>
      </div>

      <Section title="Cenário educacional de saída · CPMM" lead="Produto constante com taxa de swap configurável. Não é cotação executável, simulador de swaps DBC ou ferramenta de compra e venda.">
        <RiskCalc />
      </Section>

      <Section title="Lista de verificação" lead="O que o site do projeto precisa mostrar e o que a equipe precisa provar.">
        <ul className="grid gap-3 sm:grid-cols-2">
          {CHECKS.map(([t, d]) => (
            <li key={t} className="card p-4">
              <div className="font-semibold">{t}</div>
              <p className="mt-1 text-sm text-ink-soft">{d}</p>
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}
