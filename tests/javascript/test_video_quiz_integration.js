"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createEnvironment, popup, Document, el } = require("./test_video_quiz.js");
const { instrumented } = require("./test_content_video_quiz.js");

function combined(options = {}) {
  let now = 100000, stopReason = null, parentDocument = new Document();
  const records = [], requests = [];
  const intervals = new Map();
  let timerId = 0;
  const controls = { ...options };
  const scope = { tab: 7, frame: 4, parentChapterCertified: true, answerScope: "course:123/chapter:789" };
  class Clock extends Date { static now() { return now; } }
  let env;
  env = createEnvironment({ stem: "合成测试：2 + 2 = 4。", ...options.quiz }, {
    Date: Clock,
    Math: Object.assign(Object.create(Math), { random: () => 0.5 }),
    setTimeout(callback, delay) {
      const fast = delay === 500 || delay === 5000 ||
        (controls.fastLectureTimeouts && delay === 15000);
      return setTimeout(() => {
        if (fast) now += delay;
        callback();
      }, fast ? 0 : delay);
    },
    clearTimeout,
    setInterval(callback) { intervals.set(++timerId, callback); return timerId; },
    clearInterval(id) { intervals.delete(id); },
    chrome: {
      runtime: {
        sendMessage(request, callback) {
          requests.push(JSON.parse(JSON.stringify(request)));
          if (request.type === "videoQuizScope") {
            controls.beforeScopeReply?.(env);
            if (controls.scopeTimeout) return;
            return callback(Object.hasOwn(controls, "scopeReply") ? controls.scopeReply :
              { status: "ready", scope });
          }
          if (request.type === "health") return callback({ status: controls.healthStatus || "ready", scope });
          if (request.type === "lectureStart" || request.type === "lecturePoll") {
            controls.beforeLectureReply?.(env, request);
            if (controls.lectureReply) return controls.lectureReply(request, callback);
            return callback(controls.lecture?.(request) || {
              status: "ready", lecture_id: "a".repeat(64), progress: 100
            });
          }
          controls.beforeReply?.(env);
          callback(controls.solverReply?.(request) || controls.answer || {
            status: "approve", answer: ["videoquiz-option-1"], source: "script"
          });
        }
      },
      storage: {
        onChanged: { addListener() {} },
        local: {
          set(record, callback) { records.push(record); callback?.(); },
          async get(key) { return { [key]: controls.videoQuizEnabled }; },
          async remove() {}
        }
      }
    }
  });
  env.context.__afkQuestionPolicy = {
    videoQuiz: true, chapterHomework: true,
    videoQuizRandomSingleChoice: options.randomVideoSingleChoice === true
  };
  const top = {
    location: new URL("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456&chapterId=789"),
    get document() { return parentDocument; }, sessionStorage: {},
    __afkPlaybackControl: { create: () => ({ reason: () => stopReason }) },
    __afkPlaybackRuntime: { faceRequired: () => false, quizAllowed: () => !stopReason },
    __afkCoursePolicy: { isExcluded: () => false }
  };
  top.parent = top;
  env.context.top = top; env.context.parent = top;
  if (options.videoContext) env.run(fs.readFileSync(
    path.join(__dirname, "../../extension/video_context.js"), "utf8"), "video_context.js");
  const content = options.lifecycle ? instrumented.replace("  return;\n  if (window === window.top)",
    "  if (window === window.top)") : instrumented;
  env.run(content, "content.js");
  env.context.__contentTest.setScope(scope);
  function closeOnSubmit(quiz) {
    let attempts = 0, error = null, invalidTarget = null;
    quiz.root.addEventListener("change", () => {
      if (error) {
        error.remove();
        error = null;
      }
      if (invalidTarget?.getAttribute("aria-invalid") === "true") {
        invalidTarget.removeAttribute("aria-invalid");
        invalidTarget = null;
      }
    });
    quiz.submit.addEventListener("click", () => {
      attempts += 1;
      controls.onPlatformSubmit?.(quiz, attempts);
      if (attempts <= (controls.gradeWrongCount || 0)) {
        if (controls.gradeErrorAttribute) {
          const index = quiz.inputs.findIndex(input => input.checked);
          invalidTarget = controls.gradeErrorTarget === "radio" ?
            quiz.inputs[index] : quiz.title;
          invalidTarget.setAttribute("aria-invalid", "true");
          return;
        }
        error?.remove();
        const message = controls.gradeErrorText || "Wrong choice";
        error = controls.gradeErrorOutside
          ? el("div", { class: "layui-layer-msg" }, message)
          : el("div", { class: "tkTopic_error" }, message);
        if (controls.gradeErrorOutside) env.document.body.append(error);
        else quiz.root.append(error);
        return;
      }
      error?.remove();
      if (!controls.unknownSubmission) quiz.root.style.display = "none";
    });
  }
  closeOnSubmit(env.quiz);
  return Object.assign(env, {
    api: env.context.__contentTest, requests, records, controls, intervals,
    advance(ms = 15000) { now += ms; },
    stop() { stopReason = "userStopped"; },
    replaceParent() { parentDocument = new Document(); },
    next(stem = "合成测试：3 + 3 = 6。") {
      const quiz = popup({ stem });
      env.document.body.append(quiz.root);
      env.quiz = quiz;
      closeOnSubmit(quiz);
    }
  });
}

test("cached video documents restore automation once, using the current browser preference", async () => {
  const env = combined({ lifecycle: true, randomVideoSingleChoice: true, videoQuizEnabled: false });
  const page = (type, persisted = false) => env.context.dispatchEvent({ type, persisted });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    await settle();
    await env.api.run();
    assert.equal(env.quiz.submit.clicks, 0);
    page("pagehide");
    env.controls.videoQuizEnabled = true;
    page("pageshow", false);
    assert.equal(env.intervals.size, 0);
    page("pageshow", true);
    page("pageshow", true);
    await settle();
    await env.api.run();
    assert.equal(env.intervals.size, 1);
    assert.equal(env.quiz.submit.clicks, 1);
  } finally { page("pagehide"); }
});

test("an unavailable answer cache is retried on the same pending page", async () => {
  const env = combined({ answer: { status: "hold", reason: "script_cache_unavailable", retryable: true } });
  await env.api.run();
  assert.equal(env.quiz.submit.clicks, 0);
  env.controls.answer = { status: "approve", source: "script", answer: ["videoquiz-option-1"] };
  env.advance();
  await env.api.run();
  assert.equal(env.quiz.submit.clicks, 1);
});

test("a long queue wait preserves the running job's own solver budget", async () => {
  let polls = 0;
  const env = combined({ solverReply(request) {
    if (request.type === "solve") return { status: "pending", phase: "queued", job_id: "fixture" };
    polls += 1;
    if (polls === 1) {
      env.advance(750000);
      return { status: "pending", phase: "running" };
    }
    env.advance(450000);
    return { status: "approve", source: "ai", answer: ["videoquiz-option-1"] };
  } });
  await env.api.run();
  assert.equal(polls, 2);
  assert.equal(env.quiz.submit.clicks, 1);
});

function recoveringLecture(operation, failure) {
  let failed = false;
  const env = combined({ videoContext: true, fastLectureTimeouts: true,
    lectureReply(request, callback) {
      if (!failed && request.type === operation &&
          (operation === "lecturePoll" || request.purpose === "question")) {
        failed = true;
        if (failure === "timeout") return;
        if (failure === "lastError") {
          env.context.chrome.runtime.lastError = { message: "Synthetic connection failure" };
          callback();
          delete env.context.chrome.runtime.lastError;
          return;
        }
        return callback({ status: "hold", reason: failure, retryable: true });
      }
      callback({ status: failed ? "ready" : "pending",
        lecture_id: "a".repeat(64), progress: failed ? 100 : 40 });
    }
  });
  return env;
}

for (const operation of ["lectureStart", "lecturePoll"]) {
  for (const failure of ["timeout", "lastError",
    "lecture_transport_unavailable", "lecture_owner_lost"]) {
    test(operation + " recovers the same quiz and lecture after " + failure, async () => {
      const env = recoveringLecture(operation, failure);
      await env.api.run();
      assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
      assert.equal(env.quiz.submit.clicks, 0);
      assert.equal(env.api.summary().quizBlocking, true);
      const boundary = env.requests.length;
      const original = env.requests.find(item => item.type === "lectureStart");
      await env.api.run();
      assert.equal(env.requests.length, boundary, "a transient failure has a retry delay");
      env.advance();
      await env.api.run();
      const rebound = env.requests.slice(boundary).find(item => item.type === "lectureStart");
      assert.ok(rebound, "the next cycle must rebind lecture ownership for the untouched quiz");
      assert.equal(rebound.purpose, "question");
      assert.deepEqual(rebound.media, original.media);
      const solves = env.requests.filter(item => item.type === "solve");
      assert.equal(solves.length, 1);
      assert.equal(solves[0].question.lecture_id, "a".repeat(64));
      assert.equal(env.quiz.submit.clicks, 1);
      assert.equal(env.media.currentTime, 1356.601752);
    });
  }
}

for (const response of [
  { status: "hold" },
  { status: "hold", reason: "coverage_incomplete", retryable: true },
  { status: "hold", reason: "lecture_transport_unavailable" },
  { status: "hold", reason: "lecture_owner_lost", retryable: false }
]) {
  test("terminal lecture hold does not retry: " + JSON.stringify(response), async () => {
    const env = combined({ videoContext: true, lecture: () => response });
    await env.api.run();
    const boundary = env.requests.length;
    await env.api.run();
    await env.api.run();
    assert.equal(env.requests.length, boundary);
    assert.equal(env.quiz.submit.clicks, 0);
    assert.equal(env.api.summary().quizBlocking, true);
  });
}

test("an empty lecture reply without a runtime error is not a retry signal", async () => {
  const env = combined({ videoContext: true, lectureReply(request, callback) { callback(); } });
  await env.api.run();
  const boundary = env.requests.length;
  await env.api.run();
  assert.equal(env.requests.length, boundary);
  assert.equal(env.quiz.submit.clicks, 0);
});

test("a terminal lecture hold after rebinding ends the retry", async () => {
  const env = recoveringLecture("lecturePoll", "lastError");
  await env.api.run();
  env.controls.lectureReply = (request, callback) =>
    callback({ status: "hold", reason: "coverage_incomplete" });
  env.advance();
  await env.api.run();
  const boundary = env.requests.length;
  env.advance();
  await env.api.run();
  await env.api.run();
  assert.equal(env.requests.length, boundary);
  assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
  assert.equal(env.quiz.submit.clicks, 0);
});

for (const retryable of [false, true]) {
  test("a model hold never retries lecture preparation or solving: " + retryable, async () => {
    const env = combined({ videoContext: true, answer: {
      status: "hold", source: "ai", reason: "lecture_owner_lost", retryable
    } });
    await env.api.run();
    const boundary = env.requests.length;
    await env.api.run();
    await env.api.run();
    assert.equal(env.requests.length, boundary);
    assert.equal(env.requests.filter(item => item.type === "solve").length, 1);
    assert.equal(env.quiz.submit.clicks, 0);
  });
}

for (const change of ["stop", "source", "parent", "question", "excluded", "manual"]) {
  test("lecture retry preserves the live guard after " + change, async () => {
    const env = recoveringLecture("lecturePoll", "lastError");
    await env.api.run();
    let changed = false;
    env.controls.beforeLectureReply = current => {
      changed = true;
      if (change === "stop") current.stop();
      if (change === "source") current.media.currentSrc += "?changed";
      if (change === "parent") current.replaceParent();
      if (change === "question") current.quiz.title.innerText = "Changed synthetic question";
      if (change === "excluded") current.context.top.__afkCoursePolicy.isExcluded = () => true;
      if (change === "manual") {
        current.quiz.inputs[0].checked = true;
        current.quiz.inputs[0].dispatchEvent({ type: "change", bubbles: true, isTrusted: true });
      }
    };
    env.advance();
    await env.api.run();
    assert.equal(changed, true, "the retry must reach lecture rebinding before the guard changes");
    assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
    assert.equal(env.quiz.submit.clicks, 0);
    if (change === "manual") assert.equal(env.quiz.inputs[0].checked, true);
  });
}

test("manual takeover between lecture retry cycles keeps the user's selection", async () => {
  const env = recoveringLecture("lecturePoll", "lastError");
  await env.api.run();
  env.quiz.inputs[0].checked = true;
  env.quiz.inputs[0].dispatchEvent({ type: "input", bubbles: true, isTrusted: true });
  await env.api.run();
  await env.api.run();
  assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
  assert.equal(env.quiz.submit.clicks, 0);
  assert.equal(env.quiz.inputs[0].checked, true);
  assert.equal(env.api.summary().state, "已手动接管，保留当前选择");
});

test("manual takeover survives a health interruption between lecture retry cycles", async () => {
  const env = recoveringLecture("lecturePoll", "lastError");
  await env.api.run();
  env.controls.healthStatus = "unavailable";
  env.advance();
  await env.api.run();
  env.quiz.inputs[0].checked = true;
  env.quiz.inputs[0].dispatchEvent({ type: "change", bubbles: true, isTrusted: true });
  env.controls.healthStatus = "ready";
  await env.api.run();
  assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
  assert.equal(env.quiz.submit.clicks, 0);
  assert.equal(env.quiz.inputs[0].checked, true);
  assert.equal(env.api.summary().state, "已手动接管，保留当前选择");
});

test("actual video parser waits for full video evidence before requesting a reviewed answer", async () => {
  let calls = 0;
  const env = combined({ videoContext: true, lecture(request) {
    calls++;
    return { status: request.type === "lectureStart" ? "pending" : "ready",
      lecture_id: "a".repeat(64), progress: request.type === "lectureStart" ? 50 : 100 };
  } });
  await env.api.run();
  assert.equal(calls, 3);
  const request = env.requests.find(item => item.type === "solve");
  assert.equal(request.question.lecture_id, "a".repeat(64));
  assert.deepEqual(env.requests.filter(item => item.type === "lectureStart").map(item => item.purpose),
    ["prefetch", "question"]);
  assert.equal(env.quiz.submit.clicks, 1);
  assert.equal(env.media.currentSrc, "https://media.example.test/lesson.mp4");
  assert.equal(env.media.currentTime, 1356.601752);
});

test("a real question promotes its in-flight speculative extraction without losing the request", async () => {
  let release;
  const env = combined({ videoContext: true, lectureReply(request, callback) {
    if (request.purpose === "prefetch") release = callback;
    else callback({ status: "ready", lecture_id: "a".repeat(64), progress: 100 });
  } });
  const speculative = env.api.startVideoText(env.media, "prefetch");
  const solving = env.api.run();
  for (let index = 0; index < 20 && !env.requests.some(item => item.type === "health"); index++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  release({ status: "pending", lecture_id: "a".repeat(64), progress: 50 });
  await speculative;
  await solving;
  assert.deepEqual(env.requests.filter(item => item.type === "lectureStart").map(item => item.purpose),
    ["prefetch", "question"]);
  assert.equal(env.requests.filter(item => item.type === "solve").length, 1);
  assert.equal(env.quiz.submit.clicks, 1);
});

for (const change of ["stop", "source"]) {
  test("in-flight prefetch does not promote a stale question after " + change, async () => {
    let release;
    const env = combined({ videoContext: true, lectureReply(request, callback) { release = callback; } });
    const prefetch = env.api.startVideoText(env.media, "prefetch");
    const solving = env.api.run();
    await new Promise(resolve => setImmediate(resolve));
    if (change === "stop") env.stop();
    else env.media.currentSrc += "?changed";
    release({ status: "pending", lecture_id: "a".repeat(64), progress: 40 });
    await prefetch;
    await solving;
    assert.deepEqual(env.requests.filter(item => item.type === "lectureStart").map(item => item.purpose),
      ["prefetch"]);
    assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
    assert.equal(env.quiz.submit.clicks, 0);
  });
}

for (const change of ["extraction held", "stop", "source", "question", "parent"]) {
  test("video evidence preparation prevents solving after " + change, async () => {
    const env = combined({ videoContext: true,
      lecture: () => change === "extraction held" ? { status: "hold" } : undefined,
      beforeLectureReply(current) {
        if (change === "stop") current.stop();
        if (change === "source") current.media.currentSrc += "?changed";
        if (change === "question") current.quiz.title.innerText = "Changed question";
        if (change === "parent") current.replaceParent();
      }
    });
    await env.api.run();
    assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
    assert.equal(env.quiz.submit.clicks, 0);
  });
}

test("a video extraction that becomes ready after the wait limit can retry the untouched question", async () => {
  let ready = false;
  const env = combined({ videoContext: true, lecture() {
    return { status: ready ? "ready" : "pending", lecture_id: "a".repeat(64), progress: ready ? 100 : 40 };
  } });
  await env.api.run();
  assert.equal(env.requests.filter(item => item.type === "solve").length, 0);
  assert.equal(env.quiz.submit.clicks, 0);
  assert.equal(env.api.summary().quizBlocking, true);
  ready = true;
  env.advance();
  await env.api.run();
  await env.api.run();
  assert.equal(env.requests.filter(item => item.type === "solve").length, 1);
  assert.equal(env.quiz.submit.clicks, 1);
});
test("actual content and parser submit the reviewed empty-value option through the platform button", async () => {
  const env = combined();
  await env.api.run();
  assert.deepEqual(env.quiz.inputs.map(input => input.checked), [false, true]);
  assert.equal(env.quiz.inputs[1].clicks, 1);
  assert.equal(env.quiz.submit.clicks, 1);
  assert.equal(env.api.summary().state, "视频弹题已关闭");
  assert.equal(env.api.summary().scriptApproved, 1);
  assert.equal(env.requests.filter(request => request.type === "solve").length, 1);
});

test("actual parser randomly selects an in-video single choice without invoking AI", async () => {
  const env = combined({
    randomVideoSingleChoice: true,
    quiz: { type: "单选题" },
    answer: { status: "hold", source: "ai" }
  });
  env.context.Math.random = () => 0.75;
  await env.api.run();
  assert.deepEqual(env.quiz.inputs.map(input => input.checked), [false, true]);
  assert.equal(env.quiz.inputs[1].clicks, 1);
  assert.equal(env.quiz.submit.clicks, 1);
  assert.equal(env.requests.some(request => request.type === "solve"), false);
  assert.equal(env.api.summary().randomSelected, 1);
});

for (const healthStatus of ["login_required", "unavailable"]) {
  for (const type of ["单选题", "判断题"]) {
    test(`random ${type} uses fresh scope without bridge, AI or OCR when ${healthStatus}`, async () => {
      const env = combined({
        randomVideoSingleChoice: true, healthStatus, videoContext: true,
        quiz: { type, options: ["A、正确", "B、错误"] }
      });
      env.api.setScope(undefined);
      await env.api.refreshPageAccess();
      await env.api.run();
      assert.equal(env.quiz.submit.clicks, 1);
      assert.deepEqual(env.requests.map(request => request.type), ["videoQuizScope", "videoQuizScope"]);
      assert.equal(env.api.summary().approved, 1);
    });
  }
}

for (const [name, options] of [
  ["hold", { scopeReply: { status: "hold" } }],
  ["missing scope", { scopeReply: { status: "ready" } }],
  ["uncertified parent", { scopeReply: { status: "ready",
    scope: { tab: 7, frame: 4, parentChapterCertified: false, answerScope: "course:123/chapter:789" } } }],
  ["empty answer scope", { scopeReply: { status: "ready",
    scope: { tab: 7, frame: 4, parentChapterCertified: true, answerScope: " " } } }],
  ["different frame", { scopeReply: { status: "ready",
    scope: { tab: 7, frame: 5, parentChapterCertified: true, answerScope: "course:123/chapter:789" } } }],
  ["changed chapter scope", { scopeReply: { status: "ready",
    scope: { tab: 7, frame: 4, parentChapterCertified: true, answerScope: "course:123/chapter:999" } } }],
  ["timeout", { scopeTimeout: true }],
  ["runtime stop", { beforeScopeReply(env) { env.stop(); } }],
  ["excluded course", { beforeScopeReply(env) {
    env.context.__afkCoursePolicy.isExcluded = () => true;
  } }],
  ["parent navigation", { beforeScopeReply(env) { env.context.top.location.hash = "#next"; } }]
]) {
  test("random video selection stops after scope " + name, async () => {
    const env = combined({ randomVideoSingleChoice: true, ...options });
    await env.api.run();
    assert.equal(env.quiz.submit.clicks, 0);
    assert.deepEqual(env.quiz.inputs.map(input => input.clicks), [0, 0]);
    assert.deepEqual(env.requests.map(request => request.type), ["videoQuizScope"]);
  });
}

test("random video selection accepts normal option class changes on initial fill and retry", async () => {
  const env = combined({ randomVideoSingleChoice: true, gradeWrongCount: 1 });
  for (const input of env.quiz.inputs) {
    input.addEventListener("change", () => {
      env.quiz.rows.forEach((row, index) => row.setAttribute("class",
        "ans-videoquiz-opt" + (env.quiz.inputs[index].checked ? " selected" : "")));
      env.quiz.labels.forEach(label => label.querySelector(".tkRadio").setAttribute("class", "tkRadio active"));
    });
  }
  await env.api.run();
  assert.equal(env.quiz.submit.clicks, 2);
  assert.deepEqual(env.quiz.inputs.map(input => input.clicks), [1, 1]);
  assert.equal(env.api.summary().state, "视频随堂题已关闭");
});

for (const [name, change] of [
  ["question", env => { env.quiz.title.innerText = "变化后的完整判断题。"; }],
  ["input", env => {
    const parent = env.quiz.inputs[1].parentElement;
    env.quiz.inputs[1].remove();
    parent.append(el("input", { type: "radio", name: "ans-videoquiz-opt", value: "" }));
  }],
  ["media source", env => { env.media.currentSrc += "?new"; }],
  ["media identity", env => {
    env.media.remove();
    const replacement = el("video", { src: "https://media.example.test/lesson.mp4" });
    replacement.currentSrc = replacement.getAttribute("src");
    env.document.body.append(replacement);
  }],
  ["parent document", env => env.replaceParent()],
  ["parent route", env => { env.context.top.location.hash = "#next"; }],
  ["popup parent", env => env.document.body.append(el("div").append(env.quiz.root))],
  ["submit destination", env => env.quiz.submit.setAttribute("href", "/changed")],
  ["final selection", env => { env.quiz.inputs.forEach(input => { input.checked = false; }); }]
]) {
  test("selection class refresh rejects changed " + name, async () => {
    const env = combined({ randomVideoSingleChoice: true });
    env.quiz.inputs[1].addEventListener("change", () => {
      env.quiz.rows[1].setAttribute("class", "ans-videoquiz-opt selected");
      change(env);
    });
    await env.api.run();
    assert.equal(env.quiz.submit.clicks, 0);
  });
}

test("late explicit wrong feedback reenters the retry gate and submits an untried option", async () => {
  const attempted = [];
  const env = combined({
    randomVideoSingleChoice: true, unknownSubmission: true,
    onPlatformSubmit(quiz) { attempted.push(quiz.inputs.findIndex(input => input.checked)); }
  });
  await env.api.run();
  await env.api.run();
  assert.deepEqual(attempted, [1], "An unknown result must not change the answer");
  const error = el("div", { class: "layui-layer-msg" }, "Wrong choice");
  env.document.body.append(error);
  assert.equal(env.adapter.submissionFailed(env.adapter.snapshot()), true);
  env.controls.unknownSubmission = false;
  env.quiz.inputs[0].addEventListener("change", () => error.remove());
  await env.api.run();
  assert.deepEqual(attempted, [1, 0]);
  assert.equal(env.api.summary().state, "视频随堂题已关闭");
});

test("a preselected judgment answer is submitted first and only changed after explicit wrong feedback", async () => {
  const attempted = [];
  const env = combined({
    randomVideoSingleChoice: true, gradeWrongCount: 1,
    onPlatformSubmit(quiz) { attempted.push(quiz.inputs.findIndex(input => input.checked)); }
  });
  env.quiz.inputs[0].checked = true;
  await env.api.run();
  assert.deepEqual(attempted, [0, 1]);
  assert.deepEqual(env.quiz.inputs.map(input => input.clicks), [0, 1]);
  assert.equal(env.api.summary().state, "视频随堂题已关闭");
});

test("late retry retains every previously submitted option in its history", async () => {
  const attempted = [];
  const env = combined({
    randomVideoSingleChoice: true, gradeWrongCount: 1, unknownSubmission: true,
    quiz: { type: "单选题", options: ["A、first", "B、second", "C、third"] },
    onPlatformSubmit(quiz) { attempted.push(quiz.inputs.findIndex(input => input.checked)); }
  });
  await env.api.run();
  assert.deepEqual(attempted, [1, 2]);
  const error = el("div", { class: "layui-layer-msg" }, "Wrong choice");
  env.document.body.append(error);
  env.controls.unknownSubmission = false;
  env.quiz.inputs[0].addEventListener("change", () => error.remove());
  await env.api.run();
  assert.deepEqual(attempted, [1, 2, 0]);
  assert.equal(env.api.summary().randomSelected, 3);
  assert.equal(env.api.summary().state, "视频随堂题已关闭");
});

for (const change of ["document", "route"]) {
  test("late retry keeps the original parent " + change, async () => {
    const env = combined({ randomVideoSingleChoice: true, unknownSubmission: true });
    await env.api.run();
    env.document.body.append(el("div", { class: "layui-layer-msg" }, "Wrong choice"));
    if (change === "document") env.replaceParent();
    else env.context.top.location.hash = "#next";
    await env.api.run();
    assert.equal(env.quiz.submit.clicks, 1);
    assert.deepEqual(env.quiz.inputs.map(input => input.clicks), [0, 1]);
  });
}

test("a trusted manual choice while awaiting late feedback prevents random reentry", async () => {
  const env = combined({ randomVideoSingleChoice: true, unknownSubmission: true });
  await env.api.run();
  await env.api.run();
  env.quiz.inputs[0].checked = true;
  env.quiz.inputs[1].checked = false;
  const event = new env.context.Event("input", { bubbles: true });
  event.isTrusted = true;
  env.quiz.inputs[0].dispatchEvent(event);
  env.document.body.append(el("div", { class: "layui-layer-msg" }, "Wrong choice"));
  await env.api.run();
  assert.equal(env.quiz.submit.clicks, 1);
  assert.equal(env.api.summary().state, "已手动接管，保留当前选择");
});

test("a wrong in-video random single choice retries a different option", async () => {
  const attemptedOptions = [];
  const randomValues = [0.05, 0.85];
  const env = combined({
    randomVideoSingleChoice: true,
    gradeWrongCount: 1,
    gradeErrorOutside: true,
    quiz: { type: "单选题", options: ["A · first", "B · second", "C · third"] },
    onPlatformSubmit(quiz) {
      attemptedOptions.push(quiz.inputs.findIndex(input => input.checked));
    }
  });
  env.context.Math.random = () => randomValues.shift() ?? 0.5;
  await env.api.run();
  assert.equal(attemptedOptions.length, 2, JSON.stringify({
    attemptedOptions, clicks: env.quiz.submit.clicks,
    summary: env.api.summary(),
    checked: env.quiz.inputs.map(input => input.checked),
    hasError: env.adapter.submissionFailed?.(env.adapter.snapshot()),
    retryButton: env.adapter.retryButton?.(env.adapter.snapshot()),
    question: env.adapter.snapshot()?.questions?.map(item => item?.signature)
  }));
  assert.deepEqual(attemptedOptions, [0, 2]);
  assert.equal(env.quiz.submit.clicks, 2);
  assert.equal(env.api.summary().randomSelected, 2);
  assert.equal(env.api.summary().state, "视频随堂题已关闭");
});

test("a two-option judgment quiz retries the other option after explicit wrong feedback", async () => {
  const attemptedOptions = [];
  const randomValues = [0.05, 0.85];
  const env = combined({
    randomVideoSingleChoice: true,
    gradeWrongCount: 1,
    quiz: { type: "判断题", options: ["A、正确", "B、错误"] },
    onPlatformSubmit(quiz) {
      attemptedOptions.push(quiz.inputs.findIndex(input => input.checked));
    }
  });
  env.context.Math.random = () => randomValues.shift() ?? 0.5;
  await env.api.run();
  assert.deepEqual(attemptedOptions, [0, 1]);
  assert.equal(env.quiz.submit.clicks, 2);
  assert.equal(env.requests.some(request => request.type === "solve"), false);
  assert.equal(env.api.summary().randomSelected, 2);
  assert.equal(env.api.summary().state, "视频随堂题已关闭");
});

for (const gradeErrorTarget of ["radio"]) {
  test("a two-option judgment quiz retries when aria-invalid changes on the radio input",
    async () => {
      const attemptedOptions = [];
      const randomValues = [0.05, 0.85];
      const env = combined({
        randomVideoSingleChoice: true,
        gradeWrongCount: 1,
        gradeErrorAttribute: true,
        gradeErrorTarget,
        quiz: { type: "判断题", options: ["A、正确", "B、错误"] },
        onPlatformSubmit(quiz) {
          attemptedOptions.push(quiz.inputs.findIndex(input => input.checked));
        }
      });
      env.context.Math.random = () => randomValues.shift() ?? 0.5;
      await env.api.run();
      assert.deepEqual(attemptedOptions, [0, 1]);
      assert.equal(env.quiz.submit.clicks, 2);
      assert.equal(env.api.summary().state, "视频随堂题已关闭");
    });
}

test("an answer-required notice does not trigger a wrong-option retry", async () => {
  const attemptedOptions = [];
  const env = combined({
    randomVideoSingleChoice: true,
    gradeWrongCount: 1,
    gradeErrorText: "请选择答案",
    quiz: { type: "判断题", options: ["A、正确", "B、错误"] },
    onPlatformSubmit(quiz) {
      attemptedOptions.push(quiz.inputs.findIndex(input => input.checked));
    }
  });
  env.context.Math.random = () => 0.25;
  await env.api.run();
  assert.deepEqual(attemptedOptions, [0]);
  assert.equal(env.quiz.submit.clicks, 1);
  assert.equal(env.api.summary().quizBlocking, true);
});

test("successive wrong in-video choices continue through the remaining options", async () => {
  const attemptedOptions = [];
  const randomValues = [0.05, 0.85, 0.1];
  const env = combined({
    randomVideoSingleChoice: true,
    gradeWrongCount: 2,
    quiz: { type: "单选题", options: ["A · first", "B · second", "C · third"] },
    onPlatformSubmit(quiz) {
      attemptedOptions.push(quiz.inputs.findIndex(input => input.checked));
    }
  });
  env.context.Math.random = () => randomValues.shift() ?? 0.5;
  await env.api.run();
  assert.deepEqual(attemptedOptions, [0, 2, 1], JSON.stringify({
    attemptedOptions, clicks: env.quiz.submit.clicks, summary: env.api.summary(),
    checked: env.quiz.inputs.map(input => input.checked)
  }));
  assert.equal(env.quiz.submit.clicks, 3);
  assert.equal(env.api.summary().state, "视频随堂题已关闭");
});

test("changed in-video question is never retried after a wrong-choice marker", async () => {
  const attemptedOptions = [];
  const env = combined({
    randomVideoSingleChoice: true,
    gradeWrongCount: 1,
    quiz: { type: "单选题", options: ["A · first", "B · second", "C · third"] },
    onPlatformSubmit(quiz) {
      attemptedOptions.push(quiz.inputs.findIndex(input => input.checked));
      if (attemptedOptions.length === 1) quiz.title.innerText = "Changed question content";
    }
  });
  await env.api.run();
  assert.equal(attemptedOptions.length, 1);
  assert.equal(env.quiz.submit.clicks, 1);
  assert.equal(env.api.summary().randomSelected, 1);
});

test("random video retries stop after every option has been tried", async () => {
  const attemptedOptions = [];
  const env = combined({
    randomVideoSingleChoice: true,
    gradeWrongCount: 5,
    quiz: { type: "单选题", options: ["A · first", "B · second"] },
    onPlatformSubmit(quiz) {
      attemptedOptions.push(quiz.inputs.findIndex(input => input.checked));
    }
  });
  env.context.Math.random = () => 0.1;
  await env.api.run();
  assert.deepEqual(attemptedOptions, [0, 1]);
  assert.equal(env.quiz.submit.clicks, 2);
  assert.equal(env.requests.some(request => request.type === "solve"), false);
});

test("random mode leaves in-video multi-select questions untouched", async () => {
  const env = combined({
    randomVideoSingleChoice: true,
    quiz: { type: "多选题" },
    answer: { status: "hold", source: "ai" }
  });
  await env.api.run();
  assert.deepEqual(env.quiz.inputs.map(input => input.checked), [false, false]);
  assert.equal(env.quiz.submit.clicks, 0);
  assert.equal(env.api.summary().randomSelected || 0, 0);
});

test("actual parser keeps unresolved questions and the content pipeline never submits them", async () => {
  const env = combined({ answer: { status: "hold", source: "ai" } });
  await env.api.run();
  assert.equal(env.quiz.submit.clicks, 0);
  assert.deepEqual(env.quiz.inputs.map(input => input.checked), [false, false]);
  assert.equal(env.api.summary().hold, 1);
});

test("actual parser handles consecutive questions without resetting the video page", async () => {
  const env = combined();
  await env.api.run();
  const first = env.quiz;
  env.next();
  await env.api.run();
  assert.equal(first.submit.clicks, 1);
  assert.equal(env.quiz.submit.clicks, 1);
  assert.equal(env.api.summary().state, "视频弹题已关闭");
  assert.equal(env.requests.filter(request => request.type === "solve").length, 2);
});

for (const change of ["stop", "parent", "title", "input"]) {
  test("actual parser and content discard late answers after " + change, async () => {
    const env = combined({ beforeReply(current) {
      if (change === "stop") current.stop();
      if (change === "parent") current.replaceParent();
      if (change === "title") current.quiz.title.innerText = "已经变化的完整题干。";
      if (change === "input") current.quiz.inputs[1].setAttribute("name", "changed-name");
    } });
    await env.api.run();
    assert.equal(env.quiz.submit.clicks, 0);
    assert.deepEqual(env.quiz.inputs.map(input => input.checked), [false, false]);
  });
}
