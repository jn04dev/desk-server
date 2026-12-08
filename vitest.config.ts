import path from "node:path";
import { defineConfig } from "vitest/config";

const rootDir = import.meta.dirname;

export default defineConfig({
  resolve: {
    alias: {
      "@desk-v2/schema": path.resolve(rootDir, "packages/schema/src/index.ts"),
      "@desk-v2/server": path.resolve(rootDir, "packages/server/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 15000,
  },
});
