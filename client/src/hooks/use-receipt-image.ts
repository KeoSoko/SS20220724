import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Receipt } from "@shared/schema";
import { receiptImageMessages, type ReceiptImageLinkResult } from "@shared/receipt-image-access";
import { apiRequest } from "@/lib/queryClient";
import { ReceiptImageController } from "@/lib/receipt-image-controller";
import { readLocalReceiptImage } from "@/lib/local-receipt-image";

export function useReceiptImage(receiptId: number, receipt?: Receipt) {
  // Never hydrate a prior query's receipt during navigation.
  const current = receipt?.id === receiptId ? receipt : undefined;
  const embedded = current?.imageData || null;
  const blobName = current?.blobName || null;
  const storedUrl = current?.blobUrl || null;
  const localPath = !embedded && storedUrl?.startsWith("/uploads/receipts/") ? storedUrl : null;
  const canRefresh = !!blobName && !embedded && !localPath;
  // Stored SAS changes are NOT identity changes for a durable blob reference.
  const identity = JSON.stringify([receiptId, blobName, embedded, localPath || (blobName ? null : storedUrl)]);
  const controller = useMemo(() => new ReceiptImageController(
    localPath ? null : embedded || storedUrl,
    canRefresh,
    async () => {
      try {
        const response = await apiRequest("GET", `/api/receipts/${receiptId}/refresh-image-url`);
        const result = await response.json();
        if (result.status !== "available" || typeof result.imageUrl !== "string") {
          throw new Error("Invalid image refresh response");
        }
        return result as ReceiptImageLinkResult;
      } catch (error) {
        const status = (error as { responseData?: { status?: string } })?.responseData?.status;
        if (status && status in receiptImageMessages && status !== "load_failed") {
          return { status } as ReceiptImageLinkResult;
        }
        return { status: "temporarily_unavailable" };
      }
    },
  ), [identity]);
  const state = useSyncExternalStore(controller.subscribe, controller.snapshot);
  const [localResult, setLocalResult] = useState<{
    controller: ReceiptImageController;
    url: string | null;
    pdf: boolean;
  }>();
  useEffect(() => {
    controller.activate();
    let active = true;
    let objectUrl: string | undefined;
    if (localPath && !controller.state.url) {
      readLocalReceiptImage(receiptId).then(blob => {
        // An attachment can replace the image while the local request is pending.
        if (!active || controller.state.url) return;
        objectUrl = URL.createObjectURL(blob);
        setLocalResult({ controller, url: objectUrl, pdf: blob.type === "application/pdf" });
        controller.replace(objectUrl);
      }).catch(() => {
        if (active && !controller.state.url) setLocalResult({ controller, url: null, pdf: false });
      });
    } else if (!controller.state.url && canRefresh) {
      void controller.refresh(false);
    }
    return () => {
      active = false;
      controller.dispose();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [controller]);
  const resolvedLocal = localResult?.controller === controller ? localResult : undefined;
  const displayState = localPath && !state.url
    ? resolvedLocal
      ? { ...state, phase: "failed" as const, message: "Receipt image is unavailable" }
      : { ...state, phase: "loading" as const, message: null }
    : state;
  return {
    ...displayState,
    controller,
    canRefresh,
    isLocalPdf: !!resolvedLocal?.pdf && resolvedLocal.url === state.url,
    refresh: () => controller.refresh(true),
  };
}
