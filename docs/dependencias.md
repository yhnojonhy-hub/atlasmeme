# Dependências e testes

Use Node 24, como na imagem do projeto e no CI. `npm ci` reproduz o
`package-lock.json`; `npm test`, `npm run lint` e `npm run build` verificam
testes, lint e compilação. O runner procura `tests/**/*.test.cjs` inclusive
no Windows. Cada arquivo recebe dados e HOME temporários; mocks e servidores
em loopback funcionam, mas os transportes HTTP/RPC não acessam a rede externa.
`ATLAS_SVM_GRADUATION`, `ATLAS_SVM_SNAPSHOT` e `ATLAS_SVM_PYTHON` podem
indicar a simulação local.

## Por que não migrar `@solana/web3.js` isoladamente

Os SDKs Meteora DBC e CP-AMM requerem web3.js 1.x. A regra do Dependabot
ignora apenas versões `>=2` desse pacote; as correções 1.x continuam elegíveis.
Dois overrides limitados aos respectivos consumidores corrigem transitivas:
Anchor lê o `Buffer` de `Anchor.toml` com `toml.parse`, e web3.js usa o cliente
JSON-RPC de `jayson` em chamadas simples e em lote. `tests/dependencies.test.cjs`
cobre esses contratos. Remova os overrides quando as faixas upstream já
incluírem versões corrigidas e esses testes continuarem passando.

## Risco residual: bigint-buffer

Em 06/12/2026, `npm audit --omit=dev` aponta cinco pacotes altos, todos pela
mesma origem: os dois SDKs → `@solana/spl-token@0.4.15` →
`@solana/buffer-layout-utils@0.3.0` → `bigint-buffer@1.1.5`.
O [aviso GHSA-3gc7-fjrx-p6mg](https://github.com/advisories/GHSA-3gc7-fjrx-p6mg)
afeta `toBigIntLE` até 1.1.5 e não lista versão corrigida. Para reavaliar:

```shell
npm audit --omit=dev
npm explain bigint-buffer
npm view bigint-buffer@latest version
npm view @solana/buffer-layout-utils@latest dependencies
```

O Dockerfile exclui `bigint_buffer.node` após `npm ci`, antes de copiar as
dependências para a imagem, e verifica a conversão usando o fallback
JavaScript do próprio pacote. Isso reduz a exposição ao código nativo; não
é um patch upstream e o alerta permanece visível. Instalações fora do
Docker, em máquinas com compilador C++, podem ter o addon nativo presente.
Não passe dados arbitrários à biblioteca diretamente. A correção definitiva
é adotar um release corrigido ou um SDK compatível que elimine a dependência.
