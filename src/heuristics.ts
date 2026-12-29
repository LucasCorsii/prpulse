import {
  CHECK_IDS,
  DEFAULT_LANGUAGE,
  type CheckId,
  type Checks,
  type Language,
  type Severity,
} from "./config.js";

/* ═══════════════════════════════════════════════════════════════════════════
 * Tipos compartilhados
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Um achado do review. É o mesmo objeto que as heurísticas produzem e que a
 * LLM é instruída a devolver — o comentário só formata, não conhece a origem.
 */
export interface Finding {
  severity: Severity;
  /** Caminho do arquivo no repositório, ou `null` quando o achado é do PR inteiro. */
  file: string | null;
  /** Linha no lado novo do diff, ou `null` quando não se aplica. */
  line: number | null;
  title: string;
  why: string;
  suggestion: string;
}

export interface HeuristicFinding extends Finding {
  check: CheckId;
}

export interface DiffLine {
  type: "add" | "del" | "ctx";
  /** Conteúdo sem o prefixo (`+`, `-` ou espaço). */
  text: string;
  /** Linha no lado antigo (null para linhas adicionadas). */
  oldLine: number | null;
  /** Linha no lado novo (null para linhas removidas). */
  newLine: number | null;
}

export interface DiffFile {
  /** Caminho no lado novo (ou no antigo, quando o arquivo foi deletado). */
  path: string;
  oldPath: string | null;
  newPath: string | null;
  status: "added" | "deleted" | "modified" | "renamed";
  binary: boolean;
  lines: DiffLine[];
}

export interface CheckResult {
  check: CheckId;
  /** Vazio = verificação passou. */
  findings: HeuristicFinding[];
}

export interface HeuristicReport {
  files: DiffFile[];
  /** Um resultado por verificação ligada, na ordem canônica de `CHECK_IDS`. */
  results: CheckResult[];
  /** Todos os achados das verificações ligadas, achatados. */
  findings: HeuristicFinding[];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Parser de diff unificado (formato que o GitHub devolve)
 * ═══════════════════════════════════════════════════════════════════════════ */

const DIFF_HEADER = "diff --git ";
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface PartialFile {
  oldPath: string | null;
  newPath: string | null;
  status: DiffFile["status"];
  binary: boolean;
  lines: DiffLine[];
  /** Guarda o caminho do cabeçalho `diff --git` para arquivos sem `---`/`+++`. */
  headerPath: string | null;
}

function stripQuotes(path: string): string {
  const trimmed = path.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** `a/src/x.ts` → `src/x.ts`; `/dev/null` continua `/dev/null`. */
function stripSide(path: string): string {
  const clean = stripQuotes(path);
  if (clean.startsWith("a/") || clean.startsWith("b/")) {
    return clean.slice(2);
  }
  return clean;
}

/**
 * Caminho de fallback a partir do cabeçalho, para arquivos sem `---`/`+++`
 * (só troca de modo). Só é confiável quando os dois lados são iguais; com
 * espaços no nome, procuramos a divisão que deixa os dois lados iguais.
 */
function headerPath(rest: string): string | null {
  if (!rest.startsWith("a/")) {
    return null;
  }
  const body = rest.slice(2);
  const middle = body.length / 2 - 1;
  const candidates: number[] = [];
  for (let index = body.indexOf(" b/"); index !== -1; index = body.indexOf(" b/", index + 1)) {
    candidates.push(index);
  }
  const best =
    candidates.find((index) => body.slice(0, index) === body.slice(index + 3)) ??
    candidates.reduce<number | undefined>(
      (closest, index) =>
        closest === undefined || Math.abs(index - middle) < Math.abs(closest - middle) ? index : closest,
      undefined,
    );
  if (best === undefined) {
    return stripQuotes(body);
  }
  return stripQuotes(body.slice(0, best));
}

export function parseDiff(diff: string): DiffFile[] {
  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }

  const files: DiffFile[] = [];
  let current: PartialFile | null = null;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  const flush = (): void => {
    if (current === null) {
      return;
    }
    const path =
      current.status === "deleted"
        ? (current.oldPath ?? current.headerPath ?? "")
        : (current.newPath ?? current.oldPath ?? current.headerPath ?? "");
    const { headerPath: _headerPath, ...rest } = current;
    files.push({ path, ...rest });
  };

  for (const line of lines) {
    if (line.startsWith(DIFF_HEADER)) {
      flush();
      current = {
        oldPath: null,
        newPath: null,
        status: "modified",
        binary: false,
        lines: [],
        headerPath: headerPath(line.slice(DIFF_HEADER.length)),
      };
      inHunk = false;
      continue;
    }
    if (current === null) {
      continue;
    }

    if (!inHunk) {
      // Tudo que vem entre `diff --git` e o primeiro `@@` é metadado do arquivo.
      if (line.startsWith("--- ")) {
        current.oldPath = stripSide(line.slice(4));
        continue;
      }
      if (line.startsWith("+++ ")) {
        current.newPath = stripSide(line.slice(4));
        continue;
      }
      if (line.startsWith("new file mode")) {
        current.status = "added";
        continue;
      }
      if (line.startsWith("deleted file mode")) {
        current.status = "deleted";
        continue;
      }
      if (line.startsWith("rename to ")) {
        current.newPath = stripQuotes(line.slice(10));
        current.status = "renamed";
        continue;
      }
      if (line.startsWith("rename from ")) {
        current.oldPath = stripQuotes(line.slice(12));
        continue;
      }
      if (line.startsWith("Binary files ")) {
        current.binary = true;
        continue;
      }
    }

    const hunk = HUNK_HEADER.exec(line);
    if (hunk !== null) {
      inHunk = true;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      continue;
    }

    // `\ No newline at end of file` — metadado, não é conteúdo.
    if (line.startsWith("\\")) {
      continue;
    }

    if (!inHunk) {
      continue;
    }

    // Linhas de conteúdo: o primeiro caractere diz o tipo. Linha vazia é uma
    // linha de contexto cujo espaço inicial foi perdido pelo remetente.
    const head = line[0];
    if (head === "+") {
      current.lines.push({ type: "add", text: line.slice(1), oldLine: null, newLine });
      newLine += 1;
    } else if (head === "-") {
      current.lines.push({ type: "del", text: line.slice(1), oldLine, newLine: null });
      oldLine += 1;
    } else if (head === " " || head === undefined) {
      current.lines.push({ type: "ctx", text: line.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
    // Qualquer outra coisa dentro do hunk é ruído de diff malformado: ignora
    // sem mexer nos contadores, para não desalinhar os números de linha.
  }
  flush();

  return files;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Classificação de arquivos
 * ═══════════════════════════════════════════════════════════════════════════ */

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)(__tests__|__specs__|tests?|specs?|e2e|cypress|__mocks__)\//i,
  /\.(test|spec)\.[cm]?[a-z]+$/i,
  /(^|\/)test_[^/]*\.py$/i,
  /(^|\/)[^/]*_(test|spec)\.(py|go|rb|php|js|ts|tsx|lua)$/i,
  /(^|\/)conftest\.py$/i,
  /(^|\/)[A-Z][A-Za-z0-9]*(Test|Tests|Spec|IT)\.(java|kt|kts|scala|cs|swift)$/i,
];

const CODE_EXTENSIONS = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts", "py", "rb", "go", "rs", "java", "kt", "kts",
  "scala", "cs", "php", "swift", "dart", "lua", "ex", "exs", "vue", "svelte", "astro", "c", "h", "cc",
  "cpp", "hpp", "m", "groovy", "clj",
]);

/** Pastes cujo conteúdo não é "código novo que pede teste". */
const NON_SOURCE_DIRS = /(^|\/)(dist|build|vendor|node_modules|__mocks__|fixtures|mocks|generated|\.github)\//;

/** Arquivos cujo conteúdo não deve disparar heurísticas de texto. */
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|adoc|json|ya?ml|toml|csv|lock)$/i;

const LOCKFILE =
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.ya?ml|bun\.lockb?|poetry\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock|mix\.lock|flake\.lock|pubspec\.lock|packages\.lock\.json|[^/]+\.snap)$/;

export function isTestFile(path: string): boolean {
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(path));
}

export function isLockfile(path: string): boolean {
  return LOCKFILE.test(path);
}

/** Arquivo de código de produção: extensão de código, não é teste nem pasta gerada. */
export function isSourceFile(path: string): boolean {
  if (isTestFile(path) || NON_SOURCE_DIRS.test(path)) {
    return false;
  }
  const extension = path.split(".").pop() ?? "";
  return CODE_EXTENSIONS.has(extension.toLowerCase());
}

function isTextCheckable(path: string): boolean {
  return !DOC_FILE.test(path) && !isLockfile(path);
}

function addedLines(file: DiffFile): DiffLine[] {
  return file.lines.filter((line) => line.type === "add");
}

function changedLines(file: DiffFile): number {
  return file.lines.filter((line) => line.type !== "ctx").length;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Textos por idioma
 * ═══════════════════════════════════════════════════════════════════════════ */

interface Messages {
  noTests: { title: string; why: (files: number) => string; suggestion: string };
  debugLeftovers: { title: (what: string) => string; why: (line: string) => string; suggestion: string };
  todos: { title: (tag: string) => string; why: (line: string) => string; suggestion: string };
  largeDiff: {
    title: string;
    why: (files: number, lines: number) => string;
    suggestion: string;
  };
  secrets: { title: string; why: (pattern: string) => string; suggestion: string };
}

const MAX_FILES = 10;
const MAX_LINES = 400;

/** Trecho de linha mostrado no comentário — curto para não virar quote gigante. */
function excerpt(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 100 ? `${trimmed.slice(0, 97)}...` : trimmed;
}

const MESSAGES: Record<Language, Messages> = {
  "pt-BR": {
    noTests: {
      title: "Código novo sem teste no diff",
      why: (files) =>
        `${files} arquivo${files === 1 ? "" : "s"} de código ${files === 1 ? "ganhou" : "ganharam"} linhas e nenhum arquivo de teste foi tocado.`,
      suggestion:
        "Adicione ou atualize um teste que cubra o comportamento novo — ou diga no PR por que ele não se aplica.",
    },
    debugLeftovers: {
      title: (what) => `${what} deixado no código`,
      why: (line) => `Linha adicionada: \`${line}\``,
      suggestion: "Remova antes do merge, ou troque por um logger controlado por nível.",
    },
    todos: {
      title: (tag) => `${tag} adicionado`,
      why: (line) => `Linha adicionada: \`${line}\``,
      suggestion: "Abra uma issue e referencie o número aqui, ou resolva antes do merge.",
    },
    largeDiff: {
      title: "Diff difícil de revisar",
      why: (files, lines) =>
        `${files} arquivo${files === 1 ? "" : "s"} e ${lines} linhas alteradas — acima do limite de ${MAX_FILES} arquivos ou ${MAX_LINES} linhas (lockfiles não contam).`,
      suggestion: "Quebre em PRs menores, um por preocupação.",
    },
    secrets: {
      title: "Possível segredo exposto",
      why: (pattern) => `Padrão "${pattern}" em linha adicionada (o valor é omitido aqui, por segurança).`,
      suggestion: "Remova o valor, gire a credencial (ela já está no histórico do Git) e use variável de ambiente.",
    },
  },
  en: {
    noTests: {
      title: "New code with no test in the diff",
      why: (files) =>
        `${files} code file${files === 1 ? "" : "s"} gained lines and no test file was touched.`,
      suggestion: "Add or update a test covering the new behavior — or say in the PR why it does not apply.",
    },
    debugLeftovers: {
      title: (what) => `${what} left in the code`,
      why: (line) => `Added line: \`${line}\``,
      suggestion: "Remove it before merging, or switch to a level-controlled logger.",
    },
    todos: {
      title: (tag) => `${tag} added`,
      why: (line) => `Added line: \`${line}\``,
      suggestion: "Open an issue and reference its number here, or fix it before merging.",
    },
    largeDiff: {
      title: "Hard-to-review diff",
      why: (files, lines) =>
        `${files} file${files === 1 ? "" : "s"} and ${lines} changed lines — above the limit of ${MAX_FILES} files or ${MAX_LINES} lines (lockfiles excluded).`,
      suggestion: "Split it into smaller PRs, one per concern.",
    },
    secrets: {
      title: "Possible secret exposed",
      why: (pattern) => `"${pattern}" pattern on an added line (the value is omitted here for safety).`,
      suggestion: "Remove the value, rotate the credential (it is already in Git history) and use an environment variable.",
    },
  },
};

/* ═══════════════════════════════════════════════════════════════════════════
 * Heurísticas — funções puras sobre o diff
 * ═══════════════════════════════════════════════════════════════════════════ */

function detectMissingTests(files: DiffFile[], messages: Messages): HeuristicFinding[] {
  if (files.some((file) => isTestFile(file.path) && changedLines(file) > 0)) {
    return [];
  }
  const newCode = files.filter((file) => isSourceFile(file.path) && addedLines(file).length > 0);
  if (newCode.length === 0) {
    return [];
  }
  return [
    {
      check: "noTests",
      severity: "warning",
      file: null,
      line: null,
      title: messages.noTests.title,
      why: messages.noTests.why(newCode.length),
      suggestion: messages.noTests.suggestion,
    },
  ];
}

const DEBUG_PATTERNS: readonly { what: string; regex: RegExp }[] = [
  { what: "console.log", regex: /\bconsole\.log\s*\(/ },
  { what: "debugger", regex: /(^|[^.\w$])debugger\b/ },
  { what: "print", regex: /(^|[^\w$.])print\s*\(/ },
];

const DEFINES_PRINT = /\b(function|def|fn|func|sub|macro)\s+print\s*\(/;
const COMMENT_LINE = /^\s*(\/\/|#|\*|\/\*|--|<!--)/;

function detectDebugLeftovers(files: DiffFile[], messages: Messages): HeuristicFinding[] {
  const findings: HeuristicFinding[] = [];
  for (const file of files) {
    if (file.binary || !isTextCheckable(file.path)) {
      continue;
    }
    for (const line of addedLines(file)) {
      if (line.newLine === null || COMMENT_LINE.test(line.text) || DEFINES_PRINT.test(line.text)) {
        continue;
      }
      const match = DEBUG_PATTERNS.find((pattern) => pattern.regex.test(line.text));
      if (match === undefined) {
        continue;
      }
      findings.push({
        check: "debugLeftovers",
        severity: "warning",
        file: file.path,
        line: line.newLine,
        title: messages.debugLeftovers.title(match.what),
        why: messages.debugLeftovers.why(excerpt(line.text)),
        suggestion: messages.debugLeftovers.suggestion,
      });
    }
  }
  return findings;
}

const TODO_PATTERN = /\b(TODO|FIXME)\b/;

function detectTodos(files: DiffFile[], messages: Messages): HeuristicFinding[] {
  const findings: HeuristicFinding[] = [];
  for (const file of files) {
    if (file.binary || !isTextCheckable(file.path)) {
      continue;
    }
    for (const line of addedLines(file)) {
      const match = TODO_PATTERN.exec(line.text);
      if (match === null || line.newLine === null) {
        continue;
      }
      findings.push({
        check: "todos",
        severity: "info",
        file: file.path,
        line: line.newLine,
        title: messages.todos.title(match[1] ?? "TODO"),
        why: messages.todos.why(excerpt(line.text)),
        suggestion: messages.todos.suggestion,
      });
    }
  }
  return findings;
}

function detectLargeDiff(files: DiffFile[], messages: Messages): HeuristicFinding[] {
  const reviewable = files.filter((file) => !isLockfile(file.path));
  const changed = reviewable.reduce((total, file) => total + changedLines(file), 0);
  if (reviewable.length <= MAX_FILES && changed <= MAX_LINES) {
    return [];
  }
  return [
    {
      check: "largeDiff",
      severity: "warning",
      file: null,
      line: null,
      title: messages.largeDiff.title,
      why: messages.largeDiff.why(reviewable.length, changed),
      suggestion: messages.largeDiff.suggestion,
    },
  ];
}

/* ── Segredos ─────────────────────────────────────────────────────────────── */

interface SecretRule {
  /** Nome do padrão, mostrado no comentário. */
  name: string;
  regex: RegExp;
  /** Grupo que captura o valor (para as regras de `chave = valor`); null para formatos conhecidos. */
  valueGroup?: number;
}

const KEY_VALUE_RULES: readonly SecretRule[] = [
  { name: "api_key=", regex: /\b[\w-]*api[_-]?key[\w-]*["']?\s*[:=]\s*(['"]?)([^'"\s,;)\]}]+)\1/gi, valueGroup: 2 },
  { name: "password=", regex: /\b[\w-]*(?:password|passwd|passphrase)\b["']?\s*[:=]\s*(['"]?)([^'"\s,;)\]}]+)\1/gi, valueGroup: 2 },
  { name: "secret=", regex: /\b[\w-]*secret[\w-]*\b["']?\s*[:=]\s*(['"]?)([^'"\s,;)\]}]+)\1/gi, valueGroup: 2 },
];

/** Chaves que falam *sobre* um segredo sem ser um: metadado, não valor. */
const METADATA_KEY =
  /(name|id|path|file|ver|type|arn|ref|url|uri|source|provider|from|desc|help|env|header|length|size|ttl|alias)$/i;

/** Formatos de credencial conhecidos: batem pelo valor, sem chave. */
const KNOWN_TOKEN_RULES: readonly SecretRule[] = [
  { name: "GitHub token (ghp_)", regex: /\bghp_[A-Za-z0-9]{36}\b/ },
  { name: "GitHub fine-grained token (github_pat_)", regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: "OpenAI-style key (sk-)", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: "AWS access key (AKIA)", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Google API key (AIza)", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Slack token (xox)", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "JWT", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: "URL com credenciais", regex: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/"']+:[^\s:@/"']+@[A-Za-z0-9.-]+/i },
];

const PRIVATE_KEY_RULE: SecretRule = { name: "BEGIN PRIVATE KEY", regex: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/ };

const PLACEHOLDER_VALUE =
  /^(?:your|my|replace|change|insert|put|example|sample|dummy|fake|test|xxxxx+|<|\.\.\.|…|changeme|placeholder|redacted|masked)/i;

const NON_SECRET_VALUE = /^(?:none|null|nil|undefined|true|false|password|passwd|secret|apikey|api_key|key|value|str|string|text|env|var)$/i;

/** Valor é literal de verdade (não referência, template ou placeholder)? */
function looksLikeLiteralValue(raw: string, quoted: boolean): boolean {
  const value = raw.trim();
  if (value === "" || /[$%{<>\\]/.test(value)) {
    return false;
  }
  if (PLACEHOLDER_VALUE.test(value) || NON_SECRET_VALUE.test(value)) {
    return false;
  }
  if (quoted) {
    return value.length >= 4;
  }
  // Sem aspas (YAML, .env, INI): exige cara de credencial — razoavelmente longa
  // e com dígito — para não acusar `password: string` ou `api_key: str`.
  return value.length >= 6 && /\d/.test(value);
}

function keyOf(match: RegExpExecArray): string {
  return /^([\w-]*)["']?\s*[:=]/.exec(match[0])?.[1] ?? "";
}

function detectSecrets(files: DiffFile[], messages: Messages): HeuristicFinding[] {
  const findings: HeuristicFinding[] = [];
  for (const file of files) {
    if (file.binary) {
      continue;
    }
    for (const line of addedLines(file)) {
      if (line.newLine === null) {
        continue;
      }
      const hit = findSecretPattern(line.text);
      if (hit === null) {
        continue;
      }
      findings.push({
        check: "secrets",
        severity: "critical",
        file: file.path,
        line: line.newLine,
        title: messages.secrets.title,
        why: messages.secrets.why(hit),
        suggestion: messages.secrets.suggestion,
      });
    }
  }
  return findings;
}

/** Nome do primeiro padrão de segredo que bate na linha, ou null. */
function findSecretPattern(text: string): string | null {
  if (PRIVATE_KEY_RULE.regex.test(text)) {
    return PRIVATE_KEY_RULE.name;
  }
  for (const rule of KNOWN_TOKEN_RULES) {
    if (rule.regex.test(text)) {
      return rule.name;
    }
  }
  for (const rule of KEY_VALUE_RULES) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = rule.regex.exec(text)) !== null) {
      const value = match[rule.valueGroup ?? 0] ?? "";
      const quote = match[1] ?? "";
      if (METADATA_KEY.test(keyOf(match))) {
        continue;
      }
      if (looksLikeLiteralValue(value, quote !== "")) {
        return rule.name;
      }
    }
  }
  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * Orquestração das verificações
 * ═══════════════════════════════════════════════════════════════════════════ */

const DETECTORS: Record<CheckId, (files: DiffFile[], messages: Messages) => HeuristicFinding[]> = {
  noTests: detectMissingTests,
  debugLeftovers: detectDebugLeftovers,
  todos: detectTodos,
  largeDiff: detectLargeDiff,
  secrets: detectSecrets,
};

/**
 * Roda as heurísticas ligadas sobre o diff. Determinística: mesmo diff e
 * mesma config produzem exatamente os mesmos achados.
 */
export function runHeuristics(diff: string, checks: Checks, language: Language = DEFAULT_LANGUAGE): HeuristicReport {
  const messages = MESSAGES[language];
  const files = parseDiff(diff);
  const results = CHECK_IDS.filter((id) => checks[id]).map((check) => ({
    check,
    findings: DETECTORS[check](files, messages),
  }));
  return { files, results, findings: results.flatMap((result) => result.findings) };
}

/** Resumo do tamanho do diff, para o prompt e para o comentário. */
export function diffStats(files: DiffFile[]): { files: number; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    for (const line of file.lines) {
      if (line.type === "add") {
        additions += 1;
      } else if (line.type === "del") {
        deletions += 1;
      }
    }
  }
  return { files: files.length, additions, deletions };
}
