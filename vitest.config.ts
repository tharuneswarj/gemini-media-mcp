import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "cloud/test/**/*.test.ts"],
    environment: "node",
  },
});
