import { describe, expect, it } from "vitest";
import {
  diffStats,
  isLockfile,
  isSourceFile,
  isTestFile,
  parseDiff,
  runHeuristics,
} from "../src/heuristics.js";
import { defaultRepoConfig } from "../src/config.js";

/* ── Construtores de diff sintético ─────────────────────────────────────── */

interface FileSpec {
  path: string;
  added?: string[];
  deleted?: string[];
  context?: string[];
  isNew?: boolean;
  isDeleted?: boolean;
  binary?: boolean;
}

/** Monta um diff unificado no formato do GitHub, com contadores de hunk corretos. */
function makeDiff(specs: FileSpec[]): string {
  return (
    specs
      .map((spec) => {
        const a = spec.isNew ? "/dev/null" : `a/${spec.path}`;
        const b = spec.isDeleted ? "/dev/null" : `b/${spec.path}`;
        const out = [`diff --git a/${spec.path} b/${spec.path}`];
        if (spec.isNew) {
          out.push("new file mode 100644", "index 0000000..1111111");
        } else if (spec.isDeleted) {
          out.push("deleted file mode 100644", "index 1111111..0000000");
        } else {
          out.push("index 1111111..2222222 100644");
        }
        out.push(`--- ${a}`, `+++ ${b}`);
        if (spec.binary) {
          out.push(`Binary files ${a} and ${b} differ`);
          return out.join("\n");
        }
        const context = spec.context ?? [];
        const deleted = spec.deleted ?? [];
        const added = spec.added ?? [];
        const oldCount = context.length + deleted.length;
        const newCount = context.length + added.length;
        if (oldCount === 0 && newCount === 0) {
          return out.join("\n");
        }
        out.push(`@@ -${spec.isNew ? 0 : 1},${oldCount} +${spec.isDeleted ? 0 : 1},${newCount} @@`);
        for (const line of context) {
          out.push(` ${line}`);
        }
        for (const line of deleted) {
          out.push(`-${line}`);
        }
        for (const line of added) {
          out.push(`+${line}`);
        }
        return out.join("\n");
      })
      .join("\n") + "\n"
  );
}

const code = (path: string, added: string[]): FileSpec => ({ path, added, context: ["export {};"] });

const all = defaultRepoConfig().checks;
const only = (id: keyof typeof all) => ({ ...all, ...Object.fromEntries(Object.keys(all).map((k) => [k, k === id])) });

describe("parseDiff", () => {
  it("devolve vazio para diff vazio", () => {
    expect(parseDiff("")).toEqual([]);
  });

  it("parseia arquivos, status e linhas com números dos dois lados", () => {
    const diff = makeDiff([
      { path: "src/a.ts", context: ["one", "two"], deleted: ["old"], added: ["new one", "new two"] },
    ]);

    const [file] = parseDiff(diff);

    expect(file?.path).toBe("src/a.ts");
    expect(file?.status).toBe("modified");
    expect(file?.binary).toBe(false);
    expect(file?.lines).toEqual([
      { type: "ctx", text: "one", oldLine: 1, newLine: 1 },
      { type: "ctx", text: "two", oldLine: 2, newLine: 2 },
      { type: "del", text: "old", oldLine: 3, newLine: null },
      { type: "add", text: "new one", oldLine: null, newLine: 3 },
      { type: "add", text: "new two", oldLine: null, newLine: 4 },
    ]);
  });

  it("marca arquivo novo e deletado pelo caminho certo", () => {
    const files = parseDiff(
      makeDiff([
        { path: "src/new.ts", isNew: true, added: ["a"] },
        { path: "src/gone.ts", isDeleted: true, deleted: ["b"] },
      ]),
    );

    expect(files.map((file) => [file.path, file.status])).toEqual([
      ["src/new.ts", "added"],
      ["src/gone.ts", "deleted"],
    ]);
    expect(files[0]?.lines[0]).toEqual({ type: "add", text: "a", oldLine: null, newLine: 1 });
    expect(files[1]?.lines[0]).toEqual({ type: "del", text: "b", oldLine: 1, newLine: null });
  });

  it("reconhece rename e arquivo binário", () => {
    const diff = [
      "diff --git a/old name.ts b/new name.ts",
      "similarity index 90%",
      "rename from old name.ts",
      "rename to new name.ts",
      "index 1111111..2222222 100644",
      "--- a/old name.ts",
      "+++ b/new name.ts",
      "@@ -1,2 +1,2 @@",
      " keep",
      "-x",
      "+y",
      "diff --git a/logo.png b/logo.png",
      "index 1111111..2222222 100644",
      "Binary files a/logo.png and b/logo.png differ",
      "",
    ].join("\n");

    const files = parseDiff(diff);

    expect(files).toHaveLength(2);
    expect(files[0]).toMatchObject({ path: "new name.ts", oldPath: "old name.ts", status: "renamed" });
    expect(files[1]).toMatchObject({ path: "logo.png", binary: true, lines: [] });
  });

  it("usa o cabeçalho como caminho quando não há ---/+++ (só troca de modo)", () => {
    const diff = ["diff --git a/scripts/deploy.sh b/scripts/deploy.sh", "old mode 100644", "new mode 100755", ""].join(
      "\n",
    );

    expect(parseDiff(diff)).toMatchObject([{ path: "scripts/deploy.sh", status: "modified", lines: [] }]);
  });

  it("linha removida que começa com -- é conteúdo, não cabeçalho", () => {
    const diff = makeDiff([{ path: "schema.sql", deleted: ["-- comentario antigo"], added: ["-- novo"] }]);

    const [file] = parseDiff(diff);

    expect(file?.oldPath).toBe("schema.sql");
    expect(file?.lines.map((line) => line.type)).toEqual(["del", "add"]);
  });

  it("ignora `\\ No newline at end of file`, aceita CRLF e fim sem newline", () => {
    const diff = [
      "diff --git a/x.ts b/x.ts\r",
      "index 1111111..2222222 100644\r",
      "--- a/x.ts\r",
      "+++ b/x.ts\r",
      "@@ -1 +1 @@\r",
      "+const a = 1;\r",
      "\\ No newline at end of file",
    ].join("\n");

    const [file] = parseDiff(diff);

    expect(file?.lines).toEqual([{ type: "add", text: "const a = 1;", oldLine: null, newLine: 1 }]);
  });

  it("linha vazia dentro do hunk conta como contexto com texto vazio", () => {
    const diff = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,3 +1,3 @@",
      " a",
      "",
      "+b",
      " c",
    ].join("\n");

    const [file] = parseDiff(diff);

    expect(file?.lines[1]).toEqual({ type: "ctx", text: "", oldLine: 2, newLine: 2 });
    expect(file?.lines[2]).toMatchObject({ type: "add", newLine: 3 });
    expect(file?.lines[3]).toMatchObject({ type: "ctx", newLine: 4 });
  });

  it("mantém o número de linha por arquivo em hunks que começam longe do 1", () => {
    const diff = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -120,2 +118,3 @@ function foo(",
      " const a = 1;",
      "+console.log(a);",
      " const b = 2;",
    ].join("\n");

    const [file] = parseDiff(diff);

    expect(file?.lines[1]).toMatchObject({ type: "add", newLine: 119 });
  });
});

describe("classificação de arquivos", () => {
  it.each([
    ["src/__tests__/a.ts", true],
    ["test/a.py", true],
    ["tests/a.go", true],
    ["src/a.test.ts", true],
    ["src/a.spec.tsx", true],
    ["e2e/login.spec.ts", true],
    ["cypress/e2e/a.cy.js", true],
    ["app/test_unit.py", true],
    ["app/foo_test.go", true],
    ["app/conftest.py", true],
    ["src/UserServiceTest.java", true],
    ["src/InvoiceTests.cs", true],
    ["src/a.ts", false],
    ["src/containers/latest/a.ts", false],
    ["src/test-panel/a.tsx", false],
    ["docs/testing.md", false],
  ])("isTestFile(%s) → %s", (path, expected) => {
    expect(isTestFile(path)).toBe(expected);
  });

  it.each([
    ["src/a.ts", true],
    ["src/a.py", true],
    ["src/a.test.ts", false],
    ["README.md", false],
    ["package.json", false],
    ["dist/a.js", false],
    ["node_modules/x/index.js", false],
    ["fixtures/a.py", false],
    [".github/workflows/ci.yml", false],
  ])("isSourceFile(%s) → %s", (path, expected) => {
    expect(isSourceFile(path)).toBe(expected);
  });

  it.each([
    ["package-lock.json", true],
    ["yarn.lock", true],
    ["pnpm-lock.yaml", true],
    ["Cargo.lock", true],
    ["go.sum", true],
    ["src/lock.ts", false],
  ])("isLockfile(%s) → %s", (path, expected) => {
    expect(isLockfile(path)).toBe(expected);
  });
});

describe("runHeuristics — heurística de testes ausentes", () => {
  it("positivo: código novo sem arquivo de teste", () => {
    const { findings, results } = runHeuristics(makeDiff([code("src/a.ts", ["export const a = 1;"])]), only("noTests"));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      check: "noTests",
      severity: "warning",
      file: null,
      line: null,
      title: "Código novo sem teste no diff",
    });
    expect(findings[0]?.why).toContain("1 arquivo de código");
    expect(results).toEqual([{ check: "noTests", findings }]);
  });

  it("negativo: tem arquivo de teste no diff", () => {
    const diff = makeDiff([code("src/a.ts", ["export const a = 1;"]), code("src/a.test.ts", ["it('a')"])]);

    expect(runHeuristics(diff, only("noTests")).findings).toEqual([]);
  });

  it("negativo: só docs, config e lockfile mudaram", () => {
    const diff = makeDiff([
      code("README.md", ["# oi"]),
      code("package.json", ['  "x": "1"']),
      code("package-lock.json", ['  "y": "2"']),
    ]);

    expect(runHeuristics(diff, only("noTests")).findings).toEqual([]);
  });

  it("negativo: arquivo de código só perdeu linhas", () => {
    const diff = makeDiff([{ path: "src/a.ts", deleted: ["export const gone = 1;"], context: ["x"] }]);

    expect(runHeuristics(diff, only("noTests")).findings).toEqual([]);
  });

  it("negativo: arquivo de teste alterado mesmo sem ganhar linhas", () => {
    const diff = makeDiff([code("src/a.ts", ["export const a = 1;"]), { path: "src/a.test.ts", deleted: ["it('x')"] }]);

    expect(runHeuristics(diff, only("noTests")).findings).toEqual([]);
  });
});

describe("runHeuristics — heurística de debug", () => {
  it("positivo: console.log, debugger e print adicionados, com arquivo e linha", () => {
    const diff = makeDiff([
      code("src/a.ts", ["console.log('a');", "const x = 1;", "debugger;"]),
      code("scripts/b.py", ["print('b')"]),
    ]);

    const { findings } = runHeuristics(diff, only("debugLeftovers"));

    expect(findings.map((finding) => [finding.file, finding.line, finding.title, finding.severity])).toEqual([
      ["src/a.ts", 2, "console.log deixado no código", "warning"],
      ["src/a.ts", 4, "debugger deixado no código", "warning"],
      ["scripts/b.py", 2, "print deixado no código", "warning"],
    ]);
    expect(findings[0]?.why).toContain("`console.log('a');`");
    expect(findings[0]?.suggestion).toContain("Remova");
  });

  it.each([
    ["console.log em comentário", ["// console.log('a')"]],
    ["console.log em docblock", [" * console.log('a')"]],
    ["debugger em comentário de shell", ["# debugger"]],
    ["window.print com ponto antes", ["window.print()"]],
    ["fmt.Print do Go", ['fmt.Print("x")']],
    ["sprint com letra antes", ["sprint(x)"]],
    ["definição de print", ["def print(x):"]],
    ["linha de markdown", ["console.log('a')"]],
  ])("negativo: %s", (_label, added) => {
    const path = _label === "linha de markdown" ? "docs/a.md" : "src/a.ts";

    expect(runHeuristics(makeDiff([code(path, added)]), only("debugLeftovers")).findings).toEqual([]);
  });

  it("negativo: console.log removido (linha deletada) não conta", () => {
    const diff = makeDiff([{ path: "src/a.ts", deleted: ["console.log('a');"], context: ["x"] }]);

    expect(runHeuristics(diff, only("debugLeftovers")).findings).toEqual([]);
  });

  it("negativo: console.error e console.warn não contam", () => {
    const diff = makeDiff([code("src/a.ts", ["console.error(e);", "console.warn('w');"])]);

    expect(runHeuristics(diff, only("debugLeftovers")).findings).toEqual([]);
  });

  it("trecho da linha é cortado a 100 caracteres", () => {
    const { findings } = runHeuristics(makeDiff([code("src/a.ts", [`console.log("${"x".repeat(200)}");`])]), only("debugLeftovers"));

    expect(findings[0]?.why.length).toBeLessThan(130);
    expect(findings[0]?.why).toContain("...");
  });
});

describe("runHeuristics — heurística de TODO/FIXME", () => {
  it("positivo: TODO e FIXME adicionados", () => {
    const diff = makeDiff([code("src/a.ts", ["// TODO: tratar erro", "const a = 1;", "// FIXME(joao): vazando"])]);

    const { findings } = runHeuristics(diff, only("todos"));

    expect(findings.map((finding) => [finding.line, finding.title, finding.severity])).toEqual([
      [2, "TODO adicionado", "info"],
      [4, "FIXME adicionado", "info"],
    ]);
    expect(findings[0]?.why).toContain("// TODO: tratar erro");
  });

  it.each([
    ["estado `todos`", ["const [todos, setTodos] = useState([]);"]],
    ["componente TodoList", ["export function TodoList() {}"]],
    ["arquivo todo.ts", ["export const a = 1;"], "src/todo.ts"],
    ["TODO minúsculo", ["// todo: depois"]],
  ])("negativo: %s", (_label, added, path = "src/a.ts") => {
    expect(runHeuristics(makeDiff([code(path, added)]), only("todos")).findings).toEqual([]);
  });

  it("negativo: TODO removido não conta", () => {
    const diff = makeDiff([{ path: "src/a.ts", deleted: ["// TODO: old"], context: ["x"] }]);

    expect(runHeuristics(diff, only("todos")).findings).toEqual([]);
  });
});

describe("runHeuristics — heurística de diff grande", () => {
  it("positivo: mais de 10 arquivos", () => {
    const diff = makeDiff(Array.from({ length: 11 }, (_, index) => code(`src/f${index}.ts`, ["export {};"])));

    const { findings } = runHeuristics(diff, only("largeDiff"));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      check: "largeDiff",
      severity: "warning",
      file: null,
      title: "Diff difícil de revisar",
    });
    expect(findings[0]?.why).toContain("11 arquivos e 11 linhas");
  });

  it("positivo: mais de 400 linhas alteradas num arquivo só", () => {
    const diff = makeDiff([code("src/big.ts", Array.from({ length: 401 }, (_, index) => `const v${index} = ${index};`))]);

    expect(runHeuristics(diff, only("largeDiff")).findings).toHaveLength(1);
  });

  it("negativo: exatamente 10 arquivos e 400 linhas", () => {
    const diff = makeDiff(Array.from({ length: 10 }, (_, index) => code(`src/f${index}.ts`, Array.from({ length: 40 }, (_, i) => `const v${i} = ${index};`))));

    expect(runHeuristics(diff, only("largeDiff")).findings).toEqual([]);
  });

  it("negativo: lockfile não conta para arquivos nem para linhas", () => {
    const diff = makeDiff([
      code("src/a.ts", ["export {};"]),
      code("package-lock.json", Array.from({ length: 1000 }, (_, index) => `  "k${index}": ${index},`)),
    ]);

    expect(runHeuristics(diff, only("largeDiff")).findings).toEqual([]);
  });

  it("adições e remoções somam para a contagem de linhas", () => {
    const diff = makeDiff([
      { path: "src/a.ts", deleted: Array.from({ length: 200 }, (_, index) => `old ${index}`), context: ["x"] },
      code("src/b.ts", Array.from({ length: 201 }, (_, index) => `new ${index}`)),
    ]);

    expect(runHeuristics(diff, only("largeDiff")).findings).toHaveLength(1);
  });
});

describe("runHeuristics — heurística de segredos", () => {
  it.each([
    ["api_key com aspas", `const api_key = "sk-live-abcdef123456";`, "api_key="],
    ["API_KEY sem aspas (estilo .env)", "API_KEY=abcdef123456789", "api_key="],
    ["apiKey camelCase", `apiKey: "abcdef123456"`, "api_key="],
    ["password com aspas", `password = "hunter2-secret"`, "password="],
    ["password em YAML sem aspas", "  password: admin12345", "password="],
    ["DB_PASSWORD em .env", "DB_PASSWORD=corr3ct-horse", "password="],
    ["client_secret", `client_secret: "abc123def456"`, "secret="],
    ["chave privada", "-----BEGIN RSA PRIVATE KEY-----", "BEGIN PRIVATE KEY"],
    ["chave privada EC", "-----BEGIN EC PRIVATE KEY-----", "BEGIN PRIVATE KEY"],
    ["token GitHub", "token = ghp_abcdefghijklmnopqrstuvwxyz0123456789", "GitHub token (ghp_)"],
    ["chave OpenAI", `key: "sk-abcdefghijklmnopqrstuvwxyz0123456789"`, "OpenAI-style key (sk-)"],
    ["chave AWS", "aws: AKIAIOSFODNN7EXAMPLE", "AWS access key (AKIA)"],
    ["URL com credenciais", "DATABASE_URL=postgres://admin:s3cr3t@db.example.com/app", "URL com credenciais"],
  ])("positivo: %s", (_label, added, pattern) => {
    const { findings } = runHeuristics(makeDiff([code("config/settings.py", [added])]), only("secrets"));

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      check: "secrets",
      severity: "critical",
      file: "config/settings.py",
      line: 2,
      title: "Possível segredo exposto",
    });
    expect(findings[0]?.why).toContain(pattern);
    // O valor nunca aparece no achado (o comentário é público).
    expect(JSON.stringify(findings[0])).not.toMatch(/hunter2|corr3ct|s3cr3t|admin12345|sk-live|abcdef123456/);
  });

  it.each([
    ["tipo anotado", "password: string"],
    ["valor de tipo", "api_key: str"],
    ["vindo do ambiente", "api_key = process.env.OPENAI_API_KEY"],
    ["vindo do os.environ", 'password = os.environ["DB_PASSWORD"]'],
    ["template", "password: ${DB_PASSWORD}"],
    ["placeholder your_", "# api_key=YOUR_API_KEY"],
    ["placeholder em aspas", 'password: "<your-password>"'],
    ["valor de teste", 'password: "test"'],
    ["chave de metadado", 'api_key_name = "openai"'],
    ["nome de segredo", 'secret_name = "payment-gateway"'],
    ["caminho de segredo", "secret_path: /run/secrets/db"],
    ["vazio", "password = ''"],
    ["variável, não literal", "const secret = generateSecret()"],
    ["shorthand de objeto", "password: password"],
    ["valor false", "password = false"],
    ["objeto vazio", "api_keys = {}"],
    ["linha deletada", "-"],
  ])("negativo: %s", (label, added) => {
    const spec = label === "linha deletada"
      ? { path: "src/a.ts", deleted: ['password = "hunter2-secret"'], context: ["x"] }
      : code("src/a.ts", [added]);

    expect(runHeuristics(makeDiff([spec]), only("secrets")).findings).toEqual([]);
  });

  it("negativo: segredo em arquivo binário não é analisado", () => {
    const diff = makeDiff([{ path: "dump.bin", binary: true, added: ["api_key=abcdef123456"] }]);

    expect(runHeuristics(diff, only("secrets")).findings).toEqual([]);
  });

  it("segredo vale também em docs e JSON de config", () => {
    const diff = makeDiff([
      code("README.md", ["password: hunter2-secret"]),
      code("config.json", ['  "api_key": "abcdef123456"']),
    ]);

    expect(runHeuristics(diff, only("secrets")).findings.map((finding) => finding.file)).toEqual([
      "README.md",
      "config.json",
    ]);
  });
});

describe("runHeuristics — orquestração", () => {
  it("devolve um resultado por verificação ligada, na ordem canônica", () => {
    const { results } = runHeuristics("", all);

    expect(results.map((result) => result.check)).toEqual([
      "noTests",
      "debugLeftovers",
      "todos",
      "largeDiff",
      "secrets",
    ]);
    expect(results.every((result) => result.findings.length === 0)).toBe(true);
  });

  it("verificação desligada não aparece nem contribui com achados", () => {
    const diff = makeDiff([code("src/a.ts", ["console.log(1);", "// TODO"])]);
    const checks = { ...all, debugLeftovers: false, todos: false };

    const { results, findings } = runHeuristics(diff, checks);

    expect(results.map((result) => result.check)).toEqual(["noTests", "largeDiff", "secrets"]);
    expect(findings.map((finding) => finding.check)).toEqual(["noTests"]);
  });

  it("findings é o achatamento dos resultados, na ordem", () => {
    const diff = makeDiff([code("src/a.ts", ["console.log(1);", "password = 'hunter2-secret'"])]);

    const { results, findings } = runHeuristics(diff, all);

    expect(findings).toEqual(results.flatMap((result) => result.findings));
    expect(findings.map((finding) => finding.check)).toEqual(["noTests", "debugLeftovers", "secrets"]);
  });

  it("texts em inglês quando language é en", () => {
    const { findings } = runHeuristics(makeDiff([code("src/a.ts", ["// TODO"])]), only("todos"), "en");

    expect(findings[0]?.title).toBe("TODO added");
    expect(findings[0]?.suggestion).toBe("Open an issue and reference its number here, or fix it before merging.");
  });

  it("é determinística", () => {
    const diff = makeDiff([code("src/a.ts", ["console.log(1);", "password = 'hunter2-secret'"])]);

    expect(runHeuristics(diff, all)).toEqual(runHeuristics(diff, all));
  });

  it("diff vazio não gera nenhum achado", () => {
    expect(runHeuristics("", all).findings).toEqual([]);
  });
});

describe("diffStats", () => {
  it("soma adições e remoções de todos os arquivos", () => {
    const files = parseDiff(makeDiff([code("src/a.ts", ["a", "b"]), { path: "src/b.ts", deleted: ["c"] }]));

    expect(diffStats(files)).toEqual({ files: 2, additions: 2, deletions: 1 });
  });
});
