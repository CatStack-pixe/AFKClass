"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../extension/course_navigation.js"), "utf8");
const PORTAL = "https://i.chaoxing.com/base";
const STUDY = "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=10&clazzid=20";
const INSTRUCTION = "请使用学习通APP采集人脸信息后继续学习";
const DEFER = Symbol("deferred runtime response");
const plain = value => JSON.parse(JSON.stringify(value));

// A small DOM fixture with real nesting and selector matching. Hidden ancestors
// affect layout and inherited visibility, while textContent retains hidden text.
function matches(node, selector) {
  const parts = selector.trim().split(/\s+(?![^\[]*\])/);
  if (parts.length > 1) {
    if (!matches(node, parts.pop())) return false;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (matches(parent, parts.join(" "))) return true;
    }
    return false;
  }
  const tag = selector.match(/^[a-z][a-z0-9-]*/i)?.[0];
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  for (const [, name] of selector.matchAll(/\.([a-z0-9_-]+)/gi)) {
    if (!(node.attrs.class || "").split(/\s+/).includes(name)) return false;
  }
  for (const [, name] of selector.matchAll(/#([a-z0-9_-]+)/gi)) {
    if (node.attrs.id !== name) return false;
  }
  for (const [, name, , value] of selector.matchAll(/\[([a-z0-9_-]+)(?:=(["']?)(.*?)\2)?\]/gi)) {
    if (!Object.hasOwn(node.attrs, name) || (value !== undefined && node.attrs[name] !== value)) return false;
  }
  return !!tag || /^[.#[]/.test(selector);
}

class Element {
  constructor(tag = "div", attrs = {}, value = "") {
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.value = value;
    this.children = [];
    this.parentElement = null;
    this.ownerDocument = null;
    this.style = {};
    this.isConnected = true;
    this.clicks = 0;
  }
  get hidden() { return Object.hasOwn(this.attrs, "hidden"); }
  get textContent() { return this.value + this.children.map(child => child.textContent).join(""); }
  set textContent(value) { this.value = value; this.children = []; }
  get innerText() {
    if (this.hidden || this.style.display === "none" || this.style.visibility === "hidden") return "";
    return this.value + this.children.map(child => child.innerText).join("");
  }
  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      child.adopt(this.ownerDocument);
      this.children.push(child);
    }
    return this;
  }
  appendChild(child) { this.append(child); return child; }
  adopt(doc) {
    this.ownerDocument = doc;
    for (const child of this.children) child.adopt(doc);
  }
  getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }
  matches(selector) { return selector.split(",").some(part => matches(this, part.trim())); }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (node.matches(selector)) return node;
    }
    return null;
  }
  querySelectorAll(selector) {
    const result = [];
    const visit = node => {
      for (const child of node.children) {
        if (child.matches(selector)) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() {
    for (let node = this; node; node = node.parentElement) {
      if (!node.isConnected || node.hidden || node.style.display === "none") return { width: 0, height: 0 };
    }
    return { width: 300, height: 60 };
  }
  click() { this.clicks++; }
  dispatchEvent(event) {
    this.lastEvent = event;
    this.clicks++;
    this.onDispatch?.(event);
    return !event.defaultPrevented;
  }
}

class Document {
  constructor(href = PORTAL) {
    this.baseURI = href;
    this.body = new Element("body");
    this.body.adopt(this);
    this.defaultView = {
      getComputedStyle(node) {
        let visibility = "visible";
        for (let current = node; current; current = current.parentElement) {
          if (current.style.visibility) { visibility = current.style.visibility; break; }
        }
        return { display: node.style.display || "block", visibility };
      }
    };
  }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector); }
  createElement(tag) { const node = new Element(tag); node.adopt(this); return node; }
}

function courseCard(id, { title = "课程 " + id, completed = 0, total = 54,
  progress = `任务点进度：${completed}/${total}`,
  href = `/visit/stucoursemiddle?courseid=${id}&clazzid=20`, policyExcluded = false } = {}) {
  const link = new Element("a", { href }, title);
  const card = new Element("div", {
    class: "course learnCourse", id: "c_" + id,
    ...(policyExcluded ? { "data-policy-excluded": "true" } : {})
  }).append(
    new Element("div", { class: "course-name" }).append(link),
    new Element("div", { class: "course-progress" }, progress)
  );
  return { card, link };
}

function facePrompt({ dialog = true } = {}) {
  return new Element("div", dialog ? { role: "dialog", class: "face-dialog" } : {}).append(
    new Element("h2", {}, "人脸信息采集"),
    new Element("p", {}, INSTRUCTION)
  );
}

function chapterItem(chapterId = "303", { courseId = "101", clazzId = "20",
  title = "第一章", ...attributes } = {}) {
  return new Element("div", {
    class: "chapter_item", id: "cur" + chapterId, href: "javascript:;",
    onclick: `toOld('${courseId}', '${chapterId}', '${clazzId}',0)`, ...attributes
  }).append(new Element("div", { class: "catalog_title" }).append(
    new Element("span", { class: "catalog_name newCatalog_name" }, title)
  ));
}

function catalogFixture() {
  const document = new Document(
    "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid=101&clazzid=20");
  const fields = {};
  for (const [name, value] of Object.entries({
    courseId: "101", clazzId: "20", cpi: "fixture-cpi", enc: "fixture-enc+/%&="
  })) {
    const input = new Element("input", { id: name, type: "hidden" });
    input.value = value;
    fields[name] = input;
    document.body.append(input);
  }
  const group = new Element("div", { class: "catalog_name" }, "课程分组");
  const chapter = chapterItem();
  document.body.append(group, chapter);
  const frame = new Element("iframe", { id: "frame_content-zj" });
  frame.contentDocument = document;
  const menu = new Element("a", {
    href: "javascript:void(0);", "data-url": "/mooc2-ans/mycourse/studentcourse"
  }, "章节");
  return { document, fields, group, chapter, frame, menu };
}

for (const warning of ["异常学习", "其它设备", "账号已下线"]) {
  test("existing playback risk warning blocks initial face navigation: " + warning, async () => {
    const env = environment({ nodes: [facePrompt(), new Element("p", {}, warning)] });
    await env.api.evaluate();
    assert.deepEqual(actions(env), []);
  });
}

test("selected wrapper opens the chapter menu before entering a chapter", async () => {
  const menu = new Element("a", {}, "章节");
  const env = environment({
    href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
    nodes: [menu],
    responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
  });
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(menu.clicks, 1);
  assert.deepEqual(actions(env), ["status", "status"]);
});

function pending(overrides = {}) {
  return {
    startedAt: 100000, fromCourseId: "10", attemptedCourseIds: ["10"],
    selectedCourseId: null, ownerTabId: 7, phase: "selecting", ...overrides
  };
}

function environment({ href = STUDY, nodes = [], responder,
  stopReason = null, framed = false, playbackStatus = null,
  policyNames = ["大学生心理健康教育", "心理健康"], preferences } = {}) {
  let now = 100000;
  let nextTimer = 0;
  let reason = stopReason;
  const calls = [];
  const navigations = [];
  const intervals = new Map();
  const timeouts = new Map();
  const events = new Map();
  let gateListener = null;
  // Start on an empty page to keep the module's bootstrap evaluation separate
  // from explicitly driven page and worker state transitions.
  const document = new Document("https://i.chaoxing.com/blank");
  const location = {
    href: document.baseURI,
    assign(value) { navigations.push(value); }
  };
  class Clock extends Date { static now() { return now; } }
  const runtime = {
    onMessage: {
      addListener(callback) { gateListener = callback; }
    },
    sendMessage(request, callback) {
      calls.push(plain(request));
      const value = responder ? responder(plain(request), callback) :
        { status: "ok", pending: null, skippedCourseIds: [], portalUrl: PORTAL };
      if (value === DEFER) return undefined;
      if (value?.then) return value;
      callback(value);
    }
  };
  const context = vm.createContext({
    URL, URLSearchParams, Date: Clock, document, location, sessionStorage: {},
    MouseEvent: class {
      constructor(type, options) { this.type = type; Object.assign(this, options); this.defaultPrevented = false; }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    },
    chrome: { runtime },
    __afkCoursePreferences: preferences,
    __afkPlaybackControl: { create: () => ({ reason: () => reason }) },
    __afkPlaybackRuntime: playbackStatus ? { status: () => playbackStatus } : undefined,
    __afkCoursePolicy: {
      isExcludedCourseName: title => policyNames.includes(title),
      isExcludedCourseCard: card => card.getAttribute("data-policy-excluded") === "true"
    },
    setInterval(callback, delay) {
      const id = ++nextTimer;
      intervals.set(id, { callback, delay });
      return id;
    },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timeouts.set(id, { callback, dueAt: now + delay });
      return id;
    },
    clearTimeout(id) { timeouts.delete(id); },
    addEventListener(type, callback) { events.set(type, callback); }
  });
  vm.runInContext("window = globalThis; window.top = window;", context);
  if (framed) vm.runInContext("window.top = {};", context);
  vm.runInContext(SOURCE, context, { filename: "course_navigation.js" });
  function page(nextHref, nextNodes = []) {
    location.href = nextHref;
    const next = new Document(nextHref);
    next.body.append(...nextNodes);
    context.document = next;
    return next;
  }
  const currentDocument = page(href, nodes);
  return {
    api: context.__afkCourseNavigation, context, document: currentDocument,
    calls, navigations, intervals, timeouts, page,
    gate(type = "courseNavigationGate") {
      let result;
      gateListener?.({ type }, {}, value => { result = value; });
      return result;
    },
    setStopReason(value) { reason = value; },
    advance(ms) { now += ms; },
    async poll() {
      for (const item of [...intervals.values()]) item.callback();
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    },
    expireMessages() {
      now += 5000;
      for (const [id, item] of [...timeouts]) {
        if (item.dueAt <= now) { timeouts.delete(id); item.callback(); }
      }
    },
    pagehide() { events.get("pagehide")?.(); },
    pageshow(persisted) { events.get("pageshow")?.({ persisted }); }
  };
}

const candidates = env => env.api.courseCandidates(env.context.document);
const actions = env => env.calls.map(call => call.action);
const opens = env => env.calls.filter(call => call.action === "open");
const chapterOpens = env => env.calls.filter(call => call.action === "chapter");
const chapterTargets = env => chapterOpens(env).map(call => call.href);

test("course focus keeps a terminal playback state on the selected course", async () => {
  const playbackStatus = {
    playbackStopped: true, playbackStopReason: "scanFinishedWithUnfinished", courseId: "10"
  };
  const env = environment({
    playbackStatus, preferences: { autoSwitchCourses: false }
  });
  const result = await env.api.advance("scanFinishedWithUnfinished", playbackStatus);
  assert.equal(result.status, "hold");
  await env.api.evaluate();
  await env.poll();
  assert.deepEqual(actions(env), []);
  assert.deepEqual(env.navigations, []);
});

for (const page of ["portal", "empty course", "face prompt"]) {
  test("course focus prevents automatic navigation from " + page, async () => {
    const { card } = courseCard("101");
    const env = environment({
      preferences: { autoSwitchCourses: false },
      href: page === "portal" ? PORTAL : STUDY,
      nodes: page === "portal" ? [card] : page === "face prompt" ? [facePrompt()] :
        [new Element("p", {}, "暂无学习内容")]
    });
    await env.api.evaluate();
    env.advance(30000);
    await env.api.evaluate();
    assert.deepEqual(actions(env), []);
    assert.deepEqual(env.navigations, []);
  });
}

test("the fixture preserves real course-card nesting and selector semantics", () => {
  const { card, link } = courseCard("101");
  const doc = new Document();
  doc.body.append(card);
  assert.equal(doc.querySelectorAll("div.course.learnCourse")[0].getAttribute("id"), "c_101");
  assert.equal(doc.querySelectorAll(".course-name a[href]")[0], link);
  assert.equal(doc.querySelectorAll(".course-card").length, 0);
  assert.equal(doc.querySelectorAll('[role="dialog"]').length, 0);
});

test("courseCandidates reads actual course cards and canonical course entry URLs", () => {
  const { card, link } = courseCard("101", { title: "军事理论" });
  const env = environment({ href: PORTAL, nodes: [card] });
  const [candidate] = candidates(env);
  assert.equal(candidate?.courseId, "101");
  assert.equal(candidate.title, "军事理论");
  assert.equal(candidate.completed, 0);
  assert.equal(candidate.total, 54);
  assert.equal(candidate.element, link);
  assert.equal(candidate.href, "https://i.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20");
});

for (const progress of ["任务点进度0/54", "任务点进度 0/54", "任务点进度：0/54", "任务点进度: 0 / 54"]) {
  test(`real task progress is recognized: ${progress}`, () => {
    const env = environment({ href: PORTAL, nodes: [courseCard("101", { progress }).card] });
    assert.deepEqual(Array.from(candidates(env), item => [item.courseId, item.completed, item.total]),
      [["101", 0, 54]]);
  });
}

test("task progress split across the real card's text nodes is recognized", () => {
  const item = courseCard("101");
  const progress = item.card.querySelector(".course-progress");
  progress.textContent = "";
  progress.append(
    new Element("span", {}, "任务点进度"),
    new Element("span", {}, "0"),
    new Element("span", {}, "/"),
    new Element("span", {}, "54")
  );
  const env = environment({ href: PORTAL, nodes: [item.card] });
  assert.equal(item.card.textContent.includes("任务点进度0/54"), true);
  assert.deepEqual(Array.from(candidates(env), candidate => [candidate.courseId, candidate.total]),
    [["101", 54]]);
});

for (const [label, options, state] of [
  ["face course", {}, { skippedCourseIds: ["101"] }],
  ["excluded course ID", {}, { excludedCourseIds: ["101"] }],
  ["deferred course ID", {}, { deferredCourseIds: ["101"] }],
  ["already attempted", {}, { pending: pending({ attemptedCourseIds: ["101"] }) }],
  ["source face course", {}, { pending: pending({ fromCourseId: "101" }) }],
  ["mental health", { title: "大学生心理健康教育" }, {}],
  ["policy-excluded card", { policyExcluded: true }, {}],
  ["exam-only course", { title: "军事理论考试专用" }, {}],
  ["zero task points", { total: 0 }, {}],
  ["completed course", { completed: 54 }, {}],
  ["over-completed course", { completed: 55 }, {}],
  ["missing progress", { progress: "课程介绍" }, {}],
  ["invalid course ID", { href: "/visit/stucoursemiddle?courseid=invalid&clazzid=20" }, {}],
  ["duplicate course ID parameters", { href: "/visit/stucoursemiddle?courseid=101&courseid=202" }, {}],
  ["exam URL", { href: "/visit/stucoursemiddle?courseid=101&next=%2565xam" }, {}]
]) {
  test(`courseCandidates skips ${label}`, () => {
    const env = environment({ href: PORTAL, nodes: [courseCard("101", options).card] });
    assert.deepEqual(Array.from(env.api.courseCandidates(env.document, state), item => item.courseId), []);
  });
}

for (const href of [
  "https://external.example/visit/stucoursemiddle?courseid=101&clazzid=20",
  "https://i.chaoxing.com.external.example/visit/stucoursemiddle?courseid=101&clazzid=20",
  "//external.example/visit/stucoursemiddle?courseid=101&clazzid=20",
  "http://i.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20",
  "https://unrelated.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20"
]) {
  test(`courseCandidates skips cross-origin or insecure card href: ${href}`, () => {
    const env = environment({ href: PORTAL, nodes: [courseCard("101", { href }).card] });
    assert.deepEqual(Array.from(candidates(env), item => item.href), []);
  });
}

test("untouched courses precede partially completed courses with stable ordering and deduplication", () => {
  const cards = [
    courseCard("101", { completed: 2 }), courseCard("102"),
    courseCard("00102", { title: "重复入口" }), courseCard("103"),
    courseCard("104", { completed: 1 })
  ];
  const env = environment({ href: PORTAL, nodes: cards.map(item => item.card) });
  assert.deepEqual(Array.from(candidates(env), item => item.courseId), ["102", "103", "101", "104"]);
});

for (const dialog of [true, false]) {
  test(`visible face capture heading and instruction match, dialog=${dialog}`, () => {
    const env = environment({ nodes: [facePrompt({ dialog })] });
    assert.equal(env.api.faceRequired(env.document), true);
  });
}

for (const [tag, attrs] of [
  ["div", { role: "dialog" }], ["dialog", { open: "" }], ["div", { class: "layui-layer" }]
]) {
  test(`visible verification instructions in ${tag} ${JSON.stringify(attrs)} match without a separate heading`, () => {
    const prompt = new Element(tag, attrs).append(
      new Element("h2", {}, "提示"),
      new Element("p", {}, INSTRUCTION)
    );
    const env = environment({ nodes: [prompt] });
    assert.equal(env.api.faceRequired(env.document), true);
  });
}

for (const variant of ["hidden", "display:none", "visibility:hidden", "detached"]) {
  test(`a ${variant} face dialog is ignored`, () => {
    const prompt = facePrompt();
    if (variant === "hidden") prompt.attrs.hidden = "";
    if (variant === "display:none") prompt.style.display = "none";
    if (variant === "visibility:hidden") prompt.style.visibility = "hidden";
    if (variant === "detached") prompt.isConnected = false;
    const env = environment({ nodes: [prompt] });
    assert.equal(env.api.faceRequired(env.document), false);
  });
}

test("visible dialog wrappers do not expose hidden face verification content", () => {
  const prompt = facePrompt();
  for (const child of prompt.children) child.attrs.hidden = "";
  prompt.append(new Element("span", {}, "课程加载中"));
  const env = environment({ nodes: [prompt] });
  assert.equal(env.api.faceRequired(env.document), false);
});

for (const nodes of [
  [new Element("h2", {}, "人脸信息采集")],
  [new Element("p", {}, INSTRUCTION)],
  [new Element("p", {}, "本课程介绍人脸信息采集、人脸认证与人脸验证技术。")],
  [new Element("article").append(
    new Element("h2", {}, "人脸信息采集"),
    new Element("p", {}, "教材引用的平台提示语：" + INSTRUCTION + "。")
  )]
]) {
  test(`ordinary prose or incomplete face hints are ignored: ${nodes.map(node => node.textContent).join(" / ")}`, () => {
    const env = environment({ nodes });
    assert.equal(env.api.faceRequired(env.document), false);
  });
}

test("chapterEntry chooses the selected course's real chapter link", () => {
  const wrong = new Element("a", { href: STUDY.replace("courseid=10", "courseid=11") }, "其他课程");
  const exam = new Element("a", { href: STUDY + "&next=exam" }, "期末考试");
  const entry = new Element("a", { href: STUDY }, "第一章");
  const env = environment({ nodes: [wrong, exam, entry] });
  assert.equal(env.api.chapterEntry(env.document, "10"), entry);
});

test("chapterEntry ignores hidden study links before selecting a visible chapter", () => {
  const hidden = new Element("a", { href: STUDY, hidden: "" }, "隐藏章节");
  const entry = new Element("a", { href: STUDY + "&chapterId=30" }, "第一章");
  const env = environment({ nodes: [hidden, entry] });
  assert.equal(env.api.chapterEntry(env.document, "10"), entry);
});

test("chapterEntry skips grouping labels, hidden chapters and exam-only chapters in the catalog frame", () => {
  const catalog = catalogFixture();
  const hidden = chapterItem("301", { hidden: "" });
  const exam = chapterItem("302", { title: "期末考试" });
  catalog.document.body.children.unshift(hidden, exam);
  hidden.adopt(catalog.document);
  exam.adopt(catalog.document);
  const env = environment({ nodes: [catalog.menu, catalog.frame] });
  assert.equal(env.api.chapterEntry(env.document, "101"), catalog.chapter);
});

test("a late face dialog is detected by the navigation timer after playback has stopped", async () => {
  const video = new Element("video");
  video.paused = false;
  video.pauses = 0;
  video.pause = () => { video.paused = true; video.pauses++; };
  const env = environment({ nodes: [video] });
  assert.deepEqual([...env.intervals.values()].map(item => item.delay), [2000]);
  assert.equal(env.context.__afkPlaybackDriverStarted, undefined);
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["status"]);
  env.setStopReason("mediaNotFound");
  env.document.body.append(facePrompt());
  await env.poll();
  assert.deepEqual(actions(env), ["status", "face"]);
  assert.equal(video.paused, true);
  assert.equal(video.pauses, 1);
  assert.deepEqual(env.calls[1], { type: "courseNavigation", action: "face" });
  assert.deepEqual(env.navigations, []);
});

for (const reason of [
  "courseCompleted", "scanFinishedWithUnfinished", "scanFinishedUnverified",
  "mediaLoadFailed", "mediaNotFound", "stalled", "playbackRefused",
  "manualPause", "focusLostPause"
]) {
  test(`terminal playback state requests ordinary course advance: ${reason}`, async () => {
    const env = environment({ href: STUDY });
    const result = await env.api.advance(reason, {
      playbackStopped: true, playbackStopReason: reason
    });
    assert.equal(result.status, "ok");
    assert.deepEqual(env.calls, [{
      type: "courseNavigation", action: "advance", reason,
      playbackStopped: true, playbackStopReason: reason
    }]);
  });
}

for (const reason of ["userStopped", "loginRiskControl", "faceCaptureCourse", "unknown"]) {
  test(`non-terminal playback state never requests ordinary course advance: ${reason}`, async () => {
    const env = environment({ href: STUDY });
    const result = await env.api.advance(reason, {
      playbackStopped: true, playbackStopReason: reason
    });
    assert.equal(result.status, "hold");
    assert.deepEqual(env.calls, []);
  });
}

test("ordinary course advance requires the live stopped-state certificate", async () => {
  const env = environment({ href: STUDY });
  assert.equal((await env.api.advance("stalled", {
    playbackStopped: false, playbackStopReason: "stalled"
  })).status, "hold");
  assert.equal((await env.api.advance("stalled", {
    playbackStopped: true, playbackStopReason: "mediaNotFound"
  })).status, "hold");
  assert.deepEqual(env.calls, []);
});

test("top gate exposes the live playback certificate for the certified course", () => {
  const env = environment({
    href: STUDY,
    playbackStatus: {
      playbackStopped: true, playbackStopReason: "stalled", courseId: "10"
    }
  });
  assert.deepEqual(plain(env.gate()), {
    allowed: true,
    page: STUDY,
    courseId: "10",
    playbackStopped: true,
    playbackStopReason: "stalled",
    returnAllowed: false,
    faceRequired: false,
    contentPresent: false,
    homeworkPending: false
  });
});

test("return gate uses fresh playback approval and preserves pending homework", () => {
  const env = environment({
    playbackStatus: { playbackStopped: true, playbackStopReason: "courseCompleted", courseId: "10" }
  });
  env.context.__afkPlaybackRuntime.returnAllowed = () => true;
  assert.equal(env.gate().returnAllowed, true);
  env.context.__afkHomeworkPending = true;
  assert.equal(env.gate().returnAllowed, false);
});

test("return gate includes the playback adapter's live script face marker", () => {
  const env = environment({ playbackStatus: { courseId: "10" } });
  env.context.__afkPlaybackRuntime.faceRequired = () => true;
  assert.equal(env.gate().faceRequired, true);
  assert.equal(env.gate().returnAllowed, true);
});

test("ordinary course advance is top-level studentstudy only and is idempotent per document", async () => {
  const framed = environment({ href: STUDY, framed: true });
  assert.equal((await framed.api.advance("stalled", {
    playbackStopped: true, playbackStopReason: "stalled"
  })).status, "hold");
  assert.deepEqual(framed.calls, []);

  const env = environment({ href: STUDY });
  const first = await env.api.advance("stalled", {
    playbackStopped: true, playbackStopReason: "stalled"
  });
  const second = await env.api.advance("stalled", {
    playbackStopped: true, playbackStopReason: "stalled"
  });
  assert.equal(first.status, "ok");
  assert.equal(second.status, "ok");
  assert.equal(env.calls.length, 1);
});

test("a failed ordinary course advance retries after backoff and caches only success", async () => {
  let attempts = 0;
  const env = environment({
    responder: () => ({ status: ++attempts === 1 ? "unavailable" : "ok" })
  });
  const certificate = { playbackStopped: true, playbackStopReason: "courseCompleted" };
  assert.equal((await env.api.advance("courseCompleted", certificate)).status, "unavailable");
  env.advance(9999);
  await env.api.advance("courseCompleted", certificate);
  assert.equal(attempts, 1);
  env.advance(1);
  assert.equal((await env.api.advance("courseCompleted", certificate)).status, "ok");
  env.advance(10000);
  await env.api.advance("courseCompleted", certificate);
  assert.equal(attempts, 2);
});

test("ordinary course advance coalesces requests while the runtime reply is pending", async () => {
  let reply;
  const env = environment({
    responder(request, callback) { reply = callback; return DEFER; }
  });
  const certificate = { playbackStopped: true, playbackStopReason: "courseCompleted" };
  const first = env.api.advance("courseCompleted", certificate);
  env.advance(20000);
  const second = env.api.advance("courseCompleted", certificate);
  assert.equal(first, second);
  assert.equal(env.calls.length, 1);
  reply({ status: "ok" });
  assert.equal((await first).status, "ok");
});

test("the navigation poll retries a terminal request after the playback driver has stopped", async () => {
  const playbackStatus = {
    playbackStopped: true, playbackStopReason: "courseCompleted", courseId: "10"
  };
  let attempts = 0;
  const env = environment({
    playbackStatus,
    responder(request) {
      return request.action === "advance"
        ? { status: ++attempts === 1 ? "unavailable" : "ok" }
        : { status: "ok", pending: null };
    }
  });
  await env.api.advance("courseCompleted", playbackStatus);
  env.advance(9999);
  await env.api.evaluate();
  assert.equal(attempts, 1);
  env.advance(1);
  await env.poll();
  assert.equal(attempts, 2);
  env.advance(20000);
  await env.poll();
  assert.equal(attempts, 2);
});

test("terminal request transport failures stop after three attempts", async () => {
  const playbackStatus = {
    playbackStopped: true, playbackStopReason: "courseCompleted", courseId: "10"
  };
  const env = environment({ playbackStatus, responder: () => ({ status: "unavailable" }) });
  await env.api.advance("courseCompleted", playbackStatus);
  for (let count = 0; count < 8; count++) {
    env.advance(10000);
    await env.api.evaluate();
  }
  assert.equal(actions(env).filter(action => action === "advance").length, 3);
});

for (const change of [
  "user stop", "login warning", "face prompt", "pagehide", "resumed playback",
  "changed reason", "changed course", "changed URL", "replaced document"
]) {
  test("a pending terminal retry is cancelled by " + change, async () => {
    const playbackStatus = {
      playbackStopped: true, playbackStopReason: "courseCompleted", courseId: "10"
    };
    const env = environment({ playbackStatus, responder: () => ({ status: "unavailable" }) });
    await env.api.advance("courseCompleted", playbackStatus);
    if (change === "user stop") env.setStopReason("userStopped");
    if (change === "login warning") env.document.body.append(new Element("p", {}, "异常学习"));
    if (change === "face prompt") env.document.body.append(facePrompt());
    if (change === "pagehide") env.pagehide();
    if (change === "resumed playback") playbackStatus.playbackStopped = false;
    if (change === "changed reason") playbackStatus.playbackStopReason = "stalled";
    if (change === "changed course") playbackStatus.courseId = "11";
    if (change === "changed URL") env.context.location.href = STUDY + "&chapterId=99";
    if (change === "replaced document") env.page(STUDY);
    env.advance(10000);
    await env.api.evaluate();
    // Removing a temporary warning must not resurrect a cancelled request.
    env.setStopReason(null);
    env.document.body.children = [];
    playbackStatus.playbackStopped = true;
    playbackStatus.playbackStopReason = "courseCompleted";
    playbackStatus.courseId = "10";
    env.advance(10000);
    await env.api.evaluate();
    assert.equal(actions(env).filter(action => action === "advance").length, 1);
  });
}

test("an old terminal reply cannot replace the retry state for a newer reason", async () => {
  let oldReply;
  const playbackStatus = {
    playbackStopped: true, playbackStopReason: "stalled", courseId: "10"
  };
  const env = environment({
    playbackStatus,
    responder(request, callback) {
      if (request.action !== "advance") return { status: "ok", pending: null };
      if (request.reason === "courseCompleted") { oldReply = callback; return DEFER; }
      return { status: "unavailable" };
    }
  });
  const old = env.api.advance("courseCompleted", {
    playbackStopped: true, playbackStopReason: "courseCompleted"
  });
  await env.api.advance("stalled", playbackStatus);
  oldReply({ status: "ok" });
  await old;
  env.advance(10000);
  await env.api.evaluate();
  assert.deepEqual(env.calls.filter(call => call.action === "advance").map(call => call.reason),
    ["courseCompleted", "stalled", "stalled"]);
});

for (const response of [
  { status: "unavailable" },
  { status: "hold", reason: "navigation_retry_wait" }
]) {
  for (const change of ["user stop", "login warning", "face prompt", "resumed playback"]) {
    test(`a late ${response.status} reply cannot revive an in-flight request cancelled by ${change}`,
      async () => {
        let reply;
        let requests = 0;
        const playbackStatus = {
          playbackStopped: true, playbackStopReason: "courseCompleted", courseId: "10"
        };
        const env = environment({
          playbackStatus,
          responder(request, callback) {
            if (request.action === "advance" && ++requests === 1) {
              reply = callback;
              return DEFER;
            }
            return { status: "ok", pending: null };
          }
        });
        const request = env.api.advance("courseCompleted", playbackStatus);
        if (change === "user stop") env.setStopReason("userStopped");
        if (change === "login warning") env.document.body.append(new Element("p", {}, "异常学习"));
        if (change === "face prompt") env.document.body.append(facePrompt());
        if (change === "resumed playback") playbackStatus.playbackStopped = false;
        await env.api.evaluate();
        env.setStopReason(null);
        env.document.body.children = [];
        playbackStatus.playbackStopped = true;
        reply(response);
        await request;
        env.advance(10000);
        await env.api.evaluate();
        assert.equal(actions(env).filter(action => action === "advance").length, 1);
      });
  }
}

test("late face prompts in a same-origin frame are detected and all real media are paused", async () => {
  const child = new Document(STUDY);
  const video = new Element("video");
  video.pauses = 0;
  video.pause = () => video.pauses++;
  child.body.append(facePrompt(), video);
  const frame = new Element("iframe");
  frame.contentDocument = child;
  const crossOrigin = new Element("iframe");
  Object.defineProperty(crossOrigin, "contentDocument", { get() { throw new Error("Cross origin"); } });
  const env = environment({ nodes: [crossOrigin, frame] });
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["face"]);
  assert.equal(video.pauses, 1);
});

for (const gate of ["userStopped", "login risk"]) {
  for (const page of ["face study", "course portal"]) {
    test(`${gate} prevents switching on the ${page}`, async () => {
      const nodes = page === "face study" ? [facePrompt()] : [courseCard("101").card];
      if (gate === "login risk") nodes.push(new Element("p", {}, "多端登录，请重新登录"));
      const env = environment({
        href: page === "face study" ? STUDY : PORTAL, nodes,
        stopReason: gate === "userStopped" ? "userStopped" : "faceCaptureCourse",
        responder: () => ({ status: "ok", pending: pending(), claimed: true })
      });
      await env.api.evaluate();
      assert.deepEqual(env.calls, []);
      assert.deepEqual(env.navigations, []);
    });
  }
}

test("a login-risk warning inside a same-origin frame blocks switching", async () => {
  const child = new Document(STUDY);
  child.body.append(new Element("p", {}, "账号在其他设备登录"));
  const frame = new Element("iframe");
  frame.contentDocument = child;
  const env = environment({ nodes: [facePrompt(), frame] });
  await env.api.evaluate();
  assert.deepEqual(env.calls, []);
  assert.deepEqual(env.navigations, []);
});

test("a persisted login-risk stop blocks switching after the warning DOM disappears", async () => {
  const env = environment({ nodes: [facePrompt()], stopReason: "loginRiskControl" });
  await env.api.evaluate();
  assert.deepEqual(env.calls, []);
  assert.deepEqual(env.navigations, []);
});

for (const framed of [false, true]) {
  test(`portal claim requests one top-tab opening after the worker enters opening, framed=${framed}`, async () => {
    const state = { status: "ok", skippedCourseIds: ["10"], pending: pending(), portalUrl: PORTAL };
    const env = environment({
      href: PORTAL, framed, nodes: [courseCard("101", { completed: 2 }).card, courseCard("102").card],
      responder(request) {
        if (request.action === "claim") {
          assert.equal(request.courseId, "102");
          state.pending.selectedCourseId = request.courseId;
          state.pending.phase = "opening";
          return { ...plain(state), claimed: true };
        }
        return plain(state);
      }
    });
    await env.api.evaluate();
    await env.api.evaluate();
    assert.deepEqual(actions(env), ["portal", "claim", "open", "portal"]);
    assert.deepEqual(opens(env), [
      { type: "courseNavigation", action: "open", courseId: "102",
        href: "https://i.chaoxing.com/visit/stucoursemiddle?courseid=102&clazzid=20" }
    ]);
    assert.deepEqual(env.navigations, []);
    assert.ok(env.calls.every(request => request.type === "courseNavigation"));
  });
}

for (const reply of [
  { status: "hold" }, { status: "unavailable" }, { status: "ok", claimed: false }
]) {
  test(`a denied claim never navigates: ${JSON.stringify(reply)}`, async () => {
    const env = environment({
      href: PORTAL, nodes: [courseCard("101").card],
      responder: request => request.action === "portal" ?
        { status: "ok", pending: pending() } : reply
    });
    await env.api.evaluate();
    assert.deepEqual(actions(env), ["portal", "claim"]);
    assert.deepEqual(opens(env), []);
    assert.deepEqual(env.navigations, []);
  });
}

for (const gate of ["manual stop", "login risk"]) {
  test(`a ${gate} while claim is pending prevents navigation`, async () => {
    let reply;
    const item = courseCard("101");
    const env = environment({
      href: PORTAL, nodes: [item.card],
      responder(request, callback) {
        if (request.action === "claim") { reply = callback; return DEFER; }
        return { status: "ok", pending: pending() };
      }
    });
    const evaluating = env.api.evaluate();
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    assert.equal(typeof reply, "function");
    if (gate === "manual stop") env.setStopReason("userStopped");
    if (gate === "login risk") env.document.body.append(new Element("p", {}, "异地登录"));
    reply({ status: "ok", claimed: true });
    await evaluating;
    assert.deepEqual(opens(env), []);
    assert.deepEqual(env.navigations, []);
  });
}

test("busy evaluations cannot send a second claim or navigate twice", async () => {
  let reply;
  const env = environment({
    href: PORTAL, nodes: [courseCard("101").card],
    responder(request, callback) {
      if (request.action === "claim") { reply = callback; return DEFER; }
      return { status: "ok", pending: pending() };
    }
  });
  const first = env.api.evaluate();
  for (let turn = 0; turn < 4; turn++) await Promise.resolve();
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["portal", "claim"]);
  reply({ status: "ok", claimed: true });
  await first;
  assert.equal(opens(env).length, 1);
  assert.deepEqual(env.navigations, []);
});

test("status navigates directly to a study URL and arrived requires the selected study page", async () => {
  const entry = new Element("a", { href: STUDY.replace("courseid=10", "courseid=101") }, "开始学习");
  entry.click = () => { throw new Error("A normal study URL must not depend on a click handler"); };
  let state = { status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) };
  const env = environment({
    href: "https://i.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20", nodes: [entry],
    responder(request) {
      if (request.action === "arrived") state = { status: "ok", pending: null };
      return plain(state);
    }
  });
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(entry.clicks, 0);
  assert.deepEqual(chapterTargets(env), [STUDY.replace("courseid=10", "courseid=101")]);
  assert.deepEqual(env.navigations, []);
  assert.deepEqual(actions(env), ["status", "chapter", "status"]);
  env.page(STUDY.replace("courseid=10", "courseid=101"), [new Element("video")]);
  await env.api.evaluate();
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["status", "chapter", "status", "status", "arrived", "status"]);
});

test("the top wrapper follows the live catalog toOld transfer contract without clicking script links", async () => {
  const catalog = catalogFixture();
  for (const node of [catalog.menu, catalog.group, catalog.chapter]) {
    node.click = () => { throw new Error("The page CSP blocks the javascript: default action"); };
  }
  let current = pending({ selectedCourseId: "101", phase: "opening" });
  const env = environment({
    href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
    nodes: [catalog.menu, catalog.frame],
    responder(request) {
      if (request.action === "arrived") current = null;
      return { status: "ok", pending: current };
    }
  });
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(chapterOpens(env).length, 1);
  assert.deepEqual(env.navigations, []);
  const transfer = new URL(chapterTargets(env)[0]);
  assert.equal(transfer.origin, "https://mooc1.chaoxing.com");
  assert.equal(transfer.pathname, "/mycourse/transfer");
  assert.equal(transfer.searchParams.get("moocId"), "101");
  assert.equal(transfer.searchParams.get("clazzid"), "20");
  assert.equal(transfer.searchParams.get("linkTime"), "100000");
  assert.equal(transfer.searchParams.get("ut"), "s");
  const study = new URL(transfer.searchParams.get("refer"));
  assert.equal(study.origin, transfer.origin);
  assert.equal(study.pathname, "/mycourse/studentstudy");
  assert.deepEqual(Object.fromEntries(study.searchParams), {
    chapterId: "303", courseId: "101", clazzid: "20",
    cpi: catalog.fields.cpi.value, enc: catalog.fields.enc.value,
    mooc2: "1", hidetype: "0", fanyaVersion: "0"
  });
  assert.deepEqual(actions(env), ["status", "chapter", "status"]);
  assert.ok([catalog.menu, catalog.group, catalog.chapter].every(node => node.clicks === 0));
  env.page(study.href, [new Element("video")]);
  await env.api.evaluate();
  assert.equal(current, null);
  assert.equal(actions(env).filter(action => action === "arrived").length, 1);
});

test("the live transfer linkTime changes without resetting the retry limit", async () => {
  const catalog = catalogFixture();
  const env = environment({
    href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
    nodes: [catalog.menu, catalog.frame],
    responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    await env.api.evaluate();
    env.advance(5000);
  }
  await env.api.evaluate();
  assert.equal(chapterOpens(env).length, 3);
  assert.deepEqual(env.navigations, []);
  assert.deepEqual(chapterTargets(env).map(value => new URL(value).searchParams.get("linkTime")),
    ["100000", "105000", "110000"]);
  assert.match(env.document.body.textContent, /课程章节未能打开/);
  assert.doesNotMatch(env.document.body.textContent, /正在打开课程章节/);
});

test("a certified catalog child delegates TOP navigation when its parent cannot read the catalog", async () => {
  const catalog = catalogFixture();
  const inaccessible = new Element("iframe", { id: "frame_content-zj" });
  inaccessible.contentDocument = null;
  const current = pending({ selectedCourseId: "101", phase: "opening" });
  const top = environment({
    href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
    nodes: [catalog.menu, inaccessible],
    responder: () => ({ status: "ok", pending: current })
  });
  await top.api.evaluate();
  assert.deepEqual(top.navigations, []);
  assert.deepEqual(chapterOpens(top), []);
  assert.equal(catalog.menu.clicks, 0);
  assert.match(top.document.body.textContent, /正在等待课程章节加载/);
  const env = environment({
    href: catalog.document.baseURI, framed: true, nodes: [...catalog.document.body.children],
    responder(request) {
      if (request.action === "chapter") return { status: "ok", opened: true };
      return { status: "ok", pending: current };
    }
  });
  await env.api.evaluate();
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["status", "chapter", "status"]);
  const request = chapterOpens(env)[0];
  assert.equal(request.courseId, "101");
  const transfer = new URL(request.href);
  assert.equal(transfer.pathname, "/mycourse/transfer");
  const study = new URL(transfer.searchParams.get("refer"));
  assert.equal(study.searchParams.get("chapterId"), "303");
  assert.equal(study.searchParams.get("enc"), catalog.fields.enc.value);
  assert.deepEqual(env.navigations, []);
  assert.deepEqual(top.navigations, []);
  assert.equal(catalog.chapter.clicks, 0);
  assert.ok(!actions(env).some(action => ["arrived", "face", "advance"].includes(action)));
});

for (const current of [
  null,
  pending({ selectedCourseId: "999", phase: "opening" }),
  pending()
]) {
  test("a catalog child does not open a chapter without a matching opening selection: " +
    JSON.stringify(current), async () => {
    const catalog = catalogFixture();
    const env = environment({
      href: catalog.document.baseURI, framed: true, nodes: [...catalog.document.body.children],
      responder: () => ({ status: "ok", pending: current })
    });
    await env.api.evaluate();
    assert.deepEqual(actions(env), ["status"]);
    assert.deepEqual(env.navigations, []);
    assert.equal(catalog.chapter.clicks, 0);
  });
}

for (const status of ["hold", "unavailable"]) {
  test("a catalog child never falls back to script or frame navigation after the worker returns " + status,
    async () => {
      const catalog = catalogFixture();
      const env = environment({
        href: catalog.document.baseURI, framed: true, nodes: [...catalog.document.body.children],
        responder(request) {
          if (request.action === "chapter") return { status, reason: "top_gate", opened: false };
          return { status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) };
        }
      });
      for (let attempt = 0; attempt < 4; attempt++) {
        await env.api.evaluate();
        env.advance(5000);
      }
      assert.equal(chapterOpens(env).length, 3);
      assert.deepEqual(env.navigations, []);
      assert.equal(catalog.chapter.clicks, 0);
      assert.match(env.document.body.textContent, /课程章节未能打开/);
    });
}

test("a local stop while catalog status is pending prevents the TOP navigation request", async () => {
  const catalog = catalogFixture();
  let reply;
  const env = environment({
    href: catalog.document.baseURI, framed: true, nodes: [...catalog.document.body.children],
    responder(request, callback) {
      assert.equal(request.action, "status");
      reply = callback;
      return DEFER;
    }
  });
  const evaluating = env.api.evaluate();
  env.setStopReason("userStopped");
  reply({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) });
  await evaluating;
  assert.deepEqual(actions(env), ["status"]);
  assert.deepEqual(env.navigations, []);
  assert.equal(catalog.chapter.clicks, 0);
});

for (const [name, change] of [
  ["missing signature", catalog => { catalog.fields.enc.value = ""; }],
  ["missing course context", catalog => { catalog.fields.courseId.value = ""; }],
  ["mismatched course context", catalog => { catalog.fields.courseId.value = "999"; }],
  ["mismatched class context", catalog => { catalog.fields.clazzId.value = "999"; }],
  ["mismatched chapter element", catalog => { catalog.chapter.attrs.id = "cur999"; }],
  ["extra handler code", catalog => { catalog.chapter.attrs.onclick += ";otherAction()"; }],
  ["unknown handler", catalog => { catalog.chapter.attrs.onclick = "someOtherAction()"; }]
]) {
  test("the live catalog waits for complete matching DOM context: " + name, async () => {
    const catalog = catalogFixture();
    change(catalog);
    const env = environment({
      href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
      nodes: [catalog.menu, catalog.frame],
      responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
    });
    await env.api.evaluate();
    assert.match(env.document.body.textContent, /正在等待课程章节加载/);
    env.advance(15000);
    await env.api.evaluate();
    assert.deepEqual(env.navigations, []);
    assert.deepEqual(chapterOpens(env), []);
    assert.equal(catalog.menu.clicks, 0);
    assert.equal(catalog.group.clicks, 0);
    assert.equal(catalog.chapter.clicks, 0);
    assert.match(env.document.body.textContent, /课程章节未能打开/);
  });
}

test("a late catalog frame is discovered after the menu listener runs without a script default", async () => {
  const catalog = catalogFixture();
  const env = environment({
    href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
    nodes: [catalog.menu],
    responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
  });
  await env.api.evaluate();
  assert.deepEqual(env.navigations, []);
  assert.equal(catalog.menu.clicks, 1);
  assert.equal(catalog.menu.lastEvent.defaultPrevented, true);
  env.advance(15000);
  await env.api.evaluate();
  assert.match(env.document.body.textContent, /课程章节未能打开/);
  env.document.body.append(catalog.frame);
  await env.api.evaluate();
  assert.equal(chapterOpens(env).length, 1);
  assert.deepEqual(env.navigations, []);
  assert.equal(new URL(chapterTargets(env)[0]).pathname, "/mycourse/transfer");
});

for (const attributes of [
  { href: "javascript:;", "data-href": "/mycourse/studentstudy?courseid=101&clazzid=20&chapterId=30" },
  { href: "javascript:;", "data-url": "/mycourse/studentstudy?courseid=101&clazzid=20&chapterId=30" }
]) {
  test("a script chapter entry uses its literal study URL without executing script: " +
    JSON.stringify(attributes), async () => {
    const entry = new Element("a", attributes, "第一章");
    entry.click = () => { throw new Error("The page CSP blocks javascript: default actions"); };
    const env = environment({
      href: "https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20",
      nodes: [entry],
      responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
    });
    await env.api.evaluate();
    assert.deepEqual(chapterTargets(env), [
      "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=101&clazzid=20&chapterId=30"
    ]);
    assert.deepEqual(env.navigations, []);
    assert.deepEqual(actions(env), ["status", "chapter"]);
    assert.equal(entry.clicks, 0);
  });
}

for (const href of [
  "https://outside.example/mycourse/studentstudy?courseid=101",
  "/mycourse/studentstudy?courseid=999",
  "/mycourse/studentstudy?courseid=101&next=%2565xam",
  "/mycourse/studentstudy?courseid=101&courseid=102",
  "/mycourse/studentstudy?courseid=' + currentCourseId + '"
]) {
  test("an untrusted or dynamic script URL is never executed or navigated: " + href, async () => {
    const entry = new Element("a", {
      class: "catalog_name", href: "javascript:openChapter('" + href + "')"
    }, "第一章");
    const env = environment({
      href: "https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20",
      nodes: [entry],
      responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
    });
    await env.api.evaluate();
    env.advance(15000);
    await env.api.evaluate();
    assert.equal(entry.clicks, 0);
    assert.deepEqual(env.navigations, []);
    assert.deepEqual(chapterOpens(env), []);
    assert.match(env.document.body.textContent, /请手动进入课程章节/);
    assert.doesNotMatch(env.document.body.textContent, /正在打开课程章节/);
  });
}

test("a catalog label inside a javascript link does not trigger the ancestor's default action", async () => {
  const label = new Element("span", { class: "catalog_name" }, "第一章");
  const entry = new Element("a", { href: "javascript:void(0)" }).append(label);
  const env = environment({
    href: "https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20",
    nodes: [entry],
    responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
  });
  await env.api.evaluate();
  env.advance(15000);
  await env.api.evaluate();
  assert.equal(label.clicks, 0);
  assert.deepEqual(env.navigations, []);
  assert.deepEqual(chapterOpens(env), []);
  assert.match(env.document.body.textContent, /请手动进入课程章节/);
});

for (const throws of [false, true]) {
  test("a study navigation that never arrives has bounded retries and a final status, throws=" + throws,
    async () => {
      const target = STUDY.replace("courseid=10", "courseid=101");
      const entry = new Element("a", { href: target }, "第一章");
      let attempts = 0;
      const env = environment({
        href: "https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20",
        nodes: [entry],
        responder(request) {
          if (request.action === "chapter") {
            attempts++;
            if (throws) throw new Error("Synthetic navigation refusal");
            return { status: "ok", opened: true };
          }
          return { status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) };
        }
      });
      await env.api.evaluate();
      await env.api.evaluate();
      assert.equal(attempts, 1);
      env.advance(5000);
      await env.api.evaluate();
      env.advance(5000);
      await env.api.evaluate();
      assert.equal(attempts, 3);
      env.advance(5000);
      await env.api.evaluate();
      env.advance(600000);
      await env.api.evaluate();
      assert.equal(attempts, 3);
      assert.equal(entry.clicks, 0);
      assert.deepEqual(env.navigations, []);
      assert.ok(!actions(env).includes("arrived"));
      assert.match(env.document.body.textContent, /课程章节未能打开/);
      assert.doesNotMatch(env.document.body.textContent, /正在打开课程章节/);
    });
}

test("a menu that does not navigate is retried and still expires after the pending state disappears", async () => {
  const menu = new Element("a", {}, "章节");
  let current = pending({ selectedCourseId: "101", phase: "opening" });
  const env = environment({
    href: "https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20",
    nodes: [menu],
    responder: () => ({ status: "ok", pending: current })
  });
  await env.api.evaluate();
  env.advance(5000);
  await env.api.evaluate();
  assert.equal(menu.clicks, 2);
  current = null;
  menu.isConnected = false;
  env.advance(10000);
  await env.api.evaluate();
  assert.equal(menu.clicks, 2);
  assert.match(env.document.body.textContent, /课程章节未能打开/);
});

test("a study URL that renders after the catalog click can navigate immediately", async () => {
  const menu = new Element("a", {}, "章节");
  const env = environment({
    href: "https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20",
    nodes: [menu],
    responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
  });
  await env.api.evaluate();
  const target = STUDY.replace("courseid=10", "courseid=101");
  env.document.body.append(new Element("a", { href: target }, "第一章"));
  await env.api.evaluate();
  assert.equal(menu.clicks, 1);
  assert.deepEqual(chapterTargets(env), [target]);
  assert.deepEqual(env.navigations, []);
});

test("a different course's study page never acknowledges the selected arrival", async () => {
  const env = environment({
    responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
  });
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["status"]);
});

for (const gate of ["manual stop", "login risk"]) {
  test(`a ${gate} while wrapper status is pending prevents clicking the chapter`, async () => {
    let reply;
    const entry = new Element("a", { href: STUDY.replace("courseid=10", "courseid=101") }, "第一章");
    const env = environment({
      href: "https://i.chaoxing.com/visit/stucoursemiddle?courseid=101&clazzid=20", nodes: [entry],
      responder(request, callback) {
        assert.equal(request.action, "status");
        reply = callback;
        return DEFER;
      }
    });
    const evaluating = env.api.evaluate();
    assert.equal(typeof reply, "function");
    if (gate === "manual stop") env.setStopReason("userStopped");
    else env.document.body.append(new Element("p", {}, "多端登录"));
    reply({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) });
    await evaluating;
    assert.equal(entry.clicks, 0);
    assert.deepEqual(opens(env), []);
  });
}

test("a complete face, portal, claim, wrapper and arrived exchange preserves message ordering", async () => {
  let state = { status: "ok", pending: null, skippedCourseIds: [], portalUrl: PORTAL };
  const env = environment({
    nodes: [facePrompt()],
    responder(request) {
      if (request.action === "face") {
        state = { ...state, skippedCourseIds: ["10"], pending: pending() };
      } else if (request.action === "claim") {
        state.pending.selectedCourseId = request.courseId;
        state.pending.phase = "opening";
        return { ...plain(state), claimed: true };
      } else if (request.action === "arrived") {
        state.pending = null;
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["face"]);
  env.page(PORTAL, [courseCard("10").card, courseCard("101").card]);
  await env.api.evaluate();
  assert.equal(opens(env).length, 1);
  const entry = new Element("a", { href: STUDY.replace("courseid=10", "courseid=101") }, "第一章");
  env.page(opens(env)[0].href, [entry]);
  await env.api.evaluate();
  assert.equal(entry.clicks, 0);
  assert.deepEqual(chapterTargets(env), [entry.getAttribute("href")]);
  assert.deepEqual(env.navigations, []);
  env.page(STUDY.replace("courseid=10", "courseid=101"), [new Element("video")]);
  await env.api.evaluate();
  assert.equal(state.pending, null);
  assert.deepEqual(actions(env), ["face", "portal", "claim", "open", "status", "chapter", "status", "arrived"]);
  assert.equal(opens(env).length, 1);
  assert.deepEqual(chapterTargets(env), [entry.getAttribute("href")]);
  assert.deepEqual(env.navigations, []);
});

test("wrapper-page face content cannot report face before the real study page", async () => {
  const env = environment({
    href: "https://i.chaoxing.com/visit/stucoursemiddle?courseid=10&clazzid=20",
    nodes: [facePrompt()]
  });
  await env.api.evaluate();
  assert.ok(!actions(env).includes("face"));
});

test("an empty eligible list waits for rendering before reporting empty", async () => {
  let state = { status: "ok", pending: pending() };
  const env = environment({
    href: PORTAL, nodes: [courseCard("101", { total: 0 }).card],
    responder(request) {
      if (request.action === "empty") state = { status: "ok", pending: null };
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(14999);
  await env.api.evaluate();
  assert.ok(!actions(env).includes("empty"));
  env.advance(1);
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(actions(env).filter(action => action === "empty").length, 1);
  assert.deepEqual(env.navigations, []);
});

test("late eligible cards are selected after an empty report without losing the selection", async () => {
  let state = { status: "ok", pending: pending() };
  const env = environment({
    href: PORTAL, nodes: [courseCard("101", { total: 0 }).card],
    responder(request) {
      if (request.action === "empty") return { ...plain(state), waiting: true, terminal: false };
      if (request.action === "claim") {
        state.pending.selectedCourseId = request.courseId;
        state.pending.attemptedCourseIds.push(request.courseId);
        state.pending.phase = "opening";
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(15000);
  await env.api.evaluate();
  for (let index = 0; index < 10; index++) {
    env.advance(2000);
    await env.api.evaluate();
  }
  assert.equal(actions(env).filter(action => action === "empty").length, 1);
  assert.match(env.document.body.textContent, /等待课程列表加载/);
  env.document.body.append(courseCard("102").card);
  await env.api.evaluate();
  assert.equal(opens(env).length, 1);
  assert.equal(opens(env)[0].courseId, "102");
  await env.api.evaluate();
  assert.equal(opens(env).length, 1);
  assert.equal(state.pending.fromCourseId, "10");
  assert.equal(state.pending.startedAt, 100000);
});

for (const [label, reason] of [
  ["暂无章节内容", "noChapters"],
  ["暂无学习内容", "noStudyContent"]
]) {
  for (const framed of [false, true]) {
    test(`confirmed empty course reports its real reason and selects next, framed=${framed}: ${label}`, async () => {
      const opening = pending({
        selectedCourseId: "101", attemptedCourseIds: ["10", "101"], phase: "opening"
      });
      const env = environment({
        href: framed
          ? "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid=101&clazzid=20"
          : "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
        framed,
        nodes: [new Element("p", {}, label)],
        responder: () => ({ status: "ok", pending: opening })
      });
      await env.api.evaluate();
      assert.equal(env.gate("courseContentGate").confirmedEmpty, false);
      env.advance(14999);
      await env.api.evaluate();
      assert.ok(!actions(env).includes("noContent"));
      env.advance(1);
      await env.api.evaluate();
      assert.deepEqual(env.calls.filter(call => call.action === "noContent"), [{
        type: "courseNavigation", action: "noContent", courseId: "101", reason
      }]);
      assert.equal(env.gate("courseContentGate").confirmedEmpty, true);
      assert.equal(env.gate("courseContentGate").emptyReason, reason);
      await env.api.evaluate();
      assert.equal(actions(env).filter(action => action === "noContent").length, 1);
      assert.ok(!actions(env).includes("arrived"));
    });
  }
}

for (const variant of [
  "blank", "hidden", "prose", "real chapter", "real video", "attachments only", "risk", "user stop", "face"
]) {
  test(`empty-course detection preserves loading, visible content and priority gates: ${variant}`, async () => {
    const prompt = new Element("p", variant === "hidden" ? { hidden: "" } : {},
      variant === "prose" ? "本节介绍暂无章节内容提示的含义。" : "暂无章节内容");
    const nodes = variant === "blank" ? [] : [prompt];
    if (variant === "real chapter") nodes.push(chapterItem());
    if (variant === "real video") nodes.push(new Element("video"));
    if (variant === "attachments only") nodes.push(new Element("div", { class: "ans-attach-ct" }));
    if (variant === "risk") nodes.push(new Element("p", {}, "多端登录"));
    if (variant === "face") nodes.push(facePrompt());
    const env = environment({
      href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
      nodes, stopReason: variant === "user stop" ? "userStopped" : null,
      responder: () => ({
        status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" })
      })
    });
    await env.api.evaluate();
    env.advance(60000);
    await env.api.evaluate();
    assert.ok(!actions(env).includes("noContent"));
    assert.equal(env.gate("courseContentGate").confirmedEmpty, false);
  });
}

test("late chapter rendering revokes an empty content certificate before background approval", async () => {
  const env = environment({
    href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
    nodes: [new Element("p", {}, "暂无章节内容")],
    responder: request => ({
      status: request.action === "noContent" ? "hold" : "ok",
      pending: pending({ selectedCourseId: "101", phase: "opening" })
    })
  });
  await env.api.evaluate();
  env.advance(15000);
  assert.equal(env.gate("courseContentGate").confirmedEmpty, true);
  env.document.body.append(chapterItem());
  assert.equal(env.gate("courseContentGate").confirmedEmpty, false);
  await env.api.evaluate();
  assert.ok(!actions(env).includes("noContent"));
});

test("a replacement empty catalog must establish its own readiness window", async () => {
  const href = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20";
  const env = environment({
    href, nodes: [new Element("p", {}, "暂无章节内容")],
    responder: () => ({
      status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" })
    })
  });
  await env.api.evaluate();
  env.advance(15000);
  assert.equal(env.gate("courseContentGate").confirmedEmpty, true);
  env.page(href, [new Element("p", {}, "暂无章节内容")]);
  assert.equal(env.gate("courseContentGate").confirmedEmpty, false);
  env.advance(14999);
  assert.equal(env.gate("courseContentGate").confirmedEmpty, false);
  env.advance(1);
  assert.equal(env.gate("courseContentGate").confirmedEmpty, true);
});

for (const field of ["data-href", "data-url"]) {
  test(`supported ${field} chapter links revoke a stale empty marker`, async () => {
    const href = STUDY.replace("courseid=10", "courseid=101") + "&chapterId=303";
    const env = environment({
      href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
      nodes: [
        new Element("p", {}, "暂无章节内容"),
        new Element("a", { href: "javascript:;", [field]: href }, "第一章")
      ],
      responder: () => ({
        status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" })
      })
    });
    await env.api.evaluate();
    env.advance(15000);
    await env.api.evaluate();
    assert.ok(!actions(env).includes("noContent"));
    assert.ok(chapterTargets(env).includes(href));
    assert.equal(env.gate("courseContentGate").confirmedEmpty, false);
    assert.equal(env.gate().contentPresent, true);
  });
}

test("top content and pending homework are separately exposed to the empty-course veto", () => {
  const env = environment({ nodes: [new Element("video")] });
  assert.equal(env.gate().contentPresent, true);
  assert.equal(env.gate().homeworkPending, false);
  env.context.__afkHomeworkPending = true;
  assert.equal(env.gate().homeworkPending, true);
});

test("blank study keeps opening selection until a delayed empty marker can be certified", async () => {
  let current = pending({ selectedCourseId: "101", phase: "opening" });
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    responder(request) {
      if (request.action === "arrived") current = null;
      return { status: "ok", pending: current };
    }
  });
  await env.api.evaluate();
  assert.ok(!actions(env).includes("arrived"));
  env.advance(2000);
  env.document.body.append(new Element("p", {}, "暂无学习内容"));
  await env.api.evaluate();
  env.advance(15000);
  await env.api.evaluate();
  assert.deepEqual(env.calls.filter(call => call.action === "noContent"), [{
    type: "courseNavigation", action: "noContent", courseId: "101", reason: "noStudyContent"
  }]);
  assert.ok(!actions(env).includes("arrived"));
});

test("blank study acknowledges arrival only once its actual chapter content loads", async () => {
  let current = pending({ selectedCourseId: "101", phase: "opening" });
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    responder(request) {
      if (request.action === "arrived") current = null;
      return { status: "ok", pending: current };
    }
  });
  await env.api.evaluate();
  assert.ok(!actions(env).includes("arrived"));
  env.advance(2000);
  env.document.body.append(new Element("video"));
  await env.api.evaluate();
  assert.equal(current, null);
  assert.equal(actions(env).filter(action => action === "arrived").length, 1);
  await env.api.evaluate();
  assert.equal(actions(env).filter(action => action === "arrived").length, 1);
});

test("empty-report failure retries after backoff and never claims an ineligible course", async () => {
  let reports = 0;
  const env = environment({
    href: PORTAL, nodes: [courseCard("101", { total: 0 }).card],
    responder(request) {
      if (request.action === "empty") {
        reports++;
        return reports === 1 ? { status: "unavailable" } :
          { status: "ok", pending: pending(), waiting: true, terminal: false };
      }
      return { status: "ok", pending: pending() };
    }
  });
  await env.api.evaluate();
  env.advance(15000);
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(reports, 1);
  env.advance(10000);
  await env.api.evaluate();
  assert.equal(reports, 2);
  await env.api.evaluate();
  assert.equal(reports, 2);
  assert.deepEqual(opens(env), []);
  assert.ok(!actions(env).includes("claim"));
});

test("unavailable face service is retried after backoff without local navigation", async () => {
  const env = environment({ nodes: [facePrompt()], responder: () => ({ status: "unavailable" }) });
  await env.api.evaluate();
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["face"]);
  env.advance(10000);
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["face", "face"]);
  assert.deepEqual(env.navigations, []);
});

test("runtime response timeout releases evaluation and permits a bounded retry", async () => {
  const env = environment({ nodes: [facePrompt()], responder: () => DEFER });
  const first = env.api.evaluate();
  env.expireMessages();
  await first;
  assert.equal(env.timeouts.size, 0);
  await env.api.evaluate();
  assert.deepEqual(actions(env), ["face"]);
  env.advance(10000);
  const retry = env.api.evaluate();
  env.expireMessages();
  await retry;
  assert.deepEqual(actions(env), ["face", "face"]);
});

test("the module stops evaluating after pagehide", async () => {
  const env = environment({ nodes: [facePrompt()] });
  env.pagehide();
  await env.api.evaluate();
  assert.equal(env.intervals.size, 0);
  assert.deepEqual(env.calls, []);
});

test("restoring a cached page restarts exactly one navigation poller", async () => {
  const env = environment({ nodes: [facePrompt()] });
  env.pagehide();
  env.pageshow(false);
  assert.equal(env.intervals.size, 0);
  env.pageshow(true);
  env.pageshow(true);
  await env.poll();
  assert.equal(env.intervals.size, 1);
  assert.deepEqual(actions(env), ["face"]);
  env.api.stop();
  env.pageshow(true);
  assert.equal(env.intervals.size, 0);
});

test("late empty content on the selected study page retains the attempt until it can skip", async () => {
  let state = {
    status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" })
  };
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    responder(request) {
      if (request.action === "arrived") state.pending = null;
      if (request.action === "noContent") state.pending = pending({ fromCourseId: "101" });
      return plain(state);
    }
  });
  await env.api.evaluate();
  assert.ok(!actions(env).includes("arrived"), "A blank URL does not prove content arrived");
  env.document.body.append(new Element("p", {}, "暂无章节内容"));
  await env.api.evaluate();
  env.advance(14999);
  await env.api.evaluate();
  assert.ok(!actions(env).includes("noContent"));
  env.advance(1);
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(actions(env).filter(action => action === "noContent").length, 1);
  assert.ok(!actions(env).includes("arrived"));
});

test("a recorded empty course resumes a failed return after backoff without recording a second skip", async () => {
  let state = {
    status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" })
  };
  let attempts = 0;
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    nodes: [new Element("p", {}, "暂无章节内容")],
    responder(request) {
      if (request.action === "noContent") {
        attempts++;
        state.pending = pending({ fromCourseId: "101", retryReturn: attempts === 1 });
        if (attempts === 1) return { ...plain(state), status: "unavailable", reason: "navigation" };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(15000);
  await env.api.evaluate();
  assert.equal(attempts, 1);
  env.advance(9999);
  await env.api.evaluate();
  assert.equal(attempts, 1);
  env.advance(1);
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(attempts, 2);
  assert.match(env.document.body.textContent, /正在选择下一门课程/);
  assert.ok(!actions(env).includes("arrived"));
});

test("an exhausted empty-course return displays the recorded failure and does not loop", async () => {
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    nodes: [new Element("p", {}, "暂无章节内容")],
    responder: () => ({
      status: "ok", pending: pending({ fromCourseId: "101", returnExhausted: true })
    })
  });
  await env.api.evaluate();
  env.advance(60000);
  await env.api.evaluate();
  assert.match(env.document.body.textContent, /返回课程列表失败/);
  assert.ok(!actions(env).includes("noContent"));
});

test("a directly opened empty course starts the next-course flow without an existing selection", async () => {
  let state = { status: "ok", pending: null };
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    nodes: [new Element("p", {}, "暂无章节内容")],
    responder(request) {
      if (request.action === "noContent") state.pending = pending({ fromCourseId: "101" });
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(14999);
  await env.api.evaluate();
  assert.ok(!actions(env).includes("noContent"));
  env.advance(1);
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(actions(env).filter(action => action === "noContent").length, 1);
  assert.equal(state.pending.phase, "selecting");
  assert.equal(state.pending.fromCourseId, "101");
});

test("an observed attempt that expires cannot silently restart from the same empty document", async () => {
  let state = {
    status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" })
  };
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    responder: () => plain(state)
  });
  await env.api.evaluate();
  state.pending = null;
  env.document.body.append(new Element("p", {}, "暂无章节内容"));
  await env.api.evaluate();
  env.advance(60000);
  await env.api.evaluate();
  assert.ok(!actions(env).includes("noContent"));
});

test("visiting another course in the same document cannot forget an earlier expired attempt", async () => {
  let state = {
    status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" })
  };
  const first = STUDY.replace("courseid=10", "courseid=101");
  const second = STUDY.replace("courseid=10", "courseid=202");
  const env = environment({ href: first, responder: () => plain(state) });
  await env.api.evaluate();
  state.pending = pending({ selectedCourseId: "202", phase: "opening" });
  env.page(second);
  await env.api.evaluate();
  state.pending = null;
  env.page(first, [new Element("p", {}, "暂无章节内容")]);
  await env.api.evaluate();
  env.advance(15000);
  await env.api.evaluate();
  assert.ok(!actions(env).includes("noContent"));
});

test("portal reveals an offscreen course before declaring the eligible list empty", async () => {
  const item = courseCard("102", { progress: "" });
  const revealed = [];
  item.card.scrollIntoView = options => {
    revealed.push(options);
    item.card.querySelector(".course-progress").textContent = "任务点进度: 0/50";
  };
  let state = { status: "ok", pending: pending(), deferredCourseIds: ["101"] };
  const env = environment({
    href: PORTAL, nodes: [courseCard("101").card, item.card],
    responder(request) {
      if (request.action === "claim") {
        state.pending.selectedCourseId = request.courseId;
        state.pending.phase = "opening";
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(2000);
  await env.api.evaluate();
  assert.equal(revealed.length, 1);
  assert.equal(opens(env).length, 1);
  assert.equal(opens(env)[0].courseId, "102");
  assert.ok(!actions(env).includes("empty"));
  assert.equal(state.pending.startedAt, 100000);
  await env.api.evaluate();
  assert.equal(revealed.length, 1);
  assert.equal(opens(env).length, 1);
});

test("portal rendering only visits ordinary eligible identities with missing progress", async () => {
  const items = [
    courseCard("101", { progress: "" }),
    courseCard("102", { progress: "", title: "期末考试专用" }),
    courseCard("103", { progress: "", title: "心理健康" }),
    courseCard("104", { progress: "", policyExcluded: true }),
    courseCard("105", { progress: "", href: "https://outside.invalid/visit/stucoursemiddle?courseid=105" }),
    courseCard("106", { total: 0 }),
    courseCard("107", { completed: 54 }),
    courseCard("108", { progress: "" })
  ];
  const visits = [];
  items.forEach((item, index) => { item.card.scrollIntoView = () => visits.push(index); });
  const env = environment({
    href: PORTAL, nodes: items.map(item => item.card),
    responder: () => ({ status: "ok", pending: pending(), deferredCourseIds: ["101"] })
  });
  for (let index = 0; index < 20; index++) {
    await env.api.evaluate();
    env.advance(2000);
  }
  assert.deepEqual(visits, [7]);
  assert.equal(actions(env).filter(action => action === "empty").length, 1);
  assert.equal(opens(env).length, 0);
});

test("portal render scan is bounded and accepts a late candidate after its scan budget", async () => {
  const items = Array.from({ length: 100 }, (_, index) =>
    courseCard(String(1000 + index), { progress: "" }));
  let visits = 0;
  items.forEach(item => { item.card.scrollIntoView = () => { visits++; }; });
  let state = { status: "ok", pending: pending() };
  const env = environment({
    href: PORTAL, nodes: items.map(item => item.card),
    responder(request) {
      if (request.action === "claim") {
        state.pending.phase = "opening";
        state.pending.selectedCourseId = request.courseId;
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  for (let index = 0; index < 80; index++) {
    await env.api.evaluate();
    env.advance(2000);
  }
  assert.ok(visits > 0 && visits <= 64, "At most 64 card visits in one selection");
  const count = visits;
  await env.api.evaluate();
  assert.equal(visits, count);
  assert.equal(actions(env).filter(action => action === "empty").length, 1);
  items.at(-1).card.querySelector(".course-progress").textContent = "任务点进度: 0/20";
  await env.api.evaluate();
  assert.equal(opens(env).length, 1);
  assert.equal(opens(env)[0].courseId, "1099");
});

for (const change of ["stop", "risk", "pagehide", "document"]) {
  test("portal render scan rechecks " + change + " after its awaited state", async () => {
    const item = courseCard("102", { progress: "" });
    let visits = 0;
    item.card.scrollIntoView = () => { visits++; };
    let release;
    const env = environment({
      href: PORTAL, nodes: [item.card],
      responder(request, callback) { release = callback; return DEFER; }
    });
    const operation = env.api.evaluate();
    if (change === "stop") env.setStopReason("userStopped");
    if (change === "risk") env.document.body.append(new Element("p", {}, "登录已失效"));
    if (change === "pagehide") env.pagehide();
    if (change === "document") env.page(PORTAL, []);
    release({ status: "ok", pending: pending() });
    await operation;
    assert.equal(visits, 0);
    assert.ok(!actions(env).includes("claim"));
  });
}

test("a missing-progress card appearing after 45 seconds still gets a normal viewport visit", async () => {
  const completed = courseCard("101", { completed: 54 }).card;
  let state = { status: "ok", pending: pending() };
  const env = environment({
    href: PORTAL, nodes: [completed],
    responder(request) {
      if (request.action === "claim") {
        state.pending.phase = "opening";
        state.pending.selectedCourseId = request.courseId;
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(46000);
  const item = courseCard("102", { progress: "" });
  let visits = 0;
  item.card.scrollIntoView = () => {
    visits++;
    item.card.querySelector(".course-progress").textContent = "任务点进度: 0/20";
  };
  env.document.body.append(item.card);
  await env.api.evaluate();
  env.advance(2000);
  await env.api.evaluate();
  assert.equal(visits, 1);
  assert.equal(opens(env).length, 1);
  assert.equal(state.pending.startedAt, 100000);
});

for (const persistent of [false, true]) {
  test("failed viewport movement retries within a per-card budget, persistent=" + persistent, async () => {
    const item = courseCard("102", { progress: "" });
    let visits = 0;
    item.card.scrollIntoView = () => {
      visits++;
      if (persistent || visits === 1) throw new Error("Transient detached layout");
      item.card.querySelector(".course-progress").textContent = "任务点进度: 0/20";
    };
    let state = { status: "ok", pending: pending() };
    const env = environment({
      href: PORTAL, nodes: [item.card],
      responder(request) {
        if (request.action === "claim") {
          state.pending.phase = "opening";
          state.pending.selectedCourseId = request.courseId;
          return { ...plain(state), claimed: true };
        }
        return plain(state);
      }
    });
    for (let poll = 0; poll < 30; poll++) {
      await env.api.evaluate();
      env.advance(2000);
    }
    assert.equal(visits, persistent ? 3 : 2);
    assert.equal(opens(env).length, persistent ? 0 : 1);
  });
}

test("another tab's selection neither scrolls the list nor chooses a course", async () => {
  const item = courseCard("102", { progress: "" });
  let visits = 0;
  item.card.scrollIntoView = () => { visits++; };
  const env = environment({
    href: PORTAL, nodes: [item.card],
    responder: () => ({ status: "ok", pending: pending(), selectionOwned: false })
  });
  await env.api.evaluate();
  env.advance(46000);
  await env.api.evaluate();
  assert.equal(visits, 0);
  assert.ok(!actions(env).includes("claim"));
  assert.ok(!actions(env).includes("empty"));
});

test("an approved course link remains usable if its card is replaced while selecting", async () => {
  const item = courseCard("102");
  let state = { status: "ok", pending: pending() };
  const env = environment({
    href: PORTAL, nodes: [item.card],
    responder(request) {
      if (request.action === "claim") {
        item.link.isConnected = false;
        state.pending.phase = "opening";
        state.pending.selectedCourseId = request.courseId;
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  assert.equal(opens(env).length, 1);
  assert.equal(opens(env)[0].href,
    "https://i.chaoxing.com/visit/stucoursemiddle?courseid=102&clazzid=20");
  assert.equal(item.link.clicks, 0);
});

test("ordinary candidates stay ahead of a face course approved for a later retry", () => {
  const env = environment({
    href: PORTAL,
    nodes: [
      courseCard("101", { title: "人脸课程", total: 5 }).card,
      courseCard("102", { title: "普通课程", total: 50 }).card,
      courseCard("103", { title: "心理健康", total: 6 }).card
    ]
  });
  const result = env.api.courseCandidates(env.document, {
    skippedCourseIds: ["101", "103"], excludedCourseIds: ["103"],
    faceRetryCourseIds: ["101", "103"], pending: pending()
  });
  assert.deepEqual(Array.from(result, item => item.courseId), ["102", "101"]);
  assert.deepEqual(Array.from(env.api.courseCandidates(env.document, {
    faceRetryCourseIds: ["101"], excludedCourseIds: ["101"], skippedCourseIds: ["101"]
  }), item => item.courseId), ["102"]);
});

test("an empty ordinary list requests the bounded face stage and then reopens its candidate", async () => {
  let state = { status: "ok", pending: pending(), skippedCourseIds: ["101"] };
  const env = environment({
    href: PORTAL, nodes: [courseCard("101").card],
    responder(request) {
      if (request.action === "retryFaces") {
        state.faceRetryCourseIds = ["101"];
        state.pending.faceRetry = { attemptedCourseIds: [] };
      }
      if (request.action === "claim") {
        state.pending.phase = "opening";
        state.pending.selectedCourseId = request.courseId;
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(15000);
  await env.api.evaluate();
  assert.equal(actions(env).filter(action => action === "retryFaces").length, 1);
  await env.api.evaluate();
  assert.equal(opens(env).length, 1);
  assert.equal(opens(env)[0].courseId, "101");
  assert.equal(state.pending.startedAt, 100000);
});

test("an offscreen ordinary course is rendered before switching to face retries", async () => {
  const ordinary = courseCard("102", { progress: "" });
  ordinary.card.scrollIntoView = () => {
    ordinary.card.querySelector(".course-progress").textContent = "任务点进度: 0/50";
  };
  const env = environment({
    href: PORTAL, nodes: [courseCard("101").card, ordinary.card],
    responder(request) {
      return {
        status: "ok", pending: pending(), skippedCourseIds: ["101"],
        ...(request.action === "claim" ? { claimed: true } : {})
      };
    }
  });
  await env.api.evaluate();
  env.advance(2000);
  await env.api.evaluate();
  assert.ok(!actions(env).includes("retryFaces"));
  assert.equal(opens(env)[0].courseId, "102");
});

test("a newly rendering ordinary course also stays ahead after the face stage has started", async () => {
  const ordinary = courseCard("102", { progress: "" });
  ordinary.card.scrollIntoView = () => {
    ordinary.card.querySelector(".course-progress").textContent = "任务点进度: 0/50";
  };
  let state = {
    status: "ok", pending: pending({ faceRetry: { attemptedCourseIds: [] } }),
    skippedCourseIds: ["101"], faceRetryCourseIds: ["101"]
  };
  const env = environment({
    href: PORTAL, nodes: [courseCard("101", { total: 4 }).card, ordinary.card],
    responder(request) {
      if (request.action === "claim") {
        state.pending.phase = "opening";
        state.pending.selectedCourseId = request.courseId;
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(2000);
  await env.api.evaluate();
  assert.equal(opens(env).length, 1);
  assert.equal(opens(env)[0].courseId, "102");
});

test("a temporary scroll failure keeps ordinary courses first throughout the retry delay", async () => {
  const ordinary = courseCard("102", { progress: "" });
  let visits = 0;
  ordinary.card.scrollIntoView = () => {
    visits++;
    if (visits === 1) throw new Error("Layout still rendering");
    ordinary.card.querySelector(".course-progress").textContent = "任务点进度: 0/50";
  };
  let state = {
    status: "ok", pending: pending({ faceRetry: { attemptedCourseIds: [] } }),
    skippedCourseIds: ["101"], faceRetryCourseIds: ["101"]
  };
  const env = environment({
    href: PORTAL, nodes: [courseCard("101").card, ordinary.card],
    responder(request) {
      if (request.action === "claim") {
        state.pending.phase = "opening";
        state.pending.selectedCourseId = request.courseId;
        return { ...plain(state), claimed: true };
      }
      return plain(state);
    }
  });
  await env.api.evaluate();
  env.advance(2000);
  await env.api.evaluate();
  assert.equal(opens(env).length, 0);
  env.advance(8000);
  await env.api.evaluate();
  env.advance(2000);
  await env.api.evaluate();
  assert.equal(visits, 2);
  assert.equal(opens(env)[0].courseId, "102");
});

test("the real chapter menu dispatches its page handler without a javascript URL default action", async () => {
  const menu = new Element("a", {
    href: "javascript:void(0);", "data-url": "/mooc2-ans/mycourse/studentcourse"
  }, "章节 NEW");
  Object.defineProperty(menu, "innerText", { get: () => "章节" });
  let navigated = false;
  menu.onDispatch = event => {
    assert.equal(event.type, "click");
    assert.equal(event.bubbles, true);
    assert.equal(event.defaultPrevented, true);
    navigated = true;
  };
  menu.click = () => { throw new Error("Must not invoke the javascript default URL"); };
  const env = environment({
    href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
    nodes: [menu],
    responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
  });
  await env.api.evaluate();
  await env.api.evaluate();
  assert.equal(navigated, true);
  assert.equal(menu.clicks, 1);
  assert.deepEqual(chapterOpens(env), []);
});

for (const route of ["/exam/list", "https://outside.invalid/mycourse/studentcourse",
  "/mooc2-ans/mycourse/studentcourse?courseid=999"]) {
  test("a chapter-labelled script menu with unrelated routing stays untouched: " + route, async () => {
    const menu = new Element("a", { href: "javascript:run()", "data-url": route }, "章节");
    const env = environment({
      href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
      nodes: [menu],
      responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
    });
    await env.api.evaluate();
    assert.equal(menu.clicks, 0);
  });
}

for (const gate of ["pagehide", "stop", "document", "url"]) {
  test("a delayed status response cannot click the chapter menu after " + gate, async () => {
    const menu = new Element("a", {
      href: "javascript:void(0)", "data-url": "/mooc2-ans/mycourse/studentcourse"
    }, "章节");
    let release;
    const href = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20";
    const env = environment({
      href, nodes: [menu],
      responder(request, callback) { release = callback; return DEFER; }
    });
    const operation = env.api.evaluate();
    if (gate === "pagehide") env.pagehide();
    if (gate === "stop") env.api.stop();
    if (gate === "document") env.page(href, [menu]);
    if (gate === "url") env.context.location.href = href.replace("courseid=101", "courseid=999");
    release({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) });
    await operation;
    assert.equal(menu.clicks, 0);
  });
}

for (const src of [
  "/mooc2-ans/mycourse/studentcourse?courseid=999",
  "https://mooc1.chaoxing.com/mooc2-ans/mycourse/studentcourse?courseid=101"
]) {
  test("an unrelated catalog frame cannot suppress the current chapter menu: " + src, async () => {
    const menu = new Element("a", {
      href: "javascript:void(0)", "data-url": "/mooc2-ans/mycourse/studentcourse"
    }, "章节");
    const env = environment({
      href: "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=101&clazzid=20",
      nodes: [menu, new Element("iframe", { src })],
      responder: () => ({ status: "ok", pending: pending({ selectedCourseId: "101", phase: "opening" }) })
    });
    await env.api.evaluate();
    assert.equal(menu.clicks, 1);
    assert.equal(menu.lastEvent.defaultPrevented, true);
  });
}

test("old face stop resumes only for the worker-approved current return attempt", async () => {
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    nodes: [new Element("video")],
    stopReason: "faceCaptureCourse",
    responder: () => ({
      status: "ok", selectionOwned: true, faceRetryCourseIds: ["101"],
      pending: pending({ selectedCourseId: "101", phase: "opening" })
    })
  });
  let resumes = 0;
  env.context.__afkPlaybackRuntime = {
    resumeFaceReentry() { resumes++; env.setStopReason(null); return true; }
  };
  await env.api.evaluate();
  assert.equal(resumes, 1);
  assert.ok(!actions(env).includes("face"));
});

test("a face requirement found again by the playback driver exits instead of repeatedly resuming", async () => {
  const env = environment({
    href: STUDY.replace("courseid=10", "courseid=101"),
    nodes: [new Element("video")],
    stopReason: "faceCaptureCourse",
    responder: () => ({
      status: "ok", selectionOwned: true, faceRetryCourseIds: ["101"],
      pending: pending({ selectedCourseId: "101", phase: "opening" })
    })
  });
  let resumes = 0;
  env.context.__afkPlaybackRuntime = {
    resumeFaceReentry() { resumes++; return false; }
  };
  await env.api.evaluate();
  assert.equal(resumes, 1);
  assert.equal(actions(env).filter(action => action === "face").length, 1);
});

for (const gate of ["other owner", "other selected course", "user stop", "login", "face remains"]) {
  test("face return does not resume through " + gate, async () => {
    const env = environment({
      href: STUDY.replace("courseid=10", "courseid=101"),
      nodes: [new Element("video"),
        ...(gate === "face remains" ? [facePrompt()] : []),
        ...(gate === "login" ? [new Element("p", {}, "登录已失效")] : [])],
      stopReason: gate === "user stop" ? "userStopped" : "faceCaptureCourse",
      responder: () => ({
        status: "ok", selectionOwned: gate !== "other owner", faceRetryCourseIds: ["101"],
        pending: pending({ selectedCourseId: gate === "other selected course" ? "102" : "101",
          phase: "opening" })
      })
    });
    let resumes = 0;
    env.context.__afkPlaybackRuntime = { resumeFaceReentry() { resumes++; } };
    await env.api.evaluate();
    assert.equal(resumes, 0);
    if (gate === "face remains") assert.equal(actions(env).filter(x => x === "face").length, 1);
  });
}
