import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as THREE from "three";
import {
  BufferGeometry, Group, InterleavedBuffer, InterleavedBufferAttribute, Mesh,
  MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial, Texture,
} from "three";

function loadSource(name, globals = {}, dependencies = {}) {
  const source = readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports,
    require: (id) => {
      if (!(id in dependencies)) throw new Error(`Unexpected import: ${id}`);
      return dependencies[id];
    },
    ...globals,
  });
  return exports;
}

function appearance() {
  return loadSource("model-appearance", {}, {
    "./model-scene-access": { getModelScene: (host) => host.scene },
  });
}

test("scene guides never traverse, remove or dispose imported namesakes and release their own GPU objects", () => {
  const { syncSceneGuides, releaseSceneGuides } = loadSource("scene-guides", {}, {
    three: THREE,
    "./model-scene-access": { getModelScene: (host) => host.scene },
    "./scene-theme": { sceneThemeEpoch: () => 0, readSceneTheme: () => ({
      gridLine: new THREE.Color(), gridMajor: new THREE.Color(),
    }) },
  });
  const host = viewer(new MeshBasicMaterial());
  const model = host.scene.model;
  model.name = "trivor-scene-guides";
  model.children[0].geometry.addEventListener("dispose", () => assert.fail("disposed model geometry"));
  host.scene.getCamera = () => new THREE.PerspectiveCamera();
  host.scene.boundingBox = new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(1, 1, 1));
  host.scene.target.getObjectByName = () => assert.fail("walked the entire model tree");
  const opts = { previewGrid: true, showGuides: false };
  syncSceneGuides(host, opts);
  const owned = host.scene.target.children[1];
  assert.equal(host.scene.target.children[0], model);
  let released = 0;
  owned.children[0].children[0].geometry.addEventListener("dispose", () => released++);
  syncSceneGuides(host, opts);
  assert.equal(host.scene.target.children[1], owned);
  releaseSceneGuides(host);
  releaseSceneGuides(host);
  assert.equal(released, 1);
  assert.deepEqual(host.scene.target.children, [model]);
});

function viewer(...materials) {
  const model = new Group();
  model.add(new Mesh(undefined, materials));
  const target = new Group();
  target.add(model);
  const scene = { model, target, renders: 0, queueRender() { this.renders++; } };
  return { loaded: true, scene };
}

function close(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} != ${expected}`);
}

test("appearance changes only model content and applies to each loaded model", () => {
  const { syncModelAppearance } = appearance();
  const first = new MeshStandardMaterial({ color: 0xffffff });
  const host = viewer(first);
  const guides = new Group();
  guides.name = "trivor-scene-guides";
  const axis = new MeshBasicMaterial({ color: 0xff0000, opacity: 0.7, transparent: true });
  guides.add(new Mesh(undefined, axis));
  host.scene.target.add(guides);

  syncModelAppearance(host, { preset: "warm", opacity: 0.3 });
  close(first.color.r, 1.08);
  close(first.opacity, 0.3);
  assert.deepEqual(axis.color.toArray(), [1, 0, 0]);
  close(axis.opacity, 0.7);

  const next = new MeshStandardMaterial({ color: 0xffffff });
  host.scene.model = viewer(next).scene.model;
  syncModelAppearance(host, { preset: "warm", opacity: 0.3 });
  close(next.color.r, 1.08);
  close(next.opacity, 0.3);

  const other = new MeshStandardMaterial({ color: 0xffffff });
  syncModelAppearance(viewer(other), { preset: "warm", opacity: 0.3 });
  close(other.opacity, 0.3);
});

test("rapid tint and opacity changes restore masked materials without cumulative tint", () => {
  const { syncModelAppearance, resetModelAppearanceCache } = appearance();
  const mat = new MeshStandardMaterial({ color: 0xffffff, alphaTest: 0.5 });
  const host = viewer(mat, mat);
  syncModelAppearance(host, { preset: "warm", opacity: 0.2 });
  close(mat.alphaTest, 0.1);
  assert.equal(mat.transparent, true);
  assert.equal(mat.depthWrite, false);
  syncModelAppearance(host, { preset: "cool", opacity: 0.8 });
  close(mat.color.r, 0.92);
  close(mat.color.b, 1.08);
  resetModelAppearanceCache();
  syncModelAppearance(host, { preset: "original", opacity: 1 });
  assert.deepEqual(mat.color.toArray(), [1, 1, 1]);
  close(mat.alphaTest, 0.5);
  close(mat.opacity, 1);
  assert.equal(mat.transparent, false);
  assert.equal(mat.depthWrite, true);
  const version = mat.version;
  syncModelAppearance(host, { preset: "cool", opacity: 1 });
  assert.equal(mat.version, version, "a simple tint does not recompile the material");
});

test("clay retains texture alpha and restores PBR material fields and shader hooks", () => {
  const { syncModelAppearance } = appearance();
  const map = new Texture();
  const roughnessMap = new Texture();
  const mat = new MeshPhysicalMaterial({
    color: 0x123456, map, roughnessMap, vertexColors: true,
    roughness: 0.2, metalness: 0.8, emissive: 0x112233,
    transmission: 0.8, clearcoat: 1, sheen: 0.4, iridescence: 0.6,
    alphaTest: 0.4, opacity: 0.8, transparent: true, depthWrite: false,
  });
  const color = mat.color.toArray();
  const emissive = mat.emissive.toArray();
  const hook = mat.onBeforeCompile;
  const key = mat.customProgramCacheKey;
  const host = viewer(mat);

  syncModelAppearance(host, { preset: "clay", opacity: 0.5 });
  assert.deepEqual(mat.color.toArray(), [0.82, 0.8, 0.78]);
  assert.deepEqual(mat.emissive.toArray(), [0, 0, 0]);
  assert.equal(mat.metalness, 0);
  assert.equal(mat.roughness, 0.9);
  assert.equal(mat.roughnessMap, null);
  assert.equal(mat.transmission, 0);
  assert.equal(mat.map, map, "base texture alpha remains available");
  assert.equal(mat.vertexColors, true, "vertex alpha remains available");
  const shader = { fragmentShader: "#include <map_fragment>\n#include <color_fragment>\n#include <alphatest_fragment>" };
  mat.onBeforeCompile(shader, {});
  assert.match(shader.fragmentShader, /diffuseColor\.rgb = diffuse;/);
  assert.match(shader.fragmentShader, /#include <alphatest_fragment>/);

  syncModelAppearance(host, { preset: "original", opacity: 1 });
  assert.deepEqual(mat.color.toArray(), color);
  assert.deepEqual(mat.emissive.toArray(), emissive);
  assert.equal(mat.map, map);
  assert.equal(mat.roughnessMap, roughnessMap);
  assert.equal(mat.roughness, 0.2);
  assert.equal(mat.metalness, 0.8);
  assert.equal(mat.transmission, 0.8);
  assert.equal(mat.clearcoat, 1);
  assert.equal(mat.sheen, 0.4);
  assert.equal(mat.iridescence, 0.6);
  assert.equal(mat.onBeforeCompile, hook);
  assert.equal(mat.customProgramCacheKey, key);
  assert.equal(mat.opacity, 0.8);
  assert.equal(mat.depthWrite, false);
});

test("scene preferences migrate legacy guides and validate persisted appearance", () => {
  const values = new Map([["trivor.scene.v1", JSON.stringify({ previewGrid: false, showAxes: true })]]);
  const storage = {
    getItem: (key) => values.get(key),
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  const { SceneOptionsStore } = loadSource("scene-options", { localStorage: storage });
  const legacy = new SceneOptionsStore();
  assert.equal(legacy.get().previewGrid, false);
  assert.equal(legacy.get().showGuides, true);
  assert.equal(legacy.get().colorPreset, "original");
  legacy.set({ modelOpacity: -3, colorPreset: "cool" });
  assert.equal(new SceneOptionsStore().get().modelOpacity, 0);
  assert.equal(new SceneOptionsStore().get().colorPreset, "cool");
  legacy.set({ modelOpacity: NaN, colorPreset: "unknown" });
  assert.equal(legacy.get().modelOpacity, 0);
  assert.equal(legacy.get().colorPreset, "cool");
  legacy.reset();
  assert.equal(values.size, 0);
  assert.equal(new SceneOptionsStore().get().showGuides, false);
});

test("blocked local storage does not prevent scene preference changes", () => {
  const fail = () => { throw new Error("Storage unavailable"); };
  const { SceneOptionsStore } = loadSource("scene-options", {
    localStorage: { getItem: fail, setItem: fail, removeItem: fail },
  });
  const store = new SceneOptionsStore();
  store.set({ colorPreset: "clay", modelOpacity: 0.5 });
  assert.equal(store.get().colorPreset, "clay");
  assert.equal(store.get().modelOpacity, 0.5);
  store.reset();
  assert.equal(store.get().colorPreset, "original");
});

test("texture and vertex colors are adjusted before alpha testing without repeated traversal or recompilation", () => {
  const { syncModelAppearance } = appearance();
  const mat = new MeshStandardMaterial({ map: new Texture(), alphaTest: 0.4, vertexColors: true });
  const host = viewer(mat);
  const hook = mat.onBeforeCompile;
  const original = { preset: "original", opacity: 1 };
  syncModelAppearance(host, { ...original, hue: 60 });
  const shader = { uniforms: {}, fragmentShader: "#include <color_fragment>\n#include <alphatest_fragment>" };
  mat.onBeforeCompile(shader, {});
  assert.match(shader.fragmentShader, /diffuseColor.rgb = trivorAlbedo\(diffuseColor.rgb\);\n#include <alphatest_fragment>/);
  const version = mat.version;
  const traverse = host.scene.model.traverse;
  host.scene.model.traverse = () => assert.fail("slider traversed the model");
  syncModelAppearance(host, { ...original, hue: -180, saturation: 50, lightness: 20 });
  assert.deepEqual([...shader.uniforms.trivorAdjust.value], [-0.5, 1.5, .2, 1]);
  assert.equal(mat.version, version);
  host.scene.model.traverse = traverse;
  syncModelAppearance(host, original);
  assert.equal(mat.onBeforeCompile, hook);
  assert.equal(mat.alphaTest, .4);
});

test("HSL preferences persist within safe limits and reset", () => {
  const data = new Map();
  const { SceneOptionsStore } = loadSource("scene-options", { localStorage: {
    getItem: key => data.get(key), setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k),
  } });
  const store = new SceneOptionsStore();
  store.set({ hue: 360, saturation: -150, lightness: 16.2, colorPreset: "vintage" });
  const saved = new SceneOptionsStore().get();
  assert.deepEqual([saved.hue, saved.saturation, saved.lightness, saved.colorPreset], [180, -100, 16, "vintage"]);
  store.reset();
  assert.equal(new SceneOptionsStore().get().saturation, 0);
});

test("wireframe changes only mesh draw mode and restores the source materials", () => {
  const { canRenderWireframe, syncModelAppearance, resetModelAppearanceCache } = appearance();
  const mat = new MeshPhysicalMaterial({ color: 0xffffff, opacity: 0.8, alphaTest: 0.5 });
  const flat = new MeshStandardMaterial({ flatShading: true });
  const authored = new MeshBasicMaterial({ wireframe: true });
  const host = viewer(mat, flat, authored, mat);
  const guide = new MeshBasicMaterial();
  host.scene.target.add(new Mesh(undefined, guide));
  const mesh = host.scene.model.children[0];
  const geometry = mesh.geometry;
  const opts = { preset: "clay", opacity: .5, hue: 30 };
  syncModelAppearance(host, opts);
  const shader = mat.onBeforeCompile;
  const before = mat.version;
  const beforeFlat = flat.version;
  const renders = host.scene.renders;
  host.scene.model.traverse = () => assert.fail("model was traversed again");
  assert.equal(canRenderWireframe(host), true);
  syncModelAppearance(host, { ...opts, wireframe: true });
  assert.equal(host.scene.renders, renders + 1);
  assert.equal(mat.wireframe, true);
  assert.equal(guide.wireframe, false);
  assert.equal(mat.onBeforeCompile, shader);
  assert.equal(mat.version, before, "smooth shading keeps the same program");
  assert.equal(flat.version, beforeFlat + 1, "Three changes flat shading in wireframe mode");
  assert.equal(mesh.geometry, geometry);
  assert.equal(host.scene.model.children.length, 1);
  syncModelAppearance(host, { ...opts, wireframe: true });
  assert.equal(host.scene.renders, renders + 1, "unchanged settings do not queue a frame");
  syncModelAppearance(host, { ...opts, opacity: .25, hue: -50, wireframe: true });
  assert.equal(mat.wireframe, true);
  close(mat.opacity, .2);
  close(mat.alphaTest, .125);
  resetModelAppearanceCache();
  syncModelAppearance(viewer(mat, authored, flat), { preset: "original", opacity: 1 });
  assert.equal(mat.wireframe, false);
  assert.equal(flat.wireframe, false);
  assert.equal(authored.wireframe, true);
  assert.equal(mat.opacity, .8);
  assert.equal(mat.alphaTest, .5);
});

test("wireframe limits count allocated indices once per geometry across preview replacements", () => {
  const { syncModelAppearance, canRenderWireframe } = appearance();
  const first = new MeshStandardMaterial();
  const host = viewer(first);
  const geometry = host.scene.model.children[0].geometry;
  // Synthetic lengths exercise the 192 MiB estimate without allocating large buffers.
  geometry.index = { array: { length: 3 * 2_097_152 } };
  geometry.setDrawRange(0, 3);
  host.scene.model.add(new Mesh(geometry, first));
  host.loaded = false;
  assert.equal(canRenderWireframe(host), false);
  host.loaded = true;
  assert.equal(canRenderWireframe(host), true);
  const opts = { preset: "warm", wireframe: true, opacity: .7 };
  syncModelAppearance(host, opts);
  assert.equal(first.wireframe, true);
  const detail = new MeshStandardMaterial();
  host.scene.model = viewer(detail).scene.model;
  host.scene.model.add(new Mesh(geometry, detail));
  host.scene.model.children[0].geometry.index = { array: { length: 3 } };
  assert.equal(canRenderWireframe(host), false);
  host.scene.model.traverse = () => assert.fail("wireframe budget was recomputed");
  syncModelAppearance(host, opts, true);
  assert.equal(detail.wireframe, false);
  close(detail.opacity, .7);
  assert.equal(opts.wireframe, true);
  const next = new MeshStandardMaterial();
  host.scene.model = viewer(next).scene.model;
  syncModelAppearance(host, opts, true);
  assert.equal(next.wireframe, true);
});

test("non-indexed interleaved geometry keeps wireframe edges within its vertex count", () => {
  const { syncModelAppearance } = appearance();
  const mat = new MeshStandardMaterial();
  const host = viewer(mat);
  const geometry = new BufferGeometry();
  const data = new InterleavedBuffer(new Float32Array(6 * 7), 7);
  geometry.setAttribute("position", new InterleavedBufferAttribute(data, 3, 0));
  geometry.setDrawRange(3, Infinity);
  host.scene.model.children[0].geometry = geometry;
  const opts = { preset: "original", wireframe: true, opacity: 1 };
  syncModelAppearance(host, opts);
  assert.deepEqual(geometry.drawRange, { start: 3, count: 3 });
  assert.equal(geometry.index, null);
  assert.equal(geometry.attributes.position.data, data);
  syncModelAppearance(host, { ...opts, wireframe: false });
  assert.deepEqual(geometry.drawRange, { start: 3, count: Infinity });
  geometry.setDrawRange(0, 3);
  syncModelAppearance(host, opts);
  assert.deepEqual(geometry.drawRange, { start: 0, count: 3 });
});

test("wireframe survives relaunch, rejects non-booleans and resets off", () => {
  const data = new Map([["trivor.scene.v3", JSON.stringify({ wireframe: "false", hue: 30 })]]);
  const { SceneOptionsStore } = loadSource("scene-options", { localStorage: {
    getItem: key => data.get(key), setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k),
  } });
  const store = new SceneOptionsStore();
  assert.equal(store.get().wireframe, false);
  assert.equal(store.get().hue, 30);
  store.toggle("wireframe");
  store.set({ wireframe: 0, modelOpacity: .6 });
  assert.equal(new SceneOptionsStore().get().wireframe, true);
  assert.equal(new SceneOptionsStore().get().modelOpacity, .6);
  store.reset();
  assert.equal(new SceneOptionsStore().get().wireframe, false);
});
