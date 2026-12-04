"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const driverPath = path.join(__dirname, "test_playback_driver.js");
const driverRequire = createRequire(driverPath);
const exported = { exports: {} };
vm.runInNewContext(
  fs.readFileSync(driverPath, "utf8") + "\nmodule.exports = { fixture };\n",
  {
    URL, module: exported, exports: exported.exports, __dirname, __filename: driverPath,
    require: name => name === "node:test" ? () => {} : driverRequire(name),
  },
  { filename: driverPath },
);
const { fixture } = exported.exports;

for (const autoPlaying of [false, true]) {
  test(`entry never restarts a pre-completed video, platform autoplay=${autoPlaying}`, () => {
    const f = fixture({
      oneVideoTask: true, pending: true,
      setup({ video, mediaTasks }) {
        mediaTasks[0].classList = { contains: () => true };
        video.currentTime = 31;
        video.paused = !autoPlaying;
      },
    });
    for (let tick = 0; tick < 20; tick++) f.run();
    assert.equal(f.plays, 0, "A completed video must not be adopted or replayed on entry");
    assert.equal(f.video.paused, true, "A platform-autoplayed completed video must be paused");
  });
}

test("an owned video still plays to actual ended after an early completion badge", () => {
  const f = fixture({ oneVideoTask: true, tree: true });
  f.resume();
  f.completeFirstTask();
  for (let tick = 0; tick < 8; tick++) {
    f.video.currentTime++;
    f.run();
  }
  assert.equal(f.video.paused, false);
  assert.deepEqual(Array.from(f.jumps), []);
  assert.equal(f.timers.size, 1);
});

test("a completion badge and real ended inside the task-cache window preserve ended", () => {
  const f = fixture({ oneVideoTask: true, tree: true });
  f.resume();
  f.run();
  f.completeFirstTask();
  f.setChapterCount("1", 0);
  f.video.currentTime = 60;
  f.video.ended = true;
  f.video.paused = true;
  f.run();
  for (let tick = 0; tick < 60; tick++) f.run();
  assert.ok(f.jumps.includes("2"), "The cached pre-completion task must not erase real ended");
});

test("a fully ended video advances after the platform completion wait expires", () => {
  const f = fixture({ oneVideoTask: true, tree: true });
  f.resume();
  f.video.currentTime = f.video.duration;
  f.video.ended = true;
  f.video.paused = true;

  for (let tick = 0; tick < 15; tick++) f.run();
  assert.deepEqual(Array.from(f.jumps), [], "Keep waiting during the platform receipt window");
  assert.equal(f.videoTaskCompleted, false, "Do not forge the platform completion marker");

  f.run();
  assert.match(f.status, /按完整播放继续/);
  assert.equal(f.videoTaskCompleted, false);
  for (let tick = 0; tick < 5 && f.jumps.length === 0; tick++) f.run();
  assert.deepEqual(Array.from(f.jumps), ["2"], f.status);
});

test("an ended media without a task ID cannot be locally acknowledged", () => {
  const f = fixture({ oneVideoTask: true, tree: true });
  const runtime = f.context.__xuexitongAutoNext;
  const result = runtime.decide({
    now: 100000,
    contextKey: "course",
    userStopped: false,
    focus: { lost: false },
    page: {},
    card: { active: 1, total: 1 },
    tree: { nodes: [
      { id: "1", label: "1", count: 1, unfinished: true, current: true },
      { id: "2", label: "2", count: 1, unfinished: true, current: false },
    ] },
    taskPoints: [{ id: "job-1", kind: "video", completed: false }],
    media: {
      key: "media-1", taskId: null, currentTime: 60, paused: true, ended: true,
      failed: false, taskCompleted: false,
    },
  }, runtime.initialMemory());
  assert.equal(result.action.kind, runtime.ACTION.STOP);
  assert.equal(result.action.reason, runtime.STOP_REASON.TASK_CONFIRMATION_UNIDENTIFIED);
  assert.deepEqual(Array.from(result.memory.locallyCompletedTaskIds), []);
});
