"use strict";
require("./register.cjs");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const bs58 = require("bs58").default;
const { PublicKey } = require("@solana/web3.js");
const { DynamicBondingCurveIdl, DYNAMIC_BONDING_CURVE_PROGRAM_ID } = require("@meteora-ag/dynamic-bonding-curve-sdk");
const { createProject, getProject, updateProject } = require("../src/lib/projects/store");
const { createRun, updateRun, patchStep, getRun } = require("../src/lib/launcher/store");
const { advance } = require("../src/lib/launcher/runner");
const { claimFeesForProject, lancamento } = require("../src/lib/launcher/steps");
const { confirmedMarket } = require("../src/lib/projects/schema");
const { marketSnapshot, getTrack, startTrack, saveClaim } = require("../src/lib/tracker/store");
const { confirmSignals } = require("../src/lib/tracker/monitor");
const { verifyLegacyLaunch } = require("../src/lib/adapters/meteora-launch-receipt");
const projectsApi = require("../src/app/api/projects/[slug]/route");
const vault = require("../src/lib/wallets/vault"), adapter = require("../src/lib/adapters/meteora");
const x = require("../src/lib/adapters/x"), finance = require("../src/lib/finance");
const [mint, pool, config, creator, treasury, other] = [31,32,33,34,35,36].map(n => bs58.encode(Buffer.alloc(32,n)));
const signature = bs58.encode(Buffer.alloc(64,39));
const terms = {venue:"meteora-dbc", poolAddress:pool, configAddress:config, txSignature:signature};
const receipt = {mint, poolAddress:pool, configAddress:config, signatures:{pool:signature}};
const project = slug => ({slug,name:"Projeto de teste",ticker:"LOCAL",stage:"lancado",mint,launch:terms});
const brief = slug => ({slug,name:"Projeto de teste",ticker:"LOCAL",theme:"Comunidade de teste"});
const patch = (slug, body) => projectsApi.PATCH(new Request("http://localhost/", {method:"PATCH",body:JSON.stringify(body)}), {params:Promise.resolve({slug})});
const at = n => new Date(1700000000000 + n*60000).toISOString();
function wallets(t,slug) {
  t.mock.method(vault,"listWallets",async target => {
    assert.equal(target,slug);
    return [{slug,role:"operacao",pubkey:creator},{slug,role:"tesouraria",pubkey:treasury}];
  });
  return t.mock.method(vault,"loadKeypair",async pubkey => ({publicKey:new PublicKey(pubkey)}));
}

test("resgate usa pool/config do recibo inclusive encerrado; divergência não consulta pool nem abre cofre", async t => {
  const slug="ciclo-claim", r=await createRun(brief(slug));
  await createProject({...project(slug),runId:r.id});
  await patchStep(r.id,"lancamento",{status:"concluido",output:receipt});
  const load=wallets(t,slug);
  const send=t.mock.method(adapter,"claimDbcFees",async a=>{
    assert.deepEqual([a.mint,a.expectedPool,a.expectedConfig],[mint,pool,config]);
    assert.deepEqual([String(a.creator.publicKey),String(a.treasury.publicKey)],[creator,treasury]);
  });
  assert.equal((await patch(slug,{stage:"encerrado"})).status,200);
  assert.equal((await claimFeesForProject(slug,null)).status,"complete");
  assert.equal(confirmedMarket(await getProject(slug),await getRun(r.id)).pool,pool);
  for (const change of [{mint:other},{launch:{...terms,poolAddress:other}},{launch:{...terms,configAddress:other}},{runId:"outer"}])
    assert.equal((await patch(slug,change)).status,400);
  await updateProject(slug,{launch:{...terms,configAddress:other}});
  await assert.rejects(claimFeesForProject(slug,null),/divergente/);
  assert.equal(load.mock.callCount(),2); assert.equal(send.mock.callCount(),1);
});

test("sem run: cadastro editável não basta; recibo real deve citar o criador e as contas nos papéis corretos", async t=>{
  const slug="ciclo-manual";
  await createProject(project(slug));
  assert.equal((await patch(slug,{mint:other,tagline:"Editável"})).status,200);
  const k=s=>new PublicKey(s), def=DynamicBondingCurveIdl.instructions.find(i=>i.name==="initialize_virtual_pool_with_spl_token");
  const fields={creator,payer:creator,base_mint:mint,pool,config};
  const ix={programId:DYNAMIC_BONDING_CURVE_PROGRAM_ID,data:bs58.encode(Buffer.from(def.discriminator)),
    accounts:def.accounts.map(a=>k(fields[a.name]||other))};
  const tx={meta:{err:null},transaction:{signatures:[signature],message:{accountKeys:[{pubkey:k(creator),signer:true}],instructions:[ix]}}};
  const conn={getParsedTransaction:async sig=>{assert.equal(sig,signature); return tx;}};
  const load=wallets(t,slug);
  t.mock.method(require("../src/lib/adapters/meteora-launch-receipt"),"verifyLegacyLaunch",(r,c)=>verifyLegacyLaunch(r,c,conn));
  const send=t.mock.method(adapter,"claimDbcFees",async a=>assert.deepEqual([a.mint,a.expectedPool,a.expectedConfig],[mint,pool,config]));
  await assert.rejects(claimFeesForProject(slug,null),/inicialização comprovada/);
  assert.equal(load.mock.callCount(),0); assert.equal(await getTrack(slug),null);
  await updateProject(slug,{mint});
  const field=def.accounts.findIndex(a=>a.name==="config"); ix.accounts[field]=k(pool);
  await assert.rejects(claimFeesForProject(slug,null),/inicialização comprovada/);
  ix.accounts[field]=k(config); assert.equal((await claimFeesForProject(slug,null)).status,"complete");
  assert.equal(send.mock.callCount(),1);
});

test("conciliação de assinatura legada não usa o mint editável, não carrega chave nem retransmite",async t=>{
  const slug="ciclo-pendente";
  await createProject({...project(slug),stage:"encerrado",mint:other,launch:undefined});
  await startTrack(slug,mint);
  const intent={signature,mint,source:"dbc",role:"creator",pool,recipient:creator,quoteVault:other,lastValidBlockHeight:14};
  await saveClaim(slug,{signature,wallet:creator,role:"creator",phase:"dbc",pool,lastValidBlockHeight:14,intent},null);
  t.mock.method(vault,"loadKeypair",()=>assert.fail("não assinar"));
  t.mock.method(adapter,"claimDbcFees",()=>assert.fail("não buscar pool"));
  const resolve=t.mock.method(require("../src/lib/ledger-chain"),"resolveLedgerClaim",async (i,retry)=>{
    assert.equal(i.signature,signature); assert.equal(i.mint,mint); assert.equal(retry,false); return {status:"expired-unseen"};
  });
  const r=await claimFeesForProject(slug,null,true);
  assert.equal(r.status,"pending"); assert.equal(r.receipts[0].grossLamports,null); assert.equal(resolve.mock.callCount(),1);
  await assert.rejects(claimFeesForProject(slug,null),/registro/);
});

test("advance prepara kit, aguarda emissão e publica automaticamente uma vez; reinício/avanço não duplica",async t=>{
  const slug="ciclo-anuncio", r=await createRun(brief(slug));
  await createProject({...project(slug),mint:"",stage:"comunidade",launch:{venue:"meteora-dbc"},runId:r.id});
  await updateRun(r.id, run=>({...run,steps:run.steps.map(s=>["social","lancamento"].includes(s.id)?s:{...s,status:"concluido"})}));
  t.mock.method(lancamento,"run",async ({input})=>{
    if (!input?.confirm) return {status:"espera",needs:"Aguardar confirmação"};
    await updateProject(slug,{mint,stage:"lancado",launch:terms}); return {status:"concluido",output:receipt};
  });
  t.mock.method(x,"xConfigured",()=>true);
  const post=t.mock.method(x,"postTweet",async text=>{
    assert.match(text,new RegExp(mint)); assert.equal((await getRun(r.id)).steps.find(s=>s.id==="lancamento").status,"concluido"); return {id:"42"};
  });
  const pending=await advance(r.id);
  assert.equal(pending.steps.find(s=>s.id==="social").output.publication,"kit"); assert.equal(post.mock.callCount(),0);
  const done=await advance(r.id,{stepId:"lancamento",payload:{confirm:true}});
  assert.equal(done.steps.find(s=>s.id==="social").output.xPostId,"42"); assert.equal(done.status,"concluido");
  await advance(r.id); await advance(r.id,{stepId:"social"}); assert.equal(post.mock.callCount(),1);
});

test("encerramento preserva o histórico e impede despesas, compra, anúncio e emissão; IDs antigos conciliam sem novos efeitos",async t=>{
  const slug="ciclo-encerrado", r=await createRun(brief(slug));
  await createProject({...project(slug),runId:r.id,tracking:true,hostnames:["antes.test"]});
  await patchStep(r.id,"lancamento",{status:"concluido",output:receipt});
  await patchStep(r.id,"social",{status:"pulado",output:{publication:"incerta"}});
  const intent={domain:slug+".xyz",priceUsd:2,key:"legado",at:Date.now(),renewalUsd:null};
  await patchStep(r.id,"dominio",{status:"falhou",output:{intent}});
  const prev={slug,item:"Material",usd:8,requestId:randomUUID()}; await finance.addEntry(prev);
  const closed=await patch(slug,{stage:"encerrado"}); assert.equal(closed.status,200);
  for(const name of ["registerDomain","createDnsRecord"]) t.mock.method(require("../src/lib/adapters/porkbun"),name,()=>assert.fail(name));
  t.mock.method(x,"postTweet",()=>assert.fail("não publicar")); t.mock.method(adapter,"launchOnDbc",()=>assert.fail("não emitir"));
  const d=require("../src/lib/adapters/porkbun"); t.mock.method(d,"porkbunConfigured",()=>true);
  process.env.PORKBUN_API_KEY="teste"; t.after(()=>delete process.env.PORKBUN_API_KEY);
  t.mock.method(d,"ownsDomain",async domain=>domain===intent.domain);
  t.mock.method(d,"confirmedInvoice",async(id,domain,usd)=>id==="77"&&domain===intent.domain&&usd===2);
  const f=await advance(r.id,{stepId:"dominio",payload:{orderId:"77"}});
  assert.equal(f.costsUsd.length,1); assert.equal(f.costsUsd[0].ref,"porkbun:order:77");
  const reconciled=await advance(r.id,{stepId:"social",payload:{xPostId:"144"}});
  assert.equal(reconciled.steps.find(s=>s.id==="social").output.publication,"manual");
  await advance(r.id,{stepId:"dominio"}); await advance(r.id,{stepId:"lancamento"});
  const proj=await getProject(slug); assert.equal(proj.stage,"encerrado"); assert.equal(proj.mint,mint);
  assert.deepEqual(proj.hostnames,["antes.test"]); assert.equal(proj.tracking,true);
  assert.equal((await finance.addEntry(prev)).id,prev.requestId);
  await assert.rejects(finance.addEntry({...prev,requestId:randomUUID()}),/encerrado/);
  assert.equal((await patch(slug,{stage:"lancado"})).status,400);
});

test("late join, slot repetido, ausência de origem ou arquivo antigo não geram provas de curva/lock",()=>{
  const base={phase:"dbc",dbcPool:pool,dbcConfig:config,poolAddress:pool,curveProgress:0.6,chainReadAt:at(1),dbcSlot:18,migrated:false};
  assert.deepEqual(confirmSignals(null,base).events,[]);
  const legacy=confirmSignals({at:at(0),signals:{indexed:[],migrated:true,locked:true,milestones:[0.5]}},base);
  assert.equal(legacy.signals.migrated,false); assert.equal(legacy.signals.locked,false); assert.deepEqual(legacy.signals.milestones,[]);
  for (const change of [{dbcSlot:18},{dbcSlot:undefined},{dbcPool:other},{dbcConfig:other}])
    assert.deepEqual(confirmSignals(base,{...base,chainReadAt:at(2),...change}).events,[]);
  assert.equal(confirmSignals(base,{...base,dbcSlot:19,chainReadAt:at(2)}).events.filter(e=>e.kind==="marco").length,2);
  const damm={...base,phase:"damm-v2",poolAddress:other,dammSlot:21,migrated:true,lpLockVerified:true};
  assert.equal(marketSnapshot(damm).lpLockVerified,true);
  for (const change of [{dammSlot:null},{dbcPool:null},{chainReadAt:null},{migrated:null},{phase:"desconhecida"}])
    assert.equal(marketSnapshot({...damm,...change}).lpLockVerified,null);
});

test("uma edição preserva também linhas antigas não compreendidas pelo esquema atual",async()=>{
  const slug="ciclo-arquivo"; await createProject(project(slug));
  const file=path.join(process.env.FAROL_DATA_DIR,"projects.json");
  const rows=JSON.parse(await fs.readFile(file)), historic={slug:"linha-antiga",campoAntigo:{contador:0}};
  rows.push(historic); await fs.writeFile(file,JSON.stringify(rows));
  assert.equal((await patch(slug,{tagline:"Texto novo"})).status,200);
  assert.deepEqual(JSON.parse(await fs.readFile(file)).at(-1),historic);
});
