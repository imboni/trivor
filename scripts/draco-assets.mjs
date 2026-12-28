import path from "node:path";
import { fileURLToPath } from "node:url";

// Keep the main app, development server and both Finder extensions on the
// same Three.js decoder revision. Do not ship the unused encoder.
export function dracoAssets(root = fileURLToPath(new URL("../", import.meta.url))) {
  const base = path.join(root, "node_modules/three/examples/jsm/libs/draco");
  return new Map([
    ["draco_decoder.js", path.join(base, "gltf/draco_decoder.js")],
    ["draco_wasm_wrapper.js", path.join(base, "gltf/draco_wasm_wrapper.js")],
    ["draco_decoder.wasm", path.join(base, "gltf/draco_decoder.wasm")],
    ["README.md", path.join(base, "README.md")],
    ["LICENSE", path.join(root, "public/decoders/basis/LICENSE")], // Apache 2.0
  ]);
}
