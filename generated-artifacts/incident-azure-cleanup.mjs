// Exact-object cleanup for this run only. Never enumerate account/container data.
import { readFile, writeFile } from "node:fs/promises";
import { BlobServiceClient, StorageSharedKeyCredential } from "@azure/storage-blob";
import { azureValidationEnvironment } from "./incident-followup/validation/azure-validation-config.mjs";

const namespace = "stability-validation/48bc5a8d-5a99-45b3-88e0-737c6f7b72ce";
const evidencePath = new URL("./incident-followup/generated-artifacts/stability-validation-48bc5a8d-5a99-45b3-88e0-737c6f7b72ce-azure.jsonl", import.meta.url);
const uploads = (await readFile(evidencePath, "utf8")).trim().split("\n")
  .map(line => JSON.parse(line)).filter(row => row.operation === "upload");
if (uploads.length !== 3 || new Set(uploads.map(row => row.blob)).size !== 3
  || uploads.some(row => !row.blob.startsWith(namespace + "/exports/800010/")
    || !/^stability-validation\/[a-f0-9-]{36}\/exports\/800010\/[a-f0-9-]{36}-1\.(csv|pdf)$/.test(row.blob))) {
  throw new Error("Cleanup refused an unexpected object set");
}
const config = azureValidationEnvironment("real", process.env);
const service = config.AZURE_STORAGE_CONNECTION_STRING
  ? BlobServiceClient.fromConnectionString(config.AZURE_STORAGE_CONNECTION_STRING)
  : new BlobServiceClient(`https://${config.SLIPSSTOR1_STORAGE_ACCOUNT_NAME}.blob.core.windows.net`,
    new StorageSharedKeyCredential(config.SLIPSSTOR1_STORAGE_ACCOUNT_NAME, config.SLIPSSTOR1_STORAGE_ACCOUNT_KEY));
const container = service.getContainerClient("receipt-images");
const evidence = [];
for (const row of uploads) {
  const blob = container.getBlobClient(row.blob);
  const deleted = await blob.deleteIfExists();
  let absent = false;
  try { await blob.getProperties(); }
  catch (error) {
    if (error.statusCode !== 404) throw Object.assign(new Error("Cleanup verification failed"), { code: error.code });
    absent = true;
  }
  if (!absent) throw new Error("Test object still exists");
  evidence.push({ syntheticJob: row.blob.split("/").at(-1), deleteStatus: deleted._response?.status,
    succeeded: deleted.succeeded, subsequentPropertiesStatus: 404 });
}
await writeFile(new URL("./incident-final-azure-cleanup.json", import.meta.url), JSON.stringify(evidence, null, 2));
console.log(JSON.stringify({testObjectsDeleted: evidence.length, allConfirmedAbsent: true}));
