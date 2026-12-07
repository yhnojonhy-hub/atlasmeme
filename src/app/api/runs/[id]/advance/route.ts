import { NextResponse } from "next/server";
import { z } from "zod";
import { advance } from "@/lib/launcher/runner";
import { getRun } from "@/lib/launcher/store";
import { STEP_IDS } from "@/lib/launcher/types";
import { authorizeApi } from "@/lib/session";

export const dynamic = "force-dynamic";

const Body = z.object({
  stepId: z.enum(STEP_IDS).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  /** true: espera o pipeline avançar até parar; false: dispara e devolve. */
  wait: z.boolean().default(true),
});

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { denied } = await authorizeApi(req);
  if (denied) return denied;
  const { id } = await ctx.params;
  if (!(await getRun(id))) return NextResponse.json({ ok: false, error: "Execução não encontrada." }, { status: 404 });
  // Corpo ausente mantém o "continuar" sem parâmetros; JSON inválido não dispara a execução.
  const body = Body.safeParse(await req.text().then(text => text.length ? JSON.parse(text) : {}).catch(() => null));
  if (!body.success) return NextResponse.json({ ok: false, error: "Pedido inválido.", issues: body.error.issues }, { status: 400 });
  const { stepId, payload, wait } = body.data;
  if (!wait) {
    void advance(id, { stepId, payload }).catch((e) => console.error("[farol] advance:", e));
    return NextResponse.json({ ok: true, started: true }, { status: 202 });
  }
  try {
    const run = await advance(id, { stepId, payload });
    const post = stepId === "social" && payload?.xPostId !== undefined;
    const invoice = stepId === "dominio" && payload?.orderId !== undefined;
    if (post || invoice) {
      const step = run?.steps.find(s => s.id === stepId);
      if (!step || (post ? step.output.xPostId !== payload?.xPostId : step.output.purchaseRef !== `porkbun:order:${payload?.orderId}`))
        return NextResponse.json({ ok: false, error: step?.needs ?? "Comprovante não conciliado. Consulte o estado do passo.", run }, { status: 409 });
    } else if (!run || run.status === "falhou")
      return NextResponse.json({ ok: false, error: "Execução não concluída; consulte seu estado.", run }, { status: 409 });
    return NextResponse.json({ ok: true, run });
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : "Não foi possível avançar." }, { status: 409 });
  }
}
