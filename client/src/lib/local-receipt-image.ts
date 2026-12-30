import { apiRequest } from "./queryClient";

// POST also keeps older service workers from placing this private image in Cache Storage.
export async function readLocalReceiptImage(id: number): Promise<Blob> {
  const response = await apiRequest("POST", `/api/receipts/${id}/local-image`);
  if (response.status !== 200) throw new Error("Receipt image is unavailable");
  return response.blob();
}
