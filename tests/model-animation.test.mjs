import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";

function fixture() {
  const frames = new Map();
  let frameId = 0;
  const exports = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL("../src/model-animation.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    exports,
    requestAnimationFrame: (callback) => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: (id) => frames.delete(id),
  });
  class Target extends EventTarget {
    src = "model.glb"; availableAnimations = ["walk", "run"];
    animationName; animationCrossfadeDuration = 300; paused = true;
    timeScale = 1; duration = 0; time = 0; plays = 0; loop = true;
    clipDurations = { walk: 10, run: 4 };
    gate = null;
    get updateComplete() {
      return Promise.resolve(this.gate).then(() => {
        this.duration = this.clipDurations[this.animationName] ?? 0;
        this.time = 0;
      });
    }
    get currentTime() { return this.time; }
    set currentTime(value) {
      const scaled = value * this.timeScale;
      this.time = this.duration ? (this.loop ? scaled % this.duration : Math.min(scaled, this.duration)) : 0;
    }
    play(options) {
      this.plays++;
      this.loop = options?.repetitions !== 1;
      if (this.time === this.duration) this.time = 0;
      this.paused = false;
      this.dispatchEvent(new Event("play"));
    }
    pause() { this.paused = true; this.dispatchEvent(new Event("pause")); }
  }
  const controller = new exports.ModelAnimationController();
  const target = new Target();
  const tick = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(); } };
  return { controller, target, Target, frames, tick };
}
const state = (controller) => JSON.parse(JSON.stringify(controller.state));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

test("bind selects the first clip paused; snapshots are isolated and idle has no animation frame", async () => {
  const { controller, target, frames } = fixture();
  const changes = [];
  const unsubscribe = controller.subscribe((s) => changes.push(s));
  await controller.bind(target);
  assert.deepEqual(state(controller), { names: ["walk", "run"], name: "walk", duration: 10, currentTime: 0, paused: true, speed: 1, locked: false });
  assert.equal(target.animationCrossfadeDuration, 0);
  controller.state.names.push("bad"); changes.at(-1).names.push("bad");
  assert.equal(controller.state.names.length, 2);
  assert.equal(frames.size, 0);
  unsubscribe();
  const count = changes.length;
  controller.setSpeed(2);
  assert.equal(changes.length, count);
});

test("play updates progress; pause removes the frame; seeking is speed-independent and reaches final pose", async () => {
  const { controller, target, frames, tick } = fixture();
  await controller.bind(target);
  controller.setSpeed(2);
  controller.toggle();
  assert.equal(frames.size, 1);
  target.time = 3; tick();
  assert.equal(controller.state.currentTime, 3);
  controller.seek(4);
  assert.equal(target.currentTime, 4, "2x speed must not double seek time");
  assert.equal(target.paused, true);
  assert.equal(target.timeScale, 2);
  assert.equal(frames.size, 0);
  controller.seek(100);
  assert.equal(target.currentTime, 10, "end seek must not loop to frame zero");
  controller.toggle();
  assert.equal(target.currentTime, 0);
  controller.toggle();
  controller.seek(-8);
  assert.equal(controller.state.currentTime, 0);
  controller.seek(NaN); controller.setSpeed(100); controller.setSpeed(Infinity);
  assert.equal(controller.state.speed, 2);
  assert.equal(frames.size, 0);
});

test("clip switch waits for new duration, resets time and preserves playback speed and paused state", async () => {
  const { controller, target } = fixture();
  await controller.bind(target);
  controller.setSpeed(0.5); controller.seek(7); controller.toggle();
  const gate = deferred(); target.gate = gate.promise;
  const selecting = controller.select("run");
  assert.equal(controller.state.locked, true);
  controller.seek(2); controller.toggle(); controller.setSpeed(2);
  assert.equal(target.paused, true);
  gate.resolve(); await selecting;
  assert.equal(controller.state.duration, 4);
  assert.equal(controller.state.currentTime, 0);
  assert.equal(controller.state.speed, 0.5);
  assert.equal(controller.state.paused, false);
  await controller.select("unknown");
  assert.equal(controller.state.name, "run");
  controller.dispose();
});

test("replacement restores matching clip and normalized progress; missing clip and static models stay paused", async () => {
  const { controller, target, Target, frames } = fixture();
  await controller.bind(target); await controller.select("run");
  controller.setSpeed(1.5); controller.seek(3); controller.toggle();
  const next = new Target(); next.clipDurations.run = 8;
  await controller.bind(next, controller.state);
  assert.equal(target.paused, true);
  assert.equal(controller.state.currentTime, 6);
  assert.equal(controller.state.speed, 1.5);
  assert.equal(controller.state.paused, false);
  const noMatch = new Target(); noMatch.availableAnimations = ["walk"];
  await controller.bind(noMatch, controller.state);
  assert.equal(controller.state.name, "walk");
  assert.equal(controller.state.paused, true);
  assert.equal(frames.size, 0);
  const staticModel = new Target(); staticModel.availableAnimations = [];
  await controller.bind(staticModel);
  assert.equal(controller.state.name, null);
  controller.toggle(); controller.seek(2);
  assert.equal(staticModel.plays, 0);
});

test("unbind invalidates unfinished selection and ignores old model playback events", async () => {
  const { controller, target, Target, frames } = fixture();
  const gate = deferred(); target.gate = gate.promise;
  const loading = controller.bind(target);
  controller.unbind();
  const next = new Target(); next.availableAnimations = [];
  await controller.bind(next);
  gate.resolve(); await loading;
  target.play();
  assert.equal(controller.state.name, null);
  assert.equal(frames.size, 0);
});

test("capture locks playback and restores its exact state even on failure", async () => {
  const { controller, target, frames } = fixture();
  await controller.bind(target); controller.setSpeed(2); controller.seek(3); controller.toggle();
  await assert.rejects(controller.withFrozen(async () => {
    assert.equal(controller.state.locked, true);
    assert.equal(target.paused, true);
    assert.equal(frames.size, 0);
    controller.toggle(); controller.seek(7); controller.setSpeed(0.25);
    await controller.select("run");
    assert.equal(target.currentTime, 3);
    throw new Error("capture failed");
  }), /capture failed/);
  assert.equal(controller.state.locked, false);
  assert.equal(controller.state.currentTime, 3);
  assert.equal(controller.state.speed, 2);
  assert.equal(controller.state.paused, false);
  controller.dispose();
  assert.equal(frames.size, 0);
});

test("model replacement during capture prevents resuming the old model or overwriting the new one", async () => {
  const { controller, target, Target } = fixture();
  await controller.bind(target); controller.toggle();
  const gate = deferred();
  const capture = controller.withFrozen(async () => { await gate.promise; });
  await Promise.resolve();
  const next = new Target();
  await controller.bind(next);
  const plays = target.plays;
  gate.resolve(); await capture;
  assert.equal(target.plays, plays);
  assert.equal(target.paused, true);
  assert.equal(next.paused, true);
  assert.equal(controller.state.name, "walk");
});


test("zero-duration clips remain paused and do not create a progress loop", async () => {
  const { controller, target, Target, frames } = fixture();
  await controller.bind(target);
  controller.toggle();
  const zero = new Target(); zero.clipDurations.walk = 0;
  await controller.bind(zero, controller.state);
  controller.toggle();
  assert.equal(controller.state.duration, 0);
  assert.equal(controller.state.paused, true);
  assert.equal(frames.size, 0);
});


test("a failed selection rejects for the caller and leaves controls unlocked and paused", async () => {
  const { controller, target, frames } = fixture();
  await controller.bind(target);
  controller.toggle();
  target.gate = Promise.reject(new Error("animation update failed"));
  await assert.rejects(controller.select("run"), /animation update failed/);
  assert.equal(controller.state.locked, false);
  assert.equal(controller.state.paused, true);
  assert.equal(frames.size, 0);
  target.gate = null;
  await controller.select("walk");
  assert.equal(controller.state.duration, 10);
  controller.toggle();
  assert.equal(controller.state.paused, false);
  controller.dispose();
});

test("an old selection rejected after unbind cannot fail or modify the replacement model", async () => {
  const { controller, target, Target, frames } = fixture();
  await controller.bind(target);
  let reject;
  target.gate = new Promise((_, fail) => { reject = fail; });
  const selection = controller.select("run");
  controller.unbind();
  const next = new Target();
  await controller.bind(next);
  const before = state(controller);
  reject(new Error("disposed animation update"));
  await assert.doesNotReject(selection);
  assert.deepEqual(state(controller), before);
  assert.equal(next.paused, true);
  assert.equal(frames.size, 0);
});
