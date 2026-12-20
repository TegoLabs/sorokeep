import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    env: { LOG_LEVEL: "fatal" },
    globalSetup: ["./tests/global-setup.ts"],
    include: ["tests/**/*.test.ts"],
    server: {
      deps: {
        inline: ["./scripts/generate-man.ts"],
      },
    },
    typecheck: {
      tsconfig: "./tsconfig.test.json",
    },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      thresholds: {
        lines: 65,
        functions: 85,
        branches: 75,
        statements: 65,
      },
    },
  },
});
