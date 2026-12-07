"""Cache descartável de ELFs oficiais. Somente a CLI baixa os arquivos."""
import argparse
import hashlib
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

HERE = Path(__file__).resolve().parent
CACHE = HERE.parents[2] / "node_modules" / ".cache" / "atlas-litesvm"
PROGRAMS = json.loads((HERE / "programs.json").read_text(encoding="utf-8"))


def verify(name, data, info):
    digest = hashlib.sha256(data).hexdigest()
    if not data.startswith(b"\x7fELF") or len(data) != info["size"] or digest != info["sha256"]:
        raise ValueError(f"{name}: ELF inválido, {len(data)} bytes, SHA-256 {digest}; esperado {info['sha256']}")
    return data


def read_program(name, info):
    dest = CACHE / (name + ".so")
    if not dest.is_file():
        raise FileNotFoundError(f"{dest}: execute python tests/fixtures/litesvm/artifacts.py antes dos testes")
    return verify(name, dest.read_bytes(), info)


def prepare(offline):
    from urllib.request import urlopen

    CACHE.mkdir(parents=True, exist_ok=True)
    for name, info in PROGRAMS.items():
        dest = CACHE / (name + ".so")
        if dest.exists() or offline:
            read_program(name, info)  # cache errado não vira um hit nem é aceito silenciosamente
        else:
            with urlopen(info["url"], timeout=60) as response:
                data = verify(name, response.read(info["size"] + 1), info)
            temp = NamedTemporaryFile(dir=CACHE, delete=False)
            try:
                with temp:
                    temp.write(data)
                os.replace(temp.name, dest)
            finally:
                Path(temp.name).unlink(missing_ok=True)
        print(f"{name}: OK {info['sha256']}", flush=True)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    modes = cli.add_mutually_exclusive_group()
    modes.add_argument("--offline", action="store_true", help="somente validar o cache existente")
    modes.add_argument("--install-runtime", action="store_true", help="também instalar as wheels fixadas em venv local")
    args = cli.parse_args()
    if args.install_runtime:
        import subprocess
        import venv

        env = CACHE.parent / "atlas-python"
        venv.EnvBuilder(with_pip=True).create(env)
        python = env / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        subprocess.run([python, "-m", "pip", "install", "--force-reinstall", "--require-hashes", "--only-binary=:all:",
                        "-r", HERE / "requirements.txt"], check=True)
    prepare(args.offline)
