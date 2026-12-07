import { claimDbcFees, launchOnDbc, previewCurve } from "../adapters/meteora";
import { verifyLegacyLaunch } from "../adapters/meteora-launch-receipt";
import { createHash, randomUUID } from "node:crypto";
import { checkDomain, confirmedInvoice, createDnsRecord, ownsDomain, porkbunConfigured, registerDomain, RegistrationRejected } from "../adapters/porkbun";
import { postTweet, xConfigured, XRejected } from "../adapters/x";
import { BASE_DOMAIN, env, envBool, envNum, PUBLIC_URL } from "../env";
import { createProject, getProject, updateProject, withProjectOperation } from "../projects/store";
import { canonicalSite, claimRegistration, confirmedMarket, isRehearsal, type ProjectInput } from "../projects/schema";
import { readProjectMarket, tick } from "../tracker/monitor";
import { addEvent, getTrack, startTrack, syncRunCosts } from "../tracker/store";
import { settleProjectClaims } from "../claim-ledger";
import { resolveLedgerClaim } from "../ledger-chain";
import { createWallet, listWallets, loadKeypair, vaultReady } from "../wallets/vault";
import type { StepContext } from "./runner";
import { listRuns, patchStep, updateRun } from "./store";
import type { BriefParsed, StepId, StepResult } from "./types";

export type StepDef = { id: StepId; run: (ctx: StepContext) => Promise<StepResult> };

const PALETTE = ["#F2B134", "#1D6B74", "#C2453A", "#4F7CAC", "#7A9E7E", "#B6657A", "#D98E04", "#3E8E7E"];

function pick(name: string) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

function pct(x: number) {
  return `${(x * 100).toFixed(2).replace(".", ",")}%`;
}

export const identidade: StepDef = {
  id: "identidade",
  async run({ run }) {
    const b = run.brief;
    const accent = b.accent ?? pick(b.name);
    const hostname = BASE_DOMAIN ? `${run.slug}.${BASE_DOMAIN}` : null;
    return {
      status: "concluido",
      output: { slug: run.slug, ticker: b.ticker, accent, hostname, publicUrl: `${PUBLIC_URL}/p/${run.slug}` },
      log: [`Endereço /p/${run.slug}, ticker $${b.ticker}, cor ${accent}.`, hostname ? `Subdomínio previsto: ${hostname}` : "Sem FAROL_BASE_DOMAIN: o site fica em /p/slug até haver domínio."],
    };
  },
};

export const carteiras: StepDef = {
  id: "carteiras",
  async run({ run, log }) {
    if (!vaultReady()) {
      return { status: "espera", needs: "Defina FAROL_SECRET (≥ 16 caracteres) no .env e reinicie o container. Sem ele o cofre não cifra chaves.", action: "repetir" };
    }
    const existing = await listWallets(run.slug);
    const find = (role: string) => existing.find((w) => w.role === role);
    const creator = find("operacao") ?? (await createWallet({ slug: run.slug, role: "operacao", label: "Carteira de operação — paga o lançamento e recebe a parte do criador" }));
    const treasury = find("tesouraria") ?? (await createWallet({ slug: run.slug, role: "tesouraria", label: "Tesouraria — recebe a parte de parceiro das taxas e sobras da curva" }));
    await log(`Operação: ${creator.pubkey}`);
    await log(`Tesouraria: ${treasury.pubkey}`);
    return {
      status: "concluido",
      output: { creator: creator.pubkey, treasury: treasury.pubkey },
      log: ["Chaves cifradas em repouso (AES-256-GCM). Exportação só com o segredo mestre.", "As duas carteiras serão declaradas no site, por função."],
    };
  },
};

function policiesFor(b: BriefParsed) {
  const p = previewCurve(b);
  return {
    mintAuthority: "nao-informada" as const,
    freezeAuthority: "nao-informada" as const,
    liquidity: "A configuração prevista da Meteora DBC destina 100% da liquidez migrada a bloqueio permanente na DAMM v2, se houver graduação. Isso não comprova migração nem bloqueio na rede.",
    teamSales:
      b.teamAllocationPct > 0
        ? `Alocação prevista para a equipe: ${b.teamAllocationPct}% da oferta, com vesting de ${b.teamVestingMonths} meses após eventual graduação.`
        : "O plano não reserva tokens para a equipe.",
    feesUse: `Taxa prevista na curva: ${pct(p.tradingFee)} por negociação, sendo ${pct(p.protocolFee)} para a Meteora, ${pct(p.creatorWalletRate)} para a operação e ${pct(p.treasuryWalletRate)} para a tesouraria. Consulte o acompanhamento para valores efetivamente recebidos.`,
  };
}

export const site: StepDef = {
  id: "site",
  async run({ run }) {
    const b = run.brief;
    const walletsStep = run.steps.find((s) => s.id === "carteiras")!.output as { creator?: string; treasury?: string };
    const ident = run.steps.find((s) => s.id === "identidade")!.output as { accent: string; hostname: string | null };
    const existing = await getProject(run.slug);
    if (existing && existing.runId !== run.id) throw new Error("O site existente não pertence a esta execução.");
    const editorial = {
      tagline: b.theme,
      about: b.about,
      accent: ident.accent,
    };
    // O site pode ser reeditado muito depois da compra ou do mint. O store faz merge raso:
    // não repassar nem um snapshot de links, pois o domínio pode mudar em paralelo.
    const project = existing ? await updateProject(run.slug, editorial) : await createProject({
      ...editorial,
      name: b.name,
      ticker: b.ticker,
      links: { ...b.links, site: ident.hostname ? `https://${ident.hostname}` : `${PUBLIC_URL.replace(/\/+$/, "")}/p/${run.slug}` },
      slug: run.slug,
      stage: "comunidade",
      network: "solana",
      mint: "",
      launchpad: "outro",
      wallets: [
        ...(walletsStep.creator ? [{ address: walletsStep.creator, role: "operacao" as const, label: "Operação (criador do pool)", evidenceUrl: "" }] : []),
        ...(walletsStep.treasury ? [{ address: walletsStep.treasury, role: "tesouraria" as const, label: "Tesouraria (recebe taxas de parceiro)", evidenceUrl: "" }] : []),
      ],
      supply: {
        total: 1_000_000_000,
        allocations: [
          { name: "Curva e mercado", pct: 100 - b.teamAllocationPct, vesting: "" },
          ...(b.teamAllocationPct > 0 ? [{ name: "Equipe", pct: b.teamAllocationPct, vesting: `${b.teamVestingMonths} meses lineares após graduação` }] : []),
        ],
      },
      policies: policiesFor(b),
      launch: {
        venue: "meteora-dbc",
        tradingFeeBps: b.tradingFeeBps,
        creatorSharePct: b.creatorSharePct,
        initialMarketCapSol: b.initialMarketCapSol,
        migrationMarketCapSol: b.migrationMarketCapSol,
      },
      hostnames: ident.hostname ? [ident.hostname] : [],
      runId: run.id,
      tracking: false,
    } satisfies ProjectInput);
    const url = canonicalSite(project, PUBLIC_URL);
    return {
      status: "concluido",
      output: { url, hostname: new URL(url).hostname },
      log: [`${existing ? "Atualizado" : "Publicado"}: ${url}`],
    };
  },
};

export const dominio: StepDef = {
  id: "dominio",
  async run({ run, step, input, log }) {
    const closed = (await getProject(run.slug))?.stage === "encerrado";
    if (closed && (!step.output.intent || step.output.purchaseRef || typeof input?.orderId !== "string"))
      return { status: "pulado", log: ["Projeto encerrado; sem compra nem alteração de DNS."] };
    if (input?.orderId !== undefined && (typeof input.orderId !== "string" || !/^\d+$/.test(input.orderId) || !step.output.intent))
      throw new Error("Conciliação exige a intenção original e o número da fatura.");
    if (!run.brief.wantOwnDomain) return { status: "pulado", log: ["Domínio próprio desativado no brief; o site segue no subdomínio do AtlasMeme."] };
    if (!porkbunConfigured()) {
      return { status: "pulado", log: ["Sem PORKBUN_API_KEY/PORKBUN_SECRET_KEY: não é possível registrar domínio. O site segue no subdomínio. Adicione as chaves e repita o passo."], output: { skippedReason: "sem-chaves" } };
    }
    type Intent = { domain: string; priceUsd: number; renewalUsd: number | null; key: string; account: string; at: number };
    const out = { ...step.output, skippedReason: null, sandbox: false } as Record<string, unknown> & { intent?: Intent; domain?: string; priceUsd?: number; purchaseRef?: string };
    const account = createHash("sha256").update(env("PORKBUN_API_KEY")!).digest("hex");
    const sandbox = env("PORKBUN_API_KEY")?.startsWith("pk1_sb_");
    if (sandbox && (out.intent || out.domain)) return { status: "pulado", output: out, log: ["Sandbox não reconcilia registros de produção. Nenhuma compra ou alteração de DNS."] };
    const candidates = [`${run.slug}.xyz`, `${run.slug}sol.xyz`, `get${run.slug}.xyz`, `${run.slug}.fun`];
    const legacyDomain = candidates.find((d) => run.costsUsd.some((c) => c.item === `Domínio ${d} (1º ano)`));
    if (!out.purchaseRef) {
      let intent = out.intent;
      const oldDomain = out.domain ?? legacyDomain;
      if (oldDomain) {
        // A versão antiga podia reaproveitar a resposta da simulação como "compra".
        if (!await ownsDomain(oldDomain)) throw new Error(`Registro legado de ${oldDomain} não comprovado na conta; nenhuma nova compra.`);
        out.domain = oldDomain;
        out.priceUsd ??= run.costsUsd.find((c) => c.item === `Domínio ${oldDomain} (1º ano)`)?.usd ?? undefined;
        out.purchaseRef = `porkbun:legacy:${run.id}:${oldDomain}`;
      } else {
        if (!intent) {
          const max = envNum("PORKBUN_MAX_USD", 3);
          for (const d of candidates) {
            const c = await checkDomain(d);
            await log(`${d}: ${c.available ? `disponível por US$ ${c.priceUsd}` : "indisponível"}`);
            if (!c.available || c.premium || !(c.priceUsd > 0 && c.priceUsd <= max)) continue;
            const key = randomUUID();
            const preview = await registerDomain(d, c.priceUsd, { dryRun: true, operationId: key });
            if (sandbox || preview.sandbox) {
              return { status: "pulado", output: { sandbox: true, candidate: d }, log: ["Simulação no sandbox concluída. Sem compra, custo real ou alteração do domínio público."] };
            }
            intent = { domain: d, priceUsd: c.priceUsd, renewalUsd: Number.isFinite(c.renewalUsd) ? c.renewalUsd : null, key, account, at: Date.now() };
            out.intent = intent;
            // Mesmo após queda antes da resposta, nunca tentar um segundo candidato.
            await patchStep(run.id, "dominio", { output: out });
            break;
          }
          if (!intent) return { status: "pulado", log: [`Nenhum candidato disponível até US$ ${max}.`] };
        }
        if (closed || input?.orderId !== undefined || intent.account !== account || Date.now() - intent.at >= 23 * 3600000) {
          // A chave do provedor expira em 24 h. Nunca refazer a compra fora da janela.
          const order = input?.orderId;
          if (typeof order !== "string" || !/^\d+$/.test(order) || !await ownsDomain(intent.domain) ||
              !await confirmedInvoice(order, intent.domain, intent.priceUsd)) {
            return { status: "espera", action: "repetir", needs: `Compra de ${intent.domain} sem resposta. Confira a fatura e informe orderId para reconciliar; não será enviada outra compra.`, output: out };
          }
          out.purchaseRef = `porkbun:order:${order}`;
        } else {
          try {
            const receipt = await registerDomain(intent.domain, intent.priceUsd, { operationId: intent.key });
            out.purchaseRef = receipt.orderId ? `porkbun:order:${receipt.orderId}` : `porkbun:request:${receipt.requestId}`;
          } catch (e) {
            if (e instanceof RegistrationRejected) {
              // Recusa explícita do pedido (inclusive seu replay), não timeout. Pode recotar no próximo passo.
              delete out.intent;
              await patchStep(run.id, "dominio", { output: out });
            }
            throw e;
          }
        }
        Object.assign(out, { domain: intent.domain, priceUsd: intent.priceUsd, renewalUsd: intent.renewalUsd });
      }
      const item = `Domínio ${out.domain} (1º ano)`;
      const ref = out.purchaseRef;
      const usd = out.priceUsd;
      if (usd == null || !Number.isFinite(usd)) throw new Error("Falta valor comprovado do registro.");
      // Comprovante e custo juntos: uma queda antes do DNS não duplica o débito no livro.
      await updateRun(run.id, (r) => ({
        ...r, costsUsd: r.costsUsd.some((c) => c.item === item)
          ? r.costsUsd.map((c, i) => c.item === item ? { sourceKey: `run:${run.id}:cost:${i}`, ...c, ref } : c)
          : [...r.costsUsd, { item, usd, ref, at: new Date().toISOString() }],
        steps: r.steps.map((s) => s.id === "dominio" ? { ...s, output: out } : s),
      }));
    }
    const d = out.domain!;
    if (closed) return { status: "concluido", output: out, log: ["Fatura anterior conciliada; projeto encerrado, nenhum DNS alterado."] };
    const ip = env("FAROL_PUBLIC_IP");
    if (!ip) return { status: "pulado", output: { ...out, dns: "manual" }, log: [`${d} registrado. DNS pendente: defina FAROL_PUBLIC_IP e repita o passo; a URL anterior continua válida.`] };
    await createDnsRecord(d, { type: "A", content: ip }, out.purchaseRef);
    await createDnsRecord(d, { type: "CNAME", name: "www", content: d }, out.purchaseRef);
    const p = await getProject(run.slug);
    if (!p) throw new Error("Projeto não encontrado para vincular o domínio registrado.");
    await updateProject(run.slug, { hostnames: [...new Set([...p.hostnames, d, `www.${d}`])], links: { ...p.links, site: `https://${d}` } });
    return { status: "concluido", output: { ...out, dns: "configurado" }, log: [`${d}: registro confirmado e DNS configurado. Propagação e TLS podem demorar.`] };
  },
};

function socialKit(run: { slug: string; brief: BriefParsed }, siteUrl: string, mint?: string) {
  const b = run.brief;
  return {
    bio: `${b.name} ($${b.ticker}) — ${b.theme}. Fatos, carteiras e taxas publicados em ${siteUrl}. Sem promessa de preço.`,
    announcement: mint ? `${b.name} ($${b.ticker}) — lançamento confirmado na Solana.\nMint: ${mint}\nSite: ${siteUrl}`
      : `${b.name} ($${b.ticker}) — apresentação da comunidade. Ainda sem lançamento confirmado. Site: ${siteUrl}`,
    calendar: [
      "Após confirmar o lançamento — divulgar site e mint oficial.",
      "D1 — post: como funciona a taxa e para onde vai cada parte (gráfico simples).",
      "D2 — post: carteiras da equipe, por função, com links no explorador.",
      "D3 — encontro ao vivo (Space/Telegram) de 30 min: perguntas e objeções.",
      "D5 — relatório da semana: volume, taxas reclamadas, custos, próximos passos.",
      "D7 — se houver claim de taxas, publicar a transação.",
      "Semanal — mesmo relatório, mesmo horário. Sem contagem regressiva, sem 'última chance'.",
    ],
    telegramDescription: `${b.name} — canal oficial. Regras: sem promessa de preço, sem pedido de compra, endereço do contrato só em ${siteUrl}. Equipe identificada.`,
    rules: ["Uma conta oficial por rede, declarada no site.", "Sem contas alternativas, sem bots de engajamento, sem compra de seguidores.", "Toda métrica publicada tem fonte e horário."],
  };
}

export const social: StepDef = {
  id: "social",
  async run({ run, step, input }) {
    const project = await getProject(run.slug);
    if (!project) throw new Error("Sem projeto publicado para preparar o kit.");
    const market = confirmedMarket(project, run);
    const kit = socialKit({ slug: run.slug, brief: { ...run.brief, name: project.name, ticker: project.ticker, theme: project.tagline } }, canonicalSite(project, PUBLIC_URL), market?.mint);
    const out = { ...step.output, kit };
    if (step.output.xPostId) return { status: "concluido", output: { ...out, publication: step.output.publication ?? "registro-legado" }, log: [`Post ${step.output.xPostId} já registrado; sem reenvio.`] };
    const previous = step.output.publication ?? (step.output.kit ? "incerta" : undefined);
    if (!market) return { status: "pulado", output: { ...out, publication: previous ?? "kit" }, log: [previous ? "Sem recibo do lançamento. Estado anterior do anúncio preservado." : "Kit de comunidade preparado; nada enviado ao X. O fluxo retoma a publicação após confirmar o mint e o pool."] };
    if (input?.xPostId !== undefined && (typeof input.xPostId !== "string" || !/^\d+$/.test(input.xPostId)))
      throw new Error("O ID do post deve conter apenas dígitos.");
    if (typeof input?.xPostId === "string" && /^\d+$/.test(input.xPostId)) {
      return { status: "concluido", output: { ...out, publication: "manual", xPostId: input.xPostId }, log: ["Post declarado pelo operador; não enviado nem verificado pela API."] };
    }
    if (previous === "enviando" || previous === "incerta") {
      return { status: "pulado", output: { ...out, publication: "incerta" }, log: ["Envio anterior sem confirmação. Confira a conta oficial e informe o xPostId; repetir o passo não reenvia."] };
    }
    if (project.stage === "encerrado") return { status: "pulado", output: { ...out, publication: "suspensa" }, log: ["Projeto encerrado; nenhum anúncio enviado."] };
    if (!xConfigured()) return { status: "pulado", output: { ...out, publication: "manual" }, log: ["Kit pronto para publicação manual; nenhum post confirmado."] };
    // O X não oferece uma chave de idempotência para POST /2/tweets. Após timeout/queda
    // não sabemos se aceitou: não duplicar o anúncio tentando enviar às cegas.
    await patchStep(run.id, "social", { output: { ...out, publication: "enviando" } });
    let t;
    try {
      t = await postTweet(kit.announcement);
    } catch (e) {
      const rejected = e instanceof XRejected;
      const output = { ...out, publication: rejected ? "recusada" : "incerta" };
      await patchStep(run.id, "social", { output });
      return { status: "pulado", output, log: [`X: ${e instanceof Error ? e.message : e}. ${rejected ? "Corrija a causa e repita o passo." : "Confira a conta antes de publicar à mão; não haverá reenvio automático."}`] };
    }
    const output = { ...out, publication: "confirmada", xPostId: t.id, publishedText: kit.announcement };
    await patchStep(run.id, "social", { output });
    return { status: "concluido", output, log: [`Publicado pela conta oficial: https://x.com/i/status/${t.id}`] };
  },
};

export const curva: StepDef = {
  id: "curva",
  async run({ run }) {
    const p = previewCurve(run.brief);
    const uri = `${PUBLIC_URL}/api/projects/${run.slug}/metadata`;
    return {
      status: "concluido",
      output: { preview: p, metadataUri: uri },
      log: [
        `Preço inicial ${p.initialPriceSol.toExponential(2)} SOL; graduação em ~${p.solToGraduateApprox?.toFixed(1) ?? "?"} SOL captados (market cap ${run.brief.migrationMarketCapSol} SOL).`,
        `Taxa ${pct(p.tradingFee)}: Meteora ${pct(p.protocolFee)} · operação ${pct(p.creatorWalletRate)} · tesouraria ${pct(p.treasuryWalletRate)}.`,
        `Metadados do token: ${uri}`,
      ],
    };
  },
};

export const lancamento: StepDef = {
  id: "lancamento",
  async run({ run, step, input }) {
    const { LaunchFunds, LaunchConsent } = await import("./launch-chain");
    const { LaunchConflict, LaunchPending, openLaunchJournal, recordedLaunch } = await import("./launch-journal");
    const { isRehearsal } = await import("../projects/schema");
    const project = await getProject(run.slug);
    if (!project || project.runId !== run.id || isRehearsal(project))
      return { status: "falhou", error: "O projeto não pertence a esta execução ou não permite emissão real." };
    const namespace = `project:${run.slug}`;
    const prior = (await openLaunchJournal(namespace)).current;
    if (prior && prior.owner !== run.id) return { status: "falhou", error: "O diário deste projeto pertence a outra execução." };
    let r = prior && recordedLaunch(prior);
    if (!prior && confirmedMarket(project, run)) {
      // Recibo completo de uma versão anterior; não há motivo para emitir novamente.
      return { status: "concluido", output: step.output, log: ["Lançamento registrado anteriormente; nenhum reenvio."] };
    }
    if (!prior && project.stage === "encerrado") return { status: "espera", needs: "Projeto encerrado; nenhuma emissão iniciada." };
    if ((project.mint && project.mint !== prior?.mint) ||
      (project.launch?.configAddress && project.launch.configAddress !== prior?.configAddress) ||
      (project.launch?.poolAddress && project.launch.poolAddress !== prior?.poolAddress) ||
      (project.launch?.txSignature && project.launch.txSignature !== prior?.pool?.signature))
      return { status: "falhou", error: "Já existe mint/config/pool ou assinatura sem correspondência com o diário. Conciliação manual necessária." };

    if (!r) {
      if (!prior) {
        const { listRuns } = await import("./store");
        const previous = (await listRuns()).some(other => {
          if (other.slug !== run.slug || other.id === run.id) return false;
          const launch = other.steps.find(s => s.id === "lancamento");
          return !launch || launch.status !== "pendente" || Boolean(launch.startedAt || launch.log.length || Object.keys(launch.output).length);
        });
        if (previous) return { status: "falhou", error: "Outra execução deste slug já alcançou o lançamento; concilie-a antes de emitir." };
      }
      // O código antigo registrava esta linha antes do primeiro envio e não
      // preservava os signatários. Nunca começar do zero sobre uma emissão incerta.
      if (!prior && !run.launchVersion && (step.log.some(s => /Enviando transação|Config .+ \(tx |Pool .+ · mint|Falhou:/i.test(s)) ||
        step.status === "executando" || step.status === "falhou" || (step.status === "pendente" && step.startedAt) || step.output.mint || step.output.configAddress))
        return { status: "falhou", error: "Execução antiga possivelmente enviada, sem diário. Concilie a carteira e os registros; nada será reenviado." };
      const enabled = project.stage !== "encerrado" && envBool("FAROL_LAUNCH_ENABLED");
      const wallets = run.steps.find(s => s.id === "carteiras")?.output;
      if (typeof wallets?.creator !== "string" || typeof wallets.treasury !== "string" ||
          !project.wallets.some(w => w.role === "operacao" && w.address === wallets.creator) ||
          !project.wallets.some(w => w.role === "tesouraria" && w.address === wallets.treasury) ||
          project.name !== run.brief.name || project.ticker !== run.brief.ticker)
        return { status: "falhou", error: "As carteiras ou identidade do projeto divergem da execução." };
      if (!prior && !enabled) return { status: "espera", needs: "Lançamento desligado. Ative FAROL_LAUNCH_ENABLED para continuar.", action: "repetir", output: { creator: wallets.creator } };
      const owned = await listWallets(run.slug);
      if (!owned.some(w => w.role === "operacao" && w.pubkey === wallets.creator) ||
          !owned.some(w => w.role === "tesouraria" && w.pubkey === wallets.treasury))
        return { status: "falhou", error: "As carteiras da execução não pertencem a este projeto no cofre." };
      if (project.launch?.venue !== "meteora-dbc" ||
          (["tradingFeeBps", "creatorSharePct", "initialMarketCapSol", "migrationMarketCapSol"] as const)
            .some(k => project.launch?.[k] !== run.brief[k]))
        return { status: "falhou", error: "As condições publicadas da curva divergem do brief." };
      const uri = prior?.metadataUri ?? `${PUBLIC_URL.replace(/\/+$/, "")}/api/projects/${run.slug}/metadata`;
      try {
        r = await launchOnDbc({ brief: run.brief, creator: await loadKeypair(wallets.creator), treasury: await loadKeypair(wallets.treasury),
          name: run.brief.name, symbol: run.brief.ticker, uri },
        { namespace, runId: run.id, authorized: run.brief.autoLaunch || input?.confirm === true, allowSend: enabled,
          beforeSend: async () => {
            if (!envBool("FAROL_LAUNCH_ENABLED")) throw new LaunchPending("Lançamento desligado antes do envio.");
            const latest = await getProject(run.slug);
            if (!latest || latest.runId !== run.id || isRehearsal(latest) || latest.stage === "encerrado" ||
                latest.mint !== project.mint || JSON.stringify(latest.launch) !== JSON.stringify(project.launch) ||
                latest.name !== project.name || latest.ticker !== project.ticker ||
                !latest.wallets.some(w => w.role === "operacao" && w.address === wallets.creator) ||
                !latest.wallets.some(w => w.role === "tesouraria" && w.address === wallets.treasury))
              throw new LaunchConflict("O projeto mudou durante a preparação. Concilie antes de enviar.");
          },
        });
      } catch (e) {
        if (e instanceof LaunchFunds) return { status: "espera", needs: e.message, action: "repetir", output: { creator: wallets.creator, needSol: e.needSol, balance: e.balance } };
        if (e instanceof LaunchConsent || e instanceof LaunchPending)
          return { status: "espera", needs: e.message, action: e instanceof LaunchConsent ? "confirmar-lancamento" : "repetir", output: { creator: wallets.creator } };
        throw e;
      }
    }
    const fresh = await getProject(run.slug);
    if (!fresh || fresh.runId !== run.id || (fresh.mint && fresh.mint !== r.mint) ||
        (fresh.launch?.poolAddress && fresh.launch.poolAddress !== r.poolAddress) ||
        (fresh.launch?.configAddress && fresh.launch.configAddress !== r.configAddress) ||
        (fresh.launch?.txSignature && fresh.launch.txSignature !== r.signatures.pool))
      return { status: "falhou", error: "O registro local mudou durante o lançamento. Recibo preservado para conciliação." };
    if (!fresh.mint || !fresh.launch?.txSignature || (fresh.stage !== "lancado" && fresh.stage !== "encerrado") || fresh.launch.poolAddress !== r.poolAddress || fresh.launch.configAddress !== r.configAddress) await updateProject(run.slug, {
      mint: r.mint,
      stage: fresh.stage === "encerrado" ? "encerrado" : "lancado",
      launch: { ...fresh.launch!, configAddress: r.configAddress, poolAddress: r.poolAddress, launchedAt: fresh.launch?.launchedAt ?? new Date().toISOString(), txSignature: r.signatures.pool },
    });
    const track = await startTrack(run.slug, r.mint);
    if (!track || track.mint !== r.mint) return { status: "falhou", error: "Não foi possível vincular o acompanhamento ao mint confirmado." };
    const registration = await openLaunchJournal(namespace);
    const paid = registration.current;
    if (!paid || paid.owner !== run.id || recordedLaunch(paid)?.signatures.pool !== r.signatures.pool)
      return { status: "falhou", error: "Recibo final divergente do diário; conciliação necessária." };
    if (!paid.registeredAt) {
      const detail = `Token ${r.mint} criado na Meteora DBC (pool ${r.poolAddress}).`;
      if (!track.events.some(e => e.kind === "lancado" && e.detail === detail)) await addEvent(run.slug, "lancado", detail);
      // Mesmo depois da retenção dos 500 eventos, um replay não repete o anúncio.
      await registration.save({ ...paid, registeredAt: new Date().toISOString() });
    }
    return { status: "concluido", output: { ...r }, log: [`Pool ${r.poolAddress} registrado (tx ${r.signatures.pool}).`] };
  },
};

export const listagem: StepDef = {
  id: "listagem",
  async run({ run, log }) {
    const project = await getProject(run.slug);
    const mint = project?.mint;
    if (!mint) return { status: "falhou", error: "Sem mint; o lançamento não concluiu." };
    const { isRehearsal } = await import("../projects/schema");
    if (isRehearsal(project)) return { status: "pulado", output: { indexed: false, market: null, links: {}, manual: [] }, log: ["Ensaio: mint de referência não comprova listagem do projeto."] };
    const { response } = await readProjectMarket(mint, project.launch);
    const { market } = response;
    const indexed = market.discovery === "descoberto";
    await log(`${market.reason} Fase: ${market.phase}. ${indexed ? `Pool: ${market.poolAddress}.` : "O monitor continuará verificando."}`);
    const links = {
      dexscreener: `https://dexscreener.com/solana/${indexed ? market.poolAddress : mint}`,
      jupiter: `https://jup.ag/tokens/${mint}`,
      solscan: `https://solscan.io/token/${mint}`,
      meteora: market.phase === "damm-v2" && market.poolAddress ? `https://www.meteora.ag/dammv2/${market.poolAddress}` :
        project.launch?.poolAddress ? `https://www.meteora.ag/dbc/${project.launch.poolAddress}` : "https://www.meteora.ag",
      birdeye: `https://birdeye.so/token/${mint}?chain=solana`,
    };
    const manual = [
      "Jupiter Verify: consultar separadamente em https://verify.jup.ag. O link não é prova de verificação.",
      "CoinGecko e CoinMarketCap: consultar critérios e formulários oficiais; nenhuma submissão automática.",
    ];
    return { status: indexed ? "concluido" : "pulado", output: { indexed, market, checkedAt: response.servedAt,
      indexReadAt: response.fetchedAt ?? null, indexCacheHit: response.ok ? response.cacheHit : null, links, manual },
      log: ["Links preparados; não comprovam preço executável, aprovação ou perfil verificado."] };
  },
};

export const acompanhamento: StepDef = {
  id: "acompanhamento",
  async run({ run, log }) {
    const project = await getProject(run.slug);
    if (!project?.mint) return { status: "falhou", error: "Sem mint para acompanhar." };
    await startTrack(run.slug, project.mint);
    await syncRunCosts(run.slug, run);
    const { projectLaunchCosts } = await import("../ledger-launch");
    const { getSolUsd } = await import("../adapters/dexscreener");
    await projectLaunchCosts(project, [run], await getSolUsd().catch(() => null));
    await updateProject(run.slug, { tracking: true });
    await tick();
    await log("Monitor ligado: leitura a cada minuto, eventos de ciclo de vida e P&L em caixa.");
    return { status: "concluido", output: { trackUrl: `${PUBLIC_URL}/app/iniciar/${run.id}` } };
  },
};

export const STEPS: StepDef[] = [identidade, carteiras, site, dominio, social, curva, lancamento, listagem, acompanhamento];

/** O ledger persiste cada intenção antes do envio e dá baixa em cada recibo imediatamente. */
export async function claimFeesForProject(slug: string, solUsd: number | null, reconcileOnly = false) {
  return withProjectOperation(slug, () => claimBoundFees(slug, solUsd, reconcileOnly));
}

async function claimBoundFees(slug: string, solUsd: number | null, reconcileOnly: boolean) {
  const project = await getProject(slug);
  if (!project) throw new Error("Projeto não encontrado.");
  if (isRehearsal(project)) throw new Error("Um ensaio não permite resgates reais.");
  const { run, proof, legacy, conflict } = claimRegistration(project, await listRuns());
  if (conflict) throw new Error("Recibo do lançamento divergente do projeto.");
  const binding = proof || legacy;
  // Conciliação explícita lê SOMENTE as intenções já assinadas do diário. Não
  // retransmitir nem criar uma assinatura quando a prova do lançamento está ausente.
  const track = await getTrack(slug);
  if (track && proof && track.mint !== proof.mint) throw new Error("Mint do diário diverge do recibo do projeto.");
  if (reconcileOnly && !binding && !track?.claimLedger?.some(r => r.intent))
    throw new Error("Sem intenção assinada para conciliar; o histórico declarado foi preservado.");
  const mint = reconcileOnly ? track?.mint : binding?.mint;
  if (!mint) throw new Error("Sem registro de lançamento comprovável ou diário para conciliar.");
  const ws = !reconcileOnly ? await listWallets(slug) : [];
  const walletOutput = run?.steps.find(s => s.id === "carteiras")?.output;
  const wallet = (role: string, expected: unknown) => {
    const owned = ws.filter(w => w.role === role && (!expected || w.pubkey === expected));
    return owned.length === 1 ? owned[0] : undefined;
  };
  const creator = wallet("operacao", walletOutput?.creator);
  const treasury = wallet("tesouraria", walletOutput?.treasury);
  if (!reconcileOnly) {
    if (!creator || !treasury || !binding) throw new Error("Carteiras ou registro do projeto ausentes.");
    if (!proof && !await verifyLegacyLaunch(binding, creator.pubkey).catch(() => false))
      throw new Error("Lançamento legado sem inicialização comprovada; nenhum resgate iniciado.");
  }
  return settleProjectClaims(slug, mint, solUsd, {
    resolve: (intent, retry) => {
      if (proof && intent.source === "dbc" && intent.pool !== proof.pool)
        throw new Error("Intenção de resgate de outro pool.");
      return resolveLedgerClaim(intent, retry && !reconcileOnly && !!proof);
    },
    send: async (callbacks) => {
      if (!binding || !creator || !treasury) throw new Error("Sem vínculo comprovado com o lançamento.");
      return claimDbcFees({ mint, expectedPool: binding.pool, expectedConfig: binding.config,
        creator: await loadKeypair(creator.pubkey), treasury: await loadKeypair(treasury.pubkey), callbacks });
    },
  }, reconcileOnly);
}
