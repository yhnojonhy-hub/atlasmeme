#!/usr/bin/env bash
# Prepara uma VM Ubuntu/Debian para rodar o Farol em Docker.
# Uso (na VM): bash deploy/vm-setup.sh
set -euo pipefail

root=${1:-/opt/farol}
if ! command -v docker >/dev/null; then
  # Pacotes assinados do repositório oficial, sem baixar e executar um instalador shell.
  . /etc/os-release
  case "$ID" in ubuntu|debian) ;; *) echo "Instale Docker Engine + Compose v2 para $ID." >&2; exit 1 ;; esac
  sudo apt-get update
  sudo apt-get install -y ca-certificates curl python3
  sudo install -d -m 0755 /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$ID/gpg" | sudo tee /etc/apt/keyrings/docker.asc >/dev/null
  sudo chmod a+r /etc/apt/keyrings/docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$ID" "$VERSION_CODENAME" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  sudo usermod -aG docker "$(id -un)"
fi
docker compose version
command -v curl python3 >/dev/null
docker info >/dev/null || { echo "Sem acesso ao daemon. Se acabou de instalar, abra nova sessão e repita." >&2; exit 1; }
if [[ ! -e $root ]]; then
  sudo install -d -m 0700 -o "$(id -u)" -g "$(id -g)" "$root"
fi
[[ -d $root && -w $root ]] || { echo "Diretório inexistente ou sem acesso de escrita: $root." >&2; exit 1; }
echo "Pré-requisitos validados. Provisione $root/.env (0600) e confirme o volume conforme docs/operacao.md."
