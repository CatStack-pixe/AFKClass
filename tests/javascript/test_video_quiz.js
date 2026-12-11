"use strict";

// Requiring this file exposes the same fixture without registering its tests.
const test = require.main === module ? require("node:test") : () => {};
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const FILE = path.join(__dirname, "..", "..", "extension", "video_quiz.js");
const PAGE = "https://mooc1.chaoxing.com/ananas/modules/video/index.html?v=1";
const STEM = "总体国家安全观以政治安全为宗旨。（）";
const plain = value => JSON.parse(JSON.stringify(value));

class DOMEvent {
  constructor(type, options = {}) {
    this.type = type; this.bubbles = !!options.bubbles;
    this.isTrusted = false; this.defaultPrevented = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}

// No DOM library: preserve real parentage, object identity, inherited layout,
// label text, empty radio values, and the distinction between text and elements.
function simpleMatch(node, selector) {
  const tag = selector.match(/^[a-z][\w-]*/i)?.[0];
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  for (const [, value] of selector.matchAll(/\.([\w-]+)/g)) {
    if (!(node.getAttribute("class") || "").split(/\s+/).includes(value)) return false;
  }
  for (const [, value] of selector.matchAll(/#([\w-]+)/g)) {
    if (node.id !== value) return false;
  }
  for (const [, key, , value] of selector.matchAll(/\[([\w-]+)(?:=(["']?)(.*?)\2)?\]/g)) {
    if (!node.hasAttribute(key) || (value !== undefined && node.getAttribute(key) !== value)) return false;
  }
  return selector === "*" || !!tag || /^[.#[]/.test(selector);
}

class TextNode {
  constructor(value) { this.nodeType = 3; this._value = value; this.parentElement = null; }
  get nodeValue() { return this._value; }
  set nodeValue(value) { this._value = value; MutationObserver.record(this, "characterData"); }
}

class MutationObserver {
  static active = new Set();
  constructor(callback) { this.callback = callback; this.records = []; this.targets = []; }
  observe(target, options = { subtree: true, childList: true, characterData: true }) {
    this.targets.push({ target, options }); MutationObserver.active.add(this);
  }
  takeRecords() { const records = this.records; this.records = []; return records; }
  disconnect() { MutationObserver.active.delete(this); }
  static record(target, type, attributeName = null) {
    for (const observer of MutationObserver.active) {
      if (observer.targets.some(entry =>
        entry.options[type] && (entry.target === target ||
          (entry.options.subtree && entry.target.contains(target))) &&
        (type !== "attributes" || !entry.options.attributeFilter ||
          entry.options.attributeFilter.includes(attributeName)))) {
        observer.records.push({ target, type, attributeName });
      }
    }
  }
  static flush() {
    for (const observer of MutationObserver.active) {
      const records = observer.takeRecords();
      if (records.length) observer.callback(records, observer);
    }
  }
}

class Element {
  constructor(tag = "div", attrs = {}, text = "") {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.attrs = { ...attrs };
    this.childNodes = [];
    this.parentElement = null;
    this.ownerDocument = null;
    this.style = new Proxy({}, {
      set: (style, key, value) => {
        style[key] = value; MutationObserver.record(this, "attributes", "style"); return true;
      }
    });
    this.checked = false;
    this.listeners = new Map();
    this.events = [];
    this.clicks = 0;
    this.clientWidth = 400;
    this.scrollWidth = 400;
    this.clientHeight = 40;
    this.scrollHeight = 40;
    this.currentSrc = "";
    if (text) this.append(new TextNode(text));
  }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get id() { return this.getAttribute("id") || ""; }
  set id(value) { this.setAttribute("id", value); }
  get className() { return this.getAttribute("class") || ""; }
  set className(value) { this.setAttribute("class", value); }
  get checked() { return this._checked || false; }
  set checked(value) { this._checked = !!value; }
  get name() { return this.getAttribute("name") || ""; }
  get type() { return this.getAttribute("type") || (this.tagName === "INPUT" ? "text" : ""); }
  get value() { return this.liveValue ?? this.getAttribute("value") ?? (this.tagName === "INPUT" ? "on" : ""); }
  set value(value) { this.liveValue = value; }
  get disabled() { return this.hasAttribute("disabled"); }
  get hidden() { return this.hasAttribute("hidden"); }
  get form() {
    if (this.hasAttribute("form")) return this.ownerDocument.querySelector("#" + this.getAttribute("form"));
    return this.closest("form");
  }
  get isConnected() {
    let node = this;
    while (node.parentElement) node = node.parentElement;
    return node === this.ownerDocument?.body;
  }
  get innerText() {
    if (!this.getClientRects().length || this.style.visibility === "hidden" ||
        ["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"].includes(this.tagName)) return "";
    return this.childNodes.map(node => node.nodeType === 3 ? node.nodeValue : node.innerText).join("");
  }
  set innerText(value) { this.replaceChildren(new TextNode(value)); }
  get textContent() { throw new Error("The adapter must read visible innerText, never textContent"); }
  set textContent(value) { this.innerText = value; }
  getAttribute(key) { return Object.hasOwn(this.attrs, key) ? this.attrs[key] : null; }
  hasAttribute(key) { return Object.hasOwn(this.attrs, key); }
  setAttribute(key, value) {
    this.attrs[key] = String(value); MutationObserver.record(this, "attributes", key);
  }
  removeAttribute(key) { delete this.attrs[key]; MutationObserver.record(this, "attributes", key); }
  adopt(document) {
    this.ownerDocument = document;
    for (const child of this.children) child.adopt(document);
  }
  append(...nodes) {
    for (const node of nodes) {
      node.remove?.();
      node.parentElement = this;
      if (node.nodeType === 1) node.adopt(this.ownerDocument);
      this.childNodes.push(node);
      MutationObserver.record(this, "childList");
    }
    return this;
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) {
    MutationObserver.record(this, "childList");
    for (const child of this.childNodes) child.parentElement = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    MutationObserver.record(this.parentElement, "childList");
    this.parentElement.childNodes = this.parentElement.childNodes.filter(child => child !== this);
    this.parentElement = null;
  }
  contains(node) {
    for (; node; node = node.parentElement) if (node === this) return true;
    return false;
  }
  matches(selector) {
    return selector.split(",").some(part => {
      const parts = part.trim().split(/\s+(?![^\[]*\])/);
      if (!simpleMatch(this, parts.pop())) return false;
      let parent = this.parentElement;
      while (parts.length) {
        const next = parts.pop();
        while (parent && !simpleMatch(parent, next)) parent = parent.parentElement;
        if (!parent) return false;
        parent = parent.parentElement;
      }
      return true;
    });
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const visit = node => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getClientRects() {
    for (let node = this; node; node = node.parentElement) {
      if (!node.isConnected || node.hidden || node.style.display === "none") return [];
    }
    return [{ width: this.clientWidth, height: this.clientHeight }];
  }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(listener);
  }
  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  dispatchEvent(event) {
    event.target ||= this;
    for (let node = this; node; node = node.parentElement) {
      node.events.push(event.type);
      for (const listener of node.listeners.get(event.type) || []) listener.call(node, event);
      node["on" + event.type]?.call(node, event);
      if (!event.bubbles || event.stopped) break;
    }
    return !event.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    this.clicks += 1;
    const wasChecked = this.checked;
    if (this.tagName === "INPUT" && ["radio", "checkbox"].includes(this.type)) {
      if (this.type === "radio") {
        for (const other of this.ownerDocument.querySelectorAll('input[type="radio"]')) {
          if (other.name === this.name && other.form === this.form) other.checked = false;
        }
        this.checked = true;
      } else this.checked = !this.checked;
    }
    this.dispatchEvent(new DOMEvent("click", { bubbles: true }));
    if (this.checked !== wasChecked) {
      this.dispatchEvent(new DOMEvent("input", { bubbles: true }));
      this.dispatchEvent(new DOMEvent("change", { bubbles: true }));
    }
  }
}

class Document {
  constructor() {
    this.body = new Element("body");
    this.body.adopt(this);
    this.title = "视频";
    this.events = new Element("document-events");
  }
  get documentElement() { return this.body; }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  createElement(tag) { const node = el(tag); node.adopt(this); return node; }
  addEventListener(...args) { this.events.addEventListener(...args); }
  removeEventListener(...args) { this.events.removeEventListener(...args); }
  dispatchEvent(...args) { return this.events.dispatchEvent(...args); }
}

const el = (tag, attrs, text) => new Element(tag, attrs, text);

function popup({ type = "判断题", stem = STEM, options = ["A、对", "B、错"] } = {}) {
  const root = el("div", { class: "tkTopic" });
  const heading = el("div", { class: "tkTopic_title" }, type);
  const content = el("div", { class: "tkTopic_con tkScroll" });
  const item = el("div", { class: "tkItem" });
  const title = el("div", { class: "tkItem_title" }, stem);
  const list = el("ul", { class: "tkItem_ul" });
  const inputs = [], labels = [], rows = [];
  for (const text of options) {
    const input = el("input", {
      type: /多/.test(type) ? "checkbox" : "radio", name: "ans-videoquiz-opt", value: ""
    });
    const label = el("label", {}, text).append(
      el("span", { class: "tkRadio" }).append(input, el("i")));
    const row = el("li", { class: "ans-videoquiz-opt" }).append(label);
    inputs.push(input); labels.push(label); rows.push(row); list.append(row);
  }
  const submit = el("a", { id: "videoquiz-submit", class: "ans-videoquiz-submit bntLinear fr" }, "提交");
  const operation = el("div", { class: "tkTopic_oper" }).append(submit);
  item.append(title, list); content.append(item); root.append(heading, content, operation);
  return { root, heading, content, item, title, list, inputs, labels, rows, submit, operation };
}

function environment(options = {}, globals = {}) {
  const document = new Document();
  const quiz = popup(options);
  const media = el("video", { src: "https://media.example.test/lesson.mp4" });
  media.currentSrc = media.getAttribute("src");
  media.currentTime = 1356.601752; media.duration = 1903.96;
  media.paused = false; media.ended = false;
  document.body.append(media, quiz.root);
  const location = new URL(PAGE);
  const windowEvents = new Element("window-events");
  const context = vm.createContext({
    URL, document, location, Element, HTMLElement: Element,
    HTMLInputElement: Element, HTMLButtonElement: Element, MutationObserver, Event: DOMEvent,
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    dispatchEvent: windowEvents.dispatchEvent.bind(windowEvents),
    getComputedStyle(node) {
      let visibility = "visible";
      for (let current = node; current; current = current.parentElement) {
        if (current.style.visibility) { visibility = current.style.visibility; break; }
      }
      return {
        display: "block", opacity: "1", visibility, backgroundImage: "none",
        textOverflow: "clip", webkitLineClamp: "none", overflowX: "visible",
        overflowY: "visible", contentVisibility: "visible", ...node.style
      };
    },
    fetch() { throw new Error("Adapter made a network request"); },
    XMLHttpRequest() { throw new Error("Adapter made a network request"); },
    chrome: new Proxy({}, { get() { throw new Error("Adapter used extension messaging"); } }),
    setTimeout() { throw new Error("Adapter scheduled work"); },
    setInterval() { throw new Error("Adapter scheduled work"); },
    clearTimeout() {}, clearInterval() {},
    ...globals
  });
  vm.runInContext("window = globalThis; window.top = window; window.parent = window;", context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../../extension/question_text.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(FILE, "utf8"), context, { filename: "video_quiz.js" });
  return {
    document, quiz, media, location, context, adapter: context.__afkVideoQuizAdapter,
    run(source, filename = "integration.js") { return vm.runInContext(source, context, { filename }); },
    flushMutations() { MutationObserver.flush(); }
  };
}

// Integration entry point:
// const { createEnvironment, popup } = require("./test_video_quiz.js");
// const env = createEnvironment({}, { chrome: runtimeStub, setTimeout: clock.setTimeout, ... });
// Set env.context.top/parent to a same-origin study window before env.run(contentSource).
// Reuse env.context, env.quiz.{root,item,title,inputs,labels,submit}, env.media,
// env.document, and popup() for additional questions. Native input.click() emits
// bubbling click/input/change events; env.quiz.submit.onclick can close the root.
module.exports = {
  createEnvironment: environment, environment, popup, Element, TextNode, Document,
  MutationObserver, Event: DOMEvent, el, PAGE, STEM
};

function held(env, expected = 1) {
  const snapshot = env.adapter.snapshot();
  assert.ok(snapshot, "Detected popup must retain a pending snapshot");
  assert.equal(snapshot.containers.length, expected);
  assert.equal(snapshot.questions.length, expected);
  assert.ok(snapshot.questions.every(question => question === null));
  assert.equal(env.adapter.submissionButton(snapshot), null);
  return snapshot;
}

test("video quiz retains original text and rejects whitespace-only changes after review", () => {
  const env = environment({ stem: 'Which matches "a  b"?' });
  const first = env.adapter.snapshot();
  assert.equal(first.questions[0].question.stem, 'Which matches "a  b"?');
  env.quiz.title.innerText = 'Which matches "a b"?';
  assert.notEqual(env.adapter.snapshot().revision, first.revision);
  assert.equal(env.adapter.refreshSelection(first, ["videoquiz-option-0"]), null);
  assert.equal(env.adapter.submissionButton(first), null);
});

for (const target of ["title", "option"]) {
  for (const kind of ["cipher font", "private-use character"]) {
    test(`video quiz holds a ${target} that uses a ${kind}`, () => {
      const env = environment();
      const node = target === "title" ? env.quiz.title : env.quiz.labels[0];
      if (kind === "cipher font") node.style.fontFamily = "CxSecret-test";
      else node.childNodes[0].nodeValue += String.fromCodePoint(0xf0123);
      held(env);
    });
  }
}

test("real DOM: empty values and absent IDs preserve the complete judgment question", () => {
  const env = environment(), snapshot = env.adapter.snapshot();
  assert.equal(snapshot.kind, "videoQuiz");
  assert.equal(snapshot.root, env.quiz.root);
  assert.equal(snapshot.media, env.media);
  assert.equal(snapshot.page, PAGE);
  assert.equal(snapshot.cancelled, false);
  assert.equal(snapshot.questions.length, 1);
  const item = snapshot.questions[0];
  assert.equal(item.container, env.quiz.item);
  assert.deepEqual(plain(item.question), {
    id: "videoquiz-item-0", type: "true_false", stem: STEM,
    options: [{ id: "videoquiz-option-0", text: "A、对" }, { id: "videoquiz-option-1", text: "B、错" }],
    complete: true, images: [], context: ""
  });
  assert.ok(item.signature);
  assert.ok(snapshot.revision);
  item.mappings.forEach((mapping, index) => {
    assert.equal(mapping.input, env.quiz.inputs[index]);
    assert.equal(mapping.id, item.question.options[index].id);
    assert.deepEqual(plain(mapping.identity), {
      id: "", name: "ans-videoquiz-opt", value: "", valueAttribute: "", type: "radio", form: null,
      disabled: false
    });
  });
  assert.equal(env.adapter.submissionButton(snapshot), env.quiz.submit);
});

test("missing value attributes use synthetic IDs even when every radio defaults to on", () => {
  const env = environment();
  env.quiz.inputs.forEach(input => input.removeAttribute("value"));
  const snapshot = env.adapter.snapshot();
  assert.equal(snapshot.questions[0].mappings[0].identity.value, "on");
  assert.equal(snapshot.questions[0].mappings[0].identity.valueAttribute, null);
  assert.equal(env.adapter.submissionButton(snapshot), env.quiz.submit);
});

for (const [type, expected, options] of [
  ["单选题", "single", ["A、选项一", "B、选项二"]],
  ["单项选择题", "single", ["A. 第一项", "B. 第二项"]],
  ["多选题", "multiple", ["A、甲", "B、乙", "C、丙"]],
  ["多项选择题", "multiple", ["甲选项", "乙选项"]],
  ["判断题", "true_false", ["A、正确", "B、错误"]]
]) {
  test("text type: " + type, () => {
    const env = environment({ type, options });
    assert.equal(env.adapter.snapshot().questions[0].question.type, expected);
  });
}

for (const href of [
  PAGE.replace("https:", "http:"), PAGE.replace("mooc1.chaoxing.com", "chaoxing.com.evil.test"),
  PAGE.replace("mooc1.chaoxing.com", "evilchaoxing.com"), PAGE.replace("index.html", "index.html/extra"),
  PAGE.replace("/ananas/", "/other/ananas/"), PAGE.replace("video/index", "audio/index"),
  PAGE.replace("index.html", "%69ndex.html"), PAGE.replace("mooc1.chaoxing.com", "mooc1.xuexitong.com.evil.test")
]) {
  test("reject route " + href, () => {
    const env = environment(); env.location.href = href;
    assert.equal(env.adapter.matchesPage(), false);
    assert.equal(env.adapter.snapshot(), null);
  });
}

for (const host of ["mooc1.chaoxing.com", "mooc2-ans.chaoxing.com", "mooc1-1.chaoxing.com", "mooc1.xuexitong.com"]) {
  test("supported host " + host, () => {
    const env = environment(); env.location.href = PAGE.replace("mooc1.chaoxing.com", host);
    assert.equal(env.adapter.matchesPage(), true);
  });
}

for (const [name, change] of [
  ["unknown type", q => { q.heading.innerText = "填空题"; }],
  ["prototype property type", q => { q.heading.innerText = "constructor"; }],
  ["image stem", q => q.title.append(el("img", { src: "/question.png" }))],
  ["image option", q => q.labels[0].append(el("img", { src: "/option.png" }))],
  ["formula element", q => q.title.append(el("math"))],
  ["CSS image", q => { q.title.style.backgroundImage = "url(/question.png)"; }],
  ["ellipsis text", q => { q.title.innerText += "…"; }],
  ["horizontal truncation", q => { q.title.style.textOverflow = "ellipsis"; q.title.scrollWidth = 900; }],
  ["line clamp", q => { q.title.style.webkitLineClamp = "2"; q.title.scrollHeight = 100; }],
  ["hidden stem", q => { q.title.style.display = "none"; }],
  ["hidden option", q => q.rows[1].setAttribute("hidden", "")],
  ["transparent option", q => { q.labels[1].style.opacity = "0"; }],
  ["aria-hidden option", q => q.labels[1].setAttribute("aria-hidden", "true")],
  ["concealed label text", q => q.labels[0].append(el("span", { hidden: "" }, "隐藏内容"))],
  ["duplicate answers", q => { q.labels[1].childNodes[0].nodeValue = "B、对"; }],
  ["duplicate answers with spaced prefixes", q => {
    q.labels[0].childNodes[0].nodeValue = "A 、对"; q.labels[1].childNodes[0].nodeValue = "B 、对";
  }],
  ["missing title", q => q.title.remove()],
  ["text outside option label", q => q.rows[0].append(new TextNode("额外选项文本"))],
  ["truncated option", q => { q.labels[0].innerText += "..."; }],
  ["folded stem", q => q.title.setAttribute("aria-expanded", "false")],
  ["clipped stem", q => { q.title.style.overflowX = "hidden"; q.title.scrollWidth = 800; }],
  ["missing options", q => q.rows[1].remove()],
  ["disabled option", q => q.inputs[0].setAttribute("disabled", "")],
  ["mismatched input type", q => q.inputs[0].setAttribute("type", "checkbox")],
  ["missing input name", q => q.inputs[0].removeAttribute("name")],
  ["extra choice input", q => q.item.append(el("input", { type: "radio", name: "extra" }))],
  ["unknown extra item", q => q.content.append(el("div", { class: "tkItem" }, "未识别题"))]
]) {
  test("hold: " + name, () => {
    const env = environment(); change(env.quiz);
    if (name === "unknown extra item") {
      const snapshot = env.adapter.snapshot();
      assert.equal(snapshot.containers.length, 2);
      assert.equal(snapshot.questions[1], null);
      assert.equal(env.adapter.submissionButton(snapshot), null);
    } else held(env);
  });
}

test("hidden popup is absent; a visible popup with no recognizable item remains pending", () => {
  const env = environment();
  env.quiz.root.setAttribute("hidden", "");
  assert.equal(env.adapter.snapshot(), null);
  env.quiz.root.removeAttribute("hidden");
  env.quiz.item.remove();
  held(env);
});

test("multiple visible roots are all held and counted", () => {
  const env = environment();
  env.document.body.append(popup().root);
  held(env, 2);
});

test("unrecognized question outside the popup prevents submission", () => {
  const env = environment();
  env.document.body.append(el("div", { class: "question-item" }, "其它题"));
  assert.equal(env.adapter.submissionButton(env.adapter.snapshot()), null);
});

test("hidden answers, scripts, and subtitles are never read", () => {
  const env = environment();
  const forbidden = el("input", { type: "hidden", name: "correctAnswer" });
  const script = el("script", {}, "const answer = 'B';");
  const subtitle = el("div", { class: "vjs-text-track-display" }, "字幕答案");
  Object.defineProperty(forbidden, "value", { get() { throw new Error("Read hidden answer"); } });
  Object.defineProperty(script, "innerText", { get() { throw new Error("Read script"); } });
  Object.defineProperty(subtitle, "innerText", { get() { throw new Error("Read subtitles"); } });
  env.quiz.root.append(forbidden, script);
  env.document.body.append(subtitle);
  const snapshot = env.adapter.snapshot();
  assert.equal(snapshot.questions[0].question.context, "");
  assert.equal(snapshot.questions[0].question.stem, STEM);
});

test("checked state is excluded from revision so the caller can fill answers", () => {
  const env = environment(), original = env.adapter.snapshot();
  env.quiz.inputs[1].checked = true;
  assert.equal(env.adapter.snapshot().revision, original.revision);
  assert.equal(env.adapter.submissionButton(original), env.quiz.submit);
});

test("selection refresh accepts option styling while preserving the reviewed DOM identities", () => {
  const env = environment(), original = env.adapter.snapshot();
  env.quiz.inputs[1].click();
  env.quiz.rows[1].setAttribute("class", "ans-videoquiz-opt selected");
  env.quiz.labels[1].querySelector(".tkRadio").setAttribute("class", "tkRadio active");
  assert.equal(env.adapter.submissionButton(original), null);
  const current = env.adapter.refreshSelection(original, ["videoquiz-option-1"]);
  assert.ok(current);
  assert.notEqual(current.revision, original.revision);
  assert.equal(current.media, original.media);
  assert.equal(current.questions[0].mappings[1].input, original.questions[0].mappings[1].input);
  assert.equal(env.adapter.submissionButton(current), env.quiz.submit);
});

test("an initially eligible submit does not arm the retry gate without explicit wrong feedback", () => {
  const env = environment(), original = env.adapter.snapshot();
  env.quiz.inputs[0].click();
  assert.equal(env.adapter.recordRandomChoice(original, "videoquiz-option-0"), true);
  assert.equal(env.adapter.submissionButton(original), env.quiz.submit);
  assert.equal(env.adapter.retryButton(original), null);
});

for (const [name, change] of [
  ["root class", env => env.quiz.root.setAttribute("class", "tkTopic changed")],
  ["submit href", env => env.quiz.submit.setAttribute("href", "/changed")],
  ["option text", env => { env.quiz.labels[0].childNodes[0].nodeValue = "A、错误"; }],
  ["input identity", env => {
    const parent = env.quiz.inputs[0].parentElement;
    env.quiz.inputs[0].remove();
    parent.append(el("input", { type: "radio", name: "ans-videoquiz-opt", value: "" }));
  }],
  ["media source", env => { env.media.currentSrc += "?changed"; }],
  ["popup ancestry", env => env.document.body.append(el("div").append(env.quiz.root))],
  ["checked answer", env => { env.quiz.inputs[1].checked = false; }]
]) {
  test("selection refresh rejects changed " + name, () => {
    const env = environment(), original = env.adapter.snapshot();
    env.quiz.inputs[1].click();
    env.quiz.rows[1].setAttribute("class", "ans-videoquiz-opt selected");
    change(env);
    assert.equal(env.adapter.refreshSelection(original, ["videoquiz-option-1"]), null);
  });
}

for (const [name, change] of [
  ["media source", env => { env.media.currentSrc += "?changed"; }],
  ["media identity", env => {
    env.media.remove();
    const media = el("video", { src: "https://media.example.test/lesson.mp4" });
    media.currentSrc = media.getAttribute("src");
    env.document.body.append(media);
  }],
  ["popup ancestry", env => env.document.body.append(el("div").append(env.quiz.root))]
]) {
  test("late wrong feedback is bound to the original " + name, () => {
    const env = environment(), original = env.adapter.snapshot();
    env.quiz.inputs[0].click();
    assert.equal(env.adapter.recordRandomChoice(original, "videoquiz-option-0"), true);
    change(env);
    env.document.body.append(el("div", { class: "layui-layer-msg" }, "Wrong choice"));
    assert.equal(env.adapter.submissionFailed(env.adapter.snapshot()), false);
  });
}

test("an unrelated global notification is not treated as wrong-answer feedback", () => {
  const env = environment(), original = env.adapter.snapshot();
  const question = original.questions[0];
  question.mappings[0].input.click();
  assert.equal(env.adapter.recordRandomChoice(original, question.mappings[0].id), true);
  env.document.body.append(el("div", { class: "layui-layer-msg" }, "云盘同步完成"));
  env.flushMutations();
  assert.equal(env.adapter.submissionFailed(original), false);
});

test("playback time and paused state do not change quiz revision", () => {
  const env = environment(), original = env.adapter.snapshot();
  env.media.currentTime += 10; env.media.paused = true;
  assert.equal(env.adapter.snapshot().revision, original.revision);
});

test("exported fixture provides the same VM and native click events without changing revision", () => {
  assert.equal(module.exports.createEnvironment, environment);
  const env = module.exports.createEnvironment(), original = env.adapter.snapshot(), events = [];
  env.quiz.root.addEventListener("input", event => events.push(event.type));
  env.quiz.root.addEventListener("change", event => events.push(event.type));
  env.quiz.inputs[1].click();
  assert.deepEqual(events, ["input", "change"]);
  assert.equal(env.quiz.inputs[1].checked, true);
  assert.equal(env.adapter.snapshot().revision, original.revision);
  assert.equal(env.adapter.submissionButton(original), env.quiz.submit);
  assert.equal(env.run("globalThis.__afkVideoQuizAdapter"), env.adapter);
});

test("multiple-choice native clicks preserve selection and snapshot revision", () => {
  const env = environment({ type: "多选题", options: ["A、甲", "B、乙", "C、丙"] });
  const original = env.adapter.snapshot();
  env.quiz.inputs[0].click(); env.quiz.inputs[2].click();
  assert.deepEqual(env.quiz.inputs.map(input => input.checked), [true, false, true]);
  assert.equal(env.adapter.snapshot().revision, original.revision);
  assert.equal(env.adapter.submissionButton(original), env.quiz.submit);
});

test("adapter methods themselves never click or dispatch events", () => {
  const env = environment(), original = env.adapter.snapshot();
  env.adapter.matchesPage(); env.adapter.submissionButton(original); env.adapter.submissionSucceeded(original);
  for (const node of env.document.querySelectorAll("*")) {
    assert.equal(node.clicks, 0); assert.deepEqual(node.events, []);
  }
});

for (const [name, change] of [
  ["stem", e => { e.quiz.title.innerText = "新的完整题干。"; }],
  ["option", e => { e.quiz.labels[0].childNodes[0].nodeValue = "A、错误"; }],
  ["input attribute", e => e.quiz.inputs[0].setAttribute("value", "changed")],
  ["input live value", e => { e.quiz.inputs[0].value = "changed"; }],
  ["input name", e => e.quiz.inputs[0].setAttribute("name", "changed")],
  ["submit structure", e => e.quiz.submit.setAttribute("class", "ans-videoquiz-submit changed")],
  ["submit destination", e => e.quiz.submit.setAttribute("href", "/different-action")],
  ["submit hidden", e => { e.quiz.submit.style.display = "none"; }],
  ["extra submit", e => e.quiz.operation.append(el("a", { id: "videoquiz-submit" }, "提交"))],
  ["page", e => { e.location.href += "&next=1"; }],
  ["media source", e => { e.media.currentSrc += "?new"; }],
  ["cancelled", (e, original) => { original.cancelled = true; }]
]) {
  test("stale snapshot blocks submit: " + name, () => {
    const env = environment(), original = env.adapter.snapshot();
    change(env, original);
    assert.equal(env.adapter.submissionButton(original), null);
  });
}

test("identical replacement submit, input, item, and root invalidate original objects", () => {
  for (const target of ["submit", "input", "item", "root"]) {
    const env = environment(), original = env.adapter.snapshot();
    const replacement = popup();
    if (target === "submit") { env.quiz.submit.remove(); env.quiz.operation.append(replacement.submit); }
    if (target === "input") {
      const parent = env.quiz.inputs[0].parentElement;
      env.quiz.inputs[0].remove(); parent.append(replacement.inputs[0]);
    }
    if (target === "item") { env.quiz.item.remove(); env.quiz.content.append(replacement.item); }
    if (target === "root") { env.quiz.root.remove(); env.document.body.append(replacement.root); }
    assert.equal(env.adapter.submissionButton(original), null, target);
  }
});

test("moving the original popup under a different parent invalidates submission", () => {
  const env = environment(), original = env.adapter.snapshot();
  env.document.body.append(el("div").append(env.quiz.root));
  assert.equal(env.adapter.submissionButton(original), null);
  env.quiz.root.style.display = "none";
  assert.equal(env.adapter.submissionSucceeded(original), false);
});

test("stable question IDs across complete re-render; content and signatures remain checked", () => {
  const env = environment(), first = env.adapter.snapshot();
  env.quiz.root.remove();
  env.document.body.append(popup({ stem: "另一道完整的题干。（）" }).root);
  const second = env.adapter.snapshot();
  assert.equal(second.questions[0].question.id, first.questions[0].question.id);
  assert.notEqual(second.questions[0].signature, first.questions[0].signature);
});

test("closure returns only closed, without claiming that the answer was correct", () => {
  for (const close of [q => { q.root.style.display = "none"; }, q => q.root.remove()]) {
    const env = environment(), original = env.adapter.snapshot();
    assert.equal(env.adapter.submissionSucceeded(original), false);
    close(env.quiz);
    assert.equal(env.adapter.submissionSucceeded(original), "closed");
  }
});

for (const [name, change] of [
  ["new question root", e => e.document.body.append(popup({ stem: "新弹题。（）" }).root)],
  ["same question replacement", e => e.document.body.append(popup().root)],
  ["hidden replacement", e => {
    const next = popup(); next.root.style.display = "none"; e.document.body.append(next.root);
  }],
  ["root reused for another item", e => {
    e.quiz.item.remove(); e.quiz.content.append(popup({ stem: "新题干。（）" }).item);
  }],
  ["stem text node reused", e => { e.quiz.title.childNodes[0].nodeValue = "下一题。（）"; }],
  ["option text node reused", e => { e.quiz.labels[0].childNodes[0].nodeValue = "A、下一选项"; }],
  ["plain error UI without a class", e => e.document.body.append(el("p", {}, "提交失败"))],
  ["hidden error", e => {
    e.quiz.root.style.visibility = "hidden"; e.quiz.root.style.display = "block";
  }],
  ["visible error message", e => e.document.body.append(el("div", { class: "ans-videoquiz-error" }, "提交失败"))],
  ["visible alert", e => e.document.body.append(el("div", { role: "alert" }, "请选择答案"))],
  ["page changed", e => { e.location.href += "&next=2"; }],
  ["media removed", e => e.media.remove()],
  ["media replaced", e => { e.media.remove(); e.document.body.append(el("video", { src: "lesson.mp4" })); }],
  ["media source changed", e => { e.media.currentSrc = "different.mp4"; }]
]) {
  test("closing is not confirmed after " + name, () => {
    const env = environment(), original = env.adapter.snapshot();
    env.quiz.root.style.display = "none";
    change(env);
    assert.equal(env.adapter.submissionSucceeded(original), false);
  });
}

test("no or ambiguous media holds the detected question", () => {
  const env = environment(); env.media.remove(); held(env);
  env.document.body.append(env.media, el("video", { src: "other.mp4" })); held(env);
});

test("a genuinely closed popup allows a later independent question on the same video", () => {
  const env = environment(), first = env.adapter.snapshot();
  env.quiz.root.remove();
  assert.equal(env.adapter.submissionSucceeded(first), "closed");
  const next = popup({ stem: "下一道完整判断题。（）" });
  env.document.body.append(next.root);
  const second = env.adapter.snapshot();
  assert.equal(second.media, first.media);
  assert.equal(env.adapter.submissionButton(second), next.submit);
  assert.equal(env.adapter.submissionSucceeded(first), false);
  next.root.style.display = "none";
  assert.equal(env.adapter.submissionSucceeded(second), "closed");
});

test("a confirmed hidden previous popup does not poison the next empty-value radio group", () => {
  const env = environment(), first = env.adapter.snapshot();
  env.quiz.root.style.display = "none";
  assert.equal(env.adapter.submissionSucceeded(first), "closed");
  const next = popup({ stem: "同一视频下一道完整判断题。" });
  env.document.body.append(next.root);
  const second = env.adapter.snapshot();
  assert.ok(second.questions[0]);
  assert.equal(env.adapter.submissionButton(second), next.submit);
});

test("a hidden unconfirmed popup still prevents shared radio ownership", () => {
  const env = environment();
  env.quiz.root.style.display = "none";
  env.document.body.append(popup({ stem: "当前可见完整判断题。" }).root);
  held(env);
});

test("the actual empty icon inside tkRadio can carry radio CSS without becoming question content", () => {
  const env = environment();
  for (const label of env.quiz.labels) {
    label.querySelector("i").style.backgroundImage = "url(/radio-sprite.png)";
  }
  const snapshot = env.adapter.snapshot();
  assert.ok(snapshot.questions[0]);
  assert.equal(env.adapter.submissionButton(snapshot), env.quiz.submit);
});

test("absence of mutation observation leaves closure unconfirmed", () => {
  const env = environment({}, { MutationObserver: undefined }), original = env.adapter.snapshot();
  env.quiz.root.remove();
  assert.equal(env.adapter.submissionSucceeded(original), false);
});

test("a preexisting generic error box becoming visible does not confirm closure", () => {
  const env = environment(), notice = el("p", {}, "请选择答案");
  notice.style.display = "none"; env.document.body.append(notice);
  const original = env.adapter.snapshot();
  env.quiz.root.style.display = "none"; notice.style.display = "block";
  assert.equal(env.adapter.submissionSucceeded(original), false);
});

test("an unissued snapshot and a replaced document never pass submission checks", () => {
  const env = environment(), original = env.adapter.snapshot();
  assert.equal(env.adapter.submissionButton({ ...original }), null);
  assert.equal(env.adapter.submissionSucceeded({ ...original }), false);
  env.context.document = new Document();
  assert.equal(env.adapter.submissionButton(original), null);
  assert.equal(env.adapter.submissionSucceeded(original), false);
});
