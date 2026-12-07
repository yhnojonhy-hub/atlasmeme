"use strict";

const fs = require("node:fs");
const Module = require("node:module");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

// Cada arquivo de teste ganha um processo próprio. Não herdar segredos (nem de
// provedores novos) ou usar a carteira que o Anchor procura por padrão em HOME.
const runtimeEnv = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_\w+|TZ|TERM|FORCE_COLOR|NO_COLOR|NODE_TEST_CONTEXT|NODE_V8_COVERAGE|ATLAS_SVM_(GRADUATION|PYTHON|SNAPSHOT))$/i;
for (const name of Object.keys(process.env)) {
  if (!runtimeEnv.test(name)) delete process.env[name];
}
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "farol-test-"));
const home = path.join(sandbox, "home");
fs.mkdirSync(home);
for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"]) process.env[name] = home;
process.env.NODE_ENV = "test";
process.env.FAROL_DATA_DIR = path.join(sandbox, "data");
fs.mkdirSync(process.env.FAROL_DATA_DIR);
process.env.FAROL_MONITOR = "0";
process.env.FAROL_LAUNCH_ENABLED = "0";
process.on("exit", () => fs.rmSync(sandbox, { recursive: true, force: true }));

// HTTP(S), fetch e WebSocket podem usar mocks ou um servidor local. A trava no
// transporte também cobre SDKs que não usam o fetch global.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [options, second] = Array.isArray(args[0]) ? args[0] : args;
  const host = typeof options === "object" ? options.host : typeof second === "string" ? second : undefined;
  if (!host || ["127.0.0.1", "::1", "localhost"].includes(host)) return connect.apply(this, args);
  const error = Object.assign(new Error(`Rede externa bloqueada nos testes: ${host}`), { code: "ERR_TEST_NETWORK" });
  process.nextTick(() => this.destroy(error));
  return this;
};

const src = path.resolve(__dirname, "../src");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  return resolve.call(this, request.startsWith("@/") ? path.join(src, request.slice(2)) : request, ...args);
};
Module._extensions[".ts"] = (mod, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  mod._compile(outputText, filename);
};
