// Validation-only: mirror AzureBlobStorage's precedence without exposing values.
export function azureValidationEnvironment(mode, source, confirmedName) {
  if (mode === "local") return {
    SLIPSSTOR1_STORAGE_ACCOUNT_NAME: "stabilityfixture",
    SLIPSSTOR1_STORAGE_ACCOUNT_KEY: "Zml4dHVyZS1vbmx5",
  };
  if (mode !== "real") throw new Error("Explicit storage mode required");
  if (source.AZURE_STORAGE_CONNECTION_STRING) return {
    AZURE_STORAGE_CONNECTION_STRING: source.AZURE_STORAGE_CONNECTION_STRING,
  };
  const name = source.SLIPSSTOR1_STORAGE_ACCOUNT_NAME || source.AZURE_STORAGE_ACCOUNT_NAME || confirmedName;
  const key = source.SLIPSSTOR1_STORAGE_ACCOUNT_KEY || source.AZURE_STORAGE_ACCOUNT_KEY;
  if (!name || !key) throw new Error("Existing Azure account configuration unavailable");
  return { SLIPSSTOR1_STORAGE_ACCOUNT_NAME: name, SLIPSSTOR1_STORAGE_ACCOUNT_KEY: key };
}

export function azureLogRedactor(source) {
  const values = Object.entries(source)
    .filter(([name, value]) => /AZURE|SLIPSSTOR/.test(name) && typeof value === "string" && value.length > 3)
    .map(([, value]) => value);
  for (const part of (source.AZURE_STORAGE_CONNECTION_STRING || "").split(";")) {
    const index = part.indexOf("=");
    if (/^(AccountName|AccountKey|SharedAccessSignature|BlobEndpoint)$/i.test(part.slice(0, index))) {
      const value = part.slice(index + 1);
      if (value.length > 3) values.push(value);
    }
  }
  values.sort((a, b) => b.length - a.length);
  return text => {
    for (const value of values) text = text.split(value).join("[REDACTED]");
    return text.replace(/https?:\/\/[^\s"'<>]+/gi, "[URL REDACTED]");
  };
}
