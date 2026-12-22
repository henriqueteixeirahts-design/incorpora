import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RLS_OBSERVE_OVERFLOW_KEY, createRlsObserver } from "./rls-observe";

const ORG = "11111111-1111-1111-1111-111111111111";

/** Gravador falso: guarda cada chamada (SQL + parâmetros) e simula "gravou 1 linha". */
function fakeExecute(result = 1) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const execute = vi.fn(async (sql: string, ...params: unknown[]) => {
    calls.push({ sql, params });
    return result;
  });
  return { execute, calls };
}

describe("rls-observe — semana de observação da Etapa 4 (só registra, nunca bloqueia)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    warn.mockRestore();
    error.mockRestore();
  });

  it("desligada por padrão: sem RLS_OBSERVE=1 não registra nem grava nada", async () => {
    const { execute } = fakeExecute();
    await createRlsObserver(execute)("Customer", "findMany", null);
    expect(warn).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("ligada: grava no banco (e no log) uma vez por (model, operação, ponto de chamada)", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const { execute, calls } = fakeExecute();
    const observe = createRlsObserver(execute);
    await observe("Customer", "findMany", null);
    await observe("Customer", "findMany", null);
    await observe("Customer", "create", null);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    const summary = JSON.parse(String(calls[0].params[0]));
    expect(summary).toMatchObject({ model: "Customer", operation: "findMany" });
    expect(summary.key).toBe(`Customer|findMany|${summary.callSite}`);
    expect(calls[0].sql).toMatch(/'SUCCESS'/); // nunca FAILURE: a Edge Function de alerta só entrega FAILURE
    expect(calls[0].sql).not.toMatch(/'FAILURE'/);
  });

  it("ligada: com organização no contexto, não registra", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const { execute } = fakeExecute();
    await createRlsObserver(execute)("Customer", "findMany", ORG);
    expect(execute).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("ligada: exceções do inventário e SQL bruto (sem model) ficam de fora", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const { execute } = fakeExecute();
    const observe = createRlsObserver(execute);
    for (const model of ["Organization", "User", "Permission", "Role", "RolePermission", "JobRun"]) {
      await observe(model, "findMany", null);
    }
    await observe(undefined, "$queryRaw", null);
    expect(execute).not.toHaveBeenCalled();
  });

  it("dia novo: a mesma chave volta a ser gravada (uma linha por chave por dia)", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const { execute } = fakeExecute();
    let now = new Date("2026-12-23T10:00:00Z");
    const observe = createRlsObserver(execute, { now: () => now });
    await observe("Customer", "findMany", null);
    await observe("Customer", "findMany", null);
    now = new Date("2026-12-24T10:00:00Z");
    await observe("Customer", "findMany", null);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("teto atingido no banco: tenta a linha de aviso '__teto__' e para de ir ao banco depois do teto em memória", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const { execute, calls } = fakeExecute(0); // banco recusa: teto já atingido
    const observe = createRlsObserver(execute, { cap: 2 });
    for (const op of ["findMany", "findFirst", "count", "create", "update"]) await observe("Customer", op, null);

    const overflowCalls = calls.filter((c) => c.params[1] === RLS_OBSERVE_OVERFLOW_KEY);
    expect(overflowCalls.length).toBeGreaterThan(0);
    expect(overflowCalls[0].sql).toMatch(/>= \$3/);
    // 3 chaves chegam a tentar (a 3ª passa do teto 2 e liga a trava em memória); as outras 2 nem vão ao banco.
    expect(calls.filter((c) => c.params[1] !== RLS_OBSERVE_OVERFLOW_KEY)).toHaveLength(3);
  });

  it("disparar e esquecer: falha de gravação não lança, só registra console.error", async () => {
    vi.stubEnv("RLS_OBSERVE", "1");
    const observe = createRlsObserver(async () => {
      throw new Error("banco fora");
    });
    await expect(observe("Customer", "findMany", null)).resolves.toBeUndefined();
    expect(String(error.mock.calls[0][0])).toContain("rls-observe-write-failed");
  });
});
