import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Config única: cobre src/ (serviço) e test/ (Vitest). O `npm run lint` é a
// fonte de verdade — nada de lint embutido em build ou teste.
export default defineConfig(
  {
    ignores: ["node_modules/**", "dist/**", "coverage/**"],
  },
  tseslint.configs.strict,
  {
    rules: {
      // Importações de tipo sempre com `import type` (combina com verbatimModuleSyntax).
      "@typescript-eslint/consistent-type-imports": "error",
      // Parâmetros/catches prefixados com `_` são intencionais.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      // O serviço loga em stdout/stderr; `console` é a ferramenta de log aqui.
      "no-console": "off",
      eqeqeq: ["error", "always"],
    },
  },
);
