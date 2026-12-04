"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// Load the real userscript without a browser: bootstrap must remain dormant.
const source = fs.readFileSync(path.join(__dirname, "..", "..", "extension", "playback.js"), "utf8");
const sandbox = vm.createContext({});
vm.runInContext(source, sandbox, { filename: "playback.js" });
const { decide, initialMemory, ACTION: A, STOP_REASON: S, PENDING: P, CONSTANTS: C } =
  sandbox.__xuexitongAutoNext;
const plain = value => JSON.parse(JSON.stringify(value));
const task = (id, kind = "unknown", completed = false) => ({ id, kind, completed });
const node = (id, unfinished = true, count = unfinished ? 1 : 0) =>
  ({ id, label: id, unfinished, count, current: false });
const tree = (nodes, currentId) => ({
  nodes: nodes.map(item => ({ ...item, current: item.id === currentId }))
});
const media = (overrides = {}) => ({
  key: "media", currentTime: 10, paused: false, ended: false, failed: false, ...overrides
});
const observe = (overrides = {}) => ({
  now: 100000,
  page: { hasNext: true },
  card: { active: 1, total: 1 },
  taskPoints: [task("document", "ppt")],
  tree: tree([node("current"), node("next")], "current"),
  media: null,
  ...overrides
});
const act = (result, kind, detail = {}) =>
  assert.deepEqual(plain(result.action), { kind, ...detail });

function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

test("forward unfinished nodes win over earlier unfinished nodes", () => {
  const result = decide(observe({
    tree: tree([node("earlier"), node("current"), node("later")], "current")
  }));
  act(result, A.JUMP_NODE, { nodeId: "later" });
  assert.equal(result.memory.nodeScans.length, 1);
  assert.equal(result.memory.nodeScans[0].nodeId, "current");
  assert.equal(result.memory.nodeScans[0].checks, 1);
});

test("at the end, wrap to an earlier unfinished node instead of declaring completion", () => {
  const result = decide(observe({
    tree: tree([node("earlier"), node("tail", false)], "tail"),
    taskPoints: [task("done", "video", true)]
  }));
  act(result, A.JUMP_NODE, { nodeId: "earlier" });
});

test("unmarked attachments and completed earlier nodes are not revisit candidates", () => {
  const result = decide(observe({
    tree: tree([node("attachment", false, null), node("done", false), node("tail")], "tail")
  }));
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
});

for (const [label, kind] of [
  ["PDF", "ppt"], ["unknown task", "unknown"], ["expired homework", "homework"]
]) {
  test(`${label} nodes are inspected without abandoning unresolved unknown tasks`, () => {
    const nodes = [node("first"), node("second"), node("tail", false)];
    let result = decide(observe({
      tree: tree(nodes, "tail"), taskPoints: [task("tail-done", "video", true)]
    }));
    act(result, A.JUMP_NODE, { nodeId: "first" });
    result = decide(observe({
      now: 105000, tree: tree(nodes, "first"), taskPoints: [task("first-task", kind)]
    }), result.memory);
    if (kind === "unknown") {
      act(result, A.WAIT);
      assert.equal(result.memory.pending.kind, P.CHAPTER_CONFIRMATION);
      assert.deepEqual(plain(result.memory.nodeScans.map(entry => entry.nodeId)), ["tail"]);
      for (let tick = 1; tick <= 20; tick++) {
        result = decide(observe({
          now: 105000 + tick * 1000, tree: tree(nodes, "first"),
          taskPoints: [task("first-task", kind)]
        }), result.memory);
        act(result, A.WAIT);
        assert.deepEqual(plain(result.memory.nodeScans.map(entry => entry.nodeId)), ["tail"]);
      }
      result = decide(observe({
        now: 130000, tree: tree(nodes.map(item =>
          item.id === "first" ? node("first", false, 0) : item), "first"),
        taskPoints: [task("first-task", kind, true)]
      }), result.memory);
      act(result, A.JUMP_NODE, { nodeId: "second" });
      return;
    }
    act(result, A.JUMP_NODE, { nodeId: "second" });
    result = decide(observe({
      now: 110000, tree: tree(nodes, "second"), taskPoints: [task("second-task", kind)]
    }), result.memory);
    act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
    assert.deepEqual(plain(result.memory.nodeScans.map(entry => [entry.nodeId, entry.checks])),
      [["tail", 1], ["first", 1], ["second", 1]]);
    for (let tick = 1; tick <= 20; tick++) {
      result = decide(observe({
        now: 110000 + tick * 1000, tree: tree(nodes, "second"),
        taskPoints: [task("second-task", kind)]
      }), result.memory);
      act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
      assert.equal(result.memory.nodeScans.length, 3);
      assert.ok(result.memory.nodeScans.every(entry => entry.checks === 1));
    }
  });
}

test("unknown unfinished tasks on scanned cards are revisited in card order before leaving", () => {
  let result = decide(observe({
    card: { active: 1, total: 2 }, taskPoints: [task("mystery", "unknown")]
  }));
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  result = decide(observe({
    now: 105000, card: { active: 2, total: 2 },
    taskPoints: [task("mystery-two", "unknown")]
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 1 });
  result = decide(observe({
    now: 110000, card: { active: 1, total: 2 },
    taskPoints: [task("mystery", "unknown", true)]
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  result = decide(observe({
    now: 115000, card: { active: 2, total: 2 },
    taskPoints: [task("mystery-two", "unknown")]
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.CHAPTER_CONFIRMATION);
  result = decide(observe({
    now: 120000, card: { active: 2, total: 2 },
    taskPoints: [task("mystery-two", "unknown", true)]
  }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "next" });
});

test("an explicit chapter quiz card stays unfinished but does not block later video chapters", () => {
  const nodes = [node("quiz-chapter", true, 1), node("later-video", true, 1)];
  let result = decide(observe({
    tree: tree(nodes, "quiz-chapter"),
    card: { active: 1, total: 2 },
    taskPoints: [task("watched-video", "video", true)]
  }));
  act(result, A.OPEN_TASK_POINT, { card: 2 });

  const quiz = task("chapter-quiz", "unknown");
  result = decide(observe({
    now: 105000,
    tree: tree(nodes, "quiz-chapter"),
    card: { active: 2, total: 2, chapterQuiz: true },
    taskPoints: [quiz]
  }), result.memory);

  act(result, A.JUMP_NODE, { nodeId: "later-video" });
  assert.equal(quiz.completed, false);
  assert.deepEqual(plain(result.memory.nonMediaTasksByCard[2]), ["chapter-quiz"]);
  assert.deepEqual(plain(result.memory.unknownTasksByCard[2]), []);
  assert.equal(result.memory.nodeScans[0].nodeId, "quiz-chapter");
  assert.equal(result.memory.nodeScans[0].unfinished, true);
  assert.equal(result.memory.nodeScans[0].sawUnfinished, true);

  const afterLaterVideo = decide(observe({
    now: 110000,
    tree: tree([nodes[0], node("later-video", false, 0)], "later-video"),
    taskPoints: [task("later-video-task", "video", true)]
  }), result.memory);
  act(afterLaterVideo, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
});

test("an unknown unfinished task blocks fallback and revisits its card before confirmation", () => {
  let result = decide(observe({
    tree: null, card: { active: 1, total: 2 },
    taskPoints: [task("mystery", "unknown")], page: { hasNext: true }
  }));
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  result = decide(observe({
    now: 105000, tree: null, card: { active: 2, total: 2 },
    taskPoints: [task("document", "ppt", true)],
    page: { hasNext: true, confirmDialogVisible: true }
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 1 });
  result = decide(observe({
    now: 110000, tree: null, card: { active: 1, total: 2 },
    taskPoints: [task("mystery", "unknown")],
    page: { hasNext: true, confirmDialogVisible: true }
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.CHAPTER_CONFIRMATION);
});

test("all cards must actually be checked before recording a node", () => {
  let result = decide(observe({ card: { active: 2, total: 3 } }));
  act(result, A.OPEN_TASK_POINT, { card: 1 });
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({ now: 105000, card: { active: 1, total: 3 } }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 3 });
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({ now: 110000, card: { active: 3, total: 3 } }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "next" });
  assert.deepEqual(plain(result.memory.nodeScans[0].visited), [2, 1, 3]);
});

test("finding video on the last card cancels the no-playable scan proof", () => {
  let result = decide(observe({ card: { active: 1, total: 2 } }));
  result = decide(observe({
    now: 105000, card: { active: 2, total: 2 },
    taskPoints: [task("new-video", "video")]
  }), result.memory);
  act(result, A.OPEN_TASK_POINT);
  assert.equal(result.memory.scan, null);
  assert.equal(result.memory.nodeScans.length, 0);
});

test("a formerly playable card is rescanned after real completion before recording", () => {
  let result = decide(observe({ card: { active: 1, total: 2 } }));
  result = decide(observe({
    now: 105000, card: { active: 2, total: 2 },
    taskPoints: [task("clip", "video")], media: media()
  }), result.memory);
  act(result, A.WAIT);
  result = decide(observe({
    now: 106000, card: { active: 2, total: 2 },
    taskPoints: [task("clip", "video", true)], media: media({ ended: true, paused: true })
  }), result.memory);
  result = decide(observe({
    now: 106000 + C.ADVANCE_DELAY_MS, card: { active: 2, total: 2 },
    taskPoints: [task("clip", "video", true)], media: media({ ended: true, paused: true })
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 1 });
  assert.equal(result.memory.nodeScans.length, 0);
});

test("an empty card has a grace period and is not prematurely recorded", () => {
  let result = decide(observe({ taskPoints: [] }));
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.EMPTY_CARD);
  assert.equal(result.memory.scan, null);
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({ now: 100000 + C.EMPTY_CARD_GRACE_MS, taskPoints: [] }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.TREE_UNFINISHED_MISMATCH);
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({
    now: 100000 + C.EMPTY_CARD_GRACE_MS + C.TREE_RECHECK_GRACE_MS, taskPoints: []
  }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "next" });
  assert.equal(result.memory.nodeScans[0].checks, 1);
});

test("unexplained unfinished media tasks keep the chapter open until the tree confirms", () => {
  let result = decide(observe({ taskPoints: [task("done", "video", true)] }));
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.CHAPTER_CONFIRMATION);
  result = decide(observe({
    now: 100000 + C.TREE_RECHECK_GRACE_MS, taskPoints: [task("done", "video", true)]
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({
    now: 100000 + C.TREE_RECHECK_GRACE_MS + 1000,
    tree: tree([node("current", false, 0), node("next")], "current"),
    taskPoints: [task("done", "video", true)]
  }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "next" });
});

test("a late video in the same card cancels the leave grace window", () => {
  const currentTree = tree([node("current", true, 2), node("next")], "current");
  let result = decide(observe({
    tree: currentTree,
    taskPoints: [task("first", "video")],
    media: media({ key: "first" }),
  }));
  act(result, A.WAIT);
  result = decide({
    ...observe({
      now: 101000,
      tree: currentTree,
      taskPoints: [task("first", "video", true)],
      media: media({ key: "first", ended: true, paused: true }),
    }),
  }, result.memory);
  act(result, A.WAIT);
  result = decide({
    ...observe({
      now: 101000 + C.ADVANCE_DELAY_MS,
      tree: currentTree,
      taskPoints: [task("first", "video", true)],
      media: media({ key: "first", ended: true, paused: true }),
    }),
  }, result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.CHAPTER_CONFIRMATION);

  result = decide({
    ...observe({
      now: 101000 + C.ADVANCE_DELAY_MS + 1000,
      tree: currentTree,
      taskPoints: [task("first", "video", true), task("late", "video")],
      media: media({ key: "late", currentTime: 0, paused: true }),
    }),
  }, result.memory);
  act(result, A.START);
  assert.equal(result.memory.treeMismatch, null);
  assert.equal(result.memory.nodeScans.length, 0);
});

test("an unexplained media count at the tail is held rather than falsely completed or skipped", () => {
  const snapshot = observe({
    tree: tree([node("only")], "only"), taskPoints: [task("done", "audio", true)]
  });
  let result = decide(snapshot);
  result = decide({ ...snapshot, now: snapshot.now + C.TREE_RECHECK_GRACE_MS }, result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.CHAPTER_CONFIRMATION);
  assert.equal(result.memory.nodeScans.length, 0);
});

for (const card of [{ active: 1, total: 0 }, { active: 0, total: 1 },
  { active: 2, total: 1 }, { active: 1, total: 1.5 }]) {
  test(`invalid card ${JSON.stringify(card)} cannot certify a completed scan`, () => {
    let result = decide(observe({ card }));
    act(result, A.OPEN_TASK_POINT, { card: null });
    assert.equal(result.memory.nodeScans.length, 0);
    result = decide(observe({ now: 100000 + C.UNREADY_TIMEOUT_MS, card }), result.memory);
    act(result, A.STOP, { reason: S.MEDIA_NOT_FOUND });
    assert.equal(result.memory.nodeScans.length, 0);
  });
}

test("changing nodes resets every local timer, scan, ended state and retry ladder", () => {
  const old = {
    ...initialMemory(), nodeId: "old", contextKey: "course:class",
    nodeScans: [{ nodeId: "old", count: 1, unfinished: true, total: 2,
      visited: [1, 2], sawUnfinished: true, checks: 1 }],
    scanRecorded: true, scan: { total: 2, visited: [1, 2], sawUnfinished: true },
    lastSample: { at: 0, currentTime: 10 }, endedAt: 0,
    unreadySince: 0, emptyCardSince: 0, treeUnreadySince: 0,
    treeMismatch: { nodeId: "old", since: 0 }, startRequestedKey: "media",
    resume: { key: "media", attempts: 3, dueAt: 0, lastTime: 10, lastAt: 0,
      progressSince: null, progressTime: null, failedSince: null, loadRecoveryRequested: false },
    mediaKey: "media", awaitingMediaEnd: true,
    lastAction: { kind: A.OPEN_TASK_POINT, at: 100000 },
    pending: { kind: P.AUTO_RESUME, dueAt: 0 },
    jumpRequested: { id: "new", at: 99999 }, advanceSignature: "keep-debounce"
  };
  const result = decide(observe({
    contextKey: "course:class", tree: tree([node("old"), node("new")], "new"),
    card: { active: 1, total: 2 }
  }), old);
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  assert.deepEqual(plain(result.memory.scan.visited), [1]);
  assert.equal(result.memory.scanRecorded, false);
  assert.equal(result.memory.nodeId, "new");
  assert.equal(result.memory.nodeScans.length, 1);
  assert.equal(result.memory.jumpRequested, null);
  for (const field of ["endedAt", "lastSample", "resume", "startRequestedKey", "treeMismatch",
    "treeUnreadySince", "mediaKey"]) assert.equal(result.memory[field], null, field);
  assert.equal(result.memory.awaitingMediaEnd, false);
  assert.equal(result.memory.unreadySince, 100000);
  assert.equal(result.memory.advanceSignature, "keep-debounce");
});

test("the first media sample on a different node cannot inherit an old stall timeout", () => {
  const result = decide(observe({
    tree: tree([node("new")], "new"), taskPoints: [task("clip", "video")], media: media()
  }), {
    ...initialMemory(), nodeId: "old", lastSample: { at: 0, currentTime: 10 },
    mediaKey: "media"
  });
  act(result, A.WAIT);
  assert.equal(result.memory.lastSample.at, 100000);
});

test("ended delay starts over on a new node, even if the media key is reused", () => {
  const result = decide(observe({
    tree: tree([node("new", false)], "new"),
    taskPoints: [task("clip", "video", true)], media: media({ ended: true, paused: true })
  }), { ...initialMemory(), nodeId: "old", endedAt: 0, mediaKey: "media" });
  act(result, A.WAIT);
  assert.equal(result.memory.endedAt, 100000);
  assert.equal(result.memory.pending.dueAt, 100000 + C.ADVANCE_DELAY_MS);
});

test("real arrival preserves navigation cooldown and all previously scanned nodes", () => {
  let result = decide(observe());
  act(result, A.JUMP_NODE, { nodeId: "next" });
  const snapshot = observe({
    now: 100001, tree: tree([node("current"), node("next"), node("later")], "next")
  });
  result = decide(snapshot, result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.ADVANCE_COOLDOWN);
  assert.equal(result.memory.jumpRequested, null);
  assert.equal(result.memory.nodeScans.length, 2);
  result = decide({ ...snapshot, now: 100000 + C.ACTION_COOLDOWN_MS }, result.memory);
  act(result, A.JUMP_NODE, { nodeId: "later" });
  assert.ok(result.memory.nodeScans.every(entry => entry.checks === 1));
});

test("an in-flight jump waits once and times out even if the tree disappears", () => {
  let result = decide(observe());
  const requested = plain(result.memory.jumpRequested);
  result = decide(observe({ now: 100001 }), result.memory);
  act(result, A.WAIT);
  assert.deepEqual(plain(result.memory.jumpRequested), requested);
  result = decide(observe({ now: 105000, tree: null }), result.memory);
  act(result, A.WAIT);
  result = decide(observe({
    now: 100000 + C.UNREADY_TIMEOUT_MS, tree: null
  }), result.memory);
  act(result, A.STOP, { reason: S.MEDIA_NOT_FOUND });
  assert.equal(result.memory.nodeScans[0].checks, 1);
});

test("count changes permit exactly one fresh full revisit and can reveal video", () => {
  const nodes = [node("earlier"), node("tail")];
  let result = decide(observe({ tree: tree(nodes, "earlier") }));
  result = decide(observe({ now: 105000, tree: tree(nodes, "tail") }), result.memory);
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
  const changed = [node("earlier", true, 2), node("tail")];
  result = decide(observe({ now: 110000, tree: tree(changed, "tail") }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "earlier" });
  result = decide(observe({
    now: 115000, tree: tree(changed, "earlier"),
    card: { active: 1, total: 2 }, taskPoints: [task("pdf", "ppt")]
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  assert.equal(result.memory.nodeScans.find(entry => entry.nodeId === "earlier").checks, 1);
  result = decide(observe({
    now: 120000, tree: tree(changed, "earlier"),
    card: { active: 2, total: 2 }, taskPoints: [task("new-video", "video")]
  }), result.memory);
  act(result, A.OPEN_TASK_POINT);
  assert.equal(result.memory.scan, null);
});

test("a count drop to zero still permits one bounded revisit for a newly visible video", () => {
  const nodes = [node("earlier"), node("tail")];
  let result = decide(observe({ tree: tree(nodes, "earlier") }));
  result = decide(observe({
    now: 105000, tree: tree(nodes, "tail")
  }), result.memory);
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
  const completed = [node("earlier", false, 0), node("tail", false, 0)];
  result = decide(observe({
    now: 110000, tree: tree(completed, "tail")
  }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "earlier" });
  result = decide(observe({
    now: 115000, tree: tree(completed, "earlier"),
    taskPoints: [task("late-video", "video")], media: null
  }), result.memory);
  act(result, A.OPEN_TASK_POINT);
  assert.equal(result.memory.nodeScans.find(entry => entry.nodeId === "earlier").checks, 1);
  assert.equal(result.memory.scan, null);
});

test("a changed current-node count also restarts card coverage from scratch", () => {
  const snapshot = observe({
    tree: tree([node("only")], "only"), card: { active: 1, total: 2 }
  });
  let result = decide(snapshot);
  result = decide({
    ...snapshot, now: 105000, card: { active: 2, total: 2 }
  }, result.memory);
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
  result = decide({
    ...snapshot, now: 110000, tree: tree([node("only", true, 2)], "only"),
    card: { active: 2, total: 2 }
  }, result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 1 });
  assert.deepEqual(plain(result.memory.scan.visited), [2]);
  assert.equal(result.memory.scanRecorded, false);
  result = decide({
    ...snapshot, now: 115000, tree: tree([node("only", true, 2)], "only")
  }, result.memory);
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
  assert.equal(result.memory.nodeScans[0].checks, C.NODE_SCAN_MAX_PASSES);
});

test("oscillating counts cannot reopen the per-node scan budget forever", () => {
  const nodes = [node("first"), node("second")];
  let result = decide(observe({ tree: tree(nodes, "first") }));
  result = decide(observe({ now: 105000, tree: tree(nodes, "second") }), result.memory);
  for (let round = 1; round <= 8; round++) {
    const changed = [node("first", true, round + 1), node("second", true, round + 1)];
    result = decide(observe({
      now: 110000 + round * 20000, tree: tree(changed, "second")
    }), result.memory);
    if (round === 1) {
      act(result, A.JUMP_NODE, { nodeId: "first" });
      result = decide(observe({
        now: 115000 + round * 20000, tree: tree(changed, "first")
      }), result.memory);
    }
    act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
    assert.ok(result.memory.nodeScans.every(entry => entry.checks === C.NODE_SCAN_MAX_PASSES));
  }
});

test("completion-state changes can reopen once even without numeric counts", () => {
  let result = decide(observe({
    tree: tree([node("earlier", false, null), node("tail")], "earlier"),
    taskPoints: [task("done", "video", true)]
  }));
  result = decide(observe({
    now: 105000, tree: tree([node("earlier", true, null), node("tail")], "tail")
  }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "earlier" });
});

test("a count change during a multi-card scan can reveal a new video on an earlier card", () => {
  let result = decide(observe({
    tree: tree([node("only")], "only"), card: { active: 1, total: 2 }
  }));
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  const changed = tree([node("only", true, 2)], "only");
  result = decide(observe({
    now: 105000, tree: changed, card: { active: 2, total: 2 }
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.nodeScans[0].count, 1, "Keep the version from the start of the scan");
  assert.equal(result.memory.nodeScans[0].checks, 1);
  result = decide(observe({
    now: 106000, tree: changed, card: { active: 2, total: 2 }
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 1 });
  assert.deepEqual(plain(result.memory.scan.visited), [2]);
  result = decide(observe({
    now: 111000, tree: changed, card: { active: 1, total: 2 },
    taskPoints: [task("revealed", "video")]
  }), result.memory);
  act(result, A.OPEN_TASK_POINT);
  assert.equal(result.memory.nodeScans[0].checks, 1, "Work does not count as a finished no-work scan");
});

test("count changes during every scan still terminate after two full no-work passes", () => {
  let result = decide(observe({
    tree: tree([node("only")], "only"), card: { active: 1, total: 2 }
  }));
  result = decide(observe({
    now: 105000, tree: tree([node("only", true, 2)], "only"), card: { active: 2, total: 2 }
  }), result.memory);
  act(result, A.WAIT);
  result = decide(observe({
    now: 110000, tree: tree([node("only", true, 3)], "only"), card: { active: 2, total: 2 }
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 1 });
  result = decide(observe({
    now: 115000, tree: tree([node("only", true, 4)], "only"), card: { active: 1, total: 2 }
  }), result.memory);
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
  assert.equal(result.memory.nodeScans[0].checks, 2);
  assert.equal(result.memory.nodeScans[0].count, 3);
});

test("contextKey changes discard both old scan entries and in-flight navigation", () => {
  let result = decide(observe({ contextKey: "course-a:class-a" }));
  act(result, A.JUMP_NODE, { nodeId: "next" });
  result = decide(observe({
    now: 100001, contextKey: "course-b:class-b",
    card: { active: 1, total: 2 }
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  assert.equal(result.memory.contextKey, "course-b:class-b");
  assert.equal(result.memory.nodeScans.length, 0);
  assert.equal(result.memory.jumpRequested, null);
  assert.equal(result.memory.nodeId, "current");
  assert.deepEqual(plain(result.memory.scan.visited), [1]);
});

test("changing nodes clears the prior node's unknown-task ledger", () => {
  const previous = {
    ...initialMemory(),
    contextKey: "course-a:class-a",
    nodeId: "old",
    nonMediaCardTotal: 1,
    nonMediaTasksByCard: { 1: ["old-document"] },
    unknownTasksByCard: { 1: ["old-unknown"] },
  };
  const result = decide(observe({
    tree: tree([node("old", false, 0), node("current", false, 0), node("next")], "current"),
    taskPoints: [task("current-video", "video")]
  }), previous);
  assert.deepEqual(plain(Object.values(result.memory.unknownTasksByCard).flat()), []);
  assert.deepEqual(plain(Object.values(result.memory.nonMediaTasksByCard).flat()), []);
});

test("the first supplied contextKey safely resets a legacy anonymous run", () => {
  let result = decide(observe());
  result = decide(observe({
    now: 100001, contextKey: "new-course", card: { active: 1, total: 2 }
  }), result.memory);
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  assert.equal(result.memory.nodeScans.length, 0);
});

test("omitting optional contextKey preserves the existing run and legacy memory works", () => {
  const legacy = plain(initialMemory());
  for (const field of ["contextKey", "nodeId", "nodeScans", "scanRecorded", "mediaKey",
    "awaitingMediaEnd"]) delete legacy[field];
  let result = decide(observe({ contextKey: "course" }), legacy);
  result = decide(observe({
    now: 105000, tree: tree([node("current"), node("next")], "next")
  }), result.memory);
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
  assert.equal(result.memory.contextKey, "course");
  assert.equal(result.memory.nodeScans.length, 2);
});

for (const [label, fields, reason] of [
  ["user stop", { userStopped: true, page: { riskControlWarning: true, faceCaptureRequired: true } },
    S.USER_STOPPED],
  ["risk control", { page: { riskControlWarning: true, faceCaptureRequired: true } },
    S.LOGIN_RISK_CONTROL],
  ["face capture", { page: { faceCaptureRequired: true } }, S.FACE_CAPTURE_COURSE]
]) {
  test(`${label} has priority over resets, playback, and pending navigation`, () => {
    const old = freeze({
      ...initialMemory(), contextKey: "old", nodeId: "old",
      jumpRequested: { id: "target", at: 0 }
    });
    const result = decide(observe({ ...fields, contextKey: "new", media: media() }), old);
    act(result, A.STOP, { reason });
    assert.equal(result.memory.contextKey, "old");
    assert.equal(result.memory.nodeId, "old");
  });
}

test("face capture stops an owned unfinished video without recording completion", () => {
  const playing = decide(observe({
    taskPoints: [task("clip", "video")], media: media()
  }));
  const result = decide(observe({
    page: { hasNext: true, faceCaptureRequired: true },
    taskPoints: [task("clip", "video", true)],
    media: media({ paused: true })
  }), playing.memory);
  act(result, A.STOP, { reason: S.FACE_CAPTURE_COURSE });
  assert.equal(result.memory.awaitingMediaEnd, true);
  assert.deepEqual(plain(result.memory.nodeScans), []);
  assert.equal(result.memory.endedAt, null);
  assert.equal(result.memory.jumpRequested, null);
});

test("playing media stays on-node after an early completed marker, until real ended and delay", () => {
  let result = decide(observe({
    taskPoints: [task("clip", "video")], media: media()
  }));
  act(result, A.WAIT);
  result = decide(observe({
    now: 101000, taskPoints: [task("clip", "video", true)], media: media({ currentTime: 11 })
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({
    now: 102000, taskPoints: [task("clip", "video", true)],
    media: media({ currentTime: 12, ended: true, paused: true })
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.ADVANCE_DELAY);
  result = decide(observe({
    now: 102000 + C.ADVANCE_DELAY_MS, taskPoints: [task("clip", "video", true)],
    media: media({ currentTime: 12, ended: true, paused: true })
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.CHAPTER_CONFIRMATION);
  result = decide(observe({
    now: 102000 + C.ADVANCE_DELAY_MS + C.TREE_RECHECK_GRACE_MS,
    taskPoints: [task("clip", "video", true)],
    media: media({ currentTime: 12, ended: true, paused: true })
  }), result.memory);
  act(result, A.WAIT);
  result = decide(observe({
    now: 102000 + C.ADVANCE_DELAY_MS + C.TREE_RECHECK_GRACE_MS + 1000,
    tree: tree([node("current", false, 0), node("next")], "current"),
    taskPoints: [task("clip", "video", true)],
    media: media({ currentTime: 12, ended: true, paused: true })
  }), result.memory);
  act(result, A.JUMP_NODE, { nodeId: "next" });
});

test("paused media cannot be abandoned merely because its task became completed", () => {
  let result = decide(observe({ taskPoints: [task("clip", "video")], media: media() }));
  result = decide(observe({
    now: 101000, taskPoints: [task("clip", "video", true)], media: media({ paused: true })
  }), result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.AUTO_RESUME);
  result = decide(observe({
    now: 101000 + C.RESUME_INTERVAL_MS,
    taskPoints: [task("clip", "video", true)], media: media({ paused: true })
  }), result.memory);
  act(result, A.AUTO_RESUME);
  assert.equal(result.memory.nodeScans.length, 0);
});

test("a first observation of already-started, completed-but-not-ended media waits on-node", () => {
  const result = decide(observe({
    taskPoints: [task("clip", "video", true)], media: media({ paused: true })
  }));
  act(result, A.WAIT);
  assert.equal(result.memory.awaitingMediaEnd, true);
  assert.equal(result.memory.pending.kind, P.AUTO_RESUME);
  assert.equal(result.memory.nodeScans.length, 0);
});

test("an ended media whose completion marker never updates has a bounded wait", () => {
  const snapshot = observe({
    taskPoints: [task("clip", "video")], media: media({ ended: true, paused: true })
  });
  let result = decide(snapshot);
  act(result, A.WAIT);
  result = decide({
    ...snapshot, now: snapshot.now + C.ADVANCE_DELAY_MS
  }, result.memory);
  act(result, A.OPEN_TASK_POINT);
  result = decide({
    ...snapshot, now: snapshot.now + C.ADVANCE_DELAY_MS + C.UNREADY_TIMEOUT_MS
  }, result.memory);
  act(result, A.STOP, { reason: S.MEDIA_NOT_FOUND });
  assert.equal(result.memory.nodeScans.length, 0);
});

test("media and task DOM disappearing keeps recovery active until the owned video returns", () => {
  let result = decide(observe({ taskPoints: [task("clip", "audio")], media: media() }));
  result = decide(observe({ now: 101000, taskPoints: [], media: null }), result.memory);
  act(result, A.OPEN_TASK_POINT);
  assert.equal(result.memory.awaitingMediaEnd, true);
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({
    now: 101000 + C.UNREADY_TIMEOUT_MS, taskPoints: [], media: null
  }), result.memory);
  act(result, A.RECOVER_MEDIA);
  assert.equal(result.memory.nodeScans.length, 0);
  result = decide(observe({
    now: 701000, taskPoints: [], media: null
  }), result.memory);
  assert.notEqual(result.action.kind, A.STOP);
  assert.equal(result.memory.awaitingMediaEnd, true);
});

test("playing media without task DOM still waits for genuine ended", () => {
  const result = decide(observe({ taskPoints: [], media: media() }));
  act(result, A.WAIT);
  assert.equal(result.memory.awaitingMediaEnd, true);
  assert.equal(result.memory.nodeScans.length, 0);
});

test("a completion confirmation never advances while owned media is still unfinished", () => {
  let result = decide(observe({ taskPoints: [task("clip", "video")], media: media() }));
  result = decide(observe({
    now: 101000, page: { confirmDialogVisible: true },
    taskPoints: [task("clip", "video", true)], media: media({ paused: true })
  }), result.memory);
  act(result, A.STOP, { reason: S.MEDIA_INCOMPLETE_CONFIRM });
});

test("new media on the same node gets fresh ended and sampling baselines", () => {
  const result = decide(observe({
    taskPoints: [task("clip", "video")], media: media({ key: "new-media" })
  }), {
    ...initialMemory(), nodeId: "current", mediaKey: "old-media", endedAt: 0,
    lastSample: { at: 0, currentTime: 10 },
    resume: { key: "old-media", attempts: 3, dueAt: 0, lastTime: 10, lastAt: 0,
      progressSince: null, progressTime: null, failedSince: null, loadRecoveryRequested: false }
  });
  act(result, A.WAIT);
  assert.equal(result.memory.lastSample.at, 100000);
  assert.equal(result.memory.endedAt, null);
  assert.equal(result.memory.resume, null);
});

test("persistent resume keeps course context and the bounded per-node scan ledger", () => {
  let result = decide(observe({
    contextKey: "course", taskPoints: [task("clip", "video")], media: media({ paused: true })
  }), {
    ...initialMemory(), contextKey: "course", nodeId: "current", mediaKey: "media",
    awaitingMediaEnd: true,
    nodeScans: [{ nodeId: "pdf", count: 1, unfinished: true, total: 1,
      visited: [1], sawUnfinished: true, checks: 1 }],
    resume: { key: "media", attempts: 25, dueAt: 100000,
      lastTime: 10, lastAt: 99000, progressSince: null, progressTime: null,
      failedSince: null, loadRecoveryRequested: false }
  });
  act(result, A.AUTO_RESUME);
  assert.equal(result.memory.contextKey, "course");
  assert.equal(result.memory.nodeId, "current");
  assert.equal(result.memory.nodeScans[0].nodeId, "pdf");
  assert.equal(result.memory.resume.attempts, 26);
  assert.equal(result.memory.awaitingMediaEnd, true);
  result = decide(observe({
    now: 160000,
    contextKey: "course", taskPoints: [task("clip", "video")], media: media({ paused: true })
  }), {
    ...result.memory,
    resume: { ...result.memory.resume, dueAt: 160000 }
  });
  act(result, A.AUTO_RESUME);
  assert.equal(result.memory.resume.attempts, 27);
  assert.equal(result.memory.nodeScans[0].nodeId, "pdf");
});

test("all-tree completion is distinct from reaching a tail with zero later tasks", () => {
  const result = decide(observe({
    tree: tree([node("first", false), node("tail", false)], "tail"),
    taskPoints: [task("done", "video", true)]
  }));
  act(result, A.STOP, { reason: S.COURSE_COMPLETED });
});

test("a positive tree count remains unfinished even with a missing unfinished flag", () => {
  const result = decide(observe({
    tree: tree([node("earlier", false, 1), node("tail", false)], "tail"),
    taskPoints: [task("done", "video", true)]
  }));
  act(result, A.JUMP_NODE, { nodeId: "earlier" });
});

test("a zero count does not erase a still-present unfinished marker", () => {
  const result = decide(observe({
    tree: tree([node("only", true, 0)], "only")
  }));
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
});

test("visible incomplete non-video tasks outweigh all-zero tree counts", () => {
  const result = decide(observe({
    tree: tree([node("only", false)], "only"), taskPoints: [task("pdf", "ppt")]
  }));
  act(result, A.STOP, { reason: S.SCAN_FINISHED_WITH_UNFINISHED });
});

for (const [tasks, reason] of [
  [[task("pdf", "ppt")], S.SCAN_FINISHED_WITH_UNFINISHED],
  [[task("done", "video", true)], S.SCAN_FINISHED_UNVERIFIED]
]) {
  test(`without a usable tree, a tail reports ${reason} rather than global completion`, () => {
    let result = decide(observe({ tree: null, page: { hasNext: false }, taskPoints: tasks }));
    act(result, A.WAIT);
    assert.equal(result.memory.pending.kind, P.TREE_NOT_READY);
    result = decide(observe({
      now: 100000 + C.TREE_READY_GRACE_MS,
      tree: null, page: { hasNext: false }, taskPoints: tasks
    }), result.memory);
    act(result, A.STOP, { reason });
  });
}

test("unusable-tree fallback still advances with repeat protection", () => {
  const snapshot = observe({ tree: { nodes: [node("unrecognized")] } });
  let result = decide(snapshot);
  result = decide({ ...snapshot, now: 100000 + C.TREE_READY_GRACE_MS }, result.memory);
  act(result, A.ADVANCE);
  result = decide({
    ...snapshot, now: 100001 + C.TREE_READY_GRACE_MS
  }, result.memory);
  act(result, A.WAIT);
  assert.equal(result.memory.pending.kind, P.ADVANCE_COOLDOWN);
});

test("a fallback next button that never navigates cannot loop on a non-video node", () => {
  const snapshot = observe({ tree: null });
  let result = decide(snapshot);
  const firstAdvance = snapshot.now + C.TREE_READY_GRACE_MS;
  result = decide({ ...snapshot, now: firstAdvance }, result.memory);
  act(result, A.ADVANCE);
  for (let attempt = 1; attempt <= 3; attempt++) {
    result = decide({
      ...snapshot, now: firstAdvance + attempt * C.ADVANCE_REPEAT_GUARD_MS
    }, result.memory);
    act(result, A.ADVANCE);
    assert.equal(result.memory.advanceRequested.at, firstAdvance);
  }
  result = decide({
    ...snapshot, now: firstAdvance + C.UNREADY_TIMEOUT_MS
  }, result.memory);
  act(result, A.STOP, { reason: S.MEDIA_NOT_FOUND });
});

test("fallback task signature changes reset node-local scan and media memory", () => {
  const result = decide(observe({
    tree: null, card: { active: 1, total: 2 }, taskPoints: [task("new", "unknown")]
  }), {
    ...initialMemory(), nodeId: "old", mediaKey: "media", awaitingMediaEnd: true,
    endedAt: 0, lastSample: { at: 0, currentTime: 10 },
    scan: { total: 2, visited: [1, 2], sawUnfinished: true },
    advanceSignature: "old0", lastAction: { kind: A.ADVANCE, at: 99999 }
  });
  act(result, A.OPEN_TASK_POINT, { card: 2 });
  assert.equal(result.memory.awaitingMediaEnd, false);
  assert.equal(result.memory.endedAt, null);
  assert.deepEqual(plain(result.memory.scan.visited), [1]);
});

test("fallback confirmation permits only a completed scan of non-playable tasks", () => {
  const result = decide(observe({ tree: null, page: { confirmDialogVisible: true } }));
  act(result, A.CONFIRM_ADVANCE);
  const incomplete = decide(observe({
    tree: null, page: { confirmDialogVisible: true }, card: { active: 1, total: 2 }
  }));
  act(incomplete, A.STOP, { reason: S.MEDIA_INCOMPLETE_CONFIRM });
});

test("a nonresponsive fallback confirmation also has a finite retry window", () => {
  const snapshot = observe({ tree: null, page: { confirmDialogVisible: true } });
  let result = decide(snapshot);
  act(result, A.CONFIRM_ADVANCE);
  result = decide({
    ...snapshot, now: snapshot.now + C.UNREADY_TIMEOUT_MS
  }, result.memory);
  act(result, A.STOP, { reason: S.MEDIA_NOT_FOUND });
});

test("decisions do not mutate observations or caller-owned memory", () => {
  const snapshot = freeze(observe({ card: { active: 1, total: 2 } }));
  const memory = freeze(plain(initialMemory()));
  const first = decide(snapshot, memory);
  const before = plain(first.memory);
  freeze(first.memory);
  decide(freeze(observe({ now: 105000, card: { active: 2, total: 2 } })), first.memory);
  assert.deepEqual(plain(first.memory), before);
  assert.deepEqual(plain(decide(snapshot, memory)), plain(first));
});

test("the exported stop reasons stay unique and expose integration enums", () => {
  const values = Object.values(S);
  assert.equal(new Set(values).size, values.length);
  assert.equal(S.SCAN_FINISHED_WITH_UNFINISHED, "scanFinishedWithUnfinished");
  assert.equal(S.SCAN_FINISHED_UNVERIFIED, "scanFinishedUnverified");
  assert.equal(C.NODE_SCAN_MAX_PASSES, 2);
});

test("mixed chapter traversal finishes earlier video and audio without repeating non-video nodes", () => {
  const definitions = [
    { id: "pdf-first", cards: [[task("pdf-a", "ppt")], [task("pdf-b", "ppt")]] },
    { id: "missed-video", cards: [[task("extra-pdf", "ppt")], [task("video", "video")]] },
    { id: "other-tasks", cards: [[task("document", "ppt")], [task("expired", "homework")]] },
    { id: "initial", cards: [[task("done", "video", true)]] },
    { id: "forward-audio", cards: [[task("audio", "audio")]] },
    { id: "tail-pdf", cards: [[task("tail-document", "ppt")]] }
  ];
  let index = 3;
  let active = 1;
  let currentMedia = null;
  let memory = initialMemory();
  const jumps = [];
  const completed = [];
  let stopped = false;
  for (let tick = 0; tick < 600; tick++) {
    const current = definitions[index];
    const points = current.cards[active - 1];
    const nodes = definitions.map(item => {
      const count = item.cards.flat().filter(point => !point.completed).length;
      return node(item.id, count > 0, count);
    });
    const result = decide(observe({
      now: 100000 + tick * 1000, contextKey: "mixed-course:class",
      tree: tree(nodes, current.id), card: { active, total: current.cards.length },
      taskPoints: points, media: currentMedia
    }), memory);
    memory = result.memory;
    switch (result.action.kind) {
      case A.STOP:
        assert.equal(result.action.reason, S.SCAN_FINISHED_WITH_UNFINISHED);
        stopped = true;
        break;
      case A.JUMP_NODE:
        assert.ok(!currentMedia || currentMedia.ended, "Never leave before actual ended");
        jumps.push(result.action.nodeId);
        index = definitions.findIndex(item => item.id === result.action.nodeId);
        active = 1;
        currentMedia = null;
        break;
      case A.OPEN_TASK_POINT:
        if (result.action.card !== undefined && result.action.card !== null) {
          assert.ok(!currentMedia || currentMedia.ended, "Never change cards before ended");
          active = result.action.card;
          currentMedia = null;
        } else {
          const point = points.find(item => !item.completed &&
            (item.kind === "video" || item.kind === "audio"));
          assert.ok(point, "The simulator only opens an actual playable task");
          currentMedia = media({ key: point.id, currentTime: 0, paused: true });
        }
        break;
      case A.START:
      case A.AUTO_RESUME:
        assert.ok(currentMedia);
        currentMedia = { ...currentMedia, paused: false };
        break;
      case A.WAIT:
        if (currentMedia && !currentMedia.paused && !currentMedia.ended) {
          currentMedia = { ...currentMedia, currentTime: currentMedia.currentTime + 1 };
          if (currentMedia.currentTime === 3) {
            currentMedia = { ...currentMedia, paused: true, ended: true };
            const point = points.find(item => item.id === currentMedia.key);
            point.completed = true; // Simulated platform state after genuine fixture playback.
            completed.push(point.id);
          }
        }
        break;
      default:
        assert.fail(`Unexpected action ${result.action.kind}`);
    }
    if (stopped) break;
  }
  assert.equal(stopped, true, "The traversal must terminate within its bounded tick budget");
  assert.equal(jumps[0], "forward-audio");
  assert.deepEqual(completed, ["audio", "video"]);
  assert.deepEqual(jumps, ["forward-audio", "tail-pdf", "pdf-first", "missed-video", "other-tasks"]);
  for (const id of ["pdf-first", "other-tasks", "tail-pdf"]) {
    assert.equal(jumps.filter(target => target === id).length, 1, id);
    const entry = memory.nodeScans.find(item => item.nodeId === id);
    assert.equal(entry.checks, 1, id);
    assert.equal(entry.visited.length, entry.total, id);
  }
});
