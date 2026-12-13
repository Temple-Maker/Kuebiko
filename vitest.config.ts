import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(import.meta.dirname, ".") } },
  test: { env: { TRACEROOT_ENABLED:"false", PHOTON_MOCK:"1", PRIMITIVE_MOCK:"1" }, include: ["tests/**/*.test.ts"], environment: "node" },
});
