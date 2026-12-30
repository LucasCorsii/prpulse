import { describe, expect, it } from "vitest";
import { loadEnvConfig, parseRepoConfig } from "../src/config.js";

/**
 * QA adversarial — prpulse.yml e env. O YAML é escrito por humanos; typos
 * e tipos errados não podem mudar o comportamento em silêncio.
 */

describe("QA parseRepoConfig — chaves e tipos hostis", () => {
  it.fails(
    "BUG-CF1: chave raiz desconhecida (typo como `sevirity_min`) deve gerar aviso no comentário",
    () => {
      // A SKILL.md promete honestidade: "YAML inválido ou com valores errados
      // = defaults para aquilo que falhou, com aviso honesto". Um typo de
      // chave é um valor errado — hoje ele é ignorado SEM aviso e o usuário
      // acha que `severity_min: critical` está valendo.
      const { warnings } = parseRepoConfig("sevirity_min: critical\nlangauge: en\n");
      expect(warnings.length).toBeGreaterThan(0);
    },
  );

  it("language como lista → aviso e default", () => {
    const { config, warnings } = parseRepoConfig("language:\n  - pt-BR\n");
    expect(config.language).toBe("pt-BR");
    expect(warnings.length).toBe(1);
  });

  it("language com espaços e caixa mista é normalizado", () => {
    expect(parseRepoConfig('language: "  EN  "\n').config.language).toBe("en");
    expect(parseRepoConfig("language: PT-BR\n").config.language).toBe("pt-BR");
    expect(parseRepoConfig("language: português\n").config.language).toBe("pt-BR");
  });

  it("checks com valor numérico mantém a verificação ligada e avisa", () => {
    const { config, warnings } = parseRepoConfig("checks:\n  secrets: 1\n");
    expect(config.checks.secrets).toBe(true);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("1");
  });

  it("checks como lista → aviso, todas ligadas", () => {
    const { config, warnings } = parseRepoConfig("checks: [secrets, todos]\n");
    expect(config.checks.secrets).toBe(true);
    expect(config.checks.todos).toBe(true);
    expect(warnings.length).toBe(1);
  });

  it("YAML raiz escalar e raiz lista → defaults com aviso", () => {
    expect(parseRepoConfig("apenas um texto\n").warnings.length).toBe(1);
    expect(parseRepoConfig("- a\n- b\n").warnings.length).toBe(1);
  });

  it("YAML só com comentários → defaults SEM aviso", () => {
    const { config, warnings } = parseRepoConfig("# só um comentário\n");
    expect(config.severityMin).toBe("info");
    expect(warnings).toEqual([]);
  });

  it("extra_instructions gigante (100KB) é aceito e preservado", () => {
    const texto = "instrucao ".repeat(10_000);
    const { config } = parseRepoConfig(`extra_instructions: ${JSON.stringify(texto)}\n`);
    expect(config.extraInstructions.length).toBe(texto.trim().length);
  });

  it("severity_min com maiúsculas e espaços é normalizado", () => {
    expect(parseRepoConfig('severity_min: "  CRITICAL "\n').config.severityMin).toBe("critical");
  });

  it("config com todos os valores errados de uma vez: defaults + um aviso por problema", () => {
    const { config, warnings } = parseRepoConfig(
      "language: klingon\nseverity_min: 7\nchecks: não\nextra_instructions: 42\n",
    );
    expect(config).toMatchObject({
      language: "pt-BR",
      severityMin: "info",
      checks: { noTests: true, debugLeftovers: true, todos: true, largeDiff: true, secrets: true },
      extraInstructions: "",
    });
    expect(warnings.length).toBe(4);
  });
});

describe("QA loadEnvConfig — envs hostis", () => {
  it("PORT com float, negativo e acima de 65535 cai no padrão com aviso", () => {
    for (const port of ["3000.5", "-1", "65536", "0"]) {
      const { config, warnings } = loadEnvConfig({ PORT: port });
      expect(config.port, `PORT=${port}`).toBe(3000);
      expect(warnings.length, `PORT=${port}`).toBe(1);
    }
  });

  it("MAX_DIFF_LINES gigante é aceito (inteiro positivo); lixo cai no padrão", () => {
    expect(loadEnvConfig({ MAX_DIFF_LINES: "1000000" }).config.maxDiffLines).toBe(1_000_000);
    expect(loadEnvConfig({ MAX_DIFF_LINES: "abc" }).warnings.length).toBe(1);
  });

  it("só LLM_API_KEY presente → heurísticas-only com aviso", () => {
    const { config, warnings } = loadEnvConfig({ LLM_API_KEY: "sk-x" });
    expect(config.llm).toBeNull();
    expect(warnings.length).toBe(1);
  });

  it("LLM_BASE_URL com muitas barras no fim é aparado", () => {
    const { config } = loadEnvConfig({ LLM_BASE_URL: "http://localhost:11434/v1///", LLM_MODEL: "m" });
    expect(config.llm?.baseUrl).toBe("http://localhost:11434/v1");
  });
});
