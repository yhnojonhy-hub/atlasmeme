import { createHash, randomUUID } from "node:crypto";
import { env, envNum } from "../env";
import { fetchJson } from "./types";

/**
 * Porkbun — registrador com API e .xyz a ~US$ 2 no primeiro ano.
 * Papel no Farol: registrar o domínio próprio do projeto e apontar o DNS para a VM.
 * Não altera a renovação automática da conta no registrador.
 * Segurança: respeita o limite PORKBUN_MAX_USD por registro e usa `dryRun` antes de cobrar.
 */
export const PORKBUN = {
  name: "Porkbun (domínios)",
  url: "https://porkbun.com/api/json/v3/documentation",
  role: "Registro de domínio próprio (.xyz) e DNS apontando para a VM.",
};

const BASE = "https://api.porkbun.com/api/json/v3";

export function porkbunConfigured() {
  return !!(env("PORKBUN_API_KEY") && env("PORKBUN_SECRET_KEY"));
}

function auth() {
  return { apikey: env("PORKBUN_API_KEY"), secretapikey: env("PORKBUN_SECRET_KEY") };
}

type CheckResp = {
  status: string;
  response?: { avail?: "yes" | "no"; price?: string; premium?: "yes" | "no"; additional?: { renewal?: { price?: string } } };
  message?: string;
};

export async function checkDomain(domain: string) {
  const r = await fetchJson<CheckResp>(`${BASE}/domain/checkDomain/${domain}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(auth()),
    timeoutMs: 15000,
  });
  if (r.status !== "SUCCESS" || !["yes", "no"].includes(r.response?.avail ?? "")) throw new Error(r.message ?? "Porkbun: disponibilidade não confirmada.");
  return {
    available: r.response?.avail === "yes",
    premium: r.response?.premium === "yes",
    priceUsd: Number(r.response?.price ?? NaN),
    renewalUsd: Number(r.response?.additional?.renewal?.price ?? NaN),
  };
}

export class RegistrationRejected extends Error {}

export async function registerDomain(domain: string, priceUsd: number, opts: { dryRun?: boolean; operationId: string }) {
  const max = envNum("PORKBUN_MAX_USD", 3);
  const cost = Math.round(priceUsd * 100);
  if (!Number.isSafeInteger(cost) || cost <= 0 || priceUsd > max) throw new Error(`Preço inválido ou acima de PORKBUN_MAX_USD=${max}.`);
  const body = { ...auth(), cost, agreeToTerms: "yes", dryRun: opts.dryRun ? true : undefined };
  const res = await fetch(`${BASE}/domain/create/${domain}`, {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": opts.dryRun ? randomUUID() : opts.operationId },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000), cache: "no-store",
  });
  const r = await res.json() as { status: string; code?: string; domain?: string; message?: string; sandbox?: boolean; dryRun?: boolean; wouldSucceed?: boolean; cost?: number; orderId?: number; requestId?: string };
  if (!res.ok || r.status !== "SUCCESS") {
    if (r.status === "ERROR" && ["DOMAIN_NOT_AVAILABLE", "INSUFFICIENT_FUNDS", "COST_MISMATCH"].includes(r.code ?? "")) {
      throw new RegistrationRejected(`Pedido recusado sem compra: ${r.code}.`);
    }
    throw new Error(r.message ?? `Porkbun: resposta de registro inconclusiva (HTTP ${res.status}).`);
  }
  if (opts.dryRun) {
    if (r.dryRun !== true || r.wouldSucceed !== true || r.cost !== cost || r.domain !== domain) {
      throw new Error("Porkbun: a simulação não confirmou a compra pelo valor cotado; nenhuma compra enviada.");
    }
  } else if (r.sandbox || r.dryRun || r.wouldSucceed !== undefined || r.domain !== domain || r.cost !== cost || !(r.orderId || r.requestId)) {
    throw new Error("Porkbun: resposta sem comprovante de compra. Reconcilie o pedido antes de prosseguir.");
  }
  return r;
}

/** Usado somente para reconciliar uma tentativa antiga; indisponibilidade pública não é prova de posse. */
export async function ownsDomain(domain: string) {
  const r = await fetchJson<{ status: string; domain?: { domain?: string } }>(`${BASE}/domain/get/${domain}`, {
    headers: { "X-API-Key": env("PORKBUN_API_KEY")!, "X-Secret-API-Key": env("PORKBUN_SECRET_KEY")! },
  });
  return r.status === "SUCCESS" && r.domain?.domain === domain;
}

export async function confirmedInvoice(orderId: string, domain: string, priceUsd: number) {
  const { status, invoice } = await fetchJson<{ status: string; invoice?: {
    id: number; state: string; currency: string; items?: { domain: string; product: string; status: string; price_cents: number; discount_cents?: number }[];
  } }>(`${BASE}/account/invoice/${orderId}`, {
    headers: { "X-API-Key": env("PORKBUN_API_KEY")!, "X-Secret-API-Key": env("PORKBUN_SECRET_KEY")! },
  });
  return status === "SUCCESS" && invoice?.state === "PAID" && invoice.currency === "USD" && String(invoice.id) === orderId &&
    invoice.items?.some(i => i.domain === domain && i.product === "Domain Registration" && i.status === "SUCCESS" &&
      i.price_cents - (i.discount_cents ?? 0) === Math.round(priceUsd * 100));
}

export async function createDnsRecord(domain: string, rec: { type: "A" | "CNAME" | "TXT"; name?: string; content: string; ttl?: number }, operationId = domain) {
  const records = await fetchJson<{ status: string; records?: { id: string; name: string; type: string; content: string }[] }>(`${BASE}/dns/retrieve/${domain}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(auth()),
  });
  if (records.status !== "SUCCESS" || !Array.isArray(records.records)) throw new Error("Porkbun: não foi possível verificar o DNS existente.");
  const fqdn = rec.name ? `${rec.name}.${domain}` : domain;
  const matching = records.records.filter((row) => row.type === rec.type && row.name.toLowerCase().replace(/\.$/, "") === fqdn);
  if (matching.some((row) => row.content.replace(/\.$/, "") !== rec.content)) throw new Error(`DNS ${rec.type} de ${fqdn} conflita com o destino previsto.`);
  if (matching.length) return matching[0].id;
  const r = await fetchJson<{ status: string; message?: string; id?: number }>(`${BASE}/dns/create/${domain}`, {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": createHash("sha256").update(JSON.stringify([operationId, fqdn, rec.type, rec.content, rec.ttl ?? 600])).digest("hex") },
    body: JSON.stringify({ ...auth(), type: rec.type, name: rec.name ?? "", content: rec.content, ttl: String(rec.ttl ?? 600) }),
    timeoutMs: 15000,
  });
  if (r.status !== "SUCCESS") throw new Error(r.message ?? "Porkbun: falha ao criar DNS");
  return r.id;
}
