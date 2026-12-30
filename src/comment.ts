import {
  type CheckId,
  type Language,
  SEVERITIES,
  SEVERITY_RANK,
  type Severity,
  meetsSeverityMin,
  type Verdict,
} from "./config.js";
import type { CheckResult, Finding, HeuristicFinding } from "./heuristics.js";

/**
 * Tudo aqui é função pura: achados → markdown. O comentário é o único estado
 * visível do serviço, e ele mora no GitHub — por isso começa com um marcador
 * que identifica o comentário do bot em atualizações futuras.
 */
export const COMMENT_MARKER = "<!-- prpulse:review -->";

/** No máximo esta quantidade de achados por seção; o resto vira "+N outros". */
export const MAX_FINDINGS_PER_SECTION = 20;
/** Quantos `arquivo:linha` listar por verificação na tabela de heurísticas. */
export const MAX_LOCATIONS_PER_CHECK = 5;

/** Estado da parte de LLM do review, do ponto de vista de quem formata. */
export type LlmSection =
  | { status: "ok"; summary: string; verdict: Verdict; findings: Finding[] }
  | { status: "unavailable"; reason: string }
  | { status: "not_configured" };

export interface TruncationInfo {
  keptFiles: number;
  totalFiles: number;
  maxLines: number;
  /** O limite cortou o último arquivo enviado no meio (só acontece com o primeiro). */
  partialFile: boolean;
}

export interface CommentInput {
  language: Language;
  severityMin: Severity;
  /** Achados (heurísticas + LLM) descartados por ficarem abaixo de `severityMin`. */
  hiddenBySeverityMin: number;
  /** Avisos do parsing do `prpulse.yml`, para o comentário ser honesto sobre defaults. */
  configWarnings: string[];
  /** Resultado de cada verificação ligada, já filtrado por severidade. */
  heuristics: CheckResult[];
  llm: LlmSection;
  /** Presente só quando o diff enviado à LLM foi cortado. */
  truncation: TruncationInfo | null;
  stats: { files: number; additions: number; deletions: number };
  generatedAt: Date;
}

export type OverallVerdict = "critical" | "warning" | "approve";

export type CommentAction = { type: "create" } | { type: "update"; id: number };

/** Já existe comentário do bot? Atualiza. Não existe? Cria. Nunca os dois. */
export function commentAction(existing: { id: number } | null): CommentAction {
  return existing === null ? { type: "create" } : { type: "update", id: existing.id };
}

/** Aplica `severity_min` a uma lista de achados, contando o que foi ocultado. */
export function filterFindings<T extends Finding>(findings: T[], min: Severity): { kept: T[]; hidden: number } {
  const kept = findings.filter((finding) => meetsSeverityMin(finding.severity, min));
  return { kept, hidden: findings.length - kept.length };
}

/** Mais grave primeiro; dentro da mesma severidade, por arquivo e linha. */
export function sortFindings<T extends Finding>(findings: T[]): T[] {
  return [...findings].sort((a, b) => {
    const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) {
      return bySeverity;
    }
    // Achados sem arquivo (valem para o PR inteiro) ficam por último.
    if (a.file === null || b.file === null) {
      return a.file === b.file ? 0 : a.file === null ? 1 : -1;
    }
    const byFile = a.file.localeCompare(b.file);
    if (byFile !== 0) {
      return byFile;
    }
    return (a.line ?? 0) - (b.line ?? 0);
  });
}

/**
 * Veredito do comentário inteiro: o pior entre o que a LLM disse e o que as
 * heurísticas acharam. `info` não mudaria veredito — é só informação.
 */
export function overallVerdict(llm: LlmSection, heuristicFindings: HeuristicFinding[]): OverallVerdict {
  let worst: OverallVerdict = "approve";
  const consider = (severity: Severity): void => {
    if (severity === "critical") {
      worst = "critical";
    } else if (severity === "warning" && worst !== "critical") {
      worst = "warning";
    }
  };
  for (const finding of heuristicFindings) {
    consider(finding.severity);
  }
  if (llm.status === "ok") {
    for (const finding of llm.findings) {
      consider(finding.severity);
    }
    if (llm.verdict !== "approve") {
      consider("warning");
    }
  }
  return worst;
}

/* ── Textos por idioma ───────────────────────────────────────────────────── */

interface Labels {
  title: string;
  verdictLabel: string;
  verdicts: Record<OverallVerdict, string>;
  sections: Record<Severity, string>;
  llmTitle: string;
  llmVerdict: (verdict: Verdict) => string;
  llmNoFindings: string;
  heuristicsTitle: string;
  checkLabel: string;
  resultLabel: string;
  checks: Record<CheckId, string>;
  ok: string;
  flagged: (count: number) => string;
  wholePr: (why: string) => string;
  andMore: (count: number) => string;
  noLlm: Record<Exclude<LlmSection["status"], "ok">, (reason: string) => string>;
  truncated: (info: TruncationInfo) => string;
  hidden: (count: number, min: Severity) => string;
  configWarning: string;
  why: string;
  suggestion: string;
  noSummary: string;
  footer: (min: Severity, stats: CommentInput["stats"], date: string) => string;
  formatDate: (date: Date) => string;
}

const LABELS: Record<Language, Labels> = {
  "pt-BR": {
    title: "prpulse — revisão automática",
    verdictLabel: "Veredito",
    verdicts: { critical: "🔴 Crítico", warning: "🟠 Atenção", approve: "✅ Nada a apontar" },
    sections: { critical: "🔴 Críticos", warning: "🟠 Avisos", info: "🔵 Informações" },
    llmTitle: "Análise da LLM",
    llmVerdict: (verdict) => ({ approve: "aprovar", comment: "comentar", request_changes: "pedir mudanças" })[verdict],
    llmNoFindings: "A LLM não apontou nada além das heurísticas abaixo.",
    heuristicsTitle: "Heurísticas determinísticas",
    checkLabel: "Verificação",
    resultLabel: "Resultado",
    checks: {
      noTests: "Testes no diff",
      debugLeftovers: "`console.log` / `debugger` / `print`",
      todos: "`TODO` / `FIXME`",
      largeDiff: "Tamanho do diff",
      secrets: "Segredos",
    },
    ok: "✅ nada a apontar",
    flagged: (count) => (count === 1 ? "1 achado" : `${count} achados`),
    wholePr: (why) => why,
    andMore: (count) => `+${count} outro${count === 1 ? "" : "s"}`,
    noLlm: {
      not_configured: () => "LLM não configurada neste serviço — comentário só com heurísticas.",
      unavailable: (reason) => `LLM indisponível nesta rodada — comentário só com heurísticas. (${reason})`,
    },
    truncated: (info) =>
      `Diff truncado para a LLM: ${info.totalFiles - info.keptFiles} de ${info.totalFiles} arquivos omitidos para caber em ${info.maxLines} linhas${info.partialFile ? " e o último arquivo enviado foi cortado no meio" : ""}. As heurísticas rodaram no diff completo.`,
    hidden: (count, min) =>
      `${count} achado${count === 1 ? "" : "s"} abaixo de "${min}" oculto${count === 1 ? "" : "s"} pelo \`severity_min\`.`,
    configWarning: "`prpulse.yml` com problema — usando defaults onde necessário:",
    why: "Por quê",
    suggestion: "Sugestão",
    noSummary: "Sem resumo da LLM nesta rodada.",
    footer: (min, stats, date) =>
      `diff: ${stats.files === 1 ? "1 arquivo" : `${stats.files} arquivos`} (+${stats.additions} −${stats.deletions}) · severity mínima: ${min} · atualizado em ${date}`,
    formatDate: (date) => {
      const [datePart, timePart] = [date.toISOString().slice(0, 10), date.toISOString().slice(11, 16)];
      const [year, month, day] = datePart.split("-");
      return `${day}/${month}/${year} ${timePart} UTC`;
    },
  },
  en: {
    title: "prpulse — automated review",
    verdictLabel: "Verdict",
    verdicts: { critical: "🔴 Critical", warning: "🟠 Needs attention", approve: "✅ Nothing to flag" },
    sections: { critical: "🔴 Critical", warning: "🟠 Warnings", info: "🔵 Notes" },
    llmTitle: "LLM analysis",
    llmVerdict: (verdict) => verdict.replaceAll("_", " "),
    llmNoFindings: "The LLM found nothing beyond the heuristics below.",
    heuristicsTitle: "Deterministic heuristics",
    checkLabel: "Check",
    resultLabel: "Result",
    checks: {
      noTests: "Tests in the diff",
      debugLeftovers: "`console.log` / `debugger` / `print`",
      todos: "`TODO` / `FIXME`",
      largeDiff: "Diff size",
      secrets: "Secrets",
    },
    ok: "✅ nothing to flag",
    flagged: (count) => (count === 1 ? "1 finding" : `${count} findings`),
    wholePr: (why) => why,
    andMore: (count) => `+${count} more`,
    noLlm: {
      not_configured: () => "LLM not configured in this service — heuristics-only comment.",
      unavailable: (reason) => `LLM unavailable this round — heuristics-only comment. (${reason})`,
    },
    truncated: (info) =>
      `Diff truncated for the LLM: ${info.totalFiles - info.keptFiles} of ${info.totalFiles} files omitted to fit ${info.maxLines} lines${info.partialFile ? " and the last file sent was cut in half" : ""}. Heuristics ran on the full diff.`,
    hidden: (count, min) =>
      `${count} finding${count === 1 ? "" : "s"} below "${min}" hidden by \`severity_min\`.`,
    configWarning: "`prpulse.yml` has a problem — defaults used where needed:",
    why: "Why",
    suggestion: "Suggestion",
    noSummary: "No LLM summary this round.",
    footer: (min, stats, date) =>
      `diff: ${stats.files === 1 ? "1 file" : `${stats.files} files`} (+${stats.additions} −${stats.deletions}) · minimum severity: ${min} · updated at ${date}`,
    formatDate: (date) => `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 16)} UTC`,
  },
};

/* ── Formatação ──────────────────────────────────────────────────────────── */

function location(finding: Finding): string {
  if (finding.file === null) {
    return "";
  }
  return finding.line === null ? `\`${finding.file}\`` : `\`${finding.file}:${finding.line}\``;
}

/** Célula de tabela: sem quebra de linha e sem `|` solto. */
function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s*\r?\n\s*/g, " ").trim();
}

function findingBlock(finding: Finding, labels: Labels): string {
  const loc = location(finding);
  const head = loc === "" ? `**${finding.title}**` : `**${finding.title}** (${loc})`;
  const lines = [head];
  if (finding.why !== "") {
    lines.push(`   - ${labels.why}: ${finding.why}`);
  }
  if (finding.suggestion !== "") {
    lines.push(`   - ${labels.suggestion}: ${finding.suggestion}`);
  }
  return lines.join("\n");
}

function findingsSection(severity: Severity, findings: Finding[], labels: Labels): string | null {
  if (findings.length === 0) {
    return null;
  }
  const shown = findings.slice(0, MAX_FINDINGS_PER_SECTION).map((finding, index) => `${index + 1}. ${findingBlock(finding, labels)}`);
  const overflow = findings.length - shown.length;
  const lines = [`#### ${labels.sections[severity]}`, "", ...shown];
  if (overflow > 0) {
    lines.push("", `_${labels.andMore(overflow)}._`);
  }
  return lines.join("\n");
}

/** Ícone por severidade (usado na tabela de heurísticas). */
const SEVERITY_ICONS: Record<Severity, string> = { critical: "🔴", warning: "⚠️", info: "🔵" };

function worstSeverity(findings: Finding[]): Severity {
  return findings.reduce<Severity>(
    (worst, finding) => (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[worst] ? finding.severity : worst),
    "info",
  );
}

function checkResultCell(result: CheckResult, labels: Labels): string {
  if (result.findings.length === 0) {
    return labels.ok;
  }
  const parts: string[] = [];
  const wholePr = result.findings.filter((finding) => finding.file === null);
  const located = result.findings.filter((finding) => finding.file !== null);
  if (wholePr.length > 0) {
    parts.push(`${SEVERITY_ICONS[worstSeverity(wholePr)]} ${labels.wholePr(wholePr[0]?.why ?? "")}`);
  }
  if (located.length > 0) {
    const icon = SEVERITY_ICONS[worstSeverity(located)];
    const shown = located
      .slice(0, MAX_LOCATIONS_PER_CHECK)
      .map((finding) => location(finding).replaceAll("`", ""))
      .join(", ");
    const rest = located.length - MAX_LOCATIONS_PER_CHECK;
    parts.push(`${icon} ${labels.flagged(located.length)} — ${shown}${rest > 0 ? ` (${labels.andMore(rest)})` : ""}`);
  }
  return parts.join("<br>");
}

/** Achados → markdown. Começa com o marcador oculto; nunca devolve string vazia. */
export function renderComment(input: CommentInput): string {
  const labels = LABELS[input.language];
  const llmFindings = input.llm.status === "ok" ? sortFindings(input.llm.findings) : [];
  const heuristicFindings = input.heuristics.flatMap((result) => result.findings);
  const verdict = overallVerdict(input.llm, heuristicFindings);
  const summary = input.llm.status === "ok" && input.llm.summary.trim() !== "" ? input.llm.summary.trim() : labels.noSummary;

  const lines: string[] = [COMMENT_MARKER, "", `## ${labels.title}`, "", `**${labels.verdictLabel}:** ${labels.verdicts[verdict]} — ${summary}`, ""];

  const sections = SEVERITIES.map((severity) =>
    findingsSection(severity, llmFindings.filter((finding) => finding.severity === severity), labels),
  ).filter((section): section is string => section !== null);

  if (sections.length > 0) {
    lines.push(`### ${labels.llmTitle}`, ...sections.flatMap((section) => ["", section]));
  } else if (input.llm.status === "ok") {
    lines.push(`### ${labels.llmTitle}`, "", labels.llmNoFindings);
  }
  if (input.llm.status === "ok") {
    lines.push("", `_Veredito da LLM: ${labels.llmVerdict(input.llm.verdict)}._`, "");
  }

  lines.push(`### ${labels.heuristicsTitle}`, "", `| ${labels.checkLabel} | ${labels.resultLabel} |`, "|---|---|");
  for (const result of input.heuristics) {
    lines.push(`| ${labels.checks[result.check]} | ${cell(checkResultCell(result, labels))} |`);
  }
  lines.push("");

  if (input.truncation !== null) {
    lines.push(`> ✂️ ${labels.truncated(input.truncation)}`, "");
  }
  if (input.llm.status !== "ok") {
    lines.push(`> ⚠️ ${labels.noLlm[input.llm.status](input.llm.status === "unavailable" ? input.llm.reason : "")}`, "");
  }
  if (input.hiddenBySeverityMin > 0) {
    lines.push(`> ℹ️ ${labels.hidden(input.hiddenBySeverityMin, input.severityMin)}`, "");
  }
  if (input.configWarnings.length > 0) {
    lines.push(`> ⚠️ ${labels.configWarning}`);
    for (const warning of input.configWarnings) {
      lines.push(`> - ${warning}`);
    }
    lines.push("");
  }

  lines.push(`_${labels.footer(input.severityMin, input.stats, labels.formatDate(input.generatedAt))}_`);
  return lines.join("\n");
}
