"use strict";

if (typeof importScripts === "function") importScripts("question_policy.js");
if (typeof importScripts === "function") importScripts("course_navigation_background.js");

const EXAM = /exam|kaoshi|考试/i;
const TYPES = new Set(["single", "multiple", "true_false"]);
const JOB_OWNERSHIP_MS = 45 * 60 * 1000;
const VIDEO_QUIZ_ENABLED = "afk-video-quiz-enabled";
const RETRYABLE_JOBS = new Set([
  "job_storage_unavailable", "script_cache_unavailable", "codex_login_required",
  "cached_question_invalid", "job_result_invalid", "script_record_invalidated", "solver_busy", "solver_timeout"
]);
const RETRYABLE_LECTURES = new Set(["download_timeout", "download_unavailable", "lecture_busy", "storage_failed"]);
let configuration;
const ownedJobs = new Map();
const ownedLectures = new Map();
const activeLectures = new Map();
const navigationVersions = new Map();

function invalidateJobs(details) {
  const key = `${details.tabId}:${details.frameId}`;
  navigationVersions.set(key, (navigationVersions.get(key) || 0) + 1);
  for (const key of ownedJobs.keys()) {
    if (key.startsWith(`${details.tabId}:`) &&
        (details.frameId === 0 || key.startsWith(`${details.tabId}:${details.frameId}:`))) {
      ownedJobs.delete(key);
    }
  }
  for (const key of ownedLectures.keys()) {
    if (key.startsWith(`${details.tabId}:`) &&
        (details.frameId === 0 || key.startsWith(`${details.tabId}:${details.frameId}:`))) {
      ownedLectures.delete(key);
    }
  }
  for (const key of activeLectures.keys()) {
    if (key.startsWith(`${details.tabId}:`) &&
        (details.frameId === 0 || key.startsWith(`${details.tabId}:${details.frameId}:`))) {
      activeLectures.delete(key);
    }
  }
}

chrome.webNavigation.onCommitted.addListener(invalidateJobs);
chrome.webNavigation.onHistoryStateUpdated.addListener(invalidateJobs);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(invalidateJobs);

function navigationVersion(sender) {
  return `${navigationVersions.get(`${sender.tab.id}:0`) || 0}:${
    navigationVersions.get(`${sender.tab.id}:${sender.frameId}`) || 0}`;
}

function jobOwner(sender, jobId) {
  return `${sender.tab.id}:${sender.frameId ?? 0}:${sender.documentId || sender.url}:${jobId}`;
}

function allowedPage(value) {
  try {
    const url = new URL(value);
    let route = url.pathname + url.search + url.hash;
    for (let i = 0; i < 2; i += 1) {
      try { route = decodeURIComponent(route); } catch { break; }
    }
    return url.protocol === "https:" && !url.username && !url.password &&
      (url.hostname === "chaoxing.com" || url.hostname.endsWith(".chaoxing.com") ||
        url.hostname === "mooc1.xuexitong.com") && !EXAM.test(route);
  } catch {
    return false;
  }
}

function parentChapterContext(value) {
  if (!allowedPage(value)) return false;
  const url = new URL(value);
  if (!(url.hostname === "chaoxing.com" || url.hostname.endsWith(".chaoxing.com")) ||
      !/^\/mycourse\/(?:studentstudy|studentstudycourse)\/?$/i.test(url.pathname)) return false;
  const chapters = [...url.searchParams].filter(([key]) => /^(?:chapterid|knowledgeid)$/i.test(key));
  return chapters.length > 0 && chapters.every(([, id]) => /^\d+$/.test(id)) &&
    new Set(chapters.map(([key]) => key.toLowerCase())).size === chapters.length;
}

function answerScope(value) {
  const url = new URL(value);
  const ids = new Map();
  for (const [name, id] of url.searchParams) {
    const key = name.toLowerCase() === "clazzid" ? "classid" : name.toLowerCase();
    if (!/^(?:courseid|classid|chapterid|knowledgeid)$/.test(key)) continue;
    if (!/^\d{1,32}$/.test(id) || (ids.has(key) && ids.get(key) !== id)) return null;
    ids.set(key, id);
  }
  return ids.size ? url.origin + url.pathname + "?" +
    [...ids].sort().map(([key, id]) => `${key}=${id}`).join("&") : "";
}

function browserFrames(tabId) {
  return new Promise(resolve => {
    let done = false;
    const finish = frames => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(frames);
    };
    const timer = setTimeout(() => finish(null), 2000);
    try {
      chrome.webNavigation.getAllFrames({ tabId }, frames => {
        finish(chrome.runtime.lastError ? null : frames);
      });
    } catch { finish(null); }
  });
}

async function trustedFrameScope(sender) {
  const frameId = sender.frameId;
  if (!Number.isInteger(sender.tab.id) || !Number.isInteger(frameId) || frameId < 0 ||
      typeof sender.documentId !== "string" || !sender.documentId ||
      typeof sender.tab.url !== "string") return null;
  const frames = await browserFrames(sender.tab.id);
  if (!Array.isArray(frames) || !frames.length) return null;
  const byId = new Map();
  for (const frame of frames) {
    if (!frame || !Number.isInteger(frame.frameId) || frame.frameId < 0 || byId.has(frame.frameId)) return null;
    byId.set(frame.frameId, frame);
  }
  const current = byId.get(frameId);
  if (!current || current.documentId !== sender.documentId || !allowedPage(sender.url)) return null;
  if (current.url !== sender.url) {
    // History navigation retains the content script's initial sender URL. Only
    // accept the browser-certified document on the same origin and route.
    const initial = new URL(sender.url);
    const active = new URL(current.url);
    if (initial.origin !== active.origin || initial.pathname !== active.pathname) return null;
  }
  const seen = new Set();
  let frame = current;
  while (frame) {
    if (seen.has(frame.frameId) || frame.errorOccurred || !allowedPage(frame.url)) return null;
    seen.add(frame.frameId);
    if (frame !== current) {
      const host = new URL(frame.url).hostname;
      if (host !== "chaoxing.com" && !host.endsWith(".chaoxing.com")) return null;
    }
    if (frame.frameId === 0) {
      if (frame.parentFrameId !== -1 || frame.url !== sender.tab.url ||
          (frameId !== 0 && !parentChapterContext(frame.url))) return null;
      const scope = answerScope(frame.url);
      if (scope === null) return null;
      return { tab: sender.tab.id, frame: frameId, page: current.url,
        answerScope: scope, parentChapterCertified: parentChapterContext(frame.url) };
    }
    if (!Number.isInteger(frame.parentFrameId) || frame.parentFrameId < 0) return null;
    frame = byId.get(frame.parentFrameId);
  }
  return null;
}

async function excludedCourse(sender) {
  const frames = await browserFrames(sender.tab.id);
  if (!Array.isArray(frames)) return true;
  const byId = new Map(frames.map(frame => [frame.frameId, frame]));
  const ids = new Set();
  const seen = new Set();
  for (let frame = byId.get(sender.frameId); frame; frame = byId.get(frame.parentFrameId)) {
    if (seen.has(frame.frameId)) return true;
    seen.add(frame.frameId);
    for (const [key, value] of new URL(frame.url).searchParams) {
      if (/^courseid$/i.test(key) && /^\d{1,32}$/.test(value)) ids.add(value.replace(/^0+(?=\d)/, ""));
    }
    if (frame.frameId === 0) break;
  }
  const stored = await chrome.storage.local.get("afk-excluded-course-ids");
  const excluded = stored["afk-excluded-course-ids"];
  return Array.isArray(excluded) && excluded.some(id =>
    typeof id === "string" && /^\d{1,32}$/.test(id) &&
      ids.has(id.replace(/^0+(?=\d)/, "")));
}

async function bridgeConfiguration() {
  if (!configuration) {
    configuration = (async () => {
      const response = await fetch(chrome.runtime.getURL("bridge-config.json"), {
        cache: "no-store", credentials: "omit"
      });
      if (!response.ok) throw new Error("configuration");
      const config = await response.json();
      if (config.port !== 8765 || typeof config.token !== "string" ||
          !config.token.trim() || config.token.length > 4096 || /[\r\n]/.test(config.token)) {
        throw new Error("configuration");
      }
      return { token: config.token, port: config.port };
    })();
  }
  try {
    return await configuration;
  } catch {
    configuration = undefined;
    throw new Error("configuration");
  }
}

function validQuestion(question) {
  if (!question || typeof question !== "object" || !TYPES.has(question.type) ||
      typeof question.id !== "string" || !question.id.trim() ||
      typeof question.stem !== "string" || !question.stem.trim() ||
      question.stem.length > 20000 || question.complete !== true ||
      !Array.isArray(question.images) || question.images.length !== 0 ||
      typeof question.context !== "string" || question.context.length > 50000 ||
      !Array.isArray(question.options) || question.options.length < 2 ||
      question.options.length > 20) return false;
  const ids = new Set();
  for (const option of question.options) {
    if (!option || typeof option.id !== "string" || !option.id.trim() ||
        typeof option.text !== "string" || !option.text.trim() || ids.has(option.id)) return false;
    ids.add(option.id);
  }
  return true;
}

async function questionAutomationAllowed(value) {
  const policy = globalThis.__afkQuestionPolicy;
  const video = new URL(value).pathname === "/ananas/modules/video/index.html";
  if (!video) return policy?.chapterHomework !== false;
  if (policy?.videoQuiz === false) return false;
  const stored = await chrome.storage.local.get(VIDEO_QUIZ_ENABLED);
  return stored[VIDEO_QUIZ_ENABLED] !== false;
}

class TemporaryBridgeError extends Error {}

async function bridgeFetch(path, body, timeout) {
  const config = await bridgeConfiguration();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
        method: body ? "POST" : "GET",
        headers: { "X-Course-Bridge": config.token, ...(body ? {
          "Content-Type": "application/json"
        } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        credentials: "omit", cache: "no-store", redirect: "error",
        signal: controller.signal
      });
    } catch (error) {
      if (["AbortError", "TypeError"].includes(error?.name)) throw new TemporaryBridgeError();
      throw error;
    }
    if (!response.ok) {
      if ([408, 429, 500, 502, 503, 504].includes(response.status) ||
          (response.status === 404 && path.startsWith("/jobs/"))) throw new TemporaryBridgeError();
      throw new Error("bridge");
    }
    try {
      return await response.json();
    } catch (error) {
      if (["AbortError", "TypeError"].includes(error?.name)) throw new TemporaryBridgeError();
      throw error;
    }
  } finally {
    clearTimeout(timer);
  }
}

function jobResult(result, needsJob) {
  if (!result || !["pending", "approve", "hold"].includes(result.status) ||
      (needsJob && (typeof result.job_id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(result.job_id)))) {
    return { status: "hold" };
  }
  const reply = { status: result.status };
  if (["script", "ai"].includes(result.source)) reply.source = result.source;
  if (needsJob) reply.job_id = result.job_id;
  if (result.status === "pending" && ["queued", "running"].includes(result.phase)) reply.phase = result.phase;
  if (result.status === "hold" && RETRYABLE_JOBS.has(result.reason)) {
    Object.assign(reply, { reason: result.reason, retryable: true });
  }
  if (result.status === "approve") {
    if (!Array.isArray(result.answer) || !result.answer.length ||
        !result.answer.every(id => typeof id === "string")) return { status: "hold" };
    reply.answer = result.answer;
  }
  return reply;
}

function lectureResult(result) {
  if (!result || !["pending", "ready", "hold"].includes(result.status) ||
      typeof result.lecture_id !== "string" || !/^[a-f0-9]{64}$/.test(result.lecture_id)) {
    return { status: "hold" };
  }
  const reply = { status: result.status, lecture_id: result.lecture_id,
    progress: Number.isFinite(result.progress) ? Math.max(0, Math.min(100, result.progress)) : 0 };
  if (result.status === "hold" && RETRYABLE_LECTURES.has(result.reason)) {
    Object.assign(reply, { reason: result.reason, retryable: true });
  }
  return reply;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (["courseNavigation", "courseNavigationGate"].includes(message?.type)) return false;
  if (sender.id !== chrome.runtime.id || !sender.tab || !allowedPage(sender.url) ||
      (sender.tab.url && !allowedPage(sender.tab.url)) || !message ||
      !["health", "videoQuizScope", "solve", "poll", "lectureStart", "lecturePoll"].includes(message.type)) {
    sendResponse({ status: "hold" });
    return false;
  }
  const version = navigationVersion(sender);
  let scope = { tab: sender.tab.id, frame: sender.frameId ?? 0,
    parentChapterCertified: false };
  (async () => {
    try {
      const trusted = await trustedFrameScope(sender);
      if (!trusted) {
        sendResponse(message.type === "health" ? { status: "hold", scope } : { status: "hold" });
        return;
      }
      const { page: activePage, ...publicScope } = trusted;
      scope = publicScope;
      if (await excludedCourse(sender)) {
        sendResponse(message.type === "health" ? { status: "excluded", scope } :
          { status: "hold", reason: "course_excluded" });
        return;
      }
      if (message.type === "health") {
        const result = await bridgeFetch("/health", null, 10000);
        sendResponse({
          status: ["ready", "checking", "login_required"].includes(result.status) ? result.status : "unavailable",
          scope
        });
        return;
      }
      if (!await questionAutomationAllowed(activePage) || navigationVersion(sender) !== version) {
        sendResponse({ status: "hold", reason: "question_type_paused" });
        return;
      }
      if (message.type === "videoQuizScope") {
        if (globalThis.__afkQuestionPolicy?.videoQuizRandomSingleChoice !== true ||
            !trusted.parentChapterCertified || !trusted.answerScope ||
            new URL(activePage).pathname !== "/ananas/modules/video/index.html") {
          sendResponse({ status: "hold" });
          return;
        }
        // Random video choices use no AI service. Recertify the browser's
        // current document after the asynchronous exclusion lookup instead.
        const current = await trustedFrameScope(sender);
        if (!current || navigationVersion(sender) !== version ||
            current.page !== activePage || current.answerScope !== trusted.answerScope ||
            current.parentChapterCertified !== true) {
          sendResponse({ status: "hold" });
          return;
        }
        sendResponse({ status: "ready", scope });
        return;
      }
      if (message.type === "lectureStart" || message.type === "lecturePoll") {
        if (!trusted.parentChapterCertified || !trusted.answerScope ||
            new URL(activePage).pathname !== "/ananas/modules/video/index.html") {
          sendResponse({ status: "hold" });
          return;
        }
        if (message.type === "lectureStart") {
          const media = message.media;
          const purpose = message.purpose ?? "question";
          if (message.page !== activePage || !media || typeof media.source !== "string" ||
              media.source.length > 16384 || !Number.isFinite(media.duration) ||
              media.duration <= 0 || media.duration > 21600 ||
              !Array.isArray(media.tracks) || !Array.isArray(media.subtitles) ||
              !["prefetch", "question"].includes(purpose)) {
            sendResponse({ status: "hold" });
            return;
          }
          const body = { scope: trusted.answerScope, source: media.source,
            duration: media.duration, tracks: media.tracks, subtitles: media.subtitles };
          if (new TextEncoder().encode(JSON.stringify(body)).length > 4_000_000) {
            sendResponse({ status: "hold" });
            return;
          }
          const owner = jobOwner(sender, "lecture");
          const fingerprint = JSON.stringify(body);
          body.purpose = purpose;
          let active = activeLectures.get(owner);
          if (active?.fingerprint !== fingerprint) {
            active = { fingerprint, source: media.source };
            activeLectures.set(owner, active);
          }
          const result = lectureResult(await bridgeFetch("/lectures", body, 12000));
          if (navigationVersion(sender) !== version || activeLectures.get(owner) !== active) {
            sendResponse({ status: "hold" });
            return;
          }
          for (const [key, record] of ownedLectures) {
            if (record.expiry <= Date.now()) ownedLectures.delete(key);
          }
          if (result.lecture_id) {
            active.id = result.lecture_id;
            ownedLectures.set(jobOwner(sender, result.lecture_id), {
              page: activePage, scope: trusted.answerScope, expiry: Date.now() + 7 * 3600000, active
            });
          }
          sendResponse(result);
          return;
        }
        const id = message.lecture_id;
        if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) {
          sendResponse({ status: "hold" });
          return;
        }
        const owned = ownedLectures.get(jobOwner(sender, id));
        if (!owned || owned.expiry <= Date.now() ||
            owned.page !== activePage || owned.scope !== trusted.answerScope ||
            activeLectures.get(jobOwner(sender, "lecture")) !== owned.active || owned.active.id !== id) {
          sendResponse({ status: "hold", reason: "lecture_owner_lost", retryable: true });
          return;
        }
        const result = lectureResult(await bridgeFetch(`/lectures/${id}`, null, 12000));
        sendResponse(navigationVersion(sender) === version ? result : { status: "hold" });
        return;
      }
      if (message.type === "solve") {
        if (message.page !== activePage || !validQuestion(message.question)) {
          sendResponse({ status: "hold" });
          return;
        }
        const question = Object.fromEntries(
          ["id", "type", "stem", "options", "complete", "images", "context"]
            .map(key => [key, message.question[key]])
        );
        question.options = question.options.map(({ id, text }) => ({ id, text }));
        question.scope = trusted.answerScope;
        question.text_format = "visible-dom-v1";
        if (message.question.lecture_id !== undefined) {
          const id = message.question.lecture_id;
          const owned = typeof id === "string" ? ownedLectures.get(jobOwner(sender, id)) : null;
          if (!owned || !/^[a-f0-9]{64}$/.test(id) || owned.expiry <= Date.now() ||
              owned.page !== activePage || owned.scope !== trusted.answerScope ||
              activeLectures.get(jobOwner(sender, "lecture")) !== owned.active || owned.active.id !== id ||
              message.mediaSource !== owned.active.source ||
              new URL(activePage).pathname !== "/ananas/modules/video/index.html") {
            sendResponse({ status: "hold" });
            return;
          }
          question.lecture_id = id;
        }
        const body = { page: activePage, question };
        if (new TextEncoder().encode(JSON.stringify(body)).length > 100000) {
          sendResponse({ status: "hold" });
          return;
        }
        const result = jobResult(await bridgeFetch("/solve", body, 10000), true);
        if (navigationVersion(sender) !== version) {
          sendResponse({ status: "hold" });
          return;
        }
        if (result.job_id) {
          for (const [key, record] of ownedJobs) {
            if (record.expiry <= Date.now()) ownedJobs.delete(key);
          }
          ownedJobs.set(jobOwner(sender, result.job_id), {
            expiry: Date.now() + JOB_OWNERSHIP_MS, page: activePage, scope: trusted.answerScope
          });
        }
        sendResponse(result);
        return;
      }
      const owned = typeof message.job_id === "string" ?
        ownedJobs.get(jobOwner(sender, message.job_id)) : null;
      if (typeof message.job_id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(message.job_id) ||
          (owned && (owned.page !== activePage || owned.scope !== trusted.answerScope))) {
        sendResponse({ status: "hold" });
        return;
      }
      if (!owned || owned.expiry <= Date.now()) {
        sendResponse({ status: "hold", reason: "job_owner_lost", retryable: true });
        return;
      }
      const result = jobResult(await bridgeFetch(`/jobs/${message.job_id}`, null, 10000), false);
      sendResponse(navigationVersion(sender) === version ? result : { status: "hold" });
    } catch (error) {
      // Neither backend errors nor request data are logged or returned to the page.
      sendResponse(message.type === "health" ? { status: "unavailable", scope } :
        error instanceof TemporaryBridgeError && ["lectureStart", "lecturePoll", "solve", "poll"].includes(message.type)
          ? { status: "hold", reason: message.type.startsWith("lecture") ?
            "lecture_transport_unavailable" : "job_transport_unavailable", retryable: true }
          : { status: "hold" });
    }
  })();
  return true;
});
