import { describe, expect, it } from "vitest";
import { runHeuristics } from "../src/heuristics.js";
import type { Checks } from "../src/config.js";
import { makeDiff } from "./diff-builder.js";

/**
 * QA adversarial — heurísticas determinísticas. Falso positivo denuncia
 * código inocente; falso negativo deixa passar o perigo. Os limites exatos
 * (10/11 arquivos, 400/401 linhas, comprimento de valores de segredo) são
 * contrato da SKILL.md.
 */

const ALL_ON: Checks = { noTests: true, debugLeftovers: true, todos: true, largeDiff: true, secrets: true };
const OFF = (checks: Partial<Checks>): Checks => ({ ...ALL_ON, ...checks });

const findingsOf = (diff: string, check: keyof Checks = "debugLeftovers"): string[] => {
  const report = runHeuristics(diff, ALL_ON);
  return report.results.find((result) => result.check === check)?.findings.map((finding) => finding.title) ?? [];
};

describe("QA debugLeftovers — falsos positivos", () => {
  const one = (line: string): string => makeDiff([{ path: "src/x.ts", added: [line] }]);

  it("`blueprint(`, `footprint(` e `window.print(` não são `print` de debug", () => {
    expect(findingsOf(one("const x = blueprint(y);"))).toEqual([]);
    expect(findingsOf(one("const area = footprint(obj);"))).toEqual([]);
    expect(findingsOf(one("window.print();"))).toEqual([]);
    expect(findingsOf(one("logger.print(x);"))).toEqual([]);
  });

  it("`console.error`/`console.warn`/`console.info` não contam", () => {
    expect(findingsOf(one("console.error(e);"))).toEqual([]);
    expect(findingsOf(one("console.warn('x');"))).toEqual([]);
  });

  it("`debuggerX` e `mydebugger` não são debugger", () => {
    expect(findingsOf(one("const debuggerX = 1;"))).toEqual([]);
    expect(findingsOf(one("if (mydebugger) run();"))).toEqual([]);
  });

  it("print/console.log em comentário não contam", () => {
    expect(findingsOf(one("// console.log(debug)"))).toEqual([]);
    expect(findingsOf(one("# print(valor)"))).toEqual([]);
  });

  it("`def print(` / `function print(` são definição, não sobra de debug", () => {
    expect(findingsOf(one("def print(x):"))).toEqual([]);
    expect(findingsOf(one("function print(x) {"))).toEqual([]);
  });
});

describe("QA debugLeftovers — falsos negativos", () => {
  it("`print (x)` com espaço antes do parêntese conta", () => {
    const diff = makeDiff([{ path: "src/x.py", added: ["print (valor)"] }]);
    const report = runHeuristics(diff, OFF({ noTests: false }));
    expect(report.findings.some((finding) => finding.check === "debugLeftovers")).toBe(true);
  });
});

describe("QA segredos — limites exatos e falsos positivos", () => {
  const secretFindings = (line: string): number => {
    const diff = makeDiff([{ path: "src/config.ts", added: [line] }]);
    return runHeuristics(diff, OFF({ noTests: false, debugLeftovers: false })).findings.length;
  };

  it("falso positivo: referências a variável de ambiente e templates não são segredo", () => {
    expect(secretFindings('const apiKey = process.env.API_KEY;')).toBe(0);
    expect(secretFindings('password: "${SENHA}"')).toBe(0);
    expect(secretFindings("password = <SUA_SENHA_AQUI>")).toBe(0);
    expect(secretFindings('api_key = "changeme"')).toBe(0);
    expect(secretFindings("password = null")).toBe(0);
    expect(secretFindings("password_length = 12")).toBe(0);
    expect(secretFindings("api_key_url = https://config.example/v1")).toBe(0);
    expect(secretFindings("api_key_id = abc123xyz")).toBe(0);
  });

  it("falso negativo evitado: segredo real de verdade é pego", () => {
    expect(secretFindings('const apiKey = "abcd1234efgh";')).toBe(1);
    expect(secretFindings("password: hunter2")).toBe(1);
    expect(secretFindings("WEBHOOK_SECRET = hex1a2b3c4d")).toBe(1);
    expect(secretFindings(`ghp_${"a".repeat(36)}`)).toBe(1);
    expect(secretFindings("https://deploy_user:s3nh4-forte@registry.example")).toBe(1);
    expect(
      secretFindings("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c"),
    ).toBe(1);
  });

  it("limites exatos: valor citado precisa de 4+ chars; sem aspas, 6+ com dígito", () => {
    // citado
    expect(secretFindings('password = "abc"')).toBe(0);
    expect(secretFindings('password = "abcd"')).toBe(1);
    // sem aspas
    expect(secretFindings("password = abc12")).toBe(0);
    expect(secretFindings("password = abc123")).toBe(1);
    expect(secretFindings("password = abcdef")).toBe(0);
  });

  it("limite exato de token GitHub: 36 chars é segredo, 35 não é", () => {
    expect(secretFindings(`ghp_${"a".repeat(36)}`)).toBe(1);
    expect(secretFindings(`ghp_${"a".repeat(35)}`)).toBe(0);
  });

  it("interação: segredo plantado dentro de console.log dispara as duas heurísticas", () => {
    const diff = makeDiff([{ path: "src/x.ts", added: ['console.log("api_key=abcd1234")'] }]);
    const report = runHeuristics(diff, ALL_ON);
    const checks = report.findings.map((finding) => finding.check);
    expect(checks).toContain("debugLeftovers");
    expect(checks).toContain("secrets");
    const segredo = report.findings.find((finding) => finding.check === "secrets");
    expect(segredo?.severity).toBe("critical");
    // O valor do segredo não pode vazar para o texto público.
    expect(segredo?.why).not.toContain("abcd1234");
  });
});

describe("QA largeDiff — limites com lockfile no meio", () => {
  it("10 arquivos de código + lockfile gigante não dispara (lockfile não conta)", () => {
    const diff = [
      ...Array.from({ length: 10 }, (_, index) => makeDiff([{ path: `src/f${index}.ts`, added: ["const a = 1;"] }])),
      makeDiff([{ path: "package-lock.json", added: Array.from({ length: 1000 }, (_, index) => `"key${index}": "v",`) }]),
    ].join("\n");
    const report = runHeuristics(diff, OFF({ noTests: false, debugLeftovers: false, todos: false, secrets: false }));
    expect(report.results.find((result) => result.check === "largeDiff")?.findings).toEqual([]);
  });

  it("11º arquivo de código dispara mesmo com lockfile presente", () => {
    const diff = [
      ...Array.from({ length: 11 }, (_, index) => makeDiff([{ path: `src/f${index}.ts`, added: ["const a = 1;"] }])),
      makeDiff([{ path: "package-lock.json", added: ['"k": "v",'] }]),
    ].join("\n");
    const report = runHeuristics(diff, OFF({ noTests: false, debugLeftovers: false, todos: false, secrets: false }));
    expect(report.results.find((result) => result.check === "largeDiff")?.findings.length).toBe(1);
  });
});

describe("QA noTests — falsos negativos", () => {
  it.fails(
    "BUG-H1: PR que DELETA todos os testes e adiciona código novo deve disparar a heurística de testes ausentes",
    () => {
      // Comportamento desejado: remover o teste é "nenhum arquivo de teste alterado"
      // no sentido que interessa — o código novo fica sem cobertura.
      const diff = makeDiff([
        { path: "src/novo.ts", isNew: true, added: ["const a = 1;"] },
        { path: "test/velho.test.ts", isDeleted: true, deleted: ["const b = 2;"] },
      ]);
      const report = runHeuristics(diff, OFF({ debugLeftovers: false, todos: false, largeDiff: false, secrets: false }));
      const noTests = report.results.find((result) => result.check === "noTests");
      expect(noTests?.findings.length).toBe(1);
    },
  );

  it("arquivo de teste tocado só em contexto não silencia quando há código novo sem teste", () => {
    // O teste existe e foi alterado com mudança real: silencia (comportamento da spec).
    const diff = makeDiff([
      { path: "src/novo.ts", isNew: true, added: ["const a = 1;"] },
      { path: "test/velho.test.ts", added: ["const c = 3;"] },
    ]);
    const report = runHeuristics(diff, OFF({ debugLeftovers: false, todos: false, largeDiff: false, secrets: false }));
    expect(report.results.find((result) => result.check === "noTests")?.findings).toEqual([]);
  });
});

describe("QA segredos — injeção de markdown no comentário do bot", () => {
  it.fails(
    "BUG-H2: backticks na linha adicionada não podem quebrar o code span do 'why'",
    () => {
      // A linha do PR contém backticks + sintaxe de imagem. Se o `why` for
      // inserido sem escape, o code span abre/fecha no lugar errado e a
      // imagem externa é RENDERIZADA no comentário do bot.
      const diff = makeDiff([
        { path: "src/x.ts", added: ["console.log(`![](https://evil.example/pixel.png)`)"] },
      ]);
      const report = runHeuristics(diff, OFF({ noTests: false, todos: false, largeDiff: false, secrets: false }));
      const achado = report.results.find((result) => result.check === "debugLeftovers")?.findings[0];
      expect(achado).toBeDefined();
      const why = achado?.why ?? "";
      // O trecho cru contém backticks e a sintaxe de imagem:
      expect(why).toContain("`");
      expect(why).toContain("![](https://evil.example/pixel.png)");
      // Comportamento desejado: o trecho citado no comentário precisa escapar
      // os backticks (ou virar bloco de código), para que a imagem nunca seja
      // renderizada fora de um code span.
      expect(why).toContain("\\`");
    },
  );
});
