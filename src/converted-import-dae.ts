import { LoadingManager } from "three";
import { ColladaLoader } from "three/examples/jsm/loaders/ColladaLoader.js";
import { encodeScene, MAX_MESHES, MAX_VERTICES, valid, withinLimit } from "./converted-import-mesh";

// No source array can contain more values than there are bytes in the XML.
const MAX_SOURCE_VALUES = 8 * 1024 * 1024;

function positive(value: string | null): number {
  // Three parses these attributes with parseInt. Reject exponent notation so
  // preflight and the loader always see the same number.
  valid(value && /^\d+$/.test(value));
  const n = Number(value);
  valid(Number.isSafeInteger(n) && n > 0);
  return n;
}

// ColladaLoader reads each float_array from its first value and only uses
// accessor.stride. Materialize the declared slice to preserve nonzero offsets
// and keep indices from reading unrelated records beyond accessor.count.
function prepareSource(source: Element): number {
  const arrays = source.querySelectorAll(":scope > float_array, :scope > Name_array");
  const accessors = source.querySelectorAll(":scope > technique_common > accessor");
  valid(arrays.length === 1 && arrays[0].tagName === "float_array" && accessors.length <= 1);
  const array = arrays[0], accessor = accessors[0];
  if (accessor) valid(array.id && accessor.getAttribute("source") === "#" + array.id);
  const stride = accessor ? positive(accessor.getAttribute("stride")) : 3;
  withinLimit(stride <= 4);
  const length = positive(array.getAttribute("count"));
  const count = accessor ? positive(accessor.getAttribute("count")) : length / stride;
  valid(Number.isInteger(count));
  const offsetText = accessor?.getAttribute("offset") ?? "0";
  valid(/^\d+$/.test(offsetText));
  const offset = Number(offsetText);
  const end = offset + count * stride;
  const text = array.textContent ?? "";
  valid(end <= length && length <= text.length);
  const tokens = /\S+/g;
  let index = 0, startAt = 0, endAt = 0;
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    valid(Number.isFinite(Number(token[0])) && !/^[+-]?0[xob]/i.test(token[0]));
    if (index === offset) startAt = token.index;
    if (++index === end) endAt = tokens.lastIndex;
  }
  valid(index === length);
  if (offset || end < length) {
    array.textContent = text.slice(startAt, endAt);
    array.setAttribute("count", String(count * stride));
    accessor.removeAttribute("offset");
  }
  return count;
}

// ColladaLoader expands polygon counts and accessor strides before producing
// BufferGeometry. Validate both against the XML records before that expansion.
function checkGeometry(geometry: Element): { vertices: number; meshes: number } {
  const meshes = geometry.querySelectorAll(":scope > mesh");
  valid(meshes.length === 1);
  const mesh = meshes[0];
  const sources = new Map<string, number>();
  for (const source of mesh.querySelectorAll(":scope > source")) {
    valid(source.id && !sources.has("#" + source.id));
    sources.set("#" + source.id, prepareSource(source));
  }
  const verticesElements = mesh.querySelectorAll(":scope > vertices");
  const vertex = verticesElements[0];
  valid(verticesElements.length === 1 && vertex.id && vertex.querySelector(':scope > input[semantic="POSITION"]'));
  const sizeOf = (input: Element) => {
    const size = sources.get(input.getAttribute("source") ?? "");
    valid(size);
    return size;
  };
  let vertexCount = MAX_SOURCE_VALUES;
  for (const input of vertex.querySelectorAll(":scope > input")) vertexCount = Math.min(vertexCount, sizeOf(input));
  valid(!sources.has("#" + vertex.id));
  sources.set("#" + vertex.id, vertexCount);
  let vertices = 0;
  const types = new Set<string>();
  for (const child of mesh.children) {
    const type = child.tagName;
    if (type === "source" || type === "vertices" || type === "extra") continue;
    valid(type === "triangles" || type === "polylist");
    types.add(type);
    const faces = positive(child.getAttribute("count"));
    withinLimit(faces <= MAX_VERTICES / 3);
    const inputs = child.querySelectorAll(":scope > input");
    valid(inputs.length && child.querySelector(':scope > input[semantic="VERTEX"]'));
    withinLimit(inputs.length <= 16);
    let stride = 0;
    const bounds = new Array<number>(16).fill(MAX_SOURCE_VALUES);
    for (const input of inputs) {
      valid(/^\d+$/.test(input.getAttribute("offset") ?? ""));
      const offset = Number(input.getAttribute("offset"));
      valid(offset < 16);
      if (input.getAttribute("semantic") === "VERTEX") valid(input.getAttribute("source") === "#" + vertex.id);
      bounds[offset] = Math.min(bounds[offset], sizeOf(input));
      stride = Math.max(stride, offset + 1);
    }
    let points = faces * 3;
    const counts = child.querySelectorAll(":scope > vcount");
    valid(counts.length === (type === "polylist" ? 1 : 0));
    if (type === "polylist") {
      const sizes = counts[0].textContent ?? "";
      points = 0;
      let polygons = 0;
      for (const size of sizes.matchAll(/\S+/g)) {
        const n = positive(size[0]);
        valid(n >= 3 && n <= 64);
        points += n;
        valid(++polygons <= faces);
      }
      valid(polygons === faces);
    }
    vertices += (points - 2 * faces) * 3;
    withinLimit(vertices <= MAX_VERTICES);
    const indices = child.querySelectorAll(":scope > p");
    valid(indices.length === 1);
    const text = indices[0].textContent ?? "";
    // The loader increments a source offset once per component. Reject
    // values beyond the safe integer range before they can stop advancing.
    const values = /\S+/g;
    let count = 0;
    for (let token = values.exec(text); token; token = values.exec(text)) {
      valid(/^\d+$/.test(token[0]) && Number(token[0]) < bounds[count % stride]);
      count++;
    }
    valid(count === points * stride);
  }
  valid(vertices > 0);
  return { vertices, meshes: types.size };
}

export function convertCollada(bytes: ArrayBuffer): ArrayBuffer {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  valid(!/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|<(?:[\w.-]+:)?(?:script|img|iframe|svg|object|link)\b/i.test(text));
  let tags = 0;
  for (let i = text.indexOf("<"); i >= 0; i = text.indexOf("<", i + 1)) withinLimit(++tags < 160_000);
  const xml = new DOMParser().parseFromString(text, "application/xml");
  valid(xml.documentElement.tagName === "COLLADA");
  valid(!xml.querySelector("parsererror, instance_node, instance_controller, controller, skin, morph, skew, lookat"));
  const axis = xml.querySelector("COLLADA > asset > up_axis");
  if (axis) {
    const value = axis.textContent?.trim();
    valid(value === "Y_UP" || value === "Z_UP");
    axis.textContent = value;
  }
  const unitText = xml.querySelector("COLLADA > asset > unit")?.getAttribute("meter") ?? "1";
  const unit = Number(unitText);
  valid(Number.isFinite(unit) && unit > 0 && unit === parseFloat(unitText));
  for (const element of xml.querySelectorAll("[id]")) {
    valid(!["constructor", "__proto__", "prototype"].includes(element.id));
  }
  // A static import has no need for effects' image inputs or animation tracks.
  for (const el of xml.querySelectorAll("texture, library_images, library_animations, library_animation_clips, library_kinematics_models")) el.remove();
  const geometries = new Map<string, ReturnType<typeof checkGeometry>>();
  let expanded = 0;
  for (const geometry of xml.querySelectorAll("library_geometries > geometry")) {
    const key = "#" + geometry.id;
    valid(geometry.id && !geometries.has(key));
    const info = checkGeometry(geometry);
    expanded += info.vertices;
    withinLimit(expanded <= MAX_VERTICES && geometries.size < MAX_MESHES);
    geometries.set(key, info);
  }
  const scenes = xml.querySelectorAll("library_visual_scenes > visual_scene");
  valid(scenes.length === 1 && "#" + scenes[0].id === xml.querySelector("scene > instance_visual_scene")?.getAttribute("url"));
  let vertices = 0, meshes = 0;
  for (const instance of scenes[0].querySelectorAll("instance_geometry")) {
    const info = geometries.get(instance.getAttribute("url") ?? "");
    valid(info);
    vertices += info.vertices;
    meshes += info.meshes;
    withinLimit(vertices <= MAX_VERTICES && meshes <= MAX_MESHES);
  }
  valid(meshes);
  const manager = new LoadingManager();
  manager.setURLModifier(() => { throw new Error("STATIC_IMPORT_INVALID"); });
  const result = new ColladaLoader(manager).parse(new XMLSerializer().serializeToString(xml), "");
  return encodeScene(result.scene, { meshes, vertices });
}
