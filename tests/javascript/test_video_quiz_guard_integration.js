"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Reuse the independent review's real-driver/content fixture connection. Only
// test registration is suppressed; both production scripts load unchanged.
function loadFixture(name) {
  const filename = path.join(__dirname, name);
  const sandbox = {
    URL, module: { exports: {} }, __dirname, console, setTimeout, clearTimeout,
    require: id => id === "node:test" ? () => {} : require(id)
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(filename, "utf8") +
    "\nglobalThis.fixtureForReview = fixture;", sandbox, { filename });
  return sandbox.fixtureForReview;
}
const content = loadFixture("test_content_video_quiz.js");
const driver = loadFixture("test_playback_driver.js");

function link(c, d) {
  const document = d.context.document.querySelectorAll("iframe")[0].contentDocument;
  document.title = "";
  document.querySelector = () => null;
  const middle = {
    location: new URL("https://mooc1.chaoxing.com/knowledge/cards"),
    document, parent: d.context, top: d.context
  };
  c.context.top = d.context;
  c.context.parent = middle;
}
function mutateAt(c, phase, callback) {
  const send = c.context.chrome.runtime.sendMessage;
  c.context.chrome.runtime.sendMessage = (request, reply) => {
    if (request.type === phase) callback();
    send(request, reply);
  };
}

for (const phase of ["health", "solve"]) {
  test("real driver blocks a newly appearing intermediate frame risk before " + phase, async () => {
    const d = driver({ oneVideoTask: true }), c = content();
    link(c, d);
    mutateAt(c, phase, () => d.immediateWarning("异常学习", { inFrame: true }));
    await c.api.run();
    assert.equal(c.submits, 0);
    assert.deepEqual(Array.from(c.selections), []);
    assert.equal(d.context.__afkPlaybackRuntime.quizAllowed(), false);
  });

  test("real driver preserves a user stop after storage write failure before " + phase, async () => {
    const d = driver({ oneVideoTask: true }), c = content();
    link(c, d);
    d.context.sessionStorage.setItem = () => { throw Error("QuotaExceededError"); };
    mutateAt(c, phase, () => d.stop());
    await c.api.run();
    assert.equal(d.context.__afkPlaybackRuntime.status().playbackStopped, true);
    assert.equal(c.submits, 0);
    assert.deepEqual(Array.from(c.selections), []);
    assert.equal(d.context.__afkPlaybackRuntime.quizAllowed(), false);
  });
}

test("real content retains a trusted manual choice on the following poll", async () => {
  let touched = false;
  const c = content({ onSolve(env) {
    if (touched) return;
    touched = true;
    env.inputs[0].checked = true;
    env.root.listeners.get("input")?.({ isTrusted: true });
  } });
  await c.api.run();
  c.advance(10000);
  await c.api.run();
  assert.equal(c.inputs[0].checked, true);
  assert.equal(c.submits, 0);
  assert.equal(c.calls.filter(call => call.type === "solve").length, 1);
});

test("real driver pauses the currently playing second media during quiz processing", () => {
  const d = driver({ twoVideos: true });
  d.video.paused = true;
  d.secondVideo.paused = false;
  d.secondVideo.currentTime = 15;
  d.context.__afkVideoQuizPending = true;
  d.run();
  assert.equal(d.video.paused, true);
  assert.equal(d.secondVideo.paused, true);
});

test("real content does not retry an unknown result after parent hash navigation", async () => {
  const c = content({ unknownSubmission: true });
  await c.api.run();
  c.top.location.hash = "#quiz-panel";
  await c.api.run();
  assert.equal(c.submits, 1);
  assert.equal(c.calls.filter(call => call.type === "solve").length, 1);
});
