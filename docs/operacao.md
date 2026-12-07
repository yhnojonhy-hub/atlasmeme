# Operação: atualizar sem trocar o volume

O deploy padrão (`Prod`) é o da opcore: serviço `atlasmeme-web`, Caddy já existente na rede externa `caddy`, manifesto `deploy/docker-compose.prod.yml`. A aplicação escuta em `3040` no container; na VM só publica em `127.0.0.1:3040`. Não suba o Compose da raiz nessa máquina: ele é outro projeto.

- `Prod`: volume histórico `atlasmeme_atlasmeme-data`. Um volume restaurado pode ser escolhido com `ATLAS_DATA_VOLUME` no `.env`.
- `Base`: `docker-compose.yml`, serviço `farol-web`, `farol_farol-data` (override: `FAROL_BASE_DATA_VOLUME`), por trás do proxy do host. `BaseCaddy` usa o mesmo projeto/volume e liga o perfil `proxy` do Caddy integrado. A porta publicada vem de `FAROL_PORT` (padrão `3040`) e o endereço de escuta, de `FAROL_BIND` (padrão `127.0.0.1`). A instalação atual do Atlas usa `FAROL_PORT=3030` e `FAROL_BIND=0.0.0.0`, porque o proxy externo alcança essa porta.
- O volume de aplicação é externo nos dois modos. Uma atualização nunca deve executar `docker volume create`, `down -v` ou trocar um volume que não foi identificado. O script informa o nome e confere a montagem existente antes do `up`. Se o nome efetivo do volume antigo for outro, configure o override; **não crie um volume vazio para resolver “not found”**.

## Preparar ou migrar uma instalação
Na VM Linux, verifique a montagem **antes** de parar o serviço (para Base, use `farol-web`):

```sh
docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Type}} {{.Name}} -> {{.Destination}}{{end}}{{end}}' atlasmeme-web
docker volume ls
docker network inspect caddy --format '{{.Name}}'
```

Uma montagem `bind` ou um driver remoto exige um procedimento de migração próprio. O utilitário abaixo destina-se a volumes nomeados locais do Docker Engine Linux. A rede `caddy` deve ser a do proxy real, não apenas uma nova rede com o mesmo nome.

Na VM nova, `bash deploy/vm-setup.sh /opt/farol` prepara o diretório e verifica Docker, Compose v2 com `up --wait`, Python 3 e curl. Se o usuário acabou de entrar no grupo `docker`, abra nova sessão. Somente numa instalação comprovadamente nova, selecione o modo e crie explicitamente o volume correspondente, por exemplo `docker volume create atlasmeme_atlasmeme-data` para `Prod`. O primeiro arranque semeia apenas um volume vazio; um volume não vazio sem `projects.json` interrompe o arranque para revisão.

Provisione `/opt/farol/.env` com permissão `0600` na VM (ou ajuste `-RemoteDir` ao diretório real). Não é copiado do checkout. Para migrar antes da atualização:

1. **Preserve `FAROL_SECRET` exatamente como está**: é a chave das carteiras existentes. Uma cópia do volume sozinha não substitui esse segredo.
2. Gere um novo `FAROL_SESSION_SECRET` (por exemplo, 32 bytes aleatórios) para o login e guarde-o separadamente. Não reutilize o segredo do cofre nem o `FAROL_ADMIN_TOKEN`. O mínimo aceito para sessão é de 16 caracteres. Cookies antigos que dependiam do cofre/token deixam de valer; basta entrar de novo, sem recriar usuários ou carteiras.
3. `FAROL_ADMIN_TOKEN` é opcional para scripts; deve ser longo, independente, enviado em `x-farol-token`. Só o token não habilita login com senha. Preserve `users.json`; em uma instalação nova use a semente `FAROL_ADMIN_EMAIL`/`FAROL_ADMIN_PASSWORD`, depois remova a senha inicial do `.env`. Sem autenticação configurada, produção não concede acesso local.
4. Configure `FAROL_PUBLIC_URL` para o domínio público com HTTPS. `FAROL_DATA_DIR`, `NODE_ENV` e `PORT` do container são fixados pelo manifesto. Não imprima `docker compose config` sem `--quiet`: o ambiente pode conter segredos.

## Empacotar e atualizar
No Windows, a opção abaixo **não faz SSH/SCP**. O nome de saída deve ser novo:

```powershell
.\deploy\deploy-from-windows.ps1 -PackageOnly -ArchivePath "$env:TEMP\atlas-teste.tgz"
tar -tf "$env:TEMP\atlas-teste.tgz"
```

O pacote e o contexto de build admitem fontes, estáticos e arquivos explícitos. Não incluem `.env*`, `data/`, arquivos de carteira, cópias de segurança nem o Git. O único seed é `deploy/seed/projects.json`, exemplo público revisado; não é uma cópia do `data/projects.json` de quem empacotou. Não coloque credenciais no código nem em `public/`.

Quando for atualizar de fato:

```powershell
.\deploy\deploy-from-windows.ps1 -RemoteHost VM -User OPERADOR -RemoteDir /opt/farol -Mode Prod
```

`-Host` segue aceito como alias. O script usa uma release nova em `releases/<id>`, vincula o `.env` da VM sem copiá-lo e executa `deploy/activate.sh`. `-Port` é apenas uma conferência opcional do valor efetivamente publicado, não altera a porta do Compose. CLI, `up --wait` e resposta `ok:true, mode:quick` pela porta publicada precisam ter sucesso. Em caso de erro, confira o status e os logs da release selecionada; não assuma que o container anterior continuou ativo. Guarde a release anterior para rollback e não apague a release cujo Caddy ainda monte o Caddyfile.

No próprio host, o equivalente a partir da raiz de uma release já configurada é `bash deploy/activate.sh Prod` (ou `Base`/`BaseCaddy`). O repositório, e não o volume, contém o código. Para reverter apenas código, retorne à release anterior **compatível com o formato atual dos dados** e reative no mesmo modo e volume. Se ela não for compatível, use uma restauração separada.

## Backup frio e recuperação em volume novo
Faça antes de atualizar e de forma periódica. Espere qualquer emissão/resgate em andamento estabilizar; se pendente, preserve o diário e concilie com a cadeia antes de retomar. O snapshot inclui **todo** `/data`: projetos, usuários, cofre cifrado, rastreamento, financeiro, lançamentos, recibos, diários e auditoria. Faça a guarda do `.env`/`FAROL_SECRET` separadamente em gerenciador de segredos. A cópia `.tar.gz` **não é criptografada**: mantenha-a em armazenamento criptografado, com acesso restrito, e preserve seu SHA-256 em local confiável.

Exemplo `Prod`, na raiz da release atual, após confirmar o nome pela montagem:

```sh
docker stop atlasmeme-web
sudo python3 deploy/volume.py backup --volume atlasmeme_atlasmeme-data /backup/atlas-2026-12-06
docker start atlasmeme-web
```

O diretório pai `/backup` deve existir e ter espaço. Cada execução exige destino novo e recusa um volume em uso. A aplicação só volta após `docker start`; se houver falha, decida se deve reabrir o serviço e **não** trate a cópia como concluída. Nunca inicie outro escritor durante a cópia/restauração.

Para ensaiar recuperação, crie **outro volume** e restaure sem iniciar a aplicação:

```sh
docker volume create atlas-recovery-20261206
sudo python3 deploy/volume.py restore --volume atlas-recovery-20261206 /backup/atlas-2026-12-06
```

Use somente backups próprios de origem confiável. A restauração verifica SHA-256, exige destino vazio e restaura arquivos, diretórios e proprietários numéricos. Se interrompida ou sem espaço, não promova o volume parcial: repita com outro volume vazio. Para o teste, não conecte integrações nem inicie uma segunda instância com credenciais reais.

Para **promover** após verificar a recuperação: pare a instância antiga e confirme que nenhum escritor a usa; registre o nome do volume anterior. Remova **apenas o container parado** (`docker rm atlasmeme-web`, sem `-v`), ajuste `ATLAS_DATA_VOLUME` no `.env` e reative `Prod`. Essa remoção explícita é necessária pois o ativador recusa trocar a montagem de um container existente. Confira montagem, saúde e dados. Mantenha o volume antigo e o backup; rollback de volume requer a mesma troca explícita em sentido inverso e consideração das escritas/transações posteriores ao snapshot. Não reenvie transações apenas porque uma cópia antiga não as contém.

## Limites de acesso e verificação local
Projetos publicados e leituras públicas continuam abertos. Um operador autenticado pode criar/editar projetos e operar execuções; a listagem de carteiras mostra somente metadados. Exportar uma chave exige um administrador atual **e** o segredo do cofre. O retorno explícito não é cacheado; o arquivo `wallet-exports.jsonl` registra horário, ator, endereço **público** e resultado, nunca o segredo ou a chave privada. Se o registro falha, a chave não é entregue.

`node --test tests/operations-*.test.cjs` usa apenas dados descartáveis. Faz o percurso de autorização, restauração byte a byte, recusa de backup corrompido, empacotamento local e ativação com Docker/HTTP simulados. A validação de Compose/Engine/Caddy na VM não faz parte desse smoke.
