"use strict";

const test = require.main === module ? require("node:test") : () => {};
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Document, Element, Event, el } = require("./test_video_quiz.js");

const source = fs.readFileSync(path.join(__dirname, "../../extension/content.js"), "utf8");
const marker = '  if (window === window.top) {\n    const panel = document.createElement("div");';
assert.equal(source.split(marker).length, 2);
const instrumented = source.replace(marker, `
  globalThis.__chapterTest = { extract, snapshot, currentPage, fill, submissionButton };
  return;
` + marker);
const GLYPH = String.fromCodePoint(0xe111);
const NEXT_GLYPH = String.fromCodePoint(0xe222);
const plain = value => JSON.parse(JSON.stringify(value));

class Input extends Element {
  constructor(attrs) { super("input", attrs); }
  get checked() { return super.checked; }
  set checked(value) { super.checked = value; }
}

class Button extends Element {
  constructor() { super("button", { type: "submit" }, "提交"); }
}

function fixture(options = {}) {
  const document = new Document();
  document.title = "章节作业";
  const location = new URL("https://fixture.invalid/work/do?knowledgeid=789");
  const form = el("form", { id: "workForm" });
  form.action = "https://fixture.invalid/work/submit?knowledgeid=789";
  form.method = "post";
  form.target = "";
  Object.defineProperty(form, "elements", {
    get() { return this.querySelectorAll("input,textarea,select,button"); }
  });
  const container = el("div", { class: "TiMu", id: "question-1" });
  const title = el("div", { class: "Zy_TItle" },
    options.heading ?? "根据本章定义，以下哪项结论成立？");
  container.append(title);
  const declarations = (options.declarations || []).map((value, index) =>
    el("div", { class: options.typeClass || "questionType", id: `type-${index}` }, value));
  container.append(...declarations);
  const labels = [], inputs = [];
  for (const [index, value] of (options.choices || ["A. 结论甲", "B. 结论乙", "C. 结论丙"]).entries()) {
    const input = new Input({
      type: options.types?.[index] || options.type || "radio",
      id: `option-${index}`, name: "answer-1", value: `value-${index}`
    });
    const label = el(options.rows ? "li" : "label", {}, value).append(input);
    if (!options.rows) input.labels = [label];
    labels.push(label); inputs.push(input); container.append(label);
  }
  const button = new Button();
  form.append(container, button);
  document.body.append(form);
  // The shared fixture models sibling identity via childNodes; expose the
  // browser's previousElementSibling for the production context lookup.
  Object.defineProperty(form, "previousElementSibling", {
    get() { return document.body.children[document.body.children.indexOf(form) - 1] || null; }
  });
  const context = vm.createContext({
    URL, document, location, Element, HTMLInputElement: Input, HTMLButtonElement: Button, Event,
    __afkQuestionPolicy: { chapterHomework: true, videoQuiz: false },
    getComputedStyle(node) {
      const inherited = property => {
        for (let current = node; current; current = current.parentElement) {
          if (current.style[property]) return current.style[property];
        }
        return undefined;
      };
      return {
        display: "block", visibility: inherited("visibility") || "visible",
        opacity: "1", backgroundImage: "none", textOverflow: "clip",
        webkitLineClamp: "none", ...node.style,
        fontFamily: inherited("fontFamily") || "sans-serif"
      };
    },
    fetch() { throw new Error("Chapter extraction must remain offline"); },
    chrome: new Proxy({}, { get() { throw new Error("Unexpected extension messaging"); } })
  });
  context.window = context;
  context.parent = context;
  context.top = context;
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../../extension/question_text.js"), "utf8"), context);
  vm.runInContext(instrumented, context, { filename: "content.js" });
  return { api: context.__chapterTest, document, location, context, form,
    container, title, declarations, labels, inputs, button };
}

function answerable(f, type = "single", answer = ["option-0"]) {
  const extracted = f.api.extract(f.container, f.form);
  assert.ok(extracted, "Production extract should accept readable supported questions");
  assert.equal(extracted.question.type, type);
  assert.equal(extracted.question.complete, true);
  const snapshot = f.api.snapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.questions.length, 1);
  assert.equal(snapshot.questions[0].signature, extracted.signature);
  assert.ok(f.api.currentPage(snapshot));
  const approvals = new Map([[f.container, { signature: extracted.signature, answer }]]);
  assert.equal(f.api.submissionButton(snapshot, approvals), null, "Unfilled answers cannot submit");
  assert.equal(f.api.fill(snapshot, extracted, answer), true);
  assert.deepEqual(f.inputs.map(input => input.checked),
    f.inputs.map(input => answer.includes(input.id)));
  assert.equal(f.api.submissionButton(snapshot, approvals), f.button);
  assert.equal(f.button.clicks, 0, "The test exercises the gate without clicking submit");
  return { extracted, snapshot, approvals, answer };
}

function held(f) {
  assert.ok(f.api.extract(f.container, f.form) === null, "Production extract must hold the whole question");
  const snapshot = f.api.snapshot();
  assert.ok(snapshot, "A rejected question must remain in the pending page snapshot");
  assert.equal(snapshot.containers.length, 1);
  assert.equal(snapshot.containers[0], f.container);
  assert.equal(snapshot.questions.length, 1);
  assert.equal(snapshot.questions[0], null);
  assert.ok(f.api.currentPage(snapshot), "An unchanged pending snapshot remains current");
  const forged = {
    container: f.container,
    question: { type: "single" },
    mappings: f.inputs.map(input => ({ id: input.id, input })),
    signature: "unreviewed"
  };
  assert.equal(f.api.fill(snapshot, forged, ["option-0"]), false);
  const approvals = new Map([[f.container, { signature: forged.signature, answer: ["option-0"] }]]);
  assert.equal(f.api.submissionButton(snapshot, approvals), null);
  assert.ok(f.inputs.every(input => !input.checked));
  assert.equal(f.button.clicks, 0);
  return snapshot;
}

function nestedText(node, value, fontFamily = "CxSeCrEt") {
  const controls = node.children.filter(child => child instanceof Input);
  const span = el("span", {}, value);
  span.style.fontFamily = fontFamily;
  node.replaceChildren(el("strong").append(el("em").append(span)), ...controls);
  return span;
}

function addContext(f, value = "本章材料：结论甲成立。", { preceding = false } = {}) {
  const context = el("div", { class: "lecture-context" }, value);
  if (preceding) f.document.body.replaceChildren(context, f.form);
  else f.form.append(context);
  return context;
}

for (const [name, options, type, answer] of [
  ["declared single overrides a two-radio inference",
    { declarations: ["单选题"], choices: ["A. 对", "B. 错"] }, "single"],
  ["declared multiple", { declarations: ["【多项选择题，2分】"], type: "checkbox" },
    "multiple", ["option-0", "option-2"]],
  ["declared judgement", { heading: "1. 【判断题】本章结论是否成立？", choices: ["A. 正确", "B. 错误"] },
    "true_false"],
  ["consistent declarations", { heading: "（单选题，2分）哪项结论成立？", declarations: ["单项选择题"] },
    "single"],
  ["missing declaration with three radios", {}, "single"],
  ["missing declaration with two ordinary radios", { choices: ["A. 结论甲", "B. 结论乙"] }, "single"],
  ["missing declaration with two judgement radios", { choices: ["A. 对", "B. 错"] }, "true_false"],
  ["missing declaration with checkboxes", { type: "checkbox" }, "multiple", ["option-0", "option-1"]],
  ["row option mapping", { rows: true }, "single"],
  ["ordinary parenthetical text is not a declaration", { heading: "（参考材料）哪项结论成立？" }, "single"]
]) {
  test("chapter extract/fill/submission: " + name, () => {
    answerable(fixture(options), type, answer);
  });
}

for (const typeClass of ["questionType", "question-type", "type_tit", "mark_type"]) {
  for (const declaration of ["匹配题", "未知题型", "custom-question-type", "单选题（格式未知）"]) {
    test(`unsupported ${typeClass} declaration stays pending: ${declaration}`, () => {
      held(fixture({ declarations: [declaration], typeClass }));
    });
  }
}

for (const heading of [
  "【匹配题】根据本章定义选择对应关系。",
  "1. （填空题，2分）根据本章定义选择对应关系。",
  "[未知题型]根据本章定义选择对应关系。",
  "2、简答题：根据本章定义选择对应关系。",
  "【单选题，分值未知】根据本章定义选择对应关系。"
]) {
  test("unsupported leading declaration stays pending: " + heading, () => {
    held(fixture({ heading }));
  });
}

for (const [name, options] of [
  ["a supported title cannot override an unknown type node",
    { heading: "【单选题】哪项结论成立？", declarations: ["匹配题"] }],
  ["a supported type node cannot override an unknown title",
    { heading: "【匹配题】哪项结论成立？", declarations: ["单选题"] }],
  ["supported and unsupported type nodes", { declarations: ["单选题", "匹配题"] }],
  ["conflicting supported declarations", { heading: "【单选题】哪项结论成立？", declarations: ["多选题"] }],
  ["declared judgement requires actual judgement options", { declarations: ["判断题"], choices: ["A. 甲", "B. 乙"] }],
  ["declared single requires radios", { declarations: ["单选题"], type: "checkbox" }],
  ["declared multiple requires checkboxes", { declarations: ["多选题"] }],
  ["mixed undeclared controls", { types: ["radio", "checkbox", "radio"] }],
  ["one control is insufficient", { choices: ["A. 甲"] }],
  ["more than twenty controls", { choices: Array.from({ length: 21 }, (_, i) => `选项 ${i}`) }],
  ["duplicate option text", { choices: ["相同内容", "相同内容"] }]
]) {
  test("existing chapter constraints: " + name, () => held(fixture(options)));
}

test("empty and hidden type nodes leave the declaration genuinely missing", () => {
  const f = fixture({ declarations: ["", "匹配题"] });
  f.declarations[1].setAttribute("hidden", "");
  answerable(f);
});

for (const target of ["stem", "option", "row option", "context", "preceding context"]) {
  for (const nested of [false, true]) {
    test(`visible ordinary Unicode under ${nested ? "nested" : "direct"} cxsecret holds ${target}`, () => {
      const f = fixture({ rows: target === "row option" });
      const node = target === "stem" ? f.title :
        target.includes("option") ? f.labels[0] :
          addContext(f, undefined, { preceding: target === "preceding context" });
      if (nested) nestedText(node, "普通汉字仍然可能是混淆内容");
      else node.style.fontFamily = '"CxSeCrEt", sans-serif';
      held(f);
    });
  }
}

for (const target of ["stem", "option", "context", "preceding context"]) {
  for (const glyph of [GLYPH, String.fromCodePoint(0xf0000), String.fromCodePoint(0x100000)]) {
    test(`visible private-use text holds ${target}: ${glyph.codePointAt(0).toString(16)}`, () => {
      const f = fixture();
      const node = target === "stem" ? f.title : target === "option" ? f.labels[0] :
        addContext(f, undefined, { preceding: target === "preceding context" });
      nestedText(node, "本章材料" + glyph, "sans-serif");
      held(f);
    });
  }
}

const hiding = {
  hidden: node => node.setAttribute("hidden", ""),
  display: node => { node.style.display = "none"; },
  visibility: node => { node.style.visibility = "hidden"; },
  opacity: node => { node.style.opacity = "0"; },
  aria: node => node.setAttribute("aria-hidden", "true")
};
for (const [name, hide] of Object.entries(hiding)) {
  for (const target of ["stem", "option", "context"]) {
    test(`hidden ${name} cipher font does not hold readable ${target}`, () => {
      const f = fixture();
      const node = target === "stem" ? f.title : target === "option" ? f.labels[0] : addContext(f);
      const decoration = el("span", {}, "无关装饰");
      decoration.style.fontFamily = "cxsecret";
      const wrapper = el("i").append(decoration);
      hide(wrapper);
      node.append(wrapper);
      answerable(f);
    });
  }
}

test("an empty cipher decoration and an unrelated cipher element do not hold a question", () => {
  const f = fixture();
  const empty = el("span");
  empty.style.fontFamily = "cxsecret";
  f.title.append(empty);
  const unrelated = el("div", {}, "无关页面文字");
  unrelated.style.fontFamily = "cxsecret";
  f.document.body.append(unrelated);
  const excludedContext = el("div", { class: "lecture-context" }, "题内无关材料");
  excludedContext.style.fontFamily = "cxsecret";
  f.container.append(excludedContext);
  answerable(f);
});

test("a cipher font without text of its own does not override its readable descendants", () => {
  const f = fixture();
  f.title.style.fontFamily = "cxsecret";
  nestedText(f.title, "实际可见题干使用普通字体", "sans-serif");
  const context = addContext(f);
  context.style.fontFamily = "cxsecret";
  nestedText(context, "实际可见上下文使用普通字体", "sans-serif");
  answerable(f);
});

test("a nested text run inherits its cipher font from an ancestor", () => {
  const f = fixture();
  const nested = nestedText(f.title, "继承字体的普通汉字", "sans-serif");
  delete nested.style.fontFamily;
  nested.parentElement.style.fontFamily = "cxsecret";
  held(f);
});

for (const preceding of [false, true]) {
  test(`held ${preceding ? "preceding" : "form"} context retains changing text in the revision`, () => {
    const f = fixture();
    const context = addContext(f, "材料甲：" + GLYPH, { preceding });
    const first = held(f);
    assert.ok(first.revision.includes("材料甲："));
    assert.ok(first.revision.includes(GLYPH));
    context.innerText = "材料乙：" + NEXT_GLYPH;
    const second = held(f);
    assert.notEqual(first.revision, second.revision);
    assert.equal(f.api.currentPage(first), null);
    assert.ok(second.revision.includes("材料乙："));
    assert.ok(second.revision.includes(NEXT_GLYPH));
    assert.ok(!second.revision.includes("[obfuscated]"));
  });
}

test("changing only a held context glyph invalidates the pending snapshot", () => {
  const f = fixture();
  const context = addContext(f, "相同材料：" + GLYPH);
  const first = held(f);
  context.innerText = "相同材料：" + NEXT_GLYPH;
  const second = held(f);
  assert.notEqual(first.revision, second.revision);
  assert.equal(f.api.currentPage(first), null);
});

for (const target of ["stem", "option", "context"]) {
  test(`changing only a held ${target} font invalidates the pending snapshot`, () => {
    const f = fixture();
    const node = target === "stem" ? f.title : target === "option" ? f.labels[0] : addContext(f);
    const span = nestedText(node, "同一段普通汉字", "cxsecret-first");
    const first = held(f);
    span.style.fontFamily = "cxsecret-second";
    const second = held(f);
    assert.notEqual(first.revision, second.revision);
    assert.equal(f.api.currentPage(first), null);
  });
}

for (const target of ["stem", "option", "context", "preceding context"]) {
  test(`stale fill and approval are rejected after ${target} becomes obfuscated`, () => {
    const f = fixture();
    const node = target === "stem" ? f.title : target === "option" ? f.labels[0] :
      addContext(f, undefined, { preceding: target === "preceding context" });
    const original = answerable(f);
    f.inputs.forEach(input => { input.checked = false; });
    nestedText(node, "变化后的普通汉字");
    assert.equal(f.api.currentPage(original.snapshot), null);
    const pending = held(f);
    assert.notEqual(pending.revision, original.snapshot.revision);
    assert.equal(f.api.fill(original.snapshot, original.extracted, original.answer), false);
    assert.equal(f.api.fill(pending, original.extracted, original.answer), false);
    assert.equal(f.api.submissionButton(original.snapshot, original.approvals), null);
    assert.equal(f.api.submissionButton(pending, original.approvals), null);
    assert.ok(f.inputs.every(input => !input.checked));
  });
}

test("restored readable context needs fresh review and retains the real context", () => {
  const f = fixture();
  const context = addContext(f, "材料甲：结论甲成立。");
  const original = answerable(f);
  assert.equal(original.extracted.question.context, "材料甲：结论甲成立。");
  f.inputs.forEach(input => { input.checked = false; });
  context.innerText = "材料乙：" + GLYPH;
  const pending = held(f);
  context.innerText = "材料丙：结论乙成立。";
  const next = f.api.snapshot();
  assert.equal(f.api.currentPage(pending), null);
  assert.notEqual(next.questions[0].signature, original.extracted.signature);
  assert.equal(f.api.fill(original.snapshot, original.extracted, original.answer), false);
  assert.equal(f.api.submissionButton(next, original.approvals), null);
  const restored = answerable(f, "single", ["option-1"]);
  assert.equal(restored.extracted.question.context, "材料丙：结论乙成立。");
});

test("a readable context edit invalidates the signature, revision, fill and submission", () => {
  const f = fixture();
  const context = addContext(f);
  const original = answerable(f);
  context.innerText = "新材料：结论乙成立。";
  const next = f.api.snapshot();
  assert.notEqual(next.questions[0].signature, original.extracted.signature);
  assert.notEqual(next.revision, original.snapshot.revision);
  assert.equal(f.api.currentPage(original.snapshot), null);
  assert.equal(f.api.fill(original.snapshot, original.extracted, ["option-1"]), false);
  assert.equal(f.api.submissionButton(next, original.approvals), null);
  assert.deepEqual(f.inputs.map(input => input.checked), [true, false, false]);
});

for (const field of ["stem", "option", "context"]) {
  test(`a whitespace-only edit in the ${field} invalidates the original approval`, () => {
    const originalText = '表达式 "a  b"';
    const editedText = '表达式 "a b"';
    const f = fixture(field === "stem" ? { heading: originalText } : {});
    const edited = field === "stem" ? f.title : field === "option" ? f.labels[0] : addContext(f);
    if (field === "option") edited.childNodes[0].nodeValue = originalText;
    if (field === "context") edited.innerText = originalText;
    const { extracted, snapshot, approvals } = answerable(f);
    const question = extracted.question;
    assert.equal(field === "option" ? question.options[0].text : question[field], originalText);
    edited.childNodes[0].nodeValue = editedText;
    assert.notEqual(f.api.snapshot().revision, snapshot.revision);
    assert.equal(f.api.fill(snapshot, extracted, ["option-0"]), false);
    assert.equal(f.api.submissionButton(snapshot, approvals), null);
  });
}

test("an unsupported declaration invalidates previously inferred approval", () => {
  const f = fixture();
  const original = answerable(f);
  f.inputs.forEach(input => { input.checked = false; });
  const declaration = el("div", { class: "questionType" }, "匹配题");
  f.container.append(declaration);
  const pending = held(f);
  assert.notEqual(pending.revision, original.snapshot.revision);
  assert.equal(f.api.currentPage(original.snapshot), null);
  assert.equal(f.api.fill(original.snapshot, original.extracted, original.answer), false);
  assert.equal(f.api.submissionButton(pending, original.approvals), null);
  declaration.innerText = "填空题";
  assert.notEqual(held(f).revision, pending.revision);
  assert.equal(f.api.currentPage(pending), null);
});

test("evidence changed during fill closes the submission gate", () => {
  const f = fixture();
  const context = addContext(f);
  const snapshot = f.api.snapshot(), question = snapshot.questions[0];
  const answer = ["option-0"];
  f.inputs[0].addEventListener("input", () => {
    context.childNodes[0].nodeValue = "材料变化：" + GLYPH;
  });
  assert.equal(f.api.fill(snapshot, question, answer), false);
  assert.equal(f.api.currentPage(snapshot), null);
  const next = f.api.snapshot();
  assert.equal(next.questions[0], null);
  assert.notEqual(next.revision, snapshot.revision);
  const approvals = new Map([[f.container, { signature: question.signature, answer }]]);
  assert.equal(f.api.submissionButton(snapshot, approvals), null);
  assert.equal(f.api.submissionButton(next, approvals), null);
  assert.equal(f.button.clicks, 0);
});

test("a hidden cipher context does not hold or invalidate readable evidence", () => {
  const f = fixture();
  const hidden = addContext(f, "隐藏材料：" + GLYPH);
  hidden.setAttribute("hidden", "");
  hidden.style.fontFamily = "cxsecret";
  const original = answerable(f);
  hidden.innerText = "变化后的隐藏材料：" + NEXT_GLYPH;
  assert.equal(f.api.snapshot().revision, original.snapshot.revision);
  assert.ok(f.api.currentPage(original.snapshot));
  assert.equal(f.api.submissionButton(original.snapshot, original.approvals), f.button);
});

test("a held question blocks the form even when the other question is approved", () => {
  const f = fixture();
  const other = el("div", { class: "TiMu", id: "question-2" }).append(
    el("div", { class: "Zy_TItle" }, "【匹配题】哪项对应关系成立？"));
  for (let index = 0; index < 3; index++) {
    const input = new Input({
      type: "radio", id: `other-${index}`, name: "answer-2", value: `other-value-${index}`
    });
    const label = el("label", {}, `选项 ${index}`).append(input);
    input.labels = [label];
    other.append(label);
  }
  f.form.append(other);
  const snapshot = f.api.snapshot();
  assert.equal(snapshot.questions.length, 2);
  assert.ok(snapshot.questions[0]);
  assert.equal(snapshot.questions[1], null);
  const question = snapshot.questions[0], answer = ["option-0"];
  assert.equal(f.api.fill(snapshot, question, answer), true);
  const approvals = new Map([[f.container, { signature: question.signature, answer }]]);
  assert.equal(f.api.submissionButton(snapshot, approvals), null);
  assert.equal(f.button.clicks, 0);
  assert.deepEqual(plain(snapshot.questions.map(item => item?.question.complete || null)), [true, null]);
});
