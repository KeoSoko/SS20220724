import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  root: fileURLToPath(new URL("../", import.meta.url)),
  resolve: { alias: {
    "@shared": fileURLToPath(new URL("../shared", import.meta.url)),
    "@": fileURLToPath(new URL("../client/src", import.meta.url)),
  } },
  test: {
    environment: "node",
    include: [
      "server/signup-400-diagnostic.test.ts",
      "server/registration-integrity.test.ts",
      "server/paystack-checkout-route.test.ts",
      "client/src/hooks/use-auth.registration.contract.test.ts",
      "client/src/pages/auth-page.contract.test.ts",
      "client/src/lib/mobile-registration.test.ts",
    ],
  },
});
