"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const code = fs.readFileSync(path.join(__dirname, "../../extension/playback_control.js"), "utf8");

function fixture(records = new Map()) {
  const context = vm.createContext({ URL });
  vm.runInContext(code, context);
  let url = "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456&chapterId=1&token=PRIVATE";
  const storage = {
    getItem: key => records.get(key),
    setItem: (key, value) => records.set(key, value)
  };
  return {
    api: context.__afkPlaybackControl,
    create: () => context.__afkPlaybackControl.create({ storage, getUrl: () => url }),
    navigate(value) { url = value; },
    records
  };
}

test("manual stop survives a new driver, reload and chapter changes", () => {
  const f = fixture();
  f.create().stop("userStopped");
  assert.equal(f.create().reason(), "userStopped");
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseId=123&classId=456&chapterId=2");
  assert.equal(f.create().reason(), "userStopped");
  f.create().resume();
  assert.equal(f.create().reason(), null);
});

test("risk and face stops require an explicit resume after reload", () => {
  for (const reason of ["loginRiskControl", "faceCaptureCourse"]) {
    const f = fixture();
    f.create().stop(reason);
    assert.equal(f.create().reason(), reason);
    f.create().resume();
    assert.equal(f.create().reason(), null);
  }
});

test("stops are isolated by course, class and host", () => {
  const f = fixture();
  const controller = f.create();
  controller.stop("userStopped");
  for (const url of [
    "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=124&clazzid=456",
    "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=457",
    "https://mooc2.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456"
  ]) {
    f.navigate(url);
    assert.equal(controller.reason(), null);
  }
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456");
  assert.equal(controller.reason(), "userStopped");
});

test("storage contains only course identity and allowed stop reasons", () => {
  const f = fixture();
  f.create().stop("userStopped");
  const value = [...f.records.values()].join("");
  assert.ok(!value.includes("PRIVATE"));
  assert.ok(!value.includes("chapter"));
  assert.ok(!value.includes("https:"));
  f.create().stop("mediaLoadFailed");
  assert.equal(f.create().reason(), "userStopped");
});

test("malformed storage and unknown reasons do not stop playback", () => {
  const f = fixture(new Map([["afk-playback-stops-v1", "{not-json"]]));
  assert.equal(f.create().reason(), null);
  f.records.set("afk-playback-stops-v1", JSON.stringify({
    "mooc1.chaoxing.com/123/456": "unknown"
  }));
  assert.equal(f.create().reason(), null);
});

test("unavailable storage keeps stop and resume in memory", () => {
  const f = fixture();
  const controller = f.api.create({
    storage: {
      getItem() { throw new Error("Unavailable"); },
      setItem() { throw new Error("Unavailable"); }
    },
    getUrl: () => "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=1&clazzid=2"
  });
  controller.stop("userStopped");
  assert.equal(controller.reason(), "userStopped");
  controller.resume();
  assert.equal(controller.reason(), null);
});

test("missing IDs, unsupported origins and invalid identity do not persist", () => {
  const f = fixture();
  for (const url of [
    "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123",
    "https://mooc1.chaoxing.com.evil.test/?courseid=123&clazzid=456",
    "http://mooc1.chaoxing.com/?courseid=123&clazzid=456",
    "https://mooc1.chaoxing.com/?courseid=PRIVATE&clazzid=456",
    "not a URL"
  ]) {
    f.navigate(url);
    const control = f.create();
    control.stop("userStopped");
    assert.equal(control.reason(), null);
  }
  assert.equal(f.records.size, 0);
});

test("media recovery permits exactly one reload per course chapter across drivers", () => {
  const f = fixture();
  assert.equal(f.create().reserveMediaReload(), true);
  assert.equal(f.create().reserveMediaReload(), false);
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456&chapterId=2");
  assert.equal(f.create().reserveMediaReload(), true);
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456&chapterId=1");
  assert.equal(f.create().reserveMediaReload(), false);
  assert.ok(![...f.records.values()].join("").includes("PRIVATE"));
});

test("recovery requires readable durable storage and chapter identity", () => {
  const f = fixture();
  for (const storage of [
    undefined,
    { getItem() { throw new Error(); }, setItem() {} },
    { getItem() { return "{}"; }, setItem() {} }
  ]) {
    const controller = f.api.create({
      storage,
      getUrl: () => "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=1&clazzid=2&chapterId=3"
    });
    assert.equal(controller.reserveMediaReload(), false);
  }
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456");
  assert.equal(f.create().reserveMediaReload(), false);
});

test("confirmed chapter identity overrides a stale chapter URL", () => {
  const f = fixture();
  assert.equal(f.create().reserveMediaReload("2"), true);
  assert.equal(f.create().reserveMediaReload("2"), false);
  assert.equal(f.create().reserveMediaReload("1"), true);
});

const scanKey = "afk-playback-scans-v1:mooc1.chaoxing.com/123/456";
const scanEntry = (changes = {}) => ({
  nodeId: "1", count: 1, unfinished: true, total: 2,
  visited: [2, 1], sawUnfinished: true, checks: 1, ...changes
});
const plain = value => JSON.parse(JSON.stringify(value));

test("complete scan evidence survives reload without navigation or media memory", () => {
  const f = fixture();
  assert.equal(f.create().saveScans([{
    ...scanEntry(), jumpRequested: { id: "2", at: 1 },
    mediaKey: "old-player", awaitingMediaEnd: true
  }]), true);
  const restored = f.create().loadScans();
  assert.deepEqual(plain(restored), [scanEntry()]);
  restored[0].visited.pop();
  assert.deepEqual(plain(f.create().loadScans()), [scanEntry()]);
  const stored = f.records.get(scanKey);
  for (const privateValue of ["PRIVATE", "token", "jumpRequested", "mediaKey", "old-player"]) {
    assert.ok(!stored.includes(privateValue));
  }
});

test("scan evidence is isolated by host course and class but survives chapter changes", () => {
  const f = fixture();
  const control = f.create();
  control.saveScans([scanEntry()]);
  for (const url of [
    "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=124&clazzid=456",
    "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=457",
    "https://mooc2.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456"
  ]) {
    f.navigate(url);
    assert.deepEqual(plain(control.loadScans()), []);
    control.saveScans([scanEntry({ nodeId: "2" })]);
  }
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseId=123&classId=456&chapterId=2");
  assert.deepEqual(plain(control.loadScans()), [scanEntry()]);
});

test("scan storage ignores malformed oversized and incompatible documents", () => {
  const f = fixture();
  for (const raw of [
    "{", "null", "[]", JSON.stringify({ version: 2, nodes: [scanEntry()] }),
    JSON.stringify({ version: 1, nodes: {} }), " ".repeat(262145),
    JSON.stringify({ version: 1, nodes: Array.from({ length: 1025 },
      (_, index) => scanEntry({ nodeId: String(index + 1) })) })
  ]) {
    f.records.set(scanKey, raw);
    assert.deepEqual(plain(f.create().loadScans()), []);
  }
});

test("only bounded full card coverage with valid revisions can be restored", () => {
  const f = fixture();
  for (const invalid of [
    { nodeId: "bad" }, { count: -1 }, { count: 1.5 }, { count: 1000001 },
    { unfinished: "true" }, { unfinished: false }, { total: 0 }, { total: 257 },
    { visited: [1] }, { visited: [1, 1] }, { visited: [0, 1] },
    { visited: [1, 3] }, { sawUnfinished: 1 }, { checks: 0 }, { checks: 3 }
  ]) {
    f.records.set(scanKey, JSON.stringify({ version: 1, nodes: [scanEntry(invalid)] }));
    assert.deepEqual(plain(f.create().loadScans()), [], JSON.stringify(invalid));
  }
  f.records.set(scanKey, JSON.stringify({ version: 1, nodes: [scanEntry(), scanEntry()] }));
  assert.deepEqual(plain(f.create().loadScans()), []);
  assert.equal(f.create().saveScans([scanEntry({ count: null, checks: 2 })]), true);
  assert.deepEqual(plain(f.create().loadScans()), [scanEntry({ count: null, checks: 2 })]);
});

test("invalid writes and unavailable scan storage do not replace valid evidence", () => {
  const f = fixture();
  const control = f.create();
  control.saveScans([scanEntry()]);
  assert.equal(control.saveScans([scanEntry({ visited: [] })]), false);
  assert.deepEqual(plain(control.loadScans()), [scanEntry()]);
  const blocked = f.api.create({
    storage: { getItem() { throw new Error(); }, setItem() { throw new Error(); } },
    getUrl: () => "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123&clazzid=456"
  });
  assert.deepEqual(plain(blocked.loadScans()), []);
  assert.equal(blocked.saveScans([scanEntry()]), false);
  f.navigate("https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=123");
  assert.deepEqual(plain(control.loadScans()), []);
  assert.equal(control.saveScans([scanEntry()]), false);
});

test("oversized serialized scan proofs are not written over a valid ledger", () => {
  const f = fixture();
  const control = f.create();
  control.saveScans([scanEntry()]);
  const visited = Array.from({ length: 256 }, (_, index) => index + 1);
  const entries = Array.from({ length: 1024 }, (_, index) =>
    scanEntry({ nodeId: String(index + 1), total: 256, visited }));
  assert.equal(control.saveScans(entries), false);
  assert.deepEqual(plain(control.loadScans()), [scanEntry()]);
});
