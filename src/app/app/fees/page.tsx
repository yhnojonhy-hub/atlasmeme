import Link from "next/link";
import { FeesCalculator } from "@/components/FeesCalculator";

export const metadata = { title: "Estimativas de taxas" };

export default function Page() {
  return (
    <>
      <div>
        <h1 className="text-3xl font-bold">Estimativas de taxas</h1>
        <p className="mt-1 max-w-2xl text-ink-soft">
          O AtlasMeme lança na Meteora DBC. Estime a divisão das taxas pelo volume elegível e pela configuração da curva.
          A tabela Pump.fun abaixo serve apenas para estudo. Para o resultado do mês,
          informe em <Link className="underline" href="/app/negocio">Negócio</Link> apenas o valor efetivamente recebido.
        </p>
      </div>
      <FeesCalculator />
    </>
  );
}
