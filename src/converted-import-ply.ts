import { BufferAttribute, BufferGeometry, Color, Mesh, MeshBasicMaterial } from "three";
import { encodeScene, MAX_VERTICES, valid, withinLimit } from "./converted-import-mesh";

const scalarNames = new Map([
  ["char", "int8"], ["uchar", "uint8"], ["short", "int16"], ["ushort", "uint16"],
  ["int", "int32"], ["uint", "uint32"], ["float", "float32"], ["double", "float64"],
]);

const widths: Record<string, number> = {
  int8: 1, uint8: 1, int16: 2, uint16: 2, int32: 4, uint32: 4, float32: 4, float64: 8,
};

function scalarKind(name: string): string {
  const kind = scalarNames.get(name) ?? name;
  valid(Object.hasOwn(widths, kind));
  return kind;
}

function colorScale(kind: string): number {
  if (kind.startsWith("float")) return 1;
  return kind === "uint16" ? 65535 : 255;
}

// Many PLY readers silently omit unsupported faces. Read each declared record
// explicitly and reject missing data, point clouds and non-triangle/quad faces.
export function convertPly(bytes: ArrayBuffer): ArrayBuffer {
  const header = new TextDecoder("latin1").decode(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 65536)));
  const end = /^end_header[ \t]*(?:\r\n?|\n)/m.exec(header);
  valid(end && /^ply[ \t]*[\r\n]/.test(header));
  const lines = header.slice(0, end.index).trim().split(/[\r\n]+/);
  const fields: { name: string; type: string; count?: string }[][] = [[], []];
  const counts: number[] = [];
  let format = "";
  for (const line of lines.slice(1)) {
    const [word, first, second, third, fourth] = line.trim().split(/\s+/);
    if (!word || word === "comment" || word === "obj_info") continue;
    if (word === "format") {
      valid(!format && second === "1.0" && ["ascii", "binary_little_endian", "binary_big_endian"].includes(first));
      format = first;
    } else if (word === "element") {
      valid(first === (counts.length === 0 ? "vertex" : "face") && counts.length < 2);
      const n = Number(second);
      valid(Number.isInteger(n) && n > 0);
      withinLimit(n <= MAX_VERTICES / (counts.length === 0 ? 1 : 3));
      counts.push(n);
    } else {
      valid(word === "property" && counts.length > 0 && second);
      const row = fields[counts.length - 1];
      withinLimit(row.length < 64);
      if (first === "list") {
        valid(counts.length === 2 && third && fourth && !row.some((p) => p.count || p.name === fourth));
        valid(fourth === "vertex_indices" || fourth === "vertex_index");
        const count = scalarKind(second), type = scalarKind(third);
        valid(!count.startsWith("float") && !type.startsWith("float"));
        row.push({ name: fourth, count, type });
      } else {
        valid(!row.some((p) => p.name === second));
        row.push({ name: second, type: scalarKind(first) });
      }
    }
  }
  valid(format && counts.length === 2 && fields[1].some((p) => p.count));
  let at = end.index + end[0].length;
  // Reject truncated files before allocating per-vertex arrays. Every face
  // needs a length and at least three indices, even for the smallest type.
  const size = (type: string) => format === "ascii" ? 1 : widths[type];
  const minimum = fields.reduce((bytes, row, i) => bytes + counts[i] * row.reduce((stride, p) =>
    stride + (p.count ? size(p.count) + 3 * size(p.type) : size(p.type)), 0), 0);
  valid((format === "ascii" ? 2 * minimum - 1 : minimum) <= bytes.byteLength - at);
  const text = format === "ascii" ? new TextDecoder().decode(new Uint8Array(bytes, at)) : "";
  const tokens = /\S+/g;
  const view = new DataView(bytes);
  const le = format === "binary_little_endian";
  function read(kind: string): number {
    let n: number;
    if (format === "ascii") {
      const token = tokens.exec(text);
      valid(token);
      n = Number(token[0]);
    } else {
      switch (kind) {
        case "int8": n = view.getInt8(at++); break;
        case "uint8": n = view.getUint8(at++); break;
        case "int16": n = view.getInt16(at, le); at += 2; break;
        case "uint16": n = view.getUint16(at, le); at += 2; break;
        case "int32": n = view.getInt32(at, le); at += 4; break;
        case "uint32": n = view.getUint32(at, le); at += 4; break;
        case "float32": n = view.getFloat32(at, le); at += 4; break;
        default: n = view.getFloat64(at, le); at += 8;
      }
    }
    valid(Number.isFinite(n));
    return n;
  }
  const names = fields[0].map((f) => f.name);
  const xyz = ["x", "y", "z"].map((n) => names.indexOf(n));
  const normal = ["nx", "ny", "nz"].map((n) => names.indexOf(n));
  const rgba = ["red", "green", "blue", "alpha"].map((name) =>
    [name, "diffuse_" + name, name[0], "diffuse_" + name[0]]
      .map((key) => names.indexOf(key)).find((i) => i >= 0) ?? -1);
  const scale = rgba.map((i) => i >= 0 ? colorScale(fields[0][i].type) : 1);
  valid(xyz.every((n) => n >= 0));
  const positions = new Float32Array(counts[0] * 3);
  const normals = normal.every((n) => n >= 0) ? new Float32Array(positions.length) : null;
  const channels = rgba[3] >= 0 ? 4 : 3;
  // The wire format stores linear 8-bit RGBA. Quantize here so a large PLY
  // never needs a second, float-sized color buffer.
  const colors = rgba.slice(0, 3).every((n) => n >= 0) ? new Uint8ClampedArray(counts[0] * channels) : null;
  const row: number[] = [];
  const color = new Color();
  for (let i = 0; i < counts[0]; i++) {
    for (let j = 0; j < names.length; j++) row[j] = read(fields[0][j].type);
    for (let j = 0; j < 3; j++) {
      positions[i * 3 + j] = row[xyz[j]];
      if (normals) normals[i * 3 + j] = row[normal[j]];
    }
    if (colors) {
      color.setRGB(row[rgba[0]] / scale[0], row[rgba[1]] / scale[1], row[rgba[2]] / scale[2])
        .convertSRGBToLinear().multiplyScalar(255);
      const at = i * channels;
      colors[at] = color.r;
      colors[at + 1] = color.g;
      colors[at + 2] = color.b;
      if (channels === 4) colors[at + 3] = Math.round(255 * row[rgba[3]] / scale[3]);
    }
  }
  const indices = new Uint32Array(Math.min(MAX_VERTICES, counts[1] * 6));
  let cursor = 0;
  for (let face = 0; face < counts[1]; face++) {
    for (const field of fields[1]) {
      if (!field.count) { read(field.type); continue; }
      const size = read(field.count);
      valid(size === 3 || size === 4);
      withinLimit(cursor + (size - 2) * 3 <= MAX_VERTICES);
      for (let j = 0; j < size; j++) {
        const index = read(field.type);
        valid(Number.isInteger(index) && index >= 0 && index < counts[0]);
        row[j] = index;
      }
      indices[cursor++] = row[0]; indices[cursor++] = row[1]; indices[cursor++] = row[2];
      if (size === 4) {
        indices[cursor++] = row[0]; indices[cursor++] = row[2]; indices[cursor++] = row[3];
      }
    }
  }
  valid(format === "ascii" ? tokens.exec(text) === null : at === bytes.byteLength);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  if (normals) geometry.setAttribute("normal", new BufferAttribute(normals, 3));
  if (colors) geometry.setAttribute("color", new BufferAttribute(new Uint8Array(colors.buffer), channels, true));
  geometry.setIndex(new BufferAttribute(indices.subarray(0, cursor), 1));
  return encodeScene(new Mesh(geometry, new MeshBasicMaterial()));
}
