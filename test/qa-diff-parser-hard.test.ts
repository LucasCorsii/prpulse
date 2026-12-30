import { describe, expect, it } from "vitest";
import { diffHeaderPath, parseDiff, runHeuristics } from "../src/heuristics.js";
import type { Checks } from "../src/config.js";

/**
 * QA adversarial — parser de diff unificado. O diff vem de fora (GitHub),
 * pode ser malformado ou conter conteúdo que FINGE ser estrutura. O parser
 * precisa sobreviver sem crashar e sem inventar arquivos/linhas.
 */

const ALL_ON: Checks = { noTests: true, debugLeftovers: true, todos: true, largeDiff: true, secrets: true };

describe("QA parser — conteúdo que finge ser estrutura", () => {
  it("linha ADICIONADA começando com `diff --git ` é conteúdo, não novo arquivo", () => {
    const diff = [
      "diff --git a/src/real.ts b/src/real.ts",
      "--- a/src/real.ts",
      "+++ b/src/real.ts",
      "@@ -1,1 +1,2 @@",
      " const a = 1;",
      "+diff --git a/falso.ts b/falso.ts",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files.length).toBe(1);
    expect(files[0]?.path).toBe("src/real.ts");
    expect(files[0]?.lines.some((line) => line.type === "add" && line.text.startsWith("diff --git"))).toBe(true);
  });

  it("linha DELETADA `--- x` dentro do hunk é conteúdo, não metadado", () => {
    const diff = [
      "diff --git a/src/x.ts b/src/x.ts",
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1,2 +1,2 @@",
      " antes",
      "--- linha que era conteúdo de dois traços",
      "+depois",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files.length).toBe(1);
    const deletadas = files[0]?.lines.filter((line) => line.type === "del") ?? [];
    expect(deletadas.length).toBe(1);
    expect(deletadas[0]?.text).toBe("-- linha que era conteúdo de dois traços");
    // O contador do lado novo não pode ter sido desviado.
    const adicionada = files[0]?.lines.find((line) => line.type === "add");
    expect(adicionada?.newLine).toBe(2);
  });

  it("hunk com contagens erradas (declara 1, tem 3) não perde linhas nem desalinha números", () => {
    const diff = [
      "diff --git a/src/x.ts b/src/x.ts",
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1,1 +1,1 @@",
      " a",
      "+b",
      "+c",
    ].join("\n");
    const files = parseDiff(diff);
    const adds = files[0]?.lines.filter((line) => line.type === "add") ?? [];
    expect(adds.map((line) => line.newLine)).toEqual([2, 3]);
  });

  it("hunk sem contagens (`@@ -1 +1 @@`) é aceito", () => {
    const diff = [
      "diff --git a/src/x.ts b/src/x.ts",
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1 +1 @@",
      "+novo",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files[0]?.lines[0]?.type).toBe("add");
    expect(files[0]?.lines[0]?.newLine).toBe(1);
  });

  it("ruído de patch binário (`GIT binary patch` + dados) não vira conteúdo", () => {
    const diff = [
      "diff --git a/logo.png b/logo.png",
      "index 1111111..2222222 100644",
      "Binary files a/logo.png and b/logo.png differ",
      "GIT binary patch",
      "literal 1234",
      "zcme31Z)5#c001234567890abcdefghij",
      "zabc+def-ghi",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files.length).toBe(1);
    expect(files[0]?.binary).toBe(true);
    expect(files[0]?.lines).toEqual([]);
    // Nenhuma heurística de texto pode disparar sobre o arquivo binário.
    const report = runHeuristics(diff, ALL_ON);
    expect(report.findings.filter((finding) => finding.file === "logo.png")).toEqual([]);
  });

  it("diff sem nenhum `diff --git` (só prefixo) não crasha e não inventa arquivo", () => {
    expect(parseDiff("isso não é um diff\n@@ -1,1 +1,1 @@\n+x\n")).toEqual([]);
  });

  it("dois arquivos: o segundo sem ---/+++ usa o caminho do cabeçalho", () => {
    const diff = [
      "diff --git a/src/um.ts b/src/um.ts",
      "--- a/src/um.ts",
      "+++ b/src/um.ts",
      "@@ -1,1 +1,2 @@",
      " a",
      "+b",
      "diff --git a/src/mode-only.ts b/src/mode-only.ts",
      "old mode 100644",
      "new mode 100755",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files.length).toBe(2);
    expect(files[1]?.path).toBe("src/mode-only.ts");
    expect(files[1]?.lines).toEqual([]);
  });

  it("`\\ No newline at end of file` depois de linha adicionada não anda o contador", () => {
    const diff = [
      "diff --git a/src/x.ts b/src/x.ts",
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1,1 +1,3 @@",
      " a",
      "+b",
      "\\ No newline at end of file",
      "+c",
    ].join("\n");
    const files = parseDiff(diff);
    const adds = files[0]?.lines.filter((line) => line.type === "add") ?? [];
    expect(adds.map((line) => [line.text, line.newLine])).toEqual([["b", 2], ["c", 3]]);
  });

  it("arquivo renomeado com espaços e aspas no nome é parseado nos dois caminhos", () => {
    const diff = [
      'diff --git a/src/arquivo antigo.ts b/src/novo nome.ts',
      'rename from src/arquivo antigo.ts',
      'rename to src/novo nome.ts',
      "--- a/src/arquivo antigo.ts",
      '+++ b/src/novo nome.ts',
      "@@ -1,1 +1,2 @@",
      " a",
      "+b",
    ].join("\n");
    const files = parseDiff(diff);
    expect(files.length).toBe(1);
    expect(files[0]?.status).toBe("renamed");
    expect(files[0]?.oldPath).toBe("src/arquivo antigo.ts");
    expect(files[0]?.path).toBe("src/novo nome.ts");
  });

  it("caminho com ` b/` no nome: divisão exata vence (não corta no meio)", () => {
    // arquivo chamado `dir b/x.ts` — o cabeçalho cru é ambíguo.
    expect(diffHeaderPath("a/dir b/x.ts b/dir b/x.ts")).toBe("dir b/x.ts");
  });

  it("heurísticas rodam sobre diff malformado (hunk órfão) sem crashar", () => {
    const diff = "@@ -1,1 +1,1 @@\n+console.log(x)\n";
    const report = runHeuristics(diff, ALL_ON);
    // Hunk sem arquivo: ou ignora, ou atribui a arquivo vazio — mas não crasha
    // nem atribui a um arquivo que não existe no diff.
    expect(report.files.length).toBe(0);
    expect(report.findings).toEqual([]);
  });
});
