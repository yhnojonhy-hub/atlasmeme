import { NextResponse } from "next/server";
import { integrations, writePrerequisites } from "@/lib/adapters/registry";
import { diagnose } from "@/lib/readiness";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const list = integrations();
  const app = { version: process.env.npm_package_version ?? "0.1.0", region: process.env.FAROL_REGION?.trim() || "local" };
  const headers = { "Cache-Control": "no-store" };
  // ?quick=1: liveness do processo (usado pelo healthcheck do container). Não consulta terceiros,
  // para que um RPC público lento não marque o container como indisponível.
  if (new URL(req.url).searchParams.get("quick") === "1") {
    return NextResponse.json({
      ok: true,
      mode: "quick",
      integrations: list.map((i) => ({ id: i.id, configured: i.configured })),
      app,
    }, { headers });
  }
  const report = await diagnose(list, writePrerequisites(), app);
  return NextResponse.json(report, { status: report.ok ? 200 : 503, headers });
}
