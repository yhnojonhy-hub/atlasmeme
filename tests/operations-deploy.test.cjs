"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const tmp = process.env.FAROL_DATA_DIR;
const win = process.platform === "win32";
const exec = (cmd, args, cwd = root) => spawnSync(cmd, args, { cwd, encoding: "utf8", timeout: 60000 });
const success = r => assert.equal(r.status, 0, r.error?.message || r.stderr || r.stdout);
const failure = r => { assert.ifError(r.error); assert.notEqual(r.status, 0); };
const put = (dir, name, data, mode = 0o600) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data, { mode });
};

test("backup frio e restauração preservam todos os arquivos, recusam sobrescrita e detectam corrupção", () => {
  const python = win ? "python" : "python3";
  const script = path.join(root, "deploy", "volume.py");
  const store = fs.mkdtempSync(path.join(tmp, "volume-"));
  const src = path.join(store, "source"), dst = path.join(store, "restored"), bundle = path.join(store, "snapshot");
  fs.mkdirSync(dst);
  const files = { "projects.json": "[{\"slug\":\"antigo\"}]", "users.json": "[\"hash-ficticio\"]",
    "vault/demo.json": "{\"cipher\":\"ficticio\"}", "journal/lote/record.json": "{\"pending\":true}",
    ".controle": "preservar", "wallet-exports.jsonl": "{\"actor\":\"teste\"}\n" };
  for (const [file, text] of Object.entries(files)) put(src, file, text);
  const volume = (action, dir) => exec(python, [script, action, "--directory", dir, bundle]);
  success(volume("backup", src));
  failure(volume("backup", src)); // não substitui snapshots existentes
  success(volume("restore", dst));
  for (const [name, data] of Object.entries(files)) {
    assert.equal(fs.readFileSync(path.join(dst, name), "utf8"), data);
    if (!win) {
      const before = fs.statSync(path.join(src, name)), after = fs.statSync(path.join(dst, name));
      assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode]);
    }
  }
  failure(volume("restore", dst));
  fs.appendFileSync(path.join(bundle, "data.tar.gz"), "incompleto");
  const empty = path.join(store, "empty"); fs.mkdirSync(empty);
  failure(volume("restore", empty)); assert.deepEqual(fs.readdirSync(empty), []);
});

test("PowerShell empacota apenas código, estáticos e seed revisado, sem tocar na VM", t => {
  const ps = win ? "powershell.exe" : "pwsh";
  if (!win && exec(ps, ["-v"]).error?.code === "ENOENT") return t.skip("PowerShell não instalado");
  const dir = fs.mkdtempSync(path.join(tmp, "release-"));
  fs.cpSync(path.join(root, "deploy"), path.join(dir, "deploy"), { recursive: true });
  for (const file of [".dockerignore","Dockerfile","Caddyfile","docker-compose.yml","package.json","package-lock.json","tsconfig.json","next.config.ts"]) {
    fs.copyFileSync(path.join(root, file), path.join(dir, file));
  }
  for (const file of [".env",".env.local","data/projects.json","data/vault/fake.json","public/.env","src/cred.pem","backup/data.tgz"]) put(dir,file,"fixture");
  put(dir, "src/app/test.tsx", "export default 0;");
  put(dir, "public/brand/logo.svg", "<svg/>");
  const archive = path.join(dir,"artifacts.tgz");
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(dir, "deploy/deploy-from-windows.ps1"), "-PackageOnly", "-ArchivePath", archive];
  success(exec(ps, args, dir));
  const list = exec("tar", ["-tf", archive]); success(list);
  const names = list.stdout.trim().split(/\r?\n/);
  for (const name of ["deploy/seed/projects.json","src/app/test.tsx","public/brand/logo.svg","deploy/activate.sh","Dockerfile"]) assert.ok(names.includes(name), name);
  assert.ok(!names.some(n => /(^|\/)(data|vault|backup|\.env[^/]*)\/?|\.pem$/.test(n)));
  failure(exec(ps, args, dir)); // arquivo já existe
  const nativeFail = exec(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `
    function global:ssh { $global:LASTEXITCODE=23 }
    function global:scp { throw 'SCP nao deveria ser chamado' }
    if ((Get-Command ssh).CommandType -ne 'Function' -or (Get-Command scp).CommandType -ne 'Function') { throw 'Mocks ausentes' }
    & ./deploy/deploy-from-windows.ps1 -Host offline.invalid -User teste
  `], dir);
  failure(nativeFail); assert.match(nativeFail.stderr, /ssh falhou \(codigo 23\)/);
  fs.unlinkSync(path.join(dir, "deploy/seed/projects.json"));
  failure(exec(ps, [...args.slice(0,-1), path.join(dir,"incomplete.tgz")], dir));
});

test("ativação prod/base, falha nativa e validações de volume/saúde em CLI simulada offline", t => {
  const dir = fs.mkdtempSync(path.join(tmp, "activate-"));
  const git = win && exec("where.exe", ["git.exe"]).stdout?.trim().split(/\r?\n/)[0];
  const shell = win && git ? path.resolve(path.dirname(git), "../bin/bash.exe") : "bash";
  const args = ["-c"];
  if (win) put(dir, "bin/python3", '#!/bin/sh\nexec python.exe "$@"\n', 0o700);
  if (exec(shell, [...args, 'export PATH="$PWD/bin:$PATH"; python3 --version'], dir).status !== 0) return t.skip("Bash/Python 3 não instalado");
  put(dir, ".env", "SOMENTE_TESTE=1\n");
  put(dir, "deploy/activate.sh", fs.readFileSync(path.join(root,"deploy/activate.sh")));
  put(dir, "bin/docker", `#!/bin/sh
set -eu
case "$1" in
compose)
  printf '%s\\n' "$*" >> chamadas
  case "$*" in *"config --format json") cat config.json ;; *"up -d --build --wait"*) test ! -f falha-build ;; *) exit 20;; esac ;;
volume) test ! -f sem-volume ;;
ps) case "$*" in *atlasmeme-web*) test ! -f existente || echo id;; esac ;;
inspect) cat montagem ;;
*) exit 22;;
esac
`, 0o700);
  put(dir, "bin/curl", `#!/bin/sh
printf '%s\\n' "$*" >> portas
test ! -f falha-saude || exit 22
printf '%s' '{"ok":true,"mode":"quick"}'
`, 0o700);
  const smoke = (mode, service, vol, port) => {
    put(dir, "config.json", JSON.stringify({ services: { [service]: {
      environment: { FAROL_SESSION_SECRET: "somente-sessao-teste" }, volumes: [{ type:"volume",source:"dados",target:"/data" }],
      ports: [{target:3040,host_ip:"127.0.0.1",published:String(port)}],
    }}, volumes:{dados:{external:true,name:vol}} }));
    return exec(shell, [...args, `export PATH="$PWD/bin:$PATH"; test "$(command -v docker)" = "$PWD/bin/docker" && test "$(command -v curl)" = "$PWD/bin/curl" && bash deploy/activate.sh ${mode}`], dir);
  };
  const prod = () => smoke("Prod", "atlasmeme-web", "atlasmeme_atlasmeme-data", 3040);
  const mark = n => put(dir,n,"1"); const drop = n => fs.unlinkSync(path.join(dir,n));
  success(prod());
  assert.match(fs.readFileSync(path.join(dir,"chamadas"),"utf8"), /--project-name atlasmeme -f deploy\/docker-compose.prod.yml up/);
  success(smoke("BaseCaddy","farol-web","farol_farol-data",4050));
  assert.match(fs.readFileSync(path.join(dir,"chamadas"),"utf8"), /--project-name farol -f docker-compose.yml --profile proxy up/);
  assert.match(fs.readFileSync(path.join(dir,"portas"),"utf8"), /127\.0\.0\.1:4050\/api\/health\?quick=1/);
  mark("sem-volume"); failure(prod()); drop("sem-volume");
  mark("existente"); put(dir,"montagem","volume-diferente\n"); failure(prod()); drop("existente");
  mark("falha-build"); failure(prod()); drop("falha-build");
  mark("falha-saude"); failure(prod());

  // Mesmo entrypoint da imagem, em um diretório local: primeira subida,
  // preservação em atualização e falha explícita se só restaram arquivos parciais.
  put(dir, "deploy/entrypoint.sh", fs.readFileSync(path.join(root,"deploy/entrypoint.sh")));
  put(dir, "deploy/seed/projects.json", '[{"slug":"farol-demo"}]\n');
  fs.mkdirSync(path.join(dir, "data"));
  const seed = () => exec(shell, [...args, 'export FAROL_DATA_DIR="$PWD/data"; sh deploy/entrypoint.sh true'], dir);
  success(seed());
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,"data/projects.json"))), [{slug:"farol-demo"}]);
  put(dir, "data/projects.json", "[]"); success(seed());
  assert.equal(fs.readFileSync(path.join(dir,"data/projects.json"),"utf8"), "[]");
  fs.unlinkSync(path.join(dir,"data/projects.json")); put(dir,"data/journal","pendente");
  failure(seed()); assert.ok(!fs.existsSync(path.join(dir,"data/projects.json")));
});
