"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(
  path.join(__dirname, "..", "..", "extension", "course_navigation_background.js"), "utf8");
const KEY = "afk-course-navigation-v1";
const EXCLUDED = "afk-excluded-course-ids";
const EXTENSION = "navigation-fixture";
const FALLBACK = "https://i.mooc.chaoxing.com/space/index";
const PORTAL = FALLBACK + "?t=synthetic-platform-parameter";
const LIST = "https://mooc2-ans.chaoxing.com/visit/interaction?s=fixture";
const STUDY = "https://mooc1.chaoxing.com/mycourse/studentstudy";
const WRAPPER = "https://mooc1.chaoxing.com/visit/stucoursemiddle";
const CATALOG_TOP = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu" +
  "?courseid=102&clazzid=202&cpi=fixture&enc=fixture";
const SIGNED_CHAPTER = STUDY +
  "?chapterId=303&courseId=102&clazzid=202&cpi=fixture&enc=fixture%2bsign%2fvalue%3d" +
  "&mooc2=1&hidetype=0&fanyaVersion=0";
const transfer = (refer = SIGNED_CHAPTER) =>
  "https://mooc1.chaoxing.com/mycourse/transfer?moocId=102&clazzid=202" +
  `&linkTime=1800000000000&ut=s&refer=${encodeURIComponent(refer)}`;
const NOW = 1800000000000;
const FACE_RETRY_TTL = 12 * 60 * 60 * 1000;
const clone = value => JSON.parse(JSON.stringify(value));
const study = id => `${STUDY}?courseid=${id}&clazzid=202&chapterId=303`;
const wrapper = id => `${WRAPPER}?courseid=${id}&clazzid=202&cpi=fixture&ismooc2=1&v=1`;

function frame(frameId, parentFrameId, url, documentId = `doc-${frameId}`) {
  return { frameId, parentFrameId, url, documentId, errorOccurred: false };
}

function portalFrames() {
  return [
    frame(0, -1, PORTAL, "portal-top"),
    { ...frame(1, 0, LIST, "portal-list"), parentDocumentId: "portal-top" }
  ];
}

function state(overrides = {}) {
  return {
    version: 1,
    skippedCourseIds: ["101"],
    pending: {
      startedAt: NOW, fromCourseId: "101", attemptedCourseIds: ["101"],
      selectedCourseId: null, ownerTabId: 7, phase: "selecting"
    },
    portalUrl: PORTAL,
    deferredCourses: [],
    terminalReceipts: [],
    faceReceipts: [],
    faceRetryAttempts: [],
    openReceipt: null,
    faceExclusionsMigrated: true,
    ...overrides
  };
}

function chapterFrames() {
  return [
    frame(0, -1, CATALOG_TOP, "catalog-top"),
    { ...frame(1, 0, CATALOG_TOP.replace("/mycourse/stu?", "/mycourse/studentcourse?"),
      "catalog-child"), parentDocumentId: "catalog-top" }
  ];
}

function openingState() {
  const value = state();
  Object.assign(value.pending, {
    selectedCourseId: "102", attemptedCourseIds: ["101", "102"], phase: "opening"
  });
  return value;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function harness(t, options = {}) {
  const tabs = new Map(Object.entries(options.tabs || {
    7: [frame(0, -1, study("101"))]
  }).map(([id, frames]) => [Number(id), clone(frames)]));
  const storage = clone(options.storage || {});
  const updates = [];
  const writes = [];
  const calls = [];
  const gateRequests = [];
  const contentGateRequests = [];
  const navigationListeners = new Map(["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated",
    "onReferenceFragmentUpdated", "onErrorOccurred"].map(name => [name, new Set()]));
  const storageListeners = new Set();
  const publishFrameChanges = before => {
    const oldTabs = new Map(before);
    for (const tabId of new Set([...oldTabs.keys(), ...tabs.keys()])) {
      const oldFrames = new Map((oldTabs.get(tabId) || []).map(item => [item.frameId, item]));
      for (const active of tabs.get(tabId) || []) {
        const old = oldFrames.get(active.frameId);
        const event = !old || old.documentId !== active.documentId ||
          old.parentDocumentId !== active.parentDocumentId ? "onCommitted" :
          old.url !== active.url ? "onHistoryStateUpdated" : null;
        if (event) for (const listener of navigationListeners.get(event)) listener({ tabId, ...active });
        oldFrames.delete(active.frameId);
      }
      for (const old of oldFrames.values()) {
        for (const listener of navigationListeners.get("onErrorOccurred")) listener({ tabId, ...old });
      }
    }
  };
  const timers = new Set();
  const deadlines = new Map();
  const replies = [];
  const controls = { ...options };
  let now = options.now ?? NOW;
  let listener;
  let gets = 0;
  let sets = 0;
  let lookups = 0;
  let activeWrites = 0;
  let maxWrites = 0;
  const schedule = (callback, delay) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      deadlines.delete(timer);
      callback();
    }, delay);
    timers.add(timer);
    deadlines.set(timer, { callback, delay });
    return timer;
  };
  const cancel = timer => {
    timers.delete(timer);
    deadlines.delete(timer);
    clearTimeout(timer);
  };
  const chrome = {
    runtime: {
      id: EXTENSION,
      onMessage: {
        addListener(callback) {
          assert.equal(listener, undefined, "Only one listener may be registered");
          listener = callback;
        }
      }
    },
    webNavigation: {
      ...Object.fromEntries([...navigationListeners].map(([name, listeners]) => [name, {
        addListener(listener) { listeners.add(listener); },
        removeListener(listener) { listeners.delete(listener); }
      }])),
      getAllFrames({ tabId }, callback) {
        lookups += 1;
        calls.push("frames");
        const beforeFrames = clone([...tabs]);
        if (controls.lookupHook) controls.lookupHook({ tabId, lookups, tabs });
        publishFrameChanges(beforeFrames);
        if (controls.lookupThrows) throw new Error("Synthetic browser failure");
        if (controls.lookupError) {
          chrome.runtime.lastError = { message: "Synthetic browser failure" };
          try { callback(null); } finally { delete chrome.runtime.lastError; }
        } else {
          callback(clone(tabs.get(tabId) || []));
        }
      }
    },
    storage: {
      onChanged: {
        addListener(listener) { storageListeners.add(listener); },
        removeListener(listener) { storageListeners.delete(listener); }
      },
      local: {
        async get(keys) {
          gets += 1;
          calls.push("get");
          assert.deepEqual(Array.from(keys), [KEY, EXCLUDED]);
          const beforeFrames = clone([...tabs]);
          if (controls.getHook) await controls.getHook({ gets, tabs, storage });
          publishFrameChanges(beforeFrames);
          if (controls.getFails) throw new Error("Synthetic read failure");
          return clone(storage);
        },
        async set(value) {
          sets += 1;
          activeWrites += 1;
          maxWrites = Math.max(maxWrites, activeWrites);
          calls.push("set-start");
          try {
            assert.ok(Object.hasOwn(value, KEY), "Every write persists navigation state");
            assert.ok(Object.keys(value).every(key => [KEY, EXCLUDED].includes(key)));
            const beforeFrames = clone([...tabs]);
            if (controls.setHook) await controls.setHook({ sets, tabs, storage, value });
            publishFrameChanges(beforeFrames);
            if (controls.setFails) throw new Error("Synthetic write failure");
            const changes = Object.fromEntries(Object.entries(value)
              .filter(([key, next]) => JSON.stringify(storage[key]) !== JSON.stringify(next))
              .map(([key, next]) => [key, { oldValue: clone(storage[key] ?? null), newValue: clone(next) }]));
            Object.assign(storage, clone(value));
            if (Object.keys(changes).length) {
              for (const listener of storageListeners) listener(clone(changes), "local");
            }
            writes.push(clone(value));
            calls.push("set-done");
          } finally {
            activeWrites -= 1;
          }
        }
      }
    },
    tabs: {
      sendMessage(tabId, message, target) {
        if (message.type === "courseContentGate") {
          assert.deepEqual(clone(message), { type: "courseContentGate" });
          assert.deepEqual(clone(target), { frameId: target.frameId, documentId: target.documentId });
          assert.ok(Number.isInteger(target.frameId) && target.frameId >= 0);
          assert.equal(typeof target.documentId, "string");
          assert.ok(target.documentId);
          const request = { tabId, message: clone(message), target: clone(target) };
          contentGateRequests.push(request);
          calls.push("content-gate-start");
          if (controls.contentGateThrows) throw new Error("Synthetic content messaging failure");
          const result = controls.contentGateHook ? controls.contentGateHook({
            ...request, count: contentGateRequests.length, tabs, storage
          }) : undefined;
          return Promise.resolve(result).then(reply => {
            calls.push("content-gate-result");
            return reply;
          });
        }
        assert.deepEqual(clone(message), { type: "courseNavigationGate" });
        assert.deepEqual(clone(target), { frameId: 0 }, "Only the actual top may authorize a tab");
        const request = { tabId, message: clone(message), target: clone(target) };
        gateRequests.push(request);
        calls.push("gate-start");
        if (controls.gateThrows) throw new Error("Synthetic top messaging failure");
        const result = controls.gateHook ?
          controls.gateHook({ ...request, count: gateRequests.length, tabs, storage }) :
          { allowed: true, page: tabs.get(tabId)?.find(item => item.frameId === 0)?.url };
        return Promise.resolve(result).then(reply => {
          calls.push("gate-result");
          return reply;
        });
      },
      async update(tabId, value) {
        calls.push("update");
        if (controls.updateFails) throw new Error("Synthetic navigation failure");
        updates.push({ tabId, ...clone(value) });
        if (controls.updateHook) await controls.updateHook({ tabId, value, tabs, storage });
      }
    }
  };
  if (controls.missingGate) delete chrome.tabs.sendMessage;
  class Clock extends Date {
    static now() {
      return controls.clockHook ? controls.clockHook({ now, calls, gets, sets, lookups }) : now;
    }
  }
  const context = vm.createContext({
    chrome, URL, Date: Clock, setTimeout: schedule, clearTimeout: cancel
  });
  vm.runInContext(SOURCE, context, { filename: "course_navigation_background.js" });
  assert.equal(typeof listener, "function");
  const h = {
    tabs, storage, updates, writes, calls, controls, gateRequests, contentGateRequests,
    emitNavigation(name, details) {
      for (const listener of navigationListeners.get(name)) listener(details);
    },
    get maxWrites() { return maxWrites; },
    get gets() { return gets; },
    get lookups() { return lookups; },
    expireWorkerTimeout() {
      const pending = [...deadlines].filter(([, item]) => item.delay < 4000);
      assert.equal(pending.length, 1, "Exactly one bounded worker timeout must be pending");
      const [timer, { callback, delay }] = pending[0];
      assert.ok(delay > 0 && delay <= 2000, "Top gate waits must be bounded");
      cancel(timer);
      callback();
    },
    advance(ms) { now += ms; },
    setFrames(tabId, frames) { tabs.set(tabId, clone(frames)); },
    sender(tabId = 7, frameId = 0, overrides = {}) {
      const frames = tabs.get(tabId);
      const current = frames.find(item => item.frameId === frameId);
      const top = frames.find(item => item.frameId === 0);
      return {
        id: EXTENSION, tab: { id: tabId, url: top.url }, frameId,
        url: current.url, documentId: current.documentId, ...overrides
      };
    },
    invoke(message, sender, respond) {
      return listener(message, sender, respond);
    },
    send(action, fields = {}, sender = h.sender()) {
      return new Promise((resolve, reject) => {
        const record = { count: 0 };
        replies.push(record);
        const timer = schedule(() => reject(new Error("Worker did not respond")), 4000);
        const keepAlive = listener(
          { type: "courseNavigation", action, ...clone(fields) }, clone(sender), reply => {
            record.count += 1;
            cancel(timer);
            resolve(clone(reply));
          });
        assert.equal(keepAlive, true);
      });
    }
  };
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    for (const record of replies) assert.equal(record.count, 1, "Exactly one response per message");
    for (const listeners of navigationListeners.values()) {
      assert.equal(listeners.size, 0, "Every operation disposes its navigation guard");
    }
  });
  return h;
}

function confirmedNoContent({ tabId, target, tabs }, reason = "noChapters") {
  return {
    allowed: true, page: tabs.get(tabId).find(item => item.frameId === target.frameId).url,
    courseId: "102", confirmedEmpty: true, emptyReason: reason
  };
}

function noContentHarness(t, options = {}) {
  return harness(t, {
    tabs: { 7: chapterFrames() },
    storage: { [KEY]: { ...openingState(), openReceipt: null }, [EXCLUDED]: ["101", "888"] },
    contentGateHook: confirmedNoContent,
    gateHook({ tabId, tabs }) {
      return { allowed: true, page: tabs.get(tabId)[0].url, contentPresent: false, homeworkPending: false };
    },
    ...options
  });
}

test("the shard ignores unrelated messages without responding or touching storage", t => {
  const h = harness(t);
  for (const message of [null, {}, { type: "health" }, { type: "solve" },
    { type: "poll" }, { type: "courseNavigationGate" }]) {
    let responses = 0;
    assert.equal(h.invoke(message, h.sender(), () => { responses += 1; }), false);
    assert.equal(responses, 0);
  }
  assert.equal(h.gets, 0);
  assert.equal(h.lookups, 0);
});

test("registration certifies the portal ancestor and retains its full URL privately", async t => {
  const h = harness(t, { tabs: { 7: portalFrames() } });
  const reply = await h.send("portal", { url: "https://outside.invalid/" }, h.sender(7, 1));
  assert.equal(reply.status, "ok");
  assert.equal(reply.portalUrl, PORTAL);
  assert.equal(h.storage[KEY].portalUrl, PORTAL);
  assert.equal(Object.hasOwn(reply, "faceReceipts"), false);
  assert.equal(Object.hasOwn(reply, "version"), false);
  assert.equal(h.updates.length, 0);
});

test("portal selection ownership comes from the certified tab and ignores supplied ownership", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames(), 8: portalFrames() },
    storage: { [KEY]: state(), [EXCLUDED]: ["101"] }
  });
  assert.equal((await h.send("portal", { ownerTabId: 8, selectionOwned: false },
    h.sender(7, 1))).selectionOwned, true);
  assert.equal((await h.send("portal", { ownerTabId: 8, selectionOwned: true },
    h.sender(8, 1))).selectionOwned, false);
  assert.equal(h.storage[KEY].pending.ownerTabId, 7);
});

test("the confirmed and legacy portal routes may register", async t => {
  for (const url of [PORTAL, "https://i.chaoxing.com/base",
    "https://mooc1.chaoxing.com/visit/courses?fixture=1"]) {
    await t.test(new URL(url).pathname, async st => {
      const h = harness(st, { tabs: { 7: [frame(0, -1, url)] } });
      assert.equal((await h.send("portal")).status, "ok");
      assert.equal(h.storage[KEY].portalUrl, url);
    });
  }
});

test("face ignores supplied IDs and URLs and durably defers before navigation without shared exclusion", async t => {
  const h = harness(t, {
    tabs: { 7: [frame(0, -1, study("000101"))] },
    storage: { [EXCLUDED]: ["99"] }
  });
  const reply = await h.send("face", {
    courseId: "999", courseID: "998", url: "https://outside.invalid/",
    portalUrl: "https://outside.invalid/", ownerTabId: 88
  });
  assert.equal(reply.status, "ok");
  assert.deepEqual(reply.skippedCourseIds, ["101"]);
  assert.deepEqual(h.storage[EXCLUDED], ["99"]);
  assert.deepEqual(reply.pending, {
    ownerTabId: 7, fromCourseId: "101", startedAt: NOW, attemptedCourseIds: ["101"],
    selectedCourseId: null, phase: "selecting"
  });
  assert.deepEqual(h.updates, [{ tabId: 7, url: FALLBACK }]);
  assert.ok(h.calls.indexOf("set-done") < h.calls.indexOf("update"));
  assert.equal(h.writes.length, 2, "Persist the return budget, then clear it after success");
});

test("face uses the registered browser-certified portal and never a stored external URL", async t => {
  for (const [label, portalUrl, expected] of [
    ["certified", PORTAL, PORTAL], ["external", "https://outside.invalid/", FALLBACK],
    ["wrong platform route", "https://i.mooc.chaoxing.com/space/other", FALLBACK],
    ["exam", PORTAL + "&mode=exam", FALLBACK]
  ]) {
    await t.test(label, async st => {
      const h = harness(st, { storage: { [KEY]: state({ pending: null, portalUrl }) } });
      assert.equal((await h.send("face")).status, "ok");
      assert.equal(h.updates[0].url, expected);
    });
  }
});

test("status works in ordinary trusted course, wrapper and portal descendants", async t => {
  const cases = [
    ["study", [frame(0, -1, study("101"))], 0],
    ["wrapper", [frame(0, -1, wrapper("101"))], 0],
    ["video", [frame(0, -1, study("101")),
      frame(2, 0, "https://mooc1.xuexitong.com/ananas/modules/video/index.html")], 2],
    ["portal list", portalFrames(), 1],
    ["ordinary portal descendant", [...portalFrames(),
      frame(2, 1, "https://mooc2-ans.chaoxing.com/space/widget")], 2]
  ];
  for (const [name, frames, frameId] of cases) {
    await t.test(name, async st => {
      const h = harness(st, { tabs: { 7: frames } });
      const reply = await h.send("status", {}, h.sender(7, frameId));
      assert.equal(reply.status, "ok");
      assert.equal(reply.pending, null);
    });
  }
});

test("forged senders, stale documents, cross-site frames and exams fail closed", async t => {
  const cases = [
    ["extension ID", f => { f.sender.id = "forged"; }],
    ["missing tab", f => { delete f.sender.tab; }],
    ["negative tab", f => { f.sender.tab.id = -1; }],
    ["missing frame ID", f => { delete f.sender.frameId; }],
    ["negative frame ID", f => { f.sender.frameId = -1; }],
    ["missing document ID", f => { delete f.sender.documentId; }],
    ["stale document", f => { f.sender.documentId = "stale"; }],
    ["cached sender", f => { f.sender.documentLifecycle = "cached"; }],
    ["forged origin", f => { f.sender.origin = "https://outside.invalid"; }],
    ["forged sender URL", f => { f.sender.url = "https://outside.invalid/"; }],
    ["top URL mismatch", f => { f.sender.tab.url += "#forged"; }],
    ["cross-site top", f => {
      f.frames[0].url = "https://chaoxing.com.outside.invalid/mycourse/studentstudy?courseid=101";
      f.sender.tab.url = f.frames[0].url;
    }],
    ["cross-origin current", f => {
      f.frames[2].url = f.frames[2].url.replace("mooc1.chaoxing.com", "mooc2.chaoxing.com");
    }],
    ["changed current route", f => { f.frames[2].url += "/different"; }],
    ["HTTP", f => {
      f.frames[2].url = f.frames[2].url.replace("https:", "http:");
      f.sender.url = f.frames[2].url;
    }],
    ["port", f => {
      f.frames[2].url = f.frames[2].url.replace(".com/", ".com:8443/");
      f.sender.url = f.frames[2].url;
    }],
    ["credentials", f => {
      f.frames[2].url = f.frames[2].url.replace("https://", "https://user:secret@");
      f.sender.url = f.frames[2].url;
    }],
    ["missing parent", f => { f.frames[2].parentFrameId = 90; }],
    ["cyclic ancestry", f => { f.frames[1].parentFrameId = 2; }],
    ["ancestor document mismatch", f => { f.frames[2].parentDocumentId = "old-parent"; }],
    ["blank ancestor", f => { f.frames[1].url = "about:blank"; }],
    ["cross-site ancestor", f => { f.frames[1].url = "https://outside.invalid/widget"; }],
    ["nonplatform ancestor", f => {
      f.frames[1].url = "https://mooc1.xuexitong.com/ananas/modules/index.html";
    }],
    ["errored ancestor", f => { f.frames[1].errorOccurred = true; }],
    ["cached ancestor", f => { f.frames[1].documentLifecycle = "cached"; }],
    ["invalid top parent", f => { f.frames[0].parentFrameId = 2; }],
    ["duplicate frame", f => { f.frames.push(clone(f.frames[2])); }],
    ["duplicate document", f => { f.frames[1].documentId = f.frames[0].documentId; }],
    ["noncourse root", f => {
      f.frames[0].url = "https://mooc1.chaoxing.com/ordinary";
      f.sender.tab.url = f.frames[0].url;
    }],
    ["ambiguous course ID", f => {
      f.frames[0].url += "&COURSEID=102";
      f.sender.tab.url = f.frames[0].url;
    }],
    ["nonnumeric course ID", f => {
      f.frames[0].url = study("untrusted");
      f.sender.tab.url = f.frames[0].url;
    }],
    ["no browser frames", f => { f.frames.length = 0; }]
  ];
  for (const location of ["sender", "current", "ancestor", "top"]) {
    for (const marker of ["exam", "kaoshi", "%E8%80%83%E8%AF%95", "%2565%2578%2561%256d"]) {
      cases.push([`${location} exam ${marker}`, f => {
        if (location === "sender") f.sender.url += "?mode=" + marker;
        else {
          const target = f.frames[location === "current" ? 2 : location === "ancestor" ? 1 : 0];
          target.url += (target.url.includes("?") ? "&" : "?") + "mode=" + marker;
          if (location === "top") f.sender.tab.url = target.url;
        }
      }]);
    }
  }
  for (const [name, mutate] of cases) {
    await t.test(name, async st => {
      const frames = [
        frame(0, -1, study("101")),
        frame(1, 0, "https://mooc1.chaoxing.com/ananas/modules/index.html"),
        frame(2, 1, "https://mooc1.chaoxing.com/ananas/modules/video/index.html")
      ];
      const h = harness(st, { tabs: { 7: frames } });
      const messageSender = h.sender(7, 2);
      mutate({ frames: h.tabs.get(7), sender: messageSender });
      assert.equal((await h.send("status", {}, messageSender)).status, "hold");
      assert.equal(h.gets, 0);
      assert.equal(h.writes.length, 0);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("page capabilities distinguish top study, wrapper, portal and ordinary frames", async t => {
  const cases = [
    ["face", wrapper("101")], ["arrived", wrapper("102")],
    ["face", STUDY.replace("studentstudy", "studentstudycourse") + "?courseid=101"],
    ["arrived", STUDY.replace("studentstudy", "studentstudycourse") + "?courseid=102"],
    ["portal", study("101")], ["claim", study("101")], ["empty", study("101")],
    ["face", PORTAL], ["arrived", PORTAL]
  ];
  for (const [action, url] of cases) {
    await t.test(`${action} ${new URL(url).pathname}`, async st => {
      const h = harness(st, { tabs: { 7: [frame(0, -1, url)] } });
      assert.equal((await h.send(action, { courseId: "102" })).status, "hold");
      assert.equal(h.gets, 0);
    });
  }
  for (const action of ["face", "arrived"]) {
    await t.test(`${action} in embedded study`, async st => {
      const h = harness(st, { tabs: { 7: [
        frame(0, -1, study("101")), frame(1, 0, study("102"))
      ] } });
      assert.equal((await h.send(action, {}, h.sender(7, 1))).status, "hold");
    });
  }
  await t.test("unrelated portal descendant cannot claim", async st => {
    const h = harness(st, { tabs: { 7: [...portalFrames(),
      frame(2, 1, "https://mooc2-ans.chaoxing.com/space/widget")] } });
    assert.equal((await h.send("claim", { courseId: "102" }, h.sender(7, 2))).status, "hold");
  });
  for (const action of ["portal", "claim"]) {
    await t.test(`${action} rejects the live list beneath a different portal`, async st => {
      const frames = portalFrames();
      frames[0].url = "https://i.chaoxing.com/base";
      const h = harness(st, { tabs: { 7: frames } });
      assert.equal((await h.send(action, { courseId: "102" }, h.sender(7, 1))).status, "hold");
      assert.equal(h.gets, 0);
    });
  }
});

test("same-document URL changes use the current certified course and reject route changes", async t => {
  const h = harness(t);
  const old = h.sender();
  h.tabs.get(7)[0].url = study("102") + "#chapter";
  old.tab.url = h.tabs.get(7)[0].url;
  const reply = await h.send("face", { courseId: "999" }, old);
  assert.equal(reply.pending.fromCourseId, "102");
  assert.deepEqual(reply.skippedCourseIds, ["102"]);
});

test("advance accepts only terminal playback reasons on the actual top study page", async t => {
  for (const reason of ["userStopped", "loginRiskControl", "faceCaptureCourse", "face", null, ""]) {
    await t.test(`rejects ${String(reason)}`, async st => {
      const h = harness(st, { tabs: { 7: [frame(0, -1, study("101"))] } });
      const reply = await h.send("advance", { reason });
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "advance_reason");
      assert.equal(h.gets, 0);
      assert.equal(h.updates.length, 0);
    });
  }
  for (const [name, frames, frameId] of [
    ["wrapper", [frame(0, -1, wrapper("101"))], 0],
    ["embedded study", [frame(0, -1, study("101")), frame(1, 0, study("101"))], 1],
    ["portal", portalFrames(), 1]
  ]) {
    await t.test(`rejects ${name}`, async st => {
      const h = harness(st, { tabs: { 7: frames } });
      const reply = await h.send("advance", { reason: "mediaNotFound" },
        h.sender(7, frameId));
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "page");
      assert.equal(h.gets, 0);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("advance requires a live stop reason and certified current course from the top gate", async t => {
  const badReplies = [
    ["not stopped", { playbackStopped: false }],
    ["wrong stop reason", { playbackStopReason: "stalled" }],
    ["missing course", { courseId: undefined }],
    ["wrong course", { courseId: "102" }]
  ];
  for (const [name, fields] of badReplies) {
    await t.test(name, async st => {
      const h = harness(st, {
        tabs: { 7: [frame(0, -1, study("101"))] },
        gateHook({ tabs }) {
          return {
            allowed: true, page: tabs.get(7)[0].url, playbackStopped: true,
            playbackStopReason: "mediaNotFound", courseId: "101", ...fields
          };
        }
      });
      const before = clone(h.storage);
      const reply = await h.send("advance", { reason: "mediaNotFound" });
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "top_gate");
      assert.deepEqual(h.storage, before);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("advance records deferred state, redirects once, and exposes canonical IDs", async t => {
  const h = harness(t, {
    tabs: { 7: [frame(0, -1, study("000101"))] },
    storage: { [EXCLUDED]: ["99"] },
    gateHook({ tabs }) {
      return {
        allowed: true, page: tabs.get(7)[0].url, playbackStopped: true,
        playbackStopReason: "mediaNotFound", courseId: "101"
      };
    }
  });
  const reply = await h.send("advance", { reason: "mediaNotFound" });
  assert.equal(reply.status, "ok");
  assert.equal(reply.terminal, true);
  assert.deepEqual(reply.skippedCourseIds, []);
  assert.deepEqual(reply.deferredCourseIds, ["101"]);
  assert.deepEqual(reply.excludedCourseIds, ["99"]);
  assert.deepEqual(reply.pending, {
    ownerTabId: 7, fromCourseId: "101", startedAt: NOW, attemptedCourseIds: ["101"],
    selectedCourseId: null, phase: "selecting"
  });
  assert.deepEqual(h.storage[KEY].deferredCourses, [
    { courseId: "101", at: NOW, reason: "mediaNotFound" }
  ]);
  assert.deepEqual(h.storage[KEY].terminalReceipts, [{
    tabId: 7, documentId: "doc-0", courseId: "101", reason: "mediaNotFound", at: NOW
  }]);
  assert.deepEqual(h.storage[EXCLUDED], ["99"]);
  assert.deepEqual(h.updates, [{ tabId: 7, url: FALLBACK }]);
  assert.equal(h.gateRequests.length, 2);
  assert.ok(h.calls.indexOf("set-done") < h.calls.indexOf("update"));
});

test("deferred IDs block claims and opens while arrival preserves them", async t => {
  const h = harness(t, {
    tabs: { 7: [frame(0, -1, study("101"))] },
    gateHook({ tabs }) {
      return {
        allowed: true, page: tabs.get(7)[0].url, playbackStopped: true,
        playbackStopReason: "stalled", courseId: "101"
      };
    }
  });
  await h.send("advance", { reason: "stalled" });
  h.setFrames(7, portalFrames());
  const deferredClaim = await h.send("claim", { courseId: "101" }, h.sender(7, 1));
  assert.equal(deferredClaim.status, "hold");
  assert.equal(deferredClaim.claimed, false);
  assert.equal(deferredClaim.reason, "claim");
  const nextClaim = await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  assert.equal(nextClaim.claimed, true);
  h.setFrames(7, [frame(0, -1, study("102"), "arrived-course")]);
  const arrived = await h.send("arrived");
  assert.equal(arrived.arrived, true);
  assert.deepEqual(arrived.deferredCourseIds, ["101"]);
  assert.deepEqual(h.storage[KEY].deferredCourses.map(item => item.courseId), ["101"]);

  const opening = state({
    pending: {
      startedAt: NOW, fromCourseId: "102", attemptedCourseIds: ["102"],
      selectedCourseId: "101", ownerTabId: 7, phase: "opening"
    },
    deferredCourses: [{ courseId: "101", at: NOW, reason: "stalled" }]
  });
  h.storage[KEY] = opening;
  h.setFrames(7, portalFrames());
  const deferredOpen = await h.send("open",
    { courseId: "101", href: wrapper("101") }, h.sender(7, 1));
  assert.equal(deferredOpen.status, "hold");
  assert.equal(deferredOpen.opened, false);
  assert.equal(h.updates.length, 1);
});

test("advance terminal receipts make repeated and post-navigation stale senders harmless", async t => {
  const h = harness(t, {
    tabs: { 7: [frame(0, -1, study("101"))] },
    gateHook({ tabs }) {
      return {
        allowed: true, page: tabs.get(7)[0].url, playbackStopped: true,
        playbackStopReason: "mediaLoadFailed", courseId: "101"
      };
    }
  });
  const oldSender = h.sender();
  const first = await h.send("advance", { reason: "mediaLoadFailed" }, oldSender);
  assert.equal(first.terminal, true);
  assert.equal(h.updates.length, 1);

  h.storage[KEY].pending = {
    startedAt: NOW + 1, fromCourseId: "101", attemptedCourseIds: ["101", "102"],
    selectedCourseId: null, ownerTabId: 7, phase: "selecting"
  };
  const repeat = await h.send("advance", { reason: "mediaLoadFailed" }, oldSender);
  assert.equal(repeat.status, "ok");
  assert.equal(repeat.duplicate, true);
  assert.equal(repeat.terminal, true);
  assert.deepEqual(repeat.pending, h.storage[KEY].pending);
  assert.equal(h.updates.length, 1);
});

test("deferred courses and terminal receipts expire and stay bounded", async t => {
  await t.test("TTL", async st => {
    const h = harness(st, {
      storage: {
        [KEY]: state({
          pending: null,
          deferredCourses: [
            { courseId: "1", at: NOW - 12 * 60 * 60 * 1000, reason: "stalled" },
            { courseId: "0002", at: NOW, reason: "mediaNotFound" }
          ],
          terminalReceipts: [{
            tabId: 7, documentId: "expired", courseId: "1",
            reason: "stalled", at: NOW - 24 * 60 * 60 * 1000
          }]
        })
      }
    });
    const reply = await h.send("status");
    assert.deepEqual(reply.deferredCourseIds, ["2"]);
    assert.deepEqual(h.storage[KEY].deferredCourses, [
      { courseId: "2", at: NOW, reason: "mediaNotFound" }
    ]);
    assert.deepEqual(h.storage[KEY].terminalReceipts, []);
  });
  await t.test("bounds", async st => {
    const h = harness(st, {
      storage: {
        [KEY]: state({
          pending: null,
          deferredCourses: Array.from({ length: 300 }, (_, index) => ({
            courseId: String(index + 1), at: NOW, reason: "stalled"
          })),
          terminalReceipts: Array.from({ length: 200 }, (_, index) => ({
            tabId: index, documentId: `doc-${index}`, courseId: "101",
            reason: "stalled", at: NOW
          }))
        })
      }
    });
    const reply = await h.send("status");
    assert.equal(reply.deferredCourseIds.length, 256);
    assert.equal(reply.deferredCourseIds[0], "45");
    assert.equal(reply.deferredCourseIds.at(-1), "300");
    assert.equal(h.storage[KEY].deferredCourses.length, 256);
    assert.equal(h.storage[KEY].terminalReceipts.length, 128);
  });
});

test("noContent: valid reasons and certified wrapper, catalog and top study pages defer once", async t => {
  const cases = [
    ["catalog top", chapterFrames(), 0],
    ["catalog child", chapterFrames(), 1],
    ["entry wrapper", [frame(0, -1, wrapper("102"))], 0],
    ["stu wrapper", [frame(0, -1, CATALOG_TOP.replace("/mooc2-ans/mycourse", "/mycourse"))], 0],
    ["studentcourse wrapper", [frame(0, -1, CATALOG_TOP.replace(
      "/mooc2-ans/mycourse/stu?", "/mycourse/studentcourse?"))], 0],
    ["legacy catalog child", [
      frame(0, -1, wrapper("102"), "wrapper"),
      { ...frame(1, 0, STUDY.replace("/studentstudy", "/studentcourse") +
        "?courseId=102&clazzId=202"), parentDocumentId: "wrapper" }
    ], 1],
    ["top study", [frame(0, -1, study("102"))], 0]
  ];
  for (const reason of ["noChapters", "noStudyContent"]) {
    for (const [name, frames, frameId] of cases) {
      await t.test(reason + ": " + name, async st => {
        const h = noContentHarness(st, {
          tabs: { 7: frames }, contentGateHook: request => confirmedNoContent(request, reason)
        });
        h.storage[KEY].pending.attemptedCourseIds.push("200");
        const before = clone(h.storage);
        const sender = h.sender(7, frameId);
        h.advance(15000);
        const reply = await h.send("noContent", { courseId: "102", reason }, sender);
        assert.equal(reply.status, "ok");
        assert.equal(reply.terminal, true);
        assert.deepEqual(reply.pending, {
          startedAt: NOW + 15000, fromCourseId: "102", attemptedCourseIds: ["101", "102", "200"],
          selectedCourseId: null, ownerTabId: 7, phase: "selecting"
        });
        assert.deepEqual(h.storage[KEY].deferredCourses, [{ courseId: "102", at: NOW + 15000, reason }]);
        assert.deepEqual(h.storage[KEY].terminalReceipts, [{
          tabId: 7, documentId: sender.documentId, courseId: "102", reason, at: NOW + 15000
        }]);
        assert.equal(h.storage[KEY].openReceipt, null);
        assert.deepEqual(h.storage[KEY].skippedCourseIds, before[KEY].skippedCourseIds);
        assert.deepEqual(h.storage[EXCLUDED], before[EXCLUDED]);
        assert.deepEqual(h.updates, [{ tabId: 7, url: PORTAL }]);
        assert.equal(h.writes.length, 1);
        assert.deepEqual(Object.keys(h.writes[0]), [KEY], "No shared exclusion write");
        assert.equal(h.gateRequests.length, 2);
        assert.equal(h.contentGateRequests.length, 2);
        assert.ok(h.gateRequests.every(request => request.target.frameId === 0));
        assert.ok(h.contentGateRequests.every(request => request.tabId === 7 &&
          request.target.frameId === frameId && request.target.documentId === sender.documentId));
        const finalContent = h.calls.lastIndexOf("content-gate-result");
        const save = h.calls.indexOf("set-start");
        const mutationContent = h.calls.indexOf("content-gate-result");
        const mutationRead = h.calls.indexOf("get", mutationContent);
        assert.ok(mutationContent < mutationRead);
        assert.ok(mutationRead < save, "Reload after mutation approval before saving");
        assert.ok(h.calls.indexOf("set-done") < h.calls.lastIndexOf("gate-start"));
        assert.ok(h.calls.indexOf("set-done") < finalContent, "Confirm content again after persistence");
        assert.ok(finalContent < h.calls.lastIndexOf("get"));
        assert.ok(h.calls.lastIndexOf("get") < h.calls.indexOf("update"));
      });
    }
  }
});

test("noContent: content reasons and playback advance reasons remain separate", async t => {
  for (const reason of ["courseCompleted", "mediaNotFound", "stalled", "manualPause",
    "loginRiskControl", "face", "", null, "NOCHAPTERS"]) {
    await t.test("noContent rejects " + String(reason), async st => {
      const h = noContentHarness(st);
      const before = clone(h.storage);
      const reply = await h.send("noContent", { courseId: "102", reason }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "no_content_reason");
      assert.equal(h.gets, 0);
      assert.deepEqual(h.storage, before);
      assert.equal(h.updates.length, 0);
      assert.equal(h.gateRequests.length + h.contentGateRequests.length, 0);
    });
  }
  for (const reason of ["noChapters", "noStudyContent"]) {
    const h = noContentHarness(t, { tabs: { 7: [frame(0, -1, study("102"))] } });
    const reply = await h.send("advance", { reason });
    assert.equal(reply.status, "hold");
    assert.equal(reply.reason, "advance_reason");
    assert.equal(h.gets, 0);
    assert.equal(h.writes.length + h.updates.length, 0);
  }
});

test("noContent: reject unrelated pages, ambiguous identities and uncertified catalog chains", async t => {
  const cases = [
    ["portal", () => portalFrames()],
    ["unrelated platform child", frames => { frames[1].url = "https://mooc2-ans.chaoxing.com/widget"; }],
    ["embedded study", frames => { frames[1].url = study("102"); }],
    ["wrong child course", frames => { frames[1].url = frames[1].url.replace("courseid=102", "courseid=103"); }],
    ["wrong child class", frames => { frames[1].url = frames[1].url.replace("clazzid=202", "clazzid=203"); }],
    ["duplicate child course", frames => { frames[1].url += "&CourseId=102"; }],
    ["duplicate child class", frames => { frames[1].url += "&ClazzId=202"; }],
    ["duplicate top course", frames => { frames[0].url += "&CourseId=102"; }],
    ["duplicate top class", frames => { frames[0].url += "&ClazzId=202"; }],
    ["missing child class", frames => { frames[1].url = frames[1].url.replace("&clazzid=202", ""); }],
    ["missing top class", frames => { frames[0].url = frames[0].url.replace("&clazzid=202", ""); }],
    ["unsupported wrapper", frames => { frames[0].url = study("102").replace("/studentstudy?", "/studentstudycourse?"); }],
    ["unconfirmed prefixed host", frames => { frames[1].url = frames[1].url.replace("mooc2-ans.", "mooc1."); }],
    ["foreign child", frames => { frames[1].url = "https://outside.invalid/mycourse/studentcourse?courseid=102&clazzid=202"; }],
    ["wrong parent document", frames => { frames[1].parentDocumentId = "other-parent"; }]
  ];
  for (const [name, change] of cases) {
    await t.test(name, async st => {
      let frames = chapterFrames();
      frames = change(frames) || frames;
      const h = noContentHarness(st, { tabs: { 7: frames } });
      const before = clone(h.storage);
      const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.ok(["page", "sender"].includes(reply.reason));
      assert.equal(h.gets, 0);
      assert.deepEqual(h.storage, before);
      assert.equal(h.writes.length + h.updates.length, 0);
      assert.equal(h.gateRequests.length + h.contentGateRequests.length, 0);
    });
  }
});

test("noContent: same-document query changes use the browser-certified sender page", async t => {
  const h = noContentHarness(t);
  const sender = h.sender(7, 1);
  sender.url = sender.url.replace("courseid=102", "courseid=999");
  h.tabs.get(7)[1].url += "&active=1";
  const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, sender);
  assert.equal(reply.status, "ok");
  assert.equal(h.contentGateRequests.length, 2);
  assert.ok(h.contentGateRequests.every(request => request.target.documentId === sender.documentId));
  const changed = noContentHarness(t);
  const stale = changed.sender(7, 1);
  changed.tabs.get(7)[1].url = stale.url.replace("courseid=102", "courseid=999");
  assert.equal((await changed.send("noContent", {
    courseId: "102", reason: "noChapters"
  }, stale)).status, "hold");
  assert.equal(changed.writes.length + changed.updates.length, 0);
});

test("noContent: an existing selection must match its live owner and course", async t => {
  const cases = [
    ["no pending without initialization", h => { h.storage[KEY].pending = null; }],
    ["expired", h => { h.advance(10 * 60 * 1000); }],
    ["selecting", h => { h.storage[KEY] = state({ openReceipt: null }); }],
    ["other owner", h => { h.storage[KEY].pending.ownerTabId = 8; }],
    ["different selected course", h => {
      h.storage[KEY].pending.selectedCourseId = "103";
      h.storage[KEY].pending.attemptedCourseIds.push("103");
    }],
    ["excluded", h => { h.storage[EXCLUDED].push("102"); }],
    ["deferred", h => {
      h.storage[KEY].deferredCourses.push({ courseId: "102", at: NOW, reason: "stalled" });
    }]
  ];
  for (const [name, change] of cases) {
    await t.test(name, async st => {
      const h = noContentHarness(st);
      change(h);
      const before = clone(h.storage);
      const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "no_content");
      assert.deepEqual(h.storage, before);
      assert.equal(h.writes.length + h.updates.length, 0);
      assert.equal(h.gateRequests.length + h.contentGateRequests.length, 0);
    });
  }
  for (const courseId of ["103", "0", null, {}, ""]) {
    const h = noContentHarness(t);
    const reply = await h.send("noContent", { courseId, reason: "noChapters" }, h.sender(7, 1));
    assert.equal(reply.status, "hold");
    assert.equal(reply.reason, "no_content_identity");
    assert.equal(h.writes.length + h.updates.length, 0);
    assert.equal(h.gateRequests.length + h.contentGateRequests.length, 0);
  }
});

test("noContent: either fresh top risk or sender content denial blocks further action", async t => {
  const topFailures = [
    ["top content present", () => ({ allowed: true, page: CATALOG_TOP, contentPresent: true, homeworkPending: false })],
    ["homework pending", () => ({ allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: true })],
    ["missing content flag", () => ({ allowed: true, page: CATALOG_TOP, homeworkPending: false })],
    ["missing homework flag", () => ({ allowed: true, page: CATALOG_TOP, contentPresent: false })],
    ["truthy content flag", () => ({ allowed: true, page: CATALOG_TOP, contentPresent: "false", homeworkPending: false })],
    ["truthy homework flag", () => ({ allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: "false" })],
    ["risk", () => ({ allowed: false, page: CATALOG_TOP })],
    ["truthy allowed", () => ({ allowed: "true", page: CATALOG_TOP })],
    ["stale top page", () => ({ allowed: true, page: CATALOG_TOP + "&old=1", contentPresent: false, homeworkPending: false })],
    ["missing receiver", () => { throw new Error("Synthetic missing top receiver"); }],
    ["missing reply", () => undefined]
  ];
  const contentFailures = [
    ["content risk", request => ({ ...confirmedNoContent(request), allowed: false })],
    ["truthy allowed", request => ({ ...confirmedNoContent(request), allowed: "true" })],
    ["wrong sender page", request => ({ ...confirmedNoContent(request), page: CATALOG_TOP })],
    ["wrong course", request => ({ ...confirmedNoContent(request), courseId: "103" })],
    ["numeric course", request => ({ ...confirmedNoContent(request), courseId: 102 })],
    ["content appeared", request => ({ ...confirmedNoContent(request), confirmedEmpty: false })],
    ["truthy empty", request => ({ ...confirmedNoContent(request), confirmedEmpty: "true" })],
    ["missing empty flag", request => ({ ...confirmedNoContent(request), confirmedEmpty: undefined })],
    ["wrong reason", request => ({ ...confirmedNoContent(request), emptyReason: "noStudyContent" })],
    ["missing reason", request => ({ ...confirmedNoContent(request), emptyReason: undefined })],
    ["missing receiver", () => { throw new Error("Synthetic missing content receiver"); }],
    ["missing reply", () => undefined]
  ];
  for (const [kind, failures] of [["top", topFailures], ["content", contentFailures]]) {
    for (const boundary of [1, 2]) {
      for (const [name, fail] of failures) {
        await t.test(kind + " " + boundary + ": " + name, async st => {
          const h = noContentHarness(st, {
            gateHook(request) {
              return kind === "top" && request.count === boundary ? fail(request) :
                { allowed: true, page: request.tabs.get(7)[0].url, contentPresent: false, homeworkPending: false };
            },
            contentGateHook(request) {
              return kind === "content" && request.count === boundary ? fail(request) :
                confirmedNoContent(request);
            }
          });
          const before = clone(h.storage);
          const reply = await h.send("noContent", {
            courseId: "102", reason: "noChapters", confirmedEmpty: true, allowed: true
          }, h.sender(7, 1));
          assert.equal(reply.status, "hold");
          assert.equal(reply.reason, kind === "top" ? "top_gate" : "content_gate");
          assert.deepEqual(h.storage, before, "A denied final gate restores our opening transition");
          assert.equal(h.writes.length, boundary === 1 ? 0 : 2);
          assert.equal(h.updates.length, 0);
          assert.equal(h.gateRequests.length, boundary);
          assert.equal(h.contentGateRequests.length, kind === "top" ? boundary - 1 : boundary);
        });
      }
    }
  }
});

test("noContent: either gate timeout rejects late approval and releases the serial queue", async t => {
  for (const kind of ["top", "content"]) {
    for (const boundary of [1, 2]) {
      await t.test(kind + " " + boundary, async st => {
        const entered = deferred();
        const release = deferred();
        const stall = () => { entered.resolve(); return release.promise; };
        const h = noContentHarness(st, {
          gateHook(request) {
            return kind === "top" && request.count === boundary ? stall() :
              { allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: false };
          },
          contentGateHook(request) {
            return kind === "content" && request.count === boundary ? stall() : confirmedNoContent(request);
          }
        });
        const before = clone(h.storage);
        const sender = h.sender(7, 1);
        const operation = h.send("noContent", { courseId: "102", reason: "noChapters" }, sender);
        await entered.promise;
        const queued = h.send("status", {}, sender);
        h.expireWorkerTimeout();
        assert.equal((await operation).reason, kind === "top" ? "top_gate" : "content_gate");
        assert.equal((await queued).status, "ok");
        const afterTimeout = clone(h.storage);
        release.resolve(kind === "top" ? { allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: false } :
          confirmedNoContent({ tabId: 7, target: { frameId: 1 }, tabs: h.tabs }));
        await Promise.resolve();
        assert.deepEqual(h.storage, afterTimeout);
        assert.deepEqual(h.storage, before);
        assert.equal(h.writes.length, boundary === 1 ? 0 : 2);
        assert.equal(h.updates.length, 0);
      });
    }
  }
});

test("noContent: recertify sender and ancestor documents after every gate", async t => {
  for (const kind of ["top", "content"]) {
    for (const boundary of [1, 2]) {
      for (const change of ["child document", "top document", "top URL", "child URL", "parent"]) {
        await t.test(kind + " " + boundary + ": " + change, async st => {
          const mutate = ({ tabs }) => {
            const frames = tabs.get(7);
            if (change === "child document") frames[1].documentId = "replacement-child";
            if (change === "top document") {
              frames[0].documentId = "replacement-top";
              frames[1].parentDocumentId = "replacement-top";
            }
            if (change === "top URL") frames[0].url += "&new=1";
            if (change === "child URL") frames[1].url += "&new=1";
            if (change === "parent") frames[1].parentDocumentId = "unrelated";
          };
          const h = noContentHarness(st, {
            gateHook(request) {
              const reply = { allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: false };
              if (kind === "top" && request.count === boundary) mutate(request);
              return reply;
            },
            contentGateHook(request) {
              const reply = confirmedNoContent(request);
              if (kind === "content" && request.count === boundary) mutate(request);
              return reply;
            }
          });
          const before = clone(h.storage);
          const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
          assert.equal(reply.status, "hold");
          assert.equal(reply.reason, "document_changed");
          if (boundary === 1) assert.deepEqual(h.storage, before);
          else {
            assert.equal(h.storage[KEY].pending.phase, "selecting");
            assert.equal(h.storage[KEY].terminalReceipts.length, 1);
            assert.deepEqual(h.storage[EXCLUDED], before[EXCLUDED]);
          }
          assert.equal(h.writes.length, boundary - 1);
          assert.equal(h.updates.length, 0);
        });
      }
    }
  }
});

test("noContent: gate and read races cannot overwrite a changed attempt or newly blocked course", async t => {
  for (const boundary of ["top 1", "content 1", "top 2", "content 2", "before write read", "final read"]) {
    for (const change of ["selection", "owner", "startedAt", "attempts", "expiry", "exclusion", "deferral"]) {
      await t.test(boundary + ": " + change, async st => {
        let h;
        let changed;
        const mutate = ({ storage }) => {
          const pending = storage[KEY].pending;
          if (change === "selection") {
            pending.selectedCourseId = "103";
            pending.phase = "opening";
            pending.attemptedCourseIds.push("103");
          }
          if (change === "owner") pending.ownerTabId = 8;
          if (change === "startedAt") pending.startedAt -= 1;
          if (change === "attempts") pending.attemptedCourseIds.push("104");
          if (change === "expiry") h.advance(10 * 60 * 1000);
          if (change === "exclusion") storage[EXCLUDED].push("102");
          if (change === "deferral") {
            storage[KEY].deferredCourses.push({ courseId: "102", at: NOW, reason: "stalled" });
          }
          changed = clone(storage);
        };
        h = noContentHarness(st, {
          gateHook(request) {
            if (boundary === "top " + request.count) mutate(request);
            return { allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: false };
          },
          contentGateHook(request) {
            if (boundary === "content " + request.count) mutate(request);
            return confirmedNoContent(request);
          },
          getHook(request) {
            if ((boundary === "before write read" && request.gets === 2) ||
                (boundary === "final read" && request.gets === 6)) mutate(request);
          }
        });
        const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
        assert.equal(reply.status, "hold");
        assert.equal(reply.reason, "no_content_state_changed");
        assert.ok(changed);
        assert.deepEqual(h.storage, changed, "Preserve the concurrently written state");
        assert.equal(h.writes.length, ["top 2", "content 2", "final read"].includes(boundary) ? 1 : 0);
        assert.equal(h.updates.length, 0);
      });
    }
  }
});

test("noContent: durable duplicate receipts preserve newer selections across retries and restart", async t => {
  const h = noContentHarness(t);
  const sender = h.sender(7, 1);
  const fields = { courseId: "102", reason: "noChapters" };
  const results = await Promise.all([h.send("noContent", fields, sender), h.send("noContent", fields, sender)]);
  assert.equal(results[0].status, "ok");
  assert.equal(results[1].duplicate, true);
  assert.equal(h.writes.length, 1);
  assert.equal(h.updates.length, 1);
  h.advance(1000);
  h.storage[KEY].pending = {
    startedAt: NOW + 1000, fromCourseId: "102", attemptedCourseIds: ["101", "102", "103"],
    selectedCourseId: "103", ownerTabId: 7, phase: "opening"
  };
  const before = clone(h.storage);
  for (const reason of ["noChapters", "noStudyContent"]) {
    const repeat = await h.send("noContent", { ...fields, reason }, sender);
    assert.equal(repeat.status, "ok");
    assert.equal(repeat.duplicate, true);
    assert.deepEqual(repeat.pending, before[KEY].pending);
    assert.deepEqual(h.storage, before);
    assert.equal(h.writes.length, 1);
    assert.equal(h.updates.length, 1);
    assert.equal(h.contentGateRequests.length, 2);
  }
  const restarted = noContentHarness(t, { storage: h.storage, now: NOW + 1000 });
  assert.equal((await restarted.send("noContent", fields, restarted.sender(7, 1))).duplicate, true);
  assert.deepEqual(restarted.storage, before);
  assert.equal(restarted.writes.length + restarted.updates.length, 0);
  assert.equal(restarted.gateRequests.length + restarted.contentGateRequests.length, 0);
  h.tabs.get(7)[1].documentId = "replacement-catalog";
  assert.equal((await h.send("noContent", fields, sender)).status, "hold");
  assert.equal((await h.send("noContent", fields, h.sender(7, 1))).status, "hold");
  h.setFrames(7, portalFrames());
  assert.equal((await h.send("noContent", fields, sender)).status, "hold");
  assert.deepEqual(h.storage, before);
  assert.equal(h.writes.length, 1);
  assert.equal(h.updates.length, 1);
});

test("noContent: a concurrent receipt or newer selection after persistence prevents another redirect", async t => {
  for (const boundary of ["mutation gate", "after save"]) {
    await t.test(boundary, async st => {
      let changed;
      const mutate = ({ storage }) => {
        storage[KEY].pending = {
          startedAt: NOW, fromCourseId: "102", attemptedCourseIds: ["101", "102", "103"],
          selectedCourseId: "103", ownerTabId: 7, phase: "opening"
        };
        if (boundary === "mutation gate") storage[KEY].terminalReceipts.push({
          tabId: 7, documentId: "catalog-child", courseId: "102", reason: "noChapters", at: NOW
        });
        changed = clone(storage);
      };
      const h = noContentHarness(st, {
        contentGateHook(request) {
          if (boundary === "mutation gate" && request.count === 1) mutate(request);
          return confirmedNoContent(request);
        },
        getHook(request) { if (boundary === "after save" && request.gets === 4) mutate(request); }
      });
      const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
      if (boundary === "mutation gate") {
        assert.equal(reply.duplicate, true);
        assert.equal(h.writes.length, 0);
      } else {
        assert.equal(reply.status, "hold");
        assert.equal(reply.reason, "no_content_state_changed");
        assert.equal(h.writes.length, 1);
      }
      assert.deepEqual(h.storage, changed);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("noContent: preserve attempt history and stop at the maximum instead of restarting", async t => {
  for (const count of [31, 32]) {
    await t.test(String(count) + " attempts", async st => {
      const h = noContentHarness(st);
      const attempted = ["101", "102",
        ...Array.from({ length: count - 2 }, (_, i) => String(i + 200))];
      h.storage[KEY].pending.attemptedCourseIds = attempted;
      const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
      assert.equal(reply.status, "ok");
      assert.equal(reply.terminal, true);
      assert.deepEqual(reply.skippedCourseIds, ["101"]);
      assert.deepEqual(h.storage[EXCLUDED], ["101", "888"]);
      assert.deepEqual(reply.deferredCourseIds, ["102"]);
      assert.equal(h.storage[KEY].terminalReceipts.length, 1);
      h.setFrames(7, portalFrames());
      if (count === 31) {
        assert.deepEqual(reply.pending.attemptedCourseIds, attempted);
        assert.equal(h.updates.length, 1);
        const claimed = await h.send("claim", { courseId: "103" }, h.sender(7, 1));
        assert.equal(claimed.claimed, true);
        assert.equal(claimed.pending.attemptedCourseIds.length, 32);
      } else {
        assert.equal(reply.reason, "attempt_limit");
        assert.equal(reply.pending, null);
        assert.equal(h.storage[KEY].pending, null);
        assert.equal(h.updates.length, 0);
        assert.equal((await h.send("claim", { courseId: "103" }, h.sender(7, 1))).claimed, false);
      }
    });
  }
});

test("noContent: deferrals last twelve hours and idempotency receipts last twenty-four hours", async t => {
  const h = noContentHarness(t);
  assert.equal((await h.send("noContent", {
    courseId: "102", reason: "noChapters"
  }, h.sender(7, 1))).status, "ok");
  h.advance(12 * 60 * 60 * 1000 - 1);
  assert.deepEqual((await h.send("status", {}, h.sender(7, 1))).deferredCourseIds, ["102"]);
  assert.equal(h.storage[KEY].pending, null);
  assert.equal(h.storage[KEY].terminalReceipts.length, 1);
  h.advance(1);
  assert.deepEqual((await h.send("status", {}, h.sender(7, 1))).deferredCourseIds, []);
  assert.equal(h.storage[KEY].terminalReceipts.length, 1);
  h.advance(12 * 60 * 60 * 1000 - 1);
  await h.send("status", {}, h.sender(7, 1));
  assert.equal(h.storage[KEY].terminalReceipts.length, 1);
  h.advance(1);
  await h.send("status", {}, h.sender(7, 1));
  assert.equal(h.storage[KEY].terminalReceipts.length, 0);
  const before = clone(h.storage);
  assert.equal((await h.send("noContent", {
    courseId: "102", reason: "noChapters"
  }, h.sender(7, 1))).status, "hold");
  assert.deepEqual(h.storage, before);
});

test("noContent: both persisted reason types retain existing collection bounds", async t => {
  const h = noContentHarness(t, {
    contentGateHook: request => confirmedNoContent(request, "noStudyContent")
  });
  h.storage[KEY].deferredCourses = Array.from({ length: 256 }, (_, i) => ({
    courseId: String(i + 2000), at: NOW, reason: i % 2 ? "noChapters" : "noStudyContent"
  }));
  h.storage[KEY].terminalReceipts = Array.from({ length: 128 }, (_, i) => ({
    tabId: i, documentId: "old-" + i, courseId: String(i + 2000), at: NOW,
    reason: i % 2 ? "noChapters" : "noStudyContent"
  }));
  assert.equal((await h.send("noContent", {
    courseId: "102", reason: "noStudyContent"
  }, h.sender(7, 1))).status, "ok");
  assert.equal(h.storage[KEY].deferredCourses.length, 256);
  assert.equal(h.storage[KEY].deferredCourses[0].courseId, "2001");
  assert.deepEqual(h.storage[KEY].deferredCourses.at(-1), {
    courseId: "102", at: NOW, reason: "noStudyContent"
  });
  assert.equal(h.storage[KEY].terminalReceipts.length, 128);
  assert.equal(h.storage[KEY].terminalReceipts[0].documentId, "old-1");
  assert.equal(h.storage[KEY].terminalReceipts.at(-1).reason, "noStudyContent");
});

test("noContent: stored exclusions survive the portal, late cards, next claim, open and arrival", async t => {
  const h = noContentHarness(t);
  h.storage[EXCLUDED] = ["101", "000888", 889];
  h.storage[KEY].pending.attemptedCourseIds.push("104");
  h.storage[KEY].deferredCourses.push({ courseId: "200", at: NOW, reason: "stalled" });
  const beforeExcluded = clone(h.storage[EXCLUDED]);
  assert.equal((await h.send("noContent", {
    courseId: "102", reason: "noChapters"
  }, h.sender(7, 1))).status, "ok");
  assert.deepEqual(h.storage[EXCLUDED], beforeExcluded, "Deferral never writes shared exclusions");
  h.setFrames(7, portalFrames());
  const sender = h.sender(7, 1);
  h.advance(30000);
  const waiting = await h.send("empty", {}, sender);
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.terminal, false);
  assert.equal(waiting.pending.startedAt, NOW);
  for (const courseId of ["101", "102", "888", "889", "104", "200"]) {
    assert.equal((await h.send("claim", { courseId }, sender)).claimed, false);
  }
  const claimed = await h.send("claim", { courseId: "103" }, sender);
  assert.equal(claimed.claimed, true);
  assert.deepEqual(claimed.pending.attemptedCourseIds, ["101", "102", "104", "103"]);
  assert.equal((await h.send("open", { courseId: "103", href: wrapper("103") }, sender)).opened, true);
  assert.deepEqual(h.updates, [{ tabId: 7, url: PORTAL }, { tabId: 7, url: wrapper("103") }]);
  h.setFrames(7, [frame(0, -1, study("103"), "next-study")]);
  const arrived = await h.send("arrived");
  assert.equal(arrived.arrived, true);
  assert.equal(arrived.pending, null);
  assert.deepEqual(arrived.skippedCourseIds, ["101"]);
  assert.deepEqual(arrived.excludedCourseIds, ["101", "888", "889"]);
  assert.deepEqual(arrived.deferredCourseIds, ["200", "102"]);
});

test("noContent: failed persistence holds, while a failed return retries after backoff", async t => {
  for (const failure of ["getFails", "setFails", "updateFails"]) {
    await t.test(failure, async st => {
      const h = noContentHarness(st, { [failure]: true });
      const before = clone(h.storage);
      const fields = { courseId: "102", reason: "noChapters" };
      const sender = h.sender(7, 1);
      const reply = await h.send("noContent", fields, sender);
      assert.equal(reply.status, "unavailable");
      assert.equal(h.updates.length, 0);
      if (failure === "updateFails") {
        assert.equal(h.storage[KEY].deferredCourses[0].courseId, "102");
        assert.equal(h.storage[KEY].terminalReceipts.length, 1);
        assert.equal(reply.pending.retryReturn, true);
        assert.equal(h.storage[KEY].terminalReceipts[0].returnRecovery.attempts, 1);
        h.controls.updateFails = false;
        assert.equal((await h.send("noContent", fields, sender)).reason, "navigation_retry_wait");
        assert.equal(h.updates.length, 0);
        h.advance(10000);
        assert.equal((await h.send("noContent", fields, sender)).duplicate, true);
        assert.equal(h.updates.length, 1);
        assert.equal(h.storage[KEY].deferredCourses.length, 1);
        assert.equal(h.storage[KEY].terminalReceipts[0].returnRecovery, undefined);
        const completedWrites = h.writes.length;
        await h.send("noContent", fields, sender);
        assert.equal(h.updates.length, 1);
        assert.equal(h.writes.length, completedWrites);
      } else {
        assert.deepEqual(h.storage, before);
        assert.equal(h.writes.length, 0);
      }
      assert.deepEqual(h.storage[EXCLUDED], before[EXCLUDED]);
    });
  }
});

test("noContent: persistence-time stop or late chapter restores opening without false deferral", async t => {
  for (const change of ["user stop", "late chapter"]) {
    await t.test(change, async st => {
      let changed = false;
      const h = noContentHarness(st, {
        async setHook() { await Promise.resolve(); changed = true; },
        gateHook() { return { allowed: !(changed && change === "user stop"), page: CATALOG_TOP, contentPresent: false, homeworkPending: false }; },
        contentGateHook(request) {
          return { ...confirmedNoContent(request), confirmedEmpty: !(changed && change === "late chapter") };
        }
      });
      const sender = h.sender(7, 1);
      const fields = { courseId: "102", reason: "noChapters" };
      const before = clone(h.storage);
      const reply = await h.send("noContent", fields, sender);
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, change === "user stop" ? "top_gate" : "content_gate");
      assert.equal(h.writes.length, 2, "One transition and one narrow compensation");
      assert.equal(h.gateRequests.length, 2);
      assert.equal(h.contentGateRequests.length, change === "user stop" ? 1 : 2);
      assert.ok(h.calls.indexOf("set-done") < h.calls.lastIndexOf("gate-start"));
      assert.equal(h.updates.length, 0);
      assert.deepEqual(h.storage, before, "Restore opening, history and receipt without a false deferral");
      assert.ok(h.writes.every(write => Object.keys(write).length === 1 && Object.hasOwn(write, KEY)));
      if (change === "late chapter") {
        const chapter = await h.send("chapter", { courseId: "102", href: SIGNED_CHAPTER }, sender);
        assert.equal(chapter.status, "ok");
        assert.equal(chapter.opened, true);
        assert.deepEqual(h.updates, [{ tabId: 7, url: SIGNED_CHAPTER }]);
        assert.deepEqual(h.storage, before);
      } else {
        assert.equal((await h.send("noContent", fields, sender)).reason, "top_gate");
        assert.deepEqual(h.storage, before);
        assert.equal(h.writes.length, 2);
        assert.equal(h.updates.length, 0);
      }
    });
  }
});

test("noContent: document replacement during storage reads or writes never redirects", async t => {
  for (const boundary of ["read", "write"]) {
    await t.test(boundary, async st => {
      const h = noContentHarness(st, {
        getHook({ gets, tabs }) {
          if (boundary === "read" && gets === 2) tabs.get(7)[1].documentId = "replacement";
        },
        setHook({ tabs }) {
          if (boundary === "write") tabs.get(7)[1].documentId = "replacement";
        }
      });
      const before = clone(h.storage);
      const reply = await h.send("noContent", {
        courseId: "102", reason: "noChapters"
      }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "document_changed");
      assert.equal(h.updates.length, 0);
      assert.equal(h.writes.length, boundary === "read" ? 0 : 1);
      if (boundary === "read") assert.deepEqual(h.storage, before);
      assert.deepEqual(h.storage[EXCLUDED], before[EXCLUDED]);
    });
  }
});

test("noContent: lookup-time state replacement is checked after provenance and before each action", async t => {
  for (const reads of [2, 4, 5]) {
    await t.test("lookup after read " + reads, async st => {
      const newer = {
        startedAt: NOW, fromCourseId: "102", attemptedCourseIds: ["101", "102", "103"],
        selectedCourseId: "103", ownerTabId: 7, phase: "opening"
      };
      let h;
      let changed = false;
      h = noContentHarness(st, {
        lookupHook() {
          if (h && h.gets === reads && !changed) {
            changed = true;
            h.storage[KEY].pending = clone(newer);
          }
        }
      });
      const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
      assert.ok(changed, "The targeted provenance lookup ran");
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "no_content_state_changed");
      assert.deepEqual(h.storage[KEY].pending, newer);
      assert.equal(h.writes.length, reads === 2 ? 0 : 1);
      assert.equal(h.updates.length, 0);
      assert.deepEqual(h.storage[EXCLUDED], ["101", "888"]);
    });
  }
});

test("noContent: compensation restores prior receipt and bounded histories while preserving additions", async t => {
  const portal = noContentHarness(t, {
    tabs: { 7: portalFrames() },
    storage: { [KEY]: state({ openReceipt: null }), [EXCLUDED]: ["101", "888"] }
  });
  assert.equal((await portal.send("claim", { courseId: "102" }, portal.sender(7, 1))).claimed, true);
  assert.equal((await portal.send("open", {
    courseId: "102", href: wrapper("102")
  }, portal.sender(7, 1))).opened, true);
  portal.storage[KEY].deferredCourses = Array.from({ length: 256 }, (_, i) => ({
    courseId: String(i + 2000), at: NOW, reason: "stalled"
  }));
  portal.storage[KEY].terminalReceipts = Array.from({ length: 128 }, (_, i) => ({
    tabId: i, documentId: "prior-" + i, courseId: String(i + 2000), at: NOW, reason: "stalled"
  }));
  const previous = clone(portal.storage);
  const addedDeferred = { courseId: "900", at: NOW, reason: "stalled" };
  const addedReceipt = { tabId: 9, documentId: "concurrent", courseId: "900", at: NOW, reason: "stalled" };
  const h = noContentHarness(t, {
    storage: portal.storage,
    contentGateHook(request) {
      if (request.count === 2) {
        request.storage[KEY].deferredCourses.push(addedDeferred);
        request.storage[KEY].terminalReceipts.push(addedReceipt);
        request.storage[EXCLUDED].push("999");
      }
      return { ...confirmedNoContent(request), confirmedEmpty: request.count === 1 };
    }
  });
  const sender = h.sender(7, 1);
  const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, sender);
  assert.equal(reply.status, "hold");
  assert.equal(reply.reason, "content_gate");
  assert.equal(h.writes.length, 2);
  assert.equal(h.updates.length, 0);
  assert.deepEqual(h.storage[KEY].pending, previous[KEY].pending);
  assert.deepEqual(h.storage[KEY].openReceipt, previous[KEY].openReceipt);
  assert.deepEqual(h.storage[KEY].deferredCourses, [...previous[KEY].deferredCourses.slice(1), addedDeferred]);
  assert.deepEqual(h.storage[KEY].terminalReceipts, [...previous[KEY].terminalReceipts.slice(1), addedReceipt]);
  assert.deepEqual(h.storage[EXCLUDED], ["101", "888", "999"]);
  assert.ok(h.writes.every(write => !Object.hasOwn(write, EXCLUDED)));
  assert.equal((await h.send("chapter", { courseId: "102", href: SIGNED_CHAPTER }, sender)).opened, true);
});

test("noContent: compensation leaves newer selections and replacement documents untouched", async t => {
  for (const change of ["gate selection", "lookup selection", "lookup document"]) {
    await t.test(change, async st => {
      let h;
      let changed = false;
      const newer = {
        startedAt: NOW, fromCourseId: "102", attemptedCourseIds: ["101", "102", "103"],
        selectedCourseId: "103", ownerTabId: 7, phase: "opening"
      };
      h = noContentHarness(st, {
        contentGateHook(request) {
          if (request.count === 2 && change === "gate selection") {
            changed = true;
            request.storage[KEY].pending = clone(newer);
          }
          return { ...confirmedNoContent(request), confirmedEmpty: request.count === 1 };
        },
        lookupHook({ tabs }) {
          if (h && h.gets === 5 && !changed && change !== "gate selection") {
            changed = true;
            if (change === "lookup selection") h.storage[KEY].pending = clone(newer);
            else tabs.get(7)[1].documentId = "replacement-catalog";
          }
        }
      });
      const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
      assert.ok(changed);
      assert.equal(reply.status, "hold");
      assert.equal(h.writes.length, 1, "Skip compensation when ownership or provenance changed");
      assert.equal(h.updates.length, 0);
      if (change !== "lookup document") assert.deepEqual(h.storage[KEY].pending, newer);
      else assert.equal(h.tabs.get(7)[1].documentId, "replacement-catalog");
      assert.deepEqual(h.storage[EXCLUDED], ["101", "888"]);
    });
  }
});

test("noContent: navigation events guard the last mutation, navigation and compensation reads", async t => {
  for (const boundary of ["mutation", "navigation", "compensation"]) {
    for (const document of ["child", "top"]) {
      await t.test(boundary + ": " + document, async st => {
        let changed = false;
        const h = noContentHarness(st, {
          contentGateHook(request) {
            return { ...confirmedNoContent(request), confirmedEmpty: boundary !== "compensation" || request.count === 1 };
          },
          getHook({ gets, tabs }) {
            if (!changed && gets === (boundary === "mutation" ? 3 : 6)) {
              changed = true;
              const frames = tabs.get(7);
              if (document === "child") frames[1].documentId = "replacement-child";
              else {
                frames[0].documentId = "replacement-top";
                frames[1].parentDocumentId = "replacement-top";
              }
            }
          }
        });
        const reply = await h.send("noContent", { courseId: "102", reason: "noChapters" }, h.sender(7, 1));
        assert.ok(changed);
        assert.equal(reply.status, "hold");
        assert.equal(reply.reason, boundary === "compensation" ? "content_gate" : "document_changed");
        assert.equal(h.writes.length, boundary === "mutation" ? 0 : 1);
        assert.equal(h.updates.length, 0);
        assert.deepEqual(h.storage[EXCLUDED], ["101", "888"]);
      });
    }
  }
});

test("claim belongs to the owner's real portal, is durable and succeeds exactly once", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames(), 8: portalFrames() },
    storage: { [KEY]: state(), [EXCLUDED]: ["101", "103"] }
  });
  assert.equal((await h.send("claim", { courseId: "102" }, h.sender(8, 1))).claimed, false);
  for (const courseId of ["101", "103", "0", "-1", "1e2", "https://outside.invalid",
    "9".repeat(33), null, {}, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await h.send("claim", { courseId }, h.sender(7, 1))).claimed, false);
  }
  const reply = await h.send("claim", {
    courseId: "000102", url: "https://outside.invalid/", ownerTabId: 8
  }, h.sender(7, 1));
  assert.equal(reply.claimed, true);
  assert.deepEqual(reply.pending, {
    startedAt: NOW, fromCourseId: "101", attemptedCourseIds: ["101", "102"],
    selectedCourseId: "102", ownerTabId: 7, phase: "opening"
  });
  assert.equal(h.storage[KEY].pending.selectedCourseId, "102");
  assert.equal((await h.send("claim", { courseId: "102" }, h.sender(7, 1))).claimed, false);
  assert.equal((await h.send("claim", { courseId: "104" }, h.sender(7, 1))).claimed, false);
  assert.equal(h.updates.length, 0, "The frontend owns the normal course href navigation");
});

test("wrapper cannot confirm arrival; selected study may arrive in the same tab or a new tab", async t => {
  for (const selectedTab of [7, 8]) {
    await t.test(`selected tab ${selectedTab}`, async st => {
      const h = harness(st, {
        tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] }
      });
      await h.send("claim", { courseId: 102 }, h.sender(7, 1));
      h.setFrames(selectedTab, [frame(0, -1, wrapper("102"), "wrapper")]);
      assert.equal((await h.send("status", {}, h.sender(selectedTab))).pending.ownerTabId, 7);
      assert.equal((await h.send("arrived", { courseId: "102" }, h.sender(selectedTab))).status, "hold");
      assert.notEqual(h.storage[KEY].pending, null);
      h.setFrames(selectedTab, [frame(0, -1, study("103"), "wrong-study")]);
      assert.equal((await h.send("arrived", { courseId: "102" }, h.sender(selectedTab))).arrived, false);
      h.setFrames(selectedTab, [frame(0, -1, study("102"), "selected-study")]);
      const arrived = await h.send("arrived", { courseId: "999" }, h.sender(selectedTab));
      assert.equal(arrived.arrived, true);
      assert.equal(arrived.pending, null);
      assert.deepEqual(h.storage[EXCLUDED], ["101"]);
      assert.equal((await h.send("arrived", {}, h.sender(selectedTab))).arrived, false);
    });
  }
});

test("duplicate face is durable across restart and cannot revoke an outstanding selection", async t => {
  const h = harness(t);
  const first = await h.send("face");
  h.advance(1000);
  const second = await h.send("face");
  assert.equal(second.duplicate, true);
  assert.deepEqual(second.pending, first.pending);
  assert.equal(h.updates.length, 1);
  assert.equal(h.writes.length, 2);
  const restarted = harness(t, { storage: h.storage, now: NOW + 1000 });
  assert.equal((await restarted.send("face")).duplicate, true);
  assert.equal(restarted.updates.length, 0);
  h.setFrames(7, portalFrames());
  await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  h.setFrames(8, [frame(0, -1, study("101"), "other-document")]);
  const repeated = await h.send("face", {}, h.sender(8));
  assert.equal(repeated.pending.selectedCourseId, "102");
  assert.equal(repeated.pending.ownerTabId, 7);
  assert.equal(h.updates.length, 1);
});

test("a newly blocked selected course retains attempts and moves ownership to its actual tab", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] }
  });
  await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  h.advance(1234);
  h.setFrames(8, [frame(0, -1, study("102"), "selected-course")]);
  const reply = await h.send("face", { courseId: "999" }, h.sender(8));
  assert.deepEqual(reply.skippedCourseIds, ["101", "102"]);
  assert.deepEqual(h.storage[EXCLUDED], ["101"]);
  assert.deepEqual(reply.pending, {
    startedAt: NOW, fromCourseId: "102", attemptedCourseIds: ["101", "102"],
    selectedCourseId: null, ownerTabId: 8, phase: "selecting"
  });
  h.setFrames(8, portalFrames());
  assert.equal((await h.send("claim", { courseId: "101" }, h.sender(8, 1))).claimed, false);
  h.setFrames(9, [frame(0, -1, study("102"), "late-arrival")]);
  assert.equal((await h.send("arrived", {}, h.sender(9))).arrived, false);
  assert.notEqual(h.storage[KEY].pending, null);
});

test("empty: repeated owner scans preserve selecting state without writes or renewed timestamps",
  async t => {
    const initial = state({ openReceipt: null });
    initial.pending.startedAt -= 60 * 1000;
    initial.pending.attemptedCourseIds.push("104");
    const h = harness(t, {
      tabs: { 7: portalFrames() }, storage: { [KEY]: initial, [EXCLUDED]: ["101"] }
    });
    const before = clone(h.storage);
    for (const frameId of [0, 1, 1]) {
      h.advance(30 * 1000);
      const reply = await h.send("empty", {}, h.sender(7, frameId));
      assert.equal(reply.status, "ok");
      assert.equal(reply.waiting, true);
      assert.equal(reply.terminal, false);
      assert.deepEqual(reply.pending, before[KEY].pending);
      assert.deepEqual(h.storage, before);
      assert.equal(h.writes.length, 0, "An empty scan does not persist unchanged state");
    }
    assert.equal(h.updates.length, 0);
    assert.equal(h.gateRequests.length, 0);
  });

test("empty: late cards retain exclusion, deferral and attempt filters before normal claim and open",
  async t => {
    const initial = state({
      openReceipt: null,
      deferredCourses: [{ courseId: "103", at: NOW, reason: "stalled" }]
    });
    initial.pending.attemptedCourseIds.push("104");
    const h = harness(t, {
      tabs: { 7: portalFrames() }, storage: { [KEY]: initial, [EXCLUDED]: ["101", "888"] }
    });
    const sender = h.sender(7, 1);
    const before = clone(h.storage);
    const empty = await h.send("empty", {}, sender);
    assert.equal(empty.waiting, true);
    assert.equal(empty.terminal, false);
    h.advance(45 * 1000);
    for (const courseId of ["101", "888", "103", "104"]) {
      const blocked = await h.send("claim", { courseId }, sender);
      assert.equal(blocked.status, "hold");
      assert.equal(blocked.claimed, false);
      assert.equal(blocked.reason, "claim");
      assert.deepEqual(blocked.pending, before[KEY].pending);
    }
    assert.deepEqual(h.storage, before);
    assert.equal(h.writes.length, 0);
    assert.equal(h.updates.length, 0);
    const claimed = await h.send("claim", { courseId: "000102" }, sender);
    assert.equal(claimed.status, "ok");
    assert.equal(claimed.claimed, true);
    assert.deepEqual(claimed.pending, {
      ...before[KEY].pending, attemptedCourseIds: ["101", "104", "102"],
      selectedCourseId: "102", phase: "opening"
    });
    const opened = await h.send("open", { courseId: "102", href: wrapper("102") }, sender);
    assert.equal(opened.status, "ok");
    assert.equal(opened.opened, true);
    assert.deepEqual(opened.pending, claimed.pending);
    assert.deepEqual(opened.excludedCourseIds, ["101", "888"]);
    assert.deepEqual(opened.deferredCourseIds, ["103"]);
    assert.deepEqual(h.storage[KEY].deferredCourses, before[KEY].deferredCourses);
    assert.equal(h.storage[KEY].openReceipt.phase, "opened");
    assert.deepEqual(h.updates, [{ tabId: 7, url: wrapper("102") }]);
  });

test("empty: other owners and opening phases hold without changing state or open receipts",
  async t => {
    for (const phase of ["selecting", "opening"]) {
      await t.test(phase, async st => {
        const h = harness(st, {
          tabs: { 7: portalFrames(), 8: portalFrames() },
          storage: { [KEY]: state({ openReceipt: null }), [EXCLUDED]: ["101"] }
        });
        if (phase === "opening") {
          assert.equal((await h.send("claim", { courseId: "102" }, h.sender(7, 1))).claimed, true);
          assert.equal((await h.send("open", {
            courseId: "102", href: wrapper("102")
          }, h.sender(7, 1))).opened, true);
          assert.equal(h.storage[KEY].openReceipt.phase, "opened");
        }
        const before = clone(h.storage);
        const writes = h.writes.length;
        const updates = h.updates.length;
        for (const tabId of phase === "selecting" ? [8] : [7, 8]) {
          const reply = await h.send("empty", {}, h.sender(tabId, 1));
          assert.equal(reply.status, "hold");
          assert.notEqual(reply.waiting, true);
          assert.notEqual(reply.terminal, true);
          assert.deepEqual(reply.pending, before[KEY].pending);
          assert.deepEqual(h.storage, before);
          assert.equal(h.writes.length, writes);
          assert.equal(h.updates.length, updates);
        }
      });
    }
  });

test("empty: without pending stays terminal and never starts navigation for late cards", async t => {
  for (const [name, storage] of [
    ["uninitialized", {}],
    ["cleared", { [KEY]: state({ pending: null, openReceipt: null }), [EXCLUDED]: ["101"] }]
  ]) {
    await t.test(name, async st => {
      const h = harness(st, { tabs: { 7: portalFrames() }, storage });
      const sender = h.sender(7, 1);
      const reply = await h.send("empty", {}, sender);
      assert.equal(reply.status, "ok");
      assert.equal(reply.terminal, true);
      assert.notEqual(reply.waiting, true);
      assert.equal(reply.pending, null);
      const before = clone(h.storage);
      const writes = h.writes.length;
      h.advance(1000);
      assert.equal((await h.send("empty", {}, sender)).terminal, true);
      assert.equal((await h.send("claim", { courseId: "102" }, sender)).claimed, false);
      assert.equal((await h.send("open", {
        courseId: "102", href: wrapper("102")
      }, sender)).opened, false);
      assert.deepEqual(h.storage, before);
      assert.equal(h.writes.length, writes);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("empty: repeated waits still expire at the original ten-minute deadline", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames() },
    storage: { [KEY]: state({ openReceipt: null }), [EXCLUDED]: ["101"] }
  });
  const before = clone(h.storage);
  const sender = h.sender(7, 1);
  for (const elapsed of [1, 5 * 60 * 1000, 5 * 60 * 1000 - 2]) {
    h.advance(elapsed);
    const waiting = await h.send("empty", {}, sender);
    assert.equal(waiting.waiting, true);
    assert.equal(waiting.terminal, false);
    assert.deepEqual(waiting.pending, before[KEY].pending);
    assert.deepEqual(h.storage, before);
    assert.equal(h.writes.length, 0);
  }
  h.advance(1);
  const expired = await h.send("empty", {}, sender);
  assert.equal(expired.status, "ok");
  assert.equal(expired.terminal, true);
  assert.notEqual(expired.waiting, true);
  assert.equal(expired.pending, null);
  assert.equal(h.storage[KEY].pending, null);
  assert.equal(h.storage[KEY].openReceipt, null);
  assert.deepEqual(h.storage[EXCLUDED], ["101"]);
  assert.equal(h.writes.length, 1, "Expiry is durably cleared once");
  assert.equal((await h.send("claim", { courseId: "102" }, sender)).claimed, false);
  assert.equal((await h.send("empty", {}, sender)).terminal, true);
  assert.equal(h.writes.length, 1);
  assert.equal(h.updates.length, 0);
});

test("empty: waiting retains the last permitted claim and the maximum attempt limit", async t => {
  for (const count of [31, 32]) {
    await t.test(String(count) + " previous attempts", async st => {
      const initial = state({ openReceipt: null });
      initial.pending.attemptedCourseIds = ["101",
        ...Array.from({ length: count - 1 }, (_, i) => String(i + 200))];
      const h = harness(st, {
        tabs: { 7: portalFrames() }, storage: { [KEY]: initial, [EXCLUDED]: ["101"] }
      });
      const sender = h.sender(7, 1);
      const before = clone(h.storage);
      for (let scan = 0; scan < 2; scan += 1) {
        h.advance(1000);
        assert.equal((await h.send("empty", {}, sender)).waiting, true);
        assert.deepEqual(h.storage, before);
        assert.equal(h.writes.length, 0);
      }
      const claimed = await h.send("claim", { courseId: "102" }, sender);
      if (count === 31) {
        assert.equal(claimed.claimed, true);
        assert.deepEqual(claimed.pending, {
          ...before[KEY].pending,
          attemptedCourseIds: [...before[KEY].pending.attemptedCourseIds, "102"],
          selectedCourseId: "102", phase: "opening"
        });
      } else {
        assert.equal(claimed.claimed, false);
        assert.equal(claimed.terminal, true);
        assert.equal(claimed.reason, "attempt_limit");
        assert.equal(claimed.pending, null);
        assert.equal(h.storage[KEY].pending, null);
      }
      assert.deepEqual(h.storage[EXCLUDED], ["101"]);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("pending expires durably and a late arrival cannot resurrect it", async t => {
  const pending = state();
  pending.pending.selectedCourseId = "102";
  pending.pending.attemptedCourseIds.push("102");
  pending.pending.phase = "opening";
  const h = harness(t, {
    tabs: { 7: portalFrames(), 8: [frame(0, -1, study("102"))] },
    storage: { [KEY]: pending, [EXCLUDED]: ["101"] }
  });
  h.advance(10 * 60 * 1000);
  assert.equal((await h.send("status", {}, h.sender(7, 1))).pending, null);
  assert.equal(h.storage[KEY].pending, null);
  assert.equal((await h.send("arrived", {}, h.sender(8))).arrived, false);
});

test("storage read and write failures prevent navigation and never grant a claim", async t => {
  for (const failure of ["getFails", "setFails"]) {
    for (const action of ["face", "portal", "claim", "arrived", "empty"]) {
      await t.test(`${action}: ${failure}`, async st => {
        const isPortal = ["portal", "claim", "empty"].includes(action);
        const initial = state();
        if (action === "empty") delete initial.openReceipt;
        if (action === "arrived") {
          initial.pending.selectedCourseId = "102";
          initial.pending.attemptedCourseIds.push("102");
          initial.pending.phase = "opening";
        }
        const h = harness(st, {
          tabs: { 7: isPortal ? portalFrames() : [frame(0, -1, study(
            action === "arrived" ? "102" : "104"))] },
          storage: { [KEY]: initial, [EXCLUDED]: ["101"] },
          [failure]: true
        });
        const before = clone(h.storage);
        const reply = await h.send(action, { courseId: "102" },
          h.sender(7, isPortal ? 1 : 0));
        assert.equal(reply.status, "unavailable");
        assert.notEqual(reply.claimed, true);
        assert.deepEqual(h.storage, before);
        assert.equal(h.updates.length, 0);
        h.controls[failure] = false;
        assert.equal((await h.send("status", {}, h.sender())).status, "ok",
          "A failure must not poison the serial queue");
      });
    }
  }
});

test("browser failures reject the sender without storage side effects", async t => {
  for (const flag of ["lookupError", "lookupThrows"]) {
    await t.test(flag, async st => {
      const h = harness(st, { [flag]: true });
      assert.equal((await h.send("face")).status, "hold");
      assert.equal(h.gets, 0);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("a document replaced during storage reads cannot mutate state", async t => {
  const h = harness(t, {
    getHook({ tabs }) { tabs.get(7)[0].documentId = "replacement"; }
  });
  const reply = await h.send("face");
  assert.equal(reply.status, "hold");
  assert.equal(h.writes.length, 0);
  assert.equal(h.updates.length, 0);
});

test("a document replaced during persistence is never redirected", async t => {
  const h = harness(t, {
    setHook({ tabs }) { tabs.get(7)[0].documentId = "replacement"; }
  });
  assert.equal((await h.send("face")).status, "hold");
  assert.equal(h.updates.length, 0);
  assert.deepEqual(h.storage[KEY].skippedCourseIds, ["101"],
    "The completed write retains the temporary face deferral");
  assert.equal(h.storage[EXCLUDED], undefined);
});

test("a portal document replaced during persistence receives no successful claim", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] },
    setHook({ tabs }) { tabs.get(7)[1].documentId = "replacement"; }
  });
  const reply = await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  assert.equal(reply.status, "hold");
  assert.notEqual(reply.claimed, true);
  assert.equal(h.storage[KEY].pending.selectedCourseId, "102",
    "A completed durable selection is retained rather than granting a second claim");
});

test("study return recovery: a failed face return retries once after backoff", async t => {
  const h = studyReturnHarness(t, "face", { updateFails: true });
  const reply = await h.send("face");
  assert.equal(reply.status, "unavailable");
  assert.equal(reply.reason, "navigation");
  assert.deepEqual(h.storage[KEY].skippedCourseIds, ["101"]);
  assert.deepEqual(h.storage[EXCLUDED], ["888"]);
  assert.equal(h.storage[KEY].pending.ownerTabId, 7);
  const pending = clone(h.storage[KEY].pending);
  const receiptAt = h.storage[KEY].faceReceipts[0].at;
  assert.equal(h.storage[KEY].faceReceipts[0].returnRecovery.attempts, 1);
  h.controls.updateFails = false;
  assert.equal((await h.send("face")).reason, "navigation_retry_wait");
  h.advance(10000);
  assert.equal((await h.send("face")).duplicate, true);
  assert.equal(h.updates.length, 1);
  assert.deepEqual(h.storage[KEY].pending, pending);
  assert.equal(h.storage[KEY].faceReceipts.length, 1);
  assert.equal(h.storage[KEY].faceReceipts[0].at, receiptAt);
  assert.equal(h.storage[KEY].faceReceipts[0].returnRecovery, undefined);
  await h.send("face");
  assert.equal(h.calls.filter(call => call === "update").length, 2);
});

test("study return recovery: a failed advance preserves its receipt and retries after restart", async t => {
  const h = studyReturnHarness(t, "advance", { updateFails: true });
  const fields = { reason: "courseCompleted" };
  assert.equal((await h.send("advance", fields)).reason, "navigation");
  const pending = clone(h.storage[KEY].pending);
  const receiptAt = h.storage[KEY].terminalReceipts[0].at;
  const deferred = clone(h.storage[KEY].deferredCourses);
  const restarted = studyReturnHarness(t, "advance", {
    storage: h.storage, now: NOW + 10000
  });
  const reply = await restarted.send("advance", fields);
  assert.equal(reply.status, "ok");
  assert.equal(reply.duplicate, true);
  assert.equal(restarted.updates.length, 1);
  assert.deepEqual(restarted.storage[KEY].pending, pending);
  assert.deepEqual(restarted.storage[KEY].deferredCourses, deferred);
  assert.equal(restarted.storage[KEY].terminalReceipts[0].at, receiptAt);
  assert.equal(restarted.storage[KEY].terminalReceipts[0].returnRecovery, undefined);
  await restarted.send("advance", fields);
  assert.equal(restarted.updates.length, 1);
});

test("study return recovery: a visible face prompt exits before the playback driver stops", async t => {
  const h = studyReturnHarness(t, "face", {
    updateFails: true,
    gateHook: ({ tabs }) => ({
      ...studyReturnGate("face", tabs), playbackStopped: false, playbackStopReason: null
    })
  });
  assert.equal((await h.send("face")).reason, "navigation");
  h.advance(10000);
  h.controls.updateFails = false;
  assert.equal((await h.send("face")).status, "ok");
  assert.equal(h.updates.length, 1);
});

function studyReturnGate(action, tabs) {
  return {
    allowed: true, page: tabs.get(7)[0].url, courseId: "101",
    playbackStopped: true,
    playbackStopReason: action === "face" ? "faceCaptureCourse" : "courseCompleted",
    faceRequired: action === "face", homeworkPending: false, returnAllowed: true
  };
}

function studyReturnHarness(t, action, options = {}) {
  return harness(t, {
    storage: { [KEY]: state({ pending: null, skippedCourseIds: [] }), [EXCLUDED]: ["888"] },
    gateHook: ({ tabs }) => studyReturnGate(action, tabs),
    ...options
  });
}

for (const action of ["face", "advance"]) {
  const fields = action === "advance" ? { reason: "courseCompleted" } : {};
  test("study return recovery: increasing clock preserves a readable pending record: " + action, async t => {
    let now = NOW;
    const h = studyReturnHarness(t, action, { updateFails: true, clockHook: () => now++ });
    assert.equal((await h.send(action, fields)).reason, "navigation");
    const receipt = studyReturnReceipt(h, action);
    assert.equal(receipt.returnRecovery.startedAt, h.storage[KEY].pending.startedAt);
    assert.equal((await h.send("status")).status, "ok");
    const restarted = studyReturnHarness(t, action, { storage: h.storage, now: now + 10000 });
    assert.equal((await restarted.send(action, fields)).status, "ok");
    assert.equal(restarted.updates.length, 1);
  });

  test("study return recovery: a transient read after reservation refunds unused budget: " + action,
    async t => {
      const h = studyReturnHarness(t, action, { updateFails: true });
      await h.send(action, fields);
      h.controls.updateFails = false;
      const original = clone(studyReturnReceipt(h, action).returnRecovery);
      for (let attempt = 0; attempt < 2; attempt++) {
        h.advance(10000);
        let reserved = false;
        h.controls.setHook = ({ value }) => {
          if (studyReturnReceipt({ storage: value }, action)?.returnRecovery) reserved = true;
        };
        h.controls.getHook = () => {
          if (reserved) { reserved = false; throw new Error("One transient read failure"); }
        };
        assert.equal((await h.send(action, fields)).reason, "storage_or_browser");
        h.controls.setHook = null;
        h.controls.getHook = null;
        assert.deepEqual(studyReturnReceipt(h, action).returnRecovery, original);
      }
      assert.equal(h.calls.filter(call => call === "update").length, 1);
      h.advance(10000);
      assert.equal((await h.send(action, fields)).status, "ok");
      assert.equal(h.updates.length, 1);
    });

  test("study return recovery: late content during the last read cancels dispatch: " + action, async t => {
    let late = false;
    const h = studyReturnHarness(t, action, { updateFails: true });
    await h.send(action, fields);
    const before = clone(studyReturnReceipt(h, action).returnRecovery);
    h.controls.updateFails = false;
    h.advance(10000);
    const gates = h.gateRequests.length;
    let reads = 0;
    h.controls.getHook = () => {
      if (h.gateRequests.length === gates + 2 && ++reads === 2) late = true;
    };
    h.controls.gateHook = ({ tabs }) => ({
      ...studyReturnGate(action, tabs), returnAllowed: !late
    });
    assert.equal((await h.send(action, fields)).reason, "top_gate");
    assert.equal(late, true);
    assert.equal(h.calls.filter(call => call === "update").length, 1);
    assert.deepEqual(studyReturnReceipt(h, action).returnRecovery, before);
  });
}

function studyReturnReceipt(h, action) {
  return h.storage[KEY][action === "face" ? "faceReceipts" : "terminalReceipts"].at(-1);
}

test("study return recovery: a reentered face course keeps the original selection deadline", async t => {
  const h = facePortal(t, { skippedCourseIds: ["101", "103"] });
  await h.send("retryFaces", {}, h.sender(7, 1));
  await h.send("claim", { courseId: "101" }, h.sender(7, 1));
  const original = clone(h.storage[KEY].pending);
  h.advance(15000);
  h.setFrames(7, [frame(0, -1, study("101"), "face-return-document")]);
  await h.send("arrived");
  h.controls.gateHook = ({ tabs }) => studyReturnGate("face", tabs);
  h.controls.updateFails = true;
  assert.equal((await h.send("face")).reason, "navigation");
  const pending = clone(h.storage[KEY].pending);
  assert.equal(pending.startedAt, original.startedAt);
  assert.deepEqual(pending.attemptedCourseIds, original.attemptedCourseIds);
  assert.deepEqual(pending.faceRetry, original.faceRetry);
  const retries = clone(h.storage[KEY].faceRetryAttempts);
  const restarted = studyReturnHarness(t, "face", {
    storage: h.storage, now: NOW + 25000,
    tabs: { 7: [frame(0, -1, study("101"), "face-return-document")] }
  });
  assert.equal((await restarted.send("face")).status, "ok");
  assert.equal(restarted.updates.length, 1);
  assert.deepEqual(restarted.storage[KEY].pending, pending);
  assert.deepEqual(restarted.storage[KEY].faceRetryAttempts, retries);
  assert.deepEqual((await restarted.send("status")).faceRetryCourseIds, ["103"]);
});

for (const action of ["face", "advance"]) {
  const fields = action === "advance" ? { reason: "courseCompleted" } : {};
  test("study return recovery: three actual attempts survive restarts: " + action, async t => {
    let h = studyReturnHarness(t, action, { updateFails: true });
    const pendingBefore = [];
    let calls = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (attempt > 1) {
        h = studyReturnHarness(t, action, {
          storage: h.storage, now: NOW + (attempt - 1) * 10000, updateFails: true
        });
      }
      assert.equal((await h.send(action, fields)).reason, "navigation");
      calls += h.calls.filter(call => call === "update").length;
      assert.equal(studyReturnReceipt(h, action).returnRecovery.attempts, attempt);
      pendingBefore.push(clone(h.storage[KEY].pending));
    }
    const next = studyReturnHarness(t, action, { storage: h.storage, now: NOW + 30000 });
    assert.equal((await next.send(action, fields)).reason, "navigation_attempt_limit");
    assert.equal(next.calls.filter(call => call === "update").length, 0);
    assert.equal(calls, 3);
    assert.deepEqual(pendingBefore[0], pendingBefore[2]);
  });

  for (const change of ["stop", "login risk", "face changed", "late content", "homework",
    "missing live gate", "wrong reason", "running", "course", "document", "parent",
    "new selection", "new owner", "exclusion", "expired"]) {
    // A live face prompt exits even before the driver stops; the top's allowed
    // field certifies user/login stops independently of the playback reason.
    if (action === "face" && ["wrong reason", "running"].includes(change)) continue;
    test("study return recovery: blocks " + change + ": " + action, async t => {
      const h = studyReturnHarness(t, action, { updateFails: true });
      await h.send(action, fields);
      h.controls.updateFails = false;
      h.advance(change === "expired" ? 600000 : 10000);
      const sender = h.sender();
      h.controls.gateHook = ({ tabs }) => {
        const reply = studyReturnGate(action, tabs);
        if (["stop", "login risk"].includes(change)) reply.allowed = false;
        if (change === "face changed") reply.faceRequired = action !== "face";
        if (change === "late content") reply.returnAllowed = false;
        if (change === "homework") reply.homeworkPending = true;
        if (change === "missing live gate") delete reply.returnAllowed;
        if (change === "wrong reason") reply.playbackStopReason = "userStopped";
        if (change === "running") reply.playbackStopped = false;
        return reply;
      };
      if (change === "course") h.tabs.get(7)[0].url = study("102");
      if (change === "document") h.tabs.get(7)[0].documentId = "replacement";
      if (change === "parent") h.tabs.get(7)[0].parentFrameId = 1;
      if (change === "new selection") {
        Object.assign(h.storage[KEY].pending, {
          selectedCourseId: "102", phase: "opening", attemptedCourseIds: ["101", "102"]
        });
      }
      if (change === "new owner") h.storage[KEY].pending.ownerTabId = 8;
      if (change === "exclusion") h.storage[EXCLUDED].push("101");
      const before = clone(h.storage);
      await h.send(action, fields, sender);
      assert.equal(h.calls.filter(call => call === "update").length, 1);
      assert.deepEqual(h.storage, before);
    });
  }

  for (const boundary of [1, 2]) {
    for (const change of ["stop", "late content", "new selection", "document", "navigation",
      "exclusion", "expired"]) {
      test(`study return recovery: gate ${boundary} rechecks ${change}: ${action}`, async t => {
        const h = studyReturnHarness(t, action, { updateFails: true });
        await h.send(action, fields);
        h.controls.updateFails = false;
        h.advance(10000);
        const offset = h.gateRequests.length;
        let changed = false;
        h.controls.gateHook = ({ tabs, count, storage }) => {
          const reply = studyReturnGate(action, tabs);
          if (!changed && count === offset + boundary) {
            changed = true;
            if (change === "stop") reply.allowed = false;
            if (change === "late content") reply.returnAllowed = false;
            if (change === "new selection") {
              Object.assign(storage[KEY].pending, {
                selectedCourseId: "102", phase: "opening", attemptedCourseIds: ["101", "102"]
              });
            }
            if (change === "document") tabs.get(7)[0].documentId = "replaced";
            if (change === "navigation") {
              h.emitNavigation("onBeforeNavigate", { tabId: 7, frameId: 0 });
            }
            if (change === "exclusion") storage[EXCLUDED].push("101");
            if (change === "expired") h.advance(600000);
          }
          return reply;
        };
        const reply = await h.send(action, fields);
        assert.equal(changed, true);
        assert.equal(reply.status, "hold");
        assert.equal(h.calls.filter(call => call === "update").length, 1);
        assert.equal(studyReturnReceipt(h, action).returnRecovery.attempts, 1);
        if (change === "new selection") assert.equal(h.storage[KEY].pending.selectedCourseId, "102");
        if (change === "exclusion") assert.ok(h.storage[EXCLUDED].includes("101"));
      });
    }
  }

  test("study return recovery: final-gate refusals refund unused attempts: " + action, async t => {
    const h = studyReturnHarness(t, action, { updateFails: true });
    await h.send(action, fields);
    h.controls.updateFails = false;
    h.controls.gateHook = ({ tabs, count }) => ({
      ...studyReturnGate(action, tabs), returnAllowed: count % 2 === 1
    });
    for (let denial = 0; denial < 2; denial++) {
      h.advance(10000);
      assert.equal((await h.send(action, fields)).reason, "top_gate");
      assert.equal(studyReturnReceipt(h, action).returnRecovery.attempts, 1);
      assert.equal(h.calls.filter(call => call === "update").length, 1);
    }
    h.controls.gateHook = ({ tabs }) => studyReturnGate(action, tabs);
    assert.equal((await h.send(action, fields)).status, "ok");
    assert.equal(h.calls.filter(call => call === "update").length, 2);
  });

  test("study return recovery: replacement during the final state read blocks navigation: " + action,
    async t => {
      const h = studyReturnHarness(t, action, { updateFails: true });
      await h.send(action, fields);
      h.controls.updateFails = false;
      h.advance(10000);
      const offset = h.gateRequests.length;
      let reads = 0;
      h.controls.getHook = ({ tabs }) => {
        if (h.gateRequests.length === offset + 2 && ++reads === 2) {
          tabs.get(7)[0].documentId = "last-read-replacement";
        }
      };
      assert.equal((await h.send(action, fields)).status, "hold");
      assert.equal(h.calls.filter(call => call === "update").length, 1);
      assert.equal(studyReturnReceipt(h, action).returnRecovery.attempts, 1);
    });

  test("study return recovery: success clears its marker while retaining a newer task: " + action,
    async t => {
      const h = studyReturnHarness(t, action, { updateFails: true });
      await h.send(action, fields);
      h.advance(10000);
      h.controls.updateFails = false;
      h.controls.updateHook = ({ tabs, storage }) => {
        Object.assign(storage[KEY].pending, {
          selectedCourseId: "102", phase: "opening", attemptedCourseIds: ["101", "102"]
        });
        tabs.get(7)[0].url += "#after-success";
        h.emitNavigation("onCommitted", { tabId: 7, frameId: 0 });
      };
      assert.equal((await h.send(action, fields)).status, "ok");
      assert.equal(h.storage[KEY].pending.selectedCourseId, "102");
      assert.equal(studyReturnReceipt(h, action).returnRecovery, undefined);
      assert.equal(h.calls.filter(call => call === "update").length, 2);
    });

  test("study return recovery: a gate timeout rejects late approval and releases the queue: " + action,
    async t => {
      const h = studyReturnHarness(t, action, { updateFails: true });
      await h.send(action, fields);
      h.controls.updateFails = false;
      h.advance(10000);
      const entered = deferred(), late = deferred();
      h.controls.gateHook = () => { entered.resolve(); return late.promise; };
      const operation = h.send(action, fields);
      await entered.promise;
      const queued = h.send("status");
      h.expireWorkerTimeout();
      assert.equal((await operation).reason, "top_gate");
      assert.equal((await queued).status, "ok");
      late.resolve(studyReturnGate(action, h.tabs));
      await Promise.resolve();
      assert.equal(h.calls.filter(call => call === "update").length, 1);
    });

  for (const failure of ["getFails", "setFails"]) {
    test("study return recovery: persistence failure never spends a navigation: " + action + ": " + failure,
      async t => {
        const h = studyReturnHarness(t, action, { updateFails: true });
        await h.send(action, fields);
        h.advance(10000);
        h.controls.updateFails = false;
        h.controls[failure] = true;
        const before = clone(h.storage);
        assert.equal((await h.send(action, fields)).status, "unavailable");
        assert.equal(h.calls.filter(call => call === "update").length, 1);
        assert.deepEqual(h.storage, before);
        h.controls[failure] = false;
        assert.equal((await h.send(action, fields)).status, "ok");
        assert.equal(h.calls.filter(call => call === "update").length, 2);
      });
  }
}

test("study return recovery: an advance during face arrival retains both attempt lists", async t => {
  const h = facePortal(t, { skippedCourseIds: ["101", "103"] });
  await h.send("retryFaces", {}, h.sender(7, 1));
  await h.send("claim", { courseId: "103" }, h.sender(7, 1));
  const original = clone(h.storage[KEY].pending);
  h.advance(1000);
  h.setFrames(7, [frame(0, -1, study("103"), "early-terminal")]);
  h.controls.updateFails = true;
  h.controls.gateHook = ({ tabs }) => ({
    ...studyReturnGate("advance", tabs), courseId: "103"
  });
  const reply = await h.send("advance", { reason: "courseCompleted" });
  assert.equal(reply.reason, "navigation");
  assert.equal(h.storage[KEY].pending.startedAt, original.startedAt);
  assert.deepEqual(h.storage[KEY].pending.attemptedCourseIds, original.attemptedCourseIds);
  assert.deepEqual(h.storage[KEY].pending.faceRetry, original.faceRetry);
});

test("study return recovery: the last permitted face reentry can recover its exit without a selection",
  async t => {
    const initial = state({ skippedCourseIds: ["101"], faceRetryAttempts: [{ courseId: "101", at: NOW }] });
    initial.pending.attemptedCourseIds = ["101", ...Array.from({ length: 30 }, (_, i) => String(200 + i))];
    initial.pending.faceRetry = { attemptedCourseIds: ["101"] };
    initial.pending.phase = "opening";
    initial.pending.selectedCourseId = "101";
    const h = studyReturnHarness(t, "face", {
      storage: { [KEY]: initial, [EXCLUDED]: ["888"] }, updateFails: true
    });
    assert.equal((await h.send("face")).reason, "navigation");
    assert.equal(h.storage[KEY].pending, null);
    const restarted = studyReturnHarness(t, "face", { storage: h.storage, now: NOW + 10000 });
    assert.equal((await restarted.send("face")).status, "ok");
    assert.equal(restarted.updates.length, 1);
    assert.equal(restarted.storage[KEY].pending, null);
    assert.equal(restarted.storage[KEY].faceRetryAttempts.length, 1);
  });

test("concurrent faces and claims serialize writes without losing IDs or double opening", async t => {
  const entered = deferred();
  const release = deferred();
  const h = harness(t, {
    tabs: { 7: [frame(0, -1, study("101"))], 8: [frame(0, -1, study("102"))] },
    async setHook({ sets }) {
      if (sets === 1) {
        entered.resolve();
        await release.promise;
      }
    }
  });
  const first = h.send("face", {}, h.sender(7));
  await entered.promise;
  const second = h.send("face", {}, h.sender(8));
  const duplicate = h.send("face", {}, h.sender(8));
  release.resolve();
  const replies = await Promise.all([first, second, duplicate]);
  assert.ok(replies.every(reply => reply.status === "ok"));
  assert.deepEqual(h.storage[KEY].skippedCourseIds, ["101", "102"]);
  assert.equal(h.storage[EXCLUDED], undefined);
  assert.deepEqual(h.storage[KEY].pending.attemptedCourseIds, ["101", "102"]);
  assert.equal(h.maxWrites, 1);
  assert.equal(h.updates.length, 2);
  h.setFrames(8, portalFrames());
  const claims = await Promise.all(["103", "103", "104"].map(courseId =>
    h.send("claim", { courseId }, h.sender(8, 1))));
  assert.equal(claims.filter(reply => reply.claimed).length, 1);
  assert.equal(h.storage[KEY].pending.selectedCourseId, "103");
  assert.equal(h.storage[KEY].pending.ownerTabId, 8);
});

test("status waits for in-flight mutation and returns committed state", async t => {
  const entered = deferred();
  const release = deferred();
  const h = harness(t, {
    async setHook({ sets }) {
      if (sets === 1) { entered.resolve(); await release.promise; }
    }
  });
  const face = h.send("face");
  await entered.promise;
  const status = h.send("status");
  release.resolve();
  await face;
  assert.deepEqual((await status).skippedCourseIds, ["101"]);
});

test("the attempt limit terminates switching while keeping temporary face deferrals", async t => {
  for (const [count, currentId] of [[31, "32"], [31, "33"], [32, "33"]]) {
    await t.test(`${count} previous attempts, blocked ${currentId}`, async st => {
      const pending = state();
      pending.pending.attemptedCourseIds = Array.from({ length: count }, (_, i) => String(i + 1));
      pending.pending.fromCourseId = "1";
      const h = harness(st, {
        tabs: { 7: [frame(0, -1, study(currentId))] },
        storage: { [KEY]: pending, [EXCLUDED]: ["101"] }
      });
      const reply = await h.send("face");
      assert.equal(reply.terminal, true);
      assert.equal(reply.reason, "attempt_limit");
      assert.equal(reply.pending, null);
      assert.ok(h.storage[KEY].skippedCourseIds.includes(currentId));
      assert.deepEqual(h.storage[EXCLUDED], ["101"]);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("exclusion capacity fails closed and receipt history stays bounded", async t => {
  await t.test("capacity", async st => {
    const all = Array.from({ length: 4096 }, (_, index) => String(index + 1));
    const h = harness(st, {
      tabs: { 7: [frame(0, -1, study("5000"))] },
      storage: { [KEY]: state({ skippedCourseIds: all }), [EXCLUDED]: all }
    });
    assert.equal((await h.send("face")).status, "unavailable");
    assert.deepEqual(h.storage[EXCLUDED], all);
    assert.equal(h.updates.length, 0);
  });
  await t.test("receipts", async st => {
    const previous = state({ pending: null });
    previous.faceReceipts = Array.from({ length: 128 }, (_, index) => ({
      tabId: index + 20, documentId: `old-${index}`, courseId: "101", at: NOW
    }));
    const h = harness(st, { storage: { [KEY]: previous, [EXCLUDED]: ["101"] } });
    assert.equal((await h.send("face")).status, "ok");
    assert.equal(h.storage[KEY].faceReceipts.length, 128);
  });
});

test("malformed state cannot produce an external redirect or an invalid pending claim", async t => {
  for (const raw of [null, [], "invalid", { version: 2 },
    { skippedCourseIds: "invalid" }, { faceReceipts: {} }]) {
    await t.test(JSON.stringify(raw), async st => {
      const h = harness(st, { storage: { [KEY]: raw } });
      const reply = await h.send("face");
      if (raw === null) assert.equal(reply.status, "ok", "Null is an uninitialized record");
      else {
        assert.equal(reply.status, "unavailable");
        assert.equal(h.updates.length, 0);
      }
    });
  }
});

test("open: a claimed cross-origin portal card navigates the entire owner tab once", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101", "888"] }
  });
  const portalSender = h.sender(7, 1);
  assert.equal((await h.send("claim", { courseId: "102" }, portalSender)).claimed, true);
  const reply = await h.send("open", { courseId: "102", href: wrapper("102") }, portalSender);
  assert.equal(reply.status, "ok");
  assert.equal(reply.opened, true);
  assert.deepEqual(reply.excludedCourseIds, ["101", "888"]);
  assert.deepEqual(h.updates, [{ tabId: 7, url: wrapper("102") }]);
  assert.equal(reply.pending.ownerTabId, 7);
  assert.equal(reply.pending.phase, "opening");
  assert.equal(Object.hasOwn(reply, "openReceipt"), false, "Provenance stays private");
  const requested = h.writes.find(write => write[KEY].openReceipt?.phase === "requested");
  assert.ok(requested, "Provenance is durable before navigation");
  assert.equal(requested[KEY].openReceipt.documentId, portalSender.documentId);
  assert.ok(requested[KEY].openReceipt.fingerprint.includes("portal-top"));
  assert.ok(h.calls.lastIndexOf("get") < h.calls.indexOf("update"));
  assert.equal(h.storage[KEY].openReceipt.phase, "opened");
  for (let repeat = 0; repeat < 3; repeat += 1) {
    const duplicate = await h.send("open", { courseId: 102, href: wrapper("102") }, portalSender);
    assert.equal(duplicate.opened, true);
    assert.equal(duplicate.duplicate, true);
  }
  const restarted = harness(t, {
    tabs: { 7: portalFrames() }, storage: h.storage
  });
  assert.equal((await restarted.send("open",
    { courseId: "102", href: wrapper("102") }, restarted.sender(7, 1))).opened, true);
  assert.equal(restarted.updates.length, 0);
  assert.equal(h.updates.length, 1);
});

test("open: exact course entry routes are accepted and other destinations are rejected", async t => {
  const allowed = [wrapper("102"), study("102"),
    "https://mooc2-ans.chaoxing.com/mycourse/stu?courseid=102",
    "https://mooc1.chaoxing.com/mycourse/studentstudycourse?COURSEID=000102"];
  const rejected = [
    "http://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=102",
    "https://mooc1.chaoxing.com.outside.invalid/visit/stucoursemiddle?courseid=102",
    "https://mooc1.xuexitong.com/visit/stucoursemiddle?courseid=102",
    wrapper("103"), wrapper("untrusted"), wrapper("0"),
    wrapper("102") + "&COURSEID=102", wrapper("102") + "&course%69d=103",
    wrapper("102") + "#", wrapper("102") + "#chapter",
    wrapper("102") + "&mode=exam", wrapper("102") + "&mode=%2565%2578%2561%256d",
    wrapper("102") + "&mode=%2525252565xam",
    wrapper("102").replace("https://", "https://user:secret@"),
    wrapper("102").replace(".com/", ".com:8443/"),
    wrapper("102").replace("stucoursemiddle?", "stucoursemiddle/?"),
    wrapper("102").replace("stucoursemiddle", "stucoursemiddle/next"),
    wrapper("102").replace("visit/stucoursemiddle", "mycourse/studentcourse"),
    "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=102",
    wrapper("102").replace("visit/stucoursemiddle", "mycourse/exam"),
    "/visit/stucoursemiddle?courseid=102", "//mooc1.chaoxing.com/visit/stucoursemiddle?courseid=102",
    "javascript:location.href='https://mooc1.chaoxing.com/'",
    " " + wrapper("102"), wrapper("102") + "\n",
    wrapper("102").replace("https://", "https:\\\\"), null, 102
  ];
  for (const [index, href] of [...allowed, ...rejected].entries()) {
    await t.test(`destination ${index + 1}`, async st => {
      const pending = state();
      pending.pending.selectedCourseId = "102";
      pending.pending.attemptedCourseIds.push("102");
      pending.pending.phase = "opening";
      const h = harness(st, {
        tabs: { 7: portalFrames() }, storage: { [KEY]: pending, [EXCLUDED]: ["101"] }
      });
      const reply = await h.send("open", { courseId: "102", href }, h.sender(7, 1));
      if (index < allowed.length) {
        assert.equal(reply.opened, true);
        assert.equal(h.updates.length, 1);
      } else {
        assert.equal(reply.status, "hold");
        assert.equal(reply.opened, false);
        assert.equal(h.updates.length, 0);
        assert.equal(h.writes.length, 0);
      }
    });
  }
});

test("open: ownership, durable selection, exclusions and sender provenance are mandatory", async t => {
  const cases = [
    ["no claim", () => {}],
    ["other owner tab", initial => { initial.pending.ownerTabId = 8; }],
    ["different selected ID", initial => {
      initial.pending.selectedCourseId = "103";
      initial.pending.attemptedCourseIds = ["101", "103"];
      initial.pending.phase = "opening";
    }],
    ["excluded selection", (initial, options) => { options.storage[EXCLUDED].push("102"); }],
    ["expired pending", (initial, options) => { options.now = NOW + 10 * 60 * 1000; }],
    ["attempt overflow", initial => {
      initial.pending.attemptedCourseIds = ["101", "102",
        ...Array.from({ length: 31 }, (_, i) => String(i + 200))];
    }],
    ["stale sender", (initial, options, sender) => { sender.documentId = "stale"; }],
    ["forged extension", (initial, options, sender) => { sender.id = "forged"; }],
    ["study page sender", (initial, options, sender) => {
      options.tabs[7] = [frame(0, -1, study("102"))];
      Object.assign(sender, {
        frameId: 0, url: study("102"), documentId: "doc-0", tab: { id: 7, url: study("102") }
      });
    }]
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, async st => {
      const initial = state();
      if (name !== "no claim") {
        initial.pending.selectedCourseId = "102";
        initial.pending.attemptedCourseIds.push("102");
        initial.pending.phase = "opening";
      }
      const options = {
        tabs: { 7: portalFrames() }, storage: { [KEY]: initial, [EXCLUDED]: ["101"] }
      };
      const sender = {
        id: EXTENSION, tab: { id: 7, url: PORTAL }, frameId: 1,
        url: LIST, documentId: "portal-list"
      };
      mutate(initial, options, sender);
      const h = harness(st, options);
      const reply = await h.send("open", { courseId: "102", href: wrapper("102") }, sender);
      assert.notEqual(reply.opened, true);
      assert.notEqual(reply.status, "ok");
      assert.equal(h.updates.length, 0);
    });
  }
});

test("open: a different URL or replacement portal cannot cause a second navigation", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] }
  });
  await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  await h.send("open", { courseId: "102", href: wrapper("102") }, h.sender(7, 1));
  for (const href of [study("102"), wrapper("102") + "&v=2", wrapper("103")]) {
    assert.equal((await h.send("open", { courseId: "102", href }, h.sender(7, 1))).opened, false);
  }
  const replacement = portalFrames();
  replacement[1].documentId = "replacement-portal";
  h.setFrames(7, replacement);
  assert.equal((await h.send("open",
    { courseId: "102", href: wrapper("102") }, h.sender(7, 1))).opened, false);
  assert.equal(h.updates.length, 1);
});

test("open: concurrent duplicate requests serialize and reserve only one navigation", async t => {
  const entered = deferred();
  const release = deferred();
  const h = harness(t, {
    tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] },
    async setHook({ value }) {
      if (value[KEY].openReceipt?.phase === "requested") {
        entered.resolve();
        await release.promise;
      }
    }
  });
  await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  const first = h.send("open", { courseId: "102", href: wrapper("102") }, h.sender(7, 1));
  await entered.promise;
  const duplicate = h.send("open", { courseId: "102", href: wrapper("102") }, h.sender(7, 1));
  const malicious = h.send("open", { courseId: "102", href: study("102") }, h.sender(7, 1));
  release.resolve();
  const replies = await Promise.all([first, duplicate, malicious]);
  assert.equal(replies[0].opened, true);
  assert.equal(replies[1].duplicate, true);
  assert.equal(replies[2].opened, false);
  assert.equal(h.updates.length, 1);
  assert.equal(h.maxWrites, 1);
});

test("open: provenance and live durable state are rechecked after the receipt write", async t => {
  for (const change of ["document", "ancestor", "exclusion", "selection", "expiry"]) {
    await t.test(change, async st => {
      let h;
      const initial = state();
      initial.pending.selectedCourseId = "102";
      initial.pending.attemptedCourseIds.push("102");
      initial.pending.phase = "opening";
      h = harness(st, {
        tabs: { 7: portalFrames() }, storage: { [KEY]: initial, [EXCLUDED]: ["101"] },
        setHook({ value, storage }) {
          if (change === "exclusion" && value[KEY].openReceipt?.phase === "requested") {
            storage[EXCLUDED].push("102");
          }
        },
        getHook({ gets, tabs, storage }) {
          if (gets !== 2) return;
          if (change === "document") tabs.get(7)[1].documentId = "replaced";
          if (change === "ancestor") tabs.get(7)[0].documentId = "replaced-top";
          if (change === "selection") {
            storage[KEY].pending = null;
            storage[KEY].openReceipt = null;
          }
          if (change === "expiry") h.advance(10 * 60 * 1000);
        }
      });
      const reply = await h.send("open", { courseId: "102", href: wrapper("102") }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.notEqual(reply.opened, true);
      assert.equal(h.updates.length, 0);
      if (change === "exclusion") assert.ok(reply.excludedCourseIds.includes("102"));
    });
  }
});

test("open: persistence and browser failures cannot turn replay into another navigation", async t => {
  for (const failure of ["read", "reserve", "result", "navigation"]) {
    await t.test(failure, async st => {
      const initial = state();
      initial.pending.selectedCourseId = "102";
      initial.pending.attemptedCourseIds.push("102");
      initial.pending.phase = "opening";
      const h = harness(st, {
        tabs: { 7: portalFrames() }, storage: { [KEY]: initial, [EXCLUDED]: ["101"] },
        getFails: failure === "read", updateFails: failure === "navigation",
        setHook({ value }) {
          const phase = value[KEY].openReceipt?.phase;
          if ((failure === "reserve" && phase === "requested") ||
              (failure === "result" && phase === "opened")) throw new Error("Synthetic write failure");
        }
      });
      const reply = await h.send("open", { courseId: "102", href: wrapper("102") }, h.sender(7, 1));
      assert.equal(reply.status, "unavailable");
      assert.notEqual(reply.opened, true);
      assert.equal(h.updates.length, failure === "result" ? 1 : 0);
      if (failure === "result" || failure === "navigation") {
        h.controls.updateFails = false;
        h.controls.setHook = undefined;
        const repeat = await h.send("open",
          { courseId: "102", href: wrapper("102") }, h.sender(7, 1));
        assert.equal(repeat.opened, false);
        assert.equal(repeat.duplicate, true);
        assert.equal(h.updates.length, failure === "result" ? 1 : 0);
        const restarted = harness(st, { tabs: { 7: portalFrames() }, storage: h.storage });
        const replay = await restarted.send("open",
          { courseId: "102", href: wrapper("102") }, restarted.sender(7, 1));
        assert.equal(replay.opened, false);
        assert.equal(replay.duplicate, true);
        assert.equal(restarted.updates.length, 0);
      }
    });
  }
});

test("open: receipt completion tolerates portal replacement and arrival clears the receipt", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] },
    setHook({ value, tabs }) {
      if (value[KEY].openReceipt?.phase === "opened") {
        tabs.set(7, [frame(0, -1, study("102"), "selected-course")]);
      }
    }
  });
  await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  assert.equal((await h.send("open",
    { courseId: "102", href: wrapper("102") }, h.sender(7, 1))).opened, true);
  const arrived = await h.send("arrived", {}, h.sender());
  assert.equal(arrived.arrived, true);
  assert.equal(h.storage[KEY].openReceipt, null);
});

test("wrapper status: stu and studentcourse are status-only and studentstudycourse keeps the prior boundary",
  async t => {
    for (const route of ["stu", "studentcourse", "studentstudycourse"]) {
      await t.test(route, async st => {
        const url = `https://mooc1.chaoxing.com/mycourse/${route}?courseid=102`;
        const h = harness(st, { tabs: { 7: [frame(0, -1, url)] } });
        assert.equal((await h.send("status")).status, "ok");
        for (const action of ["face", "arrived"]) {
          assert.equal((await h.send(action)).status, "hold");
        }
        assert.equal(h.updates.length, 0);
      });
    }
  });

test("wrapper status: the confirmed prefixed top wrapper preserves opening until a study page arrives",
  async t => {
    const h = harness(t, {
      tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] }
    });
    await h.send("claim", { courseId: "102" }, h.sender(7, 1));
    assert.equal((await h.send("open",
      { courseId: "102", href: wrapper("102") }, h.sender(7, 1))).opened, true);
    const actual = "https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu" +
      "?courseid=102&clazzid=202&cpi=fixture&enc=fixture&t=fixture&pageHeader=0";
    h.setFrames(7, [frame(0, -1, actual, "actual-top-wrapper")]);
    const reply = await h.send("status");
    assert.equal(reply.status, "ok");
    assert.equal(reply.pending.ownerTabId, 7);
    assert.equal(reply.pending.selectedCourseId, "102");
    assert.equal(reply.pending.phase, "opening");
    assert.equal(Object.hasOwn(reply, "currentCourseId"), false);
    for (const action of ["face", "arrived"]) {
      assert.equal((await h.send(action)).status, "hold");
    }
    assert.equal(h.storage[KEY].pending.selectedCourseId, "102");
    h.setFrames(8, [frame(0, -1, actual.replace("mooc2-ans.chaoxing.com", "mooc1.chaoxing.com"))]);
    assert.equal((await h.send("status", {}, h.sender(8))).status, "hold",
      "The prefixed wrapper allowance belongs only to the confirmed host");
    h.setFrames(7, [frame(0, -1, study("102"), "actual-chapter")]);
    assert.equal((await h.send("arrived")).arrived, true);
    assert.equal(h.storage[KEY].pending, null);
    assert.equal(h.updates.length, 1);
  });

test("chapter: certified top and prefixed catalog child preserve signed URLs and pending", async t => {
  for (const frameId of [0, 1]) {
    for (const href of [SIGNED_CHAPTER, transfer()]) {
      await t.test(`${frameId === 0 ? "top" : "child"} ${new URL(href).pathname}`, async st => {
        const h = harness(st, {
          tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] }
        });
        const before = clone(h.storage);
        assert.deepEqual(await h.send("chapter", { courseId: "102", href }, h.sender(7, frameId)),
          { status: "ok", opened: true });
        assert.deepEqual(h.updates, [{ tabId: 7, url: href }],
          "The entire supplied signature and transfer refer survive without reserialization");
        assert.deepEqual(h.storage, before);
        assert.equal(h.writes.length, 0);
        assert.equal(h.gateRequests.length, 2);
        const lastGate = h.calls.lastIndexOf("gate-result");
        assert.deepEqual(h.calls.slice(lastGate + 1), ["frames", "update", "frames"]);
        h.setFrames(7, [frame(0, -1, study("102"), "actual-study")]);
        assert.equal((await h.send("arrived")).arrived, true);
        assert.equal(h.storage[KEY].pending, null);
      });
    }
  }
});

test("chapter: reject unsafe targets, ambiguous parameters and mismatched nested identities", async t => {
  const invalid = [
    ["external", SIGNED_CHAPTER.replace("mooc1.chaoxing.com", "outside.invalid")],
    ["wrong platform host", SIGNED_CHAPTER.replace("mooc1.", "mooc2-ans.")],
    ["host suffix", SIGNED_CHAPTER.replace("mooc1.chaoxing.com", "mooc1.chaoxing.com.invalid")],
    ["http", SIGNED_CHAPTER.replace("https:", "http:")],
    ["relative", SIGNED_CHAPTER.replace("https://mooc1.chaoxing.com", "")],
    ["protocol relative", SIGNED_CHAPTER.replace("https:", "")],
    ["credentials", SIGNED_CHAPTER.replace("https://", "https://fixture:fixture@")],
    ["empty credentials", SIGNED_CHAPTER.replace("https://", "https://@")],
    ["default port", SIGNED_CHAPTER.replace(".com/", ".com:443/")],
    ["other port", SIGNED_CHAPTER.replace(".com/", ".com:8443/")],
    ["fragment", SIGNED_CHAPTER + "#chapter"],
    ["empty fragment", SIGNED_CHAPTER + "#"],
    ["whitespace", " " + SIGNED_CHAPTER],
    ["stripped newline", SIGNED_CHAPTER.replace("mooc1", "moo\nc1")],
    ["backslash", SIGNED_CHAPTER.replace("/mycourse/", "/mycourse\\")],
    ["trailing slash", SIGNED_CHAPTER.replace("studentstudy?", "studentstudy/?")],
    ["normalized path", SIGNED_CHAPTER.replace("/mycourse/", "/other/../mycourse/")],
    ["encoded path", SIGNED_CHAPTER.replace("studentstudy", "%73tudentstudy")],
    ["exam", SIGNED_CHAPTER + "&mode=exams"],
    ["encoded exam", SIGNED_CHAPTER + "&mode=%2565xam"],
    ["deeply escaped exam", SIGNED_CHAPTER + "&mode=%2525252565xam"],
    ["bad escape", SIGNED_CHAPTER + "&enc2=%zz"],
    ["oversize", SIGNED_CHAPTER + "&signature=" + "a".repeat(16384)],
    ["wrong course", SIGNED_CHAPTER.replace("courseId=102", "courseId=103")],
    ["wrong clazz", SIGNED_CHAPTER.replace("clazzid=202", "clazzid=203")],
    ["missing course", SIGNED_CHAPTER.replace("&courseId=102", "")],
    ["missing clazz", SIGNED_CHAPTER.replace("&clazzid=202", "")],
    ["noncanonical course", SIGNED_CHAPTER.replace("courseId=102", "courseId=00102")],
    ["noncanonical clazz", SIGNED_CHAPTER.replace("clazzid=202", "clazzid=00202")],
    ["zero clazz", SIGNED_CHAPTER.replace("clazzid=202", "clazzid=0")],
    ["duplicate course", SIGNED_CHAPTER + "&courseId=102"],
    ["case duplicate course", SIGNED_CHAPTER + "&COURSEID=103"],
    ["encoded duplicate clazz", SIGNED_CHAPTER + "&%63lazzid=202"],
    ["duplicate signature", SIGNED_CHAPTER + "&ENC=other"],
    ["study refer", SIGNED_CHAPTER + "&refer=https%3A%2F%2Foutside.invalid"],
    ["study mooc alias", SIGNED_CHAPTER + "&moocId=103"],
    ["transfer wrong mooc", transfer().replace("moocId=102", "moocId=103")],
    ["transfer wrong clazz", transfer().replace("clazzid=202", "clazzid=203")],
    ["transfer missing mooc", transfer().replace("moocId=102&", "")],
    ["transfer course alias", transfer() + "&courseId=103"],
    ["transfer duplicate mooc", transfer() + "&MooCID=102"],
    ["transfer duplicate refer", transfer() + "&REFER=" + encodeURIComponent(SIGNED_CHAPTER)],
    ["transfer duplicate time", transfer() + "&linkTime=1800000000000"],
    ["transfer ut", transfer().replace("&ut=s", "&ut=t")],
    ["transfer missing ut", transfer().replace("&ut=s", "")],
    ["transfer missing time", transfer().replace("&linkTime=1800000000000", "")],
    ["transfer invalid time", transfer().replace("1800000000000", "fixture")],
    ["transfer negative time", transfer().replace("1800000000000", "-1")],
    ["transfer unsafe integer", transfer().replace("1800000000000", "9007199254740992")],
    ["transfer missing refer", transfer().split("&refer=")[0]],
    ["nested external", transfer(SIGNED_CHAPTER.replace("mooc1.chaoxing.com", "outside.invalid"))],
    ["nested http", transfer(SIGNED_CHAPTER.replace("https:", "http:"))],
    ["nested credentials", transfer(SIGNED_CHAPTER.replace("https://", "https://fixture@"))],
    ["nested port", transfer(SIGNED_CHAPTER.replace(".com/", ".com:443/"))],
    ["nested fragment", transfer(SIGNED_CHAPTER + "#chapter")],
    ["nested exam", transfer(SIGNED_CHAPTER + "&mode=exams")],
    ["nested wrong path", transfer(SIGNED_CHAPTER.replace("studentstudy", "studentstudycourse"))],
    ["nested wrong course", transfer(SIGNED_CHAPTER.replace("courseId=102", "courseId=103"))],
    ["nested wrong clazz", transfer(SIGNED_CHAPTER.replace("clazzid=202", "clazzid=203"))],
    ["nested duplicate", transfer(SIGNED_CHAPTER + "&courseid=102")],
    ["recursive transfer", transfer(transfer())],
    ["overencoded refer", transfer(encodeURIComponent(SIGNED_CHAPTER))],
    ["non-string", { href: SIGNED_CHAPTER }]
  ];
  for (const [name, href] of invalid) {
    await t.test(name, async st => {
      const h = harness(st, {
        tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] }
      });
      const before = clone(h.storage);
      const reply = await h.send("chapter", { courseId: "102", href }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.notEqual(reply.opened, true);
      assert.equal(h.updates.length, 0);
      assert.deepEqual(h.storage, before);
    });
  }
});

test("chapter: require the certified wrapper identity and its live opening owner", async t => {
  const cases = [
    ["missing pending", h => { h.storage[KEY].pending = null; }],
    ["selecting", h => { h.storage[KEY] = state(); }],
    ["wrong selection", h => {
      h.storage[KEY].pending.selectedCourseId = "103";
      h.storage[KEY].pending.attemptedCourseIds.push("103");
    }],
    ["wrong owner", h => { h.storage[KEY].pending.ownerTabId = 8; }],
    ["expired", h => { h.advance(10 * 60 * 1000); }],
    ["excluded", h => { h.storage[EXCLUDED].push("102"); }],
    ["deferred", h => {
      h.storage[KEY].deferredCourses.push({ courseId: "102", at: NOW, reason: "stalled" });
    }],
    ["different course in top", h => {
      h.tabs.get(7)[0].url = CATALOG_TOP.replace("courseid=102", "courseid=103");
    }],
    ["different clazz in top", h => {
      h.tabs.get(7)[0].url = CATALOG_TOP.replace("clazzid=202", "clazzid=203");
    }],
    ["missing top clazz", h => {
      h.tabs.get(7)[0].url = CATALOG_TOP.replace("&clazzid=202", "");
    }],
    ["duplicate top clazz", h => { h.tabs.get(7)[0].url += "&clazzId=202"; }],
    ["study top", h => { h.tabs.get(7)[0].url = study("102"); }],
    ["catalog top", h => { h.tabs.get(7)[0].url = h.tabs.get(7)[1].url; }],
    ["portal top", h => { h.tabs.get(7)[0].url = PORTAL; }],
    ["unconfirmed wrapper host", h => {
      h.tabs.get(7)[0].url = CATALOG_TOP.replace("mooc2-ans.chaoxing.com", "mooc1.chaoxing.com");
    }],
    ["broken parent document", h => { h.tabs.get(7)[1].parentDocumentId = "other"; }],
    ["missing parent", h => { h.tabs.get(7)[1].parentFrameId = 99; }],
    ["external ancestor", h => {
      h.tabs.get(7)[1].parentFrameId = 2;
      h.tabs.get(7)[1].parentDocumentId = "external-parent";
      h.tabs.get(7).push(frame(2, 0, "https://outside.invalid/", "external-parent"));
    }],
    ["inactive child", h => { h.tabs.get(7)[1].documentLifecycle = "cached"; }]
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, async st => {
      const h = harness(st, {
        tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] }
      });
      mutate(h);
      const before = clone(h.storage);
      assert.equal((await h.send("chapter",
        { courseId: "102", href: transfer() }, h.sender(7, 1))).status, "hold");
      assert.equal(h.updates.length, 0);
      assert.equal(h.writes.length, 0);
      assert.deepEqual(h.storage, before);
    });
  }
  await t.test("forged sender and message scope", async st => {
    const h = harness(st, {
      tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] }
    });
    for (const overrides of [{ documentId: "forged" }, { id: "other-extension" },
      { url: "https://outside.invalid/" }, { tab: { id: 7, url: study("102") } }]) {
      assert.equal((await h.send("chapter", {
        courseId: "102", href: SIGNED_CHAPTER, ownerTabId: 7, allowed: true
      }, h.sender(7, 1, overrides))).status, "hold");
    }
    assert.equal((await h.send("chapter", { courseId: "103", href: SIGNED_CHAPTER },
      h.sender(7, 1))).status, "hold");
    assert.equal(h.updates.length, 0);
    assert.equal(h.writes.length, 0);
  });
});

test("chapter: face, advance and arrived remain restricted to top study documents", async t => {
  for (const topUrl of [CATALOG_TOP, study("102")]) {
    const frames = chapterFrames();
    frames[0].url = topUrl;
    const h = harness(t, {
      tabs: { 7: frames }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] }
    });
    const before = clone(h.storage);
    for (const action of ["face", "advance", "arrived"]) {
      const reply = await h.send(action, { reason: "stalled" }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "page");
    }
    assert.deepEqual(h.storage, before);
    assert.equal(h.gets, 0);
    assert.equal(h.updates.length, 0);
  }
});

test("chapter: top risk, missing receiver, stale replies and timeout block either live gate", async t => {
  const failures = [
    ["risk", () => ({ allowed: false, page: CATALOG_TOP })],
    ["missing reply", () => undefined],
    ["truthy flag", () => ({ allowed: "true", page: CATALOG_TOP })],
    ["child approval", () => ({ allowed: true, page: chapterFrames()[1].url })],
    ["stale page", () => ({ allowed: true, page: CATALOG_TOP + "&old=1" })],
    ["missing receiver", () => { throw new Error("Synthetic missing receiver"); }],
    ["timeout", null]
  ];
  for (const boundary of [1, 2]) {
    for (const [name, fail] of failures) {
      await t.test(`${boundary}: ${name}`, async st => {
        const entered = deferred();
        const release = deferred();
        const h = harness(st, {
          tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] },
          gateHook({ count }) {
            if (count !== boundary) return { allowed: true, page: CATALOG_TOP };
            if (fail) return fail();
            entered.resolve();
            return release.promise;
          }
        });
        const before = clone(h.storage);
        const operation = h.send("chapter", {
          courseId: "102", href: transfer(), allowed: true, gate: { allowed: true, page: CATALOG_TOP }
        }, h.sender(7, 1));
        if (!fail) {
          await entered.promise;
          const queued = h.send("status", {}, h.sender(7, 1));
          h.expireWorkerTimeout();
          assert.equal((await queued).status, "ok", "A stalled gate releases the message queue");
        }
        const reply = await operation;
        assert.equal(reply.status, "hold");
        assert.equal(reply.reason, "top_gate");
        release.resolve({ allowed: true, page: CATALOG_TOP });
        await Promise.resolve();
        assert.equal(h.updates.length, 0);
        assert.deepEqual(h.storage[KEY].pending, before[KEY].pending);
        assert.ok(h.gateRequests.every(request => request.target.frameId === 0));
      });
    }
  }
});

test("chapter: recertify document and parent chain across gates, reads and navigation", async t => {
  for (const boundary of ["read", "gate 1", "gate 2", "navigation"]) {
    for (const change of ["child", "top", "top URL", "parent"]) {
      await t.test(`${boundary}: ${change}`, async st => {
        const mutate = tabs => {
          const frames = tabs.get(7);
          if (change === "child") frames[1].documentId = "replacement-child";
          if (change === "top") {
            frames[0].documentId = "replacement-top";
            frames[1].parentDocumentId = "replacement-top";
          }
          if (change === "top URL") frames[0].url += "&new=1";
          if (change === "parent") frames[1].parentDocumentId = "unrelated";
        };
        const h = harness(st, {
          tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] },
          getHook({ gets, tabs }) { if (boundary === "read" && gets === 2) mutate(tabs); },
          async gateHook({ count, tabs }) {
            await Promise.resolve();
            if (boundary === `gate ${count}`) mutate(tabs);
            return { allowed: true, page: CATALOG_TOP };
          },
          async updateHook({ tabs }) {
            await Promise.resolve();
            if (boundary === "navigation") mutate(tabs);
          }
        });
        const before = clone(h.storage);
        const reply = await h.send("chapter", { courseId: "102", href: transfer() }, h.sender(7, 1));
        assert.equal(reply.status, "hold");
        assert.equal(reply.reason, "document_changed");
        assert.notEqual(reply.opened, true);
        assert.equal(h.updates.length, boundary === "navigation" ? 1 : 0);
        assert.deepEqual(h.storage, before);
        assert.equal(h.writes.length, 0);
      });
    }
  }
});

test("chapter: live pending, expiry, exclusions and deferrals are reloaded after top approval", async t => {
  for (const change of ["selection", "owner", "expiry", "exclusion", "deferred", "new attempt"]) {
    await t.test(change, async st => {
      let h;
      h = harness(st, {
        tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] },
        gateHook({ count, storage }) {
          if (count === 1) {
            if (change === "selection") storage[KEY].pending = null;
            if (change === "owner") storage[KEY].pending.ownerTabId = 8;
            if (change === "expiry") h.advance(10 * 60 * 1000);
            if (change === "exclusion") storage[EXCLUDED].push("102");
            if (change === "deferred") {
              storage[KEY].deferredCourses.push({ courseId: "102", at: NOW, reason: "stalled" });
            }
            if (change === "new attempt") storage[KEY].pending.startedAt -= 1;
          }
          return { allowed: true, page: CATALOG_TOP };
        }
      });
      const reply = await h.send("chapter", { courseId: "102", href: SIGNED_CHAPTER }, h.sender(7, 1));
      assert.equal(reply.status, "hold");
      assert.equal(reply.reason, "chapter_state_changed");
      assert.equal(h.updates.length, 0);
      assert.equal(h.writes.length, 0);
    });
  }
});

test("chapter: a committed study navigation leaves pending for the new top's arrival", async t => {
  const h = harness(t, {
    tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] },
    updateHook({ tabs }) {
      tabs.set(7, [frame(0, -1, SIGNED_CHAPTER, "committed-study")]);
    }
  });
  const before = clone(h.storage);
  const oldSender = h.sender(7, 1);
  const reply = await h.send("chapter", { courseId: "102", href: SIGNED_CHAPTER }, oldSender);
  assert.equal(reply.status, "hold");
  assert.equal(reply.reason, "document_changed");
  assert.equal(h.updates.length, 1);
  assert.deepEqual(h.storage, before);
  assert.equal(h.writes.length, 0);
  assert.equal((await h.send("arrived", {}, oldSender)).status, "hold");
  assert.equal((await h.send("arrived")).arrived, true);
  assert.equal(h.storage[KEY].pending, null);
});

test("chapter: storage/browser failures return unavailable without mutating opening", async t => {
  for (const failure of ["read", "navigation"]) {
    await t.test(failure, async st => {
      const h = harness(st, {
        tabs: { 7: chapterFrames() }, storage: { [KEY]: openingState(), [EXCLUDED]: ["101"] },
        getFails: failure === "read", updateFails: failure === "navigation"
      });
      const before = clone(h.storage);
      const reply = await h.send("chapter", { courseId: "102", href: transfer() }, h.sender(7, 1));
      assert.equal(reply.status, "unavailable");
      assert.notEqual(reply.opened, true);
      assert.equal(h.updates.length, 0);
      assert.deepEqual(h.storage, before);
    });
  }
});

test("excludedCourseIds: status and portal keep normalized shared policies separate from face skips",
  async t => {
    const h = harness(t, {
      tabs: { 7: portalFrames() },
      storage: { [KEY]: state(), [EXCLUDED]: ["000888", 889] }
    });
    for (const action of ["status", "portal"]) {
      const reply = await h.send(action, {}, h.sender(7, 1));
      assert.deepEqual(reply.excludedCourseIds, ["888", "889"]);
      assert.deepEqual(reply.skippedCourseIds, ["101"]);
      assert.equal(Object.hasOwn(reply, "openReceipt"), false);
    }
  });

test("top gate: face and cross-origin portal open require two fresh top-frame approvals", async t => {
  for (const action of ["face", "open"]) {
    await t.test(action, async st => {
      const h = harness(st, {
        tabs: { 7: action === "open" ? portalFrames() : [frame(0, -1, study("101"))] },
        storage: action === "open" ? { [KEY]: state(), [EXCLUDED]: ["101"] } : {},
        async gateHook({ tabId, tabs }) {
          await Promise.resolve();
          return { allowed: true, page: tabs.get(tabId).find(item => item.frameId === 0).url };
        }
      });
      if (action === "open") await h.send("claim", { courseId: "102" }, h.sender(7, 1));
      h.calls.length = 0;
      const reply = await h.send(action, { courseId: "102", href: wrapper("102") },
        h.sender(7, action === "open" ? 1 : 0));
      assert.equal(reply.status, "ok");
      if (action === "open") assert.equal(reply.opened, true);
      assert.equal(h.gateRequests.length, 2, "Each boundary asks the top again");
      assert.ok(h.gateRequests.every(request =>
        request.tabId === 7 && request.target.frameId === 0));
      const firstGate = h.calls.indexOf("gate-result");
      const lastGate = h.calls.lastIndexOf("gate-result");
      assert.ok(firstGate < h.calls.indexOf("set-start"));
      assert.ok(lastGate > h.calls.indexOf("set-done"));
      assert.deepEqual(h.calls.slice(lastGate + 1, h.calls.indexOf("update")),
        action === "face" ? ["frames", "get"] : ["frames"],
        "Awaited gate is followed by fresh provenance and durable state before navigation");
      assert.equal(h.updates.length, 1);
    });
  }
});

test("top gate: asynchronous denial, absent receiver and wrong page fail closed at either boundary",
  async t => {
    const failures = [
      ["denied", async () => ({ allowed: false, page: PORTAL })],
      ["missing response", async () => undefined],
      ["empty response", async () => ({})],
      ["truthy flag", async () => ({ allowed: "true", page: PORTAL })],
      ["wrong page", async () => ({ allowed: true, page: PORTAL + "&different=1" })],
      ["missing page", async () => ({ allowed: true })],
      ["iframe page", async () => ({ allowed: true, page: LIST })],
      ["no receiver", async () => { throw new Error("Synthetic missing receiver"); }]
    ];
    for (const action of ["face", "open"]) {
      for (const boundary of [1, 2]) {
        for (const [name, fail] of failures) {
          await t.test(`${action} boundary ${boundary}: ${name}`, async st => {
            const h = harness(st, {
              tabs: { 7: action === "open" ? portalFrames() : [frame(0, -1, study("101"))] },
              storage: action === "open" ? { [KEY]: state(), [EXCLUDED]: ["101"] } : {},
              async gateHook({ tabId, count, tabs }) {
                if (count === boundary) return fail();
                return { allowed: true, page: tabs.get(tabId)[0].url };
              }
            });
            const sender = h.sender(7, action === "open" ? 1 : 0);
            if (action === "open") await h.send("claim", { courseId: "102" }, sender);
            const before = clone(h.storage);
            const beforeWrites = h.writes.length;
            const reply = await h.send(action, { courseId: "102", href: wrapper("102") }, sender);
            assert.equal(reply.status, "hold");
            assert.equal(reply.reason, "top_gate");
            assert.notEqual(reply.opened, true);
            assert.equal(h.updates.length, 0);
            assert.equal(h.gateRequests.length, boundary);
            if (boundary === 1) {
              assert.deepEqual(h.storage, before, "The first denied gate prevents all mutation");
              assert.equal(h.writes.length, beforeWrites);
            } else if (action === "face") {
              assert.deepEqual(h.storage[KEY].skippedCourseIds, ["101"],
                "A late risk retains the saved face deferral without redirecting");
              assert.equal(h.storage[EXCLUDED], undefined);
              assert.equal(h.storage[KEY].pending.fromCourseId, "101");
            } else {
              assert.equal(h.storage[KEY].openReceipt.phase, "requested");
              h.controls.gateHook = ({ tabs }) => ({ allowed: true, page: tabs.get(7)[0].url });
              assert.notEqual((await h.send("open",
                { courseId: "102", href: wrapper("102") }, sender)).opened, true);
              assert.equal(h.updates.length, 0, "A reserved attempt never becomes a delayed redirect");
            }
          });
        }
      }
    }
  });

test("top gate: missing or synchronously failing tabs messaging blocks face and iframe open", async t => {
  for (const action of ["face", "open"]) {
    for (const failure of ["missingGate", "gateThrows"]) {
      await t.test(`${action}: ${failure}`, async st => {
        const h = harness(st, {
          tabs: { 7: action === "open" ? portalFrames() : [frame(0, -1, study("101"))] },
          storage: action === "open" ? { [KEY]: state(), [EXCLUDED]: ["101"] } : {},
          [failure]: true
        });
        const sender = h.sender(7, action === "open" ? 1 : 0);
        if (action === "open") await h.send("claim", { courseId: "102" }, sender);
        const before = clone(h.storage);
        assert.equal((await h.send(action,
          { courseId: "102", href: wrapper("102") }, sender)).reason, "top_gate");
        assert.deepEqual(h.storage, before);
        assert.equal(h.updates.length, 0);
      });
    }
  }
});

test("top gate: timeout is bounded, rejects late approval and releases the serialized queue", async t => {
  for (const action of ["face", "open"]) {
    for (const boundary of [1, 2]) {
      await t.test(`${action} boundary ${boundary}`, async st => {
        const entered = deferred();
        const release = deferred();
        const h = harness(st, {
          tabs: { 7: action === "open" ? portalFrames() : [frame(0, -1, study("101"))] },
          storage: action === "open" ? { [KEY]: state(), [EXCLUDED]: ["101"] } : {},
          gateHook({ count, tabs }) {
            if (count === boundary) {
              entered.resolve();
              return release.promise;
            }
            return { allowed: true, page: tabs.get(7)[0].url };
          }
        });
        const sender = h.sender(7, action === "open" ? 1 : 0);
        if (action === "open") await h.send("claim", { courseId: "102" }, sender);
        const before = clone(h.storage);
        const operation = h.send(action, { courseId: "102", href: wrapper("102") }, sender);
        await entered.promise;
        const queued = h.send("status", {}, sender);
        h.expireWorkerTimeout();
        const reply = await operation;
        assert.equal(reply.status, "hold");
        assert.equal(reply.reason, "top_gate");
        assert.equal((await queued).status, "ok", "A stalled top must not block later messages");
        release.resolve({ allowed: true, page: h.tabs.get(7)[0].url });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(h.updates.length, 0, "Late approval never resumes a timed out operation");
        if (boundary === 1) {
          if (action === "face") assert.equal(h.storage[EXCLUDED]?.includes("101") || false, false);
          else assert.equal(h.storage[KEY].openReceipt, before[KEY].openReceipt);
        } else {
          assert.ok(h.storage[KEY].pending);
        }
      });
    }
  }
});

test("top gate: a delayed valid reply cannot authorize replacement documents or changed top URLs",
  async t => {
    for (const action of ["face", "open"]) {
      for (const boundary of [1, 2]) {
        const changes = action === "face" ? ["document", "top URL"] :
          ["document", "top URL", "top document", "parent document"];
        for (const change of changes) {
          await t.test(`${action} boundary ${boundary}: ${change}`, async st => {
            const entered = deferred();
            const release = deferred();
            const h = harness(st, {
              tabs: { 7: action === "open" ? portalFrames() : [frame(0, -1, study("101"))] },
              storage: action === "open" ? { [KEY]: state(), [EXCLUDED]: ["101"] } : {},
              gateHook({ count, tabs }) {
                if (count === boundary) {
                  entered.resolve();
                  return release.promise;
                }
                return { allowed: true, page: tabs.get(7)[0].url };
              }
            });
            const sender = h.sender(7, action === "open" ? 1 : 0);
            if (action === "open") await h.send("claim", { courseId: "102" }, sender);
            const before = clone(h.storage);
            const operation = h.send(action, { courseId: "102", href: wrapper("102") }, sender);
            await entered.promise;
            const frames = h.tabs.get(7);
            const certifiedTop = frames[0].url;
            if (change === "document") frames[action === "open" ? 1 : 0].documentId = "replaced";
            if (change === "top URL") frames[0].url += "&fresh=1";
            if (change === "top document") {
              frames[0].documentId = "replaced-top";
              frames[1].parentDocumentId = "replaced-top";
            }
            if (change === "parent document") frames[1].parentDocumentId = "unrelated-top";
            release.resolve({ allowed: true, page: certifiedTop });
            const reply = await operation;
            assert.equal(reply.status, "hold");
            assert.equal(reply.reason, "document_changed");
            assert.equal(h.updates.length, 0);
            if (boundary === 1) assert.deepEqual(h.storage, before);
          });
        }
      }
    }
  });

test("top gate: risk in the portal top overrides the cross-origin course-list frame", async t => {
  const h = harness(t, {
    tabs: { 7: portalFrames() }, storage: { [KEY]: state(), [EXCLUDED]: ["101"] },
    gateHook({ target, tabs }) {
      // The iframe can read its own course cards but cannot read the top's
      // persistent stop reason. Only a request to frame 0 sees this refusal.
      return { allowed: target.frameId !== 0, page: tabs.get(7)[0].url };
    }
  });
  const iframe = h.sender(7, 1);
  assert.equal((await h.send("claim", { courseId: "102" }, iframe)).claimed, true);
  const reply = await h.send("open", {
    courseId: "102", href: wrapper("102"), allowed: true, page: PORTAL,
    gate: { allowed: true, page: PORTAL }
  }, iframe);
  assert.equal(reply.status, "hold");
  assert.equal(reply.reason, "top_gate");
  assert.equal(h.storage[KEY].openReceipt, null);
  assert.equal(h.updates.length, 0);
  assert.deepEqual(h.gateRequests.map(item => item.target), [{ frameId: 0 }]);
});

test("noContent return recovery preserves the retry budget across worker restart", async t => {
  const h = noContentHarness(t, { updateFails: true });
  const fields = { courseId: "102", reason: "noChapters" };
  const sender = h.sender(7, 1);
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) h.advance(10000);
    const reply = await h.send("noContent", fields, sender);
    assert.equal(reply.status, "unavailable");
    assert.equal(h.storage[KEY].terminalReceipts[0].returnRecovery.attempts, attempt);
    assert.equal(reply.pending.retryReturn, attempt < 3);
  }
  const writes = h.writes.length;
  h.controls.updateFails = false;
  h.advance(10000);
  assert.equal((await h.send("noContent", fields, sender)).reason, "navigation_attempt_limit");
  assert.equal(h.calls.filter(call => call === "update").length, 3);
  assert.equal(h.writes.length, writes);
  const restarted = noContentHarness(t, { storage: h.storage, now: NOW + 30000 });
  assert.equal((await restarted.send("noContent", fields, restarted.sender(7, 1))).reason,
    "navigation_attempt_limit");
  assert.equal(restarted.updates.length, 0);
  assert.equal(h.storage[KEY].deferredCourses.length, 1);
  assert.equal(h.storage[KEY].terminalReceipts.length, 1);
  assert.deepEqual(h.storage[EXCLUDED], ["101", "888"]);
});

for (const change of ["stop", "late content", "new selection", "new document"]) {
  test("noContent return recovery cannot override " + change, async t => {
    const h = noContentHarness(t, { updateFails: true });
    const fields = { courseId: "102", reason: "noChapters" };
    const sender = h.sender(7, 1);
    await h.send("noContent", fields, sender);
    h.controls.updateFails = false;
    h.advance(10000);
    if (change === "stop") {
      h.controls.gateHook = () => ({ allowed: false, page: CATALOG_TOP });
    } else if (change === "late content") {
      h.controls.contentGateHook = request =>
        ({ ...confirmedNoContent(request), confirmedEmpty: false });
    } else if (change === "new selection") {
      Object.assign(h.storage[KEY].pending, {
        selectedCourseId: "103", phase: "opening", attemptedCourseIds: ["101", "102", "103"]
      });
    } else {
      h.tabs.get(7)[1].documentId = "new-catalog-document";
    }
    const before = clone(h.storage);
    const reply = await h.send("noContent", fields, sender);
    assert.equal(reply.status, "hold");
    assert.equal(h.updates.length, 0);
    assert.deepEqual(h.storage, before);
  });
}

test("noContent return recovery rechecks the selection after persisting its retry", async t => {
  const h = noContentHarness(t, { updateFails: true });
  const fields = { courseId: "102", reason: "noChapters" };
  const sender = h.sender(7, 1);
  await h.send("noContent", fields, sender);
  h.controls.updateFails = false;
  h.advance(10000);
  h.controls.gateHook = ({ count, storage }) => {
    if (count === 4) {
      Object.assign(storage[KEY].pending, {
        selectedCourseId: "103", phase: "opening", attemptedCourseIds: ["101", "102", "103"]
      });
    }
    return { allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: false };
  };
  const reply = await h.send("noContent", fields, sender);
  assert.equal(reply.reason, "no_content_state_changed");
  assert.equal(h.storage[KEY].pending.selectedCourseId, "103");
  assert.equal(h.updates.length, 0);
});

for (const frameId of [0, 1]) {
  test("noContent: a directly opened empty course starts selection once, frame=" + frameId, async t => {
    const h = noContentHarness(t, {
      storage: { [KEY]: state({ pending: null, openReceipt: null }), [EXCLUDED]: ["101", "888"] }
    });
    const fields = { courseId: "102", reason: "noChapters", initialize: true };
    const sender = h.sender(7, frameId);
    const reply = await h.send("noContent", fields, sender);
    assert.equal(reply.status, "ok");
    assert.deepEqual(reply.pending, {
      startedAt: NOW, fromCourseId: "102", attemptedCourseIds: ["102"],
      selectedCourseId: null, ownerTabId: 7, phase: "selecting"
    });
    assert.deepEqual(h.storage[KEY].deferredCourses, [
      { courseId: "102", at: NOW, reason: "noChapters" }
    ]);
    assert.equal((await h.send("noContent", fields, sender)).duplicate, true);
    assert.equal(h.storage[KEY].terminalReceipts.length, 1);
    assert.equal(h.updates.length, 1);
    assert.deepEqual(h.storage[EXCLUDED], ["101", "888"]);
  });
}

test("noContent: direct-course initialization preserves a selection that appears during approval", async t => {
  const newer = state().pending;
  const h = noContentHarness(t, {
    storage: { [KEY]: state({ pending: null, openReceipt: null }), [EXCLUDED]: ["101", "888"] },
    contentGateHook(request) {
      request.storage[KEY].pending = clone(newer);
      return confirmedNoContent(request);
    }
  });
  const reply = await h.send("noContent", {
    courseId: "102", reason: "noChapters", initialize: true
  }, h.sender(7, 1));
  assert.equal(reply.reason, "no_content_state_changed");
  assert.deepEqual(h.storage[KEY].pending, newer);
  assert.equal(h.writes.length + h.updates.length, 0);
});

test("noContent recovery refunds a reservation when the final gate rejects before navigation", async t => {
  const h = noContentHarness(t, { updateFails: true });
  const fields = { courseId: "102", reason: "noChapters" };
  await h.send("noContent", fields, h.sender(7, 1));
  h.controls.updateFails = false;
  h.controls.gateHook = ({ count }) => ({
    allowed: count % 2 === 1, page: CATALOG_TOP, contentPresent: false, homeworkPending: false
  });
  for (let denial = 0; denial < 2; denial++) {
    h.advance(10000);
    assert.equal((await h.send("noContent", fields, h.sender(7, 1))).reason, "top_gate");
    assert.equal(h.calls.filter(call => call === "update").length, 1);
    assert.equal(h.storage[KEY].terminalReceipts[0].returnRecovery.attempts, 1);
  }
  h.controls.gateHook = () => ({
    allowed: true, page: CATALOG_TOP, contentPresent: false, homeworkPending: false
  });
  h.advance(10000);
  assert.equal((await h.send("noContent", fields, h.sender(7, 1))).status, "ok");
  assert.equal(h.calls.filter(call => call === "update").length, 2);
  assert.equal(h.storage[KEY].terminalReceipts[0].returnRecovery, undefined);
});

test("noContent recovery clears a successful return despite a same-document navigation event", async t => {
  const h = noContentHarness(t, { updateFails: true });
  const fields = { courseId: "102", reason: "noChapters" };
  await h.send("noContent", fields, h.sender(7, 1));
  h.controls.updateFails = false;
  h.advance(10000);
  let changed = false;
  h.controls.getHook = ({ tabs }) => {
    if (!changed && h.updates.length === 1) {
      changed = true;
      tabs.get(7)[0].url += "#after-successful-return";
    }
  };
  const reply = await h.send("noContent", fields, h.sender(7, 1));
  assert.equal(reply.status, "ok");
  assert.equal(reply.pending.retryReturn, undefined);
  assert.equal(h.storage[KEY].terminalReceipts[0].returnRecovery, undefined);
  h.advance(10000);
  assert.equal((await h.send("noContent", fields, h.sender(7, 1))).duplicate, true);
  assert.equal(h.calls.filter(call => call === "update").length, 2);
});

function facePortal(t, overrides = {}, options = {}) {
  return harness(t, {
    tabs: { 7: portalFrames(), 8: portalFrames() },
    storage: { [KEY]: state(overrides), [EXCLUDED]: ["888"] },
    ...options
  });
}

test("face retry: legacy exclusions migrate only proven face IDs and retain concurrent policy IDs", async t => {
  const legacy = state({ skippedCourseIds: ["101", "102"] });
  delete legacy.faceExclusionsMigrated;
  delete legacy.faceRetryAttempts;
  const h = facePortal(t, {}, {
    storage: { [KEY]: legacy, [EXCLUDED]: ["000101", "888", "102"] },
    lookupHook({ lookups }) {
      if (lookups === 2) h.storage[EXCLUDED].push("999");
    }
  });
  const reply = await h.send("portal", {}, h.sender(7, 1));
  assert.equal(reply.selectionOwned, true);
  assert.deepEqual(reply.skippedCourseIds, ["101", "102"]);
  assert.deepEqual(reply.excludedCourseIds, ["888", "999"]);
  assert.deepEqual(h.storage[EXCLUDED], ["888", "999"]);
  assert.deepEqual(reply.faceRetryCourseIds, []);
  h.storage[EXCLUDED].push("101");
  assert.deepEqual((await h.send("portal", {}, h.sender(7, 1))).excludedCourseIds,
    ["888", "999", "101"], "Later shared policy decisions are never removed again");
});

test("face retry: ordinary selection precedes an explicit idempotent owner phase", async t => {
  const h = facePortal(t, { skippedCourseIds: ["101", "103"] });
  const sender = h.sender(7, 1);
  const original = clone(h.storage[KEY].pending);
  assert.deepEqual((await h.send("portal", {}, sender)).faceRetryCourseIds, []);
  assert.equal((await h.send("claim", { courseId: "101", faceRetry: true }, sender)).claimed, false);
  const enabled = await h.send("retryFaces", { ownerTabId: 8 }, sender);
  assert.equal(enabled.status, "ok");
  assert.deepEqual(enabled.faceRetryCourseIds, ["101", "103"]);
  assert.equal(enabled.pending.startedAt, original.startedAt);
  assert.deepEqual(enabled.pending.attemptedCourseIds, original.attemptedCourseIds);
  const snapshot = clone(h.storage);
  assert.deepEqual((await h.send("retryFaces", {}, sender)).pending, enabled.pending);
  assert.deepEqual(h.storage, snapshot);
  assert.equal((await h.send("claim", { courseId: "102" }, sender)).claimed, true,
    "A newly rendered ordinary course still has priority during the face phase");
});

test("face retry: same source course reserves once, survives restart and exits face after arrival", async t => {
  const h = facePortal(t, {
    faceReceipts: [{ tabId: 7, documentId: "doc-0", courseId: "101", at: NOW }]
  });
  const sender = h.sender(7, 1);
  await h.send("retryFaces", {}, sender);
  const first = await h.send("claim", { courseId: "101" }, sender);
  assert.equal(first.claimed, true);
  assert.equal(first.pending.selectedCourseId, first.pending.fromCourseId);
  assert.equal(h.storage[KEY].faceRetryAttempts.length, 1);
  assert.equal((await h.send("claim", { courseId: "101" }, sender)).claimed, false);
  const restarted = harness(t, { tabs: { 7: portalFrames() }, storage: h.storage });
  assert.equal((await restarted.send("claim", { courseId: "101" }, restarted.sender(7, 1))).claimed, false);
  assert.equal((await restarted.send("open", {
    courseId: "101", href: wrapper("101")
  }, restarted.sender(7, 1))).opened, true);
  restarted.setFrames(7, [frame(0, -1, study("101"))]);
  assert.equal((await restarted.send("arrived")).arrived, true);
  const face = await restarted.send("face");
  assert.equal(face.status, "ok");
  assert.equal(face.duplicate, undefined, "The receipt for the first visit must not suppress reentry");
  assert.equal(face.pending.startedAt, NOW);
  assert.deepEqual(face.faceRetryCourseIds, []);
  assert.deepEqual(restarted.updates.map(item => item.url), [wrapper("101"), PORTAL]);
  assert.equal((await restarted.send("face")).duplicate, true);
  assert.equal(restarted.updates.length, 2);
  restarted.setFrames(7, portalFrames());
  assert.deepEqual((await restarted.send("retryFaces", {}, restarted.sender(7, 1))).faceRetryCourseIds, []);
});

test("face retry: every course gets at most one reservation per twelve hours across restart", async t => {
  const h = facePortal(t, { skippedCourseIds: ["101", "103"] });
  await h.send("retryFaces", {}, h.sender(7, 1));
  assert.equal((await h.send("claim", { courseId: "101" }, h.sender(7, 1))).claimed, true);
  h.setFrames(7, [frame(0, -1, study("101"), "retry-study")]);
  assert.equal((await h.send("face")).status, "ok");
  h.setFrames(7, portalFrames());
  assert.deepEqual((await h.send("retryFaces", {}, h.sender(7, 1))).faceRetryCourseIds, ["103"]);
  assert.equal((await h.send("claim", { courseId: "103" }, h.sender(7, 1))).claimed, true);
  const durable = clone(h.storage);
  for (const [elapsed, expected] of [[FACE_RETRY_TTL - 1, []], [FACE_RETRY_TTL, ["101", "103"]]]) {
    const fresh = state({ skippedCourseIds: ["101", "103"],
      faceRetryAttempts: durable[KEY].faceRetryAttempts });
    fresh.pending.startedAt = NOW + elapsed;
    const next = facePortal(t, {}, { now: NOW + elapsed,
      storage: { [KEY]: fresh, [EXCLUDED]: ["888"] } });
    assert.deepEqual((await next.send("retryFaces", {}, next.sender(7, 1))).faceRetryCourseIds, expected);
  }
});

test("face retry: wrong owner, wrong page, opening, expiration and shared policies hold", async t => {
  for (const mode of ["owner", "page", "opening", "expired", "policy"]) {
    await t.test(mode, async st => {
      const h = facePortal(st);
      if (mode === "page") h.setFrames(7, [frame(0, -1, study("101"))]);
      if (mode === "opening") h.storage[KEY] = openingState();
      if (mode === "expired") h.advance(10 * 60 * 1000);
      if (mode === "policy") h.storage[EXCLUDED].push("101");
      const sender = mode === "page" ? h.sender() : h.sender(mode === "owner" ? 8 : 7, 1);
      const before = clone(h.storage);
      const reply = await h.send("retryFaces", { ownerTabId: 7, selectionOwned: true }, sender);
      if (mode === "policy") {
        assert.equal(reply.status, "ok");
        assert.deepEqual(reply.faceRetryCourseIds, []);
        assert.equal((await h.send("claim", { courseId: "101" }, sender)).claimed, false);
      } else {
        assert.equal(reply.status, "hold");
        assert.deepEqual(h.storage, before);
      }
      assert.equal(h.updates.length, 0);
    });
  }
});

test("face retry: phase start and claim preserve the original deadline and combined attempt bound", async t => {
  for (const count of [31, 32]) {
    await t.test(String(count), async st => {
      const initial = state();
      initial.pending.startedAt -= 1000;
      initial.pending.attemptedCourseIds = ["101",
        ...Array.from({ length: count - 1 }, (_, i) => String(200 + i))];
      const h = facePortal(st, {}, { storage: { [KEY]: initial, [EXCLUDED]: ["888"] } });
      await h.send("retryFaces", {}, h.sender(7, 1));
      const reply = await h.send("claim", { courseId: "101" }, h.sender(7, 1));
      assert.equal(reply.claimed, count === 31);
      if (reply.claimed) {
        assert.equal(reply.pending.startedAt, NOW - 1000);
        assert.equal(reply.pending.attemptedCourseIds.length, 31);
      }
    });
  }
});

test("face retry: gates, document replacement and concurrent state changes prevent a successful mutation", async t => {
  for (const action of ["retryFaces", "claim", "face"]) {
    for (const boundary of [1, 2]) {
      for (const change of ["stop", "risk", "document", "selection", "exclusion", "navigation", "cooldown"]) {
        await t.test(action + ": gate " + boundary + ": " + change, async st => {
          const h = facePortal(st);
          if (action !== "retryFaces") await h.send("retryFaces", {}, h.sender(7, 1));
          if (action === "face") {
            await h.send("claim", { courseId: "101" }, h.sender(7, 1));
            h.setFrames(7, [frame(0, -1, study("101"), "retry-document")]);
          }
          const offset = h.gateRequests.length;
          let changed = false;
          h.controls.gateHook = ({ tabId, count, tabs, storage }) => {
            if (!changed && count === offset + boundary) {
              changed = true;
              if (change === "document") tabs.get(7)[0].documentId = "replaced";
              if (change === "navigation") tabs.get(7)[0].url += "#changed";
              if (change === "selection") {
                storage[KEY].pending.ownerTabId = 8;
                storage[KEY].openReceipt = null;
              }
              if (change === "exclusion") storage[EXCLUDED].push("101");
              if (change === "cooldown") storage[KEY].faceRetryAttempts = [{ courseId: "101", at: NOW - 1 }];
            }
            return { allowed: count !== offset + boundary || !["stop", "risk"].includes(change),
              page: tabs.get(tabId)[0].url };
          };
          const sender = h.sender(7, action === "face" ? 0 : 1);
          const reply = await h.send(action, { courseId: "101" }, sender);
          assert.equal(reply.status, "hold");
          assert.notEqual(reply.claimed, true);
          assert.equal(h.updates.length, 0);
          if (change === "selection") assert.equal(h.storage[KEY].pending.ownerTabId, 8);
          if (change === "exclusion") assert.ok(h.storage[EXCLUDED].includes("101"));
        });
      }
    }
  }
});

test("face retry: policy IDs added during the migration state write are retained", async t => {
  const legacy = state();
  delete legacy.faceExclusionsMigrated;
  const h = facePortal(t, {}, {
    storage: { [KEY]: legacy, [EXCLUDED]: ["101", "888"] },
    setHook({ sets, storage }) {
      if (sets === 1) storage[EXCLUDED].push("999");
    }
  });
  assert.deepEqual((await h.send("portal", {}, h.sender(7, 1))).excludedCourseIds, ["888", "999"]);
  assert.deepEqual(h.storage[EXCLUDED], ["888", "999"]);
});

test("face retry: the shared-write old value recovers a simultaneous policy addition", async t => {
  const legacy = state();
  delete legacy.faceExclusionsMigrated;
  const h = facePortal(t, {}, {
    storage: { [KEY]: legacy, [EXCLUDED]: ["101", "888"] },
    setHook({ sets, storage }) {
      if (sets === 2) storage[EXCLUDED].push("999");
    }
  });
  assert.deepEqual((await h.send("portal", {}, h.sender(7, 1))).excludedCourseIds, ["888", "999"]);
  assert.deepEqual(h.storage[EXCLUDED], ["888", "999"]);
});

test("face retry: a delayed face report after arrival preserves a newer ordinary selection", async t => {
  const h = facePortal(t);
  await h.send("retryFaces", {}, h.sender(7, 1));
  await h.send("claim", { courseId: "101" }, h.sender(7, 1));
  h.setFrames(7, [frame(0, -1, study("101"), "arrived-retry")]);
  await h.send("arrived");
  h.setFrames(8, [frame(0, -1, study("102"), "other-face")]);
  await h.send("face", {}, h.sender(8));
  h.setFrames(8, portalFrames());
  await h.send("claim", { courseId: "103" }, h.sender(8, 1));
  const selected = clone(h.storage[KEY].pending);
  const updates = h.updates.length;
  const reply = await h.send("face", {}, h.sender(7));
  assert.equal(reply.duplicate, true);
  assert.deepEqual(h.storage[KEY].pending, selected);
  assert.equal(h.updates.length, updates);
});

test("face retry: deferred courses can reenter only through the explicit face phase", async t => {
  const h = facePortal(t, {
    deferredCourses: [{ courseId: "101", at: NOW, reason: "stalled" }]
  });
  assert.equal((await h.send("claim", { courseId: "101" }, h.sender(7, 1))).claimed, false);
  await h.send("retryFaces", {}, h.sender(7, 1));
  assert.equal((await h.send("claim", { courseId: "101" }, h.sender(7, 1))).claimed, true);
  assert.equal((await h.send("open", { courseId: "101", href: wrapper("101") }, h.sender(7, 1))).opened, true);
  assert.equal(h.storage[KEY].deferredCourses.length, 1);
});

test("face retry: malformed phase and unreserved same-course states never grant an open", async t => {
  for (const phase of [true, [], {}, { attemptedCourseIds: "101" }, { attemptedCourseIds: ["101"] }]) {
    await t.test(JSON.stringify(phase), async st => {
      const initial = state();
      Object.assign(initial.pending, { phase: "opening", selectedCourseId: "101", faceRetry: phase });
      const h = facePortal(st, {}, { storage: { [KEY]: initial, [EXCLUDED]: ["888"] } });
      assert.notEqual((await h.send("open", {
        courseId: "101", href: wrapper("101")
      }, h.sender(7, 1))).opened, true);
      assert.equal(h.updates.length, 0);
    });
  }
});

test("face retry: noContent retains the original face phase and bounded return recovery", async t => {
  const h = facePortal(t, { skippedCourseIds: ["101", "102"] });
  await h.send("retryFaces", {}, h.sender(7, 1));
  await h.send("claim", { courseId: "102" }, h.sender(7, 1));
  h.advance(1000);
  h.setFrames(7, chapterFrames());
  h.controls.updateFails = true;
  h.controls.contentGateHook = confirmedNoContent;
  h.controls.gateHook = ({ tabs }) => ({
    allowed: true, page: tabs.get(7)[0].url, contentPresent: false, homeworkPending: false
  });
  const fields = { courseId: "102", reason: "noChapters" };
  const first = await h.send("noContent", fields, h.sender(7, 1));
  assert.equal(first.reason, "navigation");
  assert.equal(first.pending.startedAt, NOW);
  assert.deepEqual(first.pending.faceRetry.attemptedCourseIds, ["102"]);
  assert.equal(first.pending.retryReturn, true);
  h.advance(10000);
  h.controls.updateFails = false;
  assert.equal((await h.send("noContent", fields, h.sender(7, 1))).status, "ok");
  assert.deepEqual(h.updates, [{ tabId: 7, url: PORTAL }]);
  assert.equal(h.storage[KEY].terminalReceipts[0].returnRecovery, undefined);
});

test("face retry: changes during either open gate preserve newer state and prevent navigation", async t => {
  for (const boundary of [1, 2]) {
    for (const change of ["selection", "exclusion", "cooldown", "document", "stop"]) {
      await t.test("gate " + boundary + ": " + change, async st => {
        const h = facePortal(st);
        await h.send("retryFaces", {}, h.sender(7, 1));
        await h.send("claim", { courseId: "101" }, h.sender(7, 1));
        const offset = h.gateRequests.length;
        h.controls.gateHook = ({ count, tabs, storage }) => {
          if (count === offset + boundary) {
            if (change === "selection") {
              storage[KEY].pending.ownerTabId = 8;
              storage[KEY].openReceipt = null;
            }
            if (change === "exclusion") storage[EXCLUDED].push("101");
            if (change === "cooldown") storage[KEY].faceRetryAttempts = [];
            if (change === "document") tabs.get(7)[1].documentId = "replaced";
          }
          return { allowed: count !== offset + boundary || change !== "stop", page: tabs.get(7)[0].url };
        };
        const reply = await h.send("open", { courseId: "101", href: wrapper("101") }, h.sender(7, 1));
        assert.equal(reply.status, "hold");
        assert.notEqual(reply.opened, true);
        assert.equal(h.updates.length, 0);
        if (change === "selection") assert.equal(h.storage[KEY].pending.ownerTabId, 8);
        if (change === "exclusion") assert.ok(h.storage[EXCLUDED].includes("101"));
        if (change === "cooldown") assert.deepEqual(h.storage[KEY].faceRetryAttempts, []);
      });
    }
  }
});
