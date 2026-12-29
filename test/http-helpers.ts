import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createApp, type App, type AppDeps } from "../src/index.js";
import { createDeliveryRegistry } from "../src/dedupe.js";
import type { Logger } from "../src/github.js";

export const SECRET = "segredo-dos-testes";

export const silentLog: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Assina como o GitHub: HMAC-SHA256 do corpo bruto, `sha256=<hex>`. */
export function sign(body: string | Buffer, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface RunningApp {
  url: string;
  app: App;
  close(): Promise<void>;
}

/** Sobe o servidor real em porta livre com os adapters injetados. */
export async function startApp(deps: Pick<AppDeps, "github"> & Partial<AppDeps>): Promise<RunningApp> {
  const app = createApp({
    secret: SECRET,
    llm: null,
    maxDiffLines: 4000,
    deliveries: createDeliveryRegistry(),
    log: silentLog,
    ...deps,
  });
  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = app.server.address() as AddressInfo;
  return {
    app,
    url: `http://127.0.0.1:${port}`,
    close: () => app.shutdown(1000),
  };
}

export function prEvent(options: {
  action?: string;
  number?: number;
  state?: "open" | "closed";
  repo?: string;
  title?: string;
}): string {
  const [owner = "lucas", repo = "app"] = (options.repo ?? "lucas/app").split("/");
  return JSON.stringify({
    action: options.action ?? "opened",
    pull_request: {
      number: options.number ?? 7,
      state: options.state ?? "open",
      title: options.title ?? "Adiciona login",
      base: { ref: "main", repo: { full_name: `${owner}/${repo}` } },
    },
    repository: { full_name: `${owner}/${repo}`, name: repo, owner: { login: owner } },
  });
}

export function webhookHeaders(body: string | Buffer, delivery: string, eventName = "pull_request"): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-github-event": eventName,
    "x-github-delivery": delivery,
    "x-hub-signature-256": sign(body),
  };
}

/** POST /webhook assinado; devolve status e JSON da resposta. */
export async function postWebhook(
  url: string,
  body: string,
  delivery: string,
  eventName = "pull_request",
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${url}/webhook`, {
    method: "POST",
    headers: webhookHeaders(body, delivery, eventName),
    body,
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

/** Espera (com timeout real) até a condição ser verdadeira. */
export async function waitFor<T>(condition: () => T | undefined | false, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = condition();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error("waitFor: condição não ficou verdadeira a tempo");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
