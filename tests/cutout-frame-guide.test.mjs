import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function fixture() {
  let timerId = 0;
  const timers = new Map();
  const measurements = [];
  class Element extends EventTarget {
    loaded = true;
    style = {};
    classes = new Set(["hidden"]);
    classList = { add: (name) => this.classes.add(name), remove: (name) => this.classes.delete(name) };
    setAttribute() {}
    appendChild(child) { this.child = child; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 300 }; }
  }
  let current = new Element();
  const host = new Element();
  const exports = {};
  const source = readFileSync(new URL("../src/cutout-frame-guide.ts", import.meta.url), "utf8");
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports,
    require(id) {
      if (id === "./cutout-export") return { DEFAULT_CUTOUT_OPTIONS: { maxLongEdge: 2048, paddingPx: 16 } };
      if (id === "./cutout-display-capture") return { measureCutoutFrameBounds: (viewer) => new Promise((resolve, reject) => measurements.push({ viewer, resolve, reject })) };
      throw Error(`Unexpected import: ${id}`);
    },
    document: { createElement: () => new Element() }, window: { addEventListener() {} },
    setTimeout: (callback) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id) => timers.delete(id),
  });
  const guide = new exports.CutoutFrameGuide(host, { getModelViewer: () => current });
  const flushTimers = () => { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } };
  const resolve = async (index, minX = 20) => {
    measurements[index].resolve({ minX, minY: 20, maxX: minX + 39, maxY: 59, frameWidth: 400, frameHeight: 300 });
    await new Promise(setImmediate);
  };
  return { guide, original: current, overlay: host.child, measurements, timers, flushTimers, resolve,
    replace: () => { current = new Element(); return current; } };
}

test("scrubbing invalidates in-flight bounds immediately and coalesces the latest pending measurement", async () => {
  const f = fixture();
  f.guide.setVisible(true); f.flushTimers();
  assert.equal(f.measurements.length, 1);
  f.guide.scheduleUpdate(0); f.flushTimers();
  f.guide.scheduleUpdate(0); f.flushTimers();
  assert.equal(f.measurements.length, 1, "keep only one readback in flight");
  await f.resolve(0, 20);
  assert.equal(f.overlay.style.left, undefined, "stale bounds must not be painted");
  assert.equal(f.measurements.length, 2, "the last seek cannot be dropped while busy");
  await f.resolve(1, 160);
  assert.ok(parseFloat(f.overlay.style.left) > 150, "the final pose determines the guide");
  assert.equal(f.overlay.classes.has("hidden"), false);
  assert.equal(f.measurements.length, 2);
  assert.equal(f.timers.size, 0, "no background polling after the latest result");
});

test("a newer debounce request invalidates readback without bypassing its timer", async () => {
  const f = fixture();
  f.guide.setVisible(true); f.flushTimers();
  f.guide.scheduleUpdate(120);
  await f.resolve(0);
  assert.equal(f.overlay.style.left, undefined);
  assert.equal(f.measurements.length, 1, "wait for the newest debounce to expire");
  f.flushTimers();
  assert.equal(f.measurements.length, 2);
  await f.resolve(1, 100);
  assert.ok(parseFloat(f.overlay.style.left) > 90);
});

test("hide/cancel discards queued work and does not revive a stale guide", async () => {
  const f = fixture();
  f.guide.setVisible(true); f.flushTimers();
  f.guide.scheduleUpdate(0); f.flushTimers();
  f.guide.setVisible(false);
  await f.resolve(0);
  assert.equal(f.measurements.length, 1);
  assert.equal(f.overlay.style.left, undefined);
  assert.equal(f.overlay.classes.has("hidden"), true);
  f.guide.setVisible(true); f.flushTimers();
  f.guide.scheduleUpdate(0); f.flushTimers();
  f.guide.cancelSchedule();
  await f.resolve(1);
  assert.equal(f.measurements.length, 2, "cancel clears a request already queued behind readback");
});

test("failure of stale readback still runs the latest request for a replacement model", async () => {
  const f = fixture();
  f.guide.setVisible(true); f.flushTimers();
  const latest = f.replace();
  f.guide.scheduleUpdate(0); f.flushTimers();
  f.measurements[0].reject(new Error("old scene disposed"));
  await new Promise(setImmediate);
  assert.equal(f.measurements.length, 2);
  assert.equal(f.measurements[1].viewer, latest);
  await f.resolve(1, 120);
  assert.ok(parseFloat(f.overlay.style.left) > 110);
  assert.equal(f.overlay.classes.has("hidden"), false);
});

test("a replacement measurement transfers camera listeners to the current viewer", async () => {
  const f = fixture();
  f.guide.setVisible(true); f.flushTimers();
  await f.resolve(0);
  const latest = f.replace();
  f.guide.scheduleUpdate(0); f.flushTimers();
  await f.resolve(1);
  f.original.dispatchEvent(new Event("camera-change"));
  assert.equal(f.timers.size, 0, "the disposed viewer must no longer schedule measurements");
  latest.dispatchEvent(new Event("camera-change"));
  assert.equal(f.timers.size, 1, "camera input on the refined model updates the guide");
  f.flushTimers();
  assert.equal(f.measurements[2].viewer, latest);
  await f.resolve(2);
});
