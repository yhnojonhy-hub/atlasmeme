#!/bin/sh
set -eu
umask 077
app=$(pwd)
seed=$(cd "$(dirname "$0")" && pwd)/seed/projects.json
cd "${FAROL_DATA_DIR:-/data}"
if [ ! -f projects.json ]; then
    contents=$(ls -A)
    if [ -n "$contents" ]; then
        echo "Volume não vazio sem projects.json: verifique a montagem ou restaure o backup." >&2
        exit 1
    fi
    tmp=$(mktemp .seed.XXXXXX)
    trap 'rm -f "$tmp"' EXIT
    cp "$seed" "$tmp"
    # Publicação atômica sem sobrescrever dados existentes.
    ln "$tmp" projects.json
    rm "$tmp"
    trap - EXIT
fi
cd "$app"
exec "$@"
