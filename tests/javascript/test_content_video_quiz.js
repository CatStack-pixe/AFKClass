"use strict";
const test = require.main === module ? require("node:test") : () => {};
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../extension/content.js"), "utf8");
const questionPolicySource = fs.readFileSync(
  path.join(__dirname, "../../extension/question_policy.js"), "utf8");
const marker = '  if (window === window.top) {\n    const panel = document.createElement("div");';
assert.equal(source.split(marker).length, 2);
const instrumented = source.replace(marker, `
  globalThis.__contentTest = {
    run, render, startVideoText, health,
    refreshPageAccess: () => refreshPageAccess(),
    setScope(value) { scope = value; },
    summary: () => ({ ...summary }),
    frameState(key, value) { frameStates.set(key, value); }
  };
  return;
` + marker);
const TOP = "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456&chapterId=789";
const VIDEO = "https://mooc1.chaoxing.com/ananas/modules/video/index.html";
module.exports = { instrumented };

test("default question policy leaves chapter homework for the user", () => {
  const context = vm.createContext({});
  vm.runInContext(questionPolicySource, context, { filename: "question_policy.js" });
  assert.equal(context.__afkQuestionPolicy.chapterHomework, false);
  assert.equal(context.__afkQuestionPolicy.videoQuiz, true);
  assert.equal(context.__afkQuestionPolicy.videoQuizRandomSingleChoice, true);
});

function fixture(options = {}) {
  let now = 100000, reason = null, closed = false, number = 0, changed = 0;
  const calls = [], writes = [], selections = [];
  const controls = { ...options };
  class Node {
    constructor() { this.isConnected = true; this.listeners = new Map(); }
    querySelectorAll() { return []; }
    getClientRects() { return this.isConnected ? [{}] : []; }
    addEventListener(type, listener) { this.listeners.set(type, listener); }
    removeEventListener(type) { this.listeners.delete(type); }
  }
  class Input extends Node {
    constructor(index) {
      super();
      this.index = index;
      this.checked = controls.preselectedIndex === index;
      this.value = "";
    }
    click() {
      selections.push(this.index);
      if (controls.multiple) this.checked = !this.checked;
      else { inputs.forEach(input => { input.checked = false; }); this.checked = true; }
      controls.onSelection?.(f);
    }
  }
  let root, inputs, button;
  let submits = 0;
  const media = { paused: false, ended: false };
  function resetQuestion() {
    root = new Node();
    inputs = [new Input(0), new Input(1)];
    button = { click() {
      submits++;
      if (!controls.unknownSubmission) closed = true;
      controls.onSubmit?.(f);
    } };
  }
  resetQuestion();
  const document = {
    title: "", querySelectorAll: selector => selector === "video" ? [media] : [],
    querySelector: () => null
  };
  const top = {
    location: new URL(TOP), document: { title: "", querySelectorAll: () => [] },
    sessionStorage: {},
    __afkPlaybackControl: { create: () => ({ reason: () => reason }) },
    __afkPlaybackRuntime: { faceRequired: () => false, quizAllowed: () => !reason },
    __afkCoursePolicy: { isExcluded: () => false }
  };
  top.parent = top;
  const scope = { tab: 7, frame: 4, parentChapterCertified: true, answerScope: "course:123/chapter:789" };
  const adapter = {
    matchesPage: () => true,
    snapshot() {
      if (closed) return null;
      const mappings = inputs.map((input, index) => ({
        id: `video-${index}`, text: index ? "B、2" : "A、1", input,
        identity: { index, value: "" }
      }));
      const question = {
        id: "videoquiz-item-0", type: controls.type || (controls.multiple ? "multiple" : "single"),
        stem: `合成测试题 ${number}/${changed}`, options: mappings.map(({ id, text }) => ({ id, text })),
        complete: true, images: [], context: ""
      };
      const item = { container: root, mappings, question, signature: JSON.stringify(question) };
      return {
        kind: "videoQuiz", root, containers: [root], questions: [item], media,
        revision: JSON.stringify({ page: VIDEO, question }), page: VIDEO, cancelled: false
      };
    },
    submissionButton(original) { return original.root === root && !closed ? button : null; },
    submissionSucceeded(original) { return closed && original.root === root; },
    recordRandomChoice() { return true; }
  };
  class Clock extends Date { static now() { return now; } }
  const context = vm.createContext({
    URL, Date: Clock, document, location: new URL(VIDEO),
    Math: Object.assign(Object.create(Math), { random: () => 0.5 }),
    Element: Node, HTMLInputElement: Input, HTMLButtonElement: class {},
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    __afkQuestionPolicy: {
      videoQuiz: true, chapterHomework: true,
      videoQuizRandomSingleChoice: controls.randomVideoSingleChoice === true
    },
    setTimeout(callback, delay) {
      if (delay === 500 || delay === 5000) {
        return setTimeout(() => { now += delay; callback(); }, 0);
      }
      return setTimeout(callback, delay);
    },
    clearTimeout, Event: class {},
    __afkCoursePolicy: { isExcluded: () => false }, __afkVideoQuizAdapter: adapter,
    chrome: {
      runtime: {
        sendMessage(request, callback) {
          calls.push(JSON.parse(JSON.stringify(request)));
          if (request.type === "videoQuizScope") {
            controls.onScope?.(f);
            return callback(Object.hasOwn(controls, "scopeReply") ? controls.scopeReply :
              { status: "ready", scope });
          }
          if (request.type === "health") return callback({ status: controls.healthStatus || "ready", scope });
          if (request.type === "solve") {
            controls.onSolve?.(f);
            return callback(controls.pending ? { status: "pending", job_id: "fixture-job" } :
              controls.answer || { status: "approve", answer: ["video-1"], source: controls.source || "script" });
          }
          return callback(controls.answer || {
            status: "approve", answer: ["video-1"], source: controls.source || "ai"
          });
        }
      },
      storage: { local: { set(record, callback) { writes.push(record); callback?.(); } } }
    }
  });
  context.window = context;
  context.parent = top;
  context.top = top;
  vm.runInContext(instrumented, context, { filename: "content.js" });
  const f = {
    api: context.__contentTest, context, top, controls, calls, writes, selections,
    get root() { return root; }, get inputs() { return inputs; }, get submits() { return submits; },
    stop(value = "userStopped") { reason = value; },
    replaceInput() { inputs[1] = new Input(1); },
    changeQuestion() { changed++; },
    nextQuestion() { number++; closed = false; resetQuestion(); },
    setRandom(value) { context.Math.random = () => value; },
    advance(ms) { now += ms; }
  };
  f.api.setScope(scope);
  return f;
}

for (const source of ["script", "ai"]) {
  test("video quiz uses existing reviewed answer flow and normal selection: " + source, async () => {
    const f = fixture({ source });
    await f.api.run();
    assert.deepEqual(f.selections, [1]);
    assert.equal(f.submits, 1);
    assert.equal(f.api.summary().state, "视频弹题已关闭");
    assert.equal(f.api.summary()[source === "script" ? "scriptApproved" : "aiApproved"], 1);
    const question = f.calls.find(call => call.type === "solve").question;
    assert.equal(question.complete, true);
    assert.deepEqual(question.options.map(option => option.id), ["video-0", "video-1"]);
  });
}

test("configured in-video single choice selects one uniform random option without AI", async () => {
  const f = fixture({ randomVideoSingleChoice: true, type: "single" });
  f.setRandom(0.75);
  await f.api.run();
  assert.deepEqual(f.selections, [1]);
  assert.equal(f.inputs[1].checked, true);
  assert.equal(f.submits, 1);
  assert.equal(f.calls.some(call => call.type === "solve"), false);
  assert.equal(f.api.summary().randomSelected, 1);
  assert.equal(f.api.summary().scriptApproved, 0);
  assert.equal(f.api.summary().aiApproved, 0);
});

test("configured random selection submits a unique preselected answer without replacing it", async () => {
  const f = fixture({
    randomVideoSingleChoice: true, type: "single", preselectedIndex: 0
  });
  f.context.Math.random = () => { throw new Error("A preselected answer must be retained"); };
  await f.api.run();
  assert.deepEqual(f.selections, []);
  assert.equal(f.inputs[0].checked, true);
  assert.equal(f.submits, 1);
  assert.equal(f.api.summary().approved, 1);
  assert.deepEqual(f.calls.map(call => call.type), ["videoQuizScope"]);
});

test("trusted manual ownership takes precedence over a preselected random answer", async () => {
  const f = fixture({
    randomVideoSingleChoice: true, preselectedIndex: 0,
    onScope(env) { env.root.listeners.get("input")?.({ isTrusted: true }); }
  });
  await f.api.run();
  await f.api.run();
  assert.deepEqual(f.selections, []);
  assert.equal(f.submits, 0);
  assert.equal(f.api.summary().state, "已手动接管，保留当前选择");
});

test("platform input events during the assistant's selection click do not claim manual ownership", async () => {
  const f = fixture({
    randomVideoSingleChoice: true,
    onSelection(env) {
      env.root.listeners.get("input")?.({ isTrusted: true });
      env.root.listeners.get("change")?.({ isTrusted: true });
    }
  });
  await f.api.run();
  assert.deepEqual(f.selections, [1]);
  assert.equal(f.submits, 1);
  assert.equal(f.api.summary().state, "视频随堂题已关闭");
});

test("configured random selection does not handle multi-select video questions", async () => {
  const f = fixture({
    randomVideoSingleChoice: true, type: "multiple", multiple: true,
    answer: { status: "hold", source: "ai" }
  });
  await f.api.run();
  assert.deepEqual(f.selections, []);
  assert.equal(f.submits, 0);
  assert.equal(f.api.summary().randomSelected || 0, 0);
});

test("pending video quiz jobs retain the existing poll and review gate", async () => {
  const f = fixture({ pending: true });
  await f.api.run();
  assert.equal(f.calls.filter(call => call.type === "poll").length, 1);
  assert.equal(f.submits, 1);
});

for (const change of ["hold", "unknown answer", "parent navigation", "parent replacement",
  "manual stop", "question changed", "input replaced", "trusted input"]) {
  test("video quiz keeps the question untouched after " + change, async () => {
    const f = fixture({
      answer: change === "hold" ? { status: "hold" } :
        change === "unknown answer" ? { status: "approve", answer: ["outside"] } : undefined,
      onSolve(env) {
        if (change === "parent navigation") env.top.location.href = TOP + "&chapterId=999";
        if (change === "parent replacement") env.top.document = { title: "", querySelectorAll: () => [] };
        if (change === "manual stop") env.stop();
        if (change === "question changed") env.changeQuestion();
        if (change === "input replaced") env.replaceInput();
        if (change === "trusted input") env.root.listeners.get("input")?.({ isTrusted: true });
      }
    });
    await f.api.run();
    assert.equal(f.submits, 0);
    assert.equal(f.selections.length, 0);
  });
}

test("distinct questions in the same video each get one reviewed submission", async () => {
  const f = fixture();
  await f.api.run();
  f.nextQuestion();
  await f.api.run();
  assert.equal(f.submits, 2);
  assert.equal(f.calls.filter(call => call.type === "solve").length, 2);
});

test("an unknown video submission result never repeats its click", async () => {
  const f = fixture({ unknownSubmission: true });
  await f.api.run();
  assert.equal(f.api.summary().state, "提交结果未确认，保留待检查");
  await f.api.run();
  assert.equal(f.submits, 1);
  assert.equal(f.calls.filter(call => call.type === "solve").length, 1);
});

test("a top hash change cannot repeat an unknown video submission", async () => {
  const f = fixture({ unknownSubmission: true });
  await f.api.run();
  f.top.location.hash = "later-ui-state";
  await f.api.run();
  assert.equal(f.submits, 1);
  assert.equal(f.calls.filter(call => call.type === "solve").length, 1);
});

test("trusted input keeps manual ownership of the same video question across later polls", async () => {
  const f = fixture({ onSolve(env) {
    env.inputs[0].checked = true;
    env.root.listeners.get("input")?.({ isTrusted: true });
  } });
  await f.api.run();
  f.controls.onSolve = null;
  f.top.location.hash = "manual-selection";
  await f.api.run();
  assert.equal(f.submits, 0);
  assert.equal(f.calls.filter(call => call.type === "solve").length, 1);
  assert.equal(f.inputs[0].checked, true);
  assert.equal(f.api.summary().state, "已手动接管，保留当前选择");
  f.nextQuestion();
  await f.api.run();
  assert.equal(f.submits, 1);
});

test("multiple video choices use normal input clicks and verify the final selection", async () => {
  const f = fixture({ multiple: true,
    answer: { status: "approve", answer: ["video-0", "video-1"], source: "script" } });
  await f.api.run();
  assert.deepEqual(f.selections, [0, 1]);
  assert.equal(f.submits, 1);
});

test("a platform rerender during a normal selection cancels the submit", async () => {
  const f = fixture({ onSelection(env) { env.changeQuestion(); } });
  await f.api.run();
  assert.equal(f.submits, 0);
});

test("only fresh video review states pause the top playback driver", () => {
  const f = fixture();
  f.context.top = f.context;
  const key = "afk-course:7:4";
  f.api.frameState(key, {
    kind: "videoQuiz", updated: 100000, total: 1, state: "处理中"
  });
  f.api.render();
  assert.equal(f.context.__afkVideoQuizPending, true);
  f.advance(25001);
  f.api.render();
  assert.equal(f.context.__afkVideoQuizPending, false);
});

test("the user question policy can pause video solving before it starts", async () => {
  const f = fixture();
  f.context.__afkQuestionPolicy = { videoQuiz: false, chapterHomework: false };
  await f.api.run();
  assert.equal(f.calls.filter(call => call.type === "solve").length, 0);
  assert.equal(f.submits, 0);
});

test("chapter homework can be disabled without disabling in-video quiz assistance", async () => {
  const f = fixture({ source: "script" });
  f.context.__afkQuestionPolicy = {
    videoQuiz: true, chapterHomework: false,
    videoQuizRandomSingleChoice: false
  };
  await f.api.run();
  assert.equal(f.calls.filter(call => call.type === "solve").length, 1);
  assert.equal(f.submits, 1);
});

test("manual chapter homework never solves, selects, submits, or holds video navigation", async () => {
  const f = fixture();
  f.context.__afkQuestionPolicy = { videoQuiz: true, chapterHomework: false };
  f.context.__afkVideoQuizAdapter.matchesPage = () => false;
  f.context.location = new URL(
    "https://mooc1.chaoxing.com/work/doHomeWorkNew?knowledgeid=789");
  f.context.document.title = "章节测验";
  f.context.top = f.context;
  f.context.__afkHomeworkPending = true;
  await f.api.run();
  f.api.render();
  assert.equal(f.calls.some(call => ["solve", "poll"].includes(call.type)), false);
  assert.deepEqual(f.selections, []);
  assert.equal(f.submits, 0);
  assert.equal(f.api.summary().total, 0);
  assert.equal(f.context.__afkHomeworkPending, false);
});

for (const outcome of ["hold", "unknown submission"]) {
  test("unresolved video quizzes keep the playback driver paused after " + outcome, async () => {
    const f = fixture(outcome === "hold" ? { answer: { status: "hold" } } :
      { unknownSubmission: true });
    await f.api.run();
    assert.equal(f.api.summary().quizBlocking, true);
    f.context.top = f.context;
    f.api.render();
    assert.equal(f.context.__afkVideoQuizPending, true);
    assert.equal(f.context.__afkHomeworkPending, true);
  });
}
