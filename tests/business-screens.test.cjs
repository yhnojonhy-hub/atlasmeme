require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const ts = require("typescript");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

// Renderiza os componentes reais, sem iniciar Next, abrir sessão ou consultar carteira.
Module._extensions[".tsx"] = (mod, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  mod._compile(outputText, filename);
};
const pages = {
  fees: require("../src/app/app/fees/page.tsx").default,
  negocio: require("../src/app/app/negocio/page.tsx").default,
  risco: require("../src/app/app/risco/page.tsx").default,
  lancamento: require("../src/app/app/lancamento/page.tsx").default,
};
const page = (route) => renderToStaticMarkup(createElement(pages[route]));

test("tela Taxas distingue estimativa DBC de Pump e nunca soma Block0 à parcela do criador", () => {
  const html = page("fees");
  assert.match(html, /Meteora DBC · taxas do lançamento AtlasMeme/);
  assert.match(html, />20 SOL</);
  assert.match(html, />4 SOL</);
  assert.match(html, />8 SOL</);
  assert.match(html, /Pump.fun · modelo educacional/);
  assert.match(html, /não inclui Block0, app nem rede/);
  assert.match(html, /https:\/\/pump.fun\/docs\/fees/);
});

test("tela Negócio começa incompleta; runway reflete apenas o orçamento recorrente", () => {
  const html = page("negocio");
  assert.match(html, /Avaliação incompleta/);
  assert.match(html, /Dados pendentes ou inválidos: CAC por participante retido; contribuição por participante; retenção em 30 dias/);
  assert.doesNotMatch(html, /Nenhum critério de interrupção identificado/);
  assert.match(html, /13,5 meses/); // 15.931 ÷ (1.799 + 149,70 + 500 + 224,55 − 1.497)
  assert.match(html, /href="\/app\/lancamento"/);
});

test("tela Risco usa CPMM com taxa no cenário inicial e não oferece cotação DBC", () => {
  const html = page("risco");
  const example = 20_000 * (5_000_000 * 0.997) / (100_000_000 + 5_000_000 * 0.997);
  assert.ok(html.includes(example.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })));
  assert.match(html, /Reserva de cotação do pool/);
  assert.match(html, /não simula a Meteora DBC/);
});

test("checklist de encerramento inclui governança e não confunde saldo sob custódia com o pool", () => {
  const html = page("lancamento");
  assert.match(html, /quórum, destino do saldo livre/);
  assert.match(html, /Conciliar por carteira o saldo em custódia/);
  assert.match(html, /dado ausente não aprova continuidade/);
});
