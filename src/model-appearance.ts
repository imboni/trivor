import type { BufferGeometry, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, Object3D } from "three";
import { getModelScene, type ModelViewerSceneHost } from "./model-scene-access";

export type ColorPreset = "original" | "clay" | "warm" | "cool" | "vintage" | "contrast" | "mono";

export type ModelAppearanceOptions = {
  preset: ColorPreset;
  hue?: number;
  saturation?: number;
  lightness?: number;
  opacity: number;
  wireframe?: boolean;
};

type MaterialSnapshot = {
  color: { r: number; g: number; b: number };
  opacity: number;
  wireframe: boolean;
  transparent: boolean;
  depthWrite: boolean;
  alphaTest: number;
  roughness: number;
  roughnessMap: MeshStandardMaterial["roughnessMap"];
  metalness: number;
  emissive?: { r: number; g: number; b: number };
  physical: Partial<Pick<MeshPhysicalMaterial, "transmission" | "clearcoat" | "sheen" | "iridescence">>;
  onBeforeCompile: MeshStandardMaterial["onBeforeCompile"];
  customProgramCacheKey: MeshStandardMaterial["customProgramCacheKey"];
  programKey: string;
  clay: boolean;
  adjusted: boolean;
  adjustment: { value: number[] };
};

type AppearanceMaterial = MeshStandardMaterial & MaterialSnapshot["physical"];

type Applied = {
  preset: ColorPreset;
  opacity: number;
  wireframe: boolean;
  active: boolean;
  adjustment: { value: number[] };
};

let applied = new WeakMap<Object3D, Applied>();
const snapshots = new WeakMap<object, MaterialSnapshot>();

// Three builds six edge indices per triangle in a JS array, then uploads a
// typed index buffer. Allow 8 + 4 + 4 bytes per index for JS, CPU and GPU.
const WIREFRAME_BUDGET = 192 * 1024 * 1024;
type ModelContent = {
  materials: Set<AppearanceMaterial>;
  interleaved: Set<BufferGeometry>;
  wireframeAllowed: boolean;
};
let content = new WeakMap<Object3D, ModelContent>();
const originalDrawCounts = new WeakMap<BufferGeometry, number>();

const PRESET_TINT: Record<"clay" | "warm" | "cool" | "vintage", { r: number; g: number; b: number }> = {
  vintage: { r: 1.12, g: 0.96, b: 0.72 },
  clay: { r: 0.82, g: 0.8, b: 0.78 },
  warm: { r: 1.08, g: 1.0, b: 0.92 },
  cool: { r: 0.92, g: 0.98, b: 1.08 },
};

// Operate on the sampled albedo (including vertex colors) before lighting.
// Work in sRGB so raising lightness doesn't wash out midtones. Leave alpha intact.
const ADJUST_ALBEDO = `
uniform vec4 trivorAdjust;
vec3 trivorAlbedo(vec3 linearColor) {
  vec3 c = clamp(sRGBTransferOETF(vec4(linearColor, 1.0)).rgb, 0.0, 1.0);
  float hi = max(c.r, max(c.g, c.b));
  float lo = min(c.r, min(c.g, c.b));
  float d = hi - lo;
  float l = (hi + lo) * 0.5;
  float s = 0.0;
  float h = 0.0;
  if (d > 0.00001) {
    s = d / max(1.0 - abs(2.0 * l - 1.0), 0.00001);
    if (hi == c.r) h = (c.g - c.b) / d;
    else if (hi == c.g) h = 2.0 + (c.b - c.r) / d;
    else h = 4.0 + (c.r - c.g) / d;
  }
  h = fract(h / 6.0 + trivorAdjust.x);
  s = clamp(s * trivorAdjust.y, 0.0, 1.0);
  l = mix(l, step(0.0, trivorAdjust.z), abs(trivorAdjust.z));
  vec3 wave = clamp(abs(fract(h + vec3(0., 2./3., 1./3.)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
  c = l + (wave - 0.5) * (1.0 - abs(2.0 * l - 1.0)) * s;
  c = clamp((c - 0.5) * trivorAdjust.w + 0.5, 0.0, 1.0);
  return sRGBTransferEOTF(vec4(c, 1.0)).rgb;
}
`;

export function resetModelAppearanceCache(): void {
  applied = new WeakMap();
  content = new WeakMap();
}

function isMesh(node: Object3D): node is Mesh {
  return (node as Mesh).isMesh === true;
}

// Animation changes transforms and vertex data, but each preview or detail
// replacement gets its own model root. Cache once per loaded scene.
function modelContent(root: Object3D): ModelContent {
  const cached = content.get(root);
  if (cached) return cached;
  const materials = new Set<AppearanceMaterial>();
  const interleaved = new Set<BufferGeometry>();
  const seen = new Set<BufferGeometry>();
  let estimatedBytes = 0;
  root.traverse((node) => {
    if (!isMesh(node) || !node.material) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      const mat = material as AppearanceMaterial;
      if (mat.color) materials.add(mat);
    }
    const geometry = node.geometry;
    if (seen.has(geometry)) return;
    seen.add(geometry);
    // WebGLGeometries builds indices from the complete backing array, even
    // when only a draw range is visible. Shared or instanced meshes pay once.
    const position = geometry.attributes.position;
    const count = geometry.index?.array.length ?? (position?.array.length ?? 0) / 3;
    estimatedBytes += Math.ceil(count / 3) * 6 * 16;
    if (!geometry.index && position && count > position.count) interleaved.add(geometry);
  });
  const result = { materials, interleaved, wireframeAllowed: materials.size > 0 && estimatedBytes <= WIREFRAME_BUDGET };
  content.set(root, result);
  return result;
}

export function canRenderWireframe(mv: ModelViewerSceneHost): boolean {
  const root = mv.loaded && getModelScene(mv)?.model;
  return !!root && modelContent(root).wireframeAllowed;
}

function syncWireframeDrawRanges(geometries: Set<BufferGeometry>, wireframe: boolean): void {
  // Three reads non-indexed positions as tightly packed XYZ. Interleaved
  // attributes have a longer array, so drawing every generated edge would
  // index beyond the last vertex. Preserve any narrower source draw range.
  for (const geometry of geometries) {
    const original = originalDrawCounts.get(geometry);
    const range = geometry.drawRange;
    if (wireframe && original === undefined) {
      originalDrawCounts.set(geometry, range.count);
      range.count = Math.min(range.count, Math.max(0, geometry.attributes.position.count - range.start));
    } else if (!wireframe && original !== undefined) {
      range.count = original;
      originalDrawCounts.delete(geometry);
    }
  }
}

export function syncModelAppearance(
  mv: ModelViewerSceneHost,
  opts: ModelAppearanceOptions,
  force = false,
): void {
  if (!mv.loaded) return;
  const modelScene = getModelScene(mv);
  // Guides and the ground shadow are siblings of the model, not model content.
  const root = modelScene?.model;
  if (!modelScene || !root) return;

  const opacity = Number.isFinite(opts.opacity) ? Math.min(1, Math.max(0, opts.opacity)) : 1;
  const model = modelContent(root);
  const wireframe = opts.wireframe === true && model.wireframeAllowed;
  const previous = applied.get(root);
  const vintage = opts.preset === "vintage";
  const values = [
    (opts.hue ?? 0) / 360,
    opts.preset === "mono" ? 0 : (vintage ? 0.65 : 1) * (1 + (opts.saturation ?? 0) / 100),
    (opts.lightness ?? 0) / 100,
    opts.preset === "contrast" ? 1.35 : vintage ? 0.85 : 1,
  ];
  const active = values[0] !== 0 || values[1] !== 1 || values[2] !== 0 || values[3] !== 1;
  const adjustment = previous?.adjustment ?? { value: values };
  // One shared uniform per model. Slider movement never needs to traverse all
  // meshes or invalidate shaders while the adjustment program is active.
  if (!force && previous?.preset === opts.preset && previous.opacity === opacity
      && previous.active === active && previous.wireframe === wireframe) {
    if (values.some((v, i) => v !== adjustment.value[i])) {
      adjustment.value = values;
      modelScene.queueRender();
    }
    return;
  }
  adjustment.value = values;

  if (previous?.wireframe !== wireframe) syncWireframeDrawRanges(model.interleaved, wireframe);
  for (const mat of model.materials) {
    if (!snapshots.has(mat)) {
      snapshots.set(mat, {
        color: { r: mat.color.r, g: mat.color.g, b: mat.color.b },
        opacity: mat.opacity ?? 1,
        wireframe: mat.wireframe,
        transparent: Boolean(mat.transparent),
        depthWrite: mat.depthWrite,
        alphaTest: mat.alphaTest,
        roughness: mat.roughness,
        roughnessMap: mat.roughnessMap,
        metalness: mat.metalness,
        emissive: mat.emissive
          ? { r: mat.emissive.r, g: mat.emissive.g, b: mat.emissive.b }
          : undefined,
        physical: {
          transmission: mat.transmission,
          clearcoat: mat.clearcoat,
          sheen: mat.sheen,
          iridescence: mat.iridescence,
        },
        onBeforeCompile: mat.onBeforeCompile,
        customProgramCacheKey: mat.customProgramCacheKey,
        programKey: mat.customProgramCacheKey(),
        clay: false,
        adjusted: false,
        adjustment,
      });
    }

    const snap = snapshots.get(mat)!;
    if (opts.preset === "original" || opts.preset === "contrast" || opts.preset === "mono") {
      mat.color.setRGB(snap.color.r, snap.color.g, snap.color.b);
    } else if (opts.preset === "clay") {
      const tint = PRESET_TINT.clay;
      mat.color.setRGB(tint.r, tint.g, tint.b);
    } else {
      const tint = PRESET_TINT[opts.preset];
      mat.color.setRGB(
        snap.color.r * tint.r,
        snap.color.g * tint.g,
        snap.color.b * tint.b,
      );
    }

    const clay = opts.preset === "clay";
    const transparent = opacity < 1 || snap.transparent;
    const programChanged = snap.clay !== clay || snap.adjusted !== active || (active && snap.adjustment !== adjustment);
    const nextWireframe = wireframe || snap.wireframe;
    // The wireframe draw mode only changes the shader for flat shading.
    const shaderChanged = programChanged || mat.transparent !== transparent
      || (mat.flatShading && mat.wireframe !== nextWireframe);
    if (programChanged) {
      snap.adjustment = adjustment;
      snap.adjusted = active;
      if (clay || active) {
        // Keep texture/vertex alpha for cut-out leaves, fences, etc., while
        // replacing their RGB with a neutral color. Removing map loses alpha.
        mat.onBeforeCompile = function (shader, renderer) {
          snap.onBeforeCompile.call(this, shader, renderer);
          const chunk = "#include <color_fragment>";
          let color = chunk;
          if (clay) color += "\ndiffuseColor.rgb = diffuse;";
          if (active) {
            shader.uniforms.trivorAdjust = adjustment;
            shader.fragmentShader = ADJUST_ALBEDO + shader.fragmentShader;
            color += "\ndiffuseColor.rgb = trivorAlbedo(diffuseColor.rgb);";
          }
          shader.fragmentShader = shader.fragmentShader.replace(chunk, color);
        };
        mat.customProgramCacheKey = () => `${snap.programKey}|trivor-color-v2-${clay}-${active}`;
      } else {
        mat.onBeforeCompile = snap.onBeforeCompile;
        mat.customProgramCacheKey = snap.customProgramCacheKey;
      }
    }
    if (snap.clay !== clay) {
      if (snap.roughness !== undefined) {
        mat.roughness = clay ? 0.9 : snap.roughness;
        mat.roughnessMap = clay ? null : snap.roughnessMap;
        mat.metalness = clay ? 0 : snap.metalness;
      }
      if (snap.emissive) {
        const c = snap.emissive;
        mat.emissive.setRGB(clay ? 0 : c.r, clay ? 0 : c.g, clay ? 0 : c.b);
      }
      for (const key of ["transmission", "clearcoat", "sheen", "iridescence"] as const) {
        const original = snap.physical[key];
        if (original !== undefined) mat[key] = clay ? 0 : original;
      }
      snap.clay = clay;
    }

    mat.wireframe = nextWireframe;
    mat.transparent = transparent;
    mat.opacity = opacity * snap.opacity;
    mat.depthWrite = opacity < 1 ? false : snap.depthWrite;
    // Fade masked materials without discarding their entire surface when the
    // requested opacity drops below their original alpha-test threshold.
    mat.alphaTest = snap.alphaTest * opacity;
    if (shaderChanged) mat.needsUpdate = true;
  }

  // Record synchronously: an old render wait must not repopulate the cache
  // after a model switch, or race a newer slider change.
  applied.set(root, { preset: opts.preset, opacity, active, adjustment, wireframe });
  modelScene.queueRender();
}
