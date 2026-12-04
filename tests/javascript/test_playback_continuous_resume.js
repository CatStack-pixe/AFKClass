"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Load the real pure decision boundary; never bootstrap the browser driver.
const sandbox = vm.createContext({});
vm.runInContext(
  fs.readFileSync(path.join(__dirname, "..", "..", "extension", "playback.js"), "utf8"),
  sandbox,
  { filename: "playback.js" }
);
const { decide, ACTION } = sandbox.__xuexitongAutoNext;
const plain = value => JSON.parse(JSON.stringify(value));
const START = 100000;

// Explicit acceptance deadlines, not a reimplementation of the backoff formula.
// Columns: observation offset, emitted attempt number, next deadline offset.
const RETRIES = [
  [5000, 1, 10000],
  [10000, 2, 20000],
  [20000, 3, 40000],
  [40000, 4, 80000],
  [80000, 5, 140000],
  [140000, 6, 200000],
  [200000, 7, 260000],
  [260000, 8, 320000],
  [320000, 9, 380000],
  [380000, 10, 440000],
  [440000, 11, 500000],
  [500000, 12, 560000],
  [560000, 13, 620000],
  [620000, 14, 680000],
  [680000, 15, 740000],
  [740000, 16, 800000],
  [800000, 17, 860000],
  [860000, 18, 920000],
  [920000, 19, 980000],
  [980000, 20, 1040000],
  [1040000, 21, 1100000],
  [1100000, 22, 1160000],
  [1160000, 23, 1220000],
  [1220000, 24, 1280000],
  [1280000, 25, 1340000]
];

function observe(offset, overrides = {}) {
  const {
    contextKey = "course-a:class-a",
    nodeId = "chapter-a",
    mediaKey = "video-a",
    currentTime = 20,
    paused = true,
    failed = false,
    ended = false,
    completed = false,
    missing = false,
    userStopped = false,
    page = {}
  } = overrides;
  return {
    now: START + offset,
    contextKey,
    userStopped,
    page: { hasNext: true, ...page },
    card: { active: 1, total: 1 },
    tree: {
      nodes: [
        { id: nodeId, label: nodeId, count: 1, unfinished: true, current: true },
        { id: "unvisited", label: "unvisited", count: 1, unfinished: true, current: false }
      ]
    },
    taskPoints: [{ id: "video-task", kind: "video", completed }],
    media: missing ? null : { key: mediaKey, currentTime, paused, ended, failed }
  };
}

function timeline() {
  let memory;
  let previousOffset = -Infinity;
  return {
    at(offset, overrides) {
      assert.ok(offset >= previousOffset, "Observation time must move forward");
      previousOffset = offset;
      const result = decide(observe(offset, overrides), memory);
      memory = result.memory;
      return result;
    }
  };
}

function action(result, kind, detail = {}) {
  assert.deepEqual(plain(result.action), { kind, ...detail });
}

function episode(result, attempts, dueOffset, mediaKey = "video-a") {
  assert.ok(result.memory.resume, "Unconfirmed playback must retain its resume episode");
  assert.equal(result.memory.resume.key, mediaKey);
  assert.equal(result.memory.resume.attempts, attempts);
  if (dueOffset !== undefined) {
    assert.equal(result.memory.resume.dueAt, START + dueOffset);
  }
}

function begin(subject) {
  action(subject.at(0), "wait");
  const first = subject.at(5000);
  action(first, "autoResume");
  episode(first, 1, 10000);
}

test("the first pause creates the agreed resume memory and waits five full seconds", () => {
  const subject = timeline();
  const first = subject.at(0);
  action(first, "wait");
  assert.deepEqual(plain(first.memory.resume), {
    key: "video-a",
    attempts: 0,
    dueAt: START + 5000,
    lastTime: 20,
    lastAt: START,
    progressSince: null,
    progressTime: null,
    failedSince: null,
    loadRecoveryRequested: false
  });
  action(subject.at(4999), "wait");
  const due = subject.at(5000);
  action(due, "autoResume");
  episode(due, 1, 10000);
});

test("twenty-five unsuccessful resumes keep the explicit capped schedule without stopping", () => {
  const subject = timeline();
  action(subject.at(0), "wait");
  for (const [offset, attempts, nextOffset] of RETRIES) {
    const before = subject.at(offset - 1);
    action(before, "wait");
    episode(before, attempts - 1, offset);
    const due = subject.at(offset);
    action(due, "autoResume");
    episode(due, attempts, nextOffset);
  }
  action(subject.at(1339999), "wait");
  const twentySixth = subject.at(1340000);
  action(twentySixth, "autoResume");
  episode(twentySixth, 26, 1400000);
});

test("paused=false with a frozen clock preserves attempts and cannot confirm recovery", () => {
  const subject = timeline();
  begin(subject);
  let previousAttempts = 1;
  for (const offset of [
    6000, 9999, 10000, 11000, 16000, 19999, 20000, 39999, 40000, 80000
  ]) {
    const result = subject.at(offset, { paused: false });
    assert.ok(["wait", "autoResume", "recoverStalled"].includes(result.action.kind),
      `Frozen playback must stay on its media: ${JSON.stringify(result.action)}`);
    assert.ok(result.memory.resume, "paused=false alone must never retire the episode");
    assert.ok(result.memory.resume.attempts >= previousAttempts,
      "Without actual progress the incident's attempt count must not reset");
    previousAttempts = result.memory.resume.attempts;
    assert.equal(result.memory.resume.progressSince, null);
    assert.equal(result.memory.resume.progressTime, null);
  }
});

test("five observed seconds of actual progress clear the episode and the old stall sample", () => {
  const subject = timeline();
  action(subject.at(0, { paused: false }), "wait");
  action(subject.at(1000), "wait");
  action(subject.at(6000), "autoResume");
  for (const [offset, currentTime] of [
    [7000, 21], [8000, 22], [9000, 23], [10000, 24], [11000, 25]
  ]) {
    const result = subject.at(offset, { paused: false, currentTime });
    action(result, "wait");
    episode(result, 1);
    assert.equal(result.memory.resume.progressSince, START + 7000);
    assert.equal(result.memory.resume.progressTime, 21);
    assert.ok(result.memory.resume.dueAt >= START + offset + 20000);
  }
  const confirmed = subject.at(12000, { paused: false, currentTime: 26 });
  action(confirmed, "wait");
  assert.equal(confirmed.memory.resume, null);
  // A fresh baseline is also valid; the pre-pause sample must be retired.
  assert.ok(confirmed.memory.lastSample === null ||
    (confirmed.memory.lastSample.at === START + 12000 &&
      confirmed.memory.lastSample.currentTime === 26));
  const after = subject.at(12001, { paused: false, currentTime: 26 });
  action(after, "wait");
  assert.equal(after.memory.resume, null);
  assert.equal(after.memory.stallRecovery, null);
});

test("large media-time advances cannot replace five seconds of wall-clock confirmation", () => {
  const subject = timeline();
  begin(subject);
  for (const [offset, currentTime] of [[6000, 21], [7000, 31], [10999, 32]]) {
    const result = subject.at(offset, { paused: false, currentTime });
    action(result, "wait");
    episode(result, 1);
  }
  const confirmed = subject.at(11000, { paused: false, currentTime: 33 });
  action(confirmed, "wait");
  assert.equal(confirmed.memory.resume, null);
});

test("five wall-clock seconds with less than five media seconds do not clear attempts", () => {
  const subject = timeline();
  begin(subject);
  for (const [offset, currentTime] of [
    [6000, 20.25], [7000, 20.5], [8000, 20.75], [9000, 21],
    [10000, 21.25], [11000, 21.5], [12000, 21.75]
  ]) {
    const result = subject.at(offset, { paused: false, currentTime });
    action(result, "wait");
    episode(result, 1);
    assert.ok(result.memory.resume.dueAt >= START + offset + 20000);
  }
  const confirmed = subject.at(13000, { paused: false, currentTime: 25.25 });
  action(confirmed, "wait");
  assert.equal(confirmed.memory.resume, null);
});

test("a single forward seek postpones retrying but never confirms frozen playback", () => {
  const subject = timeline();
  begin(subject);
  const jump = subject.at(6000, { paused: false, currentTime: 200 });
  action(jump, "wait");
  episode(jump, 1, 26000);
  for (const offset of [7000, 11000, 16000, 25999]) {
    const frozen = subject.at(offset, { paused: false, currentTime: 200 });
    action(frozen, "wait");
    episode(frozen, 1, 26000);
    assert.equal(frozen.memory.resume.progressSince, null);
  }
  const due = subject.at(26000, { paused: false, currentTime: 200 });
  assert.ok(["autoResume", "recoverStalled"].includes(due.action.kind),
    "Frozen playback must still receive a recovery action after the full stall window");
  assert.ok(due.memory.resume, "A seek followed by frozen playback is not confirmed recovery");
  assert.ok(due.memory.resume.attempts >= 1);
});

test("each forward sample postpones the next retry by a full twenty-second stall window", () => {
  const subject = timeline();
  begin(subject);
  for (const [offset, currentTime, dueOffset] of [
    [6000, 21, 26000], [7000, 22, 27000], [8000, 23, 28000]
  ]) {
    const result = subject.at(offset, { paused: false, currentTime });
    action(result, "wait");
    episode(result, 1, dueOffset);
  }
  action(subject.at(9000, { currentTime: 23 }), "wait");
  action(subject.at(27999, { currentTime: 23 }), "wait");
  const due = subject.at(28000, { currentTime: 23 });
  action(due, "autoResume");
  episode(due, 2, 38000);
});

test("brief progress cannot shorten an already longer capped retry deadline", () => {
  const subject = timeline();
  action(subject.at(0), "wait");
  for (const [offset] of RETRIES.slice(0, 5)) {
    action(subject.at(offset), "autoResume");
  }
  const progressing = subject.at(81000, { paused: false, currentTime: 21 });
  action(progressing, "wait");
  episode(progressing, 5, 140000);
  action(subject.at(82000, { currentTime: 21 }), "wait");
  action(subject.at(139999, { currentTime: 21 }), "wait");
  const due = subject.at(140000, { currentTime: 21 });
  action(due, "autoResume");
  episode(due, 6, 200000);
});

for (const [label, interruption] of [
  ["a pause even while media time advances", { paused: true, currentTime: 24 }],
  ["a load failure", { paused: false, currentTime: 24, failed: true }],
  ["a missing media element", { missing: true }],
  ["an unchanged media clock", { paused: false, currentTime: 23 }],
  ["a backward media clock", { paused: false, currentTime: 19 }]
]) {
  test(`${label} interrupts confirmation and requires a new full progress window`, () => {
    const subject = timeline();
    begin(subject);
    for (const [offset, currentTime] of [[6000, 21], [7000, 22], [8000, 23]]) {
      const result = subject.at(offset, { paused: false, currentTime });
      action(result, "wait");
      episode(result, 1);
    }
    const interrupted = subject.at(9000, interruption);
    if (interruption.missing) {
      assert.ok(["wait", "openTaskPoint"].includes(interrupted.action.kind),
        "Temporarily missing media may wait or be located again");
    } else {
      action(interrupted, "wait");
    }
    episode(interrupted, 1);
    assert.equal(interrupted.memory.resume.progressSince, null);
    assert.equal(interrupted.memory.resume.progressTime, null);
    for (const [offset, currentTime] of [
      [10000, 25], [11000, 26], [12000, 27], [13000, 28], [14000, 29]
    ]) {
      const result = subject.at(offset, { paused: false, currentTime });
      action(result, "wait");
      episode(result, 1);
      assert.equal(result.memory.resume.progressSince, START + 10000);
    }
    const confirmed = subject.at(15000, { paused: false, currentTime: 30 });
    action(confirmed, "wait");
    assert.equal(confirmed.memory.resume, null);
  });
}

test("twelve normal-play/pause cycles each restart attempts and the initial five-second delay", () => {
  const subject = timeline();
  let emitted = 0;
  for (const [base, startTime] of [
    [0, 20], [30000, 30], [60000, 40], [90000, 50],
    [120000, 60], [150000, 70], [180000, 80], [210000, 90],
    [240000, 100], [270000, 110], [300000, 120], [330000, 130]
  ]) {
    const paused = subject.at(base, { currentTime: startTime });
    action(paused, "wait");
    episode(paused, 0, base + 5000);
    action(subject.at(base + 4999, { currentTime: startTime }), "wait");
    const first = subject.at(base + 5000, { currentTime: startTime });
    action(first, "autoResume");
    episode(first, 1, base + 10000);
    const second = subject.at(base + 10000, { currentTime: startTime });
    action(second, "autoResume");
    episode(second, 2, base + 20000);
    emitted += 2;
    for (const [offset, advance] of [
      [11000, 1], [12000, 2], [13000, 3], [14000, 4], [15000, 5]
    ]) {
      const result = subject.at(base + offset, {
        paused: false, currentTime: startTime + advance
      });
      action(result, "wait");
      episode(result, 2);
    }
    const confirmed = subject.at(base + 16000, {
      paused: false, currentTime: startTime + 6
    });
    action(confirmed, "wait");
    assert.equal(confirmed.memory.resume, null);
  }
  assert.equal(emitted, 24, "Confirmed recoveries must not consume a lifetime retry budget");
});

test("repeated brief recoveries preserve attempts while real progress prevents needless resumes", () => {
  const subject = timeline();
  begin(subject);
  for (const [base, startTime] of [
    [5000, 20], [15000, 24], [25000, 28], [35000, 32],
    [45000, 36], [55000, 40], [65000, 44], [75000, 48]
  ]) {
    for (const [offset, advance] of [[1000, 1], [2000, 2], [3000, 3], [4000, 4]]) {
      const result = subject.at(base + offset, {
        paused: false, currentTime: startTime + advance
      });
      action(result, "wait");
      episode(result, 1);
      assert.ok(result.memory.resume.dueAt >= START + base + offset + 20000);
    }
    const paused = subject.at(base + 5000, { currentTime: startTime + 4 });
    action(paused, "wait");
    episode(paused, 1);
    assert.equal(paused.memory.resume.progressSince, null);
  }
  action(subject.at(98999, { currentTime: 52 }), "wait");
  const due = subject.at(99000, { currentTime: 52 });
  action(due, "autoResume");
  episode(due, 2, 109000);
});

for (const [label, changes] of [
  ["media", { mediaKey: "video-b" }],
  ["chapter reusing the same media key", { nodeId: "chapter-b" }],
  ["course reusing chapter and media keys", { contextKey: "course-b:class-b" }]
]) {
  test(`changing ${label} discards the old attempts and starts a fresh paused episode`, () => {
    const subject = timeline();
    action(subject.at(0), "wait");
    for (const [offset] of RETRIES.slice(0, 6)) {
      action(subject.at(offset), "autoResume");
    }
    const mediaKey = changes.mediaKey || "video-a";
    const changed = subject.at(141000, changes);
    action(changed, "wait");
    episode(changed, 0, 146000, mediaKey);
    assert.equal(changed.memory.resume.progressSince, null);
    assert.equal(changed.memory.resume.failedSince, null);
    assert.equal(changed.memory.resume.loadRecoveryRequested, false);
    action(subject.at(145999, changes), "wait");
    const due = subject.at(146000, changes);
    action(due, "autoResume");
    episode(due, 1, 151000, mediaKey);
  });

  test(`changing ${label} to a playing medium removes the old episode`, () => {
    const subject = timeline();
    begin(subject);
    const changed = subject.at(6000, { ...changes, paused: false, currentTime: 100 });
    action(changed, "wait");
    assert.equal(changed.memory.resume, null);
    assert.equal(changed.memory.stallRecovery, null);
    assert.deepEqual(plain(changed.memory.lastSample), {
      at: START + 6000, currentTime: 100
    });
  });
}

for (const completed of [false, true]) {
  test(`genuine ended clears resume memory with task completion=${completed}`, () => {
    const subject = timeline();
    begin(subject);
    for (const offset of [6000, 6001]) {
      const ended = subject.at(offset, { ended: true, completed });
      action(ended, "wait");
      assert.equal(ended.memory.resume, null);
      assert.equal(ended.memory.stallRecovery, null);
    }
  });

  test(`completion=${completed} cannot abandon unfinished paused media after twenty resumes`, () => {
    const subject = timeline();
    action(subject.at(0, { completed }), "wait");
    for (const [offset, attempts, dueOffset] of RETRIES) {
      const result = subject.at(offset, { completed });
      action(result, "autoResume");
      episode(result, attempts, dueOffset);
      assert.equal(result.memory.awaitingMediaEnd, true);
      assert.equal(result.memory.jumpRequested, null);
    }
  });
}

test("continuous load failure requests one platform reopen at 45 seconds and keeps resuming", () => {
  assert.equal(ACTION.RECOVER_MEDIA, "recoverMedia");
  const subject = timeline();
  const failure = { paused: false, failed: true };
  const first = subject.at(0, failure);
  action(first, "wait");
  episode(first, 0, 5000);
  assert.equal(first.memory.resume.failedSince, START);
  assert.equal(first.memory.resume.loadRecoveryRequested, false);
  for (const [offset, attempts, dueOffset] of RETRIES.slice(0, 4)) {
    const result = subject.at(offset, failure);
    action(result, "autoResume");
    episode(result, attempts, dueOffset);
  }
  const before = subject.at(44999, failure);
  action(before, "wait");
  assert.equal(before.memory.resume.failedSince, START);
  const reopen = subject.at(45000, failure);
  action(reopen, "recoverMedia");
  assert.ok(reopen.memory.resume);
  assert.equal(reopen.memory.resume.loadRecoveryRequested, true);
  action(subject.at(45001, failure), "wait");
  // Deliberately provide no browser response or reopen allowance. The pure
  // decision loop must keep running when the driver cannot reopen resources.
  for (const [offset, attempts, dueOffset] of RETRIES.slice(4)) {
    const waiting = subject.at(offset - 1, failure);
    action(waiting, "wait");
    const result = subject.at(offset, failure);
    action(result, "autoResume");
    episode(result, attempts, dueOffset);
    assert.equal(result.memory.resume.loadRecoveryRequested, true);
  }
});

test("a nonfailed pause breaks the continuous 45-second load-failure clock", () => {
  const subject = timeline();
  const failure = { failed: true };
  action(subject.at(0, failure), "wait");
  for (const [offset] of RETRIES.slice(0, 4)) {
    action(subject.at(offset, failure), "autoResume");
  }
  const nonfailed = subject.at(44000);
  action(nonfailed, "wait");
  episode(nonfailed, 4, 80000);
  assert.equal(nonfailed.memory.resume.failedSince, null);
  const restarted = subject.at(45000, failure);
  action(restarted, "wait");
  assert.equal(restarted.memory.resume.failedSince, START + 45000);
  action(subject.at(80000, failure), "autoResume");
  action(subject.at(89999, failure), "wait");
  const reopen = subject.at(90000, failure);
  action(reopen, "recoverMedia");
  assert.equal(reopen.memory.resume.loadRecoveryRequested, true);
});

test("missing media breaks the continuous load-failure clock without resetting attempts", () => {
  const subject = timeline();
  const failure = { failed: true };
  action(subject.at(0, failure), "wait");
  for (const [offset] of RETRIES.slice(0, 4)) {
    action(subject.at(offset, failure), "autoResume");
  }
  const missing = subject.at(44000, { missing: true });
  assert.notEqual(missing.action.kind, "stop");
  episode(missing, 4);
  assert.equal(missing.memory.resume.failedSince, null);
  const returned = subject.at(45000, failure);
  action(returned, "wait");
  episode(returned, 4, 80000);
  assert.equal(returned.memory.resume.failedSince, START + 45000);
  action(subject.at(80000, failure), "autoResume");
  action(subject.at(89999, failure), "wait");
  action(subject.at(90000, failure), "recoverMedia");
});

test("confirmed healthy playback restores the single reopen request for a later failure", () => {
  const subject = timeline();
  const failure = { failed: true };
  action(subject.at(0, failure), "wait");
  for (const [offset] of RETRIES.slice(0, 4)) {
    action(subject.at(offset, failure), "autoResume");
  }
  action(subject.at(45000, failure), "recoverMedia");
  for (const [offset, currentTime] of [
    [46000, 21], [47000, 22], [48000, 23], [49000, 24], [50000, 25]
  ]) {
    const result = subject.at(offset, { paused: false, currentTime });
    action(result, "wait");
    episode(result, 4);
  }
  const healthy = subject.at(51000, { paused: false, currentTime: 26 });
  action(healthy, "wait");
  assert.equal(healthy.memory.resume, null);
  const failedAgain = { failed: true, currentTime: 26 };
  const restarted = subject.at(60000, failedAgain);
  action(restarted, "wait");
  episode(restarted, 0, 65000);
  assert.equal(restarted.memory.resume.loadRecoveryRequested, false);
  assert.equal(restarted.memory.resume.failedSince, START + 60000);
  for (const offset of [65000, 70000, 80000, 100000]) {
    action(subject.at(offset, failedAgain), "autoResume");
  }
  action(subject.at(104999, failedAgain), "wait");
  action(subject.at(105000, failedAgain), "recoverMedia");
});

for (const [label, fields, reason] of [
  ["manual stop", {
    userStopped: true,
    page: { riskControlWarning: true, faceCaptureRequired: true, confirmDialogVisible: true }
  }, "userStopped"],
  ["risk control", {
    page: { riskControlWarning: true, faceCaptureRequired: true, confirmDialogVisible: true }
  }, "loginRiskControl"],
  ["face capture", {
    page: { faceCaptureRequired: true, confirmDialogVisible: true }
  }, "faceCaptureCourse"],
  ["incomplete-task confirmation", {
    page: { confirmDialogVisible: true }
  }, "mediaIncompleteConfirm"]
]) {
  test(`${label} takes priority at an automatic resume deadline`, () => {
    const subject = timeline();
    action(subject.at(0), "wait");
    const stopped = subject.at(5000, fields);
    action(stopped, "stop", { reason });
    episode(stopped, 0);
  });

  test(`${label} takes priority at the 45-second media reopen deadline`, () => {
    const subject = timeline();
    action(subject.at(0, { failed: true }), "wait");
    for (const [offset] of RETRIES.slice(0, 4)) {
      action(subject.at(offset, { failed: true }), "autoResume");
    }
    const stopped = subject.at(45000, { failed: true, ...fields });
    action(stopped, "stop", { reason });
    assert.equal(stopped.memory.resume.loadRecoveryRequested, false);
  });
}
