import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 30_000,
    isolate: true,
    // Force RTK off in tests for determinism — we only test the fallback path.
    env: { RTK_DISABLED: "1", LOG_LEVEL: "silent" },
  },
});
