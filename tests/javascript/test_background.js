"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

// This is the only disk read: configuration and every bridge response are fixtures.
const SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "extension", "background.js"), "utf8");
const EXTENSION_ID = "background-test-fixture";
const TAB_ID = 7;
const CONFIG_URL = `chrome-extension://${EXTENSION_ID}/bridge-config.json`;
const INITIAL_PAGE = "https://mooc1.chaoxing.com/mycourse/studentstudy?courseid=101&classid=202&chapterId=302";
const ACTIVE_PAGE = INITIAL_PAGE.replace("chapterId=302", "chapterId=303");
const NEXT_PAGE = ACTIVE_PAGE.replace("chapterId=303", "chapterId=304");
const CHILD_PAGE = "https://mooc1.chaoxing.com/ananas/modules/video/index.html?chapterId=303";
const ANSWER_SCOPE = "https://mooc1.chaoxing.com/mycourse/studentstudy?chapterid=303&classid=202&courseid=101";
const JOB_ID = "fixture-job";
const EVENTS = ["onCommitted", "onHistoryStateUpdated", "onReferenceFragmentUpdated"];

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function frame(frameId, parentFrameId, url, documentId = `document-${frameId}`) {
  return { frameId, parentFrameId, url, documentId, errorOccurred: false };
}

function sender(frameId = 0, url = INITIAL_PAGE, topUrl = ACTIVE_PAGE) {
  return {
    id: EXTENSION_ID,
    tab: { id: TAB_ID, url: topUrl },
    frameId,
    url,
    documentId: `document-${frameId}`
  };
}

function question() {
  return {
    id: "fixture-question",
    type: "single",
    stem: "Synthetic question used only by the fetch stub.",
    complete: true,
    images: [],
    context: "Synthetic context.",
    options: [
      { id: "option-a", text: "Synthetic option A" },
      { id: "option-b", text: "Synthetic option B" }
    ]
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function childFixture({ intermediate = false } = {}) {
  const frames = [frame(0, -1, ACTIVE_PAGE)];
  if (intermediate) {
    frames.push(frame(1, 0, "https://mooc1.chaoxing.com/ananas/modules/index.html"));
  }
  frames.push(frame(2, intermediate ? 1 : 0, CHILD_PAGE));
  return { frames, sender: sender(2, CHILD_PAGE) };
}

function createHarness(t, options = {}) {
  const frames = copy(options.frames || [frame(0, -1, ACTIVE_PAGE)]);
  const currentSender = copy(options.sender || sender());
  const requests = [];
  const unexpected = [];
  const timers = new Set();
  const events = new Map(EVENTS.map(name => [name, []]));
  const replies = [];
  let listener;
  let frameLookups = 0;

  const expect = (condition, message) => {
    if (!condition) {
      unexpected.push(message);
      throw new Error(message);
    }
  };
  const schedule = (callback, delay) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, delay);
    timers.add(timer);
    return timer;
  };
  const cancel = timer => {
    timers.delete(timer);
    clearTimeout(timer);
  };
  const chrome = {
    runtime: {
      id: EXTENSION_ID,
      getURL(resource) {
        expect(resource === "bridge-config.json", "Unexpected extension resource");
        return CONFIG_URL;
      },
      onMessage: {
        addListener(callback) {
          expect(!listener, "More than one message listener registered");
          listener = callback;
        }
      }
    },
    webNavigation: {
      ...Object.fromEntries(EVENTS.map(name => [name, {
        addListener(callback) { events.get(name).push(callback); }
      }])),
      getAllFrames(details, callback) {
        expect(details.tabId === TAB_ID, "Unexpected frame lookup tab");
        frameLookups += 1;
        if (options.frameLookupError === frameLookups) {
          chrome.runtime.lastError = { message: "Synthetic frame lookup failure" };
          try { callback(null); } finally { delete chrome.runtime.lastError; }
          return;
        }
        callback(copy(frames));
      }
    },
    storage: {
      local: {
        async get(key) {
          if (key === "afk-video-quiz-enabled") return { [key]: options.videoQuizEnabled };
          expect(key === "afk-excluded-course-ids", "Unexpected storage read");
          options.onStorageRead?.();
          return { [key]: copy(options.excluded || []) };
        }
      }
    }
  };
  const fetchStub = async (url, init = {}) => {
    if (url === CONFIG_URL) {
      requests.push({ path: "fixture-config" });
      return {
        ok: !options.configurationMissing,
        json: async () => copy(options.configuration || { port: 8765, token: "synthetic-test-token" })
      };
    }
    const parsed = new URL(url);
    expect(parsed.origin === "http://127.0.0.1:8765", "Unexpected bridge origin");
    expect(init.headers?.["X-Course-Bridge"] === "synthetic-test-token", "Unexpected fixture token");
    const request = {
      path: parsed.pathname,
      method: init.method,
      body: init.body ? JSON.parse(init.body) : null
    };
    requests.push(request);
    let result;
    if (request.path === "/health") {
      expect(request.method === "GET", "Health must use GET");
      result = options.health ? await options.health(request) : { status: "ready" };
    } else if (request.path === "/solve") {
      expect(request.method === "POST", "Solve must use POST");
      result = options.solve ? await options.solve(request) : { status: "pending", job_id: JOB_ID };
    } else if (/^\/jobs\/[a-zA-Z0-9_-]+$/.test(request.path)) {
      expect(request.method === "GET", "Poll must use GET");
      result = options.poll ? await options.poll(request) : { status: "pending" };
    } else if (request.path === "/lectures" || /^\/lectures\/[a-f0-9]{64}$/.test(request.path)) {
      result = options.lecture ? await options.lecture(request) :
        { status: "ready", lecture_id: "a".repeat(64), progress: 100 };
    } else {
      expect(false, "Unexpected bridge path");
    }
    const status = options.bridgeStatus ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => {
      if (options.invalidBridgeJson) throw new SyntaxError("Synthetic malformed JSON");
      return copy(result);
    } };
  };

  vm.runInNewContext(SOURCE, {
    chrome,
    fetch: fetchStub,
    URL,
    AbortController,
    TextEncoder,
    setTimeout: schedule,
    clearTimeout: cancel,
    __afkQuestionPolicy: options.questionPolicy
  }, { filename: "extension/background.js" });
  assert.equal(typeof listener, "function");

  const harness = {
    frames,
    sender: currentSender,
    requests,
    get frameLookups() { return frameLookups; },
    bridgeRequests(route) {
      return requests.filter(request => request.path !== "fixture-config" &&
        (!route || request.path === route));
    },
    send(message, messageSender = currentSender) {
      const capturedSender = copy(messageSender);
      return new Promise((resolve, reject) => {
        const record = { count: 0 };
        replies.push(record);
        const watchdog = schedule(() => reject(new Error("Message response timed out")), 3000);
        try {
          record.keepAlive = listener(copy(message), capturedSender, response => {
            record.count += 1;
            cancel(watchdog);
            resolve(copy(response));
          });
        } catch (error) {
          cancel(watchdog);
          reject(error);
        }
      });
    },
    emit(name, frameId = 0, tabId = TAB_ID) {
      assert.ok(events.has(name), "Unknown mock navigation event");
      assert.equal(events.get(name).length, 1, "Navigation listener must be installed");
      for (const callback of events.get(name)) callback({ tabId, frameId });
    },
    setFrameUrl(frameId, url) {
      const target = frames.find(item => item.frameId === frameId);
      assert.ok(target, "Missing fixture frame");
      target.url = url;
      if (frameId === 0) currentSender.tab.url = url;
    },
    solve(page = frames.find(item => item.frameId === currentSender.frameId).url) {
      return harness.send({ type: "solve", page, question: question() });
    },
    poll(jobId = JOB_ID) {
      return harness.send({ type: "poll", job_id: jobId });
    }
  };
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    assert.deepEqual(unexpected, [], "The test must stay within the mock boundary");
    for (const reply of replies) assert.equal(reply.count, 1, "Each message must receive exactly one reply");
  });
  return harness;
}

function assertPublicScope(reply, frameId = 0, answerScope = ANSWER_SCOPE) {
  assert.deepEqual(reply.scope, {
    tab: TAB_ID,
    frame: frameId,
    answerScope,
    parentChapterCertified: answerScope === ANSWER_SCOPE
  });
  assert.equal(Object.hasOwn(reply, "page"), false);
  assert.equal(Object.hasOwn(reply.scope, "page"), false);
}

test("random video choices obtain a browser-certified scope without the bridge", async t => {
  const h = createHarness(t, {
    ...childFixture(),
    configurationMissing: true,
    health: async () => { throw new Error("The random path must not use the bridge"); },
    questionPolicy: { videoQuiz: true, videoQuizRandomSingleChoice: true }
  });
  const reply = await h.send({ type: "videoQuizScope" });
  assert.equal(reply.status, "ready");
  assertPublicScope(reply, 2);
  assert.deepEqual(h.requests, []);
});

test("random video scope rejects other pages, policy changes and untrusted documents", async t => {
  const cases = [
    ["random disabled", {}, { videoQuiz: true, videoQuizRandomSingleChoice: false }],
    ["video disabled", {}, { videoQuiz: false, videoQuizRandomSingleChoice: true }],
    ["policy absent", {}, undefined],
    ["chapter frame", { sender: sender(), frames: [frame(0, -1, ACTIVE_PAGE)] }],
    ["excluded course", { excluded: ["101"] }],
    ["changed video document", {
      frames: [frame(0, -1, ACTIVE_PAGE), frame(2, 0, CHILD_PAGE, "replacement-video")]
    }]
  ];
  for (const [name, changes, policy = { videoQuiz: true, videoQuizRandomSingleChoice: true }] of cases) {
    await t.test(name, async st => {
      const h = createHarness(st, { ...childFixture(), ...changes,
        questionPolicy: name === "policy absent" ? undefined : policy });
      assert.equal((await h.send({ type: "videoQuizScope" })).status, "hold");
      assert.deepEqual(h.requests, []);
    });
  }
});

test("random scope is recertified if navigation occurs during exclusion lookup", async t => {
  const h = createHarness(t, {
    ...childFixture(),
    questionPolicy: { videoQuiz: true, videoQuizRandomSingleChoice: true },
    onStorageRead() { h.emit("onHistoryStateUpdated", 0); }
  });
  assert.equal((await h.send({ type: "videoQuizScope" })).status, "hold");
  assert.deepEqual(h.requests, []);
});

test("video-only policy blocks chapter solving and polling before contacting the bridge", async t => {
  const f = childFixture();
  f.frames[1].url = f.sender.url = "https://mooc1.chaoxing.com/work/doHomeWorkNew?chapterId=303";
  const h = createHarness(t, { ...f,
    questionPolicy: { videoQuiz: true, chapterHomework: false } });
  assert.equal((await h.solve()).reason, "question_type_paused");
  assert.equal((await h.poll()).reason, "question_type_paused");
  assert.equal(h.bridgeRequests().length, 0);
  assert.equal((await h.send({ type: "health" })).status, "ready");
});

test("video text requests bind bridge evidence to the current certified frame and scope", async t => {
  const h = createHarness(t, { ...childFixture(),
    questionPolicy: { videoQuiz: true, chapterHomework: false } });
  const media = { source: "https://s1.ananas.chaoxing.com/video.mp4?signature=fixture",
    duration: 5, tracks: [{ start: 0, end: 3, text: "Synthetic lecture" }], subtitles: [] };
  const result = await h.send({ type: "lectureStart", page: CHILD_PAGE, media,
    scope: "untrusted-scope" });
  assert.equal(result.status, "ready");
  assert.equal(h.bridgeRequests("/lectures")[0].body.scope, ANSWER_SCOPE);
  assert.equal((await h.send({ type: "lecturePoll", lecture_id: result.lecture_id })).status, "ready");
  const data = { ...question(), lecture_id: result.lecture_id };
  assert.equal((await h.send({ type: "solve", page: CHILD_PAGE, question: data,
    mediaSource: media.source })).status, "pending");
  assert.equal(h.bridgeRequests("/solve")[0].body.question.lecture_id, result.lecture_id);
  h.emit("onHistoryStateUpdated");
  assert.equal((await h.send({ type: "lecturePoll", lecture_id: result.lecture_id })).status, "hold");
  assert.equal((await h.send({ type: "solve", page: CHILD_PAGE, question: data,
    mediaSource: media.source })).status, "hold");
  assert.equal(h.bridgeRequests("/solve").length, 1);
});

test("unowned video evidence, chapter pages and paused videos never reach the lecture bridge", async t => {
  for (const scenario of ["unowned", "chapter", "paused"]) {
    await t.test(scenario, async st => {
      const f = childFixture();
      if (scenario === "chapter") f.frames[1].url = f.sender.url =
        "https://mooc1.chaoxing.com/work/homework?chapterId=303";
      const h = createHarness(st, { ...f, questionPolicy: {
        videoQuiz: scenario !== "paused", chapterHomework: false
      } });
      const result = scenario === "unowned" ?
        await h.send({ type: "solve", page: CHILD_PAGE, question: {
          ...question(), lecture_id: "a".repeat(64)
        } }) : await h.send({ type: "lectureStart", page: f.sender.url, media: {
          source: "https://s1.ananas.chaoxing.com/video.mp4", duration: 5, tracks: [], subtitles: []
        } });
      assert.equal(result.status, "hold");
      assert.equal(h.bridgeRequests().length, 0);
    });
  }
});

test("a late extraction reply cannot recreate evidence ownership after navigation", async t => {
  const started = deferred(), response = deferred();
  const h = createHarness(t, { ...childFixture(), lecture: async () => {
    started.resolve();
    return response.promise;
  } });
  const pending = h.send({ type: "lectureStart", page: CHILD_PAGE, media: {
    source: "https://s1.ananas.chaoxing.com/video.mp4", duration: 5, tracks: [], subtitles: []
  } });
  await started.promise;
  h.emit("onCommitted", 2);
  response.resolve({ status: "ready", lecture_id: "a".repeat(64), progress: 100 });
  assert.equal((await pending).status, "hold");
  assert.equal((await h.send({ type: "lecturePoll", lecture_id: "a".repeat(64) })).status, "hold");
});

test("a late answer poll becomes hold after its document navigates", async t => {
  const started = deferred(), response = deferred();
  const h = createHarness(t, { ...childFixture(), poll: async () => {
    started.resolve();
    return response.promise;
  } });
  await h.solve();
  const pending = h.poll();
  await started.promise;
  h.emit("onCommitted", 2);
  response.resolve({ status: "approve", answer: ["option-a"], source: "ai" });
  assert.equal((await pending).status, "hold");
});

test("switching video sources invalidates the old lecture within the same document", async t => {
  const first = "https://s1.ananas.chaoxing.com/first.mp4";
  const second = "https://s1.ananas.chaoxing.com/second.mp4";
  const h = createHarness(t, { ...childFixture(), lecture: async request => ({
    status: "ready", progress: 100, lecture_id: (request.body?.source === first ? "a" : "b").repeat(64)
  }) });
  const start = source => h.send({ type: "lectureStart", page: CHILD_PAGE,
    media: { source, duration: 5, tracks: [], subtitles: [] } });
  const old = await start(first);
  const current = await start(second);
  assert.notEqual(old.lecture_id, current.lecture_id);
  assert.equal((await h.send({ type: "solve", page: CHILD_PAGE,
    question: { ...question(), lecture_id: old.lecture_id }, mediaSource: second })).status, "hold");
  assert.equal((await h.send({ type: "solve", page: CHILD_PAGE,
    question: { ...question(), lecture_id: current.lecture_id }, mediaSource: first })).status, "hold");
  assert.equal(h.bridgeRequests("/solve").length, 0);
  assert.equal((await h.send({ type: "solve", page: CHILD_PAGE,
    question: { ...question(), lecture_id: current.lecture_id }, mediaSource: second })).status, "pending");
});

test("lecture transport failures remain retryable and a fresh start can recover ownership", async t => {
  let failures = 1;
  const h = createHarness(t, { ...childFixture(), lecture: async () => {
    if (failures-- > 0) throw new TypeError("Synthetic temporary network failure");
    return { status: "pending", lecture_id: "c".repeat(64), progress: 42 };
  } });
  const start = { type: "lectureStart", page: CHILD_PAGE, media: {
    source: "https://s1.ananas.chaoxing.com/recover.mp4",
    duration: 5, tracks: [], subtitles: []
  }, purpose: "question" };
  assert.deepEqual(await h.send(start), {
    status: "hold", reason: "lecture_transport_unavailable", retryable: true
  });
  const pending = await h.send(start);
  assert.equal(pending.status, "pending");
  failures = 1;
  assert.deepEqual(await h.send({ type: "lecturePoll", lecture_id: pending.lecture_id }), {
    status: "hold", reason: "lecture_transport_unavailable", retryable: true
  });
  assert.equal((await h.send(start)).lecture_id, pending.lecture_id);
  assert.equal((await h.send({ type: "lecturePoll", lecture_id: pending.lecture_id })).status, "pending");
});

test("lost lecture ownership requests rebinding without polling unowned evidence", async t => {
  const h = createHarness(t, childFixture());
  const poll = { type: "lecturePoll", lecture_id: "d".repeat(64) };
  assert.deepEqual(await h.send(poll), {
    status: "hold", reason: "lecture_owner_lost", retryable: true
  });
  assert.equal(h.bridgeRequests().length, 0);
  assert.deepEqual(await h.send({ type: "lecturePoll", lecture_id: "invalid" }), { status: "hold" });
  assert.equal(h.bridgeRequests().length, 0);
});

test("terminal lecture holds and solver failures are not advertised as lecture retries", async t => {
  const f = childFixture();
  const h = createHarness(t, { ...f, lecture: async () => ({
    status: "hold", lecture_id: "e".repeat(64), reason: "download_failed", progress: 0
  }), solve: async () => { throw new Error("Synthetic solver failure"); } });
  const result = await h.send({ type: "lectureStart", page: CHILD_PAGE, media: {
    source: "https://s1.ananas.chaoxing.com/failed.mp4",
    duration: 5, tracks: [], subtitles: []
  } });
  assert.equal(result.status, "hold");
  assert.equal(result.retryable, undefined);
  assert.equal((await h.solve()).retryable, undefined);
});

test("permanent configuration, HTTP and response errors do not advertise lecture retries", async t => {
  const cases = [
    ["missing configuration", { configurationMissing: true }],
    ["invalid configuration", { configuration: { port: 8766, token: "synthetic-test-token" } }],
    ["unauthorized HTTP", { bridgeStatus: 401 }],
    ["forbidden HTTP", { bridgeStatus: 403 }],
    ["invalid request HTTP", { bridgeStatus: 422 }],
    ["unsupported service HTTP", { bridgeStatus: 501 }],
    ["malformed JSON", { invalidBridgeJson: true }],
    ["unexpected application exception", { lecture: async () => { throw new Error("Synthetic permanent failure"); } }]
  ];
  for (const [name, options] of cases) {
    await t.test(name, async subtest => {
      const h = createHarness(subtest, { ...childFixture(), ...options });
      const result = await h.send({ type: "lectureStart", page: CHILD_PAGE, media: {
        source: "https://s1.ananas.chaoxing.com/fixture.mp4",
        duration: 5, tracks: [], subtitles: []
      } });
      assert.deepEqual(result, { status: "hold" });
    });
  }
});

test("temporary service statuses and aborted lecture fetches request a later retry", async t => {
  for (const status of [408, 429, 500, 502, 503, 504]) {
    await t.test(String(status), async subtest => {
      const h = createHarness(subtest, { ...childFixture(), bridgeStatus: status });
      assert.deepEqual(await h.send({ type: "lectureStart", page: CHILD_PAGE, media: {
        source: "https://s1.ananas.chaoxing.com/fixture.mp4",
        duration: 5, tracks: [], subtitles: []
      } }), { status: "hold", reason: "lecture_transport_unavailable", retryable: true });
    });
  }
  const h = createHarness(t, { ...childFixture(), lecture: async () => {
    const error = new Error("Synthetic request timeout");
    error.name = "AbortError";
    throw error;
  } });
  assert.equal((await h.send({ type: "lectureStart", page: CHILD_PAGE, media: {
    source: "https://s1.ananas.chaoxing.com/fixture.mp4",
    duration: 5, tracks: [], subtitles: []
  } })).retryable, true);
});

test("foreground extraction promotion preserves current evidence ownership and rejects invalid purposes", async t => {
  const h = createHarness(t, childFixture());
  const media = { source: "https://s2.cldisk.com/video.mp4", duration: 5, tracks: [], subtitles: [] };
  const speculative = await h.send({ type: "lectureStart", page: CHILD_PAGE, media, purpose: "prefetch" });
  const foreground = await h.send({ type: "lectureStart", page: CHILD_PAGE, media, purpose: "question" });
  assert.equal(foreground.lecture_id, speculative.lecture_id);
  assert.deepEqual(h.bridgeRequests("/lectures").map(item => item.body.purpose), ["prefetch", "question"]);
  assert.equal((await h.send({ type: "solve", page: CHILD_PAGE,
    question: { ...question(), lecture_id: foreground.lecture_id }, mediaSource: media.source })).status, "pending");
  assert.equal((await h.send({ type: "lectureStart", page: CHILD_PAGE, media, purpose: "unlimited" })).status, "hold");
  assert.equal(h.bridgeRequests("/lectures").length, 2);
});

test("video-only policy retains the existing authenticated solver for real video frames", async t => {
  const h = createHarness(t, { ...childFixture(),
    questionPolicy: { videoQuiz: true, chapterHomework: false } });
  assert.equal((await h.solve()).status, "pending");
  assert.equal((await h.poll()).status, "pending");
  assert.equal(h.bridgeRequests("/solve").length, 1);
});

test("a paused video policy blocks video solve and poll requests", async t => {
  const h = createHarness(t, { ...childFixture(),
    questionPolicy: { videoQuiz: false, chapterHomework: false } });
  assert.equal((await h.solve()).reason, "question_type_paused");
  assert.equal((await h.poll()).reason, "question_type_paused");
  assert.equal(h.bridgeRequests().length, 0);
});

test("health accepts the initial sender URL while certifying the current chapter", async t => {
  const h = createHarness(t);
  const reply = await h.send({ type: "health" });
  assert.equal(reply.status, "ready");
  assertPublicScope(reply);
  assert.equal(h.bridgeRequests("/health").length, 1);
});

test("same-document query and fragment changes are accepted for top and ordinary child frames", async t => {
  for (const target of ["top", "child"]) {
    for (const change of ["query", "fragment", "query-and-fragment"]) {
      await t.test(`${target}: ${change}`, async st => {
        const fixture = target === "top" ?
          { frames: [frame(0, -1, ACTIVE_PAGE)], sender: sender(0, ACTIVE_PAGE) } : childFixture();
        const active = fixture.frames.find(item => item.frameId === fixture.sender.frameId);
        const changed = change === "query" ? active.url + "&fixture=1" :
          change === "fragment" ? active.url + "#fixture" : active.url + "&fixture=1#fixture";
        active.url = changed;
        if (target === "top") fixture.sender.tab.url = changed;
        const h = createHarness(st, fixture);
        const reply = await h.send({ type: "health" });
        assert.equal(reply.status, "ready");
        assertPublicScope(reply, fixture.sender.frameId);
      });
    }
  }
});

test("document, origin, route, exam and parent-chain failures remain hold", async t => {
  const cases = [
    ["different document", f => { f.frames[0].documentId = "replacement-document"; }],
    ["missing sender document", f => { delete f.sender.documentId; }],
    ["different allowed host", f => {
      f.frames[0].url = ACTIVE_PAGE.replace("mooc1.chaoxing.com", "mooc2.chaoxing.com");
      f.sender.tab.url = f.frames[0].url;
    }],
    ["different origin port", f => {
      f.frames[0].url = ACTIVE_PAGE.replace("mooc1.chaoxing.com", "mooc1.chaoxing.com:8443");
      f.sender.tab.url = f.frames[0].url;
    }],
    ["different allowed pathname", f => {
      f.frames[0].url = ACTIVE_PAGE.replace("/studentstudy?", "/studentstudycourse?");
      f.sender.tab.url = f.frames[0].url;
    }],
    ["current exam query", f => {
      f.frames[0].url += "&mode=exam";
      f.sender.tab.url = f.frames[0].url;
    }],
    ["encoded current exam fragment", f => {
      f.frames[0].url += "#%2565%2578%2561%256d";
      f.sender.tab.url = f.frames[0].url;
    }],
    ["initial sender exam route", f => { f.sender.url += "&mode=exam"; }],
    ["untrusted sender extension", f => { f.sender.id = "different-extension"; }],
    ["missing sender tab", f => { delete f.sender.tab; }],
    ["top URL snapshot mismatch", f => { f.sender.tab.url = INITIAL_PAGE; }],
    ["invalid top parent", f => { f.frames[0].parentFrameId = 9; }],
    ["duplicate frame ID", f => { f.frames.push(copy(f.frames[0])); }],
    ["current frame error", f => { f.frames[0].errorOccurred = true; }],
    ["empty browser frames", f => { f.frames.length = 0; }],
    ["child document changed", f => { f.frames[2].documentId = "replacement-child"; }, true],
    ["child host changed", f => {
      f.frames[2].url = CHILD_PAGE.replace("mooc1.chaoxing.com", "mooc2.chaoxing.com");
    }, true],
    ["child path changed", f => { f.frames[2].url = CHILD_PAGE.replace("index.html", "other.html"); }, true],
    ["missing parent", f => { f.frames[2].parentFrameId = 99; }, true],
    ["cyclic parent", f => { f.frames[1].parentFrameId = 2; }, true],
    ["blank intermediate parent", f => { f.frames[1].url = "about:blank"; }, true],
    ["exam intermediate parent", f => { f.frames[1].url += "?mode=exam"; }, true],
    ["errored intermediate parent", f => { f.frames[1].errorOccurred = true; }, true],
    ["disallowed intermediate parent host", f => {
      f.frames[1].url = "https://mooc1.xuexitong.com/ananas/modules/index.html";
    }, true],
    ["nonchapter top for a child", f => {
      f.frames[0].url = "https://mooc1.chaoxing.com/visit/interaction";
      f.sender.tab.url = f.frames[0].url;
    }, true],
    ["missing top chapter ID", f => {
      f.frames[0].url = ACTIVE_PAGE.replace("&chapterId=303", "");
      f.sender.tab.url = f.frames[0].url;
    }, true],
    ["duplicate top chapter ID", f => {
      f.frames[0].url += "&chapterid=304";
      f.sender.tab.url = f.frames[0].url;
    }, true]
  ];
  for (const [name, mutate, child] of cases) {
    await t.test(name, async st => {
      const fixture = child ? childFixture({ intermediate: true }) :
        { frames: [frame(0, -1, ACTIVE_PAGE)], sender: sender() };
      mutate(fixture);
      const h = createHarness(st, fixture);
      const reply = await h.send({ type: "health" });
      assert.equal(reply.status, "hold");
      assert.equal(h.bridgeRequests().length, 0, "Rejected scope must never reach the bridge");
      assert.equal(Object.hasOwn(reply.scope || {}, "page"), false);
    });
  }
});

test("health allows ordinary top pages and ordinary child frames", async t => {
  await t.test("top course list requires no chapter certification", async st => {
    const list = "https://mooc1.chaoxing.com/visit/interaction";
    const h = createHarness(st, { frames: [frame(0, -1, list)], sender: sender(0, list, list) });
    const reply = await h.send({ type: "health" });
    assert.equal(reply.status, "ready");
    assertPublicScope(reply, 0, "");
  });
  await t.test("ordinary video child accepts a valid intermediate parent", async st => {
    const h = createHarness(st, childFixture({ intermediate: true }));
    const reply = await h.send({ type: "health" });
    assert.equal(reply.status, "ready");
    assertPublicScope(reply, 2);
  });
});

test("health errors and exclusions never expose the internal page", async t => {
  for (const [name, options, status] of [
    ["first frame lookup fails", { frameLookupError: 1 }, "hold"],
    ["second frame lookup fails closed", { frameLookupError: 2 }, "excluded"],
    ["actual course exclusion", { excluded: ["101"] }, "excluded"],
    ["synthetic bridge failure", { health: async () => { throw new Error("Synthetic failure"); } }, "unavailable"]
  ]) {
    await t.test(name, async st => {
      const reply = await createHarness(st, options).send({ type: "health" });
      assert.equal(reply.status, status);
      assert.equal(Object.hasOwn(reply, "page"), false);
      assert.equal(Object.hasOwn(reply.scope, "page"), false);
    });
  }
});

test("solve accepts only the active page and sends the current answer scope", async t => {
  for (const target of ["top", "ordinary-child"]) {
    await t.test(target, async st => {
      const options = target === "top" ? {} : childFixture();
      if (target !== "top") options.sender.url = CHILD_PAGE.replace("303", "302");
      const h = createHarness(st, options);
      const active = h.frames.find(item => item.frameId === h.sender.frameId).url;
      assert.deepEqual(await h.solve(h.sender.url), { status: "hold" });
      assert.equal(h.bridgeRequests("/solve").length, 0);
      assert.deepEqual(await h.solve(active), { status: "pending", job_id: JOB_ID });
      const body = h.bridgeRequests("/solve")[0].body;
      assert.equal(body.page, active);
      assert.deepEqual(body.question, { ...question(), scope: ANSWER_SCOPE, text_format: "visible-dom-v1" });
      assert.equal(Object.hasOwn(body.question, "page"), false);
    });
  }
});

test("poll requires an owned job and forwards only the stub result", async t => {
  const h = createHarness(t, {
    poll: async () => ({ status: "approve", answer: ["option-a"], source: "ai" })
  });
  assert.deepEqual(await h.poll(), { status: "hold", reason: "job_owner_lost", retryable: true });
  assert.equal(h.bridgeRequests(`/jobs/${JOB_ID}`).length, 0);
  await h.solve();
  assert.deepEqual(await h.poll(), { status: "approve", answer: ["option-a"], source: "ai" });
  assert.equal(h.bridgeRequests(`/jobs/${JOB_ID}`).length, 1);
});

test("jobs stay bound to the exact active page and current answer scope without navigation events", async t => {
  for (const change of ["query", "fragment", "ancestor-chapter"]) {
    await t.test(change, async st => {
      const h = createHarness(st, change === "ancestor-chapter" ? childFixture() : {});
      await h.solve();
      h.setFrameUrl(0, change === "query" ? NEXT_PAGE :
        change === "fragment" ? ACTIVE_PAGE + "#next" : NEXT_PAGE);
      assert.deepEqual(await h.poll(), { status: "hold" });
      assert.equal(h.bridgeRequests(`/jobs/${JOB_ID}`).length, 0);
    });
  }
});

test("committed, history and fragment events clear old top and child jobs", async t => {
  for (const event of EVENTS) {
    for (const target of ["top", "child", "child-via-top"]) {
      await t.test(`${event}: ${target}`, async st => {
        const h = createHarness(st, target === "top" ? {} : childFixture());
        await h.solve();
        // Keep URLs unchanged so page/scope binding cannot mask missing invalidation.
        h.emit(event, target === "child" ? 2 : 0);
        assert.deepEqual(await h.poll(), { status: "hold", reason: "job_owner_lost", retryable: true });
        assert.equal(h.bridgeRequests(`/jobs/${JOB_ID}`).length, 0);
        assert.deepEqual(await h.solve(), { status: "pending", job_id: JOB_ID });
        assert.deepEqual(await h.poll(), { status: "pending" });
      });
    }
  }
});

test("clazzid and classid identify the same class and different classes remain isolated", async t => {
  const h = createHarness(t);
  h.setFrameUrl(0, ACTIVE_PAGE.replace("classid=202", "clazzid=202"));
  await h.solve();
  assert.equal(h.bridgeRequests("/solve").at(-1).body.question.scope, ANSWER_SCOPE);
  h.setFrameUrl(0, ACTIVE_PAGE.replace("classid=202", "clazzid=203"));
  assert.equal((await h.poll()).status, "hold");
  await h.solve();
  assert.equal(h.bridgeRequests("/solve").at(-1).body.question.scope,
    ANSWER_SCOPE.replace("classid=202", "classid=203"));
  h.setFrameUrl(0, ACTIVE_PAGE + "&clazzid=203");
  assert.equal((await h.solve()).status, "hold");
  assert.equal(h.bridgeRequests("/solve").length, 2);
});

test("the stored video quiz preference disables automation without the bridge", async t => {
  const h = createHarness(t, { ...childFixture(), videoQuizEnabled: false,
    questionPolicy: { videoQuiz: true, videoQuizRandomSingleChoice: true } });
  assert.deepEqual(await h.send({ type: "videoQuizScope" }),
    { status: "hold", reason: "question_type_paused" });
  assert.equal((await h.solve()).status, "hold");
  assert.equal(h.requests.length, 0);
});

test("unrelated frame and tab navigation preserves an ordinary frame's jobs", async t => {
  for (const event of EVENTS) {
    await t.test(event, async st => {
      const h = createHarness(st, childFixture());
      await h.solve();
      h.emit(event, 99);
      h.emit(event, 0, TAB_ID + 1);
      assert.deepEqual(await h.poll(), { status: "pending" });
      assert.equal(h.bridgeRequests(`/jobs/${JOB_ID}`).length, 1);
    });
  }
});

test("asynchronous solve replies become hold after top or current-frame navigation", async t => {
  for (const event of EVENTS) {
    for (const target of ["top", "child", "child-via-top"]) {
      await t.test(`${event}: ${target}`, async st => {
        const started = deferred();
        const result = deferred();
        const h = createHarness(st, {
          ...(target === "top" ? {} : childFixture()),
          solve: async () => {
            started.resolve();
            return result.promise;
          }
        });
        const pending = h.solve();
        await started.promise;
        h.emit(event, target === "child" ? 2 : 0);
        result.resolve({ status: "approve", job_id: JOB_ID, answer: ["option-a"], source: "ai" });
        assert.deepEqual(await pending, { status: "hold" });
        assert.deepEqual(await h.poll(), { status: "hold", reason: "job_owner_lost", retryable: true });
        assert.equal(h.bridgeRequests(`/jobs/${JOB_ID}`).length, 0);
      });
    }
  }
});
