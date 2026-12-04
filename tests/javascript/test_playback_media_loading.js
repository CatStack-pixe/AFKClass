"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Exercise the real pure decision boundary without starting the browser driver.
const sandbox = vm.createContext({});
vm.runInContext(
  fs.readFileSync(path.join(__dirname, "..", "..", "extension", "playback.js"), "utf8"),
  sandbox,
  { filename: "playback.js" }
);
const { decide, initialMemory, ACTION: A, STOP_REASON: S, PENDING: P } =
  sandbox.__xuexitongAutoNext;
const plain = value => JSON.parse(JSON.stringify(value));
const START = 100000;
const medium = (overrides = {}) => ({
  key: "player-a", currentTime: 20, paused: false, ended: false, failed: false,
  ...overrides
});

function observe(offset, overrides = {}) {
  const { nodeId = "chapter-a", kind = "video", page = {}, ...fields } = overrides;
  return {
    now: START + offset,
    contextKey: "course-a:class-a",
    userStopped: false,
    card: { active: 1, total: 1 },
    tree: {
      nodes: ["chapter-a", "chapter-b", "chapter-c"].map(id => ({
        id, label: id, count: 1, unfinished: true, current: id === nodeId
      }))
    },
    taskPoints: [{ id: "task-a", kind, completed: false }],
    media: null,
    ...fields,
    page: { hasNext: true, ...page }
  };
}

function timeline(memory) {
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

function loading(result, reopenRequested, owned = false) {
  assert.ok(result.memory.mediaLoading, "Known missing media must retain its loading episode");
  assert.deepEqual(plain(result.memory.mediaLoading), { reopenRequested });
  if (owned) assert.equal(result.memory.awaitingMediaEnd, true);
  assert.equal(result.memory.endedAt, null, "Missing media is not an ended event");
  assert.equal(result.memory.jumpRequested, null, "Loading must not navigate chapters");
  assert.equal(result.memory.advanceRequested, null, "Loading must not advance");
  assert.equal(result.memory.scanRecorded, false, "Loading is not a completed scan");
  assert.deepEqual(
    plain(result.memory.nodeScans.filter(entry => entry.nodeId === result.memory.nodeId)),
    [],
    "Do not record the loading chapter as a completed scan"
  );
  if (result.action.kind === A.WAIT) {
    assert.equal(result.memory.pending.kind, "mediaLoading");
  }
}

function staying(result, reopenRequested, owned = false) {
  assert.ok([A.WAIT, A.OPEN_TASK_POINT].includes(result.action.kind),
    `Missing media must wait or locate on the same card: ${JSON.stringify(result.action)}`);
  if (result.action.kind === A.OPEN_TASK_POINT) {
    assert.ok(result.action.card == null, "Do not switch away from the known playable task");
  }
  loading(result, reopenRequested, owned);
}

function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test("media-loading state and pending kind are exposed at the pure boundary", () => {
  assert.equal(initialMemory().mediaLoading, null);
  assert.equal(P.MEDIA_LOADING, "mediaLoading");
  assert.equal(A.RECOVER_MEDIA, "recoverMedia");
});

for (const kind of ["video", "audio"]) {
  for (const treeAvailable of [true, false]) {
    test(`${kind} task shell with tree=${treeAvailable} reopens once at 30s and accepts media after 15min`, () => {
      const subject = timeline();
      const fields = { kind, ...(treeAvailable ? {} : { tree: null }) };
      for (const offset of [0, 1, 4999, 10000, 29999]) {
        staying(subject.at(offset, fields), false);
      }
      const reopen = subject.at(30000, fields);
      action(reopen, A.RECOVER_MEDIA);
      loading(reopen, true);
      // No browser response is simulated: the recovery request must remain spent.
      for (const offset of [30001, 60000, 120000, 300000, 599999, 600000, 900000]) {
        staying(subject.at(offset, fields), true);
      }
      const arrived = subject.at(900001, {
        ...fields, media: medium({ currentTime: 0, paused: true })
      });
      action(arrived, A.START);
      assert.equal(arrived.memory.mediaLoading, null);
      assert.equal(arrived.memory.unreadySince, null);
      assert.equal(arrived.memory.awaitingMediaEnd, true);
      assert.deepEqual(plain(arrived.memory.nodeScans), []);
      const playing = subject.at(900002, {
        ...fields, media: medium({ currentTime: 1 })
      });
      action(playing, A.WAIT);
      assert.equal(playing.memory.mediaLoading, null);
      assert.equal(playing.memory.awaitingMediaEnd, true);
    });
  }

  test(`${kind} owner survives both task and media disappearing for more than 10min`, () => {
    const subject = timeline();
    const owned = subject.at(0, { kind, media: medium() });
    action(owned, A.WAIT);
    assert.equal(owned.memory.awaitingMediaEnd, true);
    const missing = { kind, taskPoints: [] };
    // The missing-player clock starts at disappearance, not the earlier ownership.
    for (const offset of [1000, 1001, 10000, 30000, 30999]) {
      staying(subject.at(offset, missing), false, true);
    }
    const reopen = subject.at(31000, missing);
    action(reopen, A.RECOVER_MEDIA);
    loading(reopen, true, true);
    for (const offset of [31001, 61000, 301000, 600999, 601000, 901000]) {
      staying(subject.at(offset, missing), true, true);
    }
    const returned = subject.at(901001, {
      ...missing, media: medium({ currentTime: 21 })
    });
    action(returned, A.WAIT);
    assert.equal(returned.memory.awaitingMediaEnd, true);
    assert.equal(returned.memory.mediaLoading, null);
    assert.equal(returned.memory.unreadySince, null);
    assert.equal(returned.memory.endedAt, null);
    assert.deepEqual(plain(returned.memory.nodeScans), []);
  });

  test(`an invalid card layout cannot impose a stop deadline on a known ${kind} task`, () => {
    const subject = timeline();
    const fields = { kind, card: { active: 0, total: 0 } };
    staying(subject.at(0, fields), false);
    staying(subject.at(29999, fields), false);
    const reopen = subject.at(30000, fields);
    action(reopen, A.RECOVER_MEDIA);
    loading(reopen, true);
    staying(subject.at(600000, fields), true);
  });
}

test("an arrived chapter with only a task shell gets its own full 30-second loading window", () => {
  const subject = timeline();
  action(subject.at(0, {
    taskPoints: [{ id: "document", kind: "ppt", completed: false }]
  }), A.JUMP_NODE, { nodeId: "chapter-b" });
  staying(subject.at(1000, { nodeId: "chapter-b" }), false);
  staying(subject.at(30000, { nodeId: "chapter-b" }), false);
  staying(subject.at(30999, { nodeId: "chapter-b" }), false);
  const reopen = subject.at(31000, { nodeId: "chapter-b" });
  action(reopen, A.RECOVER_MEDIA);
  assert.equal(reopen.memory.nodeId, "chapter-b");
  assert.equal(reopen.memory.mediaLoading.reopenRequested, true);
  // The earlier document's real scan is retained; the loading chapter is absent.
  assert.deepEqual(plain(reopen.memory.nodeScans.map(entry => entry.nodeId)), ["chapter-a"]);
  assert.equal(reopen.memory.scanRecorded, false);
});

test("an early completed badge cannot release an owner whose media is missing", () => {
  const subject = timeline();
  action(subject.at(0, { media: medium() }), A.WAIT);
  const completed = {
    taskPoints: [{ id: "task-a", kind: "video", completed: true }]
  };
  staying(subject.at(1000, completed), false, true);
  staying(subject.at(30999, completed), false, true);
  const reopen = subject.at(31000, completed);
  action(reopen, A.RECOVER_MEDIA);
  loading(reopen, true, true);
  staying(subject.at(601000, completed), true, true);
});

for (const [label, changed] of [
  ["chapter", { nodeId: "chapter-b" }],
  ["course reusing the same chapter and task IDs", { contextKey: "course-b:class-b" }]
]) {
  test(`changing ${label} resets the old loading flag and the 30-second clock`, () => {
    const subject = timeline();
    staying(subject.at(0), false);
    action(subject.at(30000), A.RECOVER_MEDIA);
    staying(subject.at(600000, changed), false);
    staying(subject.at(629999, changed), false);
    const reopened = subject.at(630000, changed);
    action(reopened, A.RECOVER_MEDIA);
    loading(reopened, true);
    staying(subject.at(1230000, changed), true);
    if (changed.contextKey) assert.equal(reopened.memory.contextKey, changed.contextKey);
  });
}

test("entering a non-playable chapter clears loading rather than carrying a spent reopen", () => {
  const subject = timeline();
  staying(subject.at(0), false);
  action(subject.at(30000), A.RECOVER_MEDIA);
  const changed = subject.at(31000, {
    nodeId: "chapter-b", taskPoints: [{ id: "document", kind: "ppt", completed: false }]
  });
  action(changed, A.JUMP_NODE, { nodeId: "chapter-c" });
  assert.equal(changed.memory.mediaLoading, null);
  assert.equal(changed.memory.unreadySince, null);
  assert.equal(changed.memory.awaitingMediaEnd, false);
});

test("a new media element clears loading and a later disappearance starts a new episode", () => {
  const subject = timeline();
  staying(subject.at(0), false);
  action(subject.at(30000), A.RECOVER_MEDIA);
  const arrived = subject.at(31000, {
    media: medium({ key: "player-new", currentTime: 0, paused: true })
  });
  action(arrived, A.START);
  assert.equal(arrived.memory.mediaLoading, null);
  assert.equal(arrived.memory.mediaKey, "player-new");
  staying(subject.at(32000), false, true);
  staying(subject.at(61999), false, true);
  const reopen = subject.at(62000);
  action(reopen, A.RECOVER_MEDIA);
  loading(reopen, true, true);
});

const gates = [
  ["manual stop", {
    userStopped: true,
    page: { riskControlWarning: true, faceCaptureRequired: true, confirmDialogVisible: true }
  }, S.USER_STOPPED],
  ["risk warning", {
    page: { riskControlWarning: true, faceCaptureRequired: true, confirmDialogVisible: true }
  }, S.LOGIN_RISK_CONTROL],
  ["face capture", {
    page: { faceCaptureRequired: true, confirmDialogVisible: true }
  }, S.FACE_CAPTURE_COURSE],
  ["incomplete confirmation", { page: { confirmDialogVisible: true } },
    S.MEDIA_INCOMPLETE_CONFIRM]
];

for (const owned of [false, true]) {
  for (const [label, gate, reason] of gates) {
    for (const elapsed of [29999, 30000, 600000]) {
      test(`${label} wins after ${elapsed}ms of missing media with owner=${owned}`, () => {
        const subject = timeline();
        let missing = {};
        let missingAt = 0;
        if (owned) {
          action(subject.at(0, { media: medium() }), A.WAIT);
          missing = { taskPoints: [] };
          missingAt = 1000;
        }
        staying(subject.at(missingAt, missing), false, owned);
        const stopped = subject.at(missingAt + elapsed, { ...missing, ...gate });
        action(stopped, A.STOP, { reason });
        loading(stopped, false, owned);
        // A gate cannot spend the one reopen request while it blocks the decision.
        const ungatedAt = missingAt + Math.max(elapsed + 1, 30000);
        const ungated = subject.at(ungatedAt, missing);
        action(ungated, A.RECOVER_MEDIA);
        loading(ungated, true, owned);
      });
    }
  }
}

test("risk still wins after the reopen was spent and ten minutes elapsed", () => {
  const subject = timeline();
  staying(subject.at(0), false);
  action(subject.at(30000), A.RECOVER_MEDIA);
  const stopped = subject.at(600000, { page: { riskControlWarning: true } });
  action(stopped, A.STOP, { reason: S.LOGIN_RISK_CONTROL });
  loading(stopped, true);
});

test("a course change clears an old owner's loading and scan ledger even when IDs are reused", () => {
  let result = decide(observe(0, { media: medium() }));
  result = decide(observe(1000, { taskPoints: [] }), result.memory);
  result = decide(observe(31000, { taskPoints: [] }), result.memory);
  action(result, A.RECOVER_MEDIA);
  const memory = {
    ...result.memory,
    nodeScans: [{
      nodeId: "old-document", count: 1, unfinished: true, total: 1,
      visited: [1], sawUnfinished: true, checks: 1
    }]
  };
  const changed = decide(observe(601000, { contextKey: "course-b:class-b" }), memory);
  staying(changed, false);
  assert.equal(changed.memory.contextKey, "course-b:class-b");
  assert.equal(changed.memory.mediaKey, null);
  assert.equal(changed.memory.awaitingMediaEnd, false);
  assert.deepEqual(plain(changed.memory.nodeScans), []);
});

for (const card of [{ active: 0, total: 1 }, { active: 1, total: 0 }]) {
  test(`unrecognized card ${JSON.stringify(card)} without playable evidence retains its finite stop`, () => {
    const subject = timeline();
    const fields = {
      card, taskPoints: [{ id: "unknown", kind: "unknown", completed: false }]
    };
    action(subject.at(0, fields), A.OPEN_TASK_POINT, { card: null });
    const before = subject.at(29999, fields);
    assert.notEqual(before.action.kind, A.STOP);
    assert.equal(before.memory.mediaLoading, null);
    const timedOut = subject.at(30000, fields);
    action(timedOut, A.STOP, { reason: S.MEDIA_NOT_FOUND });
    assert.equal(timedOut.memory.mediaLoading, null);
    assert.deepEqual(plain(timedOut.memory.nodeScans), []);
  });
}

test("an unresolved chapter jump retains its 30-second timeout despite a visible video shell", () => {
  const subject = timeline();
  action(subject.at(0, {
    taskPoints: [{ id: "document", kind: "ppt", completed: false }]
  }), A.JUMP_NODE, { nodeId: "chapter-b" });
  const before = subject.at(29999);
  action(before, A.WAIT);
  assert.equal(before.memory.pending.kind, P.UNREADY);
  assert.equal(before.memory.mediaLoading, null);
  action(subject.at(30000), A.STOP, { reason: S.MEDIA_NOT_FOUND });
});

test("loading decisions preserve frozen observations and caller-owned nested memory", () => {
  const initial = freeze(plain(initialMemory()));
  const snapshot = freeze(observe(0));
  const first = decide(snapshot, initial);
  staying(first, false);
  assert.equal(initial.mediaLoading, null);
  const before = plain(first.memory);
  freeze(first.memory);
  const due = freeze(observe(30000));
  const reopened = decide(due, first.memory);
  action(reopened, A.RECOVER_MEDIA);
  loading(reopened, true);
  assert.deepEqual(plain(first.memory), before);
  assert.deepEqual(plain(decide(due, first.memory)), plain(reopened));
});
