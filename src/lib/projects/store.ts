import { promises as fs } from "node:fs";
import path from "node:path";
import { dataPath, withFileLock } from "../jsonstore";
import { ProjectSchema, type Project, type ProjectInput } from "./schema";

/**
 * Armazenamento em arquivo JSON (data/projects.json), montado como volume no Docker.
 * Simples de inspecionar, versionar e migrar para Postgres quando houver vários clientes.
 */
const DATA_DIR = process.env.FAROL_DATA_DIR?.trim() || path.join(process.cwd(), "data");
const FILE = path.join(DATA_DIR, "projects.json");

let lock: Promise<void> = Promise.resolve();
function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function readRaw(): Promise<unknown[]> {
  try {
    const raw = await fs.readFile(FILE, "utf8");
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) throw new Error("Arquivo de projetos inválido.");
    return arr;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

function parsedProjects(arr: unknown[]): Project[] {
  const out: Project[] = [];
  for (const p of arr) {
    const r = ProjectSchema.safeParse(p);
    if (r.success) out.push(r.data);
    else console.error(`[farol] projeto ignorado em ${FILE}: ${(p as { slug?: string } | null)?.slug ?? "?"} — ${r.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  return out;
}

async function writeAll(list: unknown[]) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(list, null, 2), "utf8");
  await fs.rename(tmp, FILE);
  // Mapa hostname → slug lido pelo proxy (sem parsear todos os projetos a cada requisição).
  const hosts: Record<string, string> = {};
  for (const p of parsedProjects(list)) for (const h of p.hostnames ?? []) hosts[h.toLowerCase()] = p.slug;
  const htmp = `${HOSTS_FILE}.tmp`;
  await fs.writeFile(htmp, JSON.stringify(hosts), "utf8");
  await fs.rename(htmp, HOSTS_FILE);
}

export const HOSTS_FILE = path.join(DATA_DIR, "hostnames.json");

export async function listProjects() {
  return parsedProjects(await readRaw());
}

export async function getProject(slug: string) {
  return (await listProjects()).find((p) => p.slug === slug) ?? null;
}

export async function createProject(input: ProjectInput) {
  const parsed = ProjectSchema.parse(input);
  return withLock(async () => {
    const list = await readRaw();
    if (list.some((p) => (p as Partial<Project> | null)?.slug === parsed.slug)) {
      throw new Error(`Já existe um projeto com o endereço "${parsed.slug}".`);
    }
    const now = new Date().toISOString();
    const project: Project = { ...parsed, createdAt: now, updatedAt: now };
    await writeAll([...list, project]);
    return project;
  });
}

export async function updateProject(slug: string, patch: Partial<ProjectInput>, editor = false) {
  return withLock(async () => {
    const list = await readRaw();
    const idx = list.findIndex((p) => (p as Partial<Project> | null)?.slug === slug);
    if (idx < 0) throw new Error("Projeto não encontrado.");
    const original = list[idx] as Record<string, unknown>, old = ProjectSchema.parse(original);
    const merged = ProjectSchema.parse({ ...old, ...patch, slug });
    const changed = (key: keyof Project) => JSON.stringify(old[key]) !== JSON.stringify(merged[key]);
    if (old.stage === "encerrado" && (merged.stage !== old.stage || changed("hostnames") || old.links.site !== merged.links.site))
      throw new Error("Projeto encerrado; não é possível reativar a operação nem vincular novos domínios.");
    if (editor && (changed("runId") || (old.runId && (changed("launch") || changed("mint") ||
      (changed("stage") && merged.stage !== "encerrado")))))
      throw new Error("Vínculo e recibo do lançador não podem ser alterados pelo editor.");
    merged.updatedAt = new Date().toISOString();
    // O esquema de leitura preenche defaults e ignora campos desconhecidos.
    // Não usar sua projeção para reserializar um registro legado inteiro.
    list[idx] = { ...original, ...Object.fromEntries((Object.keys(merged) as (keyof Project)[])
      .filter(changed).map(k => [k, merged[k]])) };
    await writeAll(list);
    return merged;
  });
}

/** Mesma fila para uma ação com efeito e o encerramento. Um pedido já enviado
 * termina/é registrado antes de confirmar a pausa; outro passo não começa depois. */
export function withProjectOperation<T>(slug: string, fn: () => Promise<T>) {
  return withFileLock(dataPath("project-operations", slug), fn);
}
