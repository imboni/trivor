import { convertFbx } from "./converted-import-fbx";
import { convertPly } from "./converted-import-ply";
import { valid } from "./converted-import-mesh";

self.onmessage = ({ data }: MessageEvent<{ format: string; bytes: ArrayBuffer }>) => {
  try {
    valid(data.format === "fbx" || data.format === "ply");
    const result = data.format === "fbx" ? convertFbx(data.bytes) : convertPly(data.bytes);
    self.postMessage(result, { transfer: [result] });
  } catch (error) {
    self.postMessage(error instanceof Error && error.message === "STATIC_IMPORT_LIMIT"
      ? "STATIC_IMPORT_LIMIT" : "STATIC_IMPORT_INVALID");
  }
};
