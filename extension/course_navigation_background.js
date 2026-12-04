// Loaded by background.js with importScripts; keep all names private.
(() => {
  "use strict";

  const STATE_KEY = "afk-course-navigation-v1";
  const EXCLUDED_KEY = "afk-excluded-course-ids";
  const FALLBACK_PORTAL = "https://i.mooc.chaoxing.com/space/index";
  const PENDING_TTL = 10 * 60 * 1000;
  const RECEIPT_TTL = 24 * 60 * 60 * 1000;
  const DEFERRED_TTL = 12 * 60 * 60 * 1000;
  const GATE_TIMEOUT_MS = 2000;
  const MAX_ATTEMPTS = 32;
  const MAX_IDS = 4096;
  const MAX_RECEIPTS = 128;
  const MAX_DEFERRED = 256;
  const MAX_TERMINAL_RECEIPTS = 128;
  const MAX_RETURN_ATTEMPTS = 3;
  const RETURN_RETRY_MS = 10000;
  const ADVANCE_REASONS = new Set([
    "courseCompleted", "scanFinishedWithUnfinished", "scanFinishedUnverified",
    "mediaLoadFailed", "mediaNotFound", "stalled", "playbackRefused",
    "manualPause", "focusLostPause"
  ]);
  const NO_CONTENT_REASONS = new Set(["noChapters", "noStudyContent"]);
  const ACTIONS = new Set([
    "status", "portal", "face", "retryFaces", "claim", "open", "chapter", "arrived", "empty", "advance", "noContent"
  ]);
  const ENTRY_PATHS = new Set([
    "/visit/stucoursemiddle", "/mycourse/stu",
    "/mycourse/studentstudy", "/mycourse/studentstudycourse"
  ]);
  let serial = Promise.resolve();

  function courseId(value) {
    if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
    if (typeof value !== "string" || !/^\d{1,32}$/.test(value)) return null;
    const id = value.replace(/^0+(?=\d)/, "");
    return id === "0" ? null : id;
  }

  function ids(values, limit = MAX_IDS) {
    if (values === undefined) return [];
    if (!Array.isArray(values) || values.length > MAX_IDS * 2) throw new Error("state");
    const unique = [...new Set(values.map(courseId).filter(Boolean))];
    if (unique.length > limit) throw new Error("limit");
    return unique;
  }

  function page(value) {
    if (typeof value !== "string" || value.length > 16384) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.username || url.password || url.port ||
          !(url.hostname === "chaoxing.com" || url.hostname.endsWith(".chaoxing.com") ||
            url.hostname === "mooc1.xuexitong.com")) return null;
      let route = url.pathname + url.search + url.hash;
      for (let count = 0; count < 4; count += 1) {
        if (/exam|kaoshi|考试/i.test(route)) return null;
        let decoded;
        try { decoded = decodeURIComponent(route); } catch { return null; }
        if (decoded === route) return url;
        route = decoded;
      }
      return /exam|kaoshi|考试/i.test(route) ? null : url;
    } catch {
      return null;
    }
  }

  function platform(url) {
    return url.hostname === "chaoxing.com" || url.hostname.endsWith(".chaoxing.com");
  }

  function portalTop(url) {
    return platform(url) && (
      (url.hostname === "i.mooc.chaoxing.com" && url.pathname === "/space/index") ||
      (url.hostname === "i.chaoxing.com" && url.pathname === "/base") ||
      url.pathname === "/visit/courses"
    );
  }

  function portalFrame(url) {
    return portalTop(url) ||
      (url.hostname === "mooc2-ans.chaoxing.com" && url.pathname === "/visit/interaction");
  }

  function courseContext(url) {
    const prefixedWrapper = url.hostname === "mooc2-ans.chaoxing.com" &&
      url.pathname === "/mooc2-ans/mycourse/stu";
    if (!platform(url) || !(prefixedWrapper ||
        /^\/(?:mycourse\/(?:stu|studentcourse|studentstudy|studentstudycourse)|visit\/stucoursemiddle)\/?$/.test(
          url.pathname))) return null;
    const fields = [...url.searchParams].filter(([key]) => /^courseid$/i.test(key));
    if (fields.length !== 1) return null;
    const id = courseId(fields[0][1]);
    if (!id) return null;
    // Keep the earlier protocol's studentstudy-only face/arrival boundary.
    return { id, study: /^\/mycourse\/studentstudy\/?$/.test(url.pathname) };
  }

  function entryUrl(value, selected) {
    if (typeof value !== "string" || /[\u0000-\u0020\u007f\\#]/.test(value)) return null;
    const url = page(value);
    if (!url || !platform(url) || !ENTRY_PATHS.has(url.pathname)) return null;
    const course = courseContext(url);
    if (!course || course.id !== selected) return null;
    // Deeply nested escaping must not evade the bounded exam check in page().
    let route = url.pathname + url.search;
    for (let count = 0; count < 4; count += 1) {
      if (/exam|kaoshi|考试/i.test(route)) return null;
      let decoded;
      try { decoded = decodeURIComponent(route); } catch { return null; }
      if (decoded === route) return url.href;
      route = decoded;
    }
    return null;
  }

  function chapterParameters(url) {
    const params = new Map();
    for (const [key, value] of url.searchParams) {
      const name = key.toLowerCase();
      if (!/^[a-z][a-z0-9_-]*$/.test(name) || params.has(name)) return null;
      params.set(name, value);
    }
    return params;
  }

  function chapterPage(value) {
    // Check the raw authority/path too: URL parsing erases explicit :443 and
    // normalizes dot segments. Never serialize the supplied signed URL.
    if (typeof value !== "string" || /[\u0000-\u0020\u007f\\#]/.test(value) ||
        !/^https:\/\/mooc1\.chaoxing\.com\/mycourse\/(?:studentstudy|transfer)\?/.test(value)) {
      return null;
    }
    const url = page(value);
    if (!url) return null;
    const params = chapterParameters(url);
    if (!params) return null;
    let route = url.pathname + url.search;
    for (let count = 0; count < 4; count += 1) {
      if (/exam|kaoshi|\u8003\u8bd5/i.test(route)) return null;
      let decoded;
      try { decoded = decodeURIComponent(route); } catch { return null; }
      if (decoded === route) return { url, params };
      route = decoded;
    }
    return null;
  }

  function chapterUrl(value, scope, id) {
    const top = page(scope.topUrl);
    // Only the confirmed catalog wrapper needs this bridge. A study document
    // (including one in a child) gains no additional course-control capability.
    if (!top || top.hostname !== "mooc2-ans.chaoxing.com" ||
        top.pathname !== "/mooc2-ans/mycourse/stu" || id !== scope.courseId) return null;
    const topParams = chapterParameters(top);
    const clazz = topParams && courseId(topParams.get("clazzid"));
    if (!clazz || courseId(topParams.get("courseid")) !== id) return null;
    const target = chapterPage(value);
    if (!target) return null;
    const studyMatches = candidate => candidate &&
      candidate.url.pathname === "/mycourse/studentstudy" &&
      candidate.params.get("courseid") === id && candidate.params.get("clazzid") === clazz &&
      !candidate.params.has("refer") && !candidate.params.has("moocid");
    if (studyMatches(target)) return value;
    if (target.url.pathname !== "/mycourse/transfer") return null;
    const params = target.params;
    const linkTime = params.get("linktime");
    if (params.get("moocid") !== id || params.get("clazzid") !== clazz ||
        params.has("courseid") || params.get("ut") !== "s" ||
        !/^[1-9]\d{0,15}$/.test(linkTime || "") ||
        !Number.isSafeInteger(Number(linkTime)) ||
        !studyMatches(chapterPage(params.get("refer")))) return null;
    return value;
  }

  function browserFrames(tabId) {
    return new Promise(resolve => {
      let settled = false;
      const finish = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 2000);
      try {
        chrome.webNavigation.getAllFrames({ tabId }, frames => {
          finish(chrome.runtime.lastError ? null : frames);
        });
      } catch {
        finish(null);
      }
    });
  }

  async function certify(sender) {
    if (!sender || sender.id !== chrome.runtime.id || !sender.tab ||
        !Number.isInteger(sender.tab.id) || sender.tab.id < 0 ||
        !Number.isInteger(sender.frameId) || sender.frameId < 0 ||
        typeof sender.documentId !== "string" || !sender.documentId ||
        (sender.documentLifecycle && sender.documentLifecycle !== "active")) return null;
    const initial = page(sender.url);
    if (!initial || (sender.origin !== undefined && sender.origin !== initial.origin)) return null;
    const frames = await browserFrames(sender.tab.id);
    if (!Array.isArray(frames) || !frames.length || frames.length > 2048) return null;
    const byId = new Map();
    const documents = new Set();
    for (const frame of frames) {
      if (!frame || !Number.isInteger(frame.frameId) || frame.frameId < 0 ||
          byId.has(frame.frameId) || typeof frame.documentId !== "string" ||
          !frame.documentId || documents.has(frame.documentId)) return null;
      byId.set(frame.frameId, frame);
      documents.add(frame.documentId);
    }
    const current = byId.get(sender.frameId);
    const active = current && page(current.url);
    if (!active || current.documentId !== sender.documentId ||
        active.origin !== initial.origin || active.pathname !== initial.pathname) return null;
    const chain = [];
    const seen = new Set();
    let frame = current;
    while (frame) {
      const url = page(frame.url);
      if (!url || seen.has(frame.frameId) || frame.errorOccurred ||
          (frame.documentLifecycle && frame.documentLifecycle !== "active") ||
          (frame !== current && !platform(url)) || chain.length >= 64) return null;
      chain.push([frame.frameId, frame.documentId, frame.url]);
      seen.add(frame.frameId);
      if (frame.frameId === 0) {
        if (frame.parentFrameId !== -1 || frame.url !== sender.tab.url) return null;
        const course = courseContext(url);
        const portal = portalTop(url);
        if (!course && !portal) return null;
        return {
          tabId: sender.tab.id,
          documentId: current.documentId,
          frameId: sender.frameId,
          currentUrl: current.url,
          topUrl: frame.url,
          courseId: course?.id || null,
          study: Boolean(course?.study && sender.frameId === 0),
          portal: Boolean(portal && portalFrame(active) &&
            (sender.frameId === 0 || active.pathname !== "/visit/interaction" ||
              (url.hostname === "i.mooc.chaoxing.com" && url.pathname === "/space/index"))),
          topPortal: portal ? frame.url : null,
          fingerprint: JSON.stringify(chain)
        };
      }
      if (!Number.isInteger(frame.parentFrameId) || frame.parentFrameId < 0) return null;
      const parent = byId.get(frame.parentFrameId);
      if (!parent || (frame.parentDocumentId !== undefined &&
          frame.parentDocumentId !== parent.documentId)) return null;
      frame = parent;
    }
    return null;
  }

  async function unchanged(sender, scope) {
    const next = await certify(sender);
    return next && next.fingerprint === scope.fingerprint ? next : null;
  }

  function topGate(scope, advanceReason = null, noContent = false, returnAction = null) {
    return new Promise(resolve => {
      let settled = false;
      const finish = allowed => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(allowed);
      };
      const timer = setTimeout(() => finish(false), GATE_TIMEOUT_MS);
      try {
        Promise.resolve(chrome.tabs.sendMessage(
          scope.tabId, { type: "courseNavigationGate" }, { frameId: 0 }
        )).then(
          reply => {
            const base = Boolean(reply && reply.allowed === true && reply.page === scope.topUrl);
            const playback = advanceReason === null || Boolean(
              reply && reply.playbackStopped === true &&
              reply.playbackStopReason === advanceReason &&
              courseId(reply.courseId) === scope.courseId
            );
            const empty = !noContent || Boolean(reply && reply.contentPresent === false &&
              reply.homeworkPending === false);
            // Recovery needs a fresh content decision, not merely a remembered
            // stop. Older content scripts must fail closed until reloaded.
            const returning = returnAction === null || Boolean(reply &&
              reply.returnAllowed === true && reply.homeworkPending === false &&
              reply.faceRequired === (returnAction === "face"));
            finish(base && playback && empty && returning);
          },
          () => finish(false)
        );
      } catch {
        finish(false);
      }
    });
  }

  async function gateFailure(sender, scope, advanceReason = null, noContent = false) {
    const allowed = await topGate(scope, advanceReason, noContent);
    // A positive reply from an old top document must never authorize a new one.
    if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
    return allowed ? null : { status: "hold", reason: "top_gate" };
  }

  function noContentPage(scope) {
    const top = page(scope.topUrl);
    const current = page(scope.currentUrl);
    if (!top || !current || !scope.courseId) return false;
    const wrapper = (top.hostname === "mooc2-ans.chaoxing.com" &&
      top.pathname === "/mooc2-ans/mycourse/stu") ||
      /^\/(?:mycourse\/(?:stu|studentcourse)|visit\/stucoursemiddle)\/?$/.test(top.pathname);
    if (!wrapper && !scope.study) return false;
    const topParams = chapterParameters(top);
    const clazz = topParams && courseId(topParams.get("clazzid"));
    if (!clazz || courseId(topParams.get("courseid")) !== scope.courseId) return false;
    if (scope.frameId === 0) return true;
    const catalog = platform(current) && (current.pathname === "/mycourse/studentcourse" ||
      (current.hostname === "mooc2-ans.chaoxing.com" &&
        current.pathname === "/mooc2-ans/mycourse/studentcourse"));
    const params = catalog && chapterParameters(current);
    return Boolean(wrapper && params && courseId(params.get("courseid")) === scope.courseId &&
      courseId(params.get("clazzid")) === clazz);
  }

  function contentGate(scope, reason) {
    return new Promise(resolve => {
      let settled = false;
      const finish = allowed => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(allowed);
      };
      const timer = setTimeout(() => finish(false), GATE_TIMEOUT_MS);
      try {
        Promise.resolve(chrome.tabs.sendMessage(
          scope.tabId, { type: "courseContentGate" },
          { frameId: scope.frameId, documentId: scope.documentId }
        )).then(reply => finish(Boolean(reply && reply.allowed === true &&
          reply.page === scope.currentUrl && reply.courseId === scope.courseId &&
          reply.confirmedEmpty === true && reply.emptyReason === reason)), () => finish(false));
      } catch {
        finish(false);
      }
    });
  }

  async function noContentGateFailure(sender, scope, reason) {
    const risk = await gateFailure(sender, scope, null, true);
    if (risk) return risk;
    const allowed = await contentGate(scope, reason);
    if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
    return allowed ? null : { status: "hold", reason: "content_gate" };
  }

  function terminalReason(reason) {
    return ADVANCE_REASONS.has(reason) || NO_CONTENT_REASONS.has(reason);
  }

  function studyReturnRecovery(value, receipt, now, action) {
    if (!value || value.action !== action ||
        value.reason !== (action === "face" ? "faceCaptureCourse" : receipt.reason) ||
        !Number.isInteger(value.attempts) || value.attempts < 0 ||
        value.attempts > MAX_RETURN_ATTEMPTS ||
        !Number.isSafeInteger(value.at) || value.at < receipt.at || value.at > now ||
        !Number.isSafeInteger(value.startedAt) || value.startedAt > receipt.at ||
        value.startedAt < 0 ||
        typeof value.scopeFingerprint !== "string" || !value.scopeFingerprint ||
        value.scopeFingerprint.length > 1100000 ||
        typeof value.pendingFingerprint !== "string" ||
        value.pendingFingerprint.length > 8192) throw new Error("state");
    const rawPending = JSON.parse(value.pendingFingerprint);
    // Retain an expired marker so a duplicate request can be rejected without
    // persisting normalization or creating a fresh selection/deadline.
    const pending = pendingRecord(rawPending, Math.min(now, value.startedAt + PENDING_TTL - 1));
    if (rawPending !== null && (!pending || pending.phase !== "selecting" ||
        pending.fromCourseId !== receipt.courseId || pending.ownerTabId !== receipt.tabId ||
        pending.startedAt !== value.startedAt ||
        JSON.stringify(pending) !== value.pendingFingerprint)) throw new Error("state");
    return {
      action, reason: value.reason, attempts: value.attempts, at: value.at,
      startedAt: value.startedAt, pendingFingerprint: value.pendingFingerprint,
      scopeFingerprint: value.scopeFingerprint
    };
  }

  function pendingRecord(value, now) {
    if (!value || typeof value !== "object" || !Number.isSafeInteger(value.startedAt) ||
        value.startedAt <= now - PENDING_TTL || value.startedAt > now ||
        !Number.isInteger(value.ownerTabId) || value.ownerTabId < 0 ||
        !["selecting", "opening"].includes(value.phase)) return null;
    const from = courseId(value.fromCourseId);
    const selected = courseId(value.selectedCourseId);
    let faceRetry;
    if (value.faceRetry !== undefined) {
      if (!value.faceRetry || typeof value.faceRetry !== "object" ||
          Array.isArray(value.faceRetry) || !Array.isArray(value.faceRetry.attemptedCourseIds)) return null;
      faceRetry = { attemptedCourseIds: ids(value.faceRetry.attemptedCourseIds, MAX_ATTEMPTS) };
    }
    if (!from || (value.phase === "opening" && !selected) ||
        (value.phase === "selecting" && value.selectedCourseId != null) ||
        (selected === from && !faceRetry?.attemptedCourseIds.includes(selected))) return null;
    const attempted = ids(value.attemptedCourseIds, MAX_ATTEMPTS);
    const known = id => attempted.includes(id) || faceRetry?.attemptedCourseIds.includes(id);
    if (!known(from) || (selected && !known(selected)) ||
        attempted.length + (faceRetry?.attemptedCourseIds.length || 0) > MAX_ATTEMPTS) return null;
    return {
      startedAt: value.startedAt,
      fromCourseId: from,
      attemptedCourseIds: attempted,
      selectedCourseId: selected,
      ownerTabId: value.ownerTabId,
      phase: value.phase,
      ...(faceRetry ? { faceRetry } : {})
    };
  }

  function deferredRecord(value, now) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !Number.isSafeInteger(value.at) || value.at <= now - DEFERRED_TTL ||
        value.at > now || !terminalReason(value.reason)) return null;
    const id = courseId(value.courseId);
    return id ? { courseId: id, at: value.at, reason: value.reason } : null;
  }

  function deferredList(value, now) {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error("state");
    const result = [];
    for (const item of value.slice(-MAX_DEFERRED)) {
      const normalized = deferredRecord(item, now);
      if (!normalized) continue;
      const previous = result.findIndex(entry => entry.courseId === normalized.courseId);
      if (previous >= 0) result.splice(previous, 1);
      result.push(normalized);
    }
    return result;
  }

  function terminalReceiptRecord(value, now) {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        !Number.isInteger(value.tabId) || value.tabId < 0 ||
        typeof value.documentId !== "string" || !value.documentId ||
        value.documentId.length > 256 || !courseId(value.courseId) ||
        !Number.isSafeInteger(value.at) || value.at <= now - RECEIPT_TTL ||
        value.at > now || !terminalReason(value.reason)) return null;
    const receipt = {
      tabId: value.tabId, documentId: value.documentId,
      courseId: courseId(value.courseId), reason: value.reason, at: value.at
    };
    if (value.returnRecovery !== undefined) {
      const recovery = value.returnRecovery;
      if (ADVANCE_REASONS.has(value.reason)) {
        receipt.returnRecovery = studyReturnRecovery(recovery, receipt, now, "advance");
        return receipt;
      }
      if (!NO_CONTENT_REASONS.has(value.reason) || !recovery ||
          !Number.isInteger(recovery.attempts) || recovery.attempts < 0 ||
          recovery.attempts > MAX_RETURN_ATTEMPTS ||
          !Number.isSafeInteger(recovery.at) || recovery.at < value.at || recovery.at > now ||
          typeof recovery.pendingFingerprint !== "string" ||
          recovery.pendingFingerprint.length > 8192) throw new Error("state");
      const pending = pendingRecord(JSON.parse(recovery.pendingFingerprint), now);
      if (pending && pending.phase === "selecting" && pending.fromCourseId === receipt.courseId &&
          pending.ownerTabId === receipt.tabId &&
          (pending.startedAt === receipt.at || (pending.faceRetry && pending.startedAt < receipt.at)) &&
          JSON.stringify(pending) === recovery.pendingFingerprint) {
        receipt.returnRecovery = {
          attempts: recovery.attempts, at: recovery.at,
          pendingFingerprint: recovery.pendingFingerprint
        };
      }
    }
    return receipt;
  }

  function terminalReceiptList(value, now) {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new Error("state");
    return value.slice(-MAX_TERMINAL_RECEIPTS)
      .map(item => terminalReceiptRecord(item, now)).filter(Boolean);
  }

  function openRecord(value, pending, now) {
    if (!pending || pending.phase !== "opening" || value == null) return null;
    if (typeof value !== "object" || value.startedAt !== pending.startedAt ||
        value.ownerTabId !== pending.ownerTabId || value.fromCourseId !== pending.fromCourseId ||
        value.selectedCourseId !== pending.selectedCourseId ||
        typeof value.documentId !== "string" || !value.documentId || value.documentId.length > 256 ||
        typeof value.fingerprint !== "string" || !value.fingerprint ||
        value.fingerprint.length > 1100000 || !Number.isSafeInteger(value.at) ||
        value.at < pending.startedAt || value.at > now ||
        !["requested", "opened", "failed"].includes(value.phase) ||
        entryUrl(value.href, pending.selectedCourseId) !== value.href) throw new Error("state");
    return {
      startedAt: value.startedAt, ownerTabId: value.ownerTabId,
      fromCourseId: value.fromCourseId, selectedCourseId: value.selectedCourseId,
      documentId: value.documentId, fingerprint: value.fingerprint,
      href: value.href, at: value.at, phase: value.phase
    };
  }

  function faceRetryAttempts(value, now) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_IDS) throw new Error("state");
    const result = new Map();
    for (const item of value) {
      const id = item && courseId(item.courseId);
      if (!id || !Number.isSafeInteger(item.at) || item.at > now) throw new Error("state");
      if (item.at <= now - DEFERRED_TTL) continue;
      if (!result.has(id) || result.get(id).at < item.at) result.set(id, { courseId: id, at: item.at });
    }
    return [...result.values()];
  }

  function faceArrival(value, now) {
    if (value == null) return null;
    const pending = pendingRecord(value.pending, now);
    if (!pending?.faceRetry || pending.phase !== "opening" ||
        !pending.faceRetry.attemptedCourseIds.includes(pending.selectedCourseId) ||
        !Number.isInteger(value.tabId) || value.tabId < 0 ||
        typeof value.documentId !== "string" || !value.documentId || value.documentId.length > 256) return null;
    return { tabId: value.tabId, documentId: value.documentId, pending };
  }

  async function load() {
    const stored = await chrome.storage.local.get([STATE_KEY, EXCLUDED_KEY]);
    if (!stored || typeof stored !== "object") throw new Error("storage");
    const raw = stored[STATE_KEY] ?? {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
        (raw.version !== undefined && raw.version !== 1)) throw new Error("state");
    const now = Date.now();
    const portal = page(raw.portalUrl);
    const state = {
      version: 1,
      skippedCourseIds: ids(raw.skippedCourseIds),
      pending: pendingRecord(raw.pending, now),
      portalUrl: portal && portalTop(portal) ? raw.portalUrl : null,
      deferredCourses: deferredList(raw.deferredCourses, now),
      terminalReceipts: terminalReceiptList(raw.terminalReceipts, now),
      faceReceipts: [],
      faceRetryAttempts: faceRetryAttempts(raw.faceRetryAttempts, now),
      openReceipt: null
    };
    if (raw.faceExclusionsMigrated === true) state.faceExclusionsMigrated = true;
    if (raw.faceArrival !== undefined) state.faceArrival = faceArrival(raw.faceArrival, now);
    const reserved = pending => state.skippedCourseIds.includes(pending.selectedCourseId) &&
      state.faceRetryAttempts.some(item => item.courseId === pending.selectedCourseId &&
        item.at >= pending.startedAt);
    if (state.pending?.phase === "opening" &&
        state.pending.faceRetry?.attemptedCourseIds.includes(state.pending.selectedCourseId) &&
        !reserved(state.pending)) state.pending = null;
    if (state.faceArrival && !reserved(state.faceArrival.pending)) state.faceArrival = null;
    state.openReceipt = openRecord(raw.openReceipt, state.pending, now);
    if (raw.faceReceipts !== undefined && !Array.isArray(raw.faceReceipts)) {
      throw new Error("state");
    }
    for (const item of (raw.faceReceipts || []).slice(-MAX_RECEIPTS)) {
      if (item && Number.isInteger(item.tabId) && item.tabId >= 0 &&
          typeof item.documentId === "string" && item.documentId.length <= 256 &&
          item.documentId && courseId(item.courseId) &&
          Number.isSafeInteger(item.at) && item.at > now - RECEIPT_TTL && item.at <= now) {
        const receipt = {
          tabId: item.tabId, documentId: item.documentId,
          courseId: courseId(item.courseId), at: item.at,
          ...(Number.isSafeInteger(item.retryAt) && item.retryAt <= item.at ? { retryAt: item.retryAt } : {})
        };
        if (item.returnRecovery !== undefined) {
          receipt.returnRecovery = studyReturnRecovery(item.returnRecovery, receipt, now, "face");
        }
        state.faceReceipts.push(receipt);
      }
    }
    // Only legacy face IDs prove that a shared exclusion came from this worker.
    // Once migrated, even a face ID can be excluded again by another policy.
    const legacyFaceIds = state.faceExclusionsMigrated ? [] : state.skippedCourseIds;
    const shared = ids(stored[EXCLUDED_KEY]);
    const excluded = shared.filter(id => !legacyFaceIds.includes(id));
    return { state, excluded, legacyFaceIds, shared, rawFingerprint: JSON.stringify(raw),
      rawPendingPresent: raw.pending != null,
      dirty: JSON.stringify(raw) !== JSON.stringify(state) ||
      JSON.stringify(stored[EXCLUDED_KEY] || []) !== JSON.stringify(excluded) };
  }

  function response(status, state, extra = {}) {
    const pending = state.pending ? {
      ...state.pending, attemptedCourseIds: state.pending.attemptedCourseIds.slice(),
      ...(state.pending.faceRetry ? {
        faceRetry: { attemptedCourseIds: state.pending.faceRetry.attemptedCourseIds.slice() }
      } : {})
    } : null;
    if (pending) {
      const fingerprint = JSON.stringify(state.pending);
      const recovery = [...state.terminalReceipts, ...state.faceReceipts].find(item =>
        item.returnRecovery?.pendingFingerprint === fingerprint)?.returnRecovery;
      if (recovery) {
        pending.retryReturn = recovery.attempts < MAX_RETURN_ATTEMPTS;
        pending.returnExhausted = !pending.retryReturn;
      }
    }
    return {
      status,
      skippedCourseIds: state.skippedCourseIds.slice(),
      deferredCourseIds: state.deferredCourses.map(item => item.courseId),
      faceRetryCourseIds: retryCandidates(state, extra.excludedCourseIds || []),
      pending,
      portalUrl: state.portalUrl || FALLBACK_PORTAL,
      ...extra
    };
  }

  async function save(sender, scope, state, excluded, onlyState = false, expected = null,
    expectedExcluded = null, guard = null) {
    if (!await unchanged(sender, scope)) return false;
    if (onlyState) {
      if (expected !== null) {
        const current = await load();
        if (guard?.changed() || current.rawFingerprint !== expected ||
            (expectedExcluded !== null &&
              JSON.stringify(current.excluded) !== JSON.stringify(expectedExcluded))) return false;
      }
      await chrome.storage.local.set({ [STATE_KEY]: state });
      return true;
    }
    const latest = await load();
    if (guard?.changed() || (expected !== null && latest.rawFingerprint !== expected) ||
        (expectedExcluded !== null &&
          JSON.stringify(latest.excluded) !== JSON.stringify(expectedExcluded))) return false;
    const legacy = latest.legacyFaceIds;
    if (legacy.length) {
      // First persist state alone. Shared policy additions during this write
      // must be reread before the one-time removal of proven legacy face IDs.
      await chrome.storage.local.set({ [STATE_KEY]: state });
      if (!await unchanged(sender, scope)) return false;
      const current = await load();
      if (guard?.changed() || JSON.stringify(current.state) !== JSON.stringify(state)) return false;
      state.faceExclusionsMigrated = true;
      excluded.splice(0, excluded.length, ...current.shared.filter(id => !legacy.includes(id)));
      const events = chrome.storage.onChanged;
      if (!events?.addListener || !events?.removeListener) throw new Error("storage_events");
      let retained = excluded.slice();
      let complete = null;
      let failure = null;
      const observe = (changes, area) => {
        if (area !== "local" || !changes[EXCLUDED_KEY]) return;
        try {
          const change = changes[EXCLUDED_KEY];
          // The old value of our own write includes additions committed after
          // the last read. Retain those policy IDs before repairing the list.
          retained = ids([...retained, ...ids(change.oldValue ?? []), ...ids(change.newValue ?? [])])
            .filter(id => !legacy.includes(id));
          if (JSON.stringify(change.newValue) === JSON.stringify(excluded)) complete?.();
        } catch (error) {
          failure = error;
          complete?.();
        }
      };
      events.addListener(observe);
      try {
        let before = current;
        // Each repair includes every previously observed ID. With at most
        // MAX_IDS policy IDs, concurrent additions cannot create an endless loop.
        for (let count = 0; count <= MAX_IDS; count += 1) {
          const changed = JSON.stringify(before.shared) !== JSON.stringify(excluded);
          let timer;
          const observed = changed ? new Promise((resolve, reject) => {
            complete = resolve;
            timer = setTimeout(() => reject(new Error("storage_events")), GATE_TIMEOUT_MS);
          }) : null;
          try {
            await chrome.storage.local.set({
              [STATE_KEY]: state, ...(changed ? { [EXCLUDED_KEY]: excluded } : {})
            });
            if (observed) await observed;
          } finally {
            clearTimeout(timer);
            complete = null;
          }
          if (failure) throw failure;
          const durable = await load();
          const merged = ids([...durable.shared, ...retained]);
          excluded.splice(0, excluded.length, ...merged);
          if (JSON.stringify(merged) === JSON.stringify(durable.shared)) return true;
          if (guard?.changed() || !await unchanged(sender, scope) ||
              JSON.stringify(durable.state) !== JSON.stringify(state)) return false;
          before = durable;
        }
        throw new Error("limit");
      } finally {
        events.removeListener(observe);
      }
    } else {
      state.faceExclusionsMigrated = true;
      excluded.splice(0, excluded.length, ...latest.excluded);
      await chrome.storage.local.set({ [STATE_KEY]: state });
    }
    return true;
  }

  function retryCandidates(state, excluded) {
    const pending = state.pending;
    if (!pending?.faceRetry) return [];
    if (pending.phase === "opening") {
      return pending.faceRetry.attemptedCourseIds.includes(pending.selectedCourseId) &&
        !excluded.includes(pending.selectedCourseId) ? [pending.selectedCourseId] : [];
    }
    if (pending.attemptedCourseIds.length + pending.faceRetry.attemptedCourseIds.length >= MAX_ATTEMPTS) return [];
    return state.skippedCourseIds.filter(id => !excluded.includes(id) &&
      !pending.faceRetry.attemptedCourseIds.includes(id) &&
      !state.faceRetryAttempts.some(item => item.courseId === id));
  }

  function navigationExcluded(id, excluded, deferredCourses) {
    return excluded.includes(id) || deferredCourses.some(item => item.courseId === id);
  }

  function mayOpen(pending, scope, id, excluded, deferredCourses) {
    const retry = pending?.faceRetry?.attemptedCourseIds.includes(id);
    return Boolean(id && pending?.phase === "opening" && pending.ownerTabId === scope.tabId &&
      pending.selectedCourseId === id && !excluded.includes(id) &&
      (retry || !deferredCourses.some(item => item.courseId === id)) &&
      pending.attemptedCourseIds.length + (pending.faceRetry?.attemptedCourseIds.length || 0) <= MAX_ATTEMPTS &&
      (pending.attemptedCourseIds.includes(id) || retry));
  }

  async function openChapter(message, sender, scope, loaded, guard) {
    const id = courseId(message.courseId);
    const href = chapterUrl(message.href, scope, id);
    const retry = loaded.state.pending?.faceRetry?.attemptedCourseIds.includes(id);
    const eligible = current => mayOpen(current.state.pending, scope, id,
      current.excluded, current.state.deferredCourses);
    if (!href || !eligible(loaded)) return { status: "hold", reason: "chapter" };
    const initialGate = await gateFailure(sender, scope);
    if (initialGate) return initialGate;
    const current = await load();
    if (!eligible(current) ||
        JSON.stringify(current.state.pending) !== JSON.stringify(loaded.state.pending)) {
      return { status: "hold", reason: "chapter_state_changed" };
    }
    const navigationGate = await gateFailure(sender, scope);
    if (navigationGate) return navigationGate;
    if (retry) {
      const final = await load();
      if (guard.changed()) return { status: "hold", reason: "document_changed" };
      if (!eligible(final) || JSON.stringify(final.state) !== JSON.stringify(current.state) ||
          JSON.stringify(final.excluded) !== JSON.stringify(current.excluded)) {
        return { status: "hold", reason: "chapter_state_changed" };
      }
    }
    try {
      await chrome.tabs.update(scope.tabId, { url: href });
    } catch {
      return { status: "unavailable", reason: "navigation" };
    }
    if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
    // Arrival belongs to the real top studentstudy document, never this sender.
    return { status: "ok", opened: true };
  }

  async function openCourse(message, sender, scope, loaded, guard) {
    const { state, excluded } = loaded;
    const id = courseId(message.courseId);
    const href = entryUrl(message.href, id);
    const retry = state.pending?.faceRetry?.attemptedCourseIds.includes(id);
    const reply = (status, current, extra) => response(status, current.state, {
      excludedCourseIds: current.excluded.slice(), opened: false, ...extra
    });
    if (!href || !mayOpen(state.pending, scope, id, excluded, state.deferredCourses)) {
      return reply("hold", loaded, { reason: "open" });
    }
    const previous = state.openReceipt;
    if (previous) {
      if (previous.href !== href || previous.documentId !== scope.documentId ||
          previous.fingerprint !== scope.fingerprint) {
        return reply("hold", loaded, { reason: "open_provenance" });
      }
      if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
      return reply(previous.phase === "opened" ? "ok" : "hold", loaded, {
        opened: previous.phase === "opened", duplicate: true
      });
    }
    const reservationGate = await gateFailure(sender, scope);
    if (reservationGate) return reservationGate;
    state.openReceipt = {
      startedAt: state.pending.startedAt, ownerTabId: scope.tabId,
      fromCourseId: state.pending.fromCourseId, selectedCourseId: id,
      documentId: scope.documentId, fingerprint: scope.fingerprint,
      href, at: Date.now(), phase: "requested"
    };
    // Opening changes no exclusion IDs. Do not overwrite another context's
    // exclusion updates while recording the one permitted navigation attempt.
    if (!await save(sender, scope, state, excluded, true,
      retry ? loaded.rawFingerprint : null, retry ? excluded : null, guard)) {
      return { status: "hold", reason: "document_changed" };
    }
    let durable = await load();
    if (!mayOpen(durable.state.pending, scope, id, durable.excluded,
      durable.state.deferredCourses) ||
        JSON.stringify(durable.state.openReceipt) !== JSON.stringify(state.openReceipt)) {
      return reply("hold", durable, { reason: "open_state_changed" });
    }
    // Ask the actual top document again after persistence, then immediately
    // recertify the complete sender chain before dispatching the tab update.
    const navigationGate = await gateFailure(sender, scope);
    if (navigationGate) return navigationGate;
    if (retry) {
      const final = await load();
      if (guard.changed()) return { status: "hold", reason: "document_changed" };
      if (!mayOpen(final.state.pending, scope, id, final.excluded, final.state.deferredCourses) ||
          JSON.stringify(final.state) !== JSON.stringify(durable.state) ||
          JSON.stringify(final.excluded) !== JSON.stringify(durable.excluded)) {
        return reply("hold", final, { reason: "open_state_changed" });
      }
      durable = final;
    }
    let opened = false;
    try {
      await chrome.tabs.update(scope.tabId, { url: href });
      opened = true;
    } catch {
      // The durable "requested" receipt already prevents unbounded retries.
    }
    if (retry) {
      const latest = await load();
      if (JSON.stringify(latest.state.openReceipt) !== JSON.stringify(durable.state.openReceipt) ||
          JSON.stringify(latest.state.pending) !== JSON.stringify(durable.state.pending)) {
        return reply(opened ? "ok" : "unavailable", latest, {
          opened, ...(opened ? {} : { reason: "navigation" })
        });
      }
      durable = latest;
    }
    durable.state.openReceipt.phase = opened ? "opened" : "failed";
    // The tab may already contain the selected course now. Only finalize the
    // receipt; do not require the old portal document to remain alive.
    await chrome.storage.local.set({ [STATE_KEY]: durable.state });
    return reply(opened ? "ok" : "unavailable", durable, {
      opened, ...(opened ? {} : { reason: "navigation" })
    });
  }

  function navigationGuard(scope) {
    const frames = new Set(JSON.parse(scope.fingerprint).map(item => item[0]));
    const events = ["onBeforeNavigate", "onCommitted", "onHistoryStateUpdated",
      "onReferenceFragmentUpdated", "onErrorOccurred"].map(name => chrome.webNavigation[name]);
    if (events.some(event => !event || typeof event.addListener !== "function" ||
        typeof event.removeListener !== "function")) return null;
    let changed = false;
    const listener = details => {
      if (details.tabId === scope.tabId && frames.has(details.frameId)) changed = true;
    };
    for (const event of events) event.addListener(listener);
    return {
      changed: () => changed,
      dispose() { for (const event of events) event.removeListener(listener); }
    };
  }

  function studyReturnReceipt(state, action, scope) {
    const receipts = action === "face" ? state.faceReceipts : state.terminalReceipts;
    return receipts.findLast(item => item.tabId === scope.tabId &&
      item.documentId === scope.documentId && item.courseId === scope.courseId);
  }

  async function finishStudyReturn(action, scope, expected, previous = null) {
    const latest = await load();
    const receipt = studyReturnReceipt(latest.state, action, scope);
    if (JSON.stringify(receipt) === JSON.stringify(expected)) {
      if (previous) receipt.returnRecovery = previous;
      else delete receipt.returnRecovery;
      // Merge just our receipt metadata into the latest state. A successful
      // tab update may already have replaced the sender document/selection.
      await chrome.storage.local.set({ [STATE_KEY]: latest.state });
    }
    return latest;
  }

  async function finalStudyReturnGate(action, scope, reason, guard, startedAt, navigate) {
    const event = chrome.storage.onChanged;
    if (!event?.addListener || !event?.removeListener) {
      return { status: "hold", reason: "navigation_state_events" };
    }
    let changed = false;
    const listener = (changes, area) => {
      if (area === "local" && (Object.hasOwn(changes, STATE_KEY) ||
          Object.hasOwn(changes, EXCLUDED_KEY))) changed = true;
    };
    event.addListener(listener);
    try {
      // This is the last asynchronous observation before tabs.update. Storage
      // and navigation event guards cover changes while the live reply waits.
      const allowed = await topGate(scope, action === "advance" ? reason : null, false, action);
      if (guard.changed()) return { status: "hold", reason: "document_changed" };
      if (changed || Date.now() - startedAt >= PENDING_TTL) {
        return { status: "hold", reason: "return_state_changed" };
      }
      if (!allowed) return { status: "hold", reason: "top_gate" };
      await navigate();
      return null;
    } finally {
      event.removeListener(listener);
    }
  }

  async function recoverStudyReturn(message, sender, scope, loaded, guard) {
    const action = message.action;
    const receipt = studyReturnReceipt(loaded.state, action, scope);
    const recovery = receipt.returnRecovery;
    const reply = (status, current, extra = {}) => response(status, current.state, {
      excludedCourseIds: current.excluded.slice(), ...extra
    });
    if (recovery.scopeFingerprint !== scope.fingerprint) {
      return { status: "hold", reason: "document_changed" };
    }
    if (Date.now() - recovery.startedAt >= PENDING_TTL ||
        JSON.stringify(loaded.state.pending) !== recovery.pendingFingerprint ||
        loaded.excluded.includes(scope.courseId) ||
        (action === "advance" && message.reason !== recovery.reason)) {
      return reply("hold", loaded, { reason: "return_state_changed" });
    }
    if (recovery.attempts >= MAX_RETURN_ATTEMPTS) {
      return reply("unavailable", loaded, { reason: "navigation_attempt_limit" });
    }
    if (recovery.attempts > 0 && Date.now() - recovery.at < RETURN_RETRY_MS) {
      return reply("hold", loaded, { reason: "navigation_retry_wait" });
    }
    const stamp = current => JSON.stringify({ state: current.state, excluded: current.excluded });
    const original = stamp(loaded);
    const liveGate = async () => {
      const allowed = await topGate(scope, action === "advance" ? recovery.reason : null, false, action);
      if (guard.changed() || !await unchanged(sender, scope)) {
        return { status: "hold", reason: "document_changed" };
      }
      return allowed ? null : { status: "hold", reason: "top_gate" };
    };
    const mutationGate = await liveGate();
    if (mutationGate) return mutationGate;
    let current = await load();
    const eligible = (candidate, expected) => Date.now() - recovery.startedAt < PENDING_TTL &&
      stamp(candidate) === expected;
    if (guard.changed() || !eligible(current, original)) {
      return reply("hold", current, { reason: "return_state_changed" });
    }
    if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
    current = await load();
    if (guard.changed() || !eligible(current, original)) {
      return reply("hold", current, { reason: "return_state_changed" });
    }
    const reserved = studyReturnReceipt(current.state, action, scope);
    reserved.returnRecovery = { ...recovery, attempts: recovery.attempts + 1, at: Date.now() };
    const expectedReceipt = JSON.parse(JSON.stringify(reserved));
    const expectedState = stamp(current);
    const release = async failure => {
      await finishStudyReturn(action, scope, expectedReceipt, recovery);
      return failure;
    };
    // Reserve durably before dispatch; restarting the worker never replenishes
    // the budget. Rejections before tabs.update refund this reservation.
    let dispatched = false;
    try {
      await chrome.storage.local.set({ [STATE_KEY]: current.state });
      const navigationGate = await liveGate();
      if (navigationGate) return await release(navigationGate);
      current = await load();
      if (guard.changed() || !eligible(current, expectedState)) {
        return await release(reply("hold", current, { reason: "return_state_changed" }));
      }
      if (!await unchanged(sender, scope)) {
        return await release({ status: "hold", reason: "document_changed" });
      }
      current = await load();
      if (guard.changed() || !eligible(current, expectedState)) {
        return await release(reply("hold", current, { reason: "return_state_changed" }));
      }
      const finalGate = await finalStudyReturnGate(action, scope, recovery.reason,
        guard, recovery.startedAt, () => {
          dispatched = true;
          return chrome.tabs.update(scope.tabId, { url: current.state.portalUrl || FALLBACK_PORTAL });
        });
      if (finalGate) return await release(finalGate);
    } catch {
      if (!dispatched) {
        return await release(reply("unavailable", current, { reason: "storage_or_browser" }));
      }
      return reply("unavailable", current, { reason: "navigation" });
    }
    const latest = await finishStudyReturn(action, scope, expectedReceipt);
    return reply("ok", latest, { duplicate: true, terminal: true });
  }

  async function noContent(message, sender, scope, loaded) {
    const guard = navigationGuard(scope);
    if (!guard) return { status: "hold", reason: "navigation_events" };
    try {
      const id = courseId(message.courseId);
      const reply = (status, current, extra = {}) => response(status, current.state, {
        excludedCourseIds: current.excluded.slice(), ...extra
      });
      if (!id || id !== scope.courseId) return reply("hold", loaded, { reason: "no_content_identity" });
      const receiptFor = current => current.state.terminalReceipts.find(item =>
        item.tabId === scope.tabId && item.documentId === scope.documentId && item.courseId === id);
      const duplicate = async current => {
        if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
        return reply("ok", current, { duplicate: true, terminal: true });
      };
      const recover = async current => {
        const receipt = receiptFor(current);
        const recovery = receipt?.returnRecovery;
        if (!recovery) return duplicate(current);
        const eligibleReturn = candidate =>
          !candidate.excluded.includes(id) &&
          JSON.stringify(candidate.state.pending) === recovery.pendingFingerprint &&
          JSON.stringify(receiptFor(candidate)) === JSON.stringify(receipt);
        if (!eligibleReturn(current)) return reply("hold", current, { reason: "no_content_state_changed" });
        if (recovery.attempts >= MAX_RETURN_ATTEMPTS) {
          return reply("unavailable", current, { reason: "navigation_attempt_limit" });
        }
        if (Date.now() - recovery.at < RETURN_RETRY_MS) {
          return reply("hold", current, { reason: "navigation_retry_wait" });
        }
        const mutationGate = await noContentGateFailure(sender, scope, message.reason);
        if (mutationGate) return mutationGate;
        current = await load();
        if (!eligibleReturn(current)) return reply("hold", current, { reason: "no_content_state_changed" });
        if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
        current = await load();
        if (guard.changed()) return { status: "hold", reason: "document_changed" };
        if (!eligibleReturn(current)) return reply("hold", current, { reason: "no_content_state_changed" });
        const target = receiptFor(current);
        target.returnRecovery = {
          ...recovery, attempts: recovery.attempts + 1, at: Date.now()
        };
        const expected = JSON.stringify(target);
        const releaseReservation = async failure => {
          const latest = await load();
          const reserved = receiptFor(latest);
          if (JSON.stringify(reserved) === expected) {
            reserved.returnRecovery = { ...recovery };
            await chrome.storage.local.set({ [STATE_KEY]: latest.state });
          }
          return failure;
        };
        await chrome.storage.local.set({ [STATE_KEY]: current.state });
        const navigationGate = await noContentGateFailure(sender, scope, message.reason);
        if (navigationGate) return await releaseReservation(navigationGate);
        current = await load();
        if (current.excluded.includes(id) ||
            JSON.stringify(current.state.pending) !== recovery.pendingFingerprint ||
            JSON.stringify(receiptFor(current)) !== expected) {
          return await releaseReservation(reply("hold", current, { reason: "no_content_state_changed" }));
        }
        if (!await unchanged(sender, scope)) {
          return await releaseReservation({ status: "hold", reason: "document_changed" });
        }
        current = await load();
        if (guard.changed()) {
          return await releaseReservation({ status: "hold", reason: "document_changed" });
        }
        if (current.excluded.includes(id) ||
            JSON.stringify(current.state.pending) !== recovery.pendingFingerprint ||
            JSON.stringify(receiptFor(current)) !== expected) {
          return await releaseReservation(reply("hold", current, { reason: "no_content_state_changed" }));
        }
        try {
          await chrome.tabs.update(scope.tabId, { url: current.state.portalUrl || FALLBACK_PORTAL });
        } catch {
          return reply("unavailable", current, { reason: "navigation" });
        }
        // Only remove this attempt's recovery marker; never restore an old selection.
        const latest = await load();
        const completed = receiptFor(latest);
        if (JSON.stringify(completed) === expected &&
            JSON.stringify(latest.state.pending) === recovery.pendingFingerprint) {
          delete completed.returnRecovery;
          await chrome.storage.local.set({ [STATE_KEY]: latest.state });
        }
        return reply("ok", latest, { terminal: true, duplicate: true });
      };
      if (receiptFor(loaded)) return await recover(loaded);
      const eligible = current =>
        (message.initialize === true && current.state.pending === null &&
          current.rawPendingPresent === false &&
          !navigationExcluded(id, current.excluded, current.state.deferredCourses)) ||
        mayOpen(current.state.pending, scope, id, current.excluded, current.state.deferredCourses);
      if (!eligible(loaded)) return reply("hold", loaded, { reason: "no_content" });
      const original = JSON.stringify(loaded.state.pending);
      const mutationGate = await noContentGateFailure(sender, scope, message.reason);
      if (mutationGate) return mutationGate;
      let current = await load();
      if (receiptFor(current)) return await recover(current);
      if (!eligible(current) || JSON.stringify(current.state.pending) !== original) {
        return reply("hold", current, { reason: "no_content_state_changed" });
      }
      // Bound provenance/state reconciliation to one extra read. Read once more
      // after recertification: its browser lookup may itself replace the selection.
      if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
      current = await load();
      if (guard.changed()) return { status: "hold", reason: "document_changed" };
      if (receiptFor(current)) return await recover(current);
      if (!eligible(current) || JSON.stringify(current.state.pending) !== original) {
        return reply("hold", current, { reason: "no_content_state_changed" });
      }
      const { state } = current;
      const previous = {
        pending: state.pending, openReceipt: state.openReceipt,
        deferredCourses: state.deferredCourses, terminalReceipts: state.terminalReceipts
      };
      const now = Date.now();
      const continuation = state.pending?.faceRetry ? state.pending : null;
      const retry = continuation?.faceRetry.attemptedCourseIds.includes(id);
      const attempted = retry ? continuation.attemptedCourseIds.slice() :
        ids([...(state.pending?.attemptedCourseIds || []), id], MAX_ATTEMPTS);
      const limited = attempted.length + (continuation?.faceRetry.attemptedCourseIds.length || 0) >= MAX_ATTEMPTS;
      state.deferredCourses = [
        ...state.deferredCourses.filter(item => item.courseId !== id),
        { courseId: id, at: now, reason: message.reason }
      ].slice(-MAX_DEFERRED);
      const receipt = {
        tabId: scope.tabId, documentId: scope.documentId,
        courseId: id, reason: message.reason, at: now
      };
      state.terminalReceipts = [...state.terminalReceipts, receipt].slice(-MAX_TERMINAL_RECEIPTS);
      state.pending = limited ? null : {
        startedAt: continuation ? continuation.startedAt : now,
        fromCourseId: id, attemptedCourseIds: attempted,
        selectedCourseId: null, ownerTabId: scope.tabId, phase: "selecting",
        ...(continuation ? { faceRetry: continuation.faceRetry } : {})
      };
      state.openReceipt = null;
      // No provenance await after the final state read; only navigation state is written.
      await chrome.storage.local.set({ [STATE_KEY]: state });
      const committed = candidate => !candidate.excluded.includes(id) &&
        JSON.stringify(candidate.state.pending) === JSON.stringify(state.pending) &&
        JSON.stringify(candidate.state.deferredCourses.find(item => item.courseId === id)) ===
          JSON.stringify({ courseId: id, at: now, reason: message.reason }) &&
        JSON.stringify(receiptFor(candidate)) === JSON.stringify(receipt);
      const rememberReturn = async failure => {
        let latest = await load();
        if (!committed(latest)) return reply("hold", latest, { reason: "no_content_state_changed" });
        if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
        latest = await load();
        if (guard.changed()) return { status: "hold", reason: "document_changed" };
        if (!committed(latest)) return reply("hold", latest, { reason: "no_content_state_changed" });
        receiptFor(latest).returnRecovery = {
          attempts: 1, at: Date.now(), pendingFingerprint: JSON.stringify(latest.state.pending)
        };
        await chrome.storage.local.set({ [STATE_KEY]: latest.state });
        return reply(failure.status, latest, { reason: failure.reason });
      };
      const rollback = async failure => {
        if (!["top_gate", "content_gate"].includes(failure.reason)) return failure;
        let latest = await load();
        if (!committed(latest) || !await unchanged(sender, scope)) return failure;
        // Recertification can run other state writers; reconcile once after it.
        latest = await load();
        if (guard.changed() || !committed(latest)) return failure;
        const restore = (prior, live, own, key, limit) => {
          const retained = live.filter(item => JSON.stringify(item) !== JSON.stringify(own));
          const present = new Set(retained.map(key));
          return [...prior.filter(item => !present.has(key(item))), ...retained].slice(-limit);
        };
        const restored = latest.state;
        restored.pending = pendingRecord(previous.pending, Date.now());
        restored.openReceipt = restored.pending ? previous.openReceipt : null;
        restored.deferredCourses = restore(previous.deferredCourses, restored.deferredCourses,
          { courseId: id, at: now, reason: message.reason }, item => item.courseId, MAX_DEFERRED);
        restored.terminalReceipts = restore(previous.terminalReceipts, restored.terminalReceipts,
          receipt, item => JSON.stringify(item), MAX_TERMINAL_RECEIPTS);
        // Restore only our transition, retaining concurrent histories and exclusions.
        await chrome.storage.local.set({ [STATE_KEY]: restored });
        return failure;
      };
      let durable = await load();
      if (!committed(durable)) return reply("hold", durable, { reason: "no_content_state_changed" });
      // Stops and content can change while storage is writing. Ask both live
      // documents again after persistence, then reject any state change in those gates.
      const navigationGate = await noContentGateFailure(sender, scope, message.reason);
      if (navigationGate) return await rollback(navigationGate);
      durable = await load();
      if (!committed(durable)) return reply("hold", durable, { reason: "no_content_state_changed" });
      if (!await unchanged(sender, scope)) return { status: "hold", reason: "document_changed" };
      durable = await load();
      if (!committed(durable)) return reply("hold", durable, { reason: "no_content_state_changed" });
      // Dispatch directly after the last state check, without another browser lookup.
      if (guard.changed()) return { status: "hold", reason: "document_changed" };
      if (!limited) {
        try {
          await chrome.tabs.update(scope.tabId, { url: durable.state.portalUrl || FALLBACK_PORTAL });
        } catch {
          return await rememberReturn({ status: "unavailable", reason: "navigation" });
        }
      }
      return reply("ok", durable, { terminal: true, ...(limited ? { reason: "attempt_limit" } : {}) });
    } finally {
      guard.dispose();
    }
  }

  async function handle(message, sender) {
    if (!ACTIONS.has(message.action)) return { status: "hold", reason: "action" };
    const scope = await certify(sender);
    if (!scope) return { status: "hold", reason: "sender" };
    const guardedAction = ["face", "advance", "retryFaces", "claim", "open", "chapter"].includes(message.action);
    const guard = guardedAction ? navigationGuard(scope) : null;
    if (guardedAction && !guard) {
      return { status: "hold", reason: "navigation_events" };
    }
    try {
      return await handleCertified(message, sender, scope, guard);
    } finally {
      guard?.dispose();
    }
  }

  async function handleCertified(message, sender, scope, guard) {
    const action = message.action;
    if ((["face", "arrived", "advance"].includes(action) && !scope.study) ||
        (["portal", "retryFaces", "claim", "open", "empty"].includes(action) && !scope.portal)) {
      return { status: "hold", reason: "page" };
    }
    if (action === "noContent") {
      if (!noContentPage(scope)) return { status: "hold", reason: "page" };
      if (!NO_CONTENT_REASONS.has(message.reason)) return { status: "hold", reason: "no_content_reason" };
    }
    if (action === "advance" && !ADVANCE_REASONS.has(message.reason)) {
      return { status: "hold", reason: "advance_reason" };
    }
    const loaded = await load();
    if (["face", "advance"].includes(action) &&
        studyReturnReceipt(loaded.state, action, scope)?.returnRecovery) {
      return recoverStudyReturn(message, sender, scope, loaded, guard);
    }
    if (action === "advance") {
      const mutationGate = await gateFailure(sender, scope, message.reason);
      if (mutationGate) return mutationGate;
    }
    if (action === "open") return openCourse(message, sender, scope, loaded, guard);
    if (action === "chapter") return openChapter(message, sender, scope, loaded, guard);
    if (action === "noContent") return noContent(message, sender, scope, loaded);
    const { state } = loaded;
    let { excluded, dirty } = loaded;
    const protectedAction = action === "face" || action === "retryFaces" ||
      (action === "claim" && state.skippedCourseIds.includes(courseId(message.courseId)));
    const stamp = current => JSON.stringify({ state: current.state, excluded: current.excluded });
    if (protectedAction) {
      if (action === "retryFaces" && (!state.pending || state.pending.phase !== "selecting" ||
          state.pending.ownerTabId !== scope.tabId)) {
        return response("hold", state, { excludedCourseIds: excluded, reason: "retry_faces" });
      }
      const original = stamp(loaded);
      const mutationGate = await gateFailure(sender, scope);
      if (mutationGate) return mutationGate;
      if (guard.changed()) return { status: "hold", reason: "document_changed" };
      const current = await load();
      if (stamp(current) !== original) {
        return response("hold", current.state, {
          excludedCourseIds: current.excluded, reason: "navigation_state_changed"
        });
      }
    }
    let extra = {};
    let redirect = false;
    let status = "ok";
    let returnStartedAt = state.pending?.startedAt ?? Date.now();

    if (action === "portal") {
      state.portalUrl = scope.topPortal;
      dirty = true;
    } else if (action === "face") {
      const id = scope.courseId;
      const arrived = state.faceArrival;
      const retryPending = state.pending?.phase === "opening" &&
        state.pending.selectedCourseId === id &&
        state.pending.faceRetry?.attemptedCourseIds.includes(id) ? state.pending :
        state.pending === null && arrived?.tabId === scope.tabId && arrived.documentId === scope.documentId &&
          arrived.pending.selectedCourseId === id ? arrived.pending : null;
      const retryAt = retryPending && state.faceRetryAttempts.find(item => item.courseId === id)?.at;
      returnStartedAt = retryPending?.startedAt ?? returnStartedAt;
      const supersededArrival = state.pending !== null && arrived?.tabId === scope.tabId &&
        arrived.documentId === scope.documentId && arrived.pending.selectedCourseId === id;
      const duplicate = supersededArrival || state.faceReceipts.some(item => item.tabId === scope.tabId &&
        item.documentId === scope.documentId && item.courseId === id &&
        (!retryPending || item.retryAt === retryAt));
      if (duplicate) {
        extra.duplicate = true;
      } else {
        state.skippedCourseIds = ids([...state.skippedCourseIds, id]);
        const pending = retryPending || state.pending;
        const attempted = retryPending ? pending.attemptedCourseIds.slice() :
          ids([...(pending?.attemptedCourseIds || []), id]);
        const retryCount = pending?.faceRetry?.attemptedCourseIds.length || 0;
        if (!retryPending && pending?.fromCourseId === id) {
          // A second report of the blocked course must not revoke a later claim.
          extra.duplicate = true;
        } else if (attempted.length + retryCount >= MAX_ATTEMPTS) {
          state.pending = null;
          state.openReceipt = null;
          extra = { terminal: true, reason: "attempt_limit" };
          redirect = Boolean(retryPending);
        } else {
          state.pending = {
            startedAt: pending?.startedAt ?? Date.now(),
            fromCourseId: id, attemptedCourseIds: attempted,
            selectedCourseId: null, ownerTabId: scope.tabId, phase: "selecting",
            ...(pending?.faceRetry ? { faceRetry: pending.faceRetry } : {})
          };
          state.openReceipt = null;
          redirect = true;
        }
        state.faceReceipts.push({
          tabId: scope.tabId, documentId: scope.documentId, courseId: id, at: Date.now(),
          ...(retryPending && retryAt !== undefined ? { retryAt } : {})
        });
        if (retryPending && arrived) state.faceArrival = null;
        state.faceReceipts = state.faceReceipts.slice(-MAX_RECEIPTS);
        dirty = true;
      }
    } else if (action === "retryFaces") {
      if (!state.pending.faceRetry) {
        state.pending.faceRetry = { attemptedCourseIds: [] };
        dirty = true;
      }
    } else if (action === "claim") {
      const id = courseId(message.courseId);
      const pending = state.pending;
      const face = state.skippedCourseIds.includes(id);
      const retry = face && retryCandidates(state, excluded).includes(id);
      extra.claimed = false;
      if (!id || !pending || pending.ownerTabId !== scope.tabId ||
          pending.phase !== "selecting" ||
          excluded.includes(id) ||
          (face ? !retry : navigationExcluded(id, excluded, state.deferredCourses) ||
            pending.attemptedCourseIds.includes(id))) {
        status = "hold";
        extra.reason = "claim";
      } else if (pending.attemptedCourseIds.length +
          (pending.faceRetry?.attemptedCourseIds.length || 0) >= MAX_ATTEMPTS) {
        state.pending = null;
        state.openReceipt = null;
        dirty = true;
        extra = { claimed: false, terminal: true, reason: "attempt_limit" };
      } else {
        if (retry) {
          // Reserve before exposing a successful claim. The cooldown survives
          // arrivals, failed opens, expired pending tasks and worker restarts.
          state.faceRetryAttempts = [
            ...state.faceRetryAttempts.filter(item => item.courseId !== id),
            { courseId: id, at: Date.now() }
          ];
          if (state.faceRetryAttempts.length > MAX_IDS) throw new Error("limit");
          pending.faceRetry.attemptedCourseIds.push(id);
        } else {
          pending.attemptedCourseIds.push(id);
        }
        pending.selectedCourseId = id;
        pending.phase = "opening";
        state.openReceipt = null;
        dirty = true;
        extra.claimed = true;
      }
    } else if (action === "arrived") {
      if (state.pending?.phase === "opening" &&
          state.pending.selectedCourseId === scope.courseId) {
        if (state.pending.faceRetry?.attemptedCourseIds.includes(scope.courseId)) {
          state.faceArrival = {
            tabId: scope.tabId, documentId: scope.documentId, pending: state.pending
          };
        }
        state.pending = null;
        state.openReceipt = null;
        dirty = true;
        extra.arrived = true;
      } else {
        status = "hold";
        extra.arrived = false;
      }
    } else if (action === "advance") {
      const id = scope.courseId;
      const duplicate = state.terminalReceipts.some(item =>
        item.tabId === scope.tabId && item.documentId === scope.documentId &&
        item.courseId === id);
      if (duplicate) {
        extra = { duplicate: true, terminal: true };
      } else {
        const now = Date.now();
        state.deferredCourses = [
          ...state.deferredCourses.filter(item => item.courseId !== id),
          { courseId: id, at: now, reason: message.reason }
        ].slice(-MAX_DEFERRED);
        const pending = state.pending;
        if (pending && (pending.ownerTabId !== scope.tabId ||
            (pending.selectedCourseId !== id && pending.fromCourseId !== id))) {
          return { status: "hold", reason: "return_state_changed" };
        }
        state.pending = {
          startedAt: pending?.startedAt ?? now, fromCourseId: id,
          attemptedCourseIds: pending?.faceRetry?.attemptedCourseIds.includes(id)
            ? pending.attemptedCourseIds.slice()
            : ids([...(pending?.attemptedCourseIds || []), id], MAX_ATTEMPTS),
          selectedCourseId: null, ownerTabId: scope.tabId, phase: "selecting",
          ...(pending?.faceRetry ? { faceRetry: pending.faceRetry } : {})
        };
        state.openReceipt = null;
        state.terminalReceipts = [...state.terminalReceipts, {
          tabId: scope.tabId, documentId: scope.documentId,
          courseId: id, reason: message.reason, at: now
        }].slice(-MAX_TERMINAL_RECEIPTS);
        dirty = true;
        redirect = true;
        extra.terminal = true;
      }
    } else if (action === "empty") {
      if (!state.pending) {
        extra.terminal = true;
      } else if (state.pending.ownerTabId !== scope.tabId ||
          state.pending.phase !== "selecting") {
        status = "hold";
      } else {
        // Portal cards may load later; retain the attempt and its original deadline.
        extra = { waiting: true, terminal: false };
      }
    }

    let reservedReturn = null;
    if (redirect && ["face", "advance"].includes(action)) {
      const receipt = studyReturnReceipt(state, action, scope);
      receipt.returnRecovery = {
        action, reason: action === "face" ? "faceCaptureCourse" : message.reason,
        attempts: 1, at: Date.now(), startedAt: state.pending?.startedAt ?? returnStartedAt,
        pendingFingerprint: JSON.stringify(state.pending), scopeFingerprint: scope.fingerprint
      };
      reservedReturn = JSON.parse(JSON.stringify(receipt));
    }
    const releaseInitialReturn = async failure => {
      if (reservedReturn) {
        await finishStudyReturn(action, scope, reservedReturn, {
          ...reservedReturn.returnRecovery, attempts: 0
        });
      }
      return failure;
    };
    if (dirty) {
      if (guard?.changed()) return { status: "hold", reason: "document_changed" };
      if (!await save(sender, scope, state, excluded, false, loaded.rawFingerprint,
        protectedAction || action === "claim" ? loaded.excluded : null, guard)) {
        return { status: "hold", reason: "document_changed" };
      }
    }
    if (!await unchanged(sender, scope)) {
      return await releaseInitialReturn({ status: "hold", reason: "document_changed" });
    }
    if (redirect || protectedAction) {
      const committed = JSON.stringify(state);
      const navigationGate = await gateFailure(sender, scope,
        action === "advance" ? message.reason : null);
      if (navigationGate) return await releaseInitialReturn(navigationGate);
      if (protectedAction || action === "advance") {
        const durable = await load();
        if (guard.changed()) {
          return await releaseInitialReturn({ status: "hold", reason: "document_changed" });
        }
        if (JSON.stringify(durable.state) !== committed ||
            JSON.stringify(durable.excluded) !== JSON.stringify(excluded)) {
          return await releaseInitialReturn(response("hold", durable.state, {
            excludedCourseIds: durable.excluded, reason: "navigation_state_changed"
          }));
        }
      }
    }
    if (redirect) {
      try {
        await chrome.tabs.update(scope.tabId, { url: state.portalUrl || FALLBACK_PORTAL });
      } catch {
        return response("unavailable", state, {
          excludedCourseIds: excluded.slice(), reason: "navigation"
        });
      }
      if (reservedReturn) {
        const latest = await finishStudyReturn(action, scope, reservedReturn);
        return response(status, latest.state, {
          excludedCourseIds: latest.excluded.slice(), ...extra
        });
      }
    }
    return response(status, state, {
      excludedCourseIds: excluded.slice(),
      ...(["portal", "status"].includes(action) ? {
        selectionOwned: state.pending?.ownerTabId === scope.tabId
      } : {}),
      ...extra
    });
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== "courseNavigation") return false;
    const operation = serial.then(() => handle(message, sender));
    serial = operation.catch(() => {});
    operation.then(
      result => sendResponse(result),
      () => sendResponse({ status: "unavailable", reason: "storage_or_browser" })
    );
    return true;
  });
})();
