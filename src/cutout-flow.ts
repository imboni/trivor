export async function copyPngToClipboard(bytes: Uint8Array | Promise<Uint8Array>): Promise<void> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("clipboard_unavailable");
  }
  // Begin the write within the user gesture even when WebGL readback is still pending.
  const blob = Promise.resolve(bytes).then((data) => new Blob([new Uint8Array(data)], { type: "image/png" }));
  void blob.catch(() => {}); // Some webviews reject the write before consuming the blob.
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export function pngObjectUrl(bytes: Uint8Array): string {
  const copy = new Uint8Array(bytes);
  const blob = new Blob([copy], { type: "image/png" });
  return URL.createObjectURL(blob);
}

export function revokePngObjectUrl(url: string | null): void {
  if (url) URL.revokeObjectURL(url);
}
