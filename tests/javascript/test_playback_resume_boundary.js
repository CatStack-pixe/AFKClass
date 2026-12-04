"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const context = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../../extension/playback.js"), "utf8"), context);
const { decide } = context.__xuexitongAutoNext;

function subject() {
  let memory;
  return (now, paused, currentTime = 20, failed = false) => {
    const result = decide({
      now, contextKey: "course", page: { hasNext: true },
      card: { active: 1, total: 1 },
      taskPoints: [{ id: "video", kind: "video", completed: false }],
      media: { key: "player", currentTime, paused, ended: false, failed },
    }, memory);
    memory = result.memory;
    return result;
  };
}

for (const outage of [21000, 90000, 900000]) {
  test(`resuming after ${outage}ms paused receives a full new stall window`, () => {
    const at = subject();
    at(100000, false);
    at(101000, true);
    at(106000, true);
    const resumedAt = 101000 + outage;
    at(resumedAt - 1, true);
    const resumed = at(resumedAt, false);
    assert.equal(resumed.action.kind, "wait");
    assert.equal(resumed.memory.stallRecovery, null,
      "a paused interval must not become an already-expired playing interval");
    assert.equal(at(resumedAt + 19999, false).action.kind, "wait");
    assert.equal(at(resumedAt + 20000, false).action.kind, "recoverStalled",
      "genuine frozen playback still recovers after its own full timeout");
  });
}

test("a brief resumed interval followed by another pause never reuses its old stall clock", () => {
  const at = subject();
  at(100000, false);
  at(101000, true);
  at(106000, true);
  at(130000, false, 20);
  at(131000, false, 21);
  at(132000, true, 21);
  at(200000, true, 21);
  assert.equal(at(201000, false, 21).action.kind, "wait");
  assert.equal(at(220999, false, 21).action.kind, "wait");
  assert.equal(at(221000, false, 21).action.kind, "recoverStalled");
});

test("a long media error receives a new stall window once the error clears", () => {
  const at = subject();
  at(100000, false);
  at(101000, false, 20, true);
  at(130000, false, 20, true);
  const repaired = at(131000, false);
  assert.equal(repaired.action.kind, "wait");
  assert.equal(repaired.memory.stallRecovery, null);
  assert.equal(at(150999, false).action.kind, "wait");
  assert.equal(at(151000, false).action.kind, "recoverStalled");
});
