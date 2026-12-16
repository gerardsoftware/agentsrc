import cloudflare from "@cloudflare/oxlint-config/vite-plus";
import { defineConfig } from "vite-plus";

const IgnorePatterns = [
  // Installed skills must stay byte-identical to their source for lockfile verification.
  ".agents/skills",
  ".claude/skills",
  "**/dist",
  "**/build",
  "**/out",
  "**/release",
  "**/.turbo",
  "**/.cache",
  "**/coverage",
  "**/bun.lock",
  "**/_generated",
  "**/*.gen.*",
  "**/*.generated.*",
  "**/*.auto.*",
  "**/generated",
  "**/auto-generated",
  "**/codegen",
  "**/__generated__",
];

export default defineConfig({
  lint: {
    extends: [cloudflare],
    env: cloudflare.env,
    ignorePatterns: [...cloudflare.ignorePatterns, ...IgnorePatterns],
    options: { typeAware: true, typeCheck: true },
    rules: {
      // Keep the checks that have documented exceptions in the CLI and tests.
      "max-classes-per-file": "error",
      "no-await-in-loop": "error",
      "preserve-caught-error": "error",
      // Prefer named declarations, with helpers below their caller.
      "func-style": ["error", "declaration", { allowArrowFunctions: true }],
      "no-use-before-define": ["error", { classes: true, functions: false, variables: true }],
      // A `${VAR}` in a plain string is the CLI's own reference syntax.
      "no-template-curly-in-string": "off",
      // An adapter's find(scope, name) is not Array#find with a thisArg.
      "unicorn/no-array-method-this-argument": "off",
    },
  },
  fmt: {
    ignorePatterns: IgnorePatterns,
    printWidth: 100,
    proseWrap: "always",
    sortImports: { ignoreCase: true, newlinesBetween: true, order: "asc" },
    trailingComma: "es5",
  },
  staged: { "*": "vp check --fix" },
});
