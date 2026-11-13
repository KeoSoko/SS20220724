import test from "node:test";
import assert from "node:assert/strict";
import { azureValidationEnvironment, azureLogRedactor } from "./azure-validation-config.mjs";

test("reproduces old real-mode gate rejecting existing connection-only configuration", () => {
  const source = { AZURE_STORAGE_CONNECTION_STRING: "synthetic-connection-only" };
  const oldGate = (mode, name) => mode === "real" && !/^[a-z0-9]{3,24}$/.test(name || "");
  assert.equal(oldGate("real"), true);
  assert.deepEqual(azureValidationEnvironment("real", source), source);
});
test("connection string outranks differing aliases and unrelated credentials are excluded", () => {
  assert.deepEqual(azureValidationEnvironment("real", {
    AZURE_STORAGE_CONNECTION_STRING: "synthetic-connection",
    SLIPSSTOR1_STORAGE_ACCOUNT_NAME: "syntheticpreferred",
    SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "synthetic-key",
    AZURE_STORAGE_ACCOUNT_NAME: "syntheticalternate",
    AZURE_STORAGE_ACCOUNT_KEY: "alternate-key",
    PAYSTACK_SECRET_KEY: "must-not-forward",
    NEON_DATABASE_URL: "must-not-forward",
  }), { AZURE_STORAGE_CONNECTION_STRING: "synthetic-connection" });
});
test("preferred aliases retain application precedence", () => {
  assert.deepEqual(azureValidationEnvironment("real", {
    SLIPSSTOR1_STORAGE_ACCOUNT_NAME: "syntheticpreferred",
    SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "synthetic-preferred-key",
    AZURE_STORAGE_ACCOUNT_NAME: "syntheticalternate",
    AZURE_STORAGE_ACCOUNT_KEY: "synthetic-alternate-key",
  }), {
    SLIPSSTOR1_STORAGE_ACCOUNT_NAME: "syntheticpreferred",
    SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "synthetic-preferred-key",
  });
});
test("generic aliases work without preferred aliases", () => {
  assert.deepEqual(azureValidationEnvironment("real", {
    AZURE_STORAGE_ACCOUNT_NAME: "syntheticalternate", AZURE_STORAGE_ACCOUNT_KEY: "synthetic-key",
  }), { SLIPSSTOR1_STORAGE_ACCOUNT_NAME: "syntheticalternate", SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "synthetic-key" });
});
test("explicit legacy name remains a fallback, never overrides configured name", () => {
  assert.equal(azureValidationEnvironment("real", { AZURE_STORAGE_ACCOUNT_KEY: "synthetic-key" }, "confirmed").SLIPSSTOR1_STORAGE_ACCOUNT_NAME, "confirmed");
  assert.equal(azureValidationEnvironment("real", { AZURE_STORAGE_ACCOUNT_NAME: "configured", AZURE_STORAGE_ACCOUNT_KEY: "synthetic-key" }, "confirmed").SLIPSSTOR1_STORAGE_ACCOUNT_NAME, "configured");
});
test("incomplete configuration fails without inventing an identity", () => {
  for (const source of [{}, { SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "synthetic-key" }, { AZURE_STORAGE_ACCOUNT_NAME: "synthetic" }]) {
    assert.throws(() => azureValidationEnvironment("real", source), /unavailable/);
  }
});
test("local mode never inherits real Azure or payment configuration", () => {
  assert.deepEqual(azureValidationEnvironment("local", { AZURE_STORAGE_CONNECTION_STRING: "must-not-forward" }), {
    SLIPSSTOR1_STORAGE_ACCOUNT_NAME: "stabilityfixture", SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "Zml4dHVyZS1vbmx5",
  });
  assert.throws(() => azureValidationEnvironment("implicit", {}));
});
test("logs redact connection strings, extracted identities, keys and signed URLs", () => {
  const source = { AZURE_STORAGE_CONNECTION_STRING: "AccountName=syntheticaccount;AccountKey=synthetickey==;BlobEndpoint=https://synthetic.invalid", SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "syntheticalias" };
  const redact = azureLogRedactor(source);
  const output = redact(`${source.AZURE_STORAGE_CONNECTION_STRING} syntheticaccount synthetickey== syntheticalias https://host.invalid/blob?sig=syntheticsignature`);
  for (const forbidden of [source.AZURE_STORAGE_CONNECTION_STRING, "syntheticaccount", "synthetickey", "syntheticalias", "syntheticsignature", "https://"]) assert.equal(output.includes(forbidden), false);
  assert.equal(redact("Upload completed: 201"), "Upload completed: 201");
});
