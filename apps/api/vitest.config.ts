import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Test files share one test database, so they run one at a time
    fileParallelism: false,
    // Generous: Docker on Windows and Mac is several times slower than CI's Linux
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
