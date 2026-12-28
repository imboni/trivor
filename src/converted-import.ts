import { invoke } from "@tauri-apps/api/core";

const CANCELLED = "MODEL_PREPARATION_CANCELLED";
const INVALID = "STATIC_IMPORT_INVALID";
const LIMIT = "STATIC_IMPORT_LIMIT";

function check(signal: AbortSignal): void {
  if (signal.aborted) throw new Error(CANCELLED);
}

function inWorker(format: string, bytes: ArrayBuffer, signal: AbortSignal): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./converted-import-worker.ts", import.meta.url), { type: "module" });
    const timeout = setTimeout(() => finish(LIMIT), 30_000);
    const abort = () => finish(CANCELLED);
    function finish(result: string | ArrayBuffer) {
      signal.removeEventListener("abort", abort);
      clearTimeout(timeout);
      worker.terminate();
      if (result instanceof ArrayBuffer) resolve(result);
      else reject(new Error(result));
    }
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = () => finish(INVALID);
    worker.onmessageerror = () => finish(INVALID);
    worker.onmessage = ({ data }) => finish(data);
    worker.postMessage({ format, bytes }, [bytes]);
  });
}

export async function ensureStaticImport(path: string, accessRequestId: string, forExport: boolean, signal: AbortSignal): Promise<void> {
  check(signal);
  const raw = await invoke<ArrayBuffer | number[]>("read_static_import", { path, accessRequestId, forExport });
  check(signal);
  const bytes = raw instanceof ArrayBuffer ? raw : new Uint8Array(raw).buffer;
  if (!bytes.byteLength) return; // Valid cache hit, no parser bundle or worker needed.
  const format = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  let payload: ArrayBuffer;
  try {
    if (format === "dae") {
      // DOMParser is only available on the window. Limit XML before handing it to Three.
      const { convertCollada } = await import("./converted-import-dae");
      check(signal);
      payload = convertCollada(bytes);
    } else {
      payload = await inWorker(format, bytes, signal);
    }
  } catch (error) {
    check(signal);
    throw new Error(error instanceof Error && error.message === LIMIT ? LIMIT : INVALID);
  }
  check(signal);
  await invoke("store_static_import", payload, { headers: { "x-trivor-import": accessRequestId } });
  check(signal);
}
