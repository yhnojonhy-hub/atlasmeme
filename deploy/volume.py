#!/usr/bin/env python3
"""Cópia fria de /data. Nunca inicia containers nem cria volumes Docker."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tarfile


def docker(*args):
    # O Mountpoint precisa estar no mesmo host deste processo.
    return subprocess.check_output(["docker", "--host", "unix:///var/run/docker.sock", *args], text=True)


def volume_dir(name):
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", name):
        raise ValueError("nome de volume inválido")
    v, = json.loads(docker("volume", "inspect", name))
    if v["Name"] != name or v["Driver"] != "local" or v.get("Options"):
        raise ValueError("apenas volumes locais comuns do Docker Engine são suportados")
    if docker("ps", "-q", "--filter", "volume=" + name).strip():
        raise ValueError("pare todos os containers que montam o volume e repita")
    return Path(v["Mountpoint"])


def sha256(file):
    h = hashlib.sha256()
    with file.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def regular(info):
    if not (info.isfile() or info.isdir()):
        raise ValueError("volume contém entrada que não é diretório/arquivo comum")
    return info


def backup(root, bundle):
    if not (root / "projects.json").is_file():
        raise ValueError("projects.json ausente; confira se selecionou o volume correto")
    # mkdir exclusivo; nunca trunca backup anterior. O checksum é publicado por último.
    bundle.mkdir(mode=0o700)
    try:
        file = bundle / "data.tar.gz"
        with tarfile.open(file, "x:gz") as archive:
            archive.add(root, arcname=".", filter=regular)
        (bundle / "SHA256").write_text(sha256(file) + "\n", encoding="ascii")
    except BaseException:
        shutil.rmtree(bundle)
        raise


def restore(root, bundle):
    if any(root.iterdir()):
        raise ValueError("destino deve ser um volume NOVO e vazio")
    file = bundle / "data.tar.gz"
    if sha256(file) != (bundle / "SHA256").read_text(encoding="ascii").strip():
        raise ValueError("checksum não confere; destino não alterado")
    with tarfile.open(file, "r:gz") as archive:
        entries = {}
        for item in archive.getmembers():
            path = PurePosixPath(item.name)
            if path.is_absolute() or ".." in path.parts or re.search(r"[:\\\x00]", item.name) or path in entries:
                raise ValueError("nome inválido ou duplicado no backup")
            entries[path] = regular(item)
        project = entries.get(PurePosixPath("projects.json"))
        if not project or not project.isfile() or not isinstance(json.load(archive.extractfile(project)), list):
            raise ValueError("backup não contém a lista de projetos")
        # Sem extractall: não criamos links/dispositivos. Aplicar metadados dos diretórios por último.
        dirs = []
        for path, item in entries.items():
            target = root.joinpath(*path.parts)
            if item.isdir():
                target.mkdir(exist_ok=True)
                dirs.append((target, item))
            else:
                with archive.extractfile(item) as src, target.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
                metadata(target, item)
        for target, item in reversed(dirs):
            metadata(target, item)


def metadata(target, item):
    if hasattr(os, "chown"):
        os.chown(target, item.uid, item.gid)
    target.chmod(item.mode & 0o777)
    os.utime(target, (item.mtime, item.mtime))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("action", choices=["backup", "restore"])
    m = p.add_mutually_exclusive_group(required=True)
    m.add_argument("--volume", help="volume Docker local, parado")
    m.add_argument("--directory", type=Path, help="diretório offline (ensaio sem Docker)")
    p.add_argument("bundle", type=Path, help="diretório do backup privado, fora do volume")
    args = p.parse_args()
    os.umask(0o077)
    root = (volume_dir(args.volume) if args.volume else args.directory).resolve(strict=True)
    bundle = args.bundle.resolve()
    if not root.is_dir() or root == bundle or root in bundle.parents or bundle in root.parents:
        raise ValueError("diretórios de dados e backup precisam ser distintos e não aninhados")
    (backup if args.action == "backup" else restore)(root, bundle)
    print(f"{args.action}: concluído ({args.volume or root})")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, tarfile.TarError, subprocess.CalledProcessError) as error:
        sys.exit(f"Operação não concluída: {error}")
