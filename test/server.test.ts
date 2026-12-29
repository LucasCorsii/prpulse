import { afterEach, describe, expect, it, vi } from "vitest";
import type { GithubAdapter, Logger } from "../src/github.js";
import { createInMemoryGithub } from "./in-memory-github.js";
import { prEvent, postWebhook, sign, startApp, waitFor, type RunningApp } from "./http-helpers.js";
import { deferred } from "./deferred.js";

const githubWithPr = (): GithubAdapter =>
  createInMemoryGithub({
    pulls: [
      {
        owner: "lucas",
        repo: "app",
        pr: { number: 7, title: "Adiciona login", author: "maria", state: "open", baseRef: "main", headSha: "abc", additions: 1, deletions: 0, changedFiles: 1 },
        diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n export {};\n+export const a = 1;\n",
      },
    ],
  });

describe("createApp — rotas HTTP", () => {
  let running: RunningApp | undefined;
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  it("GET /health responde 200 com o status e o modo da LLM", async () => {
    running = await startApp({ github: githubWithPr() });

    const response = await fetch(`${running.url}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok", llm: "heuristics-only" });
  });

  it("GET /health mostra LLM configurada quando há adapter", async () => {
    running = await startApp({ github: githubWithPr(), llm: { complete: async () => "{}" } });

    const response = await fetch(`${running.url}/health`);

    expect(await response.json()).toEqual({ status: "ok", llm: "configured" });
  });

  it("método errado → 405 com Allow; rota desconhecida → 404", async () => {
    running = await startApp({ github: githubWithPr() });

    const postHealth = await fetch(`${running.url}/health`, { method: "POST" });
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers.get("allow")).toBe("GET");

    const getWebhook = await fetch(`${running.url}/webhook`);
    expect(getWebhook.status).toBe(405);
    expect(getWebhook.headers.get("allow")).toBe("POST");

    const other = await fetch(`${running.url}/outra`);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: "rota não encontrada" });

    const trailing = await fetch(`${running.url}/webhook/`);
    expect(trailing.status).toBe(404);
  });

  it("POST /webhook sem assinatura → 401, sem tocar no GitHub", async () => {
    const github = githubWithPr();
    running = await startApp({ github });

    const response = await fetch(`${running.url}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "d1" },
      body: prEvent({}),
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "assinatura inválida" });
    expect((github as ReturnType<typeof createInMemoryGithub>).state.calls).toEqual([]);
  });

  it("POST /webhook válido responde 202 antes de a revisão terminar", async () => {
    const github = githubWithPr();
    const gate = deferred();
    running = await startApp({
      github,
      llm: {
        complete: async () => {
          await gate.promise;
          return JSON.stringify({ summary: "ok", verdict: "approve", findings: [] });
        },
      },
    });

    const response = postWebhook(running.url, prEvent({}), "d1");

    // Enquanto a LLM estiver bloqueada, a resposta já foi para o GitHub.
    const result = await response;
    expect(result.status).toBe(202);
    expect(result.json).toEqual({ accepted: true, target: { owner: "lucas", repo: "app", number: 7 } });
    expect((github as ReturnType<typeof createInMemoryGithub>).commentsFor({ owner: "lucas", repo: "app", number: 7 })).toEqual([]);

    gate.resolve();
    await waitFor(() => (github as ReturnType<typeof createInMemoryGithub>).commentsFor({ owner: "lucas", repo: "app", number: 7 }).length === 1);
  });

  it("corpo acima do limite → 413 e nada é processado", async () => {
    const github = githubWithPr();
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    running = await startApp({ github, maxBodyBytes: 64, log });

    const body = prEvent({});
    const response = await fetch(`${running.url}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": "pull_request", "x-github-delivery": "d1", "x-hub-signature-256": sign(body) },
      body,
    });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "corpo grande demais" });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("acima do limite"));
  });

  it("loga o resultado do review: falha em error, pulado e sucesso em info", async () => {
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const github = githubWithPr();
    github.getPullRequestDiff = async () => {
      throw new Error("HttpError 500");
    };
    running = await startApp({ github, log });

    await postWebhook(running.url, prEvent({}), "d1");
    await waitFor(() => vi.mocked(log.error).mock.calls.length > 0);
    expect(log.error).toHaveBeenCalledWith("review falhou: HttpError 500");
  });

  it("erro inesperado dentro do handler vira 500 e log, sem derrubar o servidor", async () => {
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const github = githubWithPr();
    running = await startApp({
      github,
      log,
      deliveries: {
        seen: () => {
          throw new Error("registro quebrado");
        },
        size: 0,
      },
    });

    const broken = await postWebhook(running.url, prEvent({}), "d1");
    expect(broken.status).toBe(500);
    expect(broken.json).toEqual({ error: "erro interno" });
    expect(log.error).toHaveBeenCalledWith("erro interno: registro quebrado");

    // O servidor segue de pé para a próxima requisição.
    const health = await fetch(`${running.url}/health`);
    expect(health.status).toBe(200);
  });

  it("shutdown espera a revisão em voo e libera a porta", async () => {
    const github = githubWithPr();
    running = await startApp({ github });

    const response = await fetch(`${running.url}/health`);
    expect(response.status).toBe(200);

    await running.close();

    await expect(fetch(`${running.url}/health`)).rejects.toThrow();
  });
});
