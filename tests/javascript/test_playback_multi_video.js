"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { createHash } = require("node:crypto");
const { createRequire } = require("node:module");

// Reuse the driver's real bootstrap, clock, storage, chapter tree and controls.
// Only registration of its existing tests is suppressed; product code is unmodified.
const driverPath = path.join(__dirname, "test_playback_driver.js");
const driverRequire = createRequire(driverPath);
const fixtureModule = { exports: {} };
vm.runInNewContext(
  fs.readFileSync(driverPath, "utf8") + "\nmodule.exports = { fixture, playback };\n",
  {
    URL,
    module: fixtureModule,
    exports: fixtureModule.exports,
    __dirname,
    __filename: driverPath,
    require: name => name === "node:test" ? () => {} : driverRequire(name),
  },
  { filename: driverPath },
);
const { fixture } = fixtureModule.exports;
console.log("# playback.js SHA256: " +
  createHash("sha256").update(fixtureModule.exports.playback).digest("hex"));

// 0.3.30 regression handoff / reproducibility evidence (test-only write set):
// Run from tests/javascript:
//   node --test --test-name-pattern=regression: test_playback_multi_video.js
//   node --test test_playback_multi_video.js
// This workspace has no Git metadata; SHA below means the exact loaded source's
// SHA256, also printed above on every run, not an invented Git commit SHA.
// First native run: 2026-10-31T08:07:23Z, playback.js SHA256
//   e622a375f4ff375cbf65c93d88f7c6790f3051906328c98fad347bdce1822d40
// Result: all 3 new top-level regressions / 5 runner tests passed; full file
// passed 15/15. The main thread had already fixed the source before this run.
// The earlier inspection saw SHA256
//   a16398040424631d0bb0b75adcb8be26a4fafe1a4cc75c0dd73ca06d2ade7dfe;
// it was replaced concurrently, so this is NOT a claimed native pre-fix failure.
// Independent old-behavior replays intercepted only fs.readFileSync(playback.js)
// in memory, reusing this file and the original driver fixture. No product file
// was written. Each replay used the first-native-run source above as its base:
// 1. Replace the scan-wide nonMediaUnfinished Set with the current card's
//    unfinished.filter(non-video/non-audio).length. In-memory source SHA256:
//    1a11929ca8a155bc7c6c71febd60b4b34e50c79327091bbd6132301d197a473b
//    FAIL regression 1: jumps actual ["1"], expected ["2"]; recovery was invoked
//    for a nonexistent remaining video. Other regressions passed; exit 1.
// 2. Remove ownedCompletion retention/assignment and require
//    candidates.includes(ownedMedia) for the ended-owner branch. Source SHA256:
//    fa8b3a28c5079212fbbbf51e1c9fa9721209c178bb33241fb1546277beeef43b
//    FAIL regression 2: second.plays actual 1, expected 0; video 1 ended/removed
//    at tick 4, video 2 started at tick 5, before acknowledgement at tick 124.
//    Other regressions passed; exit 1.
// 3. Replace adapter.pause with findMedia()?.pause() only. Source SHA256:
//    316e5e4d04d525e5bf19908810e6f51adc23775e1440a1541206984c9328d713
//    FAIL regression 3, both userStopped and loginRiskControl: actual second
//    player paused=false, expected true. Other regressions passed; exit 1.
// These are explicitly fault-injected failure records, not historical binaries.

// A small DOM extension, not a second playback implementation. Each mounted
// VIDEO lives in its own module iframe and its own .ans-attach-ct with jobid.
// The simulated platform alone publishes completion, on a later clock tick.
function multiVideoFixture({
  count = 4, lazy = false, reportDelay = 3, renderDelay = 6,
  preview = false, directPreview = false, missingJob = false, unreadyFirst = false,
  moduleAttributes = {}, containerObjectId = null,
} = {}) {
  const events = [];
  const pending = [];
  const items = [];
  let clock = 0;
  let mounted = lazy ? Math.min(2, count) : count;
  let revealQueued = false;
  let f;
  const schedule = (delay, callback) => pending.push({ due: clock + delay, callback });
  const record = (kind, detail = {}) => events.push({ kind, tick: clock, ...detail });

  function makeItem(template, index, isPreview = false) {
    const id = isPreview ? "download-preview" : `video-job-${index + 1}`;
    const attrs = {
      src: `/ananas/modules/${isPreview ? "downloadfile" : "video"}/index.html`,
      ...(!isPreview && !missingJob ? { jobid: id } : {}),
      ...(!isPreview ? moduleAttributes : {}),
    };
    let currentTime = 0;
    const listeners = new Map();
    const item = {
      id, completed: false, endedAt: null, reportedAt: null, plays: 0, pauses: 0,
      mediaVisible: true,
      get connected() { return isPreview || index < mounted; },
    };
    const media = {
      ...template,
      tagName: isPreview ? "AUDIO" : "VIDEO",
      currentSrc: unreadyFirst && index === 0 ? "" : `https://media.invalid/${id}.${isPreview ? "mp3" : "mp4"}`,
      duration: unreadyFirst && index === 0 ? NaN : 4,
      paused: true,
      ended: false,
      error: null,
      getAttribute(name) {
        return name === "src" ? this.currentSrc : null;
      },
      play() {
        item.plays++;
        record("play", { id, completed: items.filter(v => v.completed).map(v => v.id) });
        this.paused = false;
        return Promise.resolve();
      },
      pause() { item.pauses++; this.paused = true; },
      addEventListener(type, callback) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(callback);
      },
      dispatchEvent(event) {
        for (const callback of listeners.get(event.type) || []) callback.call(this, event);
        if (typeof this[`on${event.type}`] === "function") this[`on${event.type}`](event);
        return true;
      },
    };
    Object.defineProperties(media, {
      isConnected: { get: () => item.connected && item.mediaVisible },
      currentTime: {
        get: () => currentTime,
        set(value) { record("seek", { id, value }); currentTime = value; },
      },
    });
    const container = {
      tagName: "DIV",
      get isConnected() { return item.connected; },
      classList: { contains: name => name === "ans-job-finished" && item.completed },
      contains: node => node === frame || (directPreview && isPreview && node === media),
      getAttribute: name => name === "data-objectid" ? containerObjectId : null,
      querySelector(selector) {
        if (selector.startsWith("iframe")) return frame;
        if (directPreview && isPreview && selector === "video, audio") return media;
        return null;
      },
      scrollIntoView() {},
    };
    const frame = {
      tagName: "IFRAME",
      get isConnected() { return item.connected; },
      getAttribute: name => attrs[name] ?? null,
      closest: selector => selector === ".ans-attach-ct" ? container : null,
    };
    const mediaDocument = {
      defaultView: { frameElement: frame },
      querySelectorAll: selector =>
        selector === "video, audio" && item.mediaVisible &&
          !(directPreview && isPreview) ? [media] : [],
      querySelector: selector =>
        selector === "video, audio" && item.mediaVisible &&
          !(directPreview && isPreview) ? media : null,
    };
    frame.contentDocument = mediaDocument;
    media.ownerDocument = mediaDocument;
    item.media = media;
    item.container = container;
    item.frame = frame;
    item.attrs = attrs;
    item.removeMedia = () => {
      item.mediaVisible = false;
      record("remove-media", { id });
    };
    item.advance = () => {
      if (!media.isConnected || media.paused || media.ended) return;
      currentTime = Math.min(media.duration, currentTime + 1);
      media.dispatchEvent({ type: "timeupdate", target: media });
      if (currentTime !== media.duration) return;
      media.ended = media.paused = true;
      item.endedAt = clock;
      record("ended", { id });
      media.dispatchEvent({ type: "ended", target: media });
      if (isPreview) return;
      const delay = typeof reportDelay === "function" ? reportDelay(index) : reportDelay;
      schedule(delay, () => {
        item.completed = true;
        item.reportedAt = clock;
        record("completed", { id });
        f.setChapterCount("1", items.filter(v => !v.completed).length);
        if (lazy && !revealQueued && items.slice(0, 2).every(v => v.completed)) {
          revealQueued = true;
          schedule(renderDelay, () => {
            mounted = count;
            record("render", { ids: items.slice(2).map(v => v.id) });
          });
        }
      });
    };
    return item;
  }

  let attachment;
  f = fixture({
    tree: true, withMedia: false, initialCardCount: 1, counts: { "1": count, "2": 1 },
    courseNavigation: {
      advance(reason) { record("course", { reason }); },
    },
    setup({ context, video }) {
      for (let index = 0; index < count; index++) items.push(makeItem(video, index));
      if (preview) attachment = makeItem(video, -1, true);
      const document = context.document;
      if (attachment && directPreview) attachment.media.ownerDocument = document;
      const originalQuery = document.querySelectorAll.bind(document);
      const visible = () => [
        ...items.filter(item => item.connected),
        ...(attachment ? [attachment] : []),
      ];
      document.querySelectorAll = selector => {
        if (selector === ".ans-attach-ct") return visible().map(item => item.container);
        if (selector === "iframe") return visible().map(item => item.frame);
        if (selector === "video, audio") {
          return directPreview && attachment ? [attachment.media] : [];
        }
        return originalQuery(selector);
      };
    },
  });
  f.onNavigation(id => record("chapter", {
    id,
    completed: items.filter(item => item.completed).map(item => item.id),
    ended: items.filter(item => item.media.ended).map(item => item.id),
  }));

  function step() {
    clock++;
    for (const item of [...items, ...(attachment ? [attachment] : [])]) item.advance();
    // Snapshot first: callbacks queued by a platform response run on a later tick.
    const due = pending.filter(entry => entry.due <= clock);
    for (const entry of due) {
      pending.splice(pending.indexOf(entry), 1);
      entry.callback();
    }
    f.run();
  }
  function until(predicate, message, limit = 180) {
    for (let tick = 0; tick < limit && !predicate(); tick++) step();
    assert.ok(predicate(), `${message}; status=${f.status}; events=${JSON.stringify(events)}`);
  }
  return {
    f, items, attachment, events, step, until,
    get mounted() { return mounted; },
    playIds: () => events.filter(event => event.kind === "play").map(event => event.id),
  };
}

function assertNoPrematureNavigation(env) {
  const expected = env.items.map(item => item.id);
  for (const event of env.events.filter(event => event.kind === "chapter")) {
    assert.deepEqual(event.ended, expected, "Chapter changed before all four real videos ended");
    assert.deepEqual(event.completed, expected,
      "Chapter changed before the platform marked all four video tasks complete");
  }
  assert.deepEqual(env.events.filter(event => event.kind === "course"), [],
    "The driver must not terminate/advance the course while the card still has video work");
  assert.equal(env.f.reloads, 0, "Normal playback must not request a reload");
  assert.deepEqual(env.events.filter(event => event.kind === "seek"), [],
    "The driver must not seek to manufacture video completion");
}

for (const lazy of [false, true]) {
  test(`one card processes all four real video jobs before changing chapter (lazy=${lazy})`, () => {
    const env = multiVideoFixture({ lazy, preview: true });
    if (lazy) {
      assert.equal(env.mounted, 2);
      assert.equal(env.items[2].media.isConnected, false);
      assert.equal(env.items[3].media.isConnected, false);
    }
    env.until(() => env.f.jumps.length > 0 ||
      env.f.context.__afkPlaybackRuntime.status().playbackStopped,
    "All four video jobs should finish and then change chapter");
    assertNoPrematureNavigation(env);
    assert.deepEqual(env.playIds(), env.items.map(item => item.id),
      "Each real video must be played once, in DOM order; the download preview must not play");
    assert.deepEqual(Array.from(env.f.jumps), ["2"], "All four tasks must lead to the next chapter");
    for (const item of env.items) {
      assert.ok(item.completed, `${item.id} never received platform completion`);
      assert.ok(item.reportedAt > item.endedAt, "Platform completion must be asynchronous");
    }
    const plays = env.events.filter(event => event.kind === "play");
    for (let index = 1; index < plays.length; index++) {
      assert.ok(plays[index].completed.includes(env.items[index - 1].id),
        `${plays[index].id} started before the platform completed the previous video job`);
    }
    assert.equal(env.attachment.plays, 0, "A downloadfile audio preview is not a video task");
    if (lazy) {
      const render = env.events.find(event => event.kind === "render");
      assert.ok(render, "The second pair must actually be rendered");
      assert.ok(render.tick > env.items[1].reportedAt,
        "The second pair must not exist in the DOM until after the first pair completes");
    }
  });
}

test("regression: three-card scan counts both distinct PDF jobs after a completed video", () => {
  let activeCard = 1;
  let completedVideo;
  const visited = new Set();
  const documentJobs = ["pdf-A", "pdf-B"];
  const f = fixture({
    tree: true, withMedia: false, initialCardCount: 3, counts: { "1": 2, "2": 1 },
    setup({ context, video }) {
      const document = context.document;
      const originalQuery = document.querySelectorAll.bind(document);
      const cards = [1, 2, 3].map(index => ({
        id: `dct${index}`,
        classList: { contains: () => activeCard === index },
        click() { activeCard = index; },
      }));
      const tasks = cards.map((card, index) => {
        const attrs = {
          src: `/ananas/modules/${index === 0 ? "video" : "pdf"}/index.html`,
          jobid: index === 0 ? "completed-video-job" : documentJobs[index - 1],
        };
        const container = {
          tagName: "DIV",
          get isConnected() { return activeCard === index + 1; },
          classList: { contains: name => name === "ans-job-finished" && index === 0 },
          contains: node => node === frame,
          getAttribute: () => null,
          querySelector: selector => selector.startsWith("iframe") ? frame : null,
          scrollIntoView() {},
        };
        const frame = {
          tagName: "IFRAME",
          get isConnected() { return container.isConnected; },
          getAttribute: name => attrs[name] ?? null,
          closest: selector => selector === ".ans-attach-ct" ? container : null,
        };
        frame.contentDocument = {
          defaultView: { frameElement: frame },
          querySelectorAll: selector =>
            index === 0 && selector === "video, audio" ? [completedVideo] : [],
          querySelector: selector =>
            index === 0 && selector === "video, audio" ? completedVideo : null,
        };
        if (index === 0) {
          completedVideo = {
            ...video, currentTime: video.duration, ended: true, paused: true,
            get isConnected() { return container.isConnected; },
            ownerDocument: frame.contentDocument,
          };
        }
        return { container, frame, attrs };
      });
      document.querySelectorAll = selector => {
        if (selector === "ul.prev_ul > li") return cards;
        if (selector === ".ans-attach-ct") {
          visited.add(activeCard);
          return [tasks[activeCard - 1].container];
        }
        if (selector === "iframe") return [tasks[activeCard - 1].frame];
        if (selector === "video, audio") return [];
        return originalQuery(selector);
      };
    },
  });
  for (let tick = 0; tick < 180 && f.jumps.length === 0 &&
    !f.context.__afkPlaybackRuntime.status().playbackStopped; tick++) f.run();
  assert.deepEqual([...visited].sort(), [1, 2, 3], "All three cards must actually be scanned");
  assert.deepEqual(Array.from(f.jumps), ["2"],
    `Tree count 2 is fully explained by PDF A and PDF B across the scan, not just the last card; ` +
    `do not wait for a nonexistent video or reopen chapter 1; status=${f.status}`);
  assert.equal(f.plays, 0, "The already-completed video must not be replayed");
  assert.equal(f.reloads, 0, "Two remaining PDF jobs must not trigger media recovery");
  assert.equal(f.records.has("afk-playback-media-reloads-v1"), false,
    "Non-media work must not consume the media recovery budget");
});

test("regression: removing only the ended VIDEO preserves its pending real job owner", () => {
  const env = multiVideoFixture({ count: 2, reportDelay: 120 });
  const [first, second] = env.items;
  env.until(() => first.media.ended, "The first video must really end before DOM removal");
  assert.equal(first.completed, false);
  assert.match(env.f.status, /等待平台确认任务完成/);
  first.removeMedia();
  assert.equal(first.media.isConnected, false);
  assert.equal(first.container.isConnected, true, "The real task container is still mounted");
  assert.equal(first.frame.isConnected, true, "The module iframe is still mounted");
  assert.equal(first.frame.contentDocument.querySelector("video, audio"), null);
  const timeout = env.f.context.__xuexitongAutoNext.CONSTANTS.TASK_CONFIRMATION_TIMEOUT_MS / 1000;
  const hold = timeout - 2;
  assert.ok(hold > 0 && hold < 120, "Observe the bounded platform receipt window");
  for (let tick = 0; tick < hold; tick++) env.step();
  assert.equal(first.completed, false, "The platform acknowledgement is deliberately still pending");
  assert.equal(second.plays, 0,
    `An absent ended VIDEO must not hand its unfinished job to video 2; events=${JSON.stringify(env.events)}`);
  assert.deepEqual(env.playIds(), [first.id]);
  assert.deepEqual(Array.from(env.f.jumps), [], "Pending job completion must hold chapter navigation");
  assert.equal(env.f.context.__afkPlaybackRuntime.status().playbackStopped, false);
  assert.equal(env.f.reloads, 0);
  env.until(() => second.plays > 0,
    "A surviving ended task must release video 2 after the bounded receipt window");
  assert.equal(first.media.isConnected, false, "The old VIDEO stays absent through acknowledgement");
  assert.equal(first.completed, false, "Local continuation must not alter the platform marker");
  const nextPlay = env.events.find(event => event.kind === "play" && event.id === second.id);
  assert.ok(nextPlay.tick >= first.endedAt + timeout,
    "Video 2 must wait for the bounded receipt window after real ended");
  assert.ok(first.reportedAt === null || nextPlay.tick < first.reportedAt,
    "Local continuation must not require the delayed platform completion marker");
  assert.equal(second.plays, 1);
  assert.deepEqual(Array.from(env.f.jumps), [], "Video 2 remains in the same chapter");
});

test("regression: priority stops pause the actual second player while the ended owner waits", async t => {
  for (const reason of ["userStopped", "loginRiskControl"]) {
    await t.test(reason, () => {
      const env = multiVideoFixture({ count: 2, reportDelay: 120 });
      const [first, second] = env.items;
      env.until(() => first.media.ended, "The original owner must reach real ended");
      assert.equal(first.completed, false);
      assert.match(env.f.status, /等待平台确认任务完成/);
      assert.equal(second.plays, 0, "The driver has not started the second video");
      // Keep the ended owner mounted to isolate pause-target selection from
      // the separate owner-disappearance regression. The page/user starts 2.
      second.media.play();
      assert.equal(second.media.paused, false);
      assert.equal(second.media.ended, false);
      assert.equal(first.media.ended, true);
      assert.equal(first.media.paused, true);
      if (reason === "userStopped") env.f.stop();
      else {
        env.f.warning("多端登录");
        env.f.run();
      }
      assert.equal(second.media.paused, true,
        `${reason} must pause actual video 2, not only the ended completion owner`);
      assert.ok(second.pauses > 0, "The actual active player's pause() must be invoked");
      assert.equal(env.f.context.__afkPlaybackRuntime.status().playbackStopped, true);
      assert.equal(env.f.timers.size, 0, "A priority stop must cancel the driver timer");
      assert.equal(env.f.context.__afkPlaybackControl.create({
        storage: env.f.context.sessionStorage, getUrl: () => env.f.context.location.href,
      }).reason(), reason, "The real stop reason must be retained");
      const plays = second.plays;
      for (let tick = 0; tick < 10; tick++) env.f.run();
      assert.equal(second.plays, plays, "A stopped driver must not restart video 2");
      assert.equal(second.media.paused, true);
      assert.equal(first.completed, false, "Stopping must not manufacture task completion");
      assert.deepEqual(Array.from(env.f.jumps), []);
      assert.equal(env.f.reloads, 0);
    });
  }
});

test("ended without platform completion continues after the bounded receipt window", () => {
  const env = multiVideoFixture({ reportDelay: 120 });
  env.until(() => env.items[0].media.ended, "The first video should end normally");
  assert.equal(env.items[0].completed, false);
  const timeout = env.f.context.__xuexitongAutoNext.CONSTANTS.TASK_CONFIRMATION_TIMEOUT_MS / 1000;
  const hold = timeout - 2;
  for (let tick = 0; tick < hold; tick++) env.step();
  assert.equal(env.items[0].completed, false, "The platform response is still pending");
  assert.deepEqual(env.playIds(), ["video-job-1"],
    "Do not switch before the platform receipt grace expires");
  assert.deepEqual(Array.from(env.f.jumps), [], "Pending platform completion must hold chapter navigation");
  env.until(() => env.items[1].plays > 0,
    "Continue to the next video after real ended and the bounded receipt wait");
  assert.equal(env.items[0].completed, false, "The platform marker remains untouched");
  assert.equal(env.items[1].plays, 1);
  assert.deepEqual(Array.from(env.f.jumps), [], "A later video remains in the current chapter");
  assert.equal(env.f.context.__afkPlaybackRuntime.status().playbackStopped, false,
    "The bounded local continuation must not stop the driver");
  const next = env.events.find(event => event.kind === "play" && event.id === "video-job-2");
  assert.ok(next.tick >= env.items[0].endedAt + timeout,
    "Playback waits the full grace period after the real ended event");
  assert.ok(env.items[0].reportedAt === null || next.tick < env.items[0].reportedAt,
    "Playback does not depend on a delayed platform marker");
});

test("the last ended video can advance after the bounded receipt window", () => {
  const env = multiVideoFixture({ reportDelay: index => index === 3 ? 120 : 3 });
  env.until(() => env.items[3].media.ended, "All four videos should end normally");
  const timeout = env.f.context.__xuexitongAutoNext.CONSTANTS.TASK_CONFIRMATION_TIMEOUT_MS / 1000;
  for (let tick = 0; tick < timeout - 2; tick++) env.step();
  assert.equal(env.items[3].completed, false);
  assert.ok(env.items.slice(0, 3).every(item => item.completed));
  assert.deepEqual(Array.from(env.f.jumps), [],
    "Do not leave before the platform receipt grace expires");
  assert.equal(env.f.context.__afkPlaybackRuntime.status().playbackStopped, false);
  env.until(() => env.f.jumps.length > 0,
    "The next chapter should become reachable after real ended and the bounded receipt wait");
  assert.equal(env.items[3].completed, false, "The final platform marker remains untouched");
  assert.ok(env.items[3].reportedAt === null || env.events.find(event =>
    event.kind === "chapter").tick < env.items[3].reportedAt);
  assert.equal(env.f.reloads, 0);
  assert.deepEqual(env.events.filter(event => event.kind === "seek"), []);
});

for (const directPreview of [false, true]) {
  test(`downloadfile audio preview is not a platform task (direct=${directPreview})`, () => {
    const env = multiVideoFixture({ count: 0, preview: true, directPreview });
    for (let tick = 0; tick < 4; tick++) env.step();
    assert.match(env.f.status, /本卡片无任务点/,
      "A downloadfile attachment must not increase the platform task count");
    assert.equal(env.attachment.plays, 0, "An attachment preview must not be auto-played");
    assert.equal(env.attachment.container.__afkSyntheticTaskId, undefined,
      "A preview must not receive a synthetic platform task ID");
  });
}

for (const [label, options] of [
  ["no identity attributes", {}],
  ["data.objectid only", { moduleAttributes: { data: '{"objectid":"object-only"}' } }],
  ["module data-objectid only", { moduleAttributes: { "data-objectid": "object-only" } }],
  ["container data-objectid only", { containerObjectId: "object-only" }],
]) {
  test(`missing jobid never fabricates a platform task ID (${label})`, () => {
    const env = multiVideoFixture({ count: 1, missingJob: true, ...options });
    for (let tick = 0; tick < 2; tick++) env.step();
    assert.equal(env.items[0].attrs.jobid, undefined, "The platform has not assigned a jobid");
    assert.equal(env.items[0].container.__afkSyntheticTaskId, undefined,
      "Do not synthesize a platform task ID for a real video with no jobid");
    assert.match(env.f.status, /本卡片无任务点/,
      "Object IDs and local media keys are not platform job IDs");
    // A real late jobid must be accepted, rather than permanently ignoring this DOM.
    env.items[0].attrs.jobid = "platform-late-job";
    env.until(() => /本卡片 0\/1/.test(env.f.status),
      "The task must become visible when the platform supplies its actual jobid", 10);
    assert.equal(env.items[0].attrs.jobid, "platform-late-job");
    assert.equal(env.items[0].container.__afkSyntheticTaskId, undefined);
  });
}

test("an unidentified video does not block other tasks on the same card", () => {
  const env = multiVideoFixture({ count: 2, missingJob: true });
  const [unidentified, identified] = env.items;
  identified.attrs.jobid = identified.id;
  env.until(() => identified.plays > 0, "the identified video should start", 10);
  assert.equal(unidentified.plays, 0);
  for (let tick = 0; tick < 90; tick++) env.step();
  assert.match(env.f.status, /平台未提供剩余视频或音频的任务编号/);
  assert.equal(unidentified.plays, 0);
});

test("a later player waits for the first task's source", () => {
  const env = multiVideoFixture({ count: 2, unreadyFirst: true });
  const [first, second] = env.items;
  for (let tick = 0; tick < 8; tick++) env.step();
  assert.equal(first.plays + second.plays, 0);
  first.media.currentSrc = `https://media.invalid/${first.id}.mp4`;
  first.media.duration = 4;
  env.until(() => first.plays > 0, "the first task should start once its source is ready", 10);
  assert.equal(second.plays, 0);
});
