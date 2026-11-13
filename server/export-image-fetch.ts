// The deadline covers response headers AND the response body. A server can
// return headers immediately and then stall forever while sending the image.
export async function fetchExportImageBuffer(url: string, timeoutMs = 5000): Promise<Buffer | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Export image deadline exceeded"));
    }, timeoutMs);
  });
  try {
    const read = async () => {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) return null;
      return Buffer.from(await response.arrayBuffer());
    };
    return await Promise.race([read(), deadline]);
  } finally {
    clearTimeout(timer!);
  }
}
