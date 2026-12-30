import { describe, expect, it } from "vitest";
import type { GithubAdapter } from "../src/github.js";
import { reviewPullRequest, type LlmAdapter } from "../src/review.js";
import { COMMENT_MARKER, renderComment, type CommentInput } from "../src/comment.js";
import type { Finding } from "../src/heuristics.js";
import { silentLog } from "./http-helpers.js";
import { createInMemoryGithub, type InMemoryGithub } from "./in-memory-github.js";

/**
 * QA adversarial — o comentário é o único estado do serviço no GitHub.
 * A API do GitHub recusa corpo de comentário acima de 65536 caracteres
 * (HTTP 422) — o comentário gerado precisa respeitar isso.
 */

const baseInput = (over: Partial<CommentInput> = {}): CommentInput => ({
  language: "pt-BR",
  severityMin: "info",
  hiddenBySeverityMin: 0,
  configWarnings: [],
  heuristics: [],
  llm: { status: "not_configured" },
  truncation: null,
  stats: { files: 1, additions: 1, deletions: 0 },
  generatedAt: new Date("2026-01-01T12:00:00Z"),
  ...over,
});

const githubWithOpenPr = (): InMemoryGithub =>
  createInMemoryGithub({
    pulls: [
      {
        owner: "lucas",
        repo: "app",
        pr: {
          number: 7,
          title: "PR",
          author: "dev",
          state: "open",
          baseRef: "main",
          headSha: "abc",
          additions: 1,
          deletions: 0,
          changedFiles: 1,
        },
        diff: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,1 +1,2 @@\n a\n+const novo = 1;\n",
      },
    ],
  });

describe("QA renderComment — limite da API do GitHub", () => {
  it.fails(
    "BUG-C1: corpo do comentário não pode passar de 65536 caracteres com resposta LLM verbosa",
    () => {
      // A API do GitHub recusa comentário acima de 65536 chars (422 Body is
      // too long). `renderComment` limita a QUANTIDADE de achados
      // (20/seção) mas não o TAMANHO de summary/why/suggestion/title.
      const grande = "x".repeat(30_000);
      const achado: Finding = {
        severity: "warning",
        file: "src/a.ts",
        line: 1,
        title: grande,
        why: grande,
        suggestion: grande,
      };
      const body = renderComment(
        baseInput({
          llm: {
            status: "ok",
            summary: grande,
            verdict: "comment",
            findings: Array.from({ length: 20 }, () => achado),
          },
        }),
      );
      // Desejado: dentro do limite aceito pela API do GitHub.
      expect(body.length).toBeLessThanOrEqual(65536);
    },
  );

  it("evidência do BUG-C1: com LLM verbosa o corpo gerado passa do limite da API", () => {
    const grande = "x".repeat(30_000);
    const body = renderComment(
      baseInput({
        llm: {
          status: "ok",
          summary: grande,
          verdict: "comment",
          findings: [{ severity: "warning", file: "src/a.ts", line: 1, title: grande, why: grande, suggestion: grande }],
        },
      }),
    );
    expect(body.length).toBeGreaterThan(65536);
    // Continua começando com o marcador (o bug não quebra a identificação).
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
  });
});

describe("QA renderComment — injeção via campos da LLM", () => {
  it.fails(
    "BUG-C2: `why`/`suggestion` da LLM com quebra de linha não podem injetar títulos/cabeçalhos no comentário",
    () => {
      // O resumo e os achados da LLM são colados crus no markdown. Uma LLM
      // induzida por prompt injection (conteúdo do diff) pode escrever um
      // cabeçalho falso dentro de `why` e montar um comentário que não é o
      // que o serviço promete.
      const injetado = "linha aparentemente normal\n\n## ✅ Veredito oficial: aprovado pelo revisor sênior";
      const body = renderComment(
        baseInput({
          llm: {
            status: "ok",
            summary: "resumo curto",
            verdict: "request_changes",
            findings: [{ severity: "info", file: null, line: null, title: "nota", why: injetado, suggestion: "" }],
          },
        }),
      );
      // Desejado: quebras de linha em why/suggestion neutralizadas (a estrutura
      // do comentário — título, veredito, seções — é do prpulse, não da LLM).
      expect(body).not.toContain("## ✅ Veredito oficial");
    },
  );
});

describe("QA reviewPullRequest — corrida com comentário deletado entre scan e update", () => {
  it("comportamento atual: comentário deletado entre findBotComment e update → review falha, não recria", async () => {
    const github = githubWithOpenPr();
    // Simula o comentário sumindo do PR no intervalo entre o scan e o PATCH.
    const original = github.findBotComment.bind(github);
    github.findBotComment = async (target, marker) => {
      const found = await original(target, marker);
      if (found !== null) {
        github.state.comments = github.state.comments.filter((comment) => comment.id !== found.id);
      }
      return found;
    };
    // O comentário do bot já existe (vai ser "deletado" durante o fluxo).
    github.state.comments.push({ id: 99, owner: "lucas", repo: "app", number: 7, author: github.state.botLogin, body: `${COMMENT_MARKER}\nantigo` });

    const outcome = await reviewPullRequest(
      { owner: "lucas", repo: "app", number: 7 },
      {
        github: github as unknown as GithubAdapter,
        llm: null,
        maxDiffLines: 4000,
        log: silentLog,
      },
    );
    expect(outcome.action).toBe("failed");
    // Nenhum comentário novo foi criado (não duplica — mas também não recupera a rodada).
    expect(github.state.comments.length).toBe(0);
  });
});

describe("QA reviewPullRequest — LLM com resposta gigante chega ao update com corpo inválido (BUG-C1 end-to-end)", () => {
  it.fails("o corpo final do comentário respeita o limite de 65536 chars mesmo com LLM verbosa", async () => {
    const github = githubWithOpenPr();
    const grande = "x".repeat(40_000);
    const llm: LlmAdapter = {
      complete: async () =>
        JSON.stringify({
          summary: grande,
          verdict: "comment",
          findings: [{ severity: "warning", file: "src/a.ts", line: 1, title: "t", why: grande, suggestion: grande }],
        }),
    };
    const outcome = await reviewPullRequest(
      { owner: "lucas", repo: "app", number: 7 },
      { github: github as unknown as GithubAdapter, llm, maxDiffLines: 4000, log: silentLog },
    );
    expect(outcome.action).toBe("created");
    const body = github.state.comments[0]?.body ?? "";
    // Desejado: o GitHub aceitaria esse comentário.
    expect(body.length).toBeLessThanOrEqual(65536);
  });
});
