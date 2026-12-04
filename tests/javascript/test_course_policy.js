"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "extension", "course_policy.js"), "utf8");
const KEY = "afk-excluded-course-ids";

class Events {
  constructor() {
    this.listeners = new Map();
    this.events = [];
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event) {
    this.events.push(event);
    for (const listener of this.listeners.get(event.type) || []) listener(event);
    return true;
  }
}

function matches(node, selector) {
  if (selector.includes(" ")) {
    const split = selector.lastIndexOf(" ");
    const parent = selector.slice(0, split);
    const child = selector.slice(split + 1);
    if (!matches(node, child)) return false;
    for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (matches(ancestor, parent)) return true;
    }
    return false;
  }
  const attr = selector.match(/^([a-z]+)?\[([a-z-]+)\]$/i);
  if (attr) return (!attr[1] || node.tagName.toLowerCase() === attr[1]) &&
    Object.prototype.hasOwnProperty.call(node.attrs, attr[2]);
  if (selector.startsWith(".")) return (node.attrs.class || "").split(/\s+/).includes(selector.slice(1));
  if (selector.startsWith("#")) return node.attrs.id === selector.slice(1);
  return node.tagName.toLowerCase() === selector;
}

class Element extends Events {
  constructor(tag = "div", attrs = {}, text = "") {
    super();
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.ownText = text;
    this.children = [];
    this.parentElement = null;
  }

  get textContent() {
    return this.ownText + this.children.map(child => child.textContent).join("");
  }

  set textContent(value) {
    this.ownText = value;
    this.children = [];
  }

  append(...children) {
    for (const child of children) {
      child.parentElement = this;
      this.children.push(child);
    }
    return this;
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (selector.split(",").some(part => matches(node, part.trim()))) return node;
    }
    return null;
  }

  querySelectorAll(selector) {
    const result = [];
    const visit = node => {
      for (const child of node.children) {
        if (selector.split(",").some(part => matches(child, part.trim()))) result.push(child);
        visit(child);
      }
    };
    visit(this);
    return result;
  }
}

class Document extends Events {
  constructor(title, href) {
    super();
    this.title = title;
    this.baseURI = href;
    this.documentElement = new Element("html");
    this.body = new Element("body");
    this.documentElement.append(this.body);
  }

  querySelectorAll(selector) {
    const found = this.documentElement.querySelectorAll(selector);
    if (selector.split(",").some(part => matches(this.documentElement, part.trim()))) {
      found.unshift(this.documentElement);
    }
    return found;
  }
}

function media(tag) {
  const node = new Element(tag);
  node.paused = false;
  node.pauseCount = 0;
  node.pause = () => {
    node.paused = true;
    node.pauseCount += 1;
  };
  node.play = () => assert.fail("The exclusion policy must never play media");
  return node;
}

function video() {
  return media("video");
}

function audio() {
  return media("audio");
}

function sharedStorage(initial = {}) {
  const data = { ...initial };
  const listeners = [];
  const pending = [];
  const writes = [];
  const emit = (key, value, area = "local") => {
    const oldValue = data[key];
    if (area === "local") {
      if (value === undefined) delete data[key];
      else data[key] = value;
    }
    for (const listener of listeners) listener({ [key]: { oldValue, newValue: value } }, area);
  };
  const chrome = {
    runtime: {},
    storage: {
      local: {
        get(key, callback) {
          const snapshot = { [key]: data[key] };
          pending.push(() => callback(snapshot));
        },
        set(record, callback) {
          writes.push(record);
          pending.push(() => {
            for (const [key, value] of Object.entries(record)) emit(key, value);
            callback();
          });
        }
      },
      onChanged: { addListener: listener => listeners.push(listener) }
    }
  };
  return {
    chrome, data, writes, emit,
    flushOne() { pending.shift()?.(); },
    flush() {
      let budget = 1000;
      while (pending.length) {
        assert.ok(budget-- > 0, "Storage updates must converge");
        pending.shift()();
      }
    }
  };
}

test("a stale policy read cannot restore a face ID removed by navigation migration", () => {
  const storage = sharedStorage({ [KEY]: ["101", "888"] });
  environment({
    title: "心理健康", href: "https://courses.example/study?courseid=999", storage
  });
  storage.emit(KEY, ["888"]);
  storage.flush();
  assert.deepEqual(ids(storage.data[KEY]), ["888", "999"]);
  assert.ok(storage.writes.every(write => !write[KEY].includes("101")));
});

function environment({ title = "数学", href = "https://courses.example/study?courseid=10",
  storage = sharedStorage(), parent = null, preferences, setup = () => {} } = {}) {
  const document = new Document(title, href);
  const events = new Events();
  const observers = [];
  const timers = new Map();
  const delays = [];
  let nextTimer = 0;
  const window = {
    document, location: { href }, ...{
      addEventListener: events.addEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events)
    }
  };
  window.parent = parent || window;
  setup(document);
  const sandbox = {
    window, document, location: window.location, chrome: storage.chrome,
    __afkCoursePreferences: preferences,
    URL, URLSearchParams,
    addEventListener: window.addEventListener,
    CustomEvent: class {
      constructor(type, options) {
        this.type = type;
        Object.assign(this, options);
      }
    },
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe(target, options) {
        this.target = target;
        this.options = options;
      }
      disconnect() {
        this.disconnected = true;
      }
    },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      delays.push(delay);
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: "course_policy.js" });
  return {
    sandbox, document, window, storage, observers, timers, delays,
    policy: sandbox.__afkCoursePolicy,
    flushTimers() {
      for (const [id, callback] of [...timers]) {
        timers.delete(id);
        callback();
      }
    },
    mutate(doc = document) {
      for (const observer of observers) {
        if (!observer.disconnected && observer.target === doc.documentElement) observer.callback([]);
      }
    }
  };
}

function card(name, id, { href = false, onclick = false } = {}) {
  const node = new Element("li", { class: "course-card" });
  const title = new Element("span", { class: "course-name" }, name);
  node.append(title);
  if (href) node.append(new Element("a", { href: `/study?courseId=${id}` }, "进入"));
  else if (onclick) node.attrs.onclick = `enterCourse(${id})`;
  else node.attrs["data-courseid"] = id;
  node.click = () => assert.fail("The exclusion policy must never click");
  return node;
}

const ids = value => Array.from(value);

test("Chinese and English course identities exclude and pause actual videos", () => {
  for (const title of ["心理健康", "大学生 心 理 健 康 教育", "Mental Health",
    "PSYCHOLOGICAL HEALTH", "心理\n健康"]) {
    const media = video();
    const env = environment({ title, setup: doc => doc.body.append(media) });
    assert.equal(env.policy.isExcluded(), true, title);
    assert.equal(env.sandbox.__afkCourseExcluded, true);
    assert.ok(media.pauseCount > 0);
    env.storage.flush();
    assert.deepEqual(ids(env.storage.data[KEY]), ["10"]);
    assert.ok(env.document.events.some(event =>
      event.type === "afk-course-exclusion" && event.detail.excluded));
  }
});

test("Explicit course-title text and data attributes identify courses", () => {
  for (const title of [
    new Element("h1", { class: "course-title" }, "心理健康教育"),
    new Element("span", { "data-course-name": "mental health" }, ""),
    new Element("h2", { id: "courseTitle", title: "Psychological Health" }, "课程"),
    new Element("div", { class: "course-info" }).append(new Element("h3", {}, "心理健康"))
  ]) {
    const env = environment({ title: "课程学习", setup: doc => doc.body.append(title) });
    assert.equal(env.policy.isExcluded(), true);
    env.storage.flush();
    assert.deepEqual(ids(env.storage.data[KEY]), ["10"]);
  }
});

test("Math, body text, and arbitrary question titles remain unaffected", () => {
  const media = video();
  const env = environment({
    setup: doc => doc.body.append(media,
      new Element("p", {}, "今天讨论心理健康及 mental health"),
      new Element("h3", { class: "question-title" }, "心理健康的含义是什么？"),
      new Element("span", { class: "course-title" }, "数学"))
  });
  env.storage.flush();
  assert.equal(env.policy.isExcluded(), false);
  assert.equal(env.sandbox.__afkCourseExcluded, false);
  assert.equal(media.pauseCount, 0);
  assert.equal(env.storage.writes.length, 0);
  assert.equal(env.policy.isExcludedCourseName("Environmental health"), false);
  assert.equal(env.policy.isExcludedCourseName("mental healthy habits"), false);
});

test("Named data attributes do not match question text inside their containers", () => {
  const env = environment({
    setup: doc => {
      doc.body.attrs["data-course-name"] = "数学";
      doc.body.append(new Element("p", {}, "心理健康及 mental health 都是题目文字"));
    }
  });
  env.storage.flush();
  assert.equal(env.policy.isExcluded(), false);
  assert.equal(env.storage.writes.length, 0);
});

test("Same-origin ancestor identities and numeric URL/data IDs are included", () => {
  const parentMedia = video();
  const parent = environment({
    title: "心理健康", href: "https://courses.example/study?courseId=42",
    setup: doc => {
      doc.body.attrs["data-course-id"] = "0042";
      doc.body.append(parentMedia);
    }
  });
  const childMedia = video();
  const child = environment({
    title: "播放器", href: "https://courses.example/player?courseid=43&classid=99",
    storage: parent.storage, parent: parent.window,
    setup: doc => doc.body.append(childMedia)
  });
  assert.deepEqual(ids(child.policy.courseIds()), ["43", "42"]);
  assert.equal(child.policy.isExcluded(), true);
  parent.storage.flush();
  assert.deepEqual(ids(parent.storage.data[KEY]), ["42"],
    "An unrelated child ID must not be learned from an ancestor's identity");
  assert.ok(childMedia.pauseCount > 0);
  assert.ok(parentMedia.pauseCount > 0);
});

test("Cross-origin ancestors are never inspected", () => {
  const parent = {};
  Object.defineProperty(parent, "document", { get() { throw new Error("SecurityError"); } });
  parent.parent = parent;
  const env = environment({ parent });
  assert.equal(env.policy.isExcluded(), false);
  assert.deepEqual(ids(env.policy.courseIds()), ["10"]);
});

test("Stored IDs and cross-frame storage changes pause matching courses only", () => {
  const storage = sharedStorage({ [KEY]: ["42"] });
  const matchingVideo = video();
  const matching = environment({
    href: "https://courses.example/player?courseid=42", storage,
    setup: doc => doc.body.append(matchingVideo)
  });
  const otherVideo = video();
  const other = environment({ storage, setup: doc => doc.body.append(otherVideo) });
  storage.flush();
  assert.equal(matching.policy.isExcluded(), true);
  assert.ok(matchingVideo.pauseCount > 0);
  assert.equal(other.policy.isExcluded(), false);
  assert.equal(otherVideo.pauseCount, 0);

  storage.emit(KEY, ["42", "10"], "sync");
  assert.equal(other.sandbox.__afkCourseExcluded, false);
  storage.emit("other-key", ["10"]);
  assert.equal(other.sandbox.__afkCourseExcluded, false);
  storage.emit(KEY, ["42", "10"]);
  assert.equal(other.sandbox.__afkCourseExcluded, true);
  assert.ok(otherVideo.pauseCount > 0);
  storage.emit(KEY, ["42"]);
  assert.equal(other.policy.isExcluded(), false);
  storage.flush();
});

test("Only explicitly named excluded course cards teach linked numeric IDs", () => {
  const mental = card("心理健康", "42", { href: true });
  const english = card("Mental Health", "43");
  const math = card("数学", "10");
  math.append(new Element("p", {}, "心理健康是一道题的文字"));
  const ignoredOnclick = card("心理健康", "99", { onclick: true });
  const invalidId = card("心理健康", "not-a-number", { href: true });
  const media = video();
  const storage = sharedStorage();
  const catalog = environment({
    title: "课程列表", href: "https://courses.example/catalog", storage,
    setup: doc => doc.body.append(mental, english, math, ignoredOnclick, invalidId, media)
  });
  const childMedia = video();
  const child = environment({
    title: "播放器", href: "https://courses.example/player?courseid=42", storage,
    setup: doc => doc.body.append(childMedia)
  });
  storage.flush();
  assert.deepEqual(ids(storage.data[KEY]), ["42", "43"]);
  assert.deepEqual(ids(catalog.policy.courseIds()), []);
  assert.equal(catalog.policy.isExcluded(), false);
  assert.equal(media.pauseCount, 0);
  assert.equal(child.sandbox.__afkCourseExcluded, true);
  assert.ok(childMedia.pauseCount > 0);
  assert.equal(catalog.policy.isExcludedCourseCard(mental), true);
  assert.equal(catalog.policy.isExcludedCourseCard(math), false);
});

test("The synchronous gate reevaluates identity, data IDs, and location immediately", () => {
  const media = video();
  const env = environment({
    storage: sharedStorage({ [KEY]: ["42"] }),
    setup: doc => doc.body.append(media)
  });
  env.storage.flush();
  env.window.location.href = "https://courses.example/player?courseid=42";
  assert.equal(env.policy.isExcluded(), true);
  assert.ok(media.pauseCount > 0);
  env.window.location.href = "https://courses.example/player";
  env.document.body.attrs["data-courseid"] = "42";
  assert.equal(env.policy.isExcluded(), true);
  delete env.document.body.attrs["data-courseid"];
  env.document.title = "心 理 健 康";
  assert.equal(env.policy.isExcluded(), true);
  env.document.title = "数学";
  assert.equal(env.policy.isExcluded(), false);
});

test("DOM changes debounce for 500 ms, include ancestor changes, and pause new videos", () => {
  const parent = environment({ href: "https://courses.example/study?courseid=42" });
  const child = environment({
    title: "播放器", href: "https://courses.example/player",
    parent: parent.window, storage: parent.storage
  });
  parent.storage.flush();
  parent.document.title = "心理健康";
  child.mutate(parent.document);
  child.mutate(parent.document);
  assert.equal(child.timers.size, 1);
  assert.deepEqual(child.delays, [500, 500]);
  child.flushTimers();
  assert.equal(child.sandbox.__afkCourseExcluded, true);
  const newVideo = video();
  child.document.body.append(newVideo);
  child.mutate();
  child.flushTimers();
  assert.ok(newVideo.pauseCount > 0);
  newVideo.paused = false;
  const count = newVideo.pauseCount;
  child.document.dispatchEvent({ type: "play", target: newVideo });
  assert.ok(newVideo.pauseCount > count);
  parent.storage.flush();
});

test("IDs are sanitized, bounded, and isolated from nonnumeric URL metadata", () => {
  const raw = Array.from({ length: 400 }, (_, index) => String(index + 1));
  raw.push("invalid", "-1", "1.2", "1e3", {}, null, 9, "0009", Number.MAX_SAFE_INTEGER + 1);
  const env = environment({
    href: "https://courses.example/study?courseid=not-numeric&classid=999",
    storage: sharedStorage({ [KEY]: raw })
  });
  env.storage.flush();
  assert.equal(env.storage.data[KEY].length, env.policy.maxExcludedCourseIds);
  assert.ok(env.storage.data[KEY].every(id => typeof id === "string" && /^\d+$/.test(id)));
  assert.deepEqual(ids(env.policy.courseIds()), []);
  assert.equal(env.policy.isExcluded(), false);
  assert.deepEqual(ids(env.policy.courseIdsFromUrl(
    "https://courses.example/study?COURSE_ID=00042&classid=99#courseId=43")), ["42", "43"]);
  assert.deepEqual(ids(env.policy.courseIdsFromUrl("javascript:enter?courseid=99")), []);
});

test("Concurrent explicit discoveries from different frames converge without lost IDs", () => {
  const storage = sharedStorage();
  environment({ title: "心理健康", href: "https://courses.example/study?courseid=42", storage });
  environment({ title: "Mental Health", href: "https://courses.example/study?courseid=43", storage });
  storage.flush();
  assert.deepEqual(ids(storage.data[KEY]), ["42", "43"]);
});

test("Identity exclusion works without chrome storage or mutation observers", () => {
  const media = video();
  const env = environment({ title: "数学", setup: doc => doc.body.append(media) });
  const sandbox = {
    document: env.document, window: env.window, URL, URLSearchParams,
    setTimeout: () => 1, clearTimeout: () => {}
  };
  env.document.title = "心理健康";
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  assert.equal(sandbox.__afkCoursePolicy.isExcluded(), true);
  assert.ok(media.pauseCount > 0);
});

test("Audio exclusion: explicit Chinese and English course titles pause video and audio", () => {
  for (const title of ["心理健康", "Mental Health"]) {
    const clip = video();
    const track = audio();
    const env = environment({ title, setup: doc => doc.body.append(clip, track) });
    assert.equal(env.sandbox.__afkCourseExcluded, true);
    assert.equal(clip.paused, true, title);
    assert.equal(track.paused, true, title);
    assert.ok(clip.pauseCount > 0);
    assert.ok(track.pauseCount > 0);
  }
});

test("Audio exclusion: asynchronous initial storage discovery stops already-playing audio", () => {
  const storage = sharedStorage({ [KEY]: ["42"] });
  const clip = video();
  const track = audio();
  const matching = environment({
    href: "https://courses.example/player?courseid=42", storage,
    setup: doc => doc.body.append(clip, track)
  });
  const otherTrack = audio();
  const other = environment({ storage, setup: doc => doc.body.append(otherTrack) });
  assert.equal(matching.sandbox.__afkCourseExcluded, false);
  assert.equal(clip.paused, false);
  assert.equal(track.paused, false);
  assert.equal(track.pauseCount, 0);
  storage.flush();
  // Inspect callback effects directly; calling isExcluded() here would hide a missed reevaluation.
  assert.equal(matching.sandbox.__afkCourseExcluded, true);
  assert.equal(clip.paused, true);
  assert.equal(track.paused, true);
  assert.ok(track.pauseCount > 0);
  assert.equal(other.sandbox.__afkCourseExcluded, false);
  assert.equal(otherTrack.paused, false);
  assert.equal(otherTrack.pauseCount, 0);
});

test("Audio exclusion: later local-storage updates stop audio without affecting other courses", () => {
  const storage = sharedStorage();
  const track = audio();
  const matching = environment({
    href: "https://courses.example/player?courseid=42", storage,
    setup: doc => doc.body.append(track)
  });
  const otherTrack = audio();
  const other = environment({ storage, setup: doc => doc.body.append(otherTrack) });
  storage.flush();
  storage.emit(KEY, ["42"], "sync");
  storage.emit("other-key", ["42"]);
  assert.equal(track.paused, false);
  storage.emit(KEY, ["42"]);
  assert.equal(matching.sandbox.__afkCourseExcluded, true);
  assert.equal(track.paused, true);
  assert.equal(other.sandbox.__afkCourseExcluded, false);
  assert.equal(otherTrack.paused, false);
});

test("Audio exclusion: delayed ancestor title recognition pauses audio in child and ancestor", () => {
  const parentTrack = audio();
  const parent = environment({
    href: "https://courses.example/study?courseid=42",
    setup: doc => doc.body.append(parentTrack)
  });
  const childTrack = audio();
  const childClip = video();
  const child = environment({
    title: "播放器", href: "https://courses.example/player",
    storage: parent.storage, parent: parent.window,
    setup: doc => doc.body.append(childTrack, childClip)
  });
  parent.storage.flush();
  parent.document.title = "心理健康";
  child.mutate(parent.document);
  assert.equal(childTrack.paused, false);
  assert.equal(parentTrack.paused, false);
  child.flushTimers();
  assert.equal(child.sandbox.__afkCourseExcluded, true);
  assert.equal(childTrack.paused, true);
  assert.equal(childClip.paused, true);
  assert.equal(parentTrack.paused, true);
});

test("Audio exclusion: a course-title element changing later stops already-playing audio", () => {
  const title = new Element("h1", { class: "course-title" }, "数学");
  const track = audio();
  const env = environment({
    title: "课程学习", setup: doc => doc.body.append(title, track)
  });
  env.storage.flush();
  assert.equal(track.paused, false);
  title.textContent = "大学生心理健康教育";
  env.mutate();
  assert.equal(track.paused, false);
  env.flushTimers();
  assert.equal(env.sandbox.__afkCourseExcluded, true);
  assert.equal(track.paused, true);
});

test("Audio exclusion: play events stop newly inserted and restarted audio immediately", () => {
  const env = environment({ title: "心理健康" });
  env.storage.flush();
  const track = audio();
  env.document.body.append(track);
  assert.equal(track.paused, false);
  env.document.dispatchEvent({ type: "play", target: track });
  assert.equal(track.paused, true);
  const previous = track.pauseCount;
  track.paused = false;
  env.document.dispatchEvent({ type: "play", target: track });
  assert.equal(track.paused, true);
  assert.ok(track.pauseCount > previous);
});

test("the mental-health playback preference leaves media playing without learning an exclusion", () => {
  const clip = video();
  const env = environment({
    title: "大学生心理健康教育", href: "https://courses.example/study?courseid=267261427",
    preferences: { skipMentalHealth: false }, setup: doc => doc.body.append(clip)
  });
  env.storage.flush();
  assert.equal(env.sandbox.__afkCoursePolicy.isExcluded(), false);
  assert.equal(env.sandbox.__afkCoursePolicy.isExcludedCourseName("心理健康"), false);
  assert.equal(clip.paused, false);
  assert.equal((env.storage.data[KEY] || []).includes("267261427"), false);
  env.document.dispatchEvent({ type: "play", target: clip });
  assert.equal(clip.paused, false);
});

test("enabling mental-health playback preserves explicitly stored exclusions", () => {
  const clip = video();
  const storage = sharedStorage({ [KEY]: ["777"] });
  const env = environment({
    title: "心理健康", href: "https://courses.example/study?courseid=777", storage,
    preferences: { skipMentalHealth: false }, setup: doc => doc.body.append(clip)
  });
  storage.flush();
  assert.equal(env.sandbox.__afkCoursePolicy.isExcluded(), true);
  assert.equal(clip.paused, true);
  assert.deepEqual(ids(storage.data[KEY]), ["777"]);
});

test("Audio exclusion: one failing media pause does not prevent the others from stopping", () => {
  for (const brokenTag of ["video", "audio"]) {
    const broken = media(brokenTag);
    broken.pause = () => { throw new Error("Detached media"); };
    const clip = video();
    const track = audio();
    const env = environment({
      title: "心理健康", setup: doc => doc.body.append(broken, clip, track)
    });
    assert.equal(env.sandbox.__afkCourseExcluded, true);
    assert.equal(clip.paused, true, `After failing ${brokenTag}`);
    assert.equal(track.paused, true, `After failing ${brokenTag}`);
  }
});
