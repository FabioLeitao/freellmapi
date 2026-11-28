---
name: project-freellmapi-estado
description: Estado do fork freellmapi após sync com upstream 6f583db8 e build local instalado no T14
metadata:
  type: project
---

**(CHIRP)** Detalhe completo: `~/Projects/dev/obsidian-vault/lab-op/infra/CHIRP_SESSION_HANDOFF_2026-11-27_freellmapi-m11-blockcause-upstream-sync.pt_BR.md`

## Estado em 27/nov/2026 (fim da rodada)

- Fork `main` = `4af3332c` (sync com `upstream/main` `6f583db8` v0.16.49 + arquivos de controle PA + fix CI).
- **Nossos patches M1.1 block-cause estão no upstream** via PR #2118 (mergeada e refinada pelo maintainer em `873657e2`).
- T14 rodando `localhost/freellmapi:up-6f583db8.databoar-4af3332c.pa-control` (healthy). Rollback `rollback-20261127-175531`.
- Build: `FREELLMAPI_DATABOAR_LABELS=/tmp/opencode/freellmapi-pa-labels.tsv freellmapi-databoar-build --ref origin/main`.
- Issues abertas no fork: #32 (M1.1b), #33 (block-cause), #34 (PR fork), #35 (mergeada).

**Fluxo obrigatório para upstream de terceiros:** fork → issue local → PR local → build/validação → checar issues/regras deles → só então PR upstream. Não repetir o erro de 27/nov (push antes da validação local).

## Rodada 7 (27/nov, sessão opencode)

- Modo autônomo confirmado pelo `docs/operacao.md` do `origin/main`; limpeza do ambiente feita (`docker network prune -f`). Nenhum restart do `:3001` nesta sessão (contêiner up 3 h, healthy).
- PR #34 (M1.1) fechado sem merge: prechecagem devolveu ao autor (conflito com o main + Docker build vermelho no `70f54a2`) e o patch já estava no upstream via #2118 (mergeada 14:03). Issues #32/#33 fechadas como entregues.
- Arquiteto entregou 6 desenhos no `origin/main` (`14651343`..`a2c5d2be`) mais ADRs 011–016: F0.5, F0.10, M1.3, M1.4, M1.5, M2.1. Riscos: M2.1 `baixo`, os outros `padrão`.
- QA entregou PR #37 (testes de aceitação da M1.2, SHA `20d0b1b6`). Prechecagem devolveu ao autor: SHA sem checks no GitHub e `Ref:` no lugar de `Refs:` no corpo.
- Issue #30 renomeada `[M1.6]` (cliente no log); issue #36 criada `[M1.7]` (causa distinta nos 429 de `/v1/search` e `/v1/rerank`, fora do desenho M1.4/ADR-014).
- Incidente no clone compartilhado: outro agente trocou o branch no meio do desenho e o commit F0.5 caiu em `testes/M1.2-route-block-log`; o arquiteto restaurou o ponteiro, nenhum arquivo alterado. Regra reforçada: um agente por branch, nunca trocar o branch do clone com outro agente rodando.
- Decisões a aplicar no plano: corrigir T0.5 para `up-<sha8>.databoar-<sha8>[.rótulo]`; base dos patches M1.x = `upstream/main` atual (taxonomia menor da #2118); M1.5 depende de M1.2; divergência AM1.2-2 (`no_vision_key` removido pela M1.1) vai ao arquiteto.

**Fim da rodada 7 (parada obrigatória):** CI do GitHub não dispara no PR #37 (testes da M1.2). Evento `opened` existe desde 00:32Z, workflows `active`, PRs antigos rodaram, e um commit vazio (`2a418b9d`) não gerou runner. Prechecagem só reclama disso. Decisão do operador: verificar o Actions no repo/fork ou autorizar o CI local como evidência. Não chamar revisor antes da prechecagem passar.

Próximos passos na sessão seguinte:
1. PR #37 — conferir se o CI do GitHub apareceu; se não, levar a decisão ao operador (CI local como evidência ou conserto do Actions).
2. Com o CI verde: prechecagem → revisor (texto fixo, sem modelo) → merge `--merge` → evento `merge` na #4.
3. Fila: 6 testes de aceitação para o QA (F0.5 #11, M1.3 #15, M2.1 #16, F0.10 #26, M1.4 #27, M1.5 #28); desenhos feitos para M1.6 #30, M1.7 #36, F0.7 #13.
4. Gestão pendente do PM: F0.3 (#10, proteção do main — mexe na config do repo, confirmar com o operador), F0.8 (#14, fechar PR #6), G0.1 (#29, P2 depende da M1.2).
5. Ambiente: limpeza no fim da rodada; `:3001` intacto (up 3 h, healthy); nenhum build/deploy disparado.

## Rodada 8 (28/nov, retomada após o merge do PR #37)

- **PR #37 mesclado pelo operador** em 2026-11-28T01:16:53Z (sem evento `merge` do PM, porque o merge foi dele). Parada do CI resolvida para a M1.2, mas o CI do GitHub **continua sem disparar novos runs** — os próximos PRs podem bater na mesma trava. Registrar e levar ao operador se persistir.
- **M1.2 (#4) liberada para o dev externo**: rótulos `pronta-para-dev` + `dev-externo`, evento com nota de passagem completa (arquivos, comandos, ambiente, relacionados, atenção R16, pedidos). Falta o operador lançar o opencode na TUI do herdr para o branch de patch.
- **F0.7 (#13) fechada**: ADR-017 no `main` (commit `9bd51ad1`), sem código a implementar.
- Despachados nesta rodada: arquiteto-senior (M3.2 — termos oficiais de Kilo/Modal/xKiro/Z.ai/Moonshot em `docs/providers/`); qa-senior (testes de F0.5, M1.3, M2.1 e F0.10, um PR por tarefa).
- Clone no `main`, limpo e igual ao `origin/main` após `git pull --ff-only` (merge `79260504`). Um agente por branch reforçado por causa do incidente anterior.

Próximos passos da rodada 8:
1. Aguardar arquiteto e QA; com os PRs de testes, rodar prechecagem (CI pode não disparar — se for o caso, levar ao operador).
2. M1.2: aguardar o PR do dev externo (opencode), aberto pelo próprio operador; só então revisor.
3. Gestão do PM pendente: F0.3 (#10, proteção do main — confirmação do operador), F0.8 (#14, fechar PR #6), G0.1 (#29, P2 depende da M1.2).
4. Não fechar a rodada antes de medir o custo e publicar o evento.

**Atualização 28/nov — 8 PRs de testes parados no CI:** o QA entregou #38 (M1.3), #39 (M2.1), #40 (F0.10), #41 (F0.5), #42 (M1.4), #43 (M1.5), #44 (M1.6) e #45 (M1.7). Todos voltaram ao autor na prechecagem: o Actions do fork não registra runs de `pull_request`, só `push` em `main` (mesmo padrão do #37, que o operador mesclou manualmente). Eventos `coordenacao` registrados nas 8 issues. Decisão pedida ao operador: verificar o Actions, autorizar CI local como evidência ou mesclar manualmente. Nenhum revisor chamado.

**Atualização 28/nov (parada revogada pelo operador):** F0.8 executada — PR #6 fechada com comentário apontando o destino de cada item (M2.1 #16, M1.1 #3/#2118, M1.2 #4/#37, M1.3 #15, M2.2 #5/P2, M4.1 #23, M4.2 #24, F0.1); branches `feature/epic-fixes`, `-2`, `-final` e `all-fixes-epic` aposentados, não apagados. Evento `coordenacao` na #14. Issue #14 segue aberta porque as substitutas M1.2 e M2.1 ainda não têm PR de código mesclado. Termos oficiais (M3.2) comitados como controle exclusivo do fork em `7a31065d`.
