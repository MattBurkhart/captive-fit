import { defineConfig } from "vitest/config";

// The main suite (npx vitest run): every test under tests/, in Node. The built-site tests have their own settings
// (vitest.site.config.ts).
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
