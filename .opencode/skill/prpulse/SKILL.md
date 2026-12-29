---
name: prpulse
description: Constrói o prpulse, bot self-hosted de code review — serviço Node que recebe webhook do GitHub, revisa o PR (heurísticas + LLM) e posta um único comentário estruturado. Use ao implementar este projeto.
---

# prpulse

Serviço que automatiza o primeiro passe de code review: GitHub avisa via webhook que um PR abriu/atualizou → o prpulse busca o diff, roda heurísticas determinísticas + uma revisão por LLM → posta **um único comentário estruturado** no PR. Sem banco de dados, sem frontend. O código revisado nunca sai do fluxo GitHub → serviço → LLM, e a config vive num YAML dentro do repositório revisado.

## Stack (fixa, sem extras)

- Projeto **single package** (sem monorepo): TypeScript + Node, rodando com `node:http` — **sem framework web** (duas rotas: `POST /webhook`, `GET /health`)
- `octokit` + `@octokit/webhooks` (SDK oficial: API REST + verificação de assinatura HMAC-SHA256)
- LLM via **API compatível OpenAI consumida por `fetch` puro** — zero SDK de LLM. `LLM_BASE_URL` aponta para qualquer endpoint compatível (OpenAI, OpenRouter, Groq ou Ollama local em `http://localhost:11434/v1`), `LLM_API_KEY`, `LLM_MODEL`
- `yaml` (parser do config), `vitest`, ESLint, GitHub Actions
- **Proibido**: banco de dados, frontend, framework web, SDK de LLM, GitHub App (é Fase 2), qualquer dependência além das listadas

## Autenticação e segurança (MVP)

- **Fine-grained PAT** (escopo apenas no(s) repo(s) alvo, permissão Contents: read + Pull requests: write) via `GITHUB_TOKEN` — nunca commitada. GitHub App com instalação multi-repo é Fase 2; o conceito de webhook/HMAC é o mesmo
- `WEBHOOK_SECRET` — toda requisição em `/webhook` é validada por HMAC-SHA256; assinatura inválida → `401` e **nenhum processamento**
- Segredos só em `.env` (`.env.example` commitado, valores não)

## Fluxo (o contrato)

1. `POST /webhook` → verifica HMAC → dedupe por header `x-github-delivery` (reenvio ignorado) → responde `202` **antes** de processar (nunca bloquear a resposta fazendo LLM)
2. Eventos tratados: `pull_request` `opened` e `synchronize` (outros ignorados)
3. Busca o diff do PR (`GET /repos/{owner}/{repo}/pulls/{n}` com header de diff) + metadados (título, autor, arquivos)
4. **Heurísticas determinísticas** (funções puras sobre o diff): código novo sem nenhum arquivo de teste alterado; `console.log`/`debugger`/`print` adicionados; `TODO`/`FIXME` adicionados; diff gigante (mais de 10 arquivos ou 400 linhas) marcado como difícil de revisar; padrões de segredo (`api_key=`, `password=`, `BEGIN PRIVATE KEY`) marcados como críticos
5. **Review LLM**: diff truncado a `MAX_DIFF_LINES` (padrão 4000) com aviso honesto de truncamento; a LLM deve responder **JSON estruturado** (`{ summary, verdict, findings: [{ severity, file, line, title, why, suggestion }] }`); JSON inválido → 1 retry → se falhar de novo, comenta **só com heurísticas** e nota honesta "LLM indisponível nesta rodada"
6. **Comentário idempotente**: começa com marcador oculto `<!-- prpulse:review -->`; procura comentário anterior do bot no PR → existe? `PATCH` atualiza. Não existe? `POST` cria. Nunca duplica, nunca comenta em PR fechado
7. Regras do repo alvo em `prpulse.yml` na raiz dele (lido via API): `language` (pt-BR padrão), `severity_min`, `checks` (liga/desliga heurísticas), `extra_instructions`. YAML ausente = defaults

## Estrutura (lógica pura, wiring fino)

```
src/
  index.ts        wiring: http server + rotas
  webhook.ts      verificação HMAC + dispatch de eventos
  dedupe.ts       registro de delivery IDs (em memória)
  github.ts       adapter da API GitHub (injetável nos testes)
  heuristics.ts   FUNÇÕES PURAS sobre o diff
  review.ts       prompt + chamada LLM + validação/reparo do JSON (funções puras recebendo adapter)
  comment.ts      formatação do comentário (função pura: achados → markdown)
  config.ts       parsing do prpulse.yml + env com defaults
test/             vitest
```

## Qualidade (barreira de aceite)

- `npm run build`, `npm run lint`, `npm run typecheck` limpos
- `npm test` cobre, **sem rede**: assinatura HMAC (válida, inválida, ausente), dedupe, cada heurística com diff sintético positivo e negativo, validação/reparo do JSON da LLM, decisão criar/atualizar comentário, truncamento de diff, parsing do YAML com defaults
- Teste de integração com **adapter GitHub em memória**: PR com 5 problemas plantados → comentário criado citando ≥3 + heurísticos; reenvio do mesmo delivery → nenhum comentário duplicado; `synchronize` → comentário atualizado, não duplicado; LLM quebrada → comentário só-heurísticas com nota honesta
- `.github/workflows/ci.yml`: lint + typecheck + test + build
- `.gitattributes` com `* text=auto eol=lf`; `railway.json` para deploy; LICENSE MIT

## README.md (pt-BR)

- O que é (1 parágrafo) + badges + **link de demo placeholder**
- Diagrama mermaid: GitHub (PR aberto) → webhook → prpulse → heurísticas + LLM → comentário no PR
- Setup passo a passo: criar PAT fine-grained, expor serviço publicamente, configurar webhook no repo alvo (URL + secret + eventos `pull_request`), adicionar `prpulse.yml`
- **Decisões técnicas** com o porquê: PAT em vez de GitHub App no MVP (menos peças para defender; conceitos idênticos; App é Fase 2); base URL compatível OpenAI (um contrato, local e cloud); comentário único idempotente; heurísticas determinísticas separadas da LLM (o determinístico é grátis, rápido e confiável; a LLM fica só com o julgamento); dedupe por delivery ID; sem banco (estado zero — os comentários vivem no GitHub)
- **Limitações** honestas: PAT pessoal = sem distribuição para terceiros; um comentário resumo (sem inline por linha); um serviço por repo alvo no MVP; truncamento de diff; LLM pode errar — evals na Fase 2 dirão a taxa
- **Roadmap**: Fase 2 — suite de evals com PRs dourados (precisão/revocação publicada) + GitHub App multi-repo; Fase 3 — modo 100% local com Ollama documentado + fallback entre modelos; Fase 4 — inline comments por linha
- Licença MIT (Lucas Sanchez Corsi)

## Commits

Pequenos e descritivos, em pt-BR.
