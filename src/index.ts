import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvConfig, missingRequiredEnv } from "./config.js";
import { createDeliveryRegistry, type DeliveryRegistry } from "./dedupe.js";
import { createOctokitAdapter, type GithubAdapter, type Logger } from "./github.js";
import { createOpenAiCompatibleLlm, reviewPullRequest, type LlmAdapter } from "./review.js";
import {
  createKeyedQueue,
  handleWebhook,
  webhookHeaders,
  type KeyedQueue,
  type WebhookHeaders,
} from "./webhook.js";

/**
 * Wiring: monta o servidor HTTP com as duas rotas e liga os adapters.
 * Toda a lógica mora nos outros módulos; aqui só entra e sai requisição.
 */

/** GitHub manda payloads de até alguns MB; acima disso é abuso, não evento. */
export const MAX_WEBHOOK_BODY_BYTES = 10 * 1024 * 1024;
/** Quanto esperar as revisões em voo no shutdown (Railway mata após ~30 s). */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 25_000;

export interface AppDeps {
  secret: string;
  github: GithubAdapter;
  /** `null` = modo só-heurísticas. */
  llm: LlmAdapter | null;
  maxDiffLines: number;
  deliveries: DeliveryRegistry;
  log: Logger;
  now?: () => Date;
  /** Limite do corpo do webhook; o padrão cabe em qualquer payload do GitHub. */
  maxBodyBytes?: number;
}

export interface App {
  server: Server;
  /** Para de aceitar conexões e espera as revisões em voo, até o timeout. */
  shutdown(timeoutMs?: number): Promise<void>;
}

const consoleLogger: Logger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

function sendRaw(res: ServerResponse, status: number, body: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function send(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  sendRaw(res, status, JSON.stringify(payload), extraHeaders);
}

/** Lê o corpo até o limite; `null` quando passou do limite. */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(tooLarge ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Cria o servidor sem abrir porta — os testes fazem `listen` em porta livre. */
export function createApp(deps: AppDeps): App {
  const log = deps.log;
  const queue: KeyedQueue = createKeyedQueue();
  const maxBodyBytes = deps.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;

  const review = (target: { owner: string; repo: string; number: number }) =>
    queue.run(`${target.owner}/${target.repo}#${target.number}`, () =>
      reviewPullRequest(target, {
        github: deps.github,
        llm: deps.llm,
        maxDiffLines: deps.maxDiffLines,
        log,
        now: deps.now,
      }),
    );

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");

    if (pathname === "/health") {
      if (req.method !== "GET") {
        send(res, 405, { error: "método não permitido" }, { allow: "GET" });
        return;
      }
      send(res, 200, { status: "ok", llm: deps.llm === null ? "heuristics-only" : "configured" });
      return;
    }

    if (pathname === "/webhook") {
      if (req.method !== "POST") {
        send(res, 405, { error: "método não permitido" }, { allow: "POST" });
        return;
      }
      const headers: WebhookHeaders = webhookHeaders(req.headers);
      const body = await readBody(req, maxBodyBytes);
      if (body === null) {
        log.warn("POST /webhook recusado: corpo acima do limite");
        send(res, 413, { error: "corpo grande demais" });
        return;
      }
      const result = await handleWebhook(body, headers, { secret: deps.secret, deliveries: deps.deliveries, review, log });
      sendRaw(res, result.status, result.body);
      if (result.task !== undefined) {
        // A resposta já foi para o GitHub; a revisão (LLM incluída) roda fora dela.
        const outcome = await result.task;
        if (outcome.action === "failed") {
          log.error(`review falhou: ${outcome.reason}`);
        } else if (outcome.action === "skipped") {
          log.info(`review pulado: ${outcome.reason}`);
        } else {
          log.info(
            `review ${outcome.action}: heurísticas=${outcome.heuristicFindings} llm=${outcome.llm} (${outcome.llmAttempts} tentativas) achados-llm=${outcome.llmFindings}${outcome.truncated ? " [diff truncado]" : ""}`,
          );
        }
      }
      return;
    }

    send(res, 404, { error: "rota não encontrada" });
  };

  // Erro dentro do handler não pode virar rejeição solta (derrubaria o processo).
  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      log.error(`erro interno: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) {
        send(res, 500, { error: "erro interno" });
      } else {
        res.end();
      }
    });
  });

  return {
    server,
    async shutdown(timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.race([queue.idle(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
    },
  };
}

/** Sobe o servidor a partir do ambiente real. É o `npm start`. */
export async function main(log: Logger = consoleLogger): Promise<void> {
  const { config, warnings } = loadEnvConfig();
  for (const warning of warnings) {
    log.warn(warning);
  }
  const missing = missingRequiredEnv(config);
  if (missing.length > 0) {
    log.error(`Variáveis obrigatórias ausentes: ${missing.join(", ")}. Veja .env.example.`);
    process.exit(1);
  }

  const app = createApp({
    secret: config.webhookSecret,
    github: createOctokitAdapter({ token: config.githubToken, log }),
    llm: config.llm === null ? null : createOpenAiCompatibleLlm(config.llm),
    maxDiffLines: config.maxDiffLines,
    deliveries: createDeliveryRegistry(),
    log,
  });

  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(config.port, () => resolve());
  });
  log.info(
    `prpulse ouvindo na porta ${config.port} — ${config.llm === null ? "modo só-heurísticas" : `LLM ${config.llm.model} via ${config.llm.baseUrl}`}`,
  );

  const shutdown = (signal: string) => {
    log.info(`${signal} recebido; encerrando`);
    void app.shutdown().then(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

const entry = process.argv[1];
const thisFile = fileURLToPath(import.meta.url);
// No Windows o drive pode vir em caixa diferente entre argv e import.meta.url.
const isMain =
  entry !== undefined &&
  (process.platform === "win32"
    ? resolve(entry).toLowerCase() === thisFile.toLowerCase()
    : resolve(entry) === thisFile);
if (isMain) {
  void main();
}
