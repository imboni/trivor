import { LoadingManager, Texture, TextureLoader } from "three";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { unzlibSync } from "three/examples/jsm/libs/fflate.module.js";
import { encodeScene, MAX_MESHES, MAX_VERTICES, valid, withinLimit } from "./converted-import-mesh";

const decoder = new TextDecoder();
const widths: Record<string, number> = {
  C: 1, D: 8, F: 4, I: 4, L: 8, Y: 2, b: 1, c: 1, d: 8, f: 4, i: 4, l: 8,
};

// Preflight with the same decoder as FBXLoader but a fixed output buffer.
// The extra byte distinguishes an exact fit from a truncated oversized array.
function inflate(bytes: Uint8Array, length: number): Uint8Array {
  const output = unzlibSync(bytes, { out: new Uint8Array(length + 1) });
  withinLimit(output.byteLength <= length);
  valid(output.byteLength === length);
  return output;
}

function countVertices(n: number, index: (i: number) => number): number {
  let face = 0, total = 0;
  withinLimit(n <= MAX_VERTICES);
  for (let i = 0; i < n; i++) {
    const value = index(i);
    // FBXLoader uses a signed 32-bit complement for the last index. Larger
    // negative ASCII indices would wrap around and select an unrelated point.
    valid(Number.isInteger(value) && value >= -2147483648 && value <= 2147483647);
    withinLimit(++face <= 256);
    if (value < 0) {
      valid(face >= 3);
      total += (face - 2) * 3;
      face = 0;
    }
  }
  // FBXLoader otherwise silently drops an unterminated final polygon.
  valid(face === 0 && total > 0);
  return total;
}

function checkBinary(bytes: ArrayBuffer) {
  const view = new DataView(bytes);
  const wide = view.getUint32(23, true) >= 7500;
  let at = 27;
  const uint = () => { const n = view.getUint32(at, true); at += 4; return n; };
  const offset = () => {
    const n = uint();
    if (wide) valid(uint() === 0);
    return n;
  };
  const text = (n: number) => {
    const value = decoder.decode(new Uint8Array(bytes, at, n));
    at += n;
    return value;
  };
  let nodes = 0, values = 0, vertices = 0, models = 0, geometries = 0;
  function node(depth: number, parentEnd: number): boolean {
    withinLimit(depth < 96 && ++nodes <= 120_000);
    const end = offset(), count = offset(), length = offset();
    const name = text(view.getUint8(at++));
    if (end === 0) {
      valid(!count && !length && !name);
      return false;
    }
    valid(end <= parentEnd && at + length <= end && name !== "Deformer" && name !== "__proto__");
    const propertiesEnd = at + length;
    values += count;
    withinLimit(values <= 6_000_000);
    for (let i = 0; i < count; i++) {
      const kind = text(1);
      if (kind === "R" || kind === "S") {
        const size = uint();
        if (i === 2 && (name === "Geometry" || name === "Model")) {
          const type = text(size);
          if (name === "Geometry") { valid(type === "Mesh"); geometries++; }
          else if (type === "Mesh") models++;
          withinLimit(models <= MAX_MESHES && geometries <= MAX_MESHES);
        } else at += size;
      } else if ("bcdifl".includes(kind)) {
        const n = uint(), encoding = uint(), size = uint();
        const decoded = n * widths[kind];
        values += n;
        withinLimit(values <= 6_000_000);
        valid(at + size <= propertiesEnd && (encoding === 1 || (encoding === 0 && decoded === size)));
        const data = new Uint8Array(bytes, at, size);
        const array = encoding ? inflate(data, decoded) : data;
        if (name === "PolygonVertexIndex") {
          valid(kind === "i");
          const indices = new DataView(array.buffer, array.byteOffset, array.byteLength);
          vertices += countVertices(n, (i) => indices.getInt32(i * 4, true));
          withinLimit(vertices <= MAX_VERTICES);
        }
        at += size;
      } else {
        valid(widths[kind]);
        at += widths[kind];
      }
    }
    valid(at === propertiesEnd);
    while (at < end) {
      if (!node(depth + 1, end)) break;
    }
    valid(at === end);
    return true;
  }
  while (at < bytes.byteLength && node(0, bytes.byteLength)) { /* next root */ }
  // A top-level null record must leave only the footer and alignment padding.
  valid(bytes.byteLength - at <= 176);
  valid(models > 0 && models >= geometries && geometries > 0 && vertices > 0);
  return { meshes: models, uniqueGeometries: geometries, uniqueVertices: vertices };
}

// Three's FBX text parser requires exactly one tab per nesting level, but
// continuation rows of numeric arrays must start in column zero. Exporters
// also use spaces and indented continuations. Normalize only changed lines.
function normalizeAscii(text: string): string {
  let depth = 0, nodes = 0, last = 0, lines = 0, values = 0, length = text.length;
  const parts: string[] = [];
  for (const match of text.matchAll(/[^\r\n]+/g)) {
    const line = match[0].trim();
    withinLimit(++lines <= 500_000);
    if (!line || line.startsWith(";")) continue;
    const close = line.startsWith("}");
    if (close) valid(--depth >= 0);
    const field = /^\w+:/.test(line);
    if (field || close || /^[+\d.-]/.test(line)) {
      const normalized = (field || close ? "\t".repeat(depth) : "") + line;
      if (match[0] !== normalized) {
        length += normalized.length - match[0].length;
        withinLimit(length <= 24 * 1024 * 1024);
        parts.push(text.slice(last, match.index), normalized);
        last = match.index! + match[0].length;
      }
    }
    if (line.startsWith("a:") || /^[+\d.-]/.test(line)) {
      // FBXLoader splits each numeric array into JS strings before parsing.
      // Bound the actual array values rather than trusting declared counts.
      if (line.startsWith("a:")) values++;
      for (let i = line.indexOf(","); i >= 0; i = line.indexOf(",", i + 1)) values++;
      withinLimit(values <= 6_000_000);
    }
    if (field && line.endsWith("{")) {
      withinLimit(++depth < 96 && ++nodes <= 120_000);
    }
  }
  valid(depth === 0);
  if (!parts.length) return text;
  parts.push(text.slice(last));
  return parts.join("");
}

function checkAscii(text: string) {
  valid(!/^[ \t]*(?:Deformer|__proto__):/m.test(text));
  let geometries = 0, models = 0, vertices = 0;
  for (const match of text.matchAll(/^[ \t]*(Geometry|Model):([^\n\r{]*)\{/gm)) {
    const mesh = /,\s*"Mesh"\s*$/.test(match[2]);
    if (match[1] === "Geometry") { valid(mesh); geometries++; }
    else if (mesh) models++;
    withinLimit(models <= MAX_MESHES && geometries <= MAX_MESHES);
  }
  for (const match of text.matchAll(/^[ \t]*PolygonVertexIndex:\s*\*(\d+)\s*\{\s*a:([^{}]+)\}/gm)) {
    const n = Number(match[1]);
    const tokens = /[^,\s]+/g;
    vertices += countVertices(n, () => {
      const value = tokens.exec(match[2])?.[0];
      valid(value && /^[+-]?\d+$/.test(value));
      return Number(value);
    });
    valid(!tokens.exec(match[2]));
    withinLimit(vertices <= MAX_VERTICES);
  }
  valid(models > 0 && models >= geometries && geometries > 0 && vertices > 0);
  return { meshes: models, uniqueGeometries: geometries, uniqueVertices: vertices };
}

class OfflineTextures extends TextureLoader {
  override load() { return new Texture<HTMLImageElement>(); }
}

export function convertFbx(bytes: ArrayBuffer): ArrayBuffer {
  const binary = decoder.decode(bytes.slice(0, 18)) === "Kaydara FBX Binary";
  let expected;
  if (binary) {
    expected = checkBinary(bytes);
  } else {
    const original = decoder.decode(bytes);
    const text = normalizeAscii(original);
    expected = checkAscii(text);
    if (original !== text) bytes = new TextEncoder().encode(text).buffer;
  }
  // The FBX loader inspects viewport dimensions and prepares URLs for embedded
  // images. This shim exists only in this one-shot worker, never in the window.
  Object.assign(self, { window: { innerWidth: 1, innerHeight: 1, URL: { createObjectURL: () => "blob:unused" } } });
  const manager = new LoadingManager();
  manager.addHandler(/.*/, new OfflineTextures(manager));
  manager.setURLModifier(() => { throw new Error("STATIC_IMPORT_INVALID"); });
  const scene = new FBXLoader(manager).parse(bytes, "");
  return encodeScene(scene, expected);
}
