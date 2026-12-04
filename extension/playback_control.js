"use strict";

(() => {
  const KEY = "afk-playback-stops-v1";
  const RELOAD_KEY = "afk-playback-media-reloads-v1";
  const SCAN_KEY = "afk-playback-scans-v1:";
  const MAX_SCAN_LENGTH = 262144;
  const MAX_SCAN_NODES = 1024;
  const MAX_SCAN_CARDS = 256;
  const REASONS = new Set(["userStopped", "loginRiskControl", "faceCaptureCourse"]);

  // A scan is evidence only after every card was inspected. Persist just this
  // proof and its bounded revision budget, never navigation or media state.
  function scanEntries(value) {
    if (!Array.isArray(value) || value.length > MAX_SCAN_NODES) return null;
    const ids = new Set();
    const entries = [];
    for (const item of value) {
      if (!item || typeof item !== "object" ||
          typeof item.nodeId !== "string" || !/^\d{1,30}$/.test(item.nodeId) ||
          ids.has(item.nodeId) ||
          !(item.count === null || (Number.isSafeInteger(item.count) &&
            item.count >= 0 && item.count <= 1000000)) ||
          typeof item.unfinished !== "boolean" || (item.count > 0 && !item.unfinished) ||
          typeof item.sawUnfinished !== "boolean" ||
          !Number.isInteger(item.checks) || item.checks < 1 || item.checks > 2 ||
          !Number.isInteger(item.total) || item.total < 1 || item.total > MAX_SCAN_CARDS ||
          !Array.isArray(item.visited) || item.visited.length !== item.total) return null;
      const visited = new Set(item.visited);
      if (visited.size !== item.total ||
          item.visited.some(card => !Number.isInteger(card) || card < 1 || card > item.total)) return null;
      ids.add(item.nodeId);
      entries.push({
        nodeId: item.nodeId, count: item.count, unfinished: item.unfinished,
        total: item.total, visited: item.visited.slice(),
        sawUnfinished: item.sawUnfinished, checks: item.checks
      });
    }
    return entries;
  }

  function scopeOf(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" ||
          !/(?:^|\.)chaoxing\.com$|^mooc1\.xuexitong\.com$/.test(url.hostname)) return null;
      const fields = new Map([...url.searchParams].map(([name, item]) => [name.toLowerCase(), item]));
      const course = fields.get("courseid");
      const classroom = fields.get("clazzid") || fields.get("classid");
      if (!/^\d{1,30}$/.test(course || "") || !/^\d{1,30}$/.test(classroom || "")) return null;
      return `${url.hostname}/${course}/${classroom}`;
    } catch { return null; }
  }

  function create({ storage, getUrl } = {}) {
    const local = new Map();

    function stored() {
      try {
        const value = JSON.parse(storage?.getItem(KEY) || "{}");
        if (value && typeof value === "object" && !Array.isArray(value)) return value;
      } catch {}
      return {};
    }

    function scope() {
      try { return scopeOf(getUrl?.()); } catch { return null; }
    }

    function reason() {
      const current = scope();
      if (!current) return null;
      // In-memory writes remain authoritative if storage becomes unavailable.
      if (local.has(current)) return local.get(current);
      const value = stored()[current];
      return REASONS.has(value) ? value : null;
    }

    function setReason(value) {
      const current = scope();
      if (!current || (value !== null && !REASONS.has(value))) return;
      local.set(current, value);
      const next = Object.create(null);
      for (const [key, reason] of Object.entries(stored())) {
        if (key !== current && REASONS.has(reason) &&
            /^[\w.-]+\/\d{1,30}\/\d{1,30}$/.test(key)) next[key] = reason;
      }
      if (value !== null) next[current] = value;
      try { storage?.setItem(KEY, JSON.stringify(next)); } catch {}
    }

    function reserveMediaReload(confirmedChapterId) {
      const current = scope();
      let chapter;
      try {
        const fields = new Map([...new URL(getUrl?.()).searchParams]
          .map(([name, item]) => [name.toLowerCase(), item]));
        chapter = confirmedChapterId || fields.get("chapterid") || fields.get("knowledgeid");
      } catch { return false; }
      if (!current || !/^\d{1,30}$/.test(chapter || "") || !storage) return false;
      // Reserve before reloading, and require a successful read-back. An
      // unavailable store must never turn a refresh into an unbounded loop.
      try {
        let ledger = JSON.parse(storage.getItem(RELOAD_KEY) || "{}");
        if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) ledger = {};
        const key = `${current}/${chapter}`;
        if (ledger[key] === 1) return false;
        const next = Object.create(null);
        for (const [name, count] of Object.entries(ledger)) {
          if (count === 1 && /^[\w.-]+(?:\/\d{1,30}){3}$/.test(name)) next[name] = 1;
        }
        next[key] = 1;
        storage.setItem(RELOAD_KEY, JSON.stringify(next));
        return JSON.parse(storage.getItem(RELOAD_KEY) || "{}")[key] === 1;
      } catch { return false; }
    }

    function loadScans() {
      const current = scope();
      if (!current) return [];
      try {
        const raw = storage?.getItem(SCAN_KEY + current);
        if (typeof raw !== "string" || raw.length > MAX_SCAN_LENGTH) return [];
        const record = JSON.parse(raw);
        return record?.version === 1 ? scanEntries(record.nodes) || [] : [];
      } catch { return []; }
    }

    function saveScans(value) {
      const current = scope();
      if (!current || !storage) return false;
      const nodes = scanEntries(value);
      if (!nodes) return false;
      const raw = JSON.stringify({ version: 1, nodes });
      if (raw.length > MAX_SCAN_LENGTH) return false;
      try {
        storage.setItem(SCAN_KEY + current, raw);
        return storage.getItem(SCAN_KEY + current) === raw;
      } catch { return false; }
    }

    return Object.freeze({
      scope,
      reason,
      stop: value => setReason(value),
      resume: () => setReason(null),
      reserveMediaReload,
      loadScans,
      saveScans
    });
  }

  globalThis.__afkPlaybackControl = Object.freeze({ create, scopeOf });
})();
