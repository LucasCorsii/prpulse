import { describe, expect, it } from "vitest";
import {
  COMMENT_MARKER,
  MAX_FINDINGS_PER_SECTION,
  MAX_LOCATIONS_PER_CHECK,
  commentAction,
  filterFindings,
  overallVerdict,
  renderComment,
  sortFindings,
  type CommentInput,
  type LlmSection,
} from "../src/comment.js";
import type { CheckResult, Finding, HeuristicFinding } from "../src/heuristics.js";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    severity: "warning",
    file: "src/a.ts",
    line: 10,
    title: "Título",
    why: "Explicação.",
    suggestion: "Faça assim.",
    ...overrides,
  };
}

function heuristic(check: HeuristicFinding["check"], overrides: Partial<HeuristicFinding> = {}): HeuristicFinding {
  return { ...finding(), check, ...overrides };
}

const baseInput: CommentInput = {
  language: "pt-BR",
  severityMin: "info",
  hiddenBySeverityMin: 0,
  configWarnings: [],
  heuristics: [
    { check: "noTests", findings: [] },
    { check: "debugLeftovers", findings: [] },
    { check: "largeDiff", findings: [] },
  ],
  llm: { status: "not_configured" },
  truncation: null,
  stats: { files: 3, additions: 42, deletions: 3 },
  generatedAt: new Date("2026-12-29T14:03:05Z"),
};

describe("commentAction", () => {
  it("sem comentário anterior → cria", () => {
    expect(commentAction(null)).toEqual({ type: "create" });
  });

  it("com comentário anterior → atualiza pelo id", () => {
    expect(commentAction({ id: 456 })).toEqual({ type: "update", id: 456 });
  });
});

describe("filterFindings", () => {
  it("mantém o que está na severidade mínima ou acima e conta o ocultado", () => {
    const findings = [finding({ severity: "critical" }), finding({ severity: "warning" }), finding({ severity: "info" })];

    expect(filterFindings(findings, "warning")).toEqual({
      kept: [findings[0], findings[1]],
      hidden: 1,
    });
    expect(filterFindings(findings, "critical")).toEqual({ kept: [findings[0]], hidden: 2 });
    expect(filterFindings(findings, "info")).toEqual({ kept: findings, hidden: 0 });
  });
});

describe("sortFindings", () => {
  it("ordena por severidade, depois arquivo, depois linha — sem mutar a entrada", () => {
    const input = [
      finding({ severity: "warning", file: "b.ts", line: 1 }),
      finding({ severity: "info", file: "a.ts", line: 1 }),
      finding({ severity: "critical", file: null }),
      finding({ severity: "warning", file: "a.ts", line: 20 }),
      finding({ severity: "warning", file: "a.ts", line: 3 }),
    ];

    const sorted = sortFindings(input);

    expect(sorted.map((item) => [item.severity, item.file, item.line])).toEqual([
      ["critical", null, 10],
      ["warning", "a.ts", 3],
      ["warning", "a.ts", 20],
      ["warning", "b.ts", 1],
      ["info", "a.ts", 1],
    ]);
    expect(input[0]).toMatchObject({ severity: "warning", file: "b.ts" });
  });
});

describe("overallVerdict", () => {
  it("aprova quando não há nada", () => {
    expect(overallVerdict({ status: "ok", summary: "", verdict: "approve", findings: [] }, [])).toBe("approve");
    expect(overallVerdict({ status: "not_configured" }, [])).toBe("approve");
  });

  it("heurística em warning vira atenção; segredo vira crítico; info não muda", () => {
    expect(overallVerdict({ status: "not_configured" }, [heuristic("todos", { severity: "info" })])).toBe("approve");
    expect(overallVerdict({ status: "not_configured" }, [heuristic("noTests")])).toBe("warning");
    expect(overallVerdict({ status: "not_configured" }, [heuristic("noTests"), heuristic("secrets", { severity: "critical" })])).toBe("critical");
  });

  it("veredito da LLM pesa mesmo sem achados; achado crítico da LLM vira crítico", () => {
    expect(overallVerdict({ status: "ok", summary: "", verdict: "request_changes", findings: [] }, [])).toBe("warning");
    expect(overallVerdict({ status: "ok", summary: "", verdict: "approve", findings: [finding({ severity: "critical" })] }, [])).toBe("critical");
  });

  it("LLM indisponível não inventa veredito", () => {
    expect(overallVerdict({ status: "unavailable", reason: "x" }, [])).toBe("approve");
  });
});

describe("renderComment", () => {
  it("começa com o marcador oculto e traz título, veredito e rodapé", () => {
    const comment = renderComment(baseInput);

    expect(comment.startsWith(`${COMMENT_MARKER}\n`)).toBe(true);
    expect(comment).toContain("## prpulse — revisão automática");
    expect(comment).toContain("**Veredito:** ✅ Nada a apontar — Sem resumo da LLM nesta rodada.");
    expect(comment).toContain("_diff: 3 arquivos (+42 −3) · severity mínima: info · atualizado em 29/12/2026 14:03 UTC_");
  });

  it("com LLM ok, mostra o resumo, os achados por severidade e o veredito da LLM", () => {
    const llm: LlmSection = {
      status: "ok",
      summary: "No geral bom, mas há um ponto crítico.",
      verdict: "request_changes",
      findings: [
        finding({ severity: "info", file: "README.md", line: null, title: "Doc desatualizada", why: "", suggestion: "" }),
        finding({ severity: "critical", file: "src/auth.ts", line: 42, title: "SQL injection", why: "Concatena string na query.", suggestion: "Use parâmetro." }),
        finding({ severity: "warning", file: null, line: null, title: "Falta tratamento de erro", why: "Fetch sem catch.", suggestion: "Adicione try/catch." }),
      ],
    };

    const comment = renderComment({ ...baseInput, llm });

    expect(comment).toContain("**Veredito:** 🔴 Crítico — No geral bom, mas há um ponto crítico.");
    expect(comment.indexOf("#### 🔴 Críticos")).toBeLessThan(comment.indexOf("#### 🟠 Avisos"));
    expect(comment.indexOf("#### 🟠 Avisos")).toBeLessThan(comment.indexOf("#### 🔵 Informações"));
    expect(comment).toContain("1. **SQL injection** (`src/auth.ts:42`)\n   - Por quê: Concatena string na query.\n   - Sugestão: Use parâmetro.");
    expect(comment).toContain("1. **Falta tratamento de erro**\n   - Por quê: Fetch sem catch.");
    expect(comment).toContain("1. **Doc desatualizada** (`README.md`)");
    expect(comment).toContain("_Veredito da LLM: pedir mudanças._");
  });

  it("com LLM ok e sem achados, diz que a LLM não apontou nada", () => {
    const comment = renderComment({
      ...baseInput,
      llm: { status: "ok", summary: "Tudo certo.", verdict: "approve", findings: [] },
    });

    expect(comment).toContain("A LLM não apontou nada além das heurísticas abaixo.");
    expect(comment).toContain("_Veredito da LLM: aprovar._");
    expect(comment).not.toContain("#### 🔴");
  });

  it("LLM indisponível gera comentário só com heurísticas e nota honesta com o motivo", () => {
    const comment = renderComment({
      ...baseInput,
      heuristics: [{ check: "debugLeftovers", findings: [heuristic("debugLeftovers")] }],
      llm: { status: "unavailable", reason: "JSON inválido após 2 tentativas" },
    });

    expect(comment).toContain("**Veredito:** 🟠 Atenção — Sem resumo da LLM nesta rodada.");
    expect(comment).toContain("> ⚠️ LLM indisponível nesta rodada — comentário só com heurísticas. (JSON inválido após 2 tentativas)");
    expect(comment).toContain("### Heurísticas determinísticas");
    expect(comment).not.toContain("### Análise da LLM");
  });

  it("LLM não configurada tem nota própria", () => {
    const comment = renderComment(baseInput);

    expect(comment).toContain("> ⚠️ LLM não configurada neste serviço — comentário só com heurísticas.");
  });

  it("tabela de heurísticas: uma linha por verificação, com resultado", () => {
    const results: CheckResult[] = [
      { check: "noTests", findings: [] },
      { check: "debugLeftovers", findings: [heuristic("debugLeftovers", { line: 2 }), heuristic("debugLeftovers", { line: 4 })] },
      { check: "largeDiff", findings: [heuristic("largeDiff", { file: null, line: null, why: "11 arquivos e 11 linhas alteradas" })] },
      { check: "secrets", findings: [heuristic("secrets", { severity: "critical", file: "config.py", line: 9 })] },
      { check: "todos", findings: [] },
    ];

    const comment = renderComment({ ...baseInput, heuristics: results });

    expect(comment).toContain("| Verificação | Resultado |\n|---|---|");
    expect(comment).toContain("| Testes no diff | ✅ nada a apontar |");
    expect(comment).toContain("| `console.log` / `debugger` / `print` | ⚠️ 2 achados — src/a.ts:2, src/a.ts:4 |");
    expect(comment).toContain("| Tamanho do diff | ⚠️ 11 arquivos e 11 linhas alteradas |");
    expect(comment).toContain("| Segredos | 🔴 1 achado — config.py:9 |");
    expect(comment).toContain("| `TODO` / `FIXME` | ✅ nada a apontar |");
  });

  it("tabela corta a lista de locais e indica quantos ficaram de fora", () => {
    const findings = Array.from({ length: MAX_LOCATIONS_PER_CHECK + 3 }, (_, index) =>
      heuristic("debugLeftovers", { line: index + 1 }),
    );

    const comment = renderComment({ ...baseInput, heuristics: [{ check: "debugLeftovers", findings }] });

    expect(comment).toContain(`⚠️ ${findings.length} achados — src/a.ts:1, src/a.ts:2, src/a.ts:3, src/a.ts:4, src/a.ts:5 (+3 outros)`);
    expect(comment).not.toContain("src/a.ts:6");
  });

  it("mais de 20 achados da LLM por seção viram +N outros", () => {
    const findings = Array.from({ length: MAX_FINDINGS_PER_SECTION + 2 }, (_, index) =>
      finding({ severity: "warning", line: index + 1, title: `Achado ${index + 1}` }),
    );

    const comment = renderComment({ ...baseInput, llm: { status: "ok", summary: "s", verdict: "comment", findings } });

    expect(comment).toContain(`20. **Achado 20**`);
    expect(comment).not.toContain("Achado 21");
    expect(comment).toContain("_+2 outros._");
  });

  it("localização sem linha mostra só o arquivo; sem arquivo, sem parênteses", () => {
    const comment = renderComment({
      ...baseInput,
      llm: {
        status: "ok",
        summary: "s",
        verdict: "comment",
        findings: [finding({ file: "src/a.ts", line: null }), finding({ file: null, line: null })],
      },
    });

    expect(comment).toContain("**Título** (`src/a.ts`)");
    expect(comment).toContain("2. **Título**\n");
  });

  it("nota de truncamento só aparece quando houve truncamento", () => {
    expect(renderComment(baseInput)).not.toContain("Diff truncado");

    const comment = renderComment({
      ...baseInput,
      truncation: { keptFiles: 36, totalFiles: 48, maxLines: 4000, partialFile: false },
    });

    expect(comment).toContain("> ✂️ Diff truncado para a LLM: 12 de 48 arquivos omitidos para caber em 4000 linhas. As heurísticas rodaram no diff completo.");
  });

  it("nota de truncamento avisa quando o último arquivo foi cortado no meio", () => {
    const comment = renderComment({
      ...baseInput,
      language: "en",
      truncation: { keptFiles: 1, totalFiles: 1, maxLines: 100, partialFile: true },
    });

    expect(comment).toContain("> ✂️ Diff truncated for the LLM: 0 of 1 files omitted to fit 100 lines and the last file sent was cut in half. Heuristics ran on the full diff.");
  });

  it("conta achados ocultos pelo severity_min", () => {
    const comment = renderComment({ ...baseInput, severityMin: "warning", hiddenBySeverityMin: 4 });

    expect(comment).toContain('> ℹ️ 4 achados abaixo de "warning" ocultos pelo `severity_min`.');
    expect(comment).toContain("severity mínima: warning");
  });

  it("avisos do prpulse.yml aparecem em bloco", () => {
    const comment = renderComment({ ...baseInput, configWarnings: ["language \"es\" não suportado; usando pt-BR."] });

    expect(comment).toContain("> ⚠️ `prpulse.yml` com problema — usando defaults onde necessário:\n> - language \"es\" não suportado; usando pt-BR.");
  });

  it("escapa pipes e quebras de linha dentro de células", () => {
    const comment = renderComment({
      ...baseInput,
      heuristics: [
        {
          check: "noTests",
          findings: [heuristic("noTests", { file: null, line: null, why: "a | b\nc" })],
        },
      ],
    });

    expect(comment).toContain("| Testes no diff | ⚠️ a \\| b c |");
  });

  it("textos em inglês quando language é en", () => {
    const comment = renderComment({
      ...baseInput,
      language: "en",
      llm: { status: "ok", summary: "Looks good.", verdict: "approve", findings: [finding()] },
    });

    expect(comment).toContain("## prpulse — automated review");
    expect(comment).toContain("**Verdict:** 🟠 Needs attention — Looks good.");
    expect(comment).toContain("### LLM analysis");
    expect(comment).toContain("#### 🟠 Warnings");
    expect(comment).toContain("- Why: Explicação.");
    expect(comment).toContain("### Deterministic heuristics");
    expect(comment).toContain("| Tests in the diff | ✅ nothing to flag |");
    expect(comment).toContain("_diff: 3 files (+42 −3) · minimum severity: info · updated at 2026-12-29 14:03 UTC_");
  });
});
