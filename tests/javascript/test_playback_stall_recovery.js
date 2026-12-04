"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Exercise the real decision boundary without starting the browser driver.
const sandbox = vm.createContext({});
vm.runInContext(
  fs.readFileSync(path.join(__dirname, "..", "..", "extension", "playback.js"), "utf8"),
  sandbox,
  { filename: "playback.js" }
);
const { decide, CONSTANTS: C } = sandbox.__xuexitongAutoNext;
const plain = value => JSON.parse(JSON.stringify(value));
const START = 100000;

// These are acceptance examples, deliberately independent of the retry algorithm.
const RETRY_OFFSETS = [
  0, 5000, 15000, 35000, 75000, 135000, 195000, 255000,
  315000, 375000, 435000, 495000, 555000, 615000, 675000
];

function observe(now, overrides = {}) {
  const {
    contextKey = "course-a:class-a",
    nodeId = "chapter-a",
    mediaKey = "video-a",
    currentTime = 20,
    paused = false,
    failed = false,
    ended = false,
    completed = false,
    userStopped = false,
    page = {}
  } = overrides;
  return {
    now,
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
    media: { key: mediaKey, currentTime, paused, ended, failed }
  };
}

function timeline() {
  let memory;
  let previousNow = -Infinity;
  return {
    at(now, overrides) {
      assert.ok(now >= previousNow, "The observation clock must move forward");
      previousNow = now;
      const result = decide(observe(now, overrides), memory);
      memory = result.memory;
      return result;
    }
  };
}

function action(result, kind, detail = {}) {
  assert.deepEqual(plain(result.action), { kind, ...detail });
}

function recovering(result) {
  assert.ok(
    result.memory.stallRecovery && typeof result.memory.stallRecovery === "object",
    "Unconfirmed recovery must retain its stallRecovery memory"
  );
}

function staysOnMedia(result) {
  assert.ok(
    result.action.kind === "wait" || result.action.kind === "recoverStalled",
    `Unfinished stalled media must stay on its task, received ${JSON.stringify(result.action)}`
  );
}

function enterRecovery(subject) {
  action(subject.at(START), "wait");
  const dueAt = START + C.STALL_TIMEOUT_MS;
  const first = subject.at(dueAt);
  action(first, "recoverStalled");
  recovering(first);
  return dueAt;
}

test("stall recovery exposes the agreed timeout, retry limits, and progress window", () => {
  assert.equal(C.STALL_TIMEOUT_MS, 20000);
  assert.equal(C.STALL_RETRY_BASE_MS, 5000);
  assert.equal(C.STALL_RETRY_MAX_MS, 60000);
  assert.equal(C.STALL_RECOVERY_CONFIRM_MS, 5000);
});

test("the first recovery is emitted at the stall deadline without an extra retry delay", () => {
  const subject = timeline();
  action(subject.at(START), "wait");
  const dueAt = START + C.STALL_TIMEOUT_MS;
  const before = subject.at(dueAt - 1);
  action(before, "wait");
  assert.equal(before.memory.stallRecovery ?? null, null);
  const due = subject.at(dueAt);
  action(due, "recoverStalled");
  recovering(due);
});

test("fifteen failed recoveries keep retrying at 5, 10, 20, 40, then capped 60 second intervals", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  const dueOffsets = new Set(RETRY_OFFSETS.slice(1));
  let attempts = 1;
  for (let offset = 1000; offset <= RETRY_OFFSETS.at(-1); offset += 1000) {
    const result = subject.at(firstAt + offset);
    if (dueOffsets.has(offset)) {
      action(result, "recoverStalled");
      attempts++;
    } else {
      action(result, "wait");
    }
    recovering(result);
  }
  assert.equal(attempts, 15, "Failures must not exhaust a finite retry allowance");
});

test("a retry remains pending one millisecond before every backoff deadline", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  for (const offset of RETRY_OFFSETS.slice(1)) {
    const before = subject.at(firstAt + offset - 1);
    action(before, "wait");
    recovering(before);
    const due = subject.at(firstAt + offset);
    action(due, "recoverStalled");
    recovering(due);
  }
});

test("a stalled media becoming paused preserves its recovery schedule", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  action(subject.at(firstAt + 1, { paused: true }), "wait");
  for (const offset of RETRY_OFFSETS.slice(1)) {
    const before = subject.at(firstAt + offset - 1, { paused: true });
    action(before, "wait");
    recovering(before);
    const due = subject.at(firstAt + offset, { paused: true });
    action(due, "recoverStalled");
    recovering(due);
  }
});

test("repeated paused toggles cannot reset backoff or create a fresh failure allowance", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  const dueOffsets = new Set(RETRY_OFFSETS.slice(1));
  let attempts = 1;
  for (let offset = 1000; offset <= RETRY_OFFSETS.at(-1); offset += 1000) {
    const paused = Math.floor(offset / 3000) % 2 === 0;
    const result = subject.at(firstAt + offset, { paused });
    action(result, dueOffsets.has(offset) ? "recoverStalled" : "wait");
    if (dueOffsets.has(offset)) attempts++;
    recovering(result);
  }
  assert.equal(attempts, 15);
});

test("only five full seconds of successive forward samples confirm recovery", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  for (let second = 1; second <= 5; second++) {
    const result = subject.at(firstAt + second * 1000, { currentTime: 20 + second });
    staysOnMedia(result);
    recovering(result);
  }
  // The first forward sample was at +1 s: +6 s is five observed seconds later.
  const confirmed = subject.at(firstAt + 6000, { currentTime: 26 });
  action(confirmed, "wait");
  assert.equal(confirmed.memory.stallRecovery, null);
});

test("a single large forward jump gets a fresh stall window without confirming recovery", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  for (let second = 1; second <= 21; second++) {
    const result = subject.at(firstAt + second * 1000, { currentTime: 200 });
    action(result, second === 21 ? "recoverStalled" : "wait");
    recovering(result);
  }
});

test("sparse background samples cannot confirm recovery from a fraction of a second", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  recovering(subject.at(firstAt + 1000, { currentTime: 20.1 }));
  recovering(subject.at(firstAt + 61000, { currentTime: 20.2 }));
  const frozen = subject.at(firstAt + 62000, { currentTime: 20.2 });
  action(frozen, "wait");
  recovering(frozen);
  action(subject.at(firstAt + 81000, { currentTime: 20.2 }), "recoverStalled");
});

test("four progressing samples then a brief buffer cannot trigger the expired retry deadline", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  for (let second = 1; second <= 4; second++) {
    action(subject.at(firstAt + second * 1000, { currentTime: 20 + second }), "wait");
  }
  action(subject.at(firstAt + 5000, { currentTime: 24 }), "wait");
  action(subject.at(firstAt + 23999, { currentTime: 24 }), "wait");
  const refrozen = subject.at(firstAt + 24000, { currentTime: 24 });
  action(refrozen, "recoverStalled");
  assert.equal(refrozen.memory.stallRecovery.attempts, 2, "real progress must keep retry history");
});

test("repeating brief buffers with overall progress does not cause pause/play oscillation", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  let time = 20;
  for (let second = 1; second <= 240; second++) {
    if (second % 5) time++;
    const result = subject.at(firstAt + second * 1000, { currentTime: time });
    action(result, "wait");
    recovering(result);
    assert.equal(result.memory.stallRecovery.attempts, 1);
  }
});

for (const interruption of ["failed", "paused", "missing"]) {
  test("interrupted recovery confirmation restarts after " + interruption, () => {
    const subject = timeline();
    const firstAt = enterRecovery(subject);
    for (let second = 1; second <= 3; second++) {
      recovering(subject.at(firstAt + second * 1000, { currentTime: 20 + second }));
    }
    if (interruption === "missing") {
      let interrupted = decide({
        ...observe(firstAt + 4000), media: null,
      }, subject.at(firstAt + 3500, { currentTime: 23.5 }).memory);
      assert.equal(interrupted.memory.stallRecovery.progressSince, null);
      for (let second = 10; second < 15; second++) {
        interrupted = decide(observe(firstAt + second * 1000, {
          currentTime: 24 + second - 10,
        }), interrupted.memory);
        recovering(interrupted);
      }
      const confirmed = decide(observe(firstAt + 15000, { currentTime: 29 }),
        interrupted.memory);
      assert.equal(confirmed.memory.stallRecovery, null);
    } else {
      for (let second = 4; second <= 40; second++) {
        const result = subject.at(firstAt + second * 1000, {
          currentTime: 23, [interruption]: true,
        });
        staysOnMedia(result);
        recovering(result);
      }
      const returned = subject.at(firstAt + 41000, { currentTime: 24 });
      recovering(returned);
      for (let second = 42; second <= 45; second++) {
        recovering(subject.at(firstAt + second * 1000, { currentTime: second - 17 }));
      }
      assert.equal(subject.at(firstAt + 46000, { currentTime: 29 }).memory.stallRecovery, null);
    }
  });
}

test("backward time changes do not count as successful playback progress", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  for (let second = 1; second <= 8; second++) {
    const result = subject.at(firstAt + second * 1000, { currentTime: 20 - second });
    action(result, second === 5 ? "recoverStalled" : "wait");
    recovering(result);
  }
});

test("an unchanged sample interrupts the continuous progress confirmation window", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  const samples = [
    [1000, 21], [2000, 22], [3000, 23], [4000, 23],
    [5000, 24], [6000, 25], [7000, 26], [8000, 27], [9000, 28]
  ];
  for (const [offset, currentTime] of samples) {
    const result = subject.at(firstAt + offset, { currentTime });
    staysOnMedia(result);
    recovering(result);
  }
  const confirmed = subject.at(firstAt + 10000, { currentTime: 29 });
  action(confirmed, "wait");
  assert.equal(confirmed.memory.stallRecovery, null);
});

test("pausing during forward progress interrupts confirmation without clearing recovery", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  const samples = [
    [1000, 21, false], [2000, 22, false], [3000, 23, false],
    [4000, 24, true], [5000, 25, false], [6000, 26, false],
    [7000, 27, false], [8000, 28, false], [9000, 29, false]
  ];
  for (const [offset, currentTime, paused] of samples) {
    const result = subject.at(firstAt + offset, { currentTime, paused });
    staysOnMedia(result);
    recovering(result);
  }
  const confirmed = subject.at(firstAt + 10000, { currentTime: 30 });
  action(confirmed, "wait");
  assert.equal(confirmed.memory.stallRecovery, null);
});

test("confirmed progress retires capped backoff and a later stall starts at the base interval", () => {
  const subject = timeline();
  const firstAt = enterRecovery(subject);
  for (const offset of RETRY_OFFSETS.slice(1, 6)) {
    action(subject.at(firstAt + offset), "recoverStalled");
  }
  const advancingAt = firstAt + 135000;
  for (let second = 1; second <= 6; second++) {
    const result = subject.at(advancingAt + second * 1000, { currentTime: 20 + second });
    action(result, "wait");
    if (second < 6) recovering(result);
    else assert.equal(result.memory.stallRecovery, null);
  }
  const nextStallAt = advancingAt + 6000 + C.STALL_TIMEOUT_MS;
  const before = subject.at(nextStallAt - 1, { currentTime: 26 });
  action(before, "wait");
  assert.equal(before.memory.stallRecovery, null);
  action(subject.at(nextStallAt, { currentTime: 26 }), "recoverStalled");
  action(subject.at(nextStallAt + 4999, { currentTime: 26 }), "wait");
  const nextRetry = subject.at(nextStallAt + 5000, { currentTime: 26 });
  action(nextRetry, "recoverStalled");
  recovering(nextRetry);
});

for (const [label, changes] of [
  ["media key", { mediaKey: "replacement-video" }],
  ["chapter with the same media key", { nodeId: "chapter-b" }],
  ["course with the same chapter and media keys", { contextKey: "course-b:class-b" }]
]) {
  test(`changing ${label} discards old recovery and starts a fresh stall clock`, () => {
    const subject = timeline();
    const firstAt = enterRecovery(subject);
    for (const offset of RETRY_OFFSETS.slice(1, 6)) {
      action(subject.at(firstAt + offset), "recoverStalled");
    }
    const changedAt = firstAt + 135001;
    const changed = subject.at(changedAt, changes);
    action(changed, "wait");
    assert.equal(changed.memory.stallRecovery, null);
    const before = subject.at(changedAt + C.STALL_TIMEOUT_MS - 1, changes);
    action(before, "wait");
    assert.equal(before.memory.stallRecovery, null);
    action(subject.at(changedAt + C.STALL_TIMEOUT_MS, changes), "recoverStalled");
    const retry = subject.at(changedAt + C.STALL_TIMEOUT_MS + 5000, changes);
    action(retry, "recoverStalled");
    recovering(retry);
  });
}

for (const completed of [false, true]) {
  test(`genuine ended clears recovery when the task completion marker is ${completed}`, () => {
    const subject = timeline();
    const firstAt = enterRecovery(subject);
    for (const offset of [1, 2]) {
      const result = subject.at(firstAt + offset, { ended: true, paused: true, completed });
      action(result, "wait");
      assert.equal(result.memory.stallRecovery, null);
    }
  });
}

for (const paused of [false, true]) {
  test(`an early completed marker cannot leave a stalled task while paused is ${paused}`, () => {
    const subject = timeline();
    const firstAt = enterRecovery(subject);
    const before = subject.at(firstAt + 1, { completed: true, paused });
    action(before, "wait");
    recovering(before);
    for (const offset of [5000, 15000, 35000]) {
      const result = subject.at(firstAt + offset, { completed: true, paused });
      action(result, "recoverStalled");
      recovering(result);
    }
  });
}

for (const [label, fields, reason] of [
  ["manual stop", {
    userStopped: true, page: { riskControlWarning: true, faceCaptureRequired: true }
  }, "userStopped"],
  ["risk warning", {
    page: { riskControlWarning: true, faceCaptureRequired: true }
  }, "loginRiskControl"],
  ["face requirement", {
    page: { faceCaptureRequired: true }
  }, "faceCaptureCourse"],
  ["incomplete-task confirmation", {
    page: { confirmDialogVisible: true }
  }, "mediaIncompleteConfirm"]
]) {
  test(`${label} keeps priority when a stalled recovery retry is due`, () => {
    const subject = timeline();
    const firstAt = enterRecovery(subject);
    const result = subject.at(firstAt + 5000, fields);
    action(result, "stop", { reason });
  });
}
