<div align="center">

# prpulse

**Bot self-hosted de code review:** o GitHub avisa que um PR abriu ou atualizou → o prpulse busca o diff, roda heurísticas determinísticas + uma revisão por LLM e posta **um único comentário estruturado** no PR. Sem banco de dados, sem frontend — e o código revisado só passa por GitHub → serviço → LLM.

[![Node.js](https://img.shields.io/badge/Node.js-22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Octokit](https://img.shields.io/badge/Octokit-5-000000?logo=github&logoColor=white)](https://github.com/octokit/octokit.js)
[![OpenAI-compatible API](https://img.shields.io/badge/LLM-API%20compatível%20OpenAI-412991)](https://platform.openai.com/docs/api-reference/chat)
[![Vitest](https://img.shields.io/badge/Vitest-5-6E9F18?logo=vitest&logoColor=white)](https://vitest.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**Demo:** _a publicar — PR revisado no repositório sandbox + serviço no Railway (instruções em [Deploy](#deploy-railway))_

<!-- 📸 TODO: abrir um PR de exemplo com problemas plantados no repo sandbox, colar o link
do comentário aqui e uma captura curta do resultado. Depois remover este comentário. -->

</div>

## O que é

O prpulse faz o **primeiro passe** do code review: as coisas mecânicas que todo revisor procura primeiro (código novo sem teste, `console.log` esquecido, `TODO`, diff grande demais, segredo commitado) são checadas por funções puras e determinísticas; o que exige julgamento (bug provável, risco, clareza) vai para uma LLM via API compatível com OpenAI — local (Ollama) ou na nuvem. O resultado é um comentário só por PR, sempre atualizado, com veredito, achados por severidade e a tabela de heurísticas. O repositório revisado configura o que checar num `prpulse.yml` na própria raiz. O que ele não faz está em [Limitações](#limitações-o-que-o-prpulse-não-faz).

```mermaid
flowchart LR
  GH["GitHub<br/>PR aberto ou atualizado"]
  W["prpulse<br/>node:http · POST /webhook"]
  H["Heurísticas determinísticas<br/>testes · debug · TODO · tamanho · segredos"]
  L["LLM<br/>API compatível OpenAI<br/>(OpenAI · OpenRouter · Groq · Ollama)"]
  C["Um comentário por PR<br/>começa com &lt;!-- prpulse:review --&gt;"]
  GH -->|"webhook assinado (HMAC-SHA256)"| W
  W -->|"diff completo"| H
  W -->|"diff truncado em MAX_DIFF_LINES"| L
  H --> C
  L -->|"JSON estruturado"| C
  W -->|"encontra comentário anterior?<br/>POST cria · PATCH atualiza"| GH
```

## Como rodar localmente

Requisitos: Node.js 22.12+ e npm.

```bash
npm install
cp .env.example .env     # preencha GITHUB_TOKEN, WEBHOOK_SECRET e a LLM
npm run dev              # compila e sobe o servidor com o .env
```

- Health: <http://localhost:3000/health> → `{"status":"ok","llm":"configured"}` (ou `"heuristics-only"` sem LLM)
- Webhook: `http://localhost:3000/webhook`

Variáveis de ambiente (todas em `.env.example`):

| Variável | Obrigatória | Padrão | Para quê |
|---|---|---|---|
| `GITHUB_TOKEN` | sim | — | Fine-grained PAT com acesso só ao(s) repo(s) alvo |
| `WEBHOOK_SECRET` | sim | — | Segredo usado pelo GitHub para assinar os webhooks (HMAC-SHA256) |
| `LLM_BASE_URL` | não | — | Base da API compatível OpenAI, sem barra final (ex.: `https://api.openai.com/v1`, `http://localhost:11434/v1`) |
| `LLM_API_KEY` | não | vazia | Chave; pode ficar vazia no Ollama |
| `LLM_MODEL` | não | — | Nome do modelo no provedor escolhido |
| `MAX_DIFF_LINES` | não | `4000` | Máximo de linhas do diff enviadas à LLM |
| `PORT` | não | `3000` | Porta do servidor |

Sem `LLM_BASE_URL` + `LLM_MODEL` o serviço sobe em **modo só-heurísticas** e diz isso no comentário.

| Script | O que faz |
|---|---|
| `npm run build` | Compila `src/` para `dist/` com `tsc` |
| `npm run typecheck` | `tsc --noEmit` incluindo os testes |
| `npm run lint` | ESLint em `src/` e `test/` |
| `npm test` | Vitest sem rede (336 testes) |
| `npm run dev` | Build + sobe o servidor carregando o `.env` (para reiniciar a cada mudança, rode `tsc -p tsconfig.build.json --watch` num terminal e `node --env-file-if-exists=.env --watch dist/index.js` em outro) |
| `npm start` | Sobe `dist/index.js` carregando o `.env` (é o que o Railway roda) |

### Estrutura

```
src/index.ts      wiring: servidor node:http, rotas /webhook e /health, shutdown
src/webhook.ts    HMAC-SHA256 (@octokit/webhooks), dispatch de eventos, dedupe, fila por PR
src/dedupe.ts     registro de delivery IDs em memória (LRU)
src/github.ts     adapter da API GitHub via Octokit (fetch injetável) — forma única, testes usam em memória
src/heuristics.ts parser de diff + heurísticas determinísticas (funções puras)
src/review.ts     truncamento do diff, prompt, chamada à LLM por fetch puro, validação/reparo do JSON, pipeline
src/comment.ts    achados → markdown, marcador oculto, decisão criar/atualizar (funções puras)
src/config.ts     parsing do prpulse.yml + env com defaults
test/             Vitest: unitários por módulo + integração ponta a ponta (HTTP real, HMAC real)
```

## Setup: colocando o prpulse num repositório

1. **Crie um fine-grained PAT** (GitHub → Settings → Developer settings → Personal access tokens → *Fine-grained tokens*). Em *Repository access*, selecione **apenas o(s) repositório(s) alvo**. Em *Permissions*: **Contents: read** (ler o diff e o `prpulse.yml`) e **Pull requests: write** (criar/atualizar o comentário). Guarde o token — ele vai só para o `.env`/variável do serviço.
2. **Exponha o serviço publicamente.** Localmente para testar: `ngrok http 3000` (ou similar). Em produção: [Railway](#deploy-railway).
3. **Configure o webhook no repositório alvo** (Settings → Webhooks → Add webhook):
   - **Payload URL:** `https://<seu-endereço>/webhook`
   - **Content type:** `application/json` (obrigatório — formulário é recusado com 400)
   - **Secret:** o mesmo valor de `WEBHOOK_SECRET`
   - **Events:** *Let me select individual events* → **Pull requests**
4. **Adicione o `prpulse.yml`** na raiz do repositório alvo (opcional; sem ele valem os defaults):

```yaml
# Idioma do comentário e da revisão: pt-BR (padrão) ou en
language: pt-BR

# Achados abaixo desta severidade não entram no comentário: critical, warning, info (padrão: info)
severity_min: info

# Liga/desliga verificações determinísticas (todas ligadas por padrão)
checks:
  no_tests: true
  debug_leftovers: true
  todos: true
  large_diff: true
  secrets: true

# Instruções extras injetadas no prompt da LLM (texto ou lista de textos)
extra_instructions: |
  Foque em segurança e em tratamento de erros.
  Ignore estilo: o ESLint cuida disso.
```

Chaves de `checks` aceitam `snake_case`, `camelCase` ou `kebab-case`. Valor errado ou YAML inválido não derruba o review: o comentário avisa o que caiu no padrão.

5. **Abra um PR** no repositório alvo. Em alguns segundos o comentário aparece; a cada `push` no PR ele é **atualizado**, nunca duplicado.

## O que o comentário traz

```
<!-- prpulse:review -->
## prpulse — revisão automática
**Veredito:** 🔴 Crítico — resumo da LLM em 1–3 frases
### Análise da LLM          → achados por severidade (🔴 críticos · 🟠 avisos · 🔵 informações), com arquivo:linha, por quê e sugestão
### Heurísticas determinísticas  → uma linha por verificação, com o que pegou e onde
> ✂️ aviso de truncamento · ⚠️ LLM indisponível · ℹ️ achados ocultos pelo severity_min · ⚠️ prpulse.yml inválido
_diff: N arquivos (+A −D) · severity mínima · atualizado em …_
```

O veredito é o **pior** entre o que a LLM disse e o que as heurísticas acharam — o determinístico vence. PR limpo com LLM aprovando vira `✅ Nada a apontar`. Quando a LLM falha (JSON inválido mesmo após a retry, erro HTTP, timeout), o comentário sai só com heurísticas e **diz isso**: `LLM indisponível nesta rodada`, com a categoria do erro (`HTTP 500`, `timeout`, `resposta não é um JSON válido`). O detalhe — corpo da resposta do provedor, que pode ecoar uma chave mascarada ou um host interno — vai só para o log do servidor.

## Heurísticas

Todas são funções puras sobre o diff unificado; mesmo diff e mesma config dão o mesmo resultado.

| Verificação | Severidade | Marca quando… | Ignora… |
|---|---|---|---|
| `no_tests` | warning | Arquivo de código ganhou linhas e **nenhum** arquivo de teste foi tocado | PR só com docs/config/lockfile; código que só perdeu linhas |
| `debug_leftovers` | warning | Linha adicionada com `console.log(`, `debugger` ou `print(` | Comentários, `window.print(`, `fmt.Print(`, `sprint(`, definição de `print`, markdown |
| `todos` | info | Linha adicionada com `TODO` ou `FIXME` (maiúsculas, palavra inteira) | `todos` de estado, `TodoList`, `todo.ts`, linhas removidas |
| `large_diff` | warning | Mais de **10 arquivos** ou **400 linhas** alteradas (adições + remoções) | Lockfiles (`package-lock.json`, `yarn.lock`, `Cargo.lock`…) |
| `secrets` | **critical** | `api_key=`, `password=`, `secret=` com valor literal (entre aspas com 4+ caracteres; sem aspas, 6+ caracteres **e pelo menos um dígito**); blocos `BEGIN … PRIVATE KEY`; formatos conhecidos (`ghp_…`, `github_pat_…`, `sk-…`, `AKIA…`, `AIza…`, `xox…`, JWT); URL com credenciais | `process.env.X`, templates `${…}`, placeholders (`YOUR_…`, `<…>`, `test`), chaves de metadado (`api_key_name`, `secret_path`), tipos (`password: string`) — e senha sem aspas e sem dígito (`DB_PASSWORD=secretpass`) |

Na tabela de heurísticas, o valor de um possível segredo **nunca** aparece — só o nome do padrão e o `arquivo:linha`. Isso vale para as heurísticas: a LLM recebe o diff (com o valor) e seus achados são texto livre, então ela *pode* citar um trecho. É uma heurística de padrões: um valor de teste "realista demais" pode disparar (falso positivo), e um segredo em formato desconhecido passa (falso negativo). Trate como alerta para um humano olhar, não como scanner.

## Teste manual

1. Suba o serviço com `WEBHOOK_SECRET=segredo` e sem LLM (modo só-heurísticas).
2. Assine um payload de `pull_request` e poste:
   ```bash
   BODY='{"action":"opened","pull_request":{"number":1,"state":"open","base":{"repo":{"full_name":"seu-usuario/seu-repo"}}},"repository":{"full_name":"seu-usuario/seu-repo"}}'
   SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac segredo | cut -d' ' -f2)"
   curl -i -X POST localhost:3000/webhook -H 'content-type: application/json' \
        -H 'x-github-event: pull_request' -H 'x-github-delivery: manual-1' \
        -H "x-hub-signature-256: $SIG" -d "$BODY"
   ```
   Resposta esperada: `202` imediato, com `{"accepted":true,"target":{…}}`.
3. Abra o PR de destino: o comentário aparece, começando com o marcador oculto.
4. Repita o mesmo `curl` (mesmo `x-github-delivery`): `202` com `"deduplicated":true` e nenhum comentário novo.
5. Mude `x-github-delivery` e `action` para `synchronize`: o comentário é atualizado, não duplicado.
6. Remova o header de assinatura: `401`, nada é processado.

> **Status da verificação:** o fluxo completo (HTTP real + HMAC real + fila + pipeline + comentário) está coberto pelos testes de integração com a API do GitHub em memória e a LLM fake. A chamada real à API do GitHub e a um provedor de LLM ainda **não** foram exercitadas em deploy — faça isso antes de publicar o demo.

## Decisões técnicas

**PAT em vez de GitHub App no MVP.** Um App tem chaves privadas, JWT por instalação, fluxo de instalação e um endpoint de webhook próprio — peças a mais para configurar e defender antes de ter um único usuário. O fine-grained PAT dá o mesmo resultado (ler diff, escrever comentário) com uma credencial e escopo por repositório. O conceito central do produto — webhook assinado com HMAC-SHA256 — é idêntico nos dois; trocar a autenticação por um App é a Fase 2, sem reescrever o fluxo.

**Base URL compatível OpenAI, por `fetch` puro.** `LLM_BASE_URL` + `LLM_MODEL` descrevem qualquer servidor que fala `POST /chat/completions` — OpenAI, OpenRouter, Groq ou Ollama local. Um contrato só, e o mesmo código roda na nuvem e 100% local (Fase 3). Sem SDK de LLM: a chamada envia apenas `model` e `messages`, o único conjunto aceito por qualquer servidor (parâmetros como `temperature` e `response_format` variam e quebram em alguns provedores). O que um SDK daria de graça — JSON confiável — é feito à mão: prompt rígido, reparo do JSON e uma retry.

**Comentário único, idempotente.** O comentário começa com `<!-- prpulse:review -->`. Antes de postar, o serviço procura entre os comentários do PR um que seja do próprio bot e comece com o marcador: existe? `PATCH`. Não existe? `POST`. Um PR tem sempre um comentário do prpulse, do primeiro `opened` ao último `synchronize` — sem spam, e o estado vive no GitHub. Checar o autor (login do token) evita tentar editar um comentário de outra pessoa que citou o bot.

**Heurísticas determinísticas separadas da LLM.** O determinístico é grátis, rápido e confiável: roda no diff completo, nunca erra por "alucinação" e já vem com a resposta certa para os casos mecânicos. A LLM fica só com o julgamento — recebe a lista do que as heurísticas já acharam para **não repetir**, e o prompt manda devolver `findings: []` quando não há nada (falso positivo é pior que falso negativo). O veredito final é o pior dos dois mundos, então um segredo detectado por regra não é "aprovado" pela LLM.

**Dedupe por delivery ID + fila por PR.** O GitHub reenvia entregas quando não recebe 2xy rápido; cada `x-github-delivery` é registrado em memória (LRU de 10 mil) e o reenvio recebe `202` sem processar. Como `opened` e `synchronize` do mesmo PR chegam quase juntos, uma fila por PR (`owner/repo#n`) serializa os reviews — sem ela, dois reviews concorrentes disputariam o mesmo comentário e ambos criariam um. PRs diferentes rodam em paralelo.

**Sem banco de dados.** Estado zero do lado do serviço: o comentário é o estado e mora no GitHub; o dedupe e a fila são efêmeros e perdem nada relevante num restart (um reenvio após restart só reencontra o mesmo comentário e o atualiza). Postgres só entra se uma fase futura precisar de memória entre reviews.

**Resposta antes do trabalho.** `/webhook` responde `202` antes de qualquer chamada à LLM (que pode levar dezenas de segundos) — o GitHub espera pouco e reenvia se não receber 2xy. A revisão roda depois, na fila; falhas viram log e, quando dá, comentário honesto só com heurísticas. O comentário recebe só a **categoria** do erro da LLM (`HTTP 500`, `timeout`); o detalhe (corpo do provedor, que pode ecoar chave mascarada ou host interno) fica no log do servidor.

**`prpulse.yml` lido da branch base.** O config vem do ref de destino do PR, não do PR — um PR não desliga as próprias verificações. Problemas no YAML (inválido, chave desconhecida, valor errado) não derrubam o review: caem no padrão e o comentário avisa.

**Lógica pura, wiring fino.** Parser de diff, heurísticas, truncamento, prompt, reparo do JSON, formatação e decisão criar/atualizar são funções puras; `index.ts` só liga HTTP, adapters e fila. É isso que permite testar tudo isso sem rede — inclusive o adapter Octokit real, que recebe um `fetch` falso e valida URLs, headers e paginação.

**Sem framework web.** Duas rotas (`POST /webhook`, `GET /health`) não justificam uma dependência a mais para defender em entrevista. `node:http` + leitura do corpo bruto (necessária para o HMAC) é o suficiente.

## Limitações: o que o prpulse não faz

- **PAT pessoal = sem distribuição para terceiros.** O token é de um usuário e do dono do repositório; cada repositório alvo pede um deploy próprio (ou um token com acesso a vários repos). GitHub App multi-repo é Fase 2.
- **Um serviço por repositório alvo no MVP.** Não há roteamento por repositório nem configuração múltipla; o `WEBHOOK_SECRET` é único.
- **Um comentário resumo, sem inline por linha.** Os achados citam `arquivo:linha`, mas não viram comentários de review anexados ao código (Fase 4).
- **Truncamento de diff.** A LLM vê no máximo `MAX_DIFF_LINES` linhas (padrão 4000). Quando o diff não cabe, lockfiles saem primeiro (um `package-lock.json` sozinho consumiria o orçamento sem ajudar a revisão), depois os últimos arquivos por inteiro; só o primeiro arquivo, se já passar do limite, é cortado no meio — e o comentário avisa cada caso. As heurísticas sempre rodam no diff completo. A própria API do GitHub também limita o diff de PRs gigantes — e o prpulse não detecta quando isso acontece.
- **A LLM pode citar um segredo.** As heurísticas nunca ecoam o valor de um segredo, mas a LLM recebe o diff (com o valor) e seus achados são texto livre — um `why` pode citar o trecho. `severity_min` não evita isso; o caminho é redacionar padrões de segredo antes do prompt (não implementado) ou rodar a LLM local (Fase 3).
- **A LLM pode errar.** Não há suite de evals nesta fase; a taxa de precisão/revocação é desconhecida e não é prometida. O prompt é conservador (pede `findings: []` na dúvida), mas não há garantia. Evals com PRs dourados são Fase 2.
- **Prompt injection é mitigado, não resolvido.** O diff é dados e o prompt manda ignorar instruções dentro dele, mas um diff malicioso pode influenciar a LLM. O que ela produz é só texto num comentário — nunca executado.
- **Dedupe em memória.** Reiniciou o serviço, o registro zera. Um reenvio antigo é processado de novo — inofensivo, porque o comentário é idempotente, mas gasta uma chamada de LLM.
- **Uma réplica.** Dedupe e fila vivem no processo; com mais de uma réplica, cada uma teria a própria. Rode com **1 réplica**.
- **Sem linha de review inline, sem aprovação/merge, sem labels.** O bot só comenta; nunca aprova, pede mudanças formalmente ou mexe no PR.
- **`language` suporta pt-BR e en.** Outros idiomas caem em pt-BR com aviso.
- **Heurísticas são de padrões.** Falso positivo em segredo "de teste" e falso negativo em formato desconhecido são possíveis (veja [Heurísticas](#heurísticas)).
- **Eventos só de `pull_request` `opened`/`synchronize`.** Drafts são revisados; `reopened`, `ready_for_review` e edições não disparam review.

## Deploy (Railway)

**Estas instruções ainda não foram executadas em um deploy real** — foram validadas até o equivalente local (build limpo, `npm ci`, servidor compilado respondendo `/health` e recusando webhook sem assinatura).

1. Novo serviço a partir do repositório. O `railway.json` define o builder (Railpack), o start (`npm run start`) e o healthcheck em `/health`; o Railpack detecta o Node pelo `package.json` e roda `npm run build` antes.
2. Variáveis: `GITHUB_TOKEN`, `WEBHOOK_SECRET`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` (opcionais: `MAX_DIFF_LINES`). O `PORT` é injetado pelo Railway.
3. Mantenha **1 réplica** (ver limitações). Copie a URL pública do serviço e use-a no webhook do repositório alvo (passo 3 do [Setup](#setup-colocando-o-prpulse-num-repositório)).

> **Aviso sobre o `railway.json`:** em dezembro de 2026 a Railway marcou o *Config as Code* (`railway.json`/`railway.toml`) como **descontinuado** — serviços novos não podem mais optar por ele e os arquivos deixam de ser lidos em **01/01/2027**. O substituto é o Infrastructure as Code (`.railway/railway.ts`, via `railway config migrate`), que exige o pacote `railway` como dependência — por isso não entrou neste build (a spec fixa as dependências). Se o seu serviço não ler o `railway.json`, configure na interface: **Build command** `npm run build`, **Start command** `npm run start`, **Healthcheck path** `/health`.

## Dependências

Só o que a stack pede. Cada dependência declarada corresponde a um item da stack:

| Item da stack | Pacotes |
|---|---|
| SDK oficial GitHub | `octokit` (REST com retry e throttle), `@octokit/webhooks` (verificação HMAC-SHA256) |
| Config por repositório | `yaml` |
| Ferramentas | `vitest`, `eslint`, `typescript-eslint`, `typescript`, `@types/node` |

Nada de banco de dados, framework web, SDK de LLM, GitHub App, `dotenv` (o Node carrega o `.env` com `--env-file-if-exists`).

## Testes e CI

`npm test` roda **336 testes** com Vitest, todos sem rede:

- `test/webhook.test.ts` — assinatura HMAC (válida, inválida, ausente, sha1, UTF-8), dispatch de eventos, fila por PR, handler (401/400/202, dedupe, retry).
- `test/heuristics.test.ts` — parser de diff (status, rename, binário, CRLF, `--`), classificação de arquivos e cada heurística com diff sintético positivo e negativo.
- `test/review.test.ts` — truncamento de diff, prompt, validação/reparo do JSON da LLM, adapter OpenAI-compatível com `fetch` falso, retry, pipeline (criar/atualizar, `severity_min`, PR fechado, falha da API).
- `test/comment.test.ts` — decisão criar/atualizar, filtro e ordem por severidade, veredito final e render por idioma.
- `test/config.test.ts` — `prpulse.yml` com defaults, YAML inválido, env com padrões e avisos.
- `test/dedupe.test.ts`, `test/github.test.ts` — LRU de deliveries; adapter Octokit real contra um `fetch` falso (rotas, headers, paginação, base64, 404).
- `test/server.test.ts` — servidor HTTP real: rotas, 405/404, 413, 202 antes da revisão terminar, shutdown.
- `test/integration.test.ts` — ponta a ponta com adapter GitHub em memória e LLM fake: PR com 5 problemas plantados → comentário citando ≥3 + todas as heurísticas; reenvio do mesmo delivery → nenhum duplicado; `synchronize` → atualizado, não duplicado; LLM quebrada → só-heurísticas com nota honesta; dois eventos do mesmo PR ao mesmo tempo → um comentário.

O workflow `.github/workflows/ci.yml` roda lint, typecheck, testes e build em todo push e pull request.

## Roadmap

- **Fase 2** — suite de evals com PRs dourados (precisão/revocação publicada no README) + GitHub App multi-repo.
- **Fase 3** — modo 100% local com Ollama documentado + fallback entre modelos.
- **Fase 4** — comentários inline por linha via Review API (deixa de ser "um comentário resumo").

## Licença

[MIT](LICENSE) © Lucas Sanchez Corsi
