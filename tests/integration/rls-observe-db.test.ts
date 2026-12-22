import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { RLS_OBSERVE_JOB_NAME } from "@/lib/rls-observe";
import { dispatchPendingJobAlerts, type DispatchDb } from "../../supabase/functions/job-alert-dispatch/dispatch";
import { asOrg, fixturePrisma } from "./helpers/tenant";

/**
 * Semana de observação da Etapa 4 GRAVADA NO BANCO (2026-12-22, decisão do
 * usuário) — ver src/lib/rls-observe.ts. O log da Vercel no Hobby dura menos
 * de 1 hora; a prova da semana é ler `job_runs`, não o log. Estes testes
 * usam o cliente `prisma` REAL (com a extensão), não um gravador falso: uma
 * consulta sem organização no contexto tem que virar linha no banco.
 *
 * Controle negativo registrado no commit: com a gravação desligada (o
 * `execute` do observador trocado por um que não grava), o primeiro teste
 * falha — a linha não aparece.
 *
 * O observador real deduplica em memória durante o processo (por chave e
 * dia), então cada teste consulta um model/operação próprio.
 */
type ObserveRow = {
  status: string;
  triggeredBy: string;
  organizationId: string | null;
  alertSentAt: Date | null;
  summary: { key: string; model: string; operation: string; callSite: string };
};

let app: Client;

async function observeRows(): Promise<ObserveRow[]> {
  return fixturePrisma().$queryRawUnsafe<ObserveRow[]>(
    `SELECT status::text, "triggeredBy"::text AS "triggeredBy", "organizationId", "alertSentAt", summary
       FROM job_runs WHERE "jobName" = $1 ORDER BY "startedAt"`,
    RLS_OBSERVE_JOB_NAME,
  );
}

async function waitForRows(match: (r: ObserveRow) => boolean, atLeast: number, timeoutMs = 3000): Promise<ObserveRow[]> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const rows = (await observeRows()).filter(match);
    if (rows.length >= atLeast || Date.now() > until) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const ORG_ID = "00000000-0000-0000-0000-0000000000a1";

beforeAll(async () => {
  app = new Client({ connectionString: process.env.DATABASE_URL });
  await app.connect();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fixturePrisma().$executeRawUnsafe(`DELETE FROM job_runs WHERE "jobName" = $1`, RLS_OBSERVE_JOB_NAME);
});

afterAll(async () => {
  await app.end();
});

describe("observação do RLS gravada no banco", () => {
  it("consulta a tabela protegida SEM organização no contexto vira UMA linha em job_runs (SUCCESS, EVENT, sem organização)", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    for (let i = 0; i < 3; i++) await prisma.customer.findMany({ take: 1 }); // mesma linha = mesma chave: não duplica

    const rows = await waitForRows((r) => r.summary.model === "Customer" && r.summary.operation === "findMany", 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "SUCCESS", triggeredBy: "EVENT", organizationId: null, alertSentAt: null });
    expect(rows[0].summary.callSite).toContain("rls-observe-db.test.ts"); // aponta o ponto de chamada, não o Prisma
    expect(rows[0].summary.key).toBe(`Customer|findMany|${rows[0].summary.callSite}`);

    await new Promise((r) => setTimeout(r, 300)); // dá tempo de uma 2ª gravação indevida aparecer
    expect((await observeRows()).filter((r) => r.summary.model === "Customer" && r.summary.operation === "findMany")).toHaveLength(1);
  });

  it("com organização no contexto, não grava", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    await asOrg(ORG_ID, () => prisma.broker.count());
    await new Promise((r) => setTimeout(r, 300));
    expect((await observeRows()).filter((r) => r.summary.model === "Broker")).toHaveLength(0);
  });

  it("desligada (sem RLS_OBSERVE=1), não grava", async () => {
    await prisma.supplier.findMany({ take: 1 });
    await new Promise((r) => setTimeout(r, 300));
    expect((await observeRows()).filter((r) => r.summary.model === "Supplier")).toHaveLength(0);
  });

  it("nunca vira e-mail: o despacho de alerta ignora as linhas da observação", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    await prisma.unit.count();
    const rows = await waitForRows((r) => r.summary.model === "Unit", 1);
    expect(rows).toHaveLength(1);

    const db: DispatchDb = { query: async (text, params) => (await app.query(text, params)).rows };
    const config = { resendApiKey: "re_test_placeholder", to: "alertas@teste.local", from: "Incorpora <alertas@teste.local>", environmentLabel: "teste" };
    const fetchMock = vi.fn(async () => new Response('{"id":"email_test"}', { status: 200 }));
    await dispatchPendingJobAlerts(db, config, fetchMock as unknown as typeof fetch);
    const mine = fetchMock.mock.calls.filter((c) => String((c as unknown as [string, RequestInit])[1].body).includes(RLS_OBSERVE_JOB_NAME));
    expect(mine).toHaveLength(0);
  });
});
