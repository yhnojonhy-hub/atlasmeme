"use strict";
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const path = require("node:path");

module.exports = function openLedger(t) {
  const python = process.env.ATLAS_SVM_PYTHON || path.resolve(__dirname, "../../../node_modules/.cache/atlas-python",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const proc = spawn(python, ["-B", path.join(__dirname, "ledger.py")], { stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  let stopped, seq = 0;
  const abort = e => {
    stopped = e;
    for (const { reject } of pending.values()) reject(e);
    pending.clear();
  };
  proc.on("error", e => abort(Error(`${e.message}; prepare o banco com python tests/fixtures/litesvm/artifacts.py --install-runtime`, { cause: e })));
  proc.stdin.on("error", abort);
  proc.on("close", code => abort(Error(`LiteSVM encerrou (${code}); confira os pré-requisitos em docs/simulacao.md`)));
  createInterface({ input: proc.stdout }).on("line", line => {
    const r = JSON.parse(line), p = pending.get(r.id);
    if (!p) return;
    pending.delete(r.id);
    if (r.error) p.reject(Error(r.error)); else p.resolve(r.result);
  });
  t.after(() => proc.stdin.end());
  return function call(op, arg) {
    return new Promise((resolve, reject) => {
      if (stopped) return reject(stopped);
      const id = ++seq;
      pending.set(id, { resolve, reject });
      proc.stdin.write(JSON.stringify({ id, op, arg }) + "\n");
    });
  };
};
