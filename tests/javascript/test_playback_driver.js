"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const playback = fs.readFileSync(path.join(__dirname, "../../extension/playback.js"), "utf8");
const control = fs.readFileSync(path.join(__dirname, "../../extension/playback_control.js"), "utf8");

test("the face reentry hook resumes a stale face stop after the prompt disappears", () => {
  const records = new Map([["afk-playback-stops-v1", JSON.stringify({
    "mooc1.chaoxing.com/123/456": "faceCaptureCourse"
  })]]);
  const env = fixture({ records, oneVideoTask: true });
  assert.equal(env.plays, 0);
  assert.equal(env.context.__afkPlaybackRuntime.resumeFaceReentry(), true);
  assert.ok(env.plays > 0);
  assert.equal(env.context.__afkPlaybackRuntime.resumeFaceReentry(), false);
});

for (const reason of ["userStopped", "loginRiskControl"]) {
  test("the face reentry hook preserves " + reason, () => {
    const records = new Map([["afk-playback-stops-v1", JSON.stringify({
      "mooc1.chaoxing.com/123/456": reason
    })]]);
    const env = fixture({ records, oneVideoTask: true });
    assert.equal(env.context.__afkPlaybackRuntime.resumeFaceReentry(), false);
    assert.equal(env.plays, 0);
  });
}

test("the face reentry hook rechecks the real face prompt before playing", () => {
  const records = new Map([["afk-playback-stops-v1", JSON.stringify({
    "mooc1.chaoxing.com/123/456": "faceCaptureCourse"
  })]]);
  const env = fixture({ records, oneVideoTask: true });
  env.warning("请使用学习通APP采集人脸信息后继续学习");
  assert.equal(env.context.__afkPlaybackRuntime.resumeFaceReentry(), false);
  assert.equal(env.plays, 0);
});

function fixture({ records = new Map(), framed = false, pending = false, withMedia = true,
  tree = false, twoVideos = false, oneVideoTask = false, currentChapter = "1",
  chapterTasks = false, counts = {}, setup, initialTreeVisible = tree, initialChapterIds = null,
  initialCardCount = 0, initialCardLabels = [], chapterQuizCard = false,
  courseNavigation = null } = {}) {
  let now = 100000;
  let warning = "";
  let warningInFrame = false;
  let excluded = false;
  const timers = new Map();
  const buttons = [];
  const hosts = [];
  let timerId = 0;
  let plays = 0;
  let pauses = 0;
  let reloads = 0;
  let playsSecond = 0;
  let firstCompleted = false;
  let frameFaceMarker = false;
  let treeVisible = initialTreeVisible;
  let visibleChapterIds = initialChapterIds;
  let activeCard = 1;
  let cardClicks = 0;
  let activeChapter = currentChapter;
  let previousVideo = null;
  let previousTask = null;
  let navigation = null;
  let statusEntries = null;
  const chapterCounts = { ...counts };
  const jumps = [];
  function node() {
    return {
      isConnected: true, children: [], childNodes: [], style: {}, textContent: "",
      appendChild(child) { hosts.push(child); },
      addEventListener(type, callback) { this[type] = callback; },
      getBoundingClientRect: () => ({ width: 100, height: 30 }),
      attachShadow() {
        const entries = new Map();
        statusEntries = entries;
        return {
          innerHTML: "",
          querySelector(selector) {
            if (!entries.has(selector)) entries.set(selector, node());
            return entries.get(selector);
          }
        };
      }
    };
  }
  const candidate = node();
  function warningNodes(selector, inFrame) {
    if (!warning || warningInFrame !== inFrame) return [];
    return selector.split(",").some(part => part.trim().toUpperCase() === candidate.tagName ||
      (part.trim() === '[role="dialog"]' && candidate.role === "dialog")) ? [candidate] : [];
  }
  function setWarning(value, { visible = true, dialog = false, inFrame = false,
    renderedText = value, visibility = "visible", tagName = "DIV" } = {}) {
    warning = value;
    warningInFrame = inFrame;
    candidate.tagName = tagName;
    candidate.role = dialog ? "dialog" : null;
    candidate.textContent = value;
    candidate.innerText = renderedText;
    candidate.getBoundingClientRect = () => ({ width: visible ? 100 : 0, height: visible ? 30 : 0 });
    candidate.ownerDocument = {
      defaultView: { getComputedStyle: () => ({ visibility }) }
    };
    candidate.closest = selector => selector.split(",").some(part =>
      (part.trim() === "dialog" && tagName === "DIALOG") ||
      (part.trim() === '[role="dialog"]' && candidate.role === "dialog")) ? candidate : null;
  }
  const pdf = {
    getAttribute(name) {
      return { src: "/ananas/modules/pdf/index.html",
        jobid: chapterTasks ? "pdf-" + activeChapter : "pdf-task" }[name] || null;
    }
  };
  const task = {
    isConnected: true,
    contains: () => false,
    querySelector: () => pdf,
    classList: { contains: () => false }
  };
  const chapterQuizModule = {
    getAttribute(name) {
      return {
        src: "/ananas/modules/work/index.html",
        jobid: "chapter-quiz-" + activeChapter
      }[name] || null;
    }
  };
  const chapterQuizTask = {
    isConnected: true,
    contains: () => false,
    querySelector: selector => selector.includes("/ananas/modules/") ? chapterQuizModule : null,
    classList: { contains: () => false }
  };
  function chapter(id) {
    const entry = { isConnected: true, click() {
      jumps.push(id);
      if (navigation) navigation(id);
    } };
    return {
      id: `cur${id}`,
      isConnected: true,
      entry,
      classList: { contains: () => activeChapter === id },
      querySelector(selector) {
        if (selector === "input.jobUnfinishCount") {
          const count = Object.hasOwn(chapterCounts, id) ? chapterCounts[id] : 1;
          return count === null ? null : { value: String(count) };
        }
        if (selector === "em.posCatalog_sbar") return { textContent: id };
        if (selector.includes("posCatalog_name")) return this.entry;
        return null;
      }
    };
  }
  const chapters = [chapter("1"), chapter("2")];
  const cards = Array.from({ length: initialCardCount }, (_, index) => ({
    id: "dct" + (index + 1),
    innerText: initialCardLabels[index] || "",
    textContent: initialCardLabels[index] || "",
    classList: { contains: () => activeCard === index + 1 },
    click() { activeCard = index + 1; cardClicks++; }
  }));
  let video = {
    tagName: "VIDEO", currentSrc: "https://media.example/video",
    currentTime: 3, duration: 60, paused: true, ended: false, error: null,
    play() { plays++; this.paused = false; },
    pause() { pauses++; this.paused = true; },
    closest: () => null,
    getAttribute: name => name === "src" ? "https://media.example/video" : null,
    querySelector: () => null,
    getBoundingClientRect: () => ({ width: 100, height: 100 })
  };
  const secondVideo = {
    ...video, currentTime: 0,
    play() { playsSecond++; this.paused = false; }
  };
  const mediaTasks = [0, 1].map(index => ({
    isConnected: true,
    contains: () => false,
    querySelector: () => ({
      getAttribute(name) {
        return { src: "/ananas/modules/video/index.html", jobid: `video-${index}` }[name] || null;
      }
    }),
    classList: { contains: () => index === 0 && firstCompleted }
  }));
  for (const [index, item] of [video, secondVideo].entries()) {
    const container = mediaTasks[index];
    item.ownerDocument = {
      defaultView: { frameElement: { closest: () => container } }
    };
  }
  const childDocument = {
    querySelectorAll: selector => selector === "script" && frameFaceMarker ?
      [{ textContent: 'videoFaceCaptureEnc = "fixture-face-marker"' }] : warningNodes(selector, true)
  };
  const document = {
    readyState: "complete", hasFocus: () => true, body: node(),
    createElement(tag) {
      const result = node();
      if (tag === "button") buttons.push(result);
      return result;
    },
    querySelectorAll(selector) {
      if (selector === "ul.prev_ul > li") return cards;
      if (selector === "video, audio") return withMedia &&
        !(chapterQuizCard && activeCard === 2) ?
        [...(previousVideo ? [previousVideo] : []), video, ...(twoVideos ? [secondVideo] : [])] : [];
      if (selector === ".ans-attach-ct" && chapterQuizCard && activeCard === 2) {
        return [chapterQuizTask];
      }
      if (selector === ".ans-attach-ct") return [
        ...(previousTask ? [previousTask] : []),
        ...(twoVideos ? mediaTasks : oneVideoTask ? mediaTasks.slice(0, 1) : [task])
      ];
      if (selector === "iframe") return [{ contentDocument: childDocument }];
      if (selector === "#coursetree div.posCatalog_select" && treeVisible) {
        return chapters.filter(chapter => !visibleChapterIds || visibleChapterIds.includes(chapter.id.slice(3)));
      }
      return warningNodes(selector, false);
    },
    querySelector: () => null,
    getElementById: id => tree ? chapters.find(node => node.id === id) : null
  };
  class Clock extends Date {
    static now() { return now; }
  }
  const location = new URL("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456&chapterId=1");
  location.reload = () => { reloads++; };
  const context = vm.createContext({
    URL, Date: Clock, document,
    location,
    sessionStorage: { getItem: key => records.get(key), setItem: (key, value) => records.set(key, value) },
    setInterval(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    clearInterval(id) { timers.delete(id); },
    __afkHomeworkPending: pending,
    __afkCoursePolicy: { isExcluded: () => excluded },
    __afkCourseNavigation: courseNavigation
  });
  vm.runInContext("window = globalThis; top = window; parent = window;", context);
  if (framed) vm.runInContext("top = {}; parent = top;", context);
  vm.runInContext(control, context);
  if (setup) setup({ context, video, mediaTasks });
  vm.runInContext(playback, context);
  return {
    context, timers, buttons, hosts, records, jumps,
    get plays() { return plays; },
    get pauses() { return pauses; },
    get reloads() { return reloads; },
    get playsSecond() { return playsSecond; },
    get cardClicks() { return cardClicks; },
    get chapterQuizCompleted() {
      return chapterQuizTask.classList.contains("ans-job-finished");
    },
    get videoTaskCompleted() {
      return mediaTasks[0].classList.contains("ans-job-finished");
    },
    get video() { return video; },
    get secondVideo() { return secondVideo; },
    get status() { return statusEntries?.get(".text")?.textContent || ""; },
    courseNavigation,
    selectChapter(id) { activeChapter = id; },
    selectCard(index) { activeCard = index; },
    setChapterCount(id, value) { chapterCounts[id] = value; },
    recoveryEntry(id, mode) {
      const item = chapters.find(item => item.id === "cur" + id);
      if (mode === "missing") item.entry = null;
      if (mode === "detached") item.entry.isConnected = false;
      if (mode === "unclickable") item.entry.click = undefined;
    },
    onNavigation(callback) { navigation = callback; },
    replaceChapterVideo({ overlap = false, reuseTask = false, taskId } = {}) {
      const oldVideo = video;
      const oldTask = mediaTasks[0];
      oldVideo.isConnected = overlap;
      oldTask.isConnected = overlap;
      previousVideo = overlap ? oldVideo : null;
      previousTask = overlap ? oldTask : null;
      let newTask = {
        isConnected: true, contains: () => false,
        classList: { contains: () => false },
        querySelector: () => ({
          getAttribute: name => ({
            src: "/ananas/modules/video/index.html", jobid: taskId || "chapter-" + activeChapter + "-video"
          }[name] || null)
        })
      };
      if (reuseTask) {
        oldTask.querySelector = newTask.querySelector;
        oldTask.isConnected = true;
        newTask = oldTask;
        previousTask = null;
      }
      mediaTasks[0] = newTask;
      video = { ...oldVideo, isConnected: true, paused: true, currentTime: 0, error: null,
        ownerDocument: { defaultView: { frameElement: { closest: () => newTask } } } };
      delete video.__autoLessonKey;
    },
    removePreviousVideo() {
      if (previousVideo) previousVideo.isConnected = false;
      if (previousTask) previousTask.isConnected = false;
      previousVideo = previousTask = null;
    },
    loadAgain() { vm.runInContext(playback, context); },
    warning(value, options) { setWarning(value, options); now += 6000; },
    immediateWarning(value, options) { setWarning(value, options); },
    faceMarker() { frameFaceMarker = true; },
    completeFirstTask() { firstCompleted = true; },
    showLateVideoTask() { withMedia = true; oneVideoTask = true; },
    replaceVideo() {
      const previous = video;
      previous.isConnected = false;
      video = { ...previous, isConnected: true, paused: true, currentTime: 0 };
      delete video.__autoLessonKey;
    },
    hideTree() { treeVisible = false; },
    showTree(ids = null) { treeVisible = true; visibleChapterIds = ids; },
    navigate(value) { context.location.href = value; },
    exclude() { excluded = true; },
    run() {
      now += 1000;
      for (const callback of [...timers.values()]) callback();
    },
    stop() { buttons.find(button => button.textContent === "停止").click(); },
    resume() { buttons.find(button => button.textContent === "继续").click(); }
  };
}

test("a frozen player retries beyond the pause ladder, then clears recovery on real progress", () => {
  const f = fixture({ tree: true, oneVideoTask: true });
  f.resume();
  const originalTime = f.video.currentTime;
  for (let second = 0; second < 900; second++) f.run();
  assert.equal(f.timers.size, 1);
  assert.ok(f.plays > 12, "a long outage must keep retrying");
  assert.equal(f.video.currentTime, originalTime, "retries must not seek or fake progress");
  assert.equal(f.reloads, 0);
  assert.deepEqual(f.jumps, []);
  assert.match(f.status, /播放卡顿.*重试/);
  const recoveredPlays = f.plays;
  for (let second = 0; second < 12; second++) { f.video.currentTime++; f.run(); }
  assert.equal(f.plays, recoveredPlays, "a progressing player must not be interrupted");
  assert.doesNotMatch(f.status, /播放卡顿|正在确认/);
  assert.equal(f.timers.size, 1);
});

test("the named chapter quiz card is left unfinished while playback jumps to the next chapter", () => {
  const f = fixture({
    tree: true,
    oneVideoTask: true,
    initialCardCount: 2,
    initialCardLabels: ["1 视频", "2 章节测验"],
    chapterQuizCard: true,
    setup({ mediaTasks }) {
      mediaTasks[0].classList = { contains: () => true };
    }
  });
  f.onNavigation(id => f.selectChapter(id));
  for (let index = 0; index < 12 && f.jumps.length === 0; index++) f.run();
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.cardClicks, 1);
  assert.equal(f.chapterQuizCompleted, false);
  assert.equal(f.context.__afkPlaybackRuntime.status().playbackStopped, false);
});

test("leaving the manual quiz card discovers and starts the next chapter's video", () => {
  const f = fixture({
    tree: true, oneVideoTask: true, chapterQuizCard: true,
    initialCardCount: 2, initialCardLabels: ["1 视频", "2 章节测验"],
    setup({ mediaTasks }) { mediaTasks[0].classList = { contains: () => true }; }
  });
  f.onNavigation(id => {
    f.selectChapter(id);
    f.selectCard(1);
    f.replaceChapterVideo();
  });
  for (let index = 0; index < 12 && f.jumps.length === 0; index++) f.run();
  f.run();
  assert.deepEqual(f.jumps, ["2"]);
  assert.ok(f.plays > 0);
  assert.equal(f.video.paused, false);
  assert.equal(f.chapterQuizCompleted, false);
});

for (const label of ["2 内容", "2 章节测验讲解视频", "2 视频章节测试"]) {
  test("an unknown task is still held when the card label is not an exact quiz name: " + label, () => {
    const f = fixture({
      tree: true, oneVideoTask: true, chapterQuizCard: true,
      initialCardCount: 2, initialCardLabels: ["1 视频", label],
      setup({ mediaTasks }) { mediaTasks[0].classList = { contains: () => true }; }
    });
    for (let index = 0; index < 15; index++) f.run();
    assert.deepEqual(f.jumps, []);
    assert.equal(f.chapterQuizCompleted, false);
    assert.match(f.status, /当前章节仍有未确认的任务/);
  });
}

test("brief recurring buffering after a stall does not repeatedly pause the real player", () => {
  const f = fixture({ oneVideoTask: true });
  f.resume();
  for (let second = 0; second < 24; second++) f.run();
  const recoveringPlays = f.plays;
  const recoveringPauses = f.pauses;
  assert.ok(recoveringPlays > 1, "the stalled player received a play request");
  assert.equal(recoveringPauses, 0, "stall recovery must not manufacture a pause");
  for (let second = 1; second <= 240; second++) {
    if (second % 5) f.video.currentTime++;
    f.run();
  }
  assert.equal(f.plays, recoveringPlays);
  assert.equal(f.pauses, recoveringPauses);
  assert.equal(f.timers.size, 1);
  const stoppedAt = f.video.currentTime;
  for (let second = 0; second < 20; second++) f.run();
  assert.equal(f.video.currentTime, stoppedAt);
  assert.equal(f.plays, recoveringPlays + 1, "a full renewed stall still retries");
});

test("a long pause cannot immediately interrupt the player when a retry succeeds", () => {
  const f = fixture({ oneVideoTask: true });
  f.resume();
  f.video.currentTime++;
  f.run();
  f.video.play = function () { this.paused = true; };
  f.video.paused = true;
  for (let second = 0; second < 90; second++) f.run();
  f.video.paused = false;
  const pauses = f.pauses;
  let extraRequests = 0;
  f.video.play = function () { extraRequests++; this.paused = false; };
  f.run(); // The first playing sample can still have the pre-pause media time.
  assert.equal(extraRequests, 0, "the pause duration is not an in-play stall");
  assert.equal(f.pauses, pauses);
  for (let second = 0; second < 30; second++) {
    f.video.currentTime++;
    f.run();
  }
  assert.equal(extraRequests, 0);
  assert.equal(f.pauses, pauses);
  assert.doesNotMatch(f.status, /本轮第|播放卡顿/);
});

test("stall retries request play without calling pause even during a prolonged outage", () => {
  const f = fixture({ oneVideoTask: true });
  f.resume();
  const time = f.video.currentTime;
  for (let second = 0; second < 300; second++) f.run();
  assert.ok(f.plays > 5, "a frozen player must still get bounded retry requests");
  assert.equal(f.pauses, 0, "recovery itself must not create recurring pauses");
  assert.equal(f.video.currentTime, time);
  f.stop();
  assert.equal(f.video.paused, true, "the explicit Stop control still pauses");
  assert.equal(f.pauses, 1);
});

test("a player progressing between the stall decision and its execution discards the retry", () => {
  const f = fixture({ oneVideoTask: true });
  f.resume();
  f.video.currentTime++;
  f.run();
  for (let second = 0; second < 19; second++) f.run();
  const requests = f.plays;
  const time = f.video.currentTime;
  Object.defineProperty(f.video, "duration", {
    get() {
      // The status renderer reads duration after decide() observes the media.
      f.video.currentTime = time + 1;
      return 60;
    }
  });
  f.run();
  assert.equal(f.plays, requests, "the decision's frozen sample has become stale");
  assert.equal(f.pauses, 0);
  assert.equal(f.video.currentTime, time + 1);
  assert.doesNotMatch(f.status, /正在重试|第 2 次/,
    "discarding a proposed retry must not spend an attempt or extend its backoff");
});

test("successful playback resets the next pause to incident attempt one across repeated interruptions", () => {
  const f = fixture({ oneVideoTask: true });
  f.resume();
  for (let incident = 0; incident < 30; incident++) {
    f.video.paused = true;
    f.run();
    assert.match(f.status, /本轮第 1 次/);
    assert.doesNotMatch(f.status, /\/5|\/3|重启后/);
    const plays = f.plays;
    for (let second = 0; second < 5; second++) f.run();
    assert.equal(f.plays, plays + 1);
    for (let second = 0; second < 7; second++) {
      f.video.currentTime++;
      f.run();
    }
    assert.doesNotMatch(f.status, /本轮第|自动续播/);
    assert.equal(f.timers.size, 1);
  }
  assert.equal(f.reloads, 0);
});

test("a player that remains paused keeps retrying past twenty requests without a terminal stop", () => {
  const f = fixture({ oneVideoTask: true });
  let requests = 0;
  f.video.play = function () { requests++; this.paused = true; };
  for (let second = 0; second < 1500; second++) f.run();
  assert.ok(requests > 20);
  assert.ok(requests < 35, "capped backoff avoids a rapid retry loop");
  assert.equal(f.timers.size, 1);
  assert.match(f.status, /本轮第/);
  assert.doesNotMatch(f.status, /已停下|均未成功/);
  f.stop();
  const stoppedAt = requests;
  for (let second = 0; second < 120; second++) f.run();
  assert.equal(requests, stoppedAt);
  assert.equal(f.timers.size, 0);
});

for (const interruption of ["stop", "risk", "face", "quiz"]) {
  test("stall recovery yields immediately to " + interruption, () => {
    const f = fixture({ oneVideoTask: true });
    f.resume();
    for (let second = 0; second < 100; second++) f.run();
    const plays = f.plays;
    if (interruption === "stop") f.stop();
    if (interruption === "risk") f.immediateWarning("异常学习");
    if (interruption === "face") f.immediateWarning("请使用学习通APP采集人脸信息后继续学习");
    if (interruption === "quiz") f.context.__afkVideoQuizPending = true;
    for (let second = 0; second < 120; second++) f.run();
    assert.equal(f.plays, plays);
    assert.equal(f.video.paused, true);
    assert.equal(f.timers.size, interruption === "quiz" ? 1 : 0);
  });
}

test("a stall retry still waits after play throws synchronously or returns a rejection", () => {
  const f = fixture({ oneVideoTask: true });
  f.resume();
  let attempts = 0;
  f.video.play = function () {
    attempts++;
    if (attempts % 2) throw new Error("transient play failure");
    return { catch(callback) { callback(new Error("play rejected")); } };
  };
  for (let second = 0; second < 300; second++) f.run();
  assert.ok(attempts > 5);
  assert.ok(attempts < 15, "failed promises must not create a busy retry loop");
  assert.equal(f.timers.size, 1);
  assert.match(f.status, /播放卡顿.*重试/);
});

test("terminal playback stop sends a certified ordinary course advance request", () => {
  const calls = [];
  const f = fixture({
    pending: true, withMedia: false, tree: true, chapterTasks: true,
    currentChapter: "2", courseNavigation: {
      advance(reason, fields) { calls.push({ reason, ...fields }); }
    }
  });
  f.onNavigation(id => f.selectChapter(id));
  f.context.__afkHomeworkPending = false;
  for (let index = 0; index < 12; index++) f.run();
  assert.equal(f.timers.size, 0);
  assert.deepEqual(calls, [{
    reason: "scanFinishedWithUnfinished",
    playbackStopped: true,
    playbackStopReason: "scanFinishedWithUnfinished"
  }]);
});

test("video quiz review pauses actual media and resumes without spending stall time", () => {
  const f = fixture({ oneVideoTask: true });
  const plays = f.plays;
  f.context.__afkVideoQuizPending = true;
  for (let index = 0; index < 90; index++) f.run();
  assert.equal(f.video.paused, true);
  assert.equal(f.plays, plays);
  assert.equal(f.timers.size, 1);
  assert.match(f.status, /视频.*题/);
  f.context.__afkVideoQuizPending = false;
  for (let index = 0; index < 8; index++) { f.video.currentTime++; f.run(); }
  assert.ok(f.plays > plays);
  assert.equal(f.video.paused, false);
  assert.equal(f.timers.size, 1);
});

for (const reason of ["loginRiskControl", "faceCaptureCourse"]) {
  test("priority controls still stop during video quiz review: " + reason, () => {
    const f = fixture({ oneVideoTask: true });
    f.context.__afkVideoQuizPending = true;
    f.immediateWarning(reason === "loginRiskControl" ? "异常学习" :
      "请使用学习通APP采集人脸信息后继续学习");
    f.run();
    assert.equal(f.context.__afkPlaybackRuntime.status().playbackStopReason, reason);
    assert.equal(f.timers.size, 0);
  });
}

test("manual stop remains in force after video quiz review releases", () => {
  const f = fixture({ oneVideoTask: true });
  f.context.__afkVideoQuizPending = true;
  f.run();
  f.stop();
  const plays = f.plays;
  f.context.__afkVideoQuizPending = false;
  for (let index = 0; index < 20; index++) f.run();
  assert.equal(f.video.paused, true);
  assert.equal(f.plays, plays);
  assert.equal(f.timers.size, 0);
});

test("video quiz pauses and resumes the user's actual second player", () => {
  const f = fixture({ twoVideos: true });
  const plays = f.plays;
  f.video.paused = true;
  f.secondVideo.paused = false;
  f.secondVideo.currentTime = 15;
  f.context.__afkVideoQuizPending = true;
  f.run();
  assert.equal(f.video.paused, true);
  assert.equal(f.secondVideo.paused, true);
  f.context.__afkVideoQuizPending = false;
  for (let index = 0; index < 8; index++) { f.secondVideo.currentTime++; f.run(); }
  assert.equal(f.plays, plays);
  assert.ok(f.playsSecond > 0);
  assert.equal(f.secondVideo.paused, false);
});

for (const change of ["none", "late video", "tree count", "course", "homework", "risk", "face", "stop"]) {
  test("a stopped playback return certificate observes fresh content: " + change, () => {
    const f = fixture({
      pending: true, withMedia: false, tree: true, chapterTasks: true, currentChapter: "2"
    });
    f.onNavigation(id => f.selectChapter(id));
    f.context.__afkHomeworkPending = false;
    for (let index = 0; index < 12; index++) f.run();
    const runtime = f.context.__afkPlaybackRuntime;
    assert.equal(runtime.status().playbackStopReason, "scanFinishedWithUnfinished");
    assert.equal(runtime.returnAllowed("scanFinishedWithUnfinished"), true);
    if (change === "late video") f.showLateVideoTask();
    if (change === "tree count") f.setChapterCount("2", 4);
    if (change === "course") f.navigate(
      "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=999&clazzid=456");
    if (change === "homework") f.context.__afkHomeworkPending = true;
    if (change === "risk") f.immediateWarning("异常学习");
    if (change === "face") f.immediateWarning("请使用学习通APP采集人脸信息后继续学习");
    if (change === "stop") f.stop();
    assert.equal(runtime.returnAllowed("scanFinishedWithUnfinished"), change === "none");
  });
}

test("the playback driver starts only once in the top frame", () => {
  const top = fixture();
  assert.equal(top.timers.size, 1);
  top.loadAgain();
  assert.equal(top.timers.size, 1);
  assert.equal(top.hosts.filter(host => host.id === "auto-lesson-status-host").length, 1);
  const child = fixture({ framed: true });
  assert.equal(child.timers.size, 0);
  assert.equal(child.hosts.length, 0);
});

test("manual stop remains stopped after reload until the explicit resume", () => {
  const first = fixture();
  first.stop();
  assert.equal(first.timers.size, 0);
  const reloaded = fixture({ records: first.records });
  assert.equal(reloaded.timers.size, 0);
  assert.equal(reloaded.plays, 0);
  reloaded.resume();
  assert.equal(reloaded.timers.size, 1);
  assert.equal(reloaded.plays, 1);
});

test("risk stop survives refresh and resume never plays before checking risk", () => {
  const first = fixture();
  first.warning("多端登录");
  first.run();
  assert.equal(first.timers.size, 0);
  const reloaded = fixture({ records: first.records });
  assert.equal(reloaded.timers.size, 0);
  reloaded.warning("多端登录");
  reloaded.resume();
  assert.equal(reloaded.plays, 0);
  assert.equal(reloaded.timers.size, 0);
  reloaded.warning("");
  reloaded.resume();
  assert.equal(reloaded.plays, 1);
});

test("user stop pauses automatic media immediately and resume restarts it", () => {
  const f = fixture();
  f.resume();
  assert.equal(f.video.paused, false);
  f.stop();
  assert.equal(f.video.paused, true);
  assert.ok(f.pauses > 0);
  f.resume();
  assert.equal(f.video.paused, false);
});

test("homework pending prevents the end-of-course stop until it releases", () => {
  const f = fixture({ pending: true, withMedia: false });
  // A PDF-only final node without a chapter tree reaches the fallback end.
  for (let index = 0; index < 15; index++) f.run();
  assert.equal(f.timers.size, 1);
  f.context.__afkHomeworkPending = false;
  f.run();
  assert.equal(f.timers.size, 0);
});

test("resume on an excluded course leaves media paused and the timer stopped", () => {
  const f = fixture();
  f.stop();
  f.exclude();
  f.resume();
  assert.equal(f.timers.size, 0);
  assert.equal(f.plays, 0);
});

test("media resource failure triggers at most one reload across driver restarts", () => {
  const first = fixture();
  first.video.error = { code: 4 };
  for (let index = 0; index < 70; index++) first.run();
  assert.equal(first.reloads, 1);
  const second = fixture({ records: first.records });
  second.video.error = { code: 4 };
  for (let index = 0; index < 70; index++) second.run();
  assert.equal(second.reloads, 0);
  assert.equal(second.timers.size, 1);
  assert.ok(second.plays > 1, "exhausted navigation quota must not exhaust playback retries");
});

test("homework pending cannot suppress a risk stop", () => {
  const f = fixture({ pending: true });
  f.warning("多端登录");
  f.run();
  assert.equal(f.timers.size, 0);
  assert.equal(f.reloads, 0);
});

test("held chapter jump is not remembered before it is actually performed", () => {
  const f = fixture({ pending: true, withMedia: false, tree: true });
  for (let index = 0; index < 45; index++) f.run();
  assert.equal(f.timers.size, 1);
  assert.equal(f.jumps.length, 0);
  f.context.__afkHomeworkPending = false;
  f.run();
  assert.equal(f.timers.size, 1);
  assert.deepEqual(f.jumps, ["2"]);
});

test("blocked storage keeps retrying playback without a reload loop", () => {
  const f = fixture();
  f.context.sessionStorage.getItem = () => { throw new Error("Unavailable"); };
  f.context.sessionStorage.setItem = () => { throw new Error("Unavailable"); };
  f.video.error = { code: 4 };
  for (let index = 0; index < 70; index++) f.run();
  assert.equal(f.reloads, 0);
  assert.equal(f.timers.size, 1);
  assert.ok(f.plays > 1);
});

test("pending homework defers media reload without consuming its quota", () => {
  const f = fixture({ pending: true });
  f.video.error = { code: 4 };
  for (let index = 0; index < 80; index++) f.run();
  assert.equal(f.reloads, 0);
  assert.equal(f.timers.size, 1);
  f.context.__afkHomeworkPending = false;
  f.run();
  assert.equal(f.reloads, 1);
});

test("resume bypasses cached risk observations before requesting play", () => {
  const f = fixture();
  f.stop();
  f.immediateWarning("多端登录");
  f.resume();
  assert.equal(f.plays, 0);
  assert.equal(f.timers.size, 0);
});

test("same-origin child frame face marker is checked before resume", () => {
  const f = fixture();
  f.stop();
  f.faceMarker();
  f.resume();
  assert.equal(f.plays, 0);
  assert.equal(f.timers.size, 0);
});

for (const inFrame of [false, true]) {
  for (const text of [
    "人脸信息采集", "人脸认证", "人脸验证", "采集人脸信息后继续学习",
    "请使用学习通APP采集人脸信息后继续学习",
    "请使用学习通 APP 采集人脸信息后继续学习。"
  ]) {
    test(`visible face prompt stops playback, child frame=${inFrame}: ${text}`, () => {
      const f = fixture({ pending: true, tree: true, oneVideoTask: true });
      f.resume();
      assert.equal(f.video.paused, false);
      f.warning(text, { inFrame });
      f.run();
      assert.equal(f.timers.size, 0);
      assert.equal(f.video.paused, true);
      assert.equal(f.video.ended, false);
      assert.deepEqual(f.jumps, []);
      assert.equal(f.reloads, 0);
      assert.equal(f.context.__afkPlaybackControl.create({
        storage: f.context.sessionStorage, getUrl: () => f.context.location.href
      }).reason(), "faceCaptureCourse");
    });
  }
}

for (const tagName of ["DIV", "DIALOG", "SECTION"]) {
  test(`face verification dialog is checked before resume without waiting for the cache: ${tagName}`, () => {
    const f = fixture();
    f.stop();
    f.immediateWarning("当前课程需要完成人脸认证才能继续。", { dialog: true, tagName });
    f.resume();
    assert.equal(f.plays, 0);
    assert.equal(f.timers.size, 0);
    assert.match(f.status, /人脸/);
  });
}

for (const text of [
  "人脸信息采集", "人脸认证", "人脸验证", "请使用学习通APP采集人脸信息后继续学习"
]) {
  for (const options of [
    { visible: false, dialog: true },
    { visibility: "hidden", dialog: true },
    { renderedText: "课程内容", dialog: true }
  ]) {
    test(`hidden face prompt leaves playback running: ${text}, ${JSON.stringify(options)}`, () => {
      const f = fixture({ oneVideoTask: true });
      f.resume();
      f.warning(text, options);
      f.run();
      assert.equal(f.timers.size, 1);
      assert.equal(f.video.paused, false);
    });
  }
}

for (const text of [
  "本课程讨论人脸信息采集的隐私保护。",
  "本节介绍人脸认证技术的原理。",
  "人脸验证是身份核验的一种技术。",
  "请阅读关于人脸信息采集的案例。",
  "课文引用了提示语：请使用学习通APP采集人脸信息后继续学习。",
  "国家安全教育讨论人脸数据的保护。"
]) {
  test(`ordinary course prose about faces leaves playback running: ${text}`, () => {
    const f = fixture({ twoVideos: true });
    f.resume();
    f.completeFirstTask();
    f.warning(text);
    for (let tick = 0; tick < 7; tick++) { f.video.currentTime++; f.run(); }
    assert.equal(f.timers.size, 1);
    assert.equal(f.video.paused, false);
    assert.equal(f.playsSecond, 0);
    f.video.ended = true;
    f.video.paused = true;
    f.run();
    assert.equal(f.playsSecond, 1);
  });
}

for (const text of ["本课程介绍人脸抓拍技术。", "本课程介绍人脸识别技术。"]) {
  test(`legacy generic face text retains its baseline stop: ${text}`, () => {
    const f = fixture();
    f.warning(text);
    f.run();
    assert.equal(f.timers.size, 0);
    assert.equal(f.video.paused, true);
  });
}

test("risk warning keeps priority over a visible face verification dialog", () => {
  const f = fixture({ pending: true });
  f.warning("多端登录；请完成人脸验证。", { dialog: true });
  f.run();
  assert.equal(f.timers.size, 0);
  assert.match(f.status, /多端登录/);
});

test("a face prompt after manual stop preserves the user's stopped state", () => {
  const f = fixture();
  f.resume();
  f.stop();
  const records = [...f.records];
  const status = f.status;
  f.warning("人脸信息采集");
  f.run();
  assert.equal(f.timers.size, 0);
  assert.equal(f.video.paused, true);
  assert.equal(f.status, status);
  assert.deepEqual([...f.records], records);
});

test("SPA course change rechecks that course's saved stop before playback", () => {
  const f = fixture();
  f.stop();
  const a = f.context.location.href;
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=222&clazzid=456&chapterId=1");
  f.replaceChapterVideo();
  f.resume();
  assert.equal(f.plays, 1);
  f.navigate(a);
  f.run();
  assert.equal(f.timers.size, 0);
  assert.equal(f.video.paused, true);
});

test("early completion badge cannot switch away from the unfinished owned video", () => {
  const f = fixture({ twoVideos: true });
  f.resume();
  assert.equal(f.plays, 1);
  f.completeFirstTask();
  for (let index = 0; index < 7; index++) {
    f.video.currentTime++;
    f.run();
  }
  assert.equal(f.playsSecond, 0);
  f.video.ended = true;
  f.video.paused = true;
  f.run();
  assert.equal(f.playsSecond, 1);
});

test("a replacement player of the same task can start before real ended", () => {
  const f = fixture({ twoVideos: true });
  f.resume();
  f.replaceVideo();
  f.run();
  assert.equal(f.plays, 2);
  assert.equal(f.video.paused, false);
  assert.equal(f.playsSecond, 0);
});

test("temporary loss of the chapter tree cannot release video ownership to a stale URL", () => {
  const f = fixture({ twoVideos: true, tree: true, currentChapter: "2" });
  f.resume();
  f.completeFirstTask();
  for (let index = 0; index < 4; index++) { f.video.currentTime++; f.run(); }
  f.hideTree();
  for (let index = 0; index < 4; index++) { f.video.currentTime++; f.run(); }
  assert.equal(f.playsSecond, 0);
  assert.equal(f.timers.size, 1);
});

test("a fresh replacement of an early-completed single video starts and waits for real ended", () => {
  const f = fixture({ oneVideoTask: true, tree: true });
  f.resume();
  f.completeFirstTask();
  for (let index = 0; index < 4; index++) { f.video.currentTime++; f.run(); }
  f.replaceVideo();
  for (let index = 0; index < 7; index++) f.run();
  assert.equal(f.plays, 2);
  assert.equal(f.video.paused, false);
  for (let index = 0; index < 18; index++) { f.video.currentTime++; f.run(); }
  assert.equal(f.jumps.length, 0);
  assert.equal(f.timers.size, 1);
});

for (const staleChapterUsed of [false, true]) {
  test(`tree loss uses the last confirmed reload quota, stale chapter used=${staleChapterUsed}`, () => {
    const ledgerKey = "afk-playback-media-reloads-v1";
    const records = new Map();
    if (staleChapterUsed) records.set(ledgerKey, JSON.stringify({
      "mooc1.chaoxing.com/123/456/1": 1
    }));
    const f = fixture({ records, tree: true, currentChapter: "2" });
    f.video.error = { code: 4 };
    for (let index = 0; index < 30; index++) f.run();
    f.hideTree();
    for (let index = 0; index < 50; index++) f.run();
    assert.equal(f.reloads, 0);
    assert.deepEqual(f.jumps, ["2"]);
    const ledger = JSON.parse(records.get(ledgerKey));
    assert.equal(ledger["mooc1.chaoxing.com/123/456/2"], 1);
    assert.equal(ledger["mooc1.chaoxing.com/123/456/1"], staleChapterUsed ? 1 : undefined);
  });
}

for (const delayed of [false, true]) {
  for (const overlap of [false, true]) {
    test("chapter ownership changes with delayed DOM=" + delayed + ", overlap=" + overlap, () => {
      const f = fixture({ tree: true, oneVideoTask: true });
      f.resume();
      const oldVideo = f.video;
      f.selectChapter("2");
      if (delayed) f.run();
      f.replaceChapterVideo({ overlap });
      for (let index = 0; index < 10; index++) {
        if (!f.video.paused) f.video.currentTime++;
        f.run();
      }
      assert.equal(f.plays, 2);
      assert.equal(f.video.paused, false);
      assert.equal(oldVideo.paused, true);
      assert.equal(f.timers.size, 1);
      assert.deepEqual(f.jumps, []);
      f.removePreviousVideo();
      for (let index = 0; index < 35; index++) { f.video.currentTime++; f.run(); }
      assert.equal(f.timers.size, 1);
    });
  }
}

test("an owned new-chapter player can be replaced while the old chapter still overlaps", () => {
  const f = fixture({ tree: true, oneVideoTask: true });
  f.resume();
  f.selectChapter("2");
  f.run();
  f.replaceChapterVideo({ overlap: true });
  for (let index = 0; index < 5; index++) f.run();
  f.replaceVideo();
  for (let index = 0; index < 7; index++) f.run();
  assert.equal(f.plays, 3);
  assert.equal(f.video.paused, false);
  assert.equal(f.timers.size, 1);
  assert.deepEqual(f.jumps, []);
});

test("a reused task container cannot transfer its old media into the new chapter", () => {
  const f = fixture({ tree: true, oneVideoTask: true });
  f.resume();
  const oldVideo = f.video;
  f.selectChapter("2");
  f.run();
  f.replaceChapterVideo({ overlap: true, reuseTask: true });
  for (let index = 0; index < 10; index++) f.run();
  assert.equal(f.plays, 2);
  assert.equal(oldVideo.paused, true);
  assert.equal(f.video.paused, false);
  assert.equal(f.timers.size, 1);
});

for (const chapter of ["1", "2"]) {
  test("media recovery uses the platform chapter entry once for chapter " + chapter, () => {
    const f = fixture({ tree: true, currentChapter: chapter });
    f.navigate(f.context.location.href + "&enc=fixture-signed-chapter-1");
    const originalUrl = f.context.location.href;
    f.video.error = { code: 4 };
    for (let index = 0; index < 180; index++) f.run();
    assert.deepEqual(f.jumps, [chapter]);
    assert.equal(f.reloads, 0);
    assert.equal(f.context.location.href, originalUrl);
    const ledger = JSON.parse(f.records.get("afk-playback-media-reloads-v1"));
    assert.equal(ledger["mooc1.chaoxing.com/123/456/" + chapter], 1);
    assert.equal(Object.keys(ledger).length, 1);
    assert.equal(f.timers.size, 1);
    assert.doesNotMatch(f.status, /已停下/);
  });
}

test("a platform recovery can load a replacement player and continue playback", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  f.video.error = { code: 4 };
  f.onNavigation(id => {
    assert.equal(id, "2");
    f.replaceVideo();
    f.video.error = null;
  });
  for (let index = 0; index < 90; index++) {
    if (!f.video.paused && !f.video.error) f.video.currentTime++;
    f.run();
  }
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.reloads, 0);
  assert.equal(f.video.paused, false);
  assert.equal(f.timers.size, 1);
});

for (const overlap of [false, true]) {
  test("same-chapter recovery accepts a different first-card task, overlap=" + overlap, () => {
    const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
    f.video.error = { code: 4 };
    let waiting = 0;
    let replaced = false;
    f.onNavigation(() => { waiting = 1; });
    for (let index = 0; index < 95; index++) {
      if (waiting && waiting++ === 3) {
        f.replaceChapterVideo({ overlap, taskId: "reopened-first-card-video" });
        replaced = true;
      }
      if (replaced && !f.video.paused) f.video.currentTime++;
      f.run();
    }
    assert.equal(replaced, true);
    assert.deepEqual(f.jumps, ["2"]);
    assert.equal(f.reloads, 0);
    assert.equal(f.video.paused, false);
    assert.ok(f.video.currentTime > 20);
    assert.equal(f.timers.size, 1);
    const ledger = JSON.parse(f.records.get("afk-playback-media-reloads-v1"));
    assert.equal(ledger["mooc1.chaoxing.com/123/456/2"], 1);
  });
}

test("recovery rescans a first-card document before finding another card's new video task", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  f.video.error = { code: 4 };
  let activeCard = 1;
  f.onNavigation(() => {
    const query = f.context.document.querySelectorAll.bind(f.context.document);
    const documentTask = {
      isConnected: true, contains: () => false,
      classList: { contains: () => false },
      querySelector: () => ({
        getAttribute: name => ({
          src: "/ananas/modules/pdf/index.html", jobid: "reopened-first-card-document"
        }[name] || null)
      })
    };
    const cards = [1, 2].map(index => ({
      id: "dct" + index,
      classList: { contains: () => activeCard === index },
      click() {
        activeCard = index;
        f.replaceChapterVideo({ taskId: "reopened-other-card-video" });
      }
    }));
    f.context.document.querySelectorAll = selector => {
      if (selector === "ul.prev_ul > li") return cards;
      if (activeCard === 1 && selector === ".ans-attach-ct") return [documentTask];
      if (activeCard === 1 && selector === "video, audio") return [];
      return query(selector);
    };
  });
  for (let index = 0; index < 95; index++) {
    if (!f.video.paused && !f.video.error) f.video.currentTime++;
    f.run();
  }
  assert.equal(activeCard, 2);
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.reloads, 0);
  assert.equal(f.video.paused, false);
  assert.equal(f.timers.size, 1);
});

test("an ineffective chapter reopen returns to playback retries instead of stopping", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  f.video.error = { code: 4 };
  for (let index = 0; index < 95; index++) f.run();
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.reloads, 0);
  assert.equal(f.timers.size, 1);
  assert.doesNotMatch(f.status, /已停下/);
  f.video.error = null;
  for (let second = 0; second < 20; second++) {
    if (!f.video.paused) f.video.currentTime++;
    f.run();
  }
  assert.equal(f.video.paused, false);
  assert.equal(f.timers.size, 1);
  assert.deepEqual(f.jumps, ["2"]);
});

test("explicit resume can retry a repaired player after a recovery timed out", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  f.video.error = { code: 4 };
  for (let index = 0; index < 95; index++) f.run();
  f.video.error = null;
  f.resume();
  assert.equal(f.video.paused, false);
  assert.equal(f.timers.size, 1);
  assert.deepEqual(f.jumps, ["2"]);
});

test("an error that follows a stall still gets the once-per-chapter resource recovery", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  f.resume();
  for (let second = 0; second < 24; second++) f.run();
  f.video.error = { code: 4 };
  for (let second = 0; second < 110; second++) f.run();
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.reloads, 0);
  assert.equal(f.timers.size, 1);
  f.video.error = null;
  for (let second = 0; second < 30; second++) {
    if (!f.video.paused) f.video.currentTime++;
    f.run();
  }
  assert.equal(f.timers.size, 1);
  assert.equal(f.video.paused, false);
  assert.deepEqual(f.jumps, ["2"]);
});

test("a missing replacement after chapter reopen keeps observing until the player returns", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  let removed = false;
  const query = f.context.document.querySelectorAll.bind(f.context.document);
  f.context.document.querySelectorAll = selector =>
    removed && ["video, audio", ".ans-attach-ct"].includes(selector) ? [] : query(selector);
  f.onNavigation(() => { removed = true; });
  f.video.error = { code: 4 };
  for (let second = 0; second < 200; second++) f.run();
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.timers.size, 1);
  assert.match(f.status, /等待.*播放器|等待.*视频/);
  removed = false;
  f.replaceChapterVideo();
  for (let second = 0; second < 30; second++) {
    if (!f.video.paused) f.video.currentTime++;
    f.run();
  }
  assert.equal(f.timers.size, 1);
  assert.equal(f.video.paused, false);
  assert.deepEqual(f.jumps, ["2"]);
});

test("a video task shell without its player does not end recovery waiting", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  let mediaMissing = false;
  const query = f.context.document.querySelectorAll.bind(f.context.document);
  f.context.document.querySelectorAll = selector =>
    mediaMissing && selector === "video, audio" ? [] : query(selector);
  f.onNavigation(() => { mediaMissing = true; });
  f.video.error = { code: 4 };
  for (let second = 0; second < 200; second++) f.run();
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.timers.size, 1);
  mediaMissing = false;
  f.replaceChapterVideo();
  for (let second = 0; second < 30; second++) {
    if (!f.video.paused) f.video.currentTime++;
    f.run();
  }
  assert.equal(f.timers.size, 1);
  assert.equal(f.video.paused, false);
  assert.deepEqual(f.jumps, ["2"]);
});

for (const budget of ["available", "used", "unavailable"]) {
  test("initial slow video loading survives ten minutes and resumes automatically, budget=" + budget, () => {
    const records = new Map();
    if (budget === "used") records.set("afk-playback-media-reloads-v1", JSON.stringify({
      "mooc1.chaoxing.com/123/456/2": 1,
    }));
    const f = fixture({
      records, tree: true, currentChapter: "2", oneVideoTask: true, withMedia: false,
    });
    if (budget === "unavailable") {
      f.context.sessionStorage.setItem = () => { throw new Error("Unavailable"); };
    }
    for (let second = 0; second < 600; second++) f.run();
    assert.equal(f.timers.size, 1);
    assert.equal(f.plays, 0);
    assert.deepEqual(f.jumps, budget === "available" ? ["2"] : []);
    assert.equal(f.reloads, 0);
    assert.doesNotMatch(f.status, /已停下|全部任务点已完成/);
    f.showLateVideoTask();
    f.replaceChapterVideo();
    for (let second = 0; second < 12; second++) {
      if (!f.video.paused) f.video.currentTime++;
      f.run();
    }
    assert.equal(f.timers.size, 1);
    assert.equal(f.video.paused, false);
    assert.ok(f.video.currentTime > 0);
    assert.doesNotMatch(f.status, /加载较慢|等待.*播放器/);
  });
}

test("a slow replacement shell can load its player when recovery scrolls it into view", () => {
  let afterReopen = false;
  let positionsAfterReopen = 0;
  const f = fixture({
    tree: true, currentChapter: "2", oneVideoTask: true, withMedia: false,
    setup({ mediaTasks }) {
      mediaTasks[0].scrollIntoView = () => {
        if (!afterReopen) return;
        positionsAfterReopen++;
        f.showLateVideoTask();
        f.replaceChapterVideo();
      };
    },
  });
  f.onNavigation(() => { afterReopen = true; });
  for (let second = 0; second < 70; second++) {
    if (!f.video.paused) f.video.currentTime++;
    f.run();
  }
  assert.ok(positionsAfterReopen > 0);
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.video.paused, false);
  assert.ok(f.video.currentTime > 0);
  assert.equal(f.timers.size, 1);
});

test("recovery positioning retains the action cooldown while a player stays missing", () => {
  const positions = [];
  let clock;
  const f = fixture({
    tree: true, currentChapter: "2", oneVideoTask: true, withMedia: false,
    setup({ mediaTasks, context }) {
      clock = context.Date;
      mediaTasks[0].scrollIntoView = () => { positions.push(clock.now()); };
    },
  });
  for (let second = 0; second < 600; second++) f.run();
  assert.ok(positions.length > 100, "position checks must continue after the recovery grace");
  assert.ok(positions.length < 180, "waiting must not bypass the four-second action cooldown");
  for (let index = 1; index < positions.length; index++) {
    assert.ok(positions[index] - positions[index - 1] >= 4000,
      "a fallback boundary must retain the last positioning action's cooldown");
  }
  assert.deepEqual(f.jumps, ["2"]);
  assert.equal(f.timers.size, 1);
});

test("slow loading recovery retains the same early-completed owner's real-ended obligation", () => {
  const f = fixture({ tree: true, currentChapter: "1", oneVideoTask: true });
  f.resume();
  for (let second = 0; second < 7; second++) { f.video.currentTime++; f.run(); }
  f.completeFirstTask();
  let missing = true;
  const query = f.context.document.querySelectorAll.bind(f.context.document);
  f.context.document.querySelectorAll = selector =>
    missing && selector === "video, audio" ? [] : query(selector);
  f.onNavigation(id => {
    if (id === "1") {
      f.replaceVideo();
      missing = false;
    }
  });
  for (let second = 0; second < 80; second++) {
    if (!missing && !f.video.paused) f.video.currentTime++;
    f.run();
  }
  assert.deepEqual(f.jumps, ["1"], "the unfinished owned video cannot be skipped for chapter two");
  assert.equal(f.video.paused, false);
  assert.ok(f.video.currentTime > 0);
  assert.equal(f.timers.size, 1);
  f.video.ended = true;
  f.video.paused = true;
  f.setChapterCount("1", 0); // The platform, not local ended alone, confirms the chapter.
  for (let second = 0; second < 40; second++) f.run();
  assert.ok(f.jumps.includes("2"), "only real ended releases the old ownership");
});

for (const replacementBeforeContinue of [false, true]) {
  test("Continue retains a recovering unfinished owner, player already returned=" + replacementBeforeContinue, () => {
    const f = fixture({ tree: true, currentChapter: "1", oneVideoTask: true });
    f.resume();
    for (let second = 0; second < 7; second++) { f.video.currentTime++; f.run(); }
    f.completeFirstTask();
    let missing = true;
    const query = f.context.document.querySelectorAll.bind(f.context.document);
    f.context.document.querySelectorAll = selector =>
      missing && selector === "video, audio" ? [] : query(selector);
    for (let second = 0; second < 35; second++) f.run();
    assert.deepEqual(f.jumps, ["1"]);
    f.stop();
    const plays = f.plays;
    for (let second = 0; second < 10; second++) f.run();
    assert.equal(f.plays, plays, "stopping must still suppress recovery");
    if (replacementBeforeContinue) {
      f.replaceVideo();
      missing = false;
    }
    f.resume();
    if (!replacementBeforeContinue) {
      for (let second = 0; second < 10; second++) f.run();
      assert.deepEqual(f.jumps, ["1"]);
      f.replaceVideo();
      missing = false;
    }
    for (let second = 0; second < 20; second++) {
      if (!f.video.paused) f.video.currentTime++;
      f.run();
    }
    assert.deepEqual(f.jumps, ["1"], "a completion badge must not abandon the restored owner");
    assert.equal(f.video.paused, false);
    assert.ok(f.video.currentTime > 0);
    assert.equal(f.timers.size, 1);
  });
}

for (const gate of ["stop", "risk", "face", "quiz"]) {
  test("ordinary missing-player recovery yields to " + gate, () => {
    const f = fixture({
      tree: true, currentChapter: "2", oneVideoTask: true, withMedia: false,
    });
    for (let second = 0; second < 20; second++) f.run();
    if (gate === "stop") f.stop();
    if (gate === "risk") f.immediateWarning("多端登录");
    if (gate === "face") f.immediateWarning("请使用学习通APP采集人脸信息后继续学习");
    if (gate === "quiz") f.context.__afkVideoQuizPending = true;
    for (let second = 0; second < 120; second++) f.run();
    assert.deepEqual(f.jumps, []);
    assert.equal(f.reloads, 0);
    assert.equal(f.timers.size, gate === "quiz" ? 1 : 0);
    if (gate === "quiz") {
      f.showLateVideoTask();
      f.run();
      assert.equal(f.plays, 0);
      f.context.__afkVideoQuizPending = false;
      for (let second = 0; second < 8; second++) {
        if (!f.video.paused) f.video.currentTime++;
        f.run();
      }
      assert.equal(f.video.paused, false);
    }
  });
}

test("face risk interrupts a recovery waiting for replacement DOM", () => {
  const f = fixture({ tree: true, oneVideoTask: true, currentChapter: "2" });
  f.video.error = { code: 4 };
  for (let index = 0; index < 55; index++) f.run();
  assert.deepEqual(f.jumps, ["2"]);
  f.faceMarker();
  for (let index = 0; index < 6; index++) f.run();
  assert.equal(f.timers.size, 0);
  assert.match(f.status, /人脸/);
  assert.equal(f.reloads, 0);
});

test("platform recovery never navigates when the budget cannot be durably reserved", () => {
  const f = fixture({ tree: true, currentChapter: "2" });
  f.context.sessionStorage.setItem = () => { throw new Error("Unavailable"); };
  f.video.error = { code: 4 };
  for (let index = 0; index < 95; index++) f.run();
  assert.deepEqual(f.jumps, []);
  assert.equal(f.reloads, 0);
  assert.equal(f.timers.size, 1);
  assert.ok(f.plays > 1);
});

for (const mode of ["missing", "detached", "unclickable"]) {
  test("stale chapter URL with a " + mode + " recovery entry keeps playback retries without navigation", () => {
    const f = fixture({ tree: true, currentChapter: "2" });
    f.recoveryEntry("2", mode);
    f.video.error = { code: 4 };
    for (let index = 0; index < 90; index++) f.run();
    assert.equal(f.reloads, 0);
    assert.deepEqual(f.jumps, []);
    assert.equal(f.records.has("afk-playback-media-reloads-v1"), false);
    assert.equal(f.timers.size, 1);
    assert.ok(f.plays > 1);
    assert.match(f.status, /正在运行|继续.*续播/);
    assert.doesNotMatch(f.status, /\/5|均未成功|已停下/);
  });
}

test("matching chapter URL can reload unchanged when the platform entry is absent", () => {
  const f = fixture({ tree: true });
  f.recoveryEntry("1", "missing");
  f.navigate(f.context.location.href + "&enc=fixture-signed-chapter-1");
  const originalUrl = f.context.location.href;
  f.video.error = { code: 4 };
  for (let index = 0; index < 90; index++) f.run();
  assert.equal(f.reloads, 1);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.context.location.href, originalUrl);
});

test("homework pending holds platform recovery and quota until it releases", () => {
  const f = fixture({ pending: true, tree: true, currentChapter: "2" });
  f.video.error = { code: 4 };
  for (let index = 0; index < 90; index++) f.run();
  assert.deepEqual(f.jumps, []);
  assert.equal(f.reloads, 0);
  assert.equal(f.records.has("afk-playback-media-reloads-v1"), false);
  f.context.__afkHomeworkPending = false;
  f.run();
  assert.deepEqual(f.jumps, ["2"]);
  const ledger = JSON.parse(f.records.get("afk-playback-media-reloads-v1"));
  assert.equal(ledger["mooc1.chaoxing.com/123/456/2"], 1);
});

test("risk stops a held platform recovery before navigation or quota reservation", () => {
  const f = fixture({ pending: true, tree: true, currentChapter: "2" });
  f.video.error = { code: 4 };
  for (let index = 0; index < 90; index++) f.run();
  f.warning("多端登录");
  f.context.__afkHomeworkPending = false;
  f.run();
  assert.deepEqual(f.jumps, []);
  assert.equal(f.reloads, 0);
  assert.equal(f.records.has("afk-playback-media-reloads-v1"), false);
  assert.equal(f.timers.size, 0);
  assert.match(f.status, /风控/);
});

function inspectedCourse() {
  const f = fixture({
    pending: true, withMedia: false, tree: true, chapterTasks: true, currentChapter: "2"
  });
  f.onNavigation(id => f.selectChapter(id));
  f.context.__afkHomeworkPending = false;
  for (let index = 0; index < 12; index++) f.run();
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.jumps, ["1"]);
  return f;
}

const scanRecordKey = "afk-playback-scans-v1:mooc1.chaoxing.com/123/456";

function scanEntries(f) {
  return JSON.parse(f.records.get(scanRecordKey) || '{"nodes":[]}').nodes;
}

function inspectedMultiCardCourse() {
  const f = fixture({
    pending: true, withMedia: false, tree: true, chapterTasks: true,
    currentChapter: "2", initialCardCount: 2
  });
  f.onNavigation(id => f.selectChapter(id));
  f.context.__afkHomeworkPending = false;
  for (let index = 0; index < 30; index++) f.run();
  assert.equal(f.timers.size, 0);
  assert.equal(scanEntries(f).length, 2);
  assert.ok(scanEntries(f).every(entry =>
    entry.total === 2 && entry.visited.length === 2 && entry.checks === 1));
  return f;
}

test("async scan restore waits for the first chapter tree without repeating covered cards", () => {
  const first = inspectedMultiCardCourse();
  const f = fixture({
    records: first.records, pending: true, withMedia: false, tree: true,
    chapterTasks: true, initialTreeVisible: false, initialCardCount: 2
  });
  f.showTree();
  f.context.__afkHomeworkPending = false;
  for (let index = 0; index < 12; index++) f.run();
  assert.equal(f.cardClicks, 0);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 0);
  assert.match(f.status, /仍有非视频/);
});

test("async scan restore keeps hidden chapter evidence when a partial tree fills in", () => {
  const first = inspectedCourse();
  const f = fixture({
    records: first.records, pending: true, withMedia: false, tree: true,
    chapterTasks: true, initialChapterIds: ["1"]
  });
  f.showTree();
  f.onNavigation(id => f.selectChapter(id));
  f.context.__afkHomeworkPending = false;
  for (let index = 0; index < 12; index++) f.run();
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 0);
  assert.equal(scanEntries(f).length, 2);
  assert.ok(scanEntries(f).every(entry => entry.checks === 1));
});

test("continue preserves complete scans even if session storage becomes unavailable", () => {
  const f = inspectedCourse();
  f.context.sessionStorage.getItem = () => { throw new Error(); };
  f.context.sessionStorage.setItem = () => { throw new Error(); };
  f.resume();
  for (let index = 0; index < 20; index++) f.run();
  assert.deepEqual(f.jumps, ["1"]);
  assert.equal(f.timers.size, 0);
});

test("reload restores complete scans without using the previous navigation request", () => {
  const f = inspectedCourse();
  const reloaded = fixture({
    records: f.records, withMedia: false, tree: true, chapterTasks: true, currentChapter: "1"
  });
  assert.equal(reloaded.timers.size, 0);
  assert.deepEqual(reloaded.jumps, []);
  assert.match(reloaded.status, /仍有非视频/);
});

test("revision changes allow one bounded recheck across repeated reloads", () => {
  const f = inspectedCourse();
  const changed = fixture({
    records: f.records, pending: true, withMedia: false, tree: true,
    chapterTasks: true, currentChapter: "1", counts: { "2": 2 }
  });
  changed.onNavigation(id => changed.selectChapter(id));
  changed.context.__afkHomeworkPending = false;
  for (let index = 0; index < 12; index++) changed.run();
  assert.deepEqual(changed.jumps, ["2"]);
  assert.equal(changed.timers.size, 0);
  const later = fixture({
    records: f.records, withMedia: false, tree: true,
    chapterTasks: true, currentChapter: "1", counts: { "2": 3 }
  });
  assert.deepEqual(later.jumps, []);
  assert.equal(later.timers.size, 0);
});

test("completion-state changes with no count still permit one fresh check", () => {
  const f = inspectedCourse();
  const changed = fixture({
    records: f.records, pending: true, withMedia: false, tree: true,
    chapterTasks: true, currentChapter: "1", counts: { "2": null }
  });
  changed.context.__afkHomeworkPending = false;
  changed.run();
  assert.deepEqual(changed.jumps, ["2"]);
});

test("held jumps are not persisted as completed evidence", () => {
  const f = fixture({ pending: true, withMedia: false, tree: true, chapterTasks: true });
  for (let index = 0; index < 40; index++) f.run();
  const reloaded = fixture({
    records: f.records, withMedia: false, tree: true, chapterTasks: true
  });
  assert.deepEqual(reloaded.jumps, ["2"]);
});

test("a new playable task overrides restored no-work evidence", () => {
  const f = inspectedCourse();
  const reloaded = fixture({
    records: f.records, oneVideoTask: true, tree: true, currentChapter: "1"
  });
  assert.equal(reloaded.timers.size, 1);
  reloaded.resume();
  assert.equal(reloaded.plays, 1);
  assert.deepEqual(reloaded.jumps, []);
});

test("continue skips a completed replacement after observing genuine ended", () => {
  const f = fixture({ oneVideoTask: true });
  f.completeFirstTask();
  f.video.currentTime = 60;
  f.video.ended = true;
  f.video.paused = true;
  for (let index = 0; index < 4; index++) f.run();
  f.stop();
  f.replaceVideo();
  f.video.ended = false;
  const before = f.plays;
  f.resume();
  assert.equal(f.plays, before);
  assert.equal(f.video.paused, true);
});

test("continue retains the real-ended obligation for an early-completed replacement", () => {
  const f = fixture({ oneVideoTask: true, tree: true });
  f.resume();
  f.completeFirstTask();
  for (let index = 0; index < 4; index++) { f.video.currentTime++; f.run(); }
  f.stop();
  f.replaceVideo();
  const before = f.plays;
  f.resume();
  assert.equal(f.plays, before + 1);
  for (let index = 0; index < 8; index++) { f.video.currentTime++; f.run(); }
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 1);
});

test("continue starts a new unfinished zero-progress player", () => {
  const f = fixture({ oneVideoTask: true });
  f.stop();
  f.replaceVideo();
  const before = f.plays;
  f.resume();
  assert.equal(f.plays, before + 1);
  assert.equal(f.video.paused, false);
});

test("continue observes real ended even before the last core sample with a reused object ID", () => {
  const f = fixture({ oneVideoTask: true });
  const getAttribute = f.video.getAttribute;
  f.video.getAttribute = name => name === "data-objectid" ? "same-object" : getAttribute(name);
  delete f.video.__autoLessonKey;
  f.resume();
  f.completeFirstTask();
  for (let index = 0; index < 4; index++) { f.video.currentTime++; f.run(); }
  f.video.ended = true;
  f.video.paused = true;
  f.stop(); // The adapter sees ended before the next core tick.
  f.replaceVideo();
  f.video.ended = false;
  const before = f.plays;
  f.resume();
  assert.equal(f.plays, before);
  assert.equal(f.video.paused, true);
});

test("continue preserves an unfinished owned task across a temporarily missing player", () => {
  const f = fixture({ oneVideoTask: true, tree: true });
  f.resume();
  f.completeFirstTask();
  for (let index = 0; index < 4; index++) { f.video.currentTime++; f.run(); }
  f.stop();
  const query = f.context.document.querySelectorAll;
  f.context.document.querySelectorAll = selector => selector === "video, audio" ? [] : query(selector);
  f.resume();
  for (let index = 0; index < 3; index++) f.run();
  f.replaceVideo();
  const before = f.plays;
  f.context.document.querySelectorAll = query;
  f.run();
  assert.equal(f.plays, before + 1);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 1);
});

test("continuing after a course change cannot reuse the previous course's scans", () => {
  const f = inspectedCourse();
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=222&clazzid=456&chapterId=1");
  f.resume();
  for (let index = 0; index < 40; index++) f.run();
  assert.equal(f.jumps[1], "2");
});

function addSecondCard(f) {
  let active = 1;
  const cards = [1, 2].map(index => ({
    id: "dct" + index,
    classList: { contains: () => active === index },
    click() { active = index; }
  }));
  const query = f.context.document.querySelectorAll;
  f.context.document.querySelectorAll = selector =>
    selector === "ul.prev_ul > li" ? cards : query(selector);
  return () => active;
}

test("an incomplete multi-card scan never becomes durable full coverage", () => {
  const f = fixture({ pending: true, withMedia: false, tree: true, chapterTasks: true });
  const activeCard = addSecondCard(f);
  f.context.__afkHomeworkPending = false;
  f.run();
  assert.equal(activeCard(), 2);
  assert.deepEqual(f.jumps, []);
  const reloaded = fixture({
    records: f.records, withMedia: false, tree: true, chapterTasks: true
  });
  assert.deepEqual(reloaded.jumps, ["2"]);
});

test("a changed live card count invalidates restored current-node coverage", () => {
  const first = inspectedCourse();
  const f = fixture({
    records: first.records, pending: true, withMedia: false,
    tree: true, chapterTasks: true, currentChapter: "1"
  });
  const activeCard = addSecondCard(f);
  f.context.__afkHomeworkPending = false;
  f.run();
  assert.equal(activeCard(), 2);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 1);
});

const persistedScanKey = "afk-playback-scans-v1:mooc1.chaoxing.com/123/456";
const savedScans = f => JSON.parse(f.records.get(persistedScanKey)).nodes;

test("exhausted restored coverage retains visible unfinished tasks when catalog counts disappear", () => {
  const first = inspectedTwoCardCourse();
  const rechecked = delayedScanFixture({ records: first.records, counts: { "1": 2, "2": 2 } });
  rechecked.onNavigation(id => rechecked.selectChapter(id));
  for (let tick = 0; tick < 60; tick++) rechecked.run();
  assert.ok(savedScans(rechecked).every(entry => entry.checks === 2));
  const f = delayedScanFixture({ records: first.records, counts: { "1": null, "2": null } });
  for (let tick = 0; tick < 35; tick++) f.run();
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 0);
  assert.match(f.status, /仍有非视频/);
  assert.doesNotMatch(f.status, /全部完成/);
});

function inspectedTwoCardCourse() {
  const f = fixture({
    pending: true, withMedia: false, tree: true, chapterTasks: true, currentChapter: "2"
  });
  addSecondCard(f);
  f.onNavigation(id => f.selectChapter(id));
  f.context.__afkHomeworkPending = false;
  for (let index = 0; index < 30; index++) f.run();
  assert.equal(f.timers.size, 0);
  assert.equal(savedScans(f).length, 2);
  assert.ok(savedScans(f).every(entry => entry.total === 2 &&
    entry.visited.length === 2 && entry.checks === 1));
  return f;
}

function delayedScanFixture({ records, treeReady = true, visibleNodes = ["1", "2"],
  cardTotal = 2, activeCard = 1, counts = {}, pending = false, videoOnLoad = false } = {}) {
  let cardClicks = 0;
  let showVideo = videoOnLoad;
  const cards = [1, 2].map(index => ({
    id: "dct" + index,
    classList: { contains: () => activeCard === index },
    click() { activeCard = index; cardClicks++; }
  }));
  const f = fixture({
    records, withMedia: false, tree: true, chapterTasks: true, counts, pending,
    setup({ context, video, mediaTasks }) {
      if (showVideo) video.currentTime = 0;
      const query = context.document.querySelectorAll;
      context.document.querySelectorAll = selector => {
        if (selector === "#coursetree div.posCatalog_select") {
          return treeReady ? query(selector).filter(node =>
            visibleNodes.includes(node.id.replace(/^cur/, ""))) : [];
        }
        if (selector === "ul.prev_ul > li") return cards.slice(0, cardTotal);
        if (showVideo && activeCard === 1) {
          if (selector === "video, audio") return [video];
          if (selector === ".ans-attach-ct") return mediaTasks.slice(0, 1);
        }
        return query(selector);
      };
    }
  });
  return Object.assign(f, {
    getCardClicks: () => cardClicks,
    setTreeReady(value) { treeReady = value; },
    setVisibleNodes(value) { visibleNodes = value; },
    setCardTotal(value) { cardTotal = value; },
    setActiveCard(value) { activeCard = value; },
    showVideo() { showVideo = true; f.video.currentTime = 0; }
  });
}

test("a late first tree restores full coverage without spending another scan pass", () => {
  const first = inspectedTwoCardCourse();
  const proof = savedScans(first);
  for (let reload = 0; reload < 4; reload++) {
    const f = delayedScanFixture({ records: first.records, treeReady: false });
    f.run();
    f.setTreeReady(true);
    for (let tick = 0; tick < 12; tick++) f.run();
    assert.equal(f.getCardClicks(), 0);
    assert.deepEqual(f.jumps, []);
    assert.equal(f.timers.size, 0);
    assert.deepEqual(savedScans(f), proof);
  }
});

test("a partial first tree retains absent nodes and their scan budgets", () => {
  const first = inspectedCourse();
  const proof = savedScans(first);
  for (let reload = 0; reload < 3; reload++) {
    const f = delayedScanFixture({
      records: first.records, visibleNodes: ["1"], cardTotal: 1
    });
    for (let tick = 0; tick < 3; tick++) f.run();
    assert.equal(f.timers.size, 1);
    assert.deepEqual(savedScans(f), proof);
    f.setVisibleNodes(["1", "2"]);
    for (let tick = 0; tick < 12; tick++) f.run();
    assert.deepEqual(f.jumps, []);
    assert.equal(f.timers.size, 0);
    assert.deepEqual(savedScans(f), proof);
  }
});

test("a delayed card count restores coverage before navigation or quota changes", () => {
  const first = inspectedTwoCardCourse();
  const proof = savedScans(first);
  const f = delayedScanFixture({ records: first.records, cardTotal: 1 });
  for (let tick = 0; tick < 3; tick++) f.run();
  assert.equal(f.timers.size, 1);
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(savedScans(f), proof);
  f.setCardTotal(2);
  for (let tick = 0; tick < 12; tick++) f.run();
  assert.equal(f.getCardClicks(), 0);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(savedScans(f), proof);
});

test("unrecognized active cards can become ready without consuming restored coverage", () => {
  const first = inspectedTwoCardCourse();
  const proof = savedScans(first);
  const f = delayedScanFixture({ records: first.records, activeCard: 0 });
  for (let tick = 0; tick < 3; tick++) f.run();
  assert.equal(f.timers.size, 1);
  f.setActiveCard(1);
  for (let tick = 0; tick < 12; tick++) f.run();
  assert.equal(f.getCardClicks(), 0);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(savedScans(f), proof);
});

test("a genuinely smaller card layout is rescanned after a bounded readiness wait", () => {
  const first = inspectedTwoCardCourse();
  const f = delayedScanFixture({ records: first.records, cardTotal: 1 });
  for (let tick = 0; tick < 3; tick++) f.run();
  assert.equal(f.timers.size, 1);
  for (let tick = 0; tick < 35; tick++) f.run();
  assert.equal(f.timers.size, 0);
  const current = savedScans(f).find(entry => entry.nodeId === "1");
  assert.equal(current.total, 1);
  assert.equal(current.checks, 2);
});

test("missing catalog nodes have a bounded wait and keep their evidence", () => {
  const first = inspectedCourse();
  const proof = savedScans(first);
  const f = delayedScanFixture({
    records: first.records, visibleNodes: ["1"], cardTotal: 1
  });
  for (let tick = 0; tick < 35; tick++) f.run();
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(savedScans(f), proof);
  assert.match(f.status, /仍有非视频/);
});

for (const layout of ["cards", "catalog"]) {
  test("risk interrupts deferred " + layout + " restoration before any navigation", () => {
    const first = layout === "cards" ? inspectedTwoCardCourse() : inspectedCourse();
    const proof = savedScans(first);
    const f = delayedScanFixture({
      records: first.records, cardTotal: 1,
      visibleNodes: layout === "catalog" ? ["1"] : ["1", "2"]
    });
    f.warning("多端登录");
    f.run();
    assert.equal(f.timers.size, 0);
    assert.equal(f.getCardClicks(), 0);
    assert.deepEqual(f.jumps, []);
    assert.deepEqual(savedScans(f), proof);
    assert.match(f.status, /风控/);
  });
}

test("new video invalidates deferred coverage and still waits for real ended", () => {
  const first = inspectedTwoCardCourse();
  const f = delayedScanFixture({ records: first.records, cardTotal: 1 });
  for (let tick = 0; tick < 3; tick++) f.run();
  f.showVideo();
  for (let tick = 0; tick < 8 && f.plays === 0; tick++) f.run();
  assert.equal(f.plays, 1);
  f.setCardTotal(2);
  f.completeFirstTask();
  for (let tick = 0; tick < 8; tick++) { f.video.currentTime++; f.run(); }
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 1);
  f.video.currentTime = 60;
  f.video.ended = true;
  f.video.paused = true;
  for (let tick = 0; tick < 25; tick++) f.run();
  assert.equal(f.getCardClicks(), 1);
  assert.equal(f.timers.size, 0);
  assert.equal(savedScans(f).find(entry => entry.nodeId === "1").checks, 2);
});

test("a course change during deferred restoration cannot inherit its scan proof", () => {
  const first = inspectedTwoCardCourse();
  const f = delayedScanFixture({ records: first.records, treeReady: false });
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=222&clazzid=456&chapterId=1");
  f.setTreeReady(true);
  // Reusing the old task element across courses correctly invokes the empty-card grace period.
  for (let tick = 0; tick < 5; tick++) f.run();
  assert.equal(f.getCardClicks(), 1);
  assert.deepEqual(f.jumps, []);
});

test("late scan restoration ignores stored pending navigation metadata", () => {
  const first = inspectedTwoCardCourse();
  const record = JSON.parse(first.records.get(persistedScanKey));
  record.jumpRequested = { id: "2", at: 0 };
  record.lastAction = { kind: "jumpNode", at: 0 };
  record.advanceRequested = { signature: "old", at: 0 };
  first.records.set(persistedScanKey, JSON.stringify(record));
  const f = delayedScanFixture({ records: first.records, treeReady: false });
  f.setTreeReady(true);
  for (let tick = 0; tick < 35; tick++) f.run();
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 0);
  assert.match(f.status, /仍有非视频/);
});

for (const treeReady of [false, true]) {
  test("exhausted current-node scan budgets survive reload revisions, initial tree=" + treeReady, () => {
    const first = inspectedTwoCardCourse();
    const rechecked = delayedScanFixture({ records: first.records, counts: { "1": 2 } });
    for (let tick = 0; tick < 35; tick++) rechecked.run();
    assert.equal(rechecked.getCardClicks(), 1);
    const proof = savedScans(rechecked);
    const current = proof.find(entry => entry.nodeId === "1");
    assert.equal(current.checks, 2);
    assert.equal(current.count, 2);
    for (let reload = 0; reload < 3; reload++) {
      const f = delayedScanFixture({
        records: first.records, treeReady, counts: { "1": 3 + reload }
      });
      f.setTreeReady(true);
      for (let tick = 0; tick < 35; tick++) f.run();
      assert.equal(f.getCardClicks(), 0, "an exhausted node must not start a third scan");
      assert.deepEqual(f.jumps, []);
      assert.equal(f.timers.size, 0);
      assert.deepEqual(savedScans(f), proof);
    }
  });
}

test("new unfinished video overrides an exhausted restored scan budget", () => {
  const first = inspectedTwoCardCourse();
  const rechecked = delayedScanFixture({ records: first.records, counts: { "1": 2 } });
  for (let tick = 0; tick < 35; tick++) rechecked.run();
  assert.equal(savedScans(rechecked).find(entry => entry.nodeId === "1").checks, 2);
  const f = delayedScanFixture({
    records: first.records, counts: { "1": 3 }, videoOnLoad: true
  });
  assert.equal(f.plays, 1);
  assert.equal(f.video.paused, false);
  f.completeFirstTask();
  for (let tick = 0; tick < 12; tick++) { f.video.currentTime++; f.run(); }
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.equal(f.timers.size, 1);
  assert.equal(savedScans(f).find(entry => entry.nodeId === "1").checks, 2);
});

test("homework pending holds a restored terminal decision until release", () => {
  const first = inspectedTwoCardCourse();
  const proof = savedScans(first);
  const f = delayedScanFixture({ records: first.records, treeReady: false, pending: true });
  f.setTreeReady(true);
  for (let tick = 0; tick < 35; tick++) f.run();
  assert.equal(f.timers.size, 1);
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(savedScans(f), proof);
  assert.match(f.status, /章末习题/);
  f.context.__afkHomeworkPending = false;
  for (let tick = 0; tick < 12; tick++) f.run();
  assert.equal(f.timers.size, 0);
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(savedScans(f), proof);
  assert.match(f.status, /仍有非视频/);
});

test("risk takes priority while homework holds restored scan completion", () => {
  const first = inspectedTwoCardCourse();
  const proof = savedScans(first);
  const f = delayedScanFixture({ records: first.records, treeReady: false, pending: true });
  f.setTreeReady(true);
  for (let tick = 0; tick < 3; tick++) f.run();
  f.warning("多端登录");
  f.run();
  assert.equal(f.timers.size, 0);
  assert.equal(f.getCardClicks(), 0);
  assert.deepEqual(f.jumps, []);
  assert.deepEqual(savedScans(f), proof);
  assert.match(f.status, /风控/);
});
