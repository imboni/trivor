import { Color, Matrix3, Vector3, type Material, type Mesh, type Object3D } from "three";

export const MAX_VERTICES = 1_500_000;
export const MAX_MESHES = 2_048;

export function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error("STATIC_IMPORT_INVALID");
}

export function withinLimit(ok: boolean): void {
  if (!ok) throw new Error("STATIC_IMPORT_LIMIT");
}

function byte(value: number): number {
  valid(Number.isFinite(value));
  return Math.round(Math.max(0, Math.min(1, value)) * 255);
}

// Matches converted_import.rs. World transforms and material groups are baked
// into triangle corners. The payload has no mechanism for referencing files.
export function encodeScene(scene: Object3D, expected?: {
  meshes: number;
  vertices?: number;
  uniqueGeometries?: number;
  uniqueVertices?: number;
}): ArrayBuffer {
  scene.updateMatrixWorld(true);
  const meshes: Mesh[] = [];
  let total = 0;
  scene.traverse((node) => {
    valid(!("isSkinnedMesh" in node || "isInstancedMesh" in node || "isPoints" in node || "isLine" in node));
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    const g = mesh.geometry;
    const position = g.getAttribute("position");
    valid(position && position.itemSize === 3 && !Object.keys(g.morphAttributes).length);
    const count = g.index?.count ?? position.count;
    valid(count > 0 && count % 3 === 0);
    total += count;
    meshes.push(mesh);
    withinLimit(total <= MAX_VERTICES && meshes.length <= MAX_MESHES);
  });
  valid(total && (!expected || meshes.length === expected.meshes));
  valid(expected?.vertices === undefined || total === expected.vertices);
  if (expected?.uniqueGeometries !== undefined) {
    const geometries = new Set(meshes.map((mesh) => mesh.geometry));
    valid(geometries.size === expected.uniqueGeometries);
    let uniqueVertices = 0;
    for (const g of geometries) uniqueVertices += g.index?.count ?? g.getAttribute("position").count;
    valid(uniqueVertices === expected.uniqueVertices);
  }
  const output = new ArrayBuffer(4 + meshes.length * 4 + total * 28);
  const view = new DataView(output);
  let at = 0;
  const uint = (n: number) => { view.setUint32(at, n, true); at += 4; };
  const vector = (v: Vector3) => {
    valid(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z));
    view.setFloat32(at, v.x, true);
    view.setFloat32(at + 4, v.y, true);
    view.setFloat32(at + 8, v.z, true);
    at += 12;
  };
  const white = new Color(1, 1, 1);
  const normal = new Vector3();
  const face = new Vector3();
  const corners = [new Vector3(), new Vector3(), new Vector3()];
  const indices = [0, 0, 0];
  uint(meshes.length);
  for (const mesh of meshes) {
    const g = mesh.geometry;
    const pos = g.getAttribute("position");
    const normals = g.getAttribute("normal");
    const colors = g.getAttribute("color");
    valid(!normals || (normals.itemSize === 3 && normals.count === pos.count));
    valid(!colors || ([3, 4].includes(colors.itemSize) && colors.count === pos.count));
    const count = g.index?.count ?? pos.count;
    const mirrored = mesh.matrixWorld.determinant() < 0;
    const normalMatrix = new Matrix3().getNormalMatrix(mesh.matrixWorld);
    const groups = g.groups;
    let group = 0;
    uint(count);
    for (let i = 0; i < count; i += 3) {
      let mat: Material & { color?: Color };
      if (Array.isArray(mesh.material)) {
        while (group < groups.length && i >= groups[group].start + groups[group].count) group++;
        const range = groups[group];
        valid(range && i >= range.start && i + 3 <= range.start + range.count);
        mat = mesh.material[range.materialIndex ?? 0];
      } else {
        mat = mesh.material;
      }
      valid(mat);
      const base = mat.color ?? white;
      for (let k = 0; k < 3; k++) {
        const offset = i + (mirrored && k > 0 ? 3 - k : k);
        const index = g.index ? g.index.getX(offset) : offset;
        valid(Number.isInteger(index) && index >= 0 && index < pos.count);
        indices[k] = index;
        corners[k].fromBufferAttribute(pos, index).applyMatrix4(mesh.matrixWorld);
      }
      face.subVectors(corners[1], corners[0]).cross(normal.subVectors(corners[2], corners[0])).normalize();
      if (!face.lengthSq()) face.set(0, 0, 1);
      for (let k = 0; k < 3; k++) {
        const index = indices[k];
        vector(corners[k]);
        if (normals) normal.fromBufferAttribute(normals, index).applyNormalMatrix(normalMatrix);
        vector(normals && normal.lengthSq() ? normal : face);
        view.setUint8(at++, byte(base.r * (colors?.getX(index) ?? 1)));
        view.setUint8(at++, byte(base.g * (colors?.getY(index) ?? 1)));
        view.setUint8(at++, byte(base.b * (colors?.getZ(index) ?? 1)));
        view.setUint8(at++, byte(mat.opacity * (colors?.itemSize === 4 ? colors.getW(index) : 1)));
      }
    }
  }
  return output;
}
