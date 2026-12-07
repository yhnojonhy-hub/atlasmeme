import { WSOL } from "./dexscreener";
import { isMint, timed, type Result } from "./types";

const INPUT_LAMPORTS = "10000000"; // 0,01 SOL; a API local não aceita um valor arbitrário.
const ROOT = "https://api.jup.ag";
type Token = { indexed: boolean; verified: boolean | null; decimals: number | null };
type Quote = { status: "sem-plano" } | { status: "cotada"; outAmount: string; steps: number };
export type JupiterReading = {
  mint: string;
  inputMint: string;
  inputLamports: string;
  token: Result<Token>;
  quote: Result<Quote> | null; // SOL → SOL: não se aplica, nenhuma consulta de rota.
  servedAt: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function get(path: string, params: Record<string, string>, key?: string): Promise<unknown> {
  const signal = AbortSignal.timeout(6000);
  let res: Response;
  try {
    res = await fetch(`${ROOT}${path}?${new URLSearchParams(params)}`, {
      method: "GET", signal, cache: "no-store", redirect: "error",
      headers: key ? { "x-api-key": key } : {},
    });
  } catch {
    throw new Error(signal.aborted ? "Prazo de 6 s excedido." : "Não foi possível acessar a Jupiter.");
  }
  // Não devolver o corpo do provedor, cabeçalhos nem exceções de transporte ao cliente.
  if (!res.ok) throw new Error(`Jupiter respondeu HTTP ${res.status}.`);
  try {
    return await res.json();
  } catch {
    throw new Error(signal.aborted ? "Prazo de 6 s excedido." : "Resposta JSON inválida da Jupiter.");
  }
}

async function search(mint: string, key?: string): Promise<Token> {
  const rows = await get("/tokens/v2/search", { query: mint }, key);
  if (!Array.isArray(rows) || !rows.every(row => record(row) && typeof row.id === "string" && isMint(row.id))) {
    throw new Error("Busca sem uma lista válida de mints.");
  }
  const exact = rows.filter(row => row.id === mint);
  if (exact.length > 1) throw new Error("Busca retornou registros duplicados para o mesmo mint.");
  const flag: unknown = exact[0]?.isVerified;
  const d: unknown = exact[0]?.decimals;
  return {
    indexed: exact.length === 1, verified: typeof flag === "boolean" ? flag : null,
    decimals: typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 255 ? d : null,
  };
}

const positive = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,19}$/.test(v);

// Aceita planos divididos/multissalto sem supor que toda etapa seja SOL → mint.
// Cada trecho deve ser alcançável da origem e levar até o destino.
function reachable(start: string, edges: [string, string][], reverse: boolean) {
  const links = new Map<string, string[]>();
  for (const [a, b] of edges) {
    const [from, to] = reverse ? [b, a] : [a, b];
    if (!links.has(from)) links.set(from, []);
    links.get(from)!.push(to);
  }
  const seen = new Set([start]);
  for (const mint of seen) for (const next of links.get(mint) ?? []) seen.add(next);
  return seen;
}

async function quote(mint: string, key?: string): Promise<Quote> {
  const q = await get("/swap/v2/order", { inputMint: WSOL, outputMint: mint, amount: INPUT_LAMPORTS }, key);
  if (!record(q) || q.error != null || q.errorCode != null || q.errorMessage != null || q.transaction != null ||
      q.inputMint !== WSOL || q.outputMint !== mint || q.inAmount !== INPUT_LAMPORTS ||
      q.swapMode !== "ExactIn" || !Array.isArray(q.routePlan)) {
    throw new Error("Resposta não confirma a consulta SOL → mint pelo valor solicitado.");
  }
  if (!q.routePlan.length) return { status: "sem-plano" };
  if (!positive(q.outAmount)) throw new Error("Cotação sem quantidade de saída positiva.");
  const edges: [string, string][] = q.routePlan.map(step => {
    const hop: unknown = step?.swapInfo;
    if (!record(hop) || typeof hop.inputMint !== "string" || !isMint(hop.inputMint) ||
        typeof hop.outputMint !== "string" || !isMint(hop.outputMint) || hop.inputMint === hop.outputMint ||
        !positive(hop.inAmount) || !positive(hop.outAmount)) throw new Error("Etapa de rota inválida.");
    return [hop.inputMint, hop.outputMint];
  });
  const fromSol = reachable(WSOL, edges, false), toMint = reachable(mint, edges, true);
  if (!edges.every(([a, b]) => fromSol.has(a) && toMint.has(b))) throw new Error("Plano não conecta SOL ao mint consultado.");
  return { status: "cotada", outAmount: q.outAmount, steps: edges.length };
}

// Por fonte: limite de memória, deduplicação em voo, TTL desde o fim da leitura.
// Falhas não são memorizadas; uma fonte indisponível não derruba a outra.
function memo<T>(source: string, doc: string, ttlMs: number, load: (mint: string, key?: string) => Promise<T>) {
  type Entry = { expires: number; reading: Promise<Result<T>> };
  const entries = new Map<string, Entry>();
  return async (mint: string, key?: string): Promise<Result<T>> => {
    const id = (key ? "auth:" : "public:") + mint;
    const hit = entries.get(id);
    if (hit && hit.expires > Date.now()) {
      const r = await hit.reading;
      return r.ok ? { ...r, cacheHit: true, servedAt: new Date().toISOString() } : r;
    }
    if (entries.size >= 128 && !hit) entries.delete(entries.keys().next().value!);
    const entry: Entry = { expires: Infinity, reading: timed(source, doc, () => load(mint, key)) };
    entries.set(id, entry);
    const r = await entry.reading;
    if (r.ok) {
      r.ttlMs = ttlMs;
      entry.expires = Date.parse(r.fetchedAt) + ttlMs;
    } else if (entries.get(id) === entry) entries.delete(id);
    return r;
  };
}

const tokenReading = memo("Jupiter Tokens V2", "https://developers.jup.ag/docs/api-reference/tokens/search", 60_000, search);
const quoteReading = memo("Jupiter Swap V2", "https://developers.jup.ag/docs/api-reference/swap/order", 10_000, quote);

export async function readJupiter(mint: string, key?: string): Promise<JupiterReading> {
  const [token, route] = await Promise.all([tokenReading(mint, key), mint === WSOL ? null : quoteReading(mint, key)]);
  return { mint, inputMint: WSOL, inputLamports: INPUT_LAMPORTS, token, quote: route, servedAt: new Date().toISOString() };
}
