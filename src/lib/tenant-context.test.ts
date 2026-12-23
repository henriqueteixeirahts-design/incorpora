import { AsyncLocalStorage } from "node:async_hooks";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { describe, expect, it } from "vitest";
import { getCurrentOrgId, getCurrentRoute, setCurrentOrgId, withOrgContext } from "@/lib/tenant-context";

describe("withOrgContext — escopo por .run(), seguro pra várias organizações na mesma invocação", () => {
  it("fora de qualquer withOrgContext, o contexto está vazio", () => {
    expect(getCurrentOrgId()).toBeNull();
  });

  it("dentro de withOrgContext, getCurrentOrgId devolve o organizationId passado", () => {
    withOrgContext("org-a", () => {
      expect(getCurrentOrgId()).toBe("org-a");
    });
  });

  it("depois que withOrgContext termina, o contexto volta a vazio (não vaza pra continuação de quem chamou)", () => {
    withOrgContext("org-a", () => {
      /* nada */
    });
    expect(getCurrentOrgId()).toBeNull();
  });

  it("duas organizações em sequência não vazam uma pra outra", async () => {
    const seen: string[] = [];

    await withOrgContext("org-a", async () => {
      seen.push(getCurrentOrgId()!);
    });
    await withOrgContext("org-b", async () => {
      seen.push(getCurrentOrgId()!);
    });

    expect(seen).toEqual(["org-a", "org-b"]);
    expect(getCurrentOrgId()).toBeNull();
  });

  it("várias organizações em paralelo (Promise.all) — cada execução só enxerga o próprio organizationId, mesmo intercalando", async () => {
    const orgIds = ["org-1", "org-2", "org-3", "org-4", "org-5"];

    const results = await Promise.all(
      orgIds.map((orgId) =>
        withOrgContext(orgId, async () => {
          // Um await no meio força o event loop a intercalar as execuções
          // paralelas — se o contexto vazasse entre elas, apareceria aqui.
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
          const seenMidway = getCurrentOrgId();
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
          const seenAtEnd = getCurrentOrgId();
          return { orgId, seenMidway, seenAtEnd };
        }),
      ),
    );

    for (const result of results) {
      expect(result.seenMidway).toBe(result.orgId);
      expect(result.seenAtEnd).toBe(result.orgId);
    }
    expect(getCurrentOrgId()).toBeNull();
  });

  it("promessa PREGUIÇOSA devolvida por fn (como a PrismaPromise) roda dentro do contexto — achado da prova do pooler, 2026-11-10", async () => {
    // A PrismaPromise só executa quando alguém chama `.then` — e o `await`
    // de quem chamou acontece DEPOIS que `.run()` já saiu. Sem o tratamento
    // em withOrgContext, `withOrgContext(org, () => prisma.x.findMany())`
    // rodava a consulta sem organização (placeholder): fail-closed, mas
    // quebrado. Este thenable imita esse comportamento.
    const lazy = { then: (resolve: (v: string | null) => void) => resolve(getCurrentOrgId()) };
    const seen = await withOrgContext("org-lazy", () => lazy as unknown as Promise<string | null>);
    expect(seen).toBe("org-lazy");
    expect(getCurrentOrgId()).toBeNull();
  });

  it("withOrgContext aninhado dentro de outro restaura o contexto externo ao sair", () => {
    withOrgContext("org-outer", () => {
      expect(getCurrentOrgId()).toBe("org-outer");

      withOrgContext("org-inner", () => {
        expect(getCurrentOrgId()).toBe("org-inner");
      });

      expect(getCurrentOrgId()).toBe("org-outer");
    });
    expect(getCurrentOrgId()).toBeNull();
  });
});

/**
 * Organização da REQUISIÇÃO (achado de 2026-12-22): no runtime do Next, a
 * página continua num contexto que não herda o `enterWith` feito dentro do
 * `getAccessContext` (em /cash-flow, 9 de 9 consultas sem organização). Aqui
 * isso é reproduzido com `AsyncLocalStorage.snapshot()`: a continuação da
 * "página" roda no contexto capturado ANTES do `setCurrentOrgId`. A
 * requisição falsa usa o mesmo `workAsyncStorage` que o Next abre com `.run()`.
 */
type FakeWorkStore = Parameters<typeof workAsyncStorage.run>[0];
function fakeRequest<T>(route: string, fn: () => T): T {
  return workAsyncStorage.run({ route } as unknown as FakeWorkStore, fn);
}
async function fakeRequireAccessContext(orgId: string) {
  await Promise.resolve(); // como o getAccessContext: consulta antes de setar
  setCurrentOrgId(orgId);
}

describe("setCurrentOrgId — organização amarrada à requisição do Next", () => {
  it("a continuação da página que NÃO herda o enterWith enxerga a organização da requisição", async () => {
    const seen = await fakeRequest("/pagina", async () => {
      const pageContinuation = AsyncLocalStorage.snapshot();
      await fakeRequireAccessContext("org-a");
      return pageContinuation(() => getCurrentOrgId());
    });
    expect(seen).toBe("org-a");
  });

  it("duas requisições simultâneas, cada uma com sua organização, não se cruzam", async () => {
    const run = (orgId: string) =>
      fakeRequest(`/r-${orgId}`, async () => {
        const pageContinuation = AsyncLocalStorage.snapshot();
        await new Promise((r) => setTimeout(r, Math.random() * 10));
        await fakeRequireAccessContext(orgId);
        await new Promise((r) => setTimeout(r, Math.random() * 10));
        return pageContinuation(() => getCurrentOrgId());
      });
    const orgs = ["org-1", "org-2", "org-3", "org-4", "org-5"];
    expect(await Promise.all(orgs.map(run))).toEqual(orgs);
  });

  it("requisição que não passou pelo login continua sem organização (fail-closed)", async () => {
    expect(await fakeRequest("/sem-login", async () => getCurrentOrgId())).toBeNull();
  });

  it("withOrgContext (jobs) vence a organização da requisição, e ela volta depois", async () => {
    const seen = await fakeRequest("/cron", async () => {
      const pageContinuation = AsyncLocalStorage.snapshot();
      await fakeRequireAccessContext("org-usuario");
      return pageContinuation(() => [withOrgContext("org-job", () => getCurrentOrgId()), getCurrentOrgId()]);
    });
    expect(seen).toEqual(["org-job", "org-usuario"]);
  });

  it("fora de requisição não há rota nem organização da requisição", () => {
    expect(getCurrentRoute()).toBeNull();
    expect(getCurrentOrgId()).toBeNull();
  });

  it("getCurrentRoute devolve a rota da requisição", () => {
    expect(fakeRequest("/cash-flow", () => getCurrentRoute())).toBe("/cash-flow");
  });
});
