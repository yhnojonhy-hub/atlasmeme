# Ensaios de integração BPF com LiteSVM

Os três ensaios são obrigatórios no `npm test` e no CI (Linux e Windows x64).
Não usam RPC, carteira pessoal, validador remoto, airdrop ou histórico de transações. A preparação baixa dependências públicas; durante os testes o Node fala por stdin/stdout com um banco LiteSVM novo para cada cenário.

## Reproduzir em um clone limpo

Na raiz, com Node 24 e CPython 3.14 x64 com `venv`/`pip` (o CI usa 3.14.10):

```sh
npm ci
python tests/fixtures/litesvm/artifacts.py --install-runtime
node --require ./tests/register.cjs --test tests/launch-svm.test.cjs tests/chain-graduation.test.cjs
```

No Linux use `python3` se `python` não existir. O terceiro comando deve reportar **3 aprovados, 0 pulados**. Para a suíte inteira, execute `npm test`. Não é preciso ativar a venv: ela fica em `node_modules/.cache/atlas-python`; os ELFs ficam em `node_modules/.cache/atlas-litesvm`. Um novo `npm ci` apaga ambos; repita o segundo comando. Opcionalmente `ATLAS_SVM_PYTHON` aceita o caminho de outro interpretador com as dependências fixadas; não troca o ledger nem o snapshot.

O manifest `tests/fixtures/litesvm/programs.json` fixa endereço, URL por commit, tamanho e SHA-256 de cada ELF. O bootstrap verifica os bytes antes de publicar o arquivo no cache local; cada banco verifica novamente os mesmos bytes antes de carregá-los. Nenhum cache de binários é publicado pelo projeto. A instalação Python aceita apenas wheels com os hashes de `requirements.txt`. Para conferir o cache sem rede e rodar as contraprovas de integridade:

```sh
python tests/fixtures/litesvm/artifacts.py --offline
python -B -m unittest discover -s tests/fixtures/litesvm
```

Um hash divergente **falha**; não há fallback para `main`, ProgramData corrente ou programa simulado. Para recuperar um cache corrompido, remova apenas o ELF indicado em `node_modules/.cache/atlas-litesvm` e execute o bootstrap novamente. Se a origem estiver fora do ar, um cache completo e íntegro continua servindo aos testes; sem esses bytes o ensaio não passa.

## O que se executa

- **Lançamento:** configuração e criação do pool executadas pelo BPF; duas respostas de confirmação perdidas, saldo suficiente apenas para a segunda etapa e reconciliação sem um terceiro envio.
- **Graduação completa:** compra na curva, migração executada por um keeper local, NFT da posição com lock permanente, taxas DBC e LP, reconciliação do recibo após interrupção e transferência do NFT a terceiro. O teste verifica saldos e titularidade antes/depois.
- **Controle negativo:** uma posição com parte desbloqueada não comprova lock integral.

Somente a pré-simulação de lançamento admite transação sem assinatura. Toda transação aplicada ao banco passa pela verificação de assinatura. Os signatários são criados durante o teste e os saldos iniciais são locais. Falhas de confirmação, consultas RPC e respostas de metadados são controladas pelo teste; nenhum “envio” sai da máquina. As fixtures comprovam o comportamento **dessas revisões**, não equivalência byte a byte com o deploy atual da mainnet.

## Origem e termos

Não versionamos ELFs, wheels nem chaves. Os binários são baixados sem alterações diretamente das fixtures oficiais a seguir; não há mirror privado.

- **Dynamic Bonding Curve:** [fixture do SDK Meteora](https://github.com/MeteoraAg/dynamic-bonding-curve-sdk/tree/a13081cb03131fc12a36eb6c4ebd04235ca5824b/packages/dynamic-bonding-curve/tests/fixtures); [licença do programa](https://github.com/MeteoraAg/dynamic-bonding-curve/blob/4d8f638bca11ddd6e9a84bde3d8077abd4fbc127/license.md).
- **DAMM v2:** [fixture do SDK Meteora](https://github.com/MeteoraAg/damm-v2-sdk/tree/10e8ca3171e467265438bad0de234f5e487c962d/tests/fixtures); [licença do programa](https://github.com/MeteoraAg/damm-v2/blob/bc7c433f8dc05196dd32344d6076437651baf1ed/license.md).
- **Token Metadata:** [fixture Metaplex usada pela Meteora](https://github.com/MeteoraAg/dynamic-bonding-curve/tree/4d8f638bca11ddd6e9a84bde3d8077abd4fbc127/tests/fixtures); [Metaplex NFT Open Source License v1.0](https://github.com/metaplex-foundation/mpl-token-metadata/blob/7ce760f9e010cb9819ffd7dd86986a44691bd1f8/LICENSE).
- **SPL Token, Token-2022 e Associated Token:** [programas embutidos no LiteSVM 0.15.2](https://github.com/LiteSVM/litesvm/blob/2c4534aed9b9aa76641af6bee6a1fcefb0b946be/crates/litesvm/src/programs/mod.rs), fixados pela [wheel solders 0.29.0](https://pypi.org/project/solders/0.29.0/#files) e pela [árvore de dependências correspondente](https://github.com/kevinheavey/solders/blob/87be4e8194a0dbda911057226b7f797a2ed21eec/Cargo.lock).

Os SDKs Meteora têm licença MIT, mas os repositórios dos **programas** DBC e DAMM publicam licenças não comerciais. A disponibilidade da fixture no SDK não deve ser interpretada como relicenciamento do programa ou autorização para uso comercial. Este procedimento não publica nem incorpora os ELFs na aplicação.

> Required Notice: All underlying software code is subject to the licence set out at https://github.com/MeteoraAg/dynamic-bonding-curve
>
> Required Notice: All underlying software code is subject to the licence set out at https://github.com/MeteoraAg/damm-v2.

`tests/fixtures/litesvm/accounts.json` contém apenas quatro contas públicas do ensaio original: mint WSOL, sysvar Clock, configuração de migração DAMM e PDA de autoridade DBC. Cada registro conserva o slot da leitura `getAccountInfo(finalized)`, o proprietário, os lamports, `rentEpoch`, os dados base64 e seu SHA-256. São leituras de slots indicados individualmente, não um snapshot atômico da rede. A suíte nunca as atualiza. Para trocar de revisão, revise explicitamente a origem e os hashes e reexecute os três cenários; uma divergência não justifica atualizar o hash automaticamente.
