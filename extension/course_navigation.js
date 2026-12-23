(() => {
  "use strict";
  const root = globalThis;
  if (root.__afkCourseNavigation || !root.document || !root.chrome?.runtime) return;
  const EXAM = /exam|kaoshi|考试|期末.*测试|测评专用|测试专用|测验专用/i;
  const ID = /^\d{1,32}$/;
  const POLL_MS = 2000;
  const READY_MS = 15000;
  const CHAPTER_RETRY_MS = 5000;
  const MAX_CHAPTER_ATTEMPTS = 3;
  const MAX_RENDER_VISITS = 64;
  const MAX_RENDER_RETRIES = 3;
  const ADVANCE_RETRY_MS = 10000;
  const MAX_ADVANCE_ATTEMPTS = 3;
  const TERMINAL_ADVANCE_REASONS = new Set([
    "courseCompleted", "scanFinishedWithUnfinished", "scanFinishedUnverified",
    "mediaLoadFailed", "mediaNotFound", "stalled", "playbackRefused",
    "manualPause", "focusLostPause"
  ]);
  let busy = false;
  let stopped = false;
  let suspended = false;
  let lifecycle = 0;
  let timer = null;
  let retryAt = 0;
  let noCandidatesSince = null;
  let selectionKey = null;
  let emptyNoticeKey = null;
  let faceRequestKey = null;
  let portalRender = null;
  let emptyContent = null;
  let emptyCourseSentKey = null;
  const observedCourseAttempts = new Set();
  let attemptedEntry = null;
  let terminalAdvance = null;
  let banner = null;
  const inactive = () => stopped || suspended;

  function query(node, selector) {
    try { return Array.from(node.querySelectorAll(selector)); } catch { return []; }
  }
  function text(node) { return (node?.textContent || "").replace(/\s+/g, " ").trim(); }
  function numeric(value) {
    return ID.test(value || "") ? value.replace(/^0+(?=\d)/, "") : null;
  }
  function pageUrl(value, base) {
    try {
      const url = new URL(value, base);
      let route = url.pathname + url.search + url.hash;
      for (let i = 0; i < 2; i++) {
        try { route = decodeURIComponent(route); } catch { break; }
      }
      if (url.protocol !== "https:" || url.username || url.password || EXAM.test(route) ||
          !(/(?:^|\.)chaoxing\.com$/.test(url.hostname) ||
            url.hostname === "mooc1.xuexitong.com")) return null;
      return url;
    } catch { return null; }
  }
  function courseId(value) {
    const url = pageUrl(value);
    if (!url) return null;
    const ids = [...url.searchParams].filter(([key]) => /^courseid$/i.test(key));
    return ids.length === 1 ? numeric(ids[0][1]) : null;
  }
  function studyPage(value) {
    const url = pageUrl(value);
    return !!url && /^\/mycourse\/(?:studentstudy|studentstudycourse)\/?$/i.test(url.pathname);
  }
  function actualStudyPage(value) {
    const url = pageUrl(value);
    return !!url && /^\/mycourse\/studentstudy\/?$/i.test(url.pathname);
  }
  function visible(node) {
    try {
      if (!node || node.isConnected === false || node.hidden) return false;
      const box = node.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
      return !style || (style.visibility !== "hidden" && style.display !== "none");
    } catch { return false; }
  }
  function documents(doc = root.document, depth = 0, seen = new Set()) {
    if (!doc || depth > 5 || seen.has(doc)) return [];
    seen.add(doc);
    const result = [doc];
    for (const frame of query(doc, "iframe")) {
      try { result.push(...documents(frame.contentDocument, depth + 1, seen)); } catch {}
    }
    return result;
  }
  function faceRequired(doc) {
    const headings = /^(?:人脸信息采集|人脸(?:验证|认证|识别|抓拍)|刷脸(?:验证|认证))[:：]?$/;
    const instruction = /^(?:请|需要|须|使用|完成).{0,60}(?:人脸信息|人脸采集|人脸验证|人脸认证|刷脸).{0,50}(?:学习通|采集|验证|认证|继续|学习|扫描|扫码)/i;
    let heading = false;
    let required = false;
    for (const node of query(doc, "h1,h2,h3,h4,div,p,span")) {
      const value = typeof node.innerText === "string" ?
        node.innerText.replace(/\s+/g, " ").trim() : text(node);
      if (!value || value.length > 220 || node.children?.length > 4 || !visible(node)) continue;
      heading ||= headings.test(value.replace(/\s+/g, ""));
      required ||= instruction.test(value);
      if (heading && required) return true;
    }
    for (const node of query(doc, '[role="dialog"],dialog[open],.layui-layer,.face-dialog,.faceModal')) {
      const value = typeof node.innerText === "string" ?
        node.innerText.replace(/\s+/g, " ").trim() : text(node);
      if (visible(node) && value.length <= 3000 && /人脸|刷脸/.test(value) &&
          /采集|验证|认证|识别|抓拍/.test(value) && /继续学习|学习通|请.*(?:扫码|扫描)/.test(value)) return true;
    }
    return false;
  }
  function riskRequired(doc) {
    return query(doc, "div,p,span").some(node => {
      const value = text(node);
      return value.length <= 150 && visible(node) &&
        /多端登录|异常学习|其它设备|账号.*下?线|账号在其他设备登录|帐号在其他设备登录|异地登录|登录已失效|请重新登录/.test(value);
    });
  }
  function pauseMedia() {
    for (const doc of documents()) {
      for (const media of query(doc, "video,audio")) {
        try { media.pause(); } catch {}
      }
    }
  }
  function stopReason() {
    try {
      const factory = root.__afkPlaybackControl;
      return factory?.create({ storage: root.sessionStorage,
        getUrl: () => root.location.href }).reason() || null;
    } catch { return "userStopped"; }
  }
  function userStopped() {
    return ["userStopped", "loginRiskControl"].includes(stopReason());
  }
  function show(value) {
    try {
      if (!banner?.isConnected) {
        banner = root.document.createElement("div");
        banner.id = "afk-course-navigation-status";
        banner.style.cssText = "position:fixed;left:12px;top:12px;z-index:2147483647;" +
          "max-width:440px;padding:10px 14px;border-radius:8px;color:white;" +
          "background:#23374d;font:14px/1.5 sans-serif;box-shadow:0 2px 12px #0004";
        root.document.body.appendChild(banner);
      }
      banner.textContent = value;
    } catch {}
  }
  function message(action, fields = {}) {
    const generation = lifecycle;
    return new Promise(resolve => {
      let done = false;
      const finish = value => {
        if (done) return;
        done = true;
        root.clearTimeout(timeout);
        resolve(generation === lifecycle && value && typeof value === "object" ? value : { status: "unavailable" });
      };
      const timeout = root.setTimeout(() => finish(null), 5000);
      try {
        const pending = root.chrome.runtime.sendMessage(
          { type: "courseNavigation", action, ...fields },
          value => finish(root.chrome.runtime.lastError ? null : value)
        );
        if (pending?.then) pending.then(finish, () => finish(null));
      } catch { finish(null); }
    });
  }
  function advance(reason, playback = {}) {
    if (root.__afkCoursePreferences?.autoSwitchCourses === false) {
      return Promise.resolve({ status: "hold", reason: "course_switching_paused" });
    }
    if (!TERMINAL_ADVANCE_REASONS.has(reason) ||
        playback.playbackStopped !== true ||
        playback.playbackStopReason !== reason ||
        root.window !== root.window.top ||
        !actualStudyPage(root.location.href) ||
        inactive() || userStopped() ||
        documents().some(node => riskRequired(node) || faceRequired(node))) {
      return Promise.resolve({ status: "hold", reason: "advance" });
    }
    const key = root.location.href + "\u0000" + reason;
    let attempt = terminalAdvance;
    if (!attempt || attempt.key !== key || attempt.document !== root.document) {
      attempt = terminalAdvance = {
        key, reason, href: root.location.href, document: root.document,
        attempts: 0, nextAt: 0, inFlight: false, retryable: false,
        cancelled: false, promise: null
      };
    }
    if (attempt.promise && (attempt.inFlight || !attempt.retryable ||
        Date.now() < attempt.nextAt)) return attempt.promise;
    attempt.attempts++;
    attempt.inFlight = true;
    attempt.retryable = false;
    attempt.promise = message("advance", {
      reason,
      playbackStopped: true,
      playbackStopReason: reason
    }).then(result => {
      attempt.inFlight = false;
      attempt.retryable = !attempt.cancelled && attempt.attempts < MAX_ADVANCE_ATTEMPTS &&
        (result.status === "unavailable" || result.reason === "navigation_retry_wait");
      attempt.nextAt = Date.now() + ADVANCE_RETRY_MS;
      return result;
    });
    return attempt.promise;
  }
  function terminalRetry() {
    const attempt = terminalAdvance;
    if (!attempt || (!attempt.retryable && !attempt.inFlight)) return null;
    let playback = null;
    try { playback = root.__afkPlaybackRuntime?.status?.(); } catch {}
    if (inactive() || userStopped() || root.document !== attempt.document ||
        root.location.href !== attempt.href || root.window !== root.window.top ||
        !actualStudyPage(root.location.href) ||
        playback?.courseId !== courseId(root.location.href) ||
        playback?.playbackStopped !== true || playback.playbackStopReason !== attempt.reason ||
        documents().some(doc => riskRequired(doc) || faceRequired(doc))) {
      attempt.cancelled = true;
      attempt.retryable = false;
      return null;
    }
    return !attempt.inFlight && Date.now() >= attempt.nextAt ? { attempt, playback } : null;
  }
  function excludedCourseIds(state) {
    const result = new Set([...(state.skippedCourseIds || []), ...(state.excludedCourseIds || []),
      ...(state.deferredCourseIds || []),
      ...(state.pending?.attemptedCourseIds || []), state.pending?.fromCourseId].filter(Boolean));
    for (const id of state.faceRetryCourseIds || []) {
      if (!(state.excludedCourseIds || []).includes(id)) result.delete(id);
    }
    return result;
  }
  function cardIdentity(card, doc, skipped) {
    const titleNode = query(card, ".course-name,[data-course-name],.course-title")[0];
    const title = text(titleNode);
    if (!title || EXAM.test(title) || root.__afkCoursePolicy?.isExcludedCourseName(title) ||
        root.__afkCoursePolicy?.isExcludedCourseCard(card)) return null;
    for (const entry of query(card, "a[href]")) {
      const url = pageUrl(entry.getAttribute("href"), doc.baseURI);
      if (!url || !(/^(?:mooc1(?:-\d+)?|mooc2-ans|i)\.chaoxing\.com$/.test(url.hostname) ||
          url.hostname === "mooc1.xuexitong.com") ||
          !/^\/(?:visit\/stucoursemiddle|mycourse\/(?:stu|studentstudy|studentstudycourse))\/?$/i.test(url.pathname)) continue;
      const id = courseId(url.href);
      if (id && !skipped.has(id)) {
        return { courseId: id, title, href: url.href, element: entry };
      }
    }
    return null;
  }
  function cardProgress(card) {
    const progressText = typeof card.innerText === "string" ? card.innerText : text(card);
    return progressText.match(/任务点进度\s*[:：]?\s*(\d+)\s*\/\s*(\d+)/);
  }
  function revealPendingCard(cards, state, ordinaryOnly = false) {
    const now = Date.now();
    portalRender ??= { visits: 0, cards: new WeakMap(), settleUntil: 0 };
    if (portalRender.visits >= MAX_RENDER_VISITS) return false;
    if (now < portalRender.settleUntil) return true;
    const skipped = excludedCourseIds(state);
    let waiting = false;
    for (const card of cards) {
      const previous = portalRender.cards.get(card);
      const identity = cardIdentity(card, root.document, skipped);
      if (previous?.done || previous?.attempts >= MAX_RENDER_RETRIES ||
          cardProgress(card) ||
          typeof card.scrollIntoView !== "function" || !visible(card) ||
          !identity || (ordinaryOnly && (state.faceRetryCourseIds || []).includes(identity.courseId))) continue;
      if (previous && now < previous.nextAt) {
        waiting = true;
        continue;
      }
      const visit = { attempts: (previous?.attempts || 0) + 1, nextAt: now + 10000, done: false };
      portalRender.cards.set(card, visit);
      portalRender.visits++;
      portalRender.settleUntil = now + POLL_MS;
      // Normal viewport movement lets the portal render its own progress counters.
      // Do not infer zero progress or select a course from a missing counter.
      try {
        card.scrollIntoView({ block: "center", behavior: "auto" });
        visit.done = true;
      } catch {}
      return true;
    }
    return waiting;
  }
  function courseCandidates(doc = root.document, state = {}) {
    const skipped = excludedCourseIds(state);
    const result = [];
    const seen = new Set();
    for (const card of query(doc, ".course.learnCourse,.course-card,[data-course-card]")) {
      const progress = cardProgress(card);
      if (!progress) continue;
      const completed = Number(progress[1]);
      const total = Number(progress[2]);
      if (!Number.isSafeInteger(total) || total <= 0 || completed >= total) continue;
      const identity = cardIdentity(card, doc, skipped);
      if (identity && !seen.has(identity.courseId)) {
        seen.add(identity.courseId);
        result.push({ ...identity, completed, total });
      }
    }
    // Start untouched courses before returning to courses with leftover documents.
    const faces = new Set(state.faceRetryCourseIds || []);
    return result.sort((a, b) => Number(faces.has(a.courseId)) - Number(faces.has(b.courseId)) ||
      Number(a.completed > 0) - Number(b.completed > 0) ||
      a.total - b.total);
  }
  async function faceReentryAllowed() {
    const url = root.location.href;
    const doc = root.document;
    const id = courseId(url);
    if (!id || !actualStudyPage(url) || root.window !== root.window.top ||
        inactive() || userStopped() || root.__afkCoursePolicy?.isExcluded?.() === true ||
        documents().some(node => riskRequired(node) || faceRequired(node))) return false;
    const state = await message("status");
    return state.status === "ok" && state.selectionOwned === true &&
      state.pending?.phase === "opening" && state.pending.selectedCourseId === id &&
      (state.faceRetryCourseIds || []).includes(id) && root.location.href === url &&
      root.document === doc && !inactive() && !userStopped() &&
      root.__afkCoursePolicy?.isExcluded?.() !== true &&
      !documents().some(node => riskRequired(node) || faceRequired(node));
  }
  function hasVisibleCourseContent(doc, id) {
    return query(doc, ".chapter_item,.posCatalog_select,a[href],[data-href],[data-url],.ans-attach-ct,video,audio")
      .some(entry => visible(entry) && (
        entry.matches?.(".chapter_item,.posCatalog_select,.ans-attach-ct,video,audio") ||
        chapterUrl(entry, doc, id)));
  }
  function contentEmptyReason() {
    const url = pageUrl(root.location.href);
    const id = url && courseId(url.href);
    if (!id || !/^\/(?:mooc2-ans\/)?mycourse\/(?:stu|studentcourse|studentstudy)\/?$/.test(
      url.pathname) && url.pathname !== "/visit/stucoursemiddle") return null;
    const docs = documents();
    if (root.__afkHomeworkPending === true || userStopped() ||
        root.__afkCoursePolicy?.isExcluded?.() === true ||
        docs.some(doc => riskRequired(doc) || faceRequired(doc))) return null;
    if (docs.some(doc => hasVisibleCourseContent(doc, id))) return null;
    for (const doc of docs) {
      for (const node of query(doc, "h1,h2,h3,p,span,div,li")) {
        if (!visible(node) || node.children?.length > 2) continue;
        const value = (typeof node.innerText === "string" ? node.innerText : text(node))
          .replace(/\s+/g, "");
        if (/^(?:(?:该|本)课程)?暂无章节(?:内容)?[。！!：:]?$/.test(value)) {
          return { reason: "noChapters", marker: node, document: doc };
        }
        if (/^(?:(?:该|本)课程)?暂无(?:学习|课程)内容[。！!：:]?$/.test(value)) {
          return { reason: "noStudyContent", marker: node, document: doc };
        }
      }
    }
    return null;
  }
  function emptyContentCertificate() {
    const evidence = contentEmptyReason();
    if (!evidence) {
      emptyContent = null;
      return null;
    }
    const { reason, marker, document } = evidence;
    const key = root.location.href + "\u0000" + reason;
    if (emptyContent?.key !== key || emptyContent.marker !== marker ||
        emptyContent.document !== document) {
      emptyContent = { key, reason, marker, document, since: Date.now() };
    }
    return {
      courseId: courseId(root.location.href),
      emptyReason: reason,
      confirmedEmpty: Date.now() - emptyContent.since >= READY_MS,
      key
    };
  }
  function chapterUrl(entry, doc, id) {
    const values = ["href", "data-href", "data-url"].map(name => entry?.getAttribute(name));
    for (const value of values) {
      if (!value || !/^(?:https:\/\/|\/|\?)/i.test(value)) continue;
      const url = pageUrl(value, doc.baseURI);
      if (url && studyPage(url.href) && courseId(url.href) === id) return url.href;
    }
    if (!entry?.matches?.(".chapter_item[onclick]")) return null;
    const args = entry.getAttribute("onclick")?.match(
      /^\s*toOld\(\s*(['"])(\d{1,32})\1\s*,\s*(['"])(\d{1,32})\3\s*,\s*(['"])(\d{1,32})\5\s*,\s*0\s*\)\s*;?\s*$/
    );
    if (!args || numeric(args[2]) !== id || numeric(args[4]) === "0" ||
        numeric(args[6]) === "0" ||
        numeric(entry.getAttribute("id")?.match(/^cur(\d{1,32})$/)?.[1]) !== numeric(args[4])) return null;
    const fields = {};
    for (const name of ["courseId", "clazzId", "cpi", "enc"]) {
      const inputs = query(doc, "input#" + name);
      const value = inputs.length === 1 ? inputs[0].value : null;
      if (typeof value !== "string" || !value || value.length > 4096) return null;
      fields[name] = value;
    }
    if (numeric(fields.courseId) !== id || numeric(fields.clazzId) !== numeric(args[6])) return null;
    // Reproduce the observed toOld link contract using only this document's
    // signed fields; never execute its handler or read credentials from scripts.
    const study = new URL("/mycourse/studentstudy", "https://mooc1.chaoxing.com");
    study.search = new URLSearchParams({
      chapterId: args[4], courseId: args[2], clazzid: args[6],
      cpi: fields.cpi, enc: fields.enc, mooc2: "1", hidetype: "0", fanyaVersion: "0"
    }).toString();
    const transfer = new URL("/mycourse/transfer", study.origin);
    transfer.search = new URLSearchParams({
      moocId: args[2], clazzid: args[6], linkTime: String(Date.now()), ut: "s", refer: study.href
    }).toString();
    return transfer.href;
  }
  function chapterEntry(doc, id) {
    for (const current of documents(doc)) {
      for (const entry of query(current, "a[href],.chapter_item[onclick]")) {
        if (visible(entry) && !/考试|测验|测试|作业/.test(text(entry)) &&
            !EXAM.test(text(entry)) && chapterUrl(entry, current, id)) return entry;
      }
    }
    for (const entry of query(doc, "a[data-url]")) {
      if (catalogMenu(entry, id)) return entry;
    }
    for (const entry of query(doc, "a,button,li,span,div")) {
      if (visible(entry) && text(entry) === "章节") return entry;
    }
    return null;
  }
  function catalogMenu(entry, id) {
    if (!entry?.matches?.("a[data-url]") || !visible(entry)) return false;
    const label = typeof entry.innerText === "string" ? entry.innerText : text(entry);
    if (label.replace(/\s+/g, "") !== "章节") return false;
    const url = pageUrl(entry.getAttribute("data-url"), entry.ownerDocument?.baseURI);
    if (!url || url.origin !== new URL(root.location.href).origin ||
        !/^\/(?:mooc2-ans\/)?mycourse\/studentcourse\/?$/.test(url.pathname)) return false;
    const identities = [...url.searchParams].filter(([key]) => /^courseid$/i.test(key));
    return !identities.length || courseId(url.href) === id;
  }
  async function openChapter(entry, id, startedAt, isTop) {
    const href = entry ? chapterUrl(entry, entry.ownerDocument || root.document, id) : null;
    const link = entry?.closest?.("a[href]");
    const scripted = /^\s*javascript:/i.test(link?.getAttribute("href") || "");
    const target = href ? new URL(href) : null;
    if (target?.pathname === "/mycourse/transfer") target.searchParams.delete("linkTime");
    const key = id + ":" + startedAt + ":" + (target?.href || "catalog");
    const now = Date.now();
    if (attemptedEntry?.key !== key) {
      attemptedEntry = { key, attempts: 0, nextAt: now, deadline: now + READY_MS };
    }
    if (now >= attemptedEntry.deadline) {
      show("课程章节未能打开，请手动进入课程章节");
      return;
    }
    const menu = isTop && catalogMenu(entry, id);
    const catalogMounted = menu && query(root.document, "iframe").some(frame => {
      if (frame.id === "frame_content-zj" || frame.getAttribute?.("id") === "frame_content-zj") return true;
      const url = pageUrl(frame.getAttribute?.("src"), root.document.baseURI);
      return url && url.origin === new URL(root.location.href).origin &&
        courseId(url.href) === id &&
        /^\/(?:mooc2-ans\/)?mycourse\/studentcourse\/?$/.test(url.pathname);
    });
    if (!href && catalogMounted) {
      show("正在等待课程章节加载");
      return;
    }
    if (!href && (!entry || (scripted && !menu) || !isTop)) {
      show("正在等待课程章节加载");
      return;
    }
    if (now < attemptedEntry.nextAt || attemptedEntry.attempts >= MAX_CHAPTER_ATTEMPTS) return;
    attemptedEntry.attempts++;
    attemptedEntry.nextAt = now + CHAPTER_RETRY_MS;
    show("正在打开课程章节");
    try {
      if (href) {
        // The worker recertifies the top's live stop/risk gate and opens the
        // entire tab, including when only the child can read its catalog.
        await message("chapter", { courseId: id, href });
      } else if (menu) {
        // The portal's listener is attached to the parent menu item. Bubble a
        // normal click with its javascript: default already cancelled.
        const event = new root.MouseEvent("click", { bubbles: true, cancelable: true });
        event.preventDefault();
        entry.dispatchEvent(event);
      } else entry.click();
    } catch {
      // A refused navigation or detached menu must not create a permanent latch.
    }
  }
  async function evaluate() {
    if (root.__afkCoursePreferences?.autoSwitchCourses === false) return;
    // The playback driver stops ticking at a terminal state. This poll owns
    // retries, bound to the original document and the still-live stop reason.
    const retry = terminalRetry();
    if (busy || inactive() || Date.now() < retryAt) return;
    const generation = lifecycle;
    const interrupted = () => inactive() || generation !== lifecycle;
    busy = true;
    try {
      const url = pageUrl(root.location.href);
      if (!url) return;
      const isTop = root.window === root.window.top;
      if (isTop && (userStopped() || documents().some(riskRequired))) return;
      if (retry) {
        await advance(retry.attempt.reason, retry.playback);
        return;
      }
      if (attemptedEntry && !studyPage(url.href) && Date.now() >= attemptedEntry.deadline) {
        show("课程章节未能打开，请手动进入课程章节");
      }
      const cards = query(root.document, ".course.learnCourse,.course-card,[data-course-card]");
      if (cards.length) {
        const portalDocument = root.document;
        const state = await message("portal");
        if (interrupted() || root.document !== portalDocument || root.location.href !== url.href ||
            userStopped() || documents().some(riskRequired)) return;
        if (state.status !== "ok") { retryAt = Date.now() + 10000; return; }
        if (state.selectionOwned === false) {
          portalRender = null;
          return;
        }
        if (!state.pending || state.pending.phase !== "selecting") {
          if (!state.pending && selectionKey) {
            show("本轮选课等待已结束，请从课程列表选择课程继续");
          }
          selectionKey = null;
          emptyNoticeKey = null;
          faceRequestKey = null;
          noCandidatesSince = null;
          portalRender = null;
          return;
        }
        const key = [state.pending.ownerTabId, state.pending.fromCourseId, state.pending.startedAt].join(":");
        if (key !== selectionKey) {
          selectionKey = key;
          emptyNoticeKey = null;
          faceRequestKey = null;
          noCandidatesSince = null;
          portalRender = null;
        }
        const candidates = courseCandidates(root.document, state);
        const candidate = candidates[0];
        if (candidate && (state.faceRetryCourseIds || []).includes(candidate.courseId) &&
            revealPendingCard(cards, state, true)) {
          show("正在加载其他课程进度，再重进有人脸提示的课程");
          return;
        }
        if (!candidate) {
          noCandidatesSince ??= Date.now();
          if (revealPendingCard(cards, state)) {
            show("正在加载剩余课程进度");
            return;
          }
          if (Date.now() - noCandidatesSince < READY_MS) return;
          if ((state.skippedCourseIds || []).length &&
              !state.pending.faceRetry && faceRequestKey !== key) {
            const result = await message("retryFaces");
            if (interrupted() || root.document !== portalDocument || root.location.href !== url.href ||
                userStopped() || documents().some(riskRequired)) return;
            if (result.status !== "ok") {
              retryAt = Date.now() + 10000;
              return;
            }
            faceRequestKey = key;
            if ((result.faceRetryCourseIds || []).length) {
              emptyNoticeKey = null;
              show("其他可学课程已检查，正在重新进入有人脸提示的课程");
              return;
            }
          }
          if (emptyNoticeKey === key) return;
          const result = await message("empty");
          if (interrupted() || userStopped() || documents().some(riskRequired)) return;
          if (result.status !== "ok") {
            retryAt = Date.now() + 10000;
            return;
          }
          emptyNoticeKey = key;
          if (result.waiting === true) {
            show(state.deferredCourseIds?.length
              ? "当前列表中的可选课程已检查或跳过，暂未找到可学课程；继续等待课程列表加载"
              : "暂未找到可学课程，正在等待课程列表加载");
          } else show("当前列表暂无可学课程，本轮选课已停止");
          return;
        }
        noCandidatesSince = null;
        emptyNoticeKey = null;
        portalRender = null;
        const claim = await message("claim", { courseId: candidate.courseId });
        if (!interrupted() && claim.status === "ok" && claim.claimed) {
          show("正在进入《" + candidate.title + "》");
          if (root.document !== portalDocument || root.location.href !== url.href ||
              userStopped() || documents().some(riskRequired)) return;
          await message("open", { courseId: candidate.courseId, href: candidate.href });
        }
        return;
      }
      const id = courseId(url.href);
      if (!id) return;
      if (isTop && studyPage(url.href) &&
          (stopReason() === "faceCaptureCourse" || documents().some(faceRequired))) {
        if (!documents().some(faceRequired) && await faceReentryAllowed()) {
          if (!interrupted() && root.__afkPlaybackRuntime?.resumeFaceReentry?.() === true) return;
        }
        if (interrupted()) return;
        pauseMedia();
        show("这门课需要人脸验证，正在跳到下一门课程");
        const result = await message("face");
        if (interrupted()) return;
        if (result.status !== "ok") {
          retryAt = Date.now() + 10000;
          show("正在等待课程切换连接");
        }
        return;
      }
      const catalogChild = !isTop && url.hostname === "mooc2-ans.chaoxing.com" &&
        /^\/mooc2-ans\/mycourse\/studentcourse\/?$/i.test(url.pathname);
      if (!isTop && !catalogChild) return;
      const courseDocument = root.document;
      const state = await message("status");
      if (interrupted() || root.document !== courseDocument || root.location.href !== url.href ||
          userStopped() || documents().some(riskRequired)) return;
      if (state.status !== "ok") return;
      if ((state.pending?.phase === "opening" && state.pending.selectedCourseId === id) ||
          (state.pending?.phase === "selecting" && state.pending.fromCourseId === id)) {
        observedCourseAttempts.add(id);
      }
      const empty = emptyContentCertificate();
      const opening = state.pending?.phase === "opening" && state.pending.selectedCourseId === id;
      const returning = state.pending?.phase === "selecting" &&
        state.pending.fromCourseId === id && state.pending.retryReturn === true;
      const currentEmpty = state.pending === null && Boolean(empty) && !observedCourseAttempts.has(id);
      if (empty && state.pending?.phase === "selecting" &&
          state.pending.fromCourseId === id && state.pending.returnExhausted === true) {
        show("当前课程已标记为暂无内容，返回课程列表失败，请检查连接后继续");
        return;
      }
      if (!opening && !returning && !currentEmpty) return;
      if (empty?.confirmedEmpty && emptyCourseSentKey !== empty.key) {
        const result = await message("noContent", {
          courseId: id, reason: empty.emptyReason, ...(currentEmpty ? { initialize: true } : {})
        });
        if (interrupted()) return;
        if (result.status === "ok") {
          observedCourseAttempts.add(id);
          emptyCourseSentKey = empty.key;
          show(result.reason === "attempt_limit"
            ? "已记录当前课程暂无可学内容，本轮选课达到检查上限"
            : "已记录当前课程暂无可学内容，正在选择下一门课程");
        } else if (result.reason === "navigation_attempt_limit") {
          emptyCourseSentKey = empty.key;
          show("当前课程已标记为暂无内容，返回课程列表失败，请检查连接后继续");
        } else {
          retryAt = Date.now() + 10000;
          if (result.reason === "navigation" || result.reason === "navigation_retry_wait") {
            show("当前课程已标记为暂无内容，正在重试返回课程列表");
          }
        }
        return;
      }
      if (empty && !empty.confirmedEmpty) {
        show("正在复查课程章节是否已加载");
        return;
      }
      if (studyPage(url.href)) {
        if (isTop && documents().some(doc => hasVisibleCourseContent(doc, id))) {
          await message("arrived");
        } else show("正在等待课程内容加载");
        return;
      }
      if (!/^(?:\/mooc2-ans)?\/mycourse\/(?:stu|studentcourse)\/?$/i.test(url.pathname) &&
          url.pathname !== "/visit/stucoursemiddle") return;
      if (userStopped() || documents().some(riskRequired)) return;
      const entry = chapterEntry(root.document, id);
      await openChapter(entry, id, state.pending.startedAt, isTop);
    } finally { if (generation === lifecycle) busy = false; }
  }
  root.__afkCourseNavigation = Object.freeze({
    courseCandidates, faceRequired, chapterEntry, evaluate, advance, faceReentryAllowed,
    stop: () => { stopped = true; suspend(); }
  });
  root.chrome.runtime.onMessage?.addListener((request, sender, reply) => {
    if (request?.type === "courseContentGate") {
      const empty = emptyContentCertificate();
      reply({
        allowed: !inactive() && !userStopped() && !documents().some(riskRequired),
        page: root.location.href,
        courseId: empty?.courseId || courseId(root.location.href),
        confirmedEmpty: empty?.confirmedEmpty === true,
        emptyReason: empty?.emptyReason || null
      });
      return false;
    }
    if (request?.type !== "courseNavigationGate" || root.window !== root.window.top) return false;
    let playback = null;
    let liveFace = false;
    let returnAllowed = false;
    try {
      playback = root.__afkPlaybackRuntime?.status?.() || null;
      liveFace = documents().some(faceRequired) ||
        root.__afkPlaybackRuntime?.faceRequired?.() === true;
      returnAllowed = liveFace ||
        root.__afkPlaybackRuntime?.returnAllowed?.(playback?.playbackStopReason) === true;
    } catch {}
    reply({
      allowed: !inactive() && !userStopped() && !documents().some(riskRequired),
      page: root.location.href,
      courseId: playback?.courseId || courseId(root.location.href),
      playbackStopped: playback?.playbackStopped === true,
      playbackStopReason: playback?.playbackStopReason || null,
      returnAllowed: returnAllowed && root.__afkHomeworkPending !== true,
      faceRequired: liveFace,
      contentPresent: documents().some(doc => hasVisibleCourseContent(doc, courseId(root.location.href))),
      homeworkPending: root.__afkHomeworkPending === true
    });
    return false;
  });
  function suspend() {
    if (suspended) return;
    suspended = true;
    lifecycle += 1;
    busy = false;
    if (timer !== null) root.clearInterval(timer);
    timer = null;
  }
  function start() {
    suspended = false;
    timer = root.setInterval(() => { void evaluate().catch(() => {}); }, POLL_MS);
    void evaluate().catch(() => {});
  }
  root.addEventListener?.("pagehide", suspend);
  root.addEventListener?.("pageshow", event => {
    if (event.persisted && suspended && !stopped) start();
  });
  start();
})();
