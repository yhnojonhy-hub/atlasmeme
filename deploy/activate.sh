#!/usr/bin/env bash
# Executar na raiz de uma release já extraída, com .env provisionado fora do pacote.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:-Prod}" in
    Prod) project=atlasmeme; service=atlasmeme-web; other=farol-web; manifest=deploy/docker-compose.prod.yml ;;
    Base|BaseCaddy) project=farol; service=farol-web; other=atlasmeme-web; manifest=docker-compose.yml ;;
    *) echo "Use Prod, Base ou BaseCaddy." >&2; exit 2 ;;
esac
compose=(docker compose --env-file .env --project-name "$project" -f "$manifest")
if [[ ${1:-Prod} == BaseCaddy ]]; then compose+=(--profile proxy); fi
test -s .env || { echo "Provisione o .env da VM; nenhum segredo vai no pacote." >&2; exit 1; }
# config pode conter credenciais. O JSON vai apenas ao parser; nunca ao terminal/disco.
selection=$("${compose[@]}" config --format json | python3 -c '
import json, sys
c = json.load(sys.stdin); s = c["services"][sys.argv[1]]; env = s["environment"]
k = (env.get("FAROL_SESSION_SECRET") or "").strip()
v = (env.get("FAROL_SECRET") or "").strip()
t = (env.get("FAROL_ADMIN_TOKEN") or "").strip()
if not ((len(k) >= 16 and k not in (v,t)) or (len(t) >= 12 and t != v)):
    sys.exit("Configure a chave de sessão independente ou o token de administração no .env.")
mount, = [x for x in s["volumes"] if x["target"] == "/data" and x["type"] == "volume"]
volume = c["volumes"][mount["source"]]
if not volume.get("external"): sys.exit("O volume precisa ser externo.")
port, = [p for p in s["ports"] if p["target"] == 3040 and p["host_ip"] in ("127.0.0.1", "0.0.0.0")]
print(volume["name"], int(port["published"]))
' "$service")
read -r volume port <<< "$selection"
printf 'Modo %s; serviço %s; volume externo %s -> /data; porta 127.0.0.1:%s.\n' "${1:-Prod}" "$service" "$volume" "$port"
if [[ ${2:-0} != 0 && $2 != "$port" ]]; then echo "Porta solicitada diferente do manifesto." >&2; exit 1; fi
docker volume inspect "$volume" >/dev/null || { echo "Volume ausente. Confira o nome antes de criar/restaurar (docs/operacao.md)." >&2; exit 1; }
other_id=$(docker ps -aq --filter "name=^/${other}$")
if [[ -n $other_id ]]; then echo "Há um container da outra arquitetura ($other); confira o modo. Nenhum serviço alterado." >&2; exit 1; fi
current=$(docker ps -aq --filter "name=^/${service}$")
if [[ -n $current ]]; then
    old=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$current")
    if [[ $old != "$volume" ]]; then echo "O container existente usa outro volume (/data: $old); não alterado." >&2; exit 1; fi
fi
"${compose[@]}" up -d --build --wait --wait-timeout 180
# Com --wait o container está saudável. Confira também o conteúdo e a porta publicada.
curl --silent --show-error --fail --max-time 10 "http://127.0.0.1:$port/api/health?quick=1" |
    python3 -c 'import json,sys; v=json.load(sys.stdin); sys.exit(0 if v.get("ok") is True and v.get("mode") == "quick" else 1)'
