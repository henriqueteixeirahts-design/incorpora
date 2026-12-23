// Semana de observação do RLS (Pilar 2, Etapa 4 — preparada em 2026-11-08,
// DESLIGADA por padrão). Com `RLS_OBSERVE=1` na Vercel, toda consulta do
// Prisma a uma tabela que vai ganhar policy, feita SEM organização no
// contexto, é registrada — sem bloquear nada, sem mudar resultado. Cada uma
// dessas consultas é uma que a policy faria devolver "nada" (ou recusar a
// escrita) quando a Etapa 4 ligar: é a lista do que corrigir antes, achada de
// graça em produção.
//
// Onde fica o registro (2026-12-22, decisão do usuário): NO BANCO, em
// `job_runs`, além do log. O log de execução da Vercel no plano Hobby dura
// menos de 1 hora; um "zero ocorrências" lido dele depois de 7 dias seria um
// zero de log apagado (mesmo motivo dos alertas operacionais em 2026-11-10).
//
// Formato da linha: `jobName = 'rls-observe'`, status SUCCESS (de propósito:
// a Edge Function de alerta só entrega FAILURE, então isto NUNCA vira
// e-mail), `triggeredBy = EVENT`, sem organização, `summary = { key, model,
// operation, callSite, firstSeenAt }`.
//
// Deduplicação: uma linha por (model, operação, ponto de chamada) POR DIA —
// em memória (não vai ao banco a cada consulta) e no banco (`NOT EXISTS`,
// vale entre processos; duas instâncias frias ao mesmo tempo podem, no pior
// caso, gravar a mesma chave duas vezes — inofensivo para a leitura). Teto:
// no máximo `cap` chaves distintas por dia + uma linha "__teto__" avisando
// que passou (a tabela não cresce sem limite).
//
// Gravação pelo CLIENTE BASE (src/lib/prisma.ts passa
// `base.$executeRawUnsafe`), nunca pelo cliente estendido — e `JobRun` está
// nas exceções abaixo, então gravar nunca observa a si mesmo. Disparar e
// esquecer: nunca lança; falha de gravação vira só um console.error.
//
// Fora da observação, de propósito (docs/RLS_INVENTARIO_TIERS.md,
// "Exceções"): catálogo global sem RLS (`Permission`), a própria fronteira
// (`Organization`), usuário (vinculado por `AccessGrant`), papéis de
// sistema com organização nula (`Role`, `RolePermission`) e `JobRun`
// (batimento do despacho de alerta e watchdog sem organização). SQL bruto
// também fica de fora — os únicos usos são `list_active_org_ids()` e
// `resolve_user_organization()`, funções SECURITY DEFINER feitas pra rodar
// sem contexto.

import { keepAlive } from "@/lib/operational-alerts";

export const RLS_OBSERVE_JOB_NAME = "rls-observe";
export const RLS_OBSERVE_CAP_PER_DAY = 50;
export const RLS_OBSERVE_OVERFLOW_KEY = "__teto__";

const EXCLUDED_MODELS = new Set(["Organization", "User", "Permission", "Role", "RolePermission", "JobRun"]);

type Execute = (sql: string, ...params: unknown[]) => Promise<number>;

type ObserverOptions = {
  cap?: number;
  now?: () => Date;
};

// $1 summary, $2 chave, $3 teto. Grava se a chave ainda não existe hoje e o teto do dia não foi atingido.
const INSERT_SQL = `
  INSERT INTO job_runs (id, "jobName", "organizationId", status, "triggeredBy", "startedAt", "finishedAt", summary)
  SELECT gen_random_uuid(), '${RLS_OBSERVE_JOB_NAME}', NULL, 'SUCCESS', 'EVENT', now(), now(), $1::jsonb
   WHERE NOT EXISTS (SELECT 1 FROM job_runs
                      WHERE "jobName" = '${RLS_OBSERVE_JOB_NAME}' AND ("startedAt")::date = (now())::date
                        AND summary ->> 'key' = $2)
     AND (SELECT count(*) FROM job_runs
           WHERE "jobName" = '${RLS_OBSERVE_JOB_NAME}' AND ("startedAt")::date = (now())::date
             AND summary ->> 'key' <> '${RLS_OBSERVE_OVERFLOW_KEY}') < $3`;

export function isRlsObserveEnabled() {
  return process.env.RLS_OBSERVE === "1";
}

/**
 * Primeira linha da pilha que aponta pro código do app (não pro Prisma nem pra este arquivo).
 *
 * `callerStack`: a pilha capturada pelo Prisma NO MOMENTO da chamada
 * (`__internalParams.callsite`, ver src/lib/prisma.ts). Sem ela, a pilha daqui
 * quase nunca tem o código do app: o Prisma só executa a consulta no `.then`,
 * num passo posterior, quando quem chamou já saiu da pilha (achado de
 * 2026-12-22 — a versão só de log gravava "desconhecido" em praticamente toda
 * ocorrência).
 */
function appCallSite(callerStack?: string): string {
  const lines = (callerStack ?? new Error().stack ?? "").split("\n").slice(1);
  const outsidePrisma = (l: string) => l.trim().startsWith("at ") && !/lib[\\/]rls-observe\.|lib[\\/]prisma\.|node_modules|node:internal|\(native\)|<anonymous>/.test(l);
  // Preferência: código do app em src/. Senão (script, teste), o primeiro quadro fora do Prisma e deste arquivo.
  const line = lines.find((l) => /src[\\/](server|app|lib)/.test(l) && outsidePrisma(l)) ?? lines.find(outsidePrisma);
  return (line ?? "desconhecido").trim().replace(/^at\s+/, "").slice(0, 300);
}

export function createRlsObserver(execute: Execute, options: ObserverOptions = {}) {
  const cap = options.cap ?? RLS_OBSERVE_CAP_PER_DAY;
  let day = "";
  const seen = new Set<string>(); // chaves já enviadas ao banco hoje (inclui o "__teto__")

  async function write(key: string, entry: { model: string; operation: string; route?: string; callSite: string }) {
    const summary = { key, ...entry, firstSeenAt: new Date().toISOString() };
    const inserted = await execute(INSERT_SQL, JSON.stringify(summary), key, cap);
    if (inserted > 0) return;
    // Chave já gravada hoje, ou teto do dia atingido (por este ou outro processo): no segundo caso, uma linha de aviso.
    const overflow = { key: RLS_OBSERVE_OVERFLOW_KEY, model: entry.model, operation: entry.operation, callSite: entry.callSite, firstSeenAt: summary.firstSeenAt };
    await execute(
      `${INSERT_SQL.replace("< $3", ">= $3")}`,
      JSON.stringify(overflow),
      RLS_OBSERVE_OVERFLOW_KEY,
      cap,
    );
  }

  /** Disparar e esquecer: devolve uma promessa que nunca rejeita (para teste); quem chama não espera. */
  return function observeQueryWithoutOrg(model: string | undefined, operation: string, orgId: string | null, callerStack?: string, route?: string | null): Promise<void> {
    try {
      if (orgId !== null || !model || EXCLUDED_MODELS.has(model) || !isRlsObserveEnabled()) return Promise.resolve();
      const today = (options.now?.() ?? new Date()).toISOString().slice(0, 10);
      if (today !== day) {
        day = today;
        seen.clear();
      }
      const callSite = appCallSite(callerStack);
      // Rota do Next (ex.: "/cash-flow") quando houver: no build de produção o
      // ponto de chamada colapsa num endereço do código minificado (medido em
      // 2026-12-22), e a rota continua legível. Fora de requisição, formato antigo.
      const key = route ? `${model}|${operation}|${route}|${callSite}` : `${model}|${operation}|${callSite}`;
      if (seen.has(key) || seen.has(RLS_OBSERVE_OVERFLOW_KEY)) return Promise.resolve();
      seen.add(key);
      if (seen.size > cap) seen.add(RLS_OBSERVE_OVERFLOW_KEY);
      console.warn(JSON.stringify({ event: "rls-observe-no-org", model, operation, route: route ?? null, callSite }));
      const promise = write(key, { model, operation, ...(route ? { route } : {}), callSite }).catch((error: unknown) => {
        try {
          console.error(
            JSON.stringify({ event: "rls-observe-write-failed", model, operation, callSite, error: error instanceof Error ? error.message : String(error) }),
          );
        } catch {
          // nunca propaga
        }
      });
      keepAlive(promise);
      return promise;
    } catch {
      return Promise.resolve();
    }
  };
}
