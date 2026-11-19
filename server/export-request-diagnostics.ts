import type { Response } from "express";
import { diagnosticEvent, failureEvidence, incidentRequestDiagnostics } from "./incident-diagnostics";

// Retain the candidate's public entry points. In the complete app ingress has
// already established this same context; extracted-route fixtures reuse it too.
export const exportRequestDiagnostics = incidentRequestDiagnostics;
export const exportFailureEvidence = (error: unknown) => failureEvidence(error, true);

export function logExportDownloadFailure(_res: Response, stage: string, error: unknown) {
  const operation = stage === "storage_stream" ? "azure.export_stream"
    : stage === "storage_download" ? "azure.export_download"
    : stage === "export_csv" ? "export.csv" : stage === "export_pdf" ? "export.pdf"
    : stage === "export_tax" ? "export.tax" : "export.job_lookup";
  diagnosticEvent(operation, { phase: "error", error });
}
