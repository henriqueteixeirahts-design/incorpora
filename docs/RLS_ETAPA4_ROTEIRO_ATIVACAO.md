# RLS Etapa 4 — roteiro de ativação em produção

> Escrito em 2026-11-10 com o aprendizado da Etapa 4 inteira provada no CI (job `test-rls`): os 17 grupos aplicados na imagem real do Supabase, suíte completa com RLS ligado, fronteira das 84 tabelas, reversão de cada grupo, prova do pooler e oráculo — tudo verde. Nada deste roteiro foi executado em produção.
>
> Regra: **um grupo por deploy**. Nenhum passo começa sem o anterior conferido. Qualquer item de "pare" → reverter o grupo (seção 4) e me chamar.

## 0. Antes do Grupo 1 (uma vez só)

| # | O quê | Como confirmar |
|---|---|---|
| 0.1 | Corrente do alerta funcionando ponta a ponta | ✅ **CUMPRIDO** 16/11/2026: 7 alertas entregues às 20:12 UTC, e-mails recebidos, cron-job.org batendo desde 20:35 UTC (ver STATUS) |
| 0.2 | PR #1 mergeado e no ar (login por `resolve_user_organization()`) | login testado em janela anônima (plano de reversão do login no STATUS) |
| 0.3 | Prova do pooler contra a produção | ⚪ **DISPENSADA** (decisão do usuário, 2026-12-22) — não é "cumprida". Motivo: a senha do `app_user` não é recuperável (variável *sensitive* na Vercel) e a prova já passou no CI (PgBouncer em modo transação, controles negativos, nos jobs `test` e `test-rls`). **Risco residual aceito**: a diferença entre PgBouncer e o Supavisor da produção. Se um grupo ativado mostrar dado de outra organização ou `42501` inesperado, a primeira suspeita é essa diferença — reverter o grupo e rodar a prova contra a produção depois da troca de senha programada |
| 0.4 | No ar, vindos deste branch: correção da extensão do Prisma (`prisma` global dentro de `$transaction` sem contexto — **sem ela, a comissão quebra em silêncio no Grupo 1**), login barulhento (`count_user_access_grants`), trava contra SET de sessão | CI verde no master com os jobs `test` e `test-rls` |
| 0.5 | Semana de observação: `RLS_OBSERVE=1` na Vercel (Production) por 7 dias | Vercel → Logs, buscar `rls-observe-no-org`: **zero** ocorrências em tabela dos grupos. Cada ocorrência é uma consulta que, com RLS, voltaria vazia — me mande o `callSite`. **⚠️ (2026-12-22) Este critério não vale como está**: no plano Hobby o log dura menos de 1 hora, então "zero no log" depois de 7 dias não prova nada. Antes de ligar, as ocorrências passam a ser gravadas no banco, com controle negativo (ver STATUS, "2026-12-22"). **Gravação pronta** (commit `4032e2b`): a conferência passa a ser `SELECT summary FROM job_runs WHERE "jobName" = 'rls-observe'`. **⛔ (2026-12-22, noite) Antes de ligar, ver o achado bloqueante no STATUS ("contexto de organização não chega às páginas"):** o resultado da semana já é conhecido (não será zero), o teto de 50/dia estoura no primeiro dia e, no build de produção, o ponto de chamada colapsa num único endereço do código minificado. **✅ (2026-12-23) Corrigido** (STATUS, "2026-12-23"): no app real, 0 ocorrências nas 43 telas; a observação grava também a rota (`summary.route`). Pode ligar depois do merge da correção |
| 0.6 | Backup recente | Supabase → Database → Backups: backup do dia existe |

## 1. Passo a passo de CADA grupo

1. **Promover** (eu faço, ou você roda): `node scripts/rls-promote-group.mjs <N>` → cria `prisma/migrations/<data>_rls_etapa4_grupo_NN/`. O script recusa pular a ordem e promover duas vezes.
2. **Commit e push no master** (só esse arquivo). O CI roda `test` e `test-rls`; espere os dois verdes.
3. **Deploy**: Vercel → Deployments → o deploy do commit fica "Ready" (o build aplica a migration antes do `next build`; se a migration falhar, o build falha e nada muda).
4. **Conferência imediata (5 min)** — Supabase → SQL Editor, cole e rode (só leitura):
   ```sql
   SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
          (SELECT string_agg(p.polname, ',') FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relrowsecurity
    ORDER BY 1;
   ```
   Esperado: as tabelas de todos os grupos ativados até agora, `rls = force = true`, `policies = tenant_isolation`.
5. **Teste na tela** (janela anônima, sua conta): abrir as telas do grupo (coluna "Telas" abaixo), conferir que os registros aparecem e **criar ou editar um registro** de teste.
6. **Observar** pelo tempo da coluna "Esperar":
   - Vercel → Logs: buscar `row-level security` e `42501` → **zero**.
   - Supabase → Logs → Postgres: buscar `row-level security` → **zero**.
   - Vercel → Logs: buscar `login-org-resolution-failed` → **zero**.
   - Depois do cron das 03:00 UTC: `recalculate-installments` com SUCCESS (tela de Jobs) e auditoria do dia com V1-V7 OK (tela de Auditoria).
7. Tudo limpo → próximo grupo.

**Pare e reverta (seção 4)** se: qualquer `42501`/`row-level security` no log; tela do grupo vazia ou erro ao salvar; job FAILURE; auditoria com check novo em ALERT; `login-org-resolution-failed`; qualquer número diferente do que era antes.

## 2. Ordem final dos grupos

A ordem do inventário se manteve: nada no Bloco 2 obrigou a mudar. Os dois achados do CI (contexto perdido em `prisma` global dentro de `$transaction`, e promessa preguiçosa no `withOrgContext`) foram corrigidos no código, antes do Grupo 1 (item 0.4).

| Grupo | Tabelas | Telas para o passo 5 | Jobs que tocam | Esperar |
|---|---|---|---|---|
| 1 — Configurações e regras | 12 | Configurações: régua de cobrança, regras de comissão, distrato, renegociação, reserva, avaliação de proposta, modelos de rateio, relatórios agendados. **Criar uma venda de teste com comissão** (o achado do CI era aqui) | — | 24 h |
| 2 — Modelos de documento e documentos | 3 | Configurações → Documentos; anexar um documento | — | 24 h |
| 3 — Cadastros de terceiros | 7 | Fornecedores, centros de custo, contas bancárias, imobiliárias (com faixas de split), corretores, parcerias | — | 24 h |
| 4 — Clientes | 2 | Clientes: lista, detalhe, contatos; criar um cliente | — | 24 h |
| 5 — SPEs | 4 | SPEs: dados, contas, terrenos, sócios | — | 24 h |
| 6 — Investidores das SPEs | 6 | SPE → investidores: previsões, chamadas, aportes, retornos, extrato do mútuo | — | 24 h |
| 7 — Índices | 2 | Configurações → Índices | `sync-index-values` (segunda 04:00 UTC), recálculo e auditoria V1/V5 | **até depois da próxima segunda 04:00 UTC** (ativar no domingo) |
| 8 — Auditoria e trilha | 4 | Auditoria (lista e detalhe), histórico de um registro, notificações | auditoria diária | 24 h |
| 9 — Empreendimentos e estrutura física | 10 | Empreendimentos, espelho de vendas, unidades, obra (fases e medições) | recálculo | 24 h |
| 10 — Comercial | 6 | Tabelas de venda, reservas (e fila), propostas e aprovação | — | 24 h |
| 11 — Vendas e contratos | 5 | Vendas, contratos, aditivos, cessões, distratos | recálculo | 24 h |
| 12 — Comissões | 3 | Comissões (quadro, ranking, exportação) | — | 24 h |
| 13 — Contas a pagar | 3 | Contas a pagar: itens, rateio, aprovação | — | 24 h |
| 14 — Permutas | 8 | Permutantes, contratos de permuta, repasses, extrato | — | 24 h |
| 15 — Cobrança e renegociação | 3 | Painel de cobrança, histórico de contato, renegociações | — | 24 h |
| 16 — Carteira de recebíveis | 5 | Carteira, extrato do cliente, recebíveis avulsos, fluxo de caixa, painel executivo | recálculo diário, auditoria V2/V3/V6 | **48 h**, incluindo uma auditoria **completa** (dias 1-2 do mês, ou disparada à mão) com V3/V6 OK |
| 17 — Vínculo de acesso | 1 | **Login** em janela anônima, logo depois do deploy; Usuários e papéis | login | 24 h |

Total: ~19 dias corridos (domingo do Grupo 7 e as 48 h do 16 incluídos). Depois do 17, as 6 exceções do inventário (`organizations`, `users`, `permissions`, `roles`, `role_permissions`, `job_runs`), uma a uma, com plano próprio — **`job_runs` com pré-requisitos bloqueantes (seção 2.1)**.

## 2.1 Exceção `job_runs` — PRÉ-REQUISITOS BLOQUEANTES

> **`job_runs` NÃO recebe policy enquanto os dois itens abaixo não estiverem em produção e verdes no CI.** Não é "resolver depois": sem eles, a ativação quebra em silêncio.

`job_runs` não está em nenhum dos 17 grupos — é uma das 6 exceções (`docs/RLS_INVENTARIO_TIERS.md`), tratadas depois do Grupo 17. Mas recebe policy: "por organização + leitura cross-org só via função dedicada ou pelo `postgres`". Dois caminhos da aplicação usam linhas **sem organização**, como `app_user`, sem contexto, e quebram com essa policy — os dois **sem erro visível**:

| # | Caminho | O que acontece com a policy por organização | Prova (job `test-rls`) |
|---|---|---|---|
| 1 | Gravação dos alertas operacionais (`src/lib/operational-alerts.ts`: `prisma-global-client-in-transaction`, `login-org-resolution-failed`) | O INSERT é recusado pelo WITH CHECK; como a gravação é "disparar e esquecer", **o alerta some** — a única pista é um `console.error` num log que dura menos de 1 hora | `tests/integration/rls-job-runs-bloqueantes.test.ts` |
| 2 | Auditoria V7 lendo o batimento do despacho (`job-alert-dispatch`, sem organização) pelo `prisma` da aplicação | A V7 não enxerga batimento nenhum e fica em **ALERT para sempre**, mesmo com a corrente funcionando | mesmo arquivo |

Os testes ligam a policy planejada e **afirmam o estado atual** (recusado / ALERT), cada um com o controle embutido (sem a policy, funciona). Controle negativo deles: simulando a policy aceitando linha sem organização, os 3 falham. Quando a solução abaixo existir, eles falham e viram os testes positivos.

Não afetados: o watchdog do pg_cron e a Edge Function (`postgres`, com BYPASSRLS); os jobs (gravam `JobRun` com organização, dentro do contexto); a varredura de travados (`sweepStaleJobRuns`) passa a fechar só os da organização do job — já aceito, a global é o watchdog.

### Proposta (não implementada — aguarda aprovação)

**Bloqueante 1 — recomendada: função SECURITY DEFINER mínima `record_operational_alert(p_event text, p_call_site text, p_message text) RETURNS boolean`.**
- Roda como a dona (role de migrations, com BYPASSRLS): grava a linha sem organização passando pela policy, e faz **a deduplicação e o teto dentro da função**, vendo todas as linhas (contagem correta entre processos).
- O gravador passa a chamar só `SELECT record_operational_alert($1, $2, $3)` — ainda pelo cliente base (sem passar pela extensão, sem laço).
- Travas: `search_path` vazio e tabela qualificada; **lista fechada de eventos dentro da função** (só os dois; qualquer outro → erro), para a função não virar um jeito de mandar e-mail arbitrário; tamanhos máximos (`p_call_site` 300, `p_message` 2.000); **teto fixo dentro da função (5)**, não parâmetro (o chamador não consegue aumentar); retorno só booleano (gravou ou não); REVOKE de PUBLIC/anon/authenticated/service_role; EXECUTE só para `app_user`; teste estrito com `EXPECT_SUPABASE_ROLES`.
- Controles negativos a fazer: EXECUTE para `anon` → teste falha; SECURITY INVOKER → com a policy ligada a gravação volta a ser recusada → teste positivo falha; evento fora da lista → a função recusa; INSERT direto de linha sem organização pelo `app_user` com a policy ligada → recusado (a policy continua fechada; só a função passa).

**Bloqueante 2 — função SECURITY DEFINER mínima `alert_dispatch_heartbeat_status() RETURNS TABLE (last_success_at timestamp, last_attempt_at timestamp, last_attempt_success boolean)`.**
- Só datas e um booleano, sem o texto do erro (retorno mínimo; a mensagem da V7 passa a dizer "a última tentativa falhou", sem o detalhe). A V7 lê por ela em vez do `prisma`.
- Mesmas travas (search_path vazio, sem parâmetro, REVOKE das roles do Supabase, EXECUTE só `app_user`, teste estrito). Controles: com a policy ligada, a V7 fica OK com batimento recente e ALERT sem batimento; SECURITY INVOKER → volta a ALERT permanente → teste falha.

**Descartadas:**
- *Policy aceitando linha sem organização quando `jobName LIKE 'alerta:%'`*: a contagem do teto precisa LER essas linhas — ou a policy também libera leitura (expondo `userId` e pontos de chamada a todas as organizações), ou o teto entre processos deixa de valer. E abre uma exceção na regra de fail-closed da tabela — critério de parada do projeto.
- *Gravar por uma segunda conexão com BYPASSRLS*: uma credencial privilegiada no runtime da aplicação — exatamente o que a Etapa 3 evitou com `list_active_org_ids()`.

**Quando**: as duas funções funcionam igual com ou sem RLS, então podem ir a produção em qualquer deploy **antes** da ativação de `job_runs` (o mais cedo possível reduz risco). A ativação de `job_runs` só depois de: funções no ar + `rls-job-runs-bloqueantes.test.ts` convertido em teste positivo e verde no `test-rls`.

## 3. Desempenho esperado (benchmark do CI, 3 organizações × 20 mil parcelas)

Custo das policies medido com volume (`scripts/rls-benchmark.ts`): Tier 2 ~1,0×; buscas pontuais de Tier 3 +0,3 ms; somas de Tier 3 por carteira até ~5× (110 ms para 20 mil memórias de cálculo). Produção hoje: 130 parcelas no total — sem impacto perceptível. **Nenhum índice novo proposto**: os testados não ajudaram, e um deles (pagamentos por parcela) piorou a consulta com RLS. Reavaliar com `pg_stat_statements` de produção depois do Grupo 16.

## 4. Reversão de um grupo

**Emergência (menos de 1 minuto, sem deploy):**
1. Supabase → SQL Editor → New query.
2. Cole o conteúdo de `prisma/rls-etapa4/NN_grupo_*.down.sql` do grupo (idempotente: pode rodar duas vezes).
3. Run. Rode a consulta do passo 4 da seção 1: as tabelas do grupo somem da lista.

**Registrar no mesmo dia** (senão o histórico de migrations diz "ativo" e um replay do zero diverge da produção):
4. `node scripts/rls-promote-group.mjs <N> --down` → cria `prisma/migrations/<data>_rls_etapa4_grupo_NN_reversao/` (o mesmo SQL do passo 2).
5. Commit, push no master, deploy "Ready". Como o SQL é idempotente, aplicar sobre o banco já revertido não muda nada.

Reverter grupos em ordem inversa (17 → 1) se precisar voltar mais de um. A reversão do Grupo 1 **não** remove a função `app_current_org_id()` (só `00_funcao_contexto.down.sql`, depois de reverter os 17).

Reativar um grupo revertido: `node scripts/rls-promote-group.mjs <N>` de novo (o script aceita depois de uma reversão).
