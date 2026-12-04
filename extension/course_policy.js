(() => {
  "use strict";

  const root = globalThis;
  const STORAGE_KEY = "afk-excluded-course-ids";
  const MAX_IDS = 256;
  const TITLE_SELECTOR = [
    "[data-course-name]", "[data-course-title]",
    ".course-name", ".course-title", ".courseName", ".courseTitle",
    "#courseName", "#courseTitle", ".course-info h3", ".course-info h2"
  ].join(",");
  const CARD_SELECTOR = [
    "[data-course-card]", ".course-card", ".courseCard",
    ".course-item", ".courseItem", ".course-list-item", ".course",
    ".course-list li", ".courseList li", "li[data-courseid]", "li[data-course-id]"
  ].join(",");
  const ID_SELECTOR = "[data-courseid],[data-course-id]";
  const EXCLUDED_NAME = /心\s*理\s*健\s*康|\b(?:mental|psychological)\s+health\b/i;
  const storage = root.chrome && root.chrome.storage;
  const watched = new Map();
  let storedIds = [];
  let learnedIds = [];
  let knownIds = [];
  let storageRevision = 0;
  let writing = false;
  let writeAgain = false;
  let debounceTimer = null;
  let lastEvent = "";

  function numericId(value) {
    if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) return null;
    if (typeof value !== "number" && typeof value !== "string") return null;
    const text = String(value).trim();
    return /^\d{1,32}$/.test(text) ? text.replace(/^0+(?=\d)/, "") : null;
  }

  function uniqueIds(values) {
    return [...new Set(values.map(numericId).filter(id => id !== null))];
  }

  function boundedIds(values) {
    // Deterministic ordering prevents competing frames from rewriting the same set.
    return uniqueIds(values)
      .sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
      .slice(-MAX_IDS);
  }

  function sameIds(a, b) {
    return Array.isArray(a) && a.length === b.length && a.every((id, index) => id === b[index]);
  }

  function query(node, selector) {
    try {
      return Array.from(node.querySelectorAll(selector));
    } catch (_) {
      return [];
    }
  }

  function cardOf(node) {
    try {
      return node.closest(CARD_SELECTOR);
    } catch (_) {
      return null;
    }
  }

  function attribute(node, name) {
    return node && typeof node.getAttribute === "function" ? node.getAttribute(name) : null;
  }

  function isExcludedCourseName(name) {
    return root.__afkCoursePreferences?.skipMentalHealth !== false &&
      typeof name === "string" && EXCLUDED_NAME.test(name);
  }

  function excludedTitle(node) {
    const names = [attribute(node, "data-course-name"), attribute(node, "data-course-title")]
      .filter(value => typeof value === "string" && value.trim());
    if (names.length) return names.some(isExcludedCourseName);
    return [
      node.textContent, attribute(node, "title")
    ].some(isExcludedCourseName);
  }

  function idsFromUrl(href, base) {
    try {
      const url = new URL(href, base);
      if (!["http:", "https:", "file:"].includes(url.protocol)) return [];
      const values = [];
      const read = params => {
        for (const [key, value] of params) {
          if (key.replace(/[-_]/g, "").toLowerCase() === "courseid") values.push(value);
        }
      };
      read(url.searchParams);
      const hash = url.hash.slice(1);
      read(new URLSearchParams(hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : hash));
      return uniqueIds(values);
    } catch (_) {
      return [];
    }
  }

  function nodeIds(node) {
    return uniqueIds([attribute(node, "data-courseid"), attribute(node, "data-course-id")]);
  }

  function contexts() {
    const result = [];
    const seen = new Set();
    let frame = root.window || root;
    for (let depth = 0; frame && depth < 32 && !seen.has(frame); depth += 1) {
      seen.add(frame);
      try {
        const doc = frame.document;
        if (doc) result.push({ doc, href: frame.location.href });
      } catch (_) {
        // Access to a cross-origin document is denied; inspect accessible ancestors only.
      }
      try {
        frame = frame.parent;
      } catch (_) {
        break;
      }
    }
    return result;
  }

  function pageIds(context) {
    const ids = idsFromUrl(context.href, context.doc.baseURI);
    for (const node of query(context.doc, ID_SELECTOR)) {
      if (!cardOf(node)) ids.push(...nodeIds(node));
    }
    return uniqueIds(ids);
  }

  function pageExcluded(doc) {
    return isExcludedCourseName(doc.title) ||
      query(doc, TITLE_SELECTOR).some(node => !cardOf(node) && excludedTitle(node));
  }

  function excludedCourseCards(doc = root.document) {
    const cards = new Map();
    for (const title of query(doc, TITLE_SELECTOR)) {
      const card = cardOf(title);
      if (!card || !excludedTitle(title) || cards.has(card)) continue;
      const ids = [];
      for (const node of [card, ...query(card, `a[href],${ID_SELECTOR}`)]) {
        if (cardOf(node) !== card) continue;
        ids.push(...nodeIds(node));
        const href = attribute(node, "href");
        if (href) ids.push(...idsFromUrl(href, doc.baseURI));
      }
      cards.set(card, { element: card, courseIds: uniqueIds(ids) });
    }
    return [...cards.values()];
  }

  function isExcludedCourseCard(card) {
    if (!card) return false;
    const titles = query(card, TITLE_SELECTOR);
    if (typeof card.matches === "function" && card.matches(TITLE_SELECTOR)) titles.unshift(card);
    return titles.some(title => cardOf(title) === card && excludedTitle(title));
  }

  function refreshKnownIds() {
    knownIds = boundedIds([...storedIds, ...learnedIds]);
  }

  function storageCall(method, value, done) {
    let finished = false;
    const finish = (result, ok) => {
      if (finished) return;
      finished = true;
      done(result, ok);
    };
    if (!storage || !storage.local || typeof storage.local[method] !== "function") {
      finish(undefined, false);
      return;
    }
    try {
      const promise = storage.local[method](value, result => {
        const error = root.chrome.runtime && root.chrome.runtime.lastError;
        finish(result, !error);
      });
      if (promise && typeof promise.then === "function") {
        promise.then(result => finish(result, true), () => finish(undefined, false));
      }
    } catch (_) {
      finish(undefined, false);
    }
  }

  function persistLearnedIds() {
    if (writing) {
      writeAgain = true;
      return;
    }
    writing = true;
    const finish = () => {
      writing = false;
      if (writeAgain) {
        writeAgain = false;
        persistLearnedIds();
      }
    };
    const revision = storageRevision;
    storageCall("get", STORAGE_KEY, (record, ok) => {
      if (!ok) {
        finish();
        return;
      }
      if (revision !== storageRevision) {
        // Navigation can remove a legacy face ID while this read is pending.
        // Merge learned subjects into the current value, never its stale copy.
        writeAgain = true;
        finish();
        return;
      }
      const previous = record && record[STORAGE_KEY];
      const ids = boundedIds([...(Array.isArray(previous) ? previous : []), ...learnedIds]);
      if (sameIds(previous, ids)) {
        finish();
        return;
      }
      storageCall("set", { [STORAGE_KEY]: ids }, finish);
    });
  }

  function learn(values) {
    const next = boundedIds([...learnedIds, ...values]);
    if (sameIds(learnedIds, next)) return;
    learnedIds = next;
    refreshKnownIds();
    persistLearnedIds();
  }

  function scheduleEvaluation() {
    if (debounceTimer !== null) root.clearTimeout(debounceTimer);
    debounceTimer = root.setTimeout(() => {
      debounceTimer = null;
      evaluate();
    }, 500);
  }

  function watch(current) {
    const documents = new Set(current.map(context => context.doc));
    for (const [doc, observer] of watched) {
      if (documents.has(doc)) continue;
      if (observer) observer.disconnect();
      if (doc.removeEventListener) doc.removeEventListener("play", evaluate, true);
      watched.delete(doc);
    }
    for (const doc of documents) {
      if (watched.has(doc)) continue;
      let observer = null;
      if (typeof root.MutationObserver === "function") {
        try {
          observer = new root.MutationObserver(scheduleEvaluation);
          observer.observe(doc.documentElement || doc, {
            childList: true, subtree: true, characterData: true, attributes: true,
            attributeFilter: ["class", "id", "title", "href", "data-courseid",
              "data-course-id", "data-course-name", "data-course-title", "data-course-card"]
          });
        } catch (_) {
          observer = null;
        }
      }
      if (doc.addEventListener) doc.addEventListener("play", evaluate, true);
      watched.set(doc, observer);
    }
  }

  function evaluate() {
    const current = contexts();
    const ids = uniqueIds(current.flatMap(pageIds));
    const explicitExcluded = current.some(context => pageExcluded(context.doc));
    const identifiedIds = [];
    for (const context of current) {
      if (pageExcluded(context.doc)) identifiedIds.push(...pageIds(context));
      for (const card of excludedCourseCards(context.doc)) identifiedIds.push(...card.courseIds);
    }
    learn(identifiedIds);
    const excluded = explicitExcluded || ids.some(id => knownIds.includes(id));
    root.__afkCourseExcluded = excluded;
    watch(current);
    if (excluded) {
      for (const context of current) {
        for (const media of query(context.doc, "video,audio")) {
          try {
            if (typeof media.pause === "function") media.pause();
          } catch (_) {
            // A detached media element must not prevent other media from pausing.
          }
        }
      }
    }
    const signature = JSON.stringify([excluded, ids, knownIds]);
    if (signature !== lastEvent) {
      lastEvent = signature;
      if (root.document && root.document.dispatchEvent && typeof root.CustomEvent === "function") {
        root.document.dispatchEvent(new root.CustomEvent("afk-course-exclusion", {
          bubbles: true,
          detail: { excluded, courseIds: ids, excludedCourseIds: knownIds.slice() }
        }));
      }
    }
    return excluded;
  }

  root.__afkCourseExcluded = false;
  root.__afkCoursePolicy = Object.freeze({
    isExcluded: evaluate,
    courseIds: () => uniqueIds(contexts().flatMap(pageIds)),
    isExcludedCourseName,
    isExcludedCourseCard,
    excludedCourseCards,
    excludedCourseIds: () => knownIds.slice(),
    courseIdsFromUrl: idsFromUrl,
    storageKey: STORAGE_KEY,
    maxExcludedCourseIds: MAX_IDS
  });

  if (storage && storage.onChanged && typeof storage.onChanged.addListener === "function") {
    storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) return;
      storageRevision += 1;
      const raw = changes[STORAGE_KEY].newValue;
      storedIds = boundedIds(Array.isArray(raw) ? raw : []);
      refreshKnownIds();
      evaluate();
      if (!sameIds(raw, knownIds)) persistLearnedIds();
    });
  }
  if (root.addEventListener) {
    root.addEventListener("popstate", scheduleEvaluation);
    root.addEventListener("hashchange", scheduleEvaluation);
  }
  evaluate();
  const revision = storageRevision;
  storageCall("get", STORAGE_KEY, (record, ok) => {
    if (!ok || revision !== storageRevision) return;
    const raw = record && record[STORAGE_KEY];
    storedIds = boundedIds(Array.isArray(raw) ? raw : []);
    refreshKnownIds();
    evaluate();
    if (raw !== undefined && !sameIds(raw, knownIds)) persistLearnedIds();
  });
})();
