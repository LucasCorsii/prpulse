import { describe, expect, it } from "vitest";
import { COMMENT_MARKER } from "../src/comment.js";
import type { GithubAdapter } from "../src/github.js";
import type { InMemoryGithub } from "./in-memory-github.js";
import { createInMemoryGithub } from "./in-memory-github.js";
import { sign, startApp, prEvent, postWebhook, waitFor } from "./http-helpers.js";

/**
 * QA adversarial — integração end-to-end por HTTP real: corridas de
 * entrega, enxurrada de eventos no mesmo PR, paralelismo entre PRs e a
 * interação entre heurísticas no comentário final.
 */

function repoComPr(number: number, diff: string): InMemoryGithub {
  return createInMemoryGithub({
    pulls: [
      {
        owner: "lucas",
        repo: "app",
        pr: {
          number,
          title: `PR ${number}`,
          author: "dev",
          state: "open",
          baseRef: "main",
          headSha: `sha-${number}`,
          additions: 3,
          deletions: 0,
          changedFiles: 1,
        },
        diff,
      },
    ],
  });
}

const asGithub = (github: InMemoryGithub): GithubAdapter => github;

const DIFF_PROBLEMAS = [
  "diff --git a/src/pagamento.ts b/src/pagamento.ts",
  "--- a/src/pagamento.ts",
  "+++ b/src/pagamento.ts",
  "@@ -1,1 +1,6 @@",
  " import { cobrar } from './servico';",
  "+const API_KEY = 'abcd1234efgh';",
  "+console.log('processando pagamento');",
  "+// TODO: tratar falha do gateway",
  "+// FIXME: retry infinito",
  "+export async function pagar() { return cobrar(); }",
].join("\n");

describe("QA integração — enxurrada de eventos", () => {
  it("25 eventos distintos no mesmo PR (em fila) → exatamente UM comentário", async () => {
    const github = repoComPr(7, DIFF_PROBLEMAS);
    const running = await startApp({ github: asGithub(github), llm: null });

    for (let index = 1; index <= 25; index += 1) {
      const resultado = await postWebhook(running.url, prEvent({ number: 7, action: "synchronize" }), `d-enxurrada-${index}`);
      expect(resultado.status).toBe(202);
    }
    await waitFor(() => github.commentsFor({ owner: "lucas", repo: "app", number: 7 }).length === 1, 15_000);
    // Dá um respiro para qualquer revisão sobrando terminar.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const comentarios = github.commentsFor({ owner: "lucas", repo: "app", number: 7 });
    expect(comentarios.length).toBe(1);
    expect(comentarios[0]?.body.startsWith(COMMENT_MARKER)).toBe(true);
    await running.close();
  }, 30_000);

  it("dois PRs ao mesmo tempo são revisados em paralelo (chaves diferentes)", async () => {
    const github = createInMemoryGithub({
      pulls: [1, 2].map((number) => ({
        owner: "lucas",
        repo: "app",
        pr: {
          number,
          title: `PR ${number}`,
          author: "dev",
          state: "open" as const,
          baseRef: "main",
          headSha: `sha-${number}`,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
        },
        diff: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,1 +1,2 @@\n a\n+const v = 1;\n",
      })),
    });

    let emVoo = 0;
    let maximoEmVoo = 0;
    const llm = {
      complete: async () => {
        emVoo += 1;
        maximoEmVoo = Math.max(maximoEmVoo, emVoo);
        // Barreira: se a fila realmente rodar os dois PRs em paralelo, os
        // dois entram aqui juntos e saem rápido. Se serializar, o primeiro
        // esgota a espera sozinho e `maximoEmVoo` fica em 1.
        const inicio = Date.now();
        while (emVoo < 2 && Date.now() - inicio < 2000) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        emVoo -= 1;
        return JSON.stringify({ summary: "ok", verdict: "approve", findings: [] });
      },
    };

    const running = await startApp({ github: asGithub(github), llm });
    await Promise.all([
      postWebhook(running.url, prEvent({ number: 1 }), "d-pr1"),
      postWebhook(running.url, prEvent({ number: 2 }), "d-pr2"),
    ]);
    await waitFor(() => github.state.comments.length === 2, 10_000);
    expect(maximoEmVoo).toBe(2);
    await running.close();
  });

  it("mesmo delivery em requisições simultâneas sobre PRs diferentes → só o primeiro é revisado", async () => {
    const github = createInMemoryGithub({
      pulls: [1, 2].map((number) => ({
        owner: "lucas",
        repo: "app",
        pr: {
          number,
          title: `PR ${number}`,
          author: "dev",
          state: "open" as const,
          baseRef: "main",
          headSha: `sha-${number}`,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
        },
        diff: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,1 +1,2 @@\n a\n+const v = 1;\n",
      })),
    });
    const running = await startApp({ github: asGithub(github), llm: null });
    const body1 = prEvent({ number: 1 });
    const body2 = prEvent({ number: 2 });
    const [r1, r2] = await Promise.all([
      fetch(`${running.url}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "d-clonado", "x-hub-signature-256": sign(body1) },
        body: body1,
      }),
      fetch(`${running.url}/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "d-clonado", "x-hub-signature-256": sign(body2) },
        body: body2,
      }),
    ]);
    const b1 = (await r1.json()) as Record<string, unknown>;
    const b2 = (await r2.json()) as Record<string, unknown>;
    const deduplicados = [b1, b2].filter((b) => b.deduplicated === true);
    expect(deduplicados.length).toBe(1);

    await waitFor(() => github.state.comments.length === 1, 10_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Só um dos PRs ganha revisão nesta rodada — o clone foi descartado.
    expect(github.state.comments.length).toBe(1);
    await running.close();
  });
});

describe("QA integração — interações no comentário final", () => {
  it("PR com problemas plantados: segredo + debug + TODOs chegam juntos, segredo nunca é citado por valor", async () => {
    const github = repoComPr(7, DIFF_PROBLEMAS);
    const running = await startApp({ github: asGithub(github), llm: null });
    const resultado = await postWebhook(running.url, prEvent({ number: 7 }), "d-problemas");
    expect(resultado.status).toBe(202);
    await waitFor(() => github.state.comments.length === 1, 10_000);

    const body = github.state.comments[0]?.body ?? "";
    // Veredito elevado a crítico pelo segredo.
    expect(body).toContain("🔴 Crítico");
    // Tabela de heurísticas: linha de segredos com o achado localizado...
    expect(body).toContain("Segredos");
    expect(body).toContain("🔴 1 achado — src/pagamento.ts:2");
    // ...debug e TODO/FIXME também marcados, cada um no seu lugar.
    expect(body).toContain("`console.log` / `debugger` / `print`");
    expect(body).toContain("⚠️ 1 achado — src/pagamento.ts:3");
    expect(body).toContain("`TODO` / `FIXME`");
    expect(body).toContain("🔵 2 achados — src/pagamento.ts:4, src/pagamento.ts:5");
    // Heurística de testes (achado de PR inteiro mostra o why).
    expect(body).toContain("1 arquivo de código ganhou linhas e nenhum arquivo de teste foi tocado");
    // O valor plantado não pode aparecer no comentário público.
    expect(body).not.toContain("abcd1234efgh");
    await running.close();
  });

  it("reenvio após review FALHADO continua ignorado (trade-off do dedupe, comportamento documentado)", async () => {
    const github = repoComPr(7, DIFF_PROBLEMAS);
    let chamou = false;
    const running = await startApp({
      github: {
        ...asGithub(github),
        getPullRequest: async () => {
          chamou = true;
          throw new Error("GitHub fora do ar");
        },
      } as GithubAdapter,
      llm: null,
    });

    const primeira = await postWebhook(running.url, prEvent({ number: 7 }), "d-falha");
    expect(primeira.status).toBe(202);
    // A revisão falha (GitHub inacessível) — nenhum comentário é criado.
    await waitFor(() => chamou, 5000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(github.state.comments).toEqual([]);

    // GitHub redeliveria só se não recebesse 2xy — recebeu 202, então o
    // reenvio aqui é manual ("Redeliver"): dedupe descarta, mesmo sem
    // comentário criado. Comportamento documentado da spec (reenvio ignorado);
    // a rodada perdida só volta num `synchronize` novo.
    const reenvio = await postWebhook(running.url, prEvent({ number: 7 }), "d-falha");
    expect(reenvio.status).toBe(202);
    expect(reenvio.json).toMatchObject({ deduplicated: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(github.state.comments).toEqual([]);
    await running.close();
  });
});
