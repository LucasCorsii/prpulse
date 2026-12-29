import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createKeyedQueue,
  dispatchEvent,
  handleWebhook,
  verifySignature,
  webhookHeaders,
  type WebhookHeaders,
} from "../src/webhook.js";
import { createDeliveryRegistry } from "../src/dedupe.js";
import type { Logger } from "../src/github.js";
import type { ReviewOutcome } from "../src/review.js";
import { deferred } from "./deferred.js";

const SECRET = "segredo-do-webhook";

/** Assina como o GitHub: HMAC-SHA256 do corpo bruto, `sha256=<hex>`. */
function sign(body: string | Buffer, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

const prPayload = (overrides: Record<string, unknown> = {}) => ({
  action: "opened",
  pull_request: {
    number: 7,
    state: "open",
    title: "Adiciona login",
    base: { ref: "main", repo: { full_name: "lucas/app" } },
  },
  repository: { full_name: "lucas/app", name: "app", owner: { login: "lucas" } },
  ...overrides,
});

function headers(overrides: Partial<WebhookHeaders> = {}, body: string | Buffer = JSON.stringify(prPayload())): WebhookHeaders {
  return {
    "x-github-event": "pull_request",
    "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
    "x-hub-signature-256": sign(body),
    "content-type": "application/json",
    ...overrides,
  };
}

const silent: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function deps(review = vi.fn(async (): Promise<ReviewOutcome> => ({ action: "skipped", reason: "teste" }))) {
  return { secret: SECRET, deliveries: createDeliveryRegistry(), review, log: silent };
}

describe("verifySignature", () => {
  const body = JSON.stringify(prPayload());

  it("aceita assinatura válida", async () => {
    expect(await verifySignature(body, sign(body), SECRET)).toBe(true);
  });

  it("aceita corpo com acentos e emoji (UTF-8 byte a byte)", async () => {
    const utf8 = JSON.stringify(prPayload({ pull_request: { title: "Ação 🔥", number: 1 } }));
    const buffer = Buffer.from(utf8, "utf8");

    expect(await verifySignature(buffer.toString("utf8"), sign(buffer), SECRET)).toBe(true);
  });

  it("rejeita assinatura de outro segredo", async () => {
    expect(await verifySignature(body, sign(body, "outro"), SECRET)).toBe(false);
  });

  it("rejeita corpo alterado depois da assinatura", async () => {
    const signature = sign(body);

    expect(await verifySignature(`${body} `, signature, SECRET)).toBe(false);
    expect(await verifySignature(body.replace("opened", "synchronize"), signature, SECRET)).toBe(false);
  });

  it("rejeita assinatura ausente ou vazia", async () => {
    expect(await verifySignature(body, undefined, SECRET)).toBe(false);
    expect(await verifySignature(body, "", SECRET)).toBe(false);
  });

  it("rejeita segredo vazio", async () => {
    expect(await verifySignature(body, sign(body), "")).toBe(false);
  });

  it("rejeita assinatura que não é sha256 (downgrade para sha1)", async () => {
    const sha1 = `sha1=${createHmac("sha1", SECRET).update(body).digest("hex")}`;

    expect(await verifySignature(body, sha1, SECRET)).toBe(false);
  });

  it("rejeita assinatura malformada", async () => {
    expect(await verifySignature(body, "sha256=", SECRET)).toBe(false);
    expect(await verifySignature(body, "deadbeef", SECRET)).toBe(false);
    expect(await verifySignature(body, `sha256=${"0".repeat(64)}`, SECRET)).toBe(false);
  });
});

describe("webhookHeaders", () => {
  it("pega o primeiro valor de headers repetidos e mantém ausentes como undefined", () => {
    expect(
      webhookHeaders({
        "x-github-event": "pull_request",
        "x-hub-signature-256": ["sha256=abc", "sha256=def"],
        "content-type": "application/json",
      }),
    ).toEqual({
      "x-github-event": "pull_request",
      "x-github-delivery": undefined,
      "x-hub-signature-256": "sha256=abc",
      "content-type": "application/json",
    });
  });
});

describe("dispatchEvent", () => {
  it("pull_request opened e synchronize viram review com o alvo certo", () => {
    const expected = { kind: "review", target: { owner: "lucas", repo: "app", number: 7 } };

    expect(dispatchEvent("pull_request", prPayload())).toEqual(expected);
    expect(dispatchEvent("pull_request", prPayload({ action: "synchronize" }))).toEqual(expected);
  });

  it.each(["push", "ping", "issues", "pull_request_review", undefined, ""])("evento %s é ignorado", (name) => {
    expect(dispatchEvent(name, prPayload())).toMatchObject({ kind: "ignored" });
  });

  it.each(["closed", "reopened", "edited", "assigned", "ready_for_review", undefined])("ação %s é ignorada", (action) => {
    expect(dispatchEvent("pull_request", prPayload({ action }))).toMatchObject({ kind: "ignored", reason: expect.stringContaining("ação") });
  });

  it.each([
    ["PR fechado", prPayload({ pull_request: { number: 7, state: "closed", base: { repo: { full_name: "lucas/app" } } } }), "não está aberto"],
    ["sem pull_request", { action: "opened" }, "sem pull_request"],
    ["número inválido", prPayload({ pull_request: { number: "7", state: "open" } }), "número"],
    ["payload que não é objeto", [1, 2, 3], "não é um objeto"],
    ["sem repositório", { action: "opened", pull_request: { number: 7, state: "open", base: {} } }, "sem repositório"],
  ])("%s é ignorado com motivo", (_label, payload, reason) => {
    expect(dispatchEvent("pull_request", payload)).toEqual({ kind: "ignored", reason: expect.stringContaining(reason) });
  });

  it("PR de fork aponta para o repositório de destino (base)", () => {
    const fork = prPayload({
      pull_request: {
        number: 3,
        state: "open",
        base: { ref: "main", repo: { full_name: "lucas/app" } },
        head: { ref: "feat", repo: { full_name: "maria/app" } },
      },
      repository: { full_name: "lucas/app" },
    });

    expect(dispatchEvent("pull_request", fork)).toEqual({
      kind: "review",
      target: { owner: "lucas", repo: "app", number: 3 },
    });
  });

  it("sem full_name, monta owner/repo por login + name; sem repository, cai no base.repo", () => {
    const byParts = { action: "opened", pull_request: { number: 1, state: "open" }, repository: { name: "app", owner: { login: "lucas" } } };
    const byBase = { action: "synchronize", pull_request: { number: 2, state: "open", base: { repo: { full_name: "ana/web" } } } };

    expect(dispatchEvent("pull_request", byParts)).toEqual({ kind: "review", target: { owner: "lucas", repo: "app", number: 1 } });
    expect(dispatchEvent("pull_request", byBase)).toEqual({ kind: "review", target: { owner: "ana", repo: "web", number: 2 } });
  });
});

describe("createKeyedQueue", () => {
  it("tarefas da mesma chave rodam em sequência; de chaves diferentes, em paralelo", async () => {
    const queue = createKeyedQueue();
    const events: string[] = [];
    const gate = { a: deferred(), b: deferred() };

    const first = queue.run("a", async () => {
      events.push("a1:start");
      await gate.a.promise;
      events.push("a1:end");
    });
    const second = queue.run("a", async () => {
      events.push("a2:start");
    });
    const other = queue.run("b", async () => {
      events.push("b1:start");
      await gate.b.promise;
      events.push("b1:end");
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["a1:start", "b1:start"]);

    gate.a.resolve();
    await first;
    await second;
    expect(events).toEqual(["a1:start", "b1:start", "a1:end", "a2:start"]);

    gate.b.resolve();
    await other;
    expect(events).toEqual(["a1:start", "b1:start", "a1:end", "a2:start", "b1:end"]);
  });

  it("erro numa tarefa não bloqueia a seguinte nem vaza para ela", async () => {
    const queue = createKeyedQueue();

    const failing = queue.run("k", async () => {
      throw new Error("boom");
    });
    const next = queue.run("k", async () => "ok");

    await expect(failing).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ok");
  });

  it("idle resolve imediatamente sem tarefas e só depois quando há tarefas em voo", async () => {
    const queue = createKeyedQueue();
    await queue.idle();

    const gate = deferred();
    let finished = false;
    const task = queue.run("k", async () => {
      await gate.promise;
      finished = true;
    });

    let idleResolved = false;
    const idle = queue.idle().then(() => {
      idleResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(idleResolved).toBe(false);

    gate.resolve();
    await task;
    await idle;
    expect(finished).toBe(true);
  });

  it("devolve o resultado da tarefa para quem chamou", async () => {
    const queue = createKeyedQueue();

    expect(await queue.run("x", async () => 42)).toBe(42);
  });
});

describe("handleWebhook", () => {
  it("assinatura inválida → 401 e nenhum processamento", async () => {
    const review = vi.fn(async (): Promise<ReviewOutcome> => ({ action: "skipped", reason: "" }));
    const { deliveries } = deps(review);
    const body = JSON.stringify(prPayload());

    const result = await handleWebhook(
      Buffer.from(body),
      headers({ "x-hub-signature-256": sign(body, "errado") }),
      { secret: SECRET, deliveries, review, log: silent },
    );

    expect(result.status).toBe(401);
    expect(JSON.parse(result.body)).toEqual({ error: "assinatura inválida" });
    expect(result.task).toBeUndefined();
    expect(review).not.toHaveBeenCalled();
    // Assinatura inválida não registra a entrega: um reenvio válido ainda é processado.
    expect(deliveries.size).toBe(0);
  });

  it("assinatura ausente → 401", async () => {
    const review = vi.fn();
    const body = JSON.stringify(prPayload());

    const result = await handleWebhook(Buffer.from(body), headers({ "x-hub-signature-256": undefined }), deps(review));

    expect(result.status).toBe(401);
    expect(review).not.toHaveBeenCalled();
  });

  it("JSON inválido com assinatura válida → 400", async () => {
    const body = "{não é json";
    const result = await handleWebhook(Buffer.from(body), headers({}, body), deps());

    expect(result.status).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ error: "JSON inválido" });
  });

  it("content-type form-urlencoded → 400 com dica de configuração", async () => {
    const body = JSON.stringify(prPayload());
    const result = await handleWebhook(Buffer.from(body), headers({ "content-type": "application/x-www-form-urlencoded" }, body), deps());

    expect(result.status).toBe(400);
    expect(JSON.parse(result.body)).toEqual({
      error: "content-type deve ser application/json (Payload content type do webhook)",
    });
  });

  it("pull_request opened → 202 com tarefa de review para o alvo certo", async () => {
    const outcome: ReviewOutcome = { action: "created", commentId: 1, llm: "ok", llmAttempts: 1, heuristicFindings: 0, llmFindings: 0, truncated: false };
    const review = vi.fn(async (): Promise<ReviewOutcome> => outcome);
    const body = JSON.stringify(prPayload());

    const result = await handleWebhook(Buffer.from(body), headers({}, body), deps(review));

    expect(result.status).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ accepted: true, target: { owner: "lucas", repo: "app", number: 7 } });
    expect(review).toHaveBeenCalledWith({ owner: "lucas", repo: "app", number: 7 });
    expect(result.task).toBeDefined();
    await expect(result.task).resolves.toEqual(outcome);
  });

  it("evento ignorado → 202 sem tarefa", async () => {
    const review = vi.fn();
    const body = JSON.stringify(prPayload({ action: "closed" }));

    const result = await handleWebhook(Buffer.from(body), headers({}, body), deps(review));

    expect(result.status).toBe(202);
    expect(JSON.parse(result.body)).toEqual({ accepted: true, ignored: 'ação "closed" não é tratada' });
    expect(result.task).toBeUndefined();
    expect(review).not.toHaveBeenCalled();
  });

  it("reenvio do mesmo delivery → 202 sem tarefa e sem segunda revisão", async () => {
    const review = vi.fn(async (): Promise<ReviewOutcome> => ({ action: "skipped", reason: "" }));
    const { deliveries } = deps(review);
    const body = JSON.stringify(prPayload());
    const h = headers({}, body);

    const first = await handleWebhook(Buffer.from(body), h, { secret: SECRET, deliveries, review, log: silent });
    const second = await handleWebhook(Buffer.from(body), h, { secret: SECRET, deliveries, review, log: silent });

    expect(first.task).toBeDefined();
    expect(second.task).toBeUndefined();
    expect(JSON.parse(second.body)).toEqual({ accepted: true, deduplicated: true });
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("deliveries diferentes são processados; sem delivery não há dedupe", async () => {
    const review = vi.fn(async (): Promise<ReviewOutcome> => ({ action: "skipped", reason: "" }));
    const { deliveries } = deps(review);
    const body = JSON.stringify(prPayload());

    await handleWebhook(Buffer.from(body), headers({ "x-github-delivery": "d-1" }, body), { secret: SECRET, deliveries, review, log: silent });
    await handleWebhook(Buffer.from(body), headers({ "x-github-delivery": "d-2" }, body), { secret: SECRET, deliveries, review, log: silent });
    await handleWebhook(Buffer.from(body), headers({ "x-github-delivery": undefined }, body), { secret: SECRET, deliveries, review, log: silent });
    await handleWebhook(Buffer.from(body), headers({ "x-github-delivery": undefined }, body), { secret: SECRET, deliveries, review, log: silent });

    expect(review).toHaveBeenCalledTimes(4);
  });

  it("review que lança vira tarefa resolvida como failed (nunca rejeita)", async () => {
    const review = vi.fn(async () => {
      throw new Error("explodiu");
    });
    const body = JSON.stringify(prPayload());

    const result = await handleWebhook(Buffer.from(body), headers({}, body), deps(review));

    expect(result.status).toBe(202);
    await expect(result.task).resolves.toEqual({ action: "failed", reason: "explodiu" });
  });

  it("loga recusa de assinatura e entrega repetida", async () => {
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { deliveries } = deps();
    const body = JSON.stringify(prPayload());

    await handleWebhook(Buffer.from(body), headers({ "x-hub-signature-256": "sha256=x" }, body), { secret: SECRET, deliveries, review: async () => ({ action: "skipped", reason: "" }), log });
    await handleWebhook(Buffer.from(body), headers({}, body), { secret: SECRET, deliveries, review: async () => ({ action: "skipped", reason: "" }), log });
    await handleWebhook(Buffer.from(body), headers({}, body), { secret: SECRET, deliveries, review: async () => ({ action: "skipped", reason: "" }), log });

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("assinatura HMAC inválida"));
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("repetida"));
  });
});
