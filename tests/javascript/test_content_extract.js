"use strict";
const test = require.main === module ? require("node:test") : () => {};
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../extension/content.js"), "utf8");
const marker = '  if (window === window.top) {\n    const panel = document.createElement("div");';
assert.equal(source.split(marker).length, 2);
const instrumented = source.replace(marker, `
  globalThis.__contentExtractTest = { inferQuestionType, obfuscatedText: globalThis.__afkQuestionText.obfuscatedText };
  return;
` + marker);

function api() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../../extension/question_text.js"), "utf8"), context);
  vm.runInContext(instrumented, context, { filename: "content.js" });
  return context.__contentExtractTest;
}

// Private-use codepoints are built at runtime so the test file stays readable
// and no editor can silently normalise the literal away.
const BMP_GLYPH = String.fromCodePoint(0xe123);
const PLANE16_GLYPH = String.fromCodePoint(0x100000);

test("a declared question type wins over the control structure", () => {
  const { inferQuestionType } = api();
  assert.equal(inferQuestionType("single", 2, 0), "single");
  assert.equal(inferQuestionType("multiple", 4, 0), "multiple");
  assert.equal(inferQuestionType("true_false", 2, 0), "true_false");
});

test("two radio inputs without a declaration are a judgement question", () => {
  assert.equal(api().inferQuestionType(undefined, 2, 0), "true_false");
});

test("more than two radio inputs without a declaration are single choice", () => {
  assert.equal(api().inferQuestionType(undefined, 4, 0), "single");
});

test("checkbox inputs without a declaration are multiple choice", () => {
  assert.equal(api().inferQuestionType(undefined, 0, 3), "multiple");
});

test("mixed or insufficient controls are never guessed", () => {
  const { inferQuestionType } = api();
  assert.equal(inferQuestionType(undefined, 2, 2), null);
  assert.equal(inferQuestionType(undefined, 1, 0), null);
  assert.equal(inferQuestionType(undefined, 0, 1), null);
  assert.equal(inferQuestionType(undefined, 0, 0), null);
});

test("an unsupported declaration is never treated as a missing one", () => {
  const { inferQuestionType } = api();
  for (const declared of ["matching", "填空题", "", null, false]) {
    assert.equal(inferQuestionType(declared, 3, 0), null);
    assert.equal(inferQuestionType(declared, 0, 3), null);
  }
});

test("private-use glyph text is recognised as obfuscated", () => {
  const { obfuscatedText } = api();
  assert.equal(obfuscatedText(BMP_GLYPH), true);
  assert.equal(obfuscatedText("本章定义" + BMP_GLYPH + "的说明"), true);
  assert.equal(obfuscatedText(PLANE16_GLYPH), true);
  assert.equal(obfuscatedText("哪项描述符合本章的 TCP 定义？"), false);
  assert.equal(obfuscatedText(""), false);
  assert.equal(obfuscatedText(null), false);
});
