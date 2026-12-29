import { parse as parseYaml } from "yaml";

export const DEFAULT_PORT = 3000;
export const DEFAULT_MAX_DIFF_LINES = 4000;
export const CONFIG_FILE = "prpulse.yml";

/** Severidade de um achado, da mais grave para a mais leve. */
export const SEVERITIES = ["critical", "warning", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Ordem de gravidade: menor = mais grave. Usado para ordenar e filtrar achados. */
export const SEVERITY_RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/** Idiomas do comentário e da revisão por LLM. */
export const LANGUAGES = ["pt-BR", "en"] as const;
export type Language = (typeof LANGUAGES)[number];
export const DEFAULT_LANGUAGE: Language = "pt-BR";
export const DEFAULT_SEVERITY_MIN: Severity = "info";

/** Veredito que a LLM devolve para o PR — espelha os estados de review do GitHub. */
export const VERDICTS = ["approve", "comment", "request_changes"] as const;
export type Verdict = (typeof VERDICTS)[number];
export const DEFAULT_VERDICT: Verdict = "comment";

/** Heurísticas disponíveis — `checks` no prpulse.yml liga/desliga cada uma. */
export const CHECK_IDS = ["noTests", "debugLeftovers", "todos", "largeDiff", "secrets"] as const;
export type CheckId = (typeof CHECK_IDS)[number];
export type Checks = Record<CheckId, boolean>;

export interface RepoConfig {
  /** Idioma do comentário e da revisão da LLM. */
  language: Language;
  /** Achados abaixo desta severidade não entram no comentário. */
  severityMin: Severity;
  /** Heurísticas ligadas (true) ou desligadas (false) pelo repositório. */
  checks: Checks;
  /** Instruções extras do repositório, injetadas no prompt da LLM. */
  extraInstructions: string;
}

export interface RepoConfigResult {
  config: RepoConfig;
  /** Problemas no YAML que caíram no padrão (vão para o comentário, de forma honesta). */
  warnings: string[];
}

/** Cópia nova dos defaults, para ninguém mutar o objeto compartilhado. */
export function defaultRepoConfig(): RepoConfig {
  return {
    language: DEFAULT_LANGUAGE,
    severityMin: DEFAULT_SEVERITY_MIN,
    checks: { noTests: true, debugLeftovers: true, todos: true, largeDiff: true, secrets: true },
    extraInstructions: "",
  };
}

const normalizeKey = (key: string): string => key.replace(/[-_]/g, "").toLowerCase();

/** Aceita `no_tests`, `noTests` ou `no-tests` como a mesma chave de `checks`. */
const CHECK_KEYS: Record<string, CheckId> = Object.fromEntries(
  CHECK_IDS.map((id) => [normalizeKey(id), id] as const),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstLine(message: string): string {
  return message.split(/\r?\n/, 1)[0] ?? message;
}

function parseLanguage(value: unknown, warnings: string[]): Language {
  if (value === undefined || value === null) {
    return DEFAULT_LANGUAGE;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "pt-br" || normalized === "ptbr" || normalized === "portugues") {
      return "pt-BR";
    }
    if (normalized === "en" || normalized.startsWith("en-")) {
      return "en";
    }
  }
  warnings.push(`language "${String(value)}" não suportado (use pt-BR ou en); usando ${DEFAULT_LANGUAGE}.`);
  return DEFAULT_LANGUAGE;
}

export function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}

function parseSeverityMin(value: unknown, warnings: string[]): Severity {
  if (value === undefined || value === null) {
    return DEFAULT_SEVERITY_MIN;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (isSeverity(normalized)) {
      return normalized;
    }
  }
  warnings.push(
    `severity_min "${String(value)}" inválido (use critical, warning ou info); usando ${DEFAULT_SEVERITY_MIN}.`,
  );
  return DEFAULT_SEVERITY_MIN;
}

function parseChecks(value: unknown, warnings: string[]): Checks {
  const checks = defaultRepoConfig().checks;
  if (value === undefined || value === null) {
    return checks;
  }
  if (!isRecord(value)) {
    warnings.push("checks deve ser um mapa de verificação: true/false; mantendo todas ligadas.");
    return checks;
  }
  for (const [key, enabled] of Object.entries(value)) {
    const id = CHECK_KEYS[normalizeKey(key)];
    if (id === undefined) {
      warnings.push(`checks.${key} não é uma verificação conhecida (${CHECK_IDS.join(", ")}); ignorada.`);
      continue;
    }
    if (typeof enabled !== "boolean") {
      warnings.push(`checks.${key} deve ser true ou false (recebeu ${String(enabled)}); mantendo ${id} ligada.`);
      continue;
    }
    checks[id] = enabled;
  }
  return checks;
}

function parseExtraInstructions(value: unknown, warnings: string[]): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value.join("\n").trim();
  }
  warnings.push("extra_instructions deve ser um texto (ou lista de textos); ignorado.");
  return "";
}

/**
 * Lê as regras do repositório a partir do conteúdo do `prpulse.yml`.
 * YAML ausente ou vazio = defaults sem aviso; YAML inválido ou com valores
 * errados = defaults para aquilo que falhou, com aviso honesto.
 */
export function parseRepoConfig(text: string | null): RepoConfigResult {
  if (text === null || text.trim() === "") {
    return { config: defaultRepoConfig(), warnings: [] };
  }

  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      config: defaultRepoConfig(),
      warnings: [`${CONFIG_FILE} inválido (${firstLine(message)}); usando os defaults.`],
    };
  }

  if (raw !== null && !isRecord(raw)) {
    return {
      config: defaultRepoConfig(),
      warnings: [`${CONFIG_FILE} deve ser um mapa (chave: valor); usando os defaults.`],
    };
  }

  const record = (raw ?? {}) as Record<string, unknown>;
  const warnings: string[] = [];
  return {
    config: {
      language: parseLanguage(record["language"], warnings),
      severityMin: parseSeverityMin(record["severity_min"], warnings),
      checks: parseChecks(record["checks"], warnings),
      extraInstructions: parseExtraInstructions(record["extra_instructions"], warnings),
    },
    warnings,
  };
}

/** Um achado desta severidade passa pelo filtro `severity_min`? */
export function meetsSeverityMin(severity: Severity, min: Severity): boolean {
  return SEVERITY_RANK[severity] <= SEVERITY_RANK[min];
}

export interface LlmEnv {
  /** Base da API compatível OpenAI, sem barra final (ex.: `https://api.openai.com/v1`). */
  baseUrl: string;
  /** Chave; pode ficar vazia em servidores locais como o Ollama. */
  apiKey: string;
  model: string;
}

export interface EnvConfig {
  port: number;
  /** Fine-grained PAT; obrigatório para o serviço subir. */
  githubToken: string;
  /** Segredo dos webhooks; obrigatório para o serviço subir. */
  webhookSecret: string;
  /** Configuração da LLM, ou `null` para rodar só com heurísticas. */
  llm: LlmEnv | null;
  /** Máximo de linhas do diff enviadas à LLM. */
  maxDiffLines: number;
}

export interface EnvConfigResult {
  config: EnvConfig;
  /** Variáveis com valor inválido, que caíram no padrão. */
  warnings: string[];
}

const MAX_PORT = 65535;

/**
 * Lê as variáveis de ambiente com defaults. Valor ausente ou vazio usa o
 * padrão; valor inválido usa o padrão e gera um aviso. `GITHUB_TOKEN` e
 * `WEBHOOK_SECRET` só são lidos aqui — quem sobe o servidor valida se existem.
 */
export function loadEnvConfig(env: Record<string, string | undefined> = process.env): EnvConfigResult {
  const warnings: string[] = [];

  const readPositiveInt = (name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number => {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") {
      return fallback;
    }
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0 || value > max) {
      warnings.push(`${name}="${raw}" não é um inteiro entre 1 e ${max}; usando o padrão ${fallback}.`);
      return fallback;
    }
    return value;
  };

  const text = (name: string): string => env[name]?.trim() ?? "";

  const baseUrl = text("LLM_BASE_URL").replace(/\/+$/, "");
  const model = text("LLM_MODEL");
  const apiKey = text("LLM_API_KEY");
  let llm: LlmEnv | null = null;
  if (baseUrl !== "" && model !== "") {
    llm = { baseUrl, apiKey, model };
  } else if (baseUrl !== "" || model !== "" || apiKey !== "") {
    warnings.push("LLM_BASE_URL e LLM_MODEL são necessários para a revisão por LLM; rodando só com heurísticas.");
  }

  return {
    config: {
      port: readPositiveInt("PORT", DEFAULT_PORT, MAX_PORT),
      githubToken: text("GITHUB_TOKEN"),
      webhookSecret: text("WEBHOOK_SECRET"),
      llm,
      maxDiffLines: readPositiveInt("MAX_DIFF_LINES", DEFAULT_MAX_DIFF_LINES),
    },
    warnings,
  };
}

/** Variáveis sem as quais o serviço não faz sentido; vazias significam ausentes. */
export function missingRequiredEnv(config: EnvConfig): string[] {
  const missing: string[] = [];
  if (config.githubToken === "") {
    missing.push("GITHUB_TOKEN");
  }
  if (config.webhookSecret === "") {
    missing.push("WEBHOOK_SECRET");
  }
  return missing;
}
