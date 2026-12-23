import { AsyncLocalStorage } from "node:async_hooks";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";

/**
 * RLS (docs/ESPEC_MULTITENANT_FUNDACOES.md, Pilar 2) — carrega o
 * `organizationId` da execução atual, pra `src/lib/prisma.ts` saber qual
 * `app.current_org_id` setar em cada transação. Duas formas de entrar,
 * cada uma certa pro seu chamador — nunca misturar:
 *
 * 1. `setCurrentOrgId` (usa `enterWith`) — `requireAccessContext()`
 *    (`src/server/auth-context.ts`) chama isso como último passo antes de
 *    devolver o `AccessContext`. `enterWith` (não `.run()`) porque não há
 *    um único ponto que "envolve" a requisição inteira no App Router —
 *    cada Server Component/Action já roda como sua própria invocação
 *    isolada (o mesmo princípio que o próprio Next.js usa pra
 *    `headers()`/`cookies()` funcionarem por requisição). Cada requisição
 *    é sua própria invocação de topo, então não há "continuação do
 *    orquestrador" pra vazar contexto.
 * 2. `withOrgContext` (usa `.run()`) — pra qualquer código que processa
 *    MAIS DE UMA organização na mesma invocação (ex.: `runJobForOrganization`
 *    dentro do loop de `runJobForAllOrganizations`, em
 *    `src/server/jobs.ts`). Aqui SIM existe uma continuação do
 *    orquestrador (o loop) depois de cada organização processada —
 *    `enterWith` vazaria o contexto da última organização pra próxima
 *    iteração (ou pro código depois do loop). `.run()` escopa o contexto
 *    só pela duração da função passada, sem esse risco — é por isso que
 *    jobs administrativos não precisam de uma conexão de banco separada
 *    só por causa de propagação de contexto: o problema é resolvido pelo
 *    mecanismo certo de `AsyncLocalStorage`, não contornado com bypass.
 */
const orgContextStorage = new AsyncLocalStorage<string>();

/**
 * Organização da REQUISIÇÃO do Next (achado de 2026-12-22, ver
 * docs/STATUS_IMPLANTACAO.md, "contexto de organização não chega às
 * páginas"). O `enterWith` feito dentro do `getAccessContext` NÃO volta pra
 * página que fez `await requireAccessContext()` no runtime do Next (medido:
 * em /cash-flow, 9 de 9 consultas sem organização), e com a semântica do
 * Node 24 (`AsyncContextFrame`) não volta em lugar nenhum. Então a
 * organização também fica amarrada ao objeto da requisição que o próprio
 * Next abre com `.run()` no início de toda página, server action e rota de
 * API (`workAsyncStorage` — o mesmo que `headers()`/`cookies()` usam), e que
 * envolve tudo o que roda nela.
 *
 * - WeakMap por objeto de requisição: uma requisição nunca enxerga a de
 *   outra; some junto com a requisição.
 * - Prioridade: o contexto explícito (`withOrgContext`, jobs e testes)
 *   vence; a requisição só preenche quando ele está vazio.
 * - Fora de requisição (scripts, testes, cron fora do Next) não há objeto
 *   de requisição: continua `null` (fail-closed).
 * - API interna do Next (`next/dist/...`): se uma atualização mudar o
 *   caminho, o import quebra o build; se mudar o comportamento, o teste
 *   tests/integration/tenant-request-scope.test.ts e a observação acusam.
 */
const requestOrgIds = new WeakMap<object, string>();

function currentRequest(): object | undefined {
  return workAsyncStorage.getStore() ?? undefined;
}

/** Rota do Next em execução (ex.: "/cash-flow"), ou null fora de requisição. Usada pela observação do RLS. */
export function getCurrentRoute(): string | null {
  return workAsyncStorage.getStore()?.route ?? null;
}

export function setCurrentOrgId(organizationId: string) {
  orgContextStorage.enterWith(organizationId);
  const request = currentRequest();
  if (request) requestOrgIds.set(request, organizationId);
}

/**
 * Roda `fn` com `organizationId` como contexto de tenant, escopado só à
 * duração de `fn` — seguro pra chamar em sequência ou em paralelo
 * (`Promise.all`) por várias organizações na mesma invocação, sem uma
 * vazar contexto pra outra nem pra continuação de quem chamou depois que
 * `fn` termina.
 */
export function withOrgContext<T>(organizationId: string, fn: () => T): T {
  return orgContextStorage.run(organizationId, () => {
    const result = fn();
    // Promessa PREGUIÇOSA (a PrismaPromise só executa quando alguém chama
    // `.then`): sem isto, `withOrgContext(org, () => prisma.x.findMany())`
    // executava a consulta no `await` de quem chamou — já fora do `.run()`,
    // sem organização no contexto (placeholder). Achado pela prova do pooler
    // (scripts/prove-pooler-tenant-context.ts, 2026-11-10), igual com e sem
    // pooler. `Promise.resolve` chama o `.then` num job agendado AQUI
    // dentro, que herda o contexto. Promessa comum (função async) passa
    // inalterada — `Promise.resolve(p) === p`.
    if (result !== null && typeof result === "object" && typeof (result as { then?: unknown }).then === "function") {
      return Promise.resolve(result) as T;
    }
    return result;
  });
}

/** `null` quando nenhuma requisição setou contexto ainda — a extensão do Prisma trata isso como "sem organização" (fail-closed, nunca abre RLS por omissão). */
export function getCurrentOrgId(): string | null {
  const explicit = orgContextStorage.getStore();
  if (explicit) return explicit;
  const request = currentRequest();
  return (request && requestOrgIds.get(request)) || null;
}
