# Ciclo do projeto: publicação, acompanhamento e encerramento

## Do kit ao anúncio

Antes do mint, a execução prepara o kit social e não anuncia um token. Ao confirmar o lançamento, o mesmo fluxo relê o projeto e o recibo persistido, atualiza o texto com o mint e promove o kit para publicação. Não é necessário repetir o passo social. Sem credenciais do X, o kit fica disponível para publicação manual.

Na tela da execução:

- **ID do post (`xPostId`)**: se o X não confirmou a resposta, confira a conta oficial e informe o ID existente. O sistema registra uma declaração do operador, não uma verificação pela API. Não reenvia o anúncio nem transforma um ID legado em prova de anúncio pós-mint.
- **Número da fatura (`orderId`)**: após compra incerta, informe a fatura da intenção persistida. A conciliação compara posse na conta, ID, domínio, produto, estado pago, moeda e preço. Não recota nem envia outra compra. Um erro de DNS posterior não gera outro débito. Depois do encerramento, não altera DNS.

Conciliar um desses IDs atua apenas sobre o passo correspondente. Os demais passos conservam seus resultados; se ainda estiverem pendentes, use **Continuar execução**.

## Provas de mercado

Para a DBC registrada, o monitor lê pool e configuração no mesmo contexto RPC. Confere programa, derivação, mint e cofres. O `dbcSlot` pertence às contas decodificadas, não a uma consulta separada do slot atual. Curva concluída não significa migração: a DAMM v2 exige o marcador DBC e o pool de destino canônico com seus cofres. O `dammSlot` é da leitura DAMM; travamento integral depende ainda da enumeração das posições e das quantidades permanentemente travadas.

A consulta Jupiter é separada e sob demanda, em `/api/market/{mint}/jupiter`. Ela distingue indexação exata, o selo informado pela API e uma cotação de leitura de 0,01 SOL para o mint. Não assina, não envia ordem e não transforma um link em listagem. `JUPITER_API_KEY` é opcional e fica só no servidor. Sem a consulta, o painel continua dizendo que rota e verificação não foram consultadas.

Uma leitura válida informa o **estado observado**, inclusive quando o acompanhamento começa após a graduação. Eventos de transição exigem duas leituras consecutivas da mesma origem, com horários distintos e avanço do slot da fase. Indexação é uma observação separada do DEX Screener, não uma prova de rota executável ou perfil verificado. Cache, campos ausentes, troca de pool, falha do RPC e flags legados não criam marcos nem comprovam lock. Sem prova atual, o painel diz que ela falta; não trata ausência como liquidez destravada. Os metadados só publicam a observação de lock se o snapshot corresponder ao mint, pool DBC e config do recibo.

## Resgate e registros anteriores

Para um resgate novo, a execução e o projeto devem concordar sobre mint, pool DBC, config e assinatura do lançamento. O adaptador recebe `expectedPool` e `expectedConfig`, lê essas contas diretamente e verifica `creator`/`feeClaimer` contra as carteiras do cofre do projeto. O editor não pode trocar o vínculo do lançador. Projetos manuais ativos continuam podendo editar seu mint declarado; isso não cria autorização de resgate.

Sem execução histórica, um registro completo precisa de evidência independente: a transação finalizada de inicialização deve identificar exatamente aquelas contas e o criador/pagador do cofre. Se o RPC não tiver histórico ou houver divergência, nada é assinado. A consulta explícita de assinaturas pendentes usa o mint do **diário**, não busca pools por um mint editável e não abre o cofre nem retransmite. Uma assinatura expirada sem prova de inclusão ou rejeição permanece pendente. Um saldo agregado antigo sem intenção/recibo não é repartido por carteira nem recebe cotação retroativa.

## Encerrar a operação

Em **Financeiro → Por projeto → Detalhe → Encerrar operação deste projeto**, confira o nome e confirme. A API usa `PATCH /api/projects/{slug}` com `{"stage":"encerrado"}`. É uma alteração local de estado. Uma operação já em curso termina ou registra a incerteza antes da efetivação do encerramento; as novas ações leem o estado atualizado.

O encerramento impede novas despesas de projeto, compras de domínio, mudanças de DNS/domínio, anúncios e emissões. Uma fatura anterior ainda pode ser conciliada; um recibo de emissão anterior pode ser registrado sem reabrir o projeto. O site, mint, carteiras, recibos e histórico permanecem disponíveis. O monitor pode continuar observando o mercado, e o administrador ainda pode resgatar taxas comprovadas ou conciliar assinaturas pela autorização própria de resgates.

Encerrar **não fecha o AMM**, não vende tokens, não retira LP, não liquida tesouraria nem cancela a renovação contratada no registrador. O registro de uma despesa já efetuada pelo mesmo identificador continua idempotente. Dados anteriores não exigem migração destrutiva.

## Verificação local

- `node --test tests/cycle-integration.test.cjs tests/publication.test.cjs tests/market-readings.test.cjs`: testa vínculo de resgate, divergência sem acesso ao cofre, conciliação legada, encerramento, avanço automático do kit, campos de conciliação no RunView e ausência de flags sem prova.
- `node --test tests/chain-graduation.test.cjs tests/chain-claim-recovery.test.cjs tests/launch-svm.test.cjs`: cobre contas e posições DAMM, lock integral/parcial, recibos e retomada depois de timeout. A simulação usa LiteSVM, programas verificados localmente, carteiras descartáveis e nenhuma transação em rede pública.
- `node --test tests/*.test.cjs` executa também as regressões do livro financeiro, execução e telas. Os testes usam diretórios temporários, não o volume do operador. `tsc --noEmit` e ESLint verificam os contratos entre o adaptador, o monitor, a API e o painel.

Na revisão de 06/12/2026, a suíte completa passou com o runtime LiteSVM disponível localmente, inclusive a renderização do RunView com os dois campos de conciliação. TypeScript passou sem emissão de arquivos. Não foram usados X, registrador ou Solana reais para executar os cenários.
