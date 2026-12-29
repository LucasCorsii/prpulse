import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_DIFF_LINES,
  DEFAULT_PORT,
  CHECK_IDS,
  defaultRepoConfig,
  loadEnvConfig,
  meetsSeverityMin,
  missingRequiredEnv,
  parseRepoConfig,
} from "../src/config.js";

describe("parseRepoConfig", () => {
  it("YAML ausente ou vazio usa os defaults, sem aviso", () => {
    expect(parseRepoConfig(null)).toEqual({ config: defaultRepoConfig(), warnings: [] });
    expect(parseRepoConfig("")).toEqual({ config: defaultRepoConfig(), warnings: [] });
    expect(parseRepoConfig("   \n")).toEqual({ config: defaultRepoConfig(), warnings: [] });
    expect(parseRepoConfig("# só comentário\n")).toEqual({ config: defaultRepoConfig(), warnings: [] });
  });

  it("os defaults têm tudo ligado, pt-BR e severity mínima info", () => {
    const { config } = parseRepoConfig(null);

    expect(config.language).toBe("pt-BR");
    expect(config.severityMin).toBe("info");
    expect(config.extraInstructions).toBe("");
    for (const id of CHECK_IDS) {
      expect(config.checks[id]).toBe(true);
    }
  });

  it("lê language, severity_min, checks e extra_instructions", () => {
    const { config, warnings } = parseRepoConfig([
      "language: en",
      "severity_min: warning",
      "checks:",
      "  no_tests: false",
      "  secrets: false",
      "extra_instructions: |",
      "  Foque em segurança.",
      "  Ignore estilo.",
    ].join("\n"));

    expect(warnings).toEqual([]);
    expect(config.language).toBe("en");
    expect(config.severityMin).toBe("warning");
    expect(config.checks).toEqual({ ...defaultRepoConfig().checks, noTests: false, secrets: false });
    expect(config.extraInstructions).toBe("Foque em segurança.\nIgnore estilo.");
  });

  it("aceita idioma e severidade em qualquer caixa", () => {
    const { config, warnings } = parseRepoConfig("language: PT-BR\nseverity_min: Critical");

    expect(warnings).toEqual([]);
    expect(config.language).toBe("pt-BR");
    expect(config.severityMin).toBe("critical");
  });

  it("aceita chaves de checks em camelCase, snake_case e kebab-case", () => {
    const yaml = "checks:\n  noTests: false\n  debug-leftovers: false\n  large_diff: false";

    const { config, warnings } = parseRepoConfig(yaml);

    expect(warnings).toEqual([]);
    expect(config.checks).toEqual({
      ...defaultRepoConfig().checks,
      noTests: false,
      debugLeftovers: false,
      largeDiff: false,
    });
  });

  it("devolve uma cópia nova dos defaults a cada chamada", () => {
    const first = parseRepoConfig(null).config;
    first.checks.noTests = false;
    first.language = "en";

    expect(parseRepoConfig(null).config).toEqual(defaultRepoConfig());
  });

  it("YAML inválido cai nos defaults com aviso", () => {
    const { config, warnings } = parseRepoConfig("language: [en\nseverity_min: warning");

    expect(config).toEqual(defaultRepoConfig());
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("prpulse.yml inválido");
  });

  it("YAML com chave duplicada cai nos defaults com aviso", () => {
    const { config, warnings } = parseRepoConfig("language: en\nlanguage: pt-BR");

    expect(config).toEqual(defaultRepoConfig());
    expect(warnings).toHaveLength(1);
  });

  it.each([
    ["um escalar", "só um texto"],
    ["uma lista", "- language: en\n- severity_min: info"],
  ])("YAML que é %s cai nos defaults com aviso", (_label, yaml) => {
    const { config, warnings } = parseRepoConfig(yaml);

    expect(config).toEqual(defaultRepoConfig());
    expect(warnings).toEqual(["prpulse.yml deve ser um mapa (chave: valor); usando os defaults."]);
  });

  it("language desconhecida usa pt-BR com aviso", () => {
    const { config, warnings } = parseRepoConfig("language: es");

    expect(config.language).toBe("pt-BR");
    expect(warnings).toEqual(['language "es" não suportado (use pt-BR ou en); usando pt-BR.']);
  });

  it("severity_min inválida usa info com aviso", () => {
    const { config, warnings } = parseRepoConfig("severity_min: high");

    expect(config.severityMin).toBe("info");
    expect(warnings).toEqual([
      'severity_min "high" inválido (use critical, warning ou info); usando info.',
    ]);
  });

  it("checks que não é um mapa mantém tudo ligado, com aviso", () => {
    const { config, warnings } = parseRepoConfig("checks: [no_tests]");

    expect(config.checks).toEqual(defaultRepoConfig().checks);
    expect(warnings).toEqual(["checks deve ser um mapa de verificação: true/false; mantendo todas ligadas."]);
  });

  it("chave de checks desconhecida é ignorada com aviso e não derruba as outras", () => {
    const { config, warnings } = parseRepoConfig("checks:\n  no_tsets: false\n  todos: false");

    expect(config.checks).toEqual({ ...defaultRepoConfig().checks, todos: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("checks.no_tsets");
  });

  it("valor de check que não é booleano mantém a verificação ligada, com aviso", () => {
    const { config, warnings } = parseRepoConfig("checks:\n  secrets: 'no'");

    expect(config.checks.secrets).toBe(true);
    expect(warnings).toEqual([
      "checks.secrets deve ser true ou false (recebeu no); mantendo secrets ligada.",
    ]);
  });

  it("extra_instructions em lista é unida por linha", () => {
    const { config } = parseRepoConfig("extra_instructions:\n  - Foque em SQL.\n  - Cite a linha.");

    expect(config.extraInstructions).toBe("Foque em SQL.\nCite a linha.");
  });

  it("extra_instructions de tipo errado é ignorado com aviso", () => {
    const { config, warnings } = parseRepoConfig("extra_instructions: 42");

    expect(config.extraInstructions).toBe("");
    expect(warnings).toEqual(["extra_instructions deve ser um texto (ou lista de textos); ignorado."]);
  });

  it("acumula um aviso por problema e preserva o que estava certo", () => {
    const { config, warnings } = parseRepoConfig("language: es\nseverity_min: high\nchecks:\n  todos: false");

    expect(config.language).toBe("pt-BR");
    expect(config.severityMin).toBe("info");
    expect(config.checks.todos).toBe(false);
    expect(warnings).toHaveLength(2);
  });
});

describe("meetsSeverityMin", () => {
  it.each([
    ["critical", "critical", true],
    ["warning", "critical", false],
    ["info", "critical", false],
    ["critical", "warning", true],
    ["warning", "warning", true],
    ["info", "warning", false],
    ["critical", "info", true],
    ["warning", "info", true],
    ["info", "info", true],
  ] as const)("%s com mínima %s → %s", (severity, min, expected) => {
    expect(meetsSeverityMin(severity, min)).toBe(expected);
  });
});

describe("loadEnvConfig", () => {
  const base = { GITHUB_TOKEN: "ghp_token", WEBHOOK_SECRET: "segredo" };

  it("usa os padrões quando as variáveis não existem", () => {
    expect(loadEnvConfig({})).toEqual({
      config: {
        port: DEFAULT_PORT,
        githubToken: "",
        webhookSecret: "",
        llm: null,
        maxDiffLines: DEFAULT_MAX_DIFF_LINES,
      },
      warnings: [],
    });
    expect(DEFAULT_PORT).toBe(3000);
    expect(DEFAULT_MAX_DIFF_LINES).toBe(4000);
  });

  it("lê valores válidos e remove a barra final da base URL da LLM", () => {
    const { config, warnings } = loadEnvConfig({
      ...base,
      PORT: "8080",
      MAX_DIFF_LINES: "1500",
      LLM_BASE_URL: "https://api.openai.com/v1/",
      LLM_API_KEY: "sk-teste",
      LLM_MODEL: "gpt-4o-mini",
    });

    expect(warnings).toEqual([]);
    expect(config.port).toBe(8080);
    expect(config.maxDiffLines).toBe(1500);
    expect(config.llm).toEqual({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-teste",
      model: "gpt-4o-mini",
    });
  });

  it("variável vazia ou só com espaços usa o padrão, sem aviso", () => {
    const { config, warnings } = loadEnvConfig({ ...base, PORT: "", MAX_DIFF_LINES: "   " });

    expect(config.port).toBe(DEFAULT_PORT);
    expect(config.maxDiffLines).toBe(DEFAULT_MAX_DIFF_LINES);
    expect(warnings).toEqual([]);
  });

  it("remove espaços ao redor de token e segredo", () => {
    const { config } = loadEnvConfig({
      GITHUB_TOKEN: "  ghp_token \n",
      WEBHOOK_SECRET: "\tsegredo ",
    });

    expect(config.githubToken).toBe("ghp_token");
    expect(config.webhookSecret).toBe("segredo");
  });

  it.each([
    ["não numérico", "abc"],
    ["zero", "0"],
    ["negativo", "-1"],
    ["decimal", "2.5"],
    ["acima do limite de porta", "70000"],
  ])("PORT %s cai no padrão com aviso", (_label, value) => {
    const { config, warnings } = loadEnvConfig({ ...base, PORT: value });

    expect(config.port).toBe(DEFAULT_PORT);
    expect(warnings).toEqual([`PORT="${value}" não é um inteiro entre 1 e 65535; usando o padrão 3000.`]);
  });

  it.each([
    ["não numérico", "muitas"],
    ["zero", "0"],
    ["negativo", "-10"],
    ["decimal", "10.5"],
  ])("MAX_DIFF_LINES %s cai no padrão com aviso", (_label, value) => {
    const { config, warnings } = loadEnvConfig({ ...base, MAX_DIFF_LINES: value });

    expect(config.maxDiffLines).toBe(DEFAULT_MAX_DIFF_LINES);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("MAX_DIFF_LINES");
  });

  it("LLM sem chave funciona (Ollama local não pede chave)", () => {
    const { config, warnings } = loadEnvConfig({
      ...base,
      LLM_BASE_URL: "http://localhost:11434/v1",
      LLM_MODEL: "llama3",
    });

    expect(warnings).toEqual([]);
    expect(config.llm).toEqual({ baseUrl: "http://localhost:11434/v1", apiKey: "", model: "llama3" });
  });

  it.each([
    ["só a base URL", { LLM_BASE_URL: "http://localhost:11434/v1" }],
    ["só o modelo", { LLM_MODEL: "llama3" }],
    ["só a chave", { LLM_API_KEY: "sk-teste" }],
  ])("LLM configurada pela metade (%s) roda só com heurísticas, com aviso", (_label, partial) => {
    const { config, warnings } = loadEnvConfig({ ...base, ...partial });

    expect(config.llm).toBeNull();
    expect(warnings).toEqual([
      "LLM_BASE_URL e LLM_MODEL são necessários para a revisão por LLM; rodando só com heurísticas.",
    ]);
  });

  it("acumula um aviso por variável inválida", () => {
    const { warnings } = loadEnvConfig({ ...base, PORT: "x", MAX_DIFF_LINES: "y" });

    expect(warnings).toHaveLength(2);
  });
});

describe("missingRequiredEnv", () => {
  it("lista as variáveis obrigatórias ausentes", () => {
    const config = loadEnvConfig({ GITHUB_TOKEN: "ghp_token" }).config;

    expect(missingRequiredEnv(config)).toEqual(["WEBHOOK_SECRET"]);
  });

  it("fica vazio quando token e segredo existem", () => {
    const config = loadEnvConfig({ GITHUB_TOKEN: "ghp_token", WEBHOOK_SECRET: "segredo" }).config;

    expect(missingRequiredEnv(config)).toEqual([]);
  });
});
