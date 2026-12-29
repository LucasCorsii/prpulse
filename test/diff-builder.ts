export interface FileSpec {
  path: string;
  added?: string[];
  deleted?: string[];
  context?: string[];
  isNew?: boolean;
  isDeleted?: boolean;
  binary?: boolean;
}

/**
 * Monta um diff unificado no formato do GitHub, com cabeçalho e contadores
 * de hunk corretos. Contexto vem antes das remoções, que vêm antes das
 * adições — então a primeira linha adicionada de um arquivo com N linhas de
 * contexto está na linha N + 1 do lado novo.
 */
export function makeDiff(specs: FileSpec[]): string {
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

/** Arquivo de código com uma linha de contexto e as adições dadas. */
export function code(path: string, added: string[]): FileSpec {
  return { path, added, context: ["export {};"] };
}

/** Diff com N arquivos pequenos, para testes de tamanho/truncamento. */
export function manyFiles(count: number, linesPerFile = 2): string {
  return makeDiff(
    Array.from({ length: count }, (_, index) => ({
      path: `src/f${index}.ts`,
      context: ["// cabeçalho"],
      added: Array.from({ length: linesPerFile }, (_, line) => `export const v${index}_${line} = ${line};`),
    })),
  );
}
