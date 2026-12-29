import { Webhooks } from "@octokit/webhooks";
import type { DeliveryRegistry } from "./dedupe.js";
import type { Logger, PullRequestTarget } from "./github.js";
import type { ReviewOutcome } from "./review.js";

/**
 * Entrada do fluxo: verifica a assinatura HMAC do GitHub, separa o que vale
 * a pena processar (`pull_request` aberto/sincronizado) e devolve a decisão
 * — sem nunca bloquear a resposta HTTP esperando a revisão.
 */

export interface WebhookHeaders {
  "x-github-event"?: string;
  "x-github-delivery"?: string;
  "x-hub-signature-256"?: string;
  "content-type"?: string;
}

/** Cabeçalhos do Node (nomes em minúsculas, valores string ou string[]). */
export type IncomingHeaders = Record<string, string | string[] | undefined>;

/** Normaliza os cabeçalhos que importam para strings simples. */
export function webhookHeaders(headers: IncomingHeaders): WebhookHeaders {
  const first = (name: string): string | undefined => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  return {
    "x-github-event": first("x-github-event"),
    "x-github-delivery": first("x-github-delivery"),
    "x-hub-signature-256": first("x-hub-signature-256"),
    "content-type": first("content-type"),
  };
}

/**
 * Confere `X-Hub-Signature-256` (HMAC-SHA256 do corpo bruto) com o SDK
 * oficial. Assinatura ausente, secreto vazio ou assinatura que não bate →
 * `false`. O corpo precisa ser exatamente o que chegou (bytes, não JSON
 * re-serializado) — é sobre ele que o GitHub calculou o HMAC.
 */
export async function verifySignature(
  rawBody: string,
  signature: string | undefined,
  secret: string,
): Promise<boolean> {
  if (secret === "" || signature === undefined || signature === "") {
    return false;
  }
  try {
    return await new Webhooks({ secret }).verify(rawBody, signature);
  } catch {
    return false;
  }
}

/* ── Dispatch ────────────────────────────────────────────────────────────── */

export type Dispatch =
  | { kind: "review"; target: PullRequestTarget }
  | { kind: "ignored"; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `owner/repo` do repositório de destino (no PR de fork, é o repo base). */
function repositoryOf(
  payload: Record<string, unknown>,
  pr: Record<string, unknown>,
): { owner: string; repo: string } | null {
  const sources: unknown[] = [payload["repository"], isRecord(pr["base"]) ? pr["base"]["repo"] : undefined];
  for (const source of sources) {
    if (!isRecord(source)) {
      continue;
    }
    const fullName = source["full_name"];
    if (typeof fullName === "string" && fullName.includes("/")) {
      const [owner = "", name = ""] = fullName.split("/", 2);
      if (owner !== "" && name !== "") {
        return { owner, repo: name };
      }
    }
    const owner = isRecord(source["owner"]) ? source["owner"]["login"] : undefined;
    const name = source["name"];
    if (typeof owner === "string" && owner !== "" && typeof name === "string" && name !== "") {
      return { owner, repo: name };
    }
  }
  return null;
}

/**
 * Decide o que fazer com um evento. Só `pull_request` com ação `opened` ou
 * `synchronize` em PR aberto gera review; todo o resto é ignorado com motivo.
 */
export function dispatchEvent(eventName: string | undefined, payload: unknown): Dispatch {
  if (eventName !== "pull_request") {
    return { kind: "ignored", reason: `evento "${eventName ?? ""}" não é tratado` };
  }
  if (!isRecord(payload)) {
    return { kind: "ignored", reason: "payload não é um objeto" };
  }
  const action = payload["action"];
  if (action !== "opened" && action !== "synchronize") {
    return { kind: "ignored", reason: `ação "${String(action)}" não é tratada` };
  }
  const pr = payload["pull_request"];
  if (!isRecord(pr)) {
    return { kind: "ignored", reason: "payload sem pull_request" };
  }
  const number = pr["number"];
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) {
    return { kind: "ignored", reason: "número de pull request inválido" };
  }
  if (pr["state"] !== "open") {
    return { kind: "ignored", reason: "pull request não está aberto" };
  }
  const repository = repositoryOf(payload, pr);
  if (repository === null) {
    return { kind: "ignored", reason: "payload sem repositório" };
  }
  return { kind: "review", target: { owner: repository.owner, repo: repository.repo, number } };
}

/* ── Fila por PR ─────────────────────────────────────────────────────────── */

export interface KeyedQueue {
  /** Roda `task` depois que a tarefa anterior da mesma chave terminar. */
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  /** Resolve quando não houver nenhuma tarefa em voo. */
  idle(): Promise<void>;
}

/**
 * Serializa o processamento por PR: `opened` e `synchronize` do mesmo PR
 * chegam quase juntos, e dois reviews concorrentes disputariam o mesmo
 * comentário (um cria, outro cria de novo). Chaves diferentes rodam em
 * paralelo.
 */
export function createKeyedQueue(): KeyedQueue {
  const tails = new Map<string, Promise<unknown>>();
  const idleWaiters = new Set<() => void>();
  let pending = 0;

  const settle = (): void => {
    pending -= 1;
    if (pending === 0) {
      for (const resolve of idleWaiters) {
        resolve();
      }
      idleWaiters.clear();
    }
  };

  return {
    run(key, task) {
      pending += 1;
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.catch(() => undefined).then(task);
      const tail = result
        .catch(() => undefined)
        .then(settle)
        .then(() => {
          if (tails.get(key) === tail) {
            tails.delete(key);
          }
        });
      tails.set(key, tail);
      return result;
    },

    idle() {
      if (pending === 0) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        idleWaiters.add(resolve);
      });
    },
  };
}

/* ── Handler ─────────────────────────────────────────────────────────────── */

export interface WebhookDeps {
  secret: string;
  deliveries: DeliveryRegistry;
  /** Processa um PR (em geral já serializado por PR). Não deve lançar. */
  review: (target: PullRequestTarget) => Promise<ReviewOutcome>;
  log: Logger;
}

export interface WebhookResult {
  status: number;
  /** JSON serializado. */
  body: string;
  /** Presente só quando há review a fazer; responda 202 antes de esperar. */
  task?: Promise<ReviewOutcome>;
}

function json(status: number, payload: Record<string, unknown>): WebhookResult {
  return { status, body: JSON.stringify(payload) };
}

/**
 * Ordem fixa: HMAC → JSON → dedupe por delivery → dispatch. Qualquer erro
 * antes do dispatch responde 4xx sem processar nada; a partir do 202 o
 * trabalho continua em `task`, fora do caminho da resposta.
 */
export async function handleWebhook(
  rawBody: Buffer,
  headers: WebhookHeaders,
  deps: WebhookDeps,
): Promise<WebhookResult> {
  const text = rawBody.toString("utf8");

  if (!(await verifySignature(text, headers["x-hub-signature-256"], deps.secret))) {
    deps.log.warn("POST /webhook recusado: assinatura HMAC inválida ou ausente");
    return json(401, { error: "assinatura inválida" });
  }

  if ((headers["content-type"] ?? "").includes("application/x-www-form-urlencoded")) {
    deps.log.warn("POST /webhook recusado: content-type form-urlencoded");
    return json(400, { error: "content-type deve ser application/json (Payload content type do webhook)" });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    deps.log.warn("POST /webhook recusado: corpo não é JSON");
    return json(400, { error: "JSON inválido" });
  }

  const delivery = headers["x-github-delivery"] ?? "";
  if (deps.deliveries.seen(delivery)) {
    deps.log.info(`entrega ${delivery} repetida; ignorada`);
    return json(202, { accepted: true, deduplicated: true });
  }

  const dispatch = dispatchEvent(headers["x-github-event"], payload);
  if (dispatch.kind === "ignored") {
    deps.log.info(`evento ignorado: ${dispatch.reason}`);
    return json(202, { accepted: true, ignored: dispatch.reason });
  }

  const { target } = dispatch;
  const task = deps
    .review(target)
    .catch((error: unknown): ReviewOutcome => ({ action: "failed", reason: error instanceof Error ? error.message : String(error) }));
  return { ...json(202, { accepted: true, target }), task };
}
