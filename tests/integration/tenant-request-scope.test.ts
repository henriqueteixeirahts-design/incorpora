import { AsyncLocalStorage } from "node:async_hooks";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { RLS_OBSERVE_JOB_NAME } from "@/lib/rls-observe";
import { setCurrentOrgId } from "@/lib/tenant-context";
import { fixturePrisma } from "./helpers/tenant";

/**
 * Achado bloqueante da Etapa 4 (2026-12-22): no runtime do Next, a página
 * que faz `await requireAccessContext()` continua num contexto que não herda
 * o `enterWith` feito lá dentro — em /cash-flow, 9 de 9 consultas rodavam sem
 * organização (com RLS ligado, voltariam vazias). Correção: a organização
 * também fica amarrada à requisição do Next (`workAsyncStorage`), ver
 * src/lib/tenant-context.ts.
 *
 * Reprodução: a requisição falsa usa o mesmo `workAsyncStorage` que o Next
 * abre com `.run()`; a continuação da "página" roda num contexto capturado
 * ANTES do `setCurrentOrgId` (`AsyncLocalStorage.snapshot()`), que é a perda
 * medida no app. Consulta real pelo cliente `prisma` (com a extensão).
 *
 * Os dois jobs do CI provam coisas diferentes:
 * - `test` (sem RLS): a consulta da página não aparece na observação
 *   (= tinha organização no contexto).
 * - `test-rls` (RLS ligado): além disso, a consulta devolve o cliente da
 *   própria organização e NÃO o da outra — o efeito que importa.
 *
 * Controle negativo registrado no commit: sem a organização da requisição
 * (getCurrentOrgId lendo só o AsyncLocalStorage, como antes), o primeiro
 * teste falha nos dois jobs.
 */
const RLS = process.env.RLS_ETAPA4_ENABLED === "1";

type FakeWorkStore = Parameters<typeof workAsyncStorage.run>[0];
function fakeRequest<T>(route: string, fn: () => T): T {
  return workAsyncStorage.run({ route } as unknown as FakeWorkStore, fn);
}
/** Como o getAccessContext: consulta antes, só então seta a organização. */
async function fakeRequireAccessContext(orgId: string) {
  await new Promise((r) => setTimeout(r, 5));
  setCurrentOrgId(orgId);
}

type ObserveRow = { summary: { key: string; model: string; route?: string } };
async function observeRows(route: string): Promise<ObserveRow[]> {
  await new Promise((r) => setTimeout(r, 400)); // a gravação é disparar-e-esquecer
  const rows = await fixturePrisma().$queryRawUnsafe<ObserveRow[]>(
    `SELECT summary FROM job_runs WHERE "jobName" = $1`,
    RLS_OBSERVE_JOB_NAME,
  );
  return rows.filter((r) => r.summary.route === route);
}

let orgA: string;
let orgB: string;
let customerIds: string[] = [];

beforeAll(async () => {
  const fx = fixturePrisma();
  orgA = (await fx.organization.create({ data: { name: "Org A — escopo da requisição" } })).id;
  orgB = (await fx.organization.create({ data: { name: "Org B — escopo da requisição" } })).id;
  const a = await fx.customer.create({ data: { organizationId: orgA, name: "Cliente A — requisição", document: "11122233344" } });
  const b = await fx.customer.create({ data: { organizationId: orgB, name: "Cliente B — requisição", document: "55566677788" } });
  customerIds = [a.id, b.id];
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fixturePrisma().$executeRawUnsafe(`DELETE FROM job_runs WHERE "jobName" = $1`, RLS_OBSERVE_JOB_NAME);
});

afterAll(async () => {
  const fx = fixturePrisma();
  await fx.customer.deleteMany({ where: { id: { in: customerIds } } });
  await fx.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
});

describe("organização da requisição do Next chega à consulta da página", () => {
  it("consulta numa continuação que não herda o enterWith usa a organização da requisição", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const names = await fakeRequest("/teste-pagina", async () => {
      const pageContinuation = AsyncLocalStorage.snapshot();
      await fakeRequireAccessContext(orgA);
      return pageContinuation(async () => {
        const rows = await prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { name: true } });
        return rows.map((r) => r.name);
      });
    });

    expect(await observeRows("/teste-pagina"), "a consulta da página rodou sem organização no contexto").toHaveLength(0);
    expect(names).toContain("Cliente A — requisição");
    if (RLS) expect(names).not.toContain("Cliente B — requisição");
  });

  it("requisição que não passou pelo login: consulta sem organização é observada, com a rota (e com RLS volta vazia)", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const names = await fakeRequest("/teste-sem-login", async () => {
      const rows = await prisma.customer.findMany({ where: { id: { in: customerIds } }, select: { name: true } });
      return rows.map((r) => r.name);
    });

    const rows = await observeRows("/teste-sem-login");
    expect(rows).toHaveLength(1);
    expect(rows[0].summary.model).toBe("Customer");
    expect(rows[0].summary.key).toContain("|/teste-sem-login|");
    if (RLS) expect(names).toEqual([]);
  });
});
