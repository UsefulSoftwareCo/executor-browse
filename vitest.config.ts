import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["browser/shell/test/**/*.test.ts", "browser/shell-protocol/test/**/*.test.ts", "browser/shell-sdk/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    teardownTimeout: 30_000,
    allowOnly: false,
    passWithNoTests: false,
  },
});
