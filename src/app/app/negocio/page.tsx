import { BusinessCalc } from "@/components/BusinessCalc";

export const metadata = { title: "Negócio" };

export default function Page() {
  return (
    <>
      <div>
        <h1 className="text-3xl font-bold">Negócio</h1>
        <p className="mt-1 max-w-2xl text-ink-soft">
          Compare resultado do mês e duração do caixa livre. Taxas de token já recebidas entram no mês,
          mas não são receita recorrente. Os critérios de interrupção usam dados da coorte e avaliação humana.
        </p>
      </div>
      <BusinessCalc />
    </>
  );
}
