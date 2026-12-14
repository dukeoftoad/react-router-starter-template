import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Vercel CLI build output (created by `vercel deploy` locally):
    ".vercel/**",
    // Plain Node CLI scripts (CommonJS) and webOS packaging assets:
    "scripts/**",
    "webos/**",
    // Standalone zero-dependency LAN cache proxy (CommonJS CLI, not app code):
    "lan-cache/**",
  ]),
]);

export default eslintConfig;
