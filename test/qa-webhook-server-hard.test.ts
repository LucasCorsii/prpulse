import { describe, expect, it } from "vitest";
import { createDeliveryRegistry, type DeliveryRegistry } from "../src/dedupe.js";
import { handleWebhook, verifySignature, webhookHeaders as rawWebhookHeaders, type WebhookHeaders } from "../src/webhook.js";
import { reviewPullRequest, type ReviewOutcome } from "../src/review.js";
import type { GithubAdapter, PullRequestTarget } from "../src/github.js";
import type { InMemoryGithub } from "./in-memory-github.js";
import { SECRET, sign, startApp, prEvent, waitFor, silentLog } from "./http-helpers.js";
import { createInMemoryGithub } from "./in-memory-github.js";

/**
 * QA adversarial — camada webhook/server: HMAC, dedupe, concorrência e
 * rotas. Cada ataque parte do que a SKILL.md promete (401 sem processar,
 * dedupe por delivery, 202 antes de processar, comentário único).
 */

function githubWithPr(owner = "lucas", repo = "app", number = 7): InMemoryGithub {
  return createInMemoryGithub({
    pulls: [
      {
        owner,
        repo,
        pr: {
          number,
          title: "PR alvo",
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
}

const asGithub = (github: InMemoryGithub): GithubAdapter => github;

/** Reempacota cabeçalhos crus (Node) no formato que o handler espera. */
function webhookHeadersOf(raw: Record<string, string | string[]>): WebhookHeaders {
  return rawWebhookHeaders(raw);
}

const handle = async (
  body: string,
  headers: WebhookHeaders,
  registry: DeliveryRegistry,
  review: (target: PullRequestTarget) => Promise<ReviewOutcome> = async () => ({ action: "skipped", reason: "" }),
): Promise<ReturnType<typeof handleWebhook>> =>
  handleWebhook(Buffer.from(body), headers, {
    secret: SECRET,
    deliveries: registry,
    review,
    log: silentLog,
  });

describe("QA HMAC — variações de cabeçalho e corpo", () => {
  it("assinatura com prefixo SHA256= em maiúsculas → rejeitada (sem downgrade)", async () => {
    const body = '{"action":"opened"}';
    const upper = `SHA256=${sign(body).slice("sha256=".length)}`;
    await expect(verifySignature(body, upper, SECRET)).resolves.toBe(false);
  });

  it("assinatura com espaço à esquerda → rejeitada", async () => {
    const body = '{"action":"opened"}';
    await expect(verifySignature(body, ` ${sign(body)}`, SECRET)).resolves.toBe(false);
  });

  it("assinatura de outro corpo colada num corpo válido → 401 no handler", async () => {
    const corpoA = prEvent({ number: 1 });
    const corpoB = prEvent({ number: 2 });
    const result = await handle(corpoB, {
      "x-hub-signature-256": sign(corpoA),
      "x-github-event": "pull_request",
      "x-github-delivery": "d-falso",
      "content-type": "application/json",
    }, createDeliveryRegistry());
    expect(result.status).toBe(401);
    expect(result.task).toBeUndefined();
  });

  it("header de assinatura duplicado: o primeiro valor decide (inválido → 401)", async () => {
    const body = prEvent({});
    const headers: WebhookHeaders = webhookHeadersOf({
      "x-hub-signature-256": ["sha256=0000", sign(body)],
      "x-github-event": "pull_request",
      "x-github-delivery": "d-x",
      "content-type": "application/json",
    });
    const result = await handle(body, headers, createDeliveryRegistry());
    expect(result.status).toBe(401);
  });
});

describe("QA dedupe — ataques ao reenvio", () => {
  it("mesmo delivery usado para PRs diferentes → segundo é deduplicado", async () => {
    const body1 = prEvent({ number: 1, repo: "a/b" });
    const body2 = prEvent({ number: 2, repo: "a/c" });
    const registry = createDeliveryRegistry();
    const r1 = await handle(body1, webhookHeadersOf({ "x-hub-signature-256": sign(body1), "x-github-event": "pull_request", "x-github-delivery": "d-mesmo", "content-type": "application/json" }), registry);
    const r2 = await handle(body2, webhookHeadersOf({ "x-hub-signature-256": sign(body2), "x-github-event": "pull_request", "x-github-delivery": "d-mesmo", "content-type": "application/json" }), registry);
    expect(r1.task).toBeDefined();
    expect(r2.status).toBe(202);
    expect(JSON.parse(r2.body)).toMatchObject({ deduplicated: true });
    expect(r2.task).toBeUndefined();
  });

  it("delivery id gigante (64KB) é aceito e deduplicado sem crashar", async () => {
    const body = prEvent({});
    const bigId = "d".repeat(64_000);
    const headers = (id: string): WebhookHeaders =>
      webhookHeadersOf({ "x-hub-signature-256": sign(body), "x-github-event": "pull_request", "x-github-delivery": id, "content-type": "application/json" });
    const registry = createDeliveryRegistry();
    const r1 = await handle(body, headers(bigId), registry);
    const r2 = await handle(body, headers(bigId), registry);
    expect(r1.task).toBeDefined();
    expect(r2.task).toBeUndefined();
  });

  it("evento sem header x-github-event → ignorado com 202", async () => {
    const body = prEvent({});
    const result = await handle(body, { "x-hub-signature-256": sign(body), "content-type": "application/json" }, createDeliveryRegistry());
    expect(result.status).toBe(202);
    expect(JSON.parse(result.body)).toMatchObject({ ignored: expect.any(String) });
  });

  it("payload JSON escalar/array com HMAC válido → 202 ignorado", async () => {
    for (const raw of ["123", "[1,2,3]", '"texto"', "null"]) {
      const result = await handle(raw, webhookHeadersOf({ "x-hub-signature-256": sign(raw), "x-github-event": "pull_request", "x-github-delivery": `d-${raw}`, "content-type": "application/json" }), createDeliveryRegistry());
      expect(result.status).toBe(202);
      expect(JSON.parse(result.body)).toMatchObject({ ignored: expect.any(String) });
    }
  });

  it("número de PR gigante (1e21) passa no dispatch; review falha sem criar comentário", async () => {
    const github = githubWithPr();
    const body = JSON.stringify({
      action: "opened",
      pull_request: { number: 1e21, state: "open", base: { ref: "main", repo: { full_name: "lucas/app" } } },
      repository: { full_name: "lucas/app" },
    });
    const review = (target: PullRequestTarget): Promise<ReviewOutcome> =>
      reviewPullRequest(target, { github: asGithub(github), llm: null, maxDiffLines: 4000, log: silentLog });
    const result = await handle(body, webhookHeadersOf({ "x-hub-signature-256": sign(body), "x-github-event": "pull_request", "x-github-delivery": "d-gigante", "content-type": "application/json" }), createDeliveryRegistry(), review);
    // Dispatch aceita (1e21 é inteiro >= 1) — a revisão é que vai falhar na API.
    expect(result.status).toBe(202);
    expect(JSON.parse(result.body)).toMatchObject({ accepted: true });
    const task = result.task;
    if (task === undefined) {
      throw new Error("tarefa de review deveria existir para o PR gigante");
    }
    const outcome = await task;
    expect(outcome.action).toBe("failed");
    expect(github.state.comments).toEqual([]);
  });
});

describe("QA server — rotas e limites por HTTP real", () => {
  it("PUT /webhook, DELETE e PATCH /health → 405 com Allow", async () => {
    const running = await startApp({ github: asGithub(githubWithPr()) });
    for (const [method, path, allow] of [
      ["PUT", "/webhook", "POST"],
      ["DELETE", "/health", "GET"],
      ["PATCH", "/health", "GET"],
    ] as const) {
      const response = await fetch(`${running.url}${path}`, { method });
      expect(response.status, `${method} ${path}`).toBe(405);
      expect(response.headers.get("allow")).toBe(allow);
    }
    await running.close();
  });

  it("/health e /webhook com query string são reconhecidos", async () => {
    const running = await startApp({ github: asGithub(githubWithPr()) });
    const health = await fetch(`${running.url}/health?probe=1`);
    expect(health.status).toBe(200);
    const webhook = await fetch(`${running.url}/webhook?x=1`, { method: "GET" });
    expect(webhook.status).toBe(405);
    await running.close();
  });

  it("corpo com exatamente o limite é aceito; um byte a mais é 413", async () => {
    const maxBodyBytes = 64;
    const running = await startApp({ github: asGithub(githubWithPr()), maxBodyBytes });
    const base = '{"action":"closed"}';
    const padSize = maxBodyBytes - (base.length - 1 + 10);
    const noLimite = `${base.slice(0, -1)},"pad":"${"x".repeat(padSize)}"}`;
    expect(noLimite.length).toBe(maxBodyBytes);
    const ok = await fetch(`${running.url}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(noLimite) },
      body: noLimite,
    });
    expect(ok.status).toBe(202);

    const acima = `${base.slice(0, -1)},"pad":"${"x".repeat(padSize + 1)}"}`;
    const recusado = await fetch(`${running.url}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": sign(acima) },
      body: acima,
    });
    expect(recusado.status).toBe(413);
    await running.close();
  });

  it("duas entregas do MESMO delivery quase simultâneas → uma revisão só", async () => {
    const github = githubWithPr();
    const running = await startApp({ github: asGithub(github), llm: null });
    const body = prEvent({});
    const [r1, r2] = await Promise.all([
      fetch(`${running.url}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "d-corrida",
          "x-hub-signature-256": sign(body),
        },
        body,
      }),
      fetch(`${running.url}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "d-corrida",
          "x-hub-signature-256": sign(body),
        },
        body,
      }),
    ]);
    const bodies = [await r1.json(), await r2.json()] as Array<Record<string, unknown>>;
    const dedupes = bodies.filter((b) => b.deduplicated === true);
    expect(dedupes.length).toBe(1);
    expect(bodies.every((b) => b.accepted === true)).toBe(true);

    await waitFor(() => github.state.comments.length === 1, 5000);
    await running.close();
  });
});
