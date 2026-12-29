import { afterEach, describe, expect, it } from "vitest";
import type { LlmAdapter } from "../src/review.js";
import { COMMENT_MARKER } from "../src/comment.js";
import { createInMemoryGithub, fileKey, type InMemoryGithub } from "./in-memory-github.js";
import { code, makeDiff } from "./diff-builder.js";
import { postWebhook, prEvent, startApp, waitFor, type RunningApp } from "./http-helpers.js";
import { deferred } from "./deferred.js";

/**
 * Integração ponta a ponta, sem rede: HTTP real + HMAC real + fila + pipeline,
 * com o adapter GitHub em memória e a LLM fake.
 */

const target = { owner: "lucas", repo: "app", number: 7 };

/** LLM fake com uma resposta fixa (ou sequência) e contagem de chamadas. */
function fakeLlm(responses: string[]): LlmAdapter & { calls: number } {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async complete() {
      calls += 1;
      const next = responses.shift() ?? responses[responses.length - 1] ?? "{}";
      return next;
    },
  };
}

/** Diff com 5 problemas plantados: console.log, debugger, TODO, sem teste e segredo. */
function plantedDiff(): string {
  return makeDiff([
    code("src/auth.ts", [
      "export function login(token: string) {",
      '  console.log("debug", token);',
      "  debugger;",
      "  // TODO: validar o token",
      "  return token.length > 0;",
      "}",
    ]),
    code("config/settings.py", ["API_KEY = 'sk-live-abcdef123456789'"]),
  ]);
}

function githubWith(diff: string, comments: Array<{ author: string; body: string }> = []): InMemoryGithub {
  return createInMemoryGithub({
    pulls: [
      {
        owner: "lucas",
        repo: "app",
        pr: { number: 7, title: "Adiciona login", author: "maria", state: "open", baseRef: "main", headSha: "abc", additions: 7, deletions: 0, changedFiles: 2 },
        diff,
      },
    ],
    files: { [fileKey("lucas", "app", "main", "prpulse.yml")]: "" },
    comments: comments.map((comment) => ({ ...comment, owner: "lucas", repo: "app", number: 7 })),
  });
}

const llmCitingThree = JSON.stringify({
  summary: "Há código de debug e um segredo; rode os testes.",
  verdict: "request_changes",
  findings: [
    { severity: "critical", file: "config/settings.py", line: 2, title: "Chave no código", why: "Credencial commitada.", suggestion: "Use env." },
    { severity: "warning", file: "src/auth.ts", line: 3, title: "console.log", why: "Vaza o token no log.", suggestion: "Remova." },
    { severity: "warning", file: "src/auth.ts", line: 4, title: "debugger", why: "Quebra em produção.", suggestion: "Remova." },
  ],
});

const comments = (github: InMemoryGithub) => github.commentsFor(target);
const count = (github: InMemoryGithub, call: string) => github.state.calls.filter((name) => name === call).length;

describe("integração: webhook → review → comentário único", () => {
  let running: RunningApp | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it("PR com 5 problemas plantados → um comentário citando ≥3 + todas as heurísticas", async () => {
    const github = githubWith(plantedDiff());
    const llm = fakeLlm([llmCitingThree]);
    running = await startApp({ github, llm });

    const response = await postWebhook(running.url, prEvent({}), "delivery-1");
    expect(response.status).toBe(202);

    const [comment] = await waitFor(() => (comments(github).length === 1 ? comments(github) : undefined));
    const body = comment?.body ?? "";

    // Começa com o marcador e traz o resumo da LLM.
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain("**Veredito:** 🔴 Crítico — Há código de debug e um segredo; rode os testes.");
    expect(body).toContain("#### 🔴 Críticos");
    expect(body).toContain("1. **Chave no código** (`config/settings.py:2`)");
    expect(body).toContain("#### 🟠 Avisos");
    expect(body).toContain("1. **console.log** (`src/auth.ts:3`)");
    expect(body).toContain("2. **debugger** (`src/auth.ts:4`)");

    // As cinco verificações aparecem; quatro pegam algo, e os arquivos/linhas estão certos.
    expect(body).toContain("| Testes no diff | ⚠️ 2 arquivos de código ganharam linhas e nenhum arquivo de teste foi tocado. |");
    expect(body).toContain("| `console.log` / `debugger` / `print` | ⚠️ 2 achados — src/auth.ts:3, src/auth.ts:4 |");
    expect(body).toContain("| `TODO` / `FIXME` | 🔵 1 achado — src/auth.ts:5 |");
    expect(body).toContain("| Tamanho do diff | ✅ nada a apontar |");
    expect(body).toContain("| Segredos | 🔴 1 achado — config/settings.py:2 |");

    // O valor do segredo nunca aparece no comentário.
    expect(body).not.toContain("sk-live-abcdef123456789");

    // A LLM recebeu o diff inteiro e a lista do que as heurísticas já acharam.
    expect(llm.calls).toBe(1);
    expect(count(github, "createComment")).toBe(1);
    expect(github.state.calls).toEqual(["getPullRequest", "getFile", "getPullRequestDiff", "getPullRequest", "findBotComment", "createComment"]);
  });

  it("reenvio do mesmo delivery → nenhum comentário duplicado", async () => {
    const github = githubWith(plantedDiff());
    const llm = fakeLlm([llmCitingThree]);
    running = await startApp({ github, llm });

    await postWebhook(running.url, prEvent({}), "delivery-1");
    const second = await postWebhook(running.url, prEvent({}), "delivery-1");
    await waitFor(() => comments(github).length === 1);

    expect(second.status).toBe(202);
    expect(second.json).toEqual({ accepted: true, deduplicated: true });
    expect(comments(github)).toHaveLength(1);
    expect(count(github, "createComment")).toBe(1);
    expect(count(github, "updateComment")).toBe(0);
    expect(llm.calls).toBe(1);
  });

  it("synchronize → comentário atualizado, não duplicado", async () => {
    const github = githubWith(plantedDiff());
    const llm = fakeLlm([llmCitingThree, JSON.stringify({ summary: "Agora só falta o teste.", verdict: "comment", findings: [] })]);
    running = await startApp({ github, llm });

    await postWebhook(running.url, prEvent({ action: "opened" }), "delivery-1");
    const first = await waitFor(() => (comments(github).length === 1 ? comments(github)[0] : undefined));

    const sync = await postWebhook(running.url, prEvent({ action: "synchronize" }), "delivery-2");
    expect(sync.status).toBe(202);

    const updated = await waitFor(() => (comments(github)[0]?.body.includes("Agora só falta o teste.") ? comments(github)[0] : undefined));

    expect(updated?.id).toBe(first?.id);
    expect(comments(github)).toHaveLength(1);
    expect(count(github, "createComment")).toBe(1);
    expect(count(github, "updateComment")).toBe(1);
    expect(llm.calls).toBe(2);
  });

  it("LLM quebrada → comentário só com heurísticas e nota honesta", async () => {
    const github = githubWith(plantedDiff());
    const llm = fakeLlm(["não sei responder em JSON", "{quebrado"]);
    running = await startApp({ github, llm });

    await postWebhook(running.url, prEvent({}), "delivery-1");

    const [comment] = await waitFor(() => (comments(github).length === 1 ? comments(github) : undefined));
    const body = comment?.body ?? "";

    expect(body).toContain("> ⚠️ LLM indisponível nesta rodada — comentário só com heurísticas. (resposta não é um JSON válido (2 tentativas))");
    expect(body).not.toContain("Análise da LLM");
    expect(body).toContain("| Segredos | 🔴 1 achado — config/settings.py:2 |");
    expect(body).toContain("| `console.log` / `debugger` / `print` | ⚠️ 2 achados");
    expect(llm.calls).toBe(2);
  });

  it("PR limpo com LLM aprovando → 'Nada a apontar', sem inventar problema", async () => {
    const diff = makeDiff([code("src/sum.ts", ["export const sum = (a: number, b: number) => a + b;"]), code("src/sum.test.ts", ["it('soma', () => {})"])]);
    const github = githubWith(diff);
    const llm = fakeLlm([JSON.stringify({ summary: "Testes cobrem o caso novo.", verdict: "approve", findings: [] })]);
    running = await startApp({ github, llm, now: () => new Date("2026-12-29T14:03:05Z") });

    await postWebhook(running.url, prEvent({}), "delivery-1");

    const [comment] = await waitFor(() => (comments(github).length === 1 ? comments(github) : undefined));
    const body = comment?.body ?? "";

    expect(body).toContain("**Veredito:** ✅ Nada a apontar — Testes cobrem o caso novo.");
    expect(body).toContain("A LLM não apontou nada além das heurísticas abaixo.");
    expect(body).not.toContain("⚠️");
    expect(body).not.toContain("🔴");
    expect(body).toContain("atualizado em 29/12/2026 14:03 UTC");
  });

  it("dois eventos do mesmo PR ao mesmo tempo → um comentário só", async () => {
    const github = githubWith(plantedDiff());
    const gate = deferred();
    let calls = 0;
    const llm: LlmAdapter = {
      async complete() {
        calls += 1;
        if (calls === 1) {
          await gate.promise;
        }
        return llmCitingThree;
      },
    };
    running = await startApp({ github, llm });

    const first = postWebhook(running.url, prEvent({ action: "opened" }), "delivery-1");
    const second = postWebhook(running.url, prEvent({ action: "synchronize" }), "delivery-2");
    expect((await first).status).toBe(202);
    expect((await second).status).toBe(202);

    // O primeiro review está preso na LLM; o segundo espera na fila do PR.
    expect(comments(github)).toEqual([]);
    gate.resolve();
    await waitFor(() => count(github, "updateComment") === 1);

    expect(comments(github)).toHaveLength(1);
    expect(count(github, "createComment")).toBe(1);
    expect(calls).toBe(2);
  });

  it("evento de PR fechado e evento que não é pull_request não geram comentário", async () => {
    const github = githubWith(plantedDiff());
    running = await startApp({ github, llm: fakeLlm(["{}"]) });

    const closed = await postWebhook(running.url, prEvent({ action: "closed" }), "delivery-1");
    const push = await postWebhook(running.url, "{}", "delivery-2", "push");

    expect(closed.json).toEqual({ accepted: true, ignored: 'ação "closed" não é tratada' });
    expect(push.json).toEqual({ accepted: true, ignored: 'evento "push" não é tratado' });
    expect(comments(github)).toEqual([]);
    expect(github.state.calls).toEqual([]);
  });
});
