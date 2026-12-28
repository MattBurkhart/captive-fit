import { defineConfig } from "vitest/config";

// The built-site tests: the real server on dist/web outside a local environment, driven by
// the project-installed headless Chromium shell (PLAYWRIGHT_BROWSERS_PATH=0: under node_modules, never an
// application bundle). They need `npm run build` first, so they are not part of `npx vitest run`: CI runs them after
// its build step (`npm run test:site`).
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests-site/**/*.test.ts"],
    env: { PLAYWRIGHT_BROWSERS_PATH: "0" },
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 120_000,
  },
});
