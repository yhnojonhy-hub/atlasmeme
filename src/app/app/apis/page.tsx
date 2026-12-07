import { ApiStatus } from "@/components/ApiStatus";
import { Section } from "@/components/ui";

export const metadata = { title: "APIs" };

export default function Page() {
  return (
    <>
      <div>
        <h1 className="text-3xl font-bold">APIs e integrações</h1>
        <p className="mt-1 max-w-2xl text-ink-soft">
          Consulte as leituras do RPC Solana e do DEX Screener. Emissão e resgate têm indicadores próprios;
          uma chave configurada não comprova que o serviço ou a escrita funcionam.
        </p>
      </div>

      <ApiStatus />

      <Section title="Como interpretar o diagnóstico">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Processo vivo", "/api/health?quick=1 responde sem consultar provedores. Serve ao healthcheck do container."],
            ["Leituras", "/api/health retorna 200 quando há slot da rede esperada e pares Solana de wSOL; se alguma leitura não for confirmada, retorna 503."],
            ["Atualização", "O painel consulta a cada 30 segundos. Se não receber um diagnóstico válido, deixa de mostrar os indicadores anteriores como atuais."],
            ["Configuração", "O cofre e os serviços opcionais não são exercitados. Pré-requisitos de escrita não confirmam saldo, autorização de um projeto ou sucesso de uma transação."],
          ].map(([t, d]) => (
            <div key={t} className="card p-4">
              <div className="font-semibold">{t}</div>
              <p className="mt-1 text-sm text-ink-soft">{d}</p>
            </div>
          ))}
        </div>
      </Section>
    </>
  );
}
