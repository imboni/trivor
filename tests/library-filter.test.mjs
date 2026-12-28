import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const exports = {};
const source = readFileSync(new URL("../src/library-filter.ts", import.meta.url), "utf8");
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports });
const { filterLibrary, updateRecent } = exports;

const models = Object.freeze([
  { path: "/Rail/北京/Express_Train.glb", name: "列车 #1", format: "glb", file_size: 101 },
  { path: "/Rail/南京/Express_Train.glb", name: "列车 #2", format: "glb", file_size: 102 },
  { path: "/Box/Cafe\u0301/模型 [1]", name: "BÉTA", format: "gltf", file_size: 103 },
]);
const search = (query, recent = null) => Array.from(filterLibrary(models, query, recent));

test("search combines literal partial terms across names, extensions and folder paths", () => {
  assert.deepEqual(search(" \t\n "), models);
  assert.deepEqual(search("  #1 \t EXprEss   京　.GLB "), [models[0]]);
  assert.deepEqual(search("train 列车"), models.slice(0, 2));
  assert.deepEqual(search("#1 南京"), []);
  assert.deepEqual(search("[1] .GLTF"), [models[2]]);
  assert.deepEqual(search(".*"), []);
});

test("search matches decomposed macOS names in either Unicode direction", () => {
  assert.deepEqual(search("CAFÉ be\u0301ta"), [models[2]]);
  assert.deepEqual(search("cafe\u0301 BÉTA"), [models[2]]);
});

test("recent-only search preserves history order and skips stale or repeated paths", () => {
  const [first, second, third] = models;
  const history = Object.freeze([third.path, "/gone.glb", second.path, third.path, first.path]);
  assert.deepEqual(search("", []), []);
  assert.deepEqual(search("", history), [third, second, first]);
  assert.deepEqual(search("TRAIN", history), [second, first]);
  assert.deepEqual(search("北京", [second.path]), []);
  assert.equal(search("北京", history)[0], first);
});

test("history moves an exact path to the front, removes duplicates and retains at most 20", () => {
  const history = Object.freeze(["/A.glb", "/a.glb", "/b.glb", "/b.glb"]);
  assert.deepEqual(Array.from(updateRecent(history, "/a.glb")), ["/a.glb", "/A.glb", "/b.glb"]);
  const many = Array.from({ length: 25 }, (_, i) => "/model-" + i + ".glb");
  assert.deepEqual(Array.from(updateRecent(many, many[24])), [many[24], ...many.slice(0, 19)]);
  assert.deepEqual(Array.from(updateRecent([], "/new.glb")), ["/new.glb"]);
});
