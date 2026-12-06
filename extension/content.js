(() => {
  "use strict";
  if (globalThis.__afkCourseAssistantStarted) return;
  globalThis.__afkCourseAssistantStarted = true;

  const QUESTION = ".TiMu,.questionLi";
  const TITLE = ".Zy_TItle,.mark_name";
  const ROOT = "form,#workForm,#workContent,.workMain,.work-main,.work-ans,.work-content,.homework-content,[data-homework]";
  const OTHER_QUESTION = ".question,.question-item,.questionItem,[data-question-id],[data-questionid]";
  const HEADING = "h1,h2,h3,.workTitle,.work-title,.chapter-title,.ZyTop,.mark_title,.exam-title,.examTitle";
  const EXAM = /exam|kaoshi|考试/i;
  const CHAPTER = /章节作业|章节练习|本章作业|章节测试|章末习题|章末测试|单元测试/;
  const SOLVE_TIMEOUT_MS = 650000;
  const SUBMISSION_TIMEOUT_MS = 30000;
  const PENDING_STATES = new Set(["连接中", "处理中"]);
  const SUBMISSION_RESULT = ".testTit_status,.mark,.submission-result,#submission-result,[data-submission-result]";
  const EXPLICIT_SUBMISSION_SUCCESS = /提交成功|成功提交|已提交|提交完成|作业已完成|submission successful|successfully submitted|submitted successfully/i;
  const SUBMISSION_SUCCESS = /提交成功|成功提交|已提交|提交完成|作业已完成|submission successful|successfully submitted|submitted successfully|^(?:已完成|已交|待批阅|等待批阅|已批阅|submitted[.!]?|completed[.!]?)$/i;
  const SUBMISSION_FAILURE = /未(?:能)?(?:成功)?提交|未完成|尚未完成|待提交|未成功|失败|待确认|确认提交|not(?:\s+\w+){0,3}\s+submitted|not completed|incomplete|unsuccessful|failed/i;
  const TYPE_NAMES = {
    "单选题": "single", "单项选择题": "single",
    "多选题": "multiple", "多项选择题": "multiple", "判断题": "true_false"
  };
  const LEADING_TYPE = /^(?:\d+\s*[.、]\s*)?(?:[（(【\[]\s*(单项选择题|多项选择题|单选题|多选题|判断题)\s*(?:[，,:：]\s*\d+(?:\.\d+)?\s*分)?\s*[）)】\]]|(单项选择题|多项选择题|单选题|多选题|判断题)\s*[:：])/;
  const EXACT_TYPE = /^[（(【\[]?\s*(单项选择题|多项选择题|单选题|多选题|判断题)\s*(?:[，,:：]\s*\d+(?:\.\d+)?\s*分)?\s*[）)】\]]?\s*$/;
  const LEADING_DECLARATION = /^(?:\d+\s*[.、]\s*)?(?:[（(【\[]\s*[^\s（）()【】\[\]，,:：]+题(?:型)?\s*(?:[，,:：][^）)】\]]*)?[）)】\]]|[^\s（）()【】\[\]，,:：]+题(?:型)?\s*[:：])/;
  const IMAGE = "img,picture,svg,canvas,video,object,embed,iframe";
  const HIDDEN_METADATA = new Set([
    "courseid", "classid", "knowledgeid", "chapterid", "workid", "workanswerid",
    "jobid", "cpi", "ut", "uid", "puid", "version", "enc", "csrf", "csrf_token"
  ]);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let scope, busy = false, queued, completedRevision = "", reviewedRevision = "", stopped = false;
  let summary = { state: "等待章节作业", approved: 0, scriptApproved: 0, aiApproved: 0,
    randomSelected: 0, hold: 0, total: 0, submissionDeadline: 0 };
  let panelText, bridgeState = "连接中", lastHealthCheck = 0, pendingReleaseTimer;
  let retryInputCleanup;
  let randomInputCleanup;
  let selectingVideoChoice = false;
  const frameStates = new Map();
  const submitted = new Set();
  const attemptedPages = new Set();
  const videoQuizAttempts = new WeakMap();
  const videoQuizRandomAttempts = new WeakMap();
  const manualVideoQuizzes = new WeakMap();
  const lectureRequests = new WeakMap();

  function visible(element) {
    if (!element?.isConnected || !element.getClientRects().length) return false;
    for (let node = element; node instanceof Element; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || style.display === "none" || style.visibility !== "visible" ||
          style.opacity === "0" || node.getAttribute("aria-hidden") === "true") return false;
    }
    return true;
  }

  function text(element) {
    return visible(element) ? (element.innerText || "").replace(/\s+/g, " ").trim() : "";
  }

  function route(value) {
    try {
      const url = new URL(value);
      let decoded = url.pathname + url.search + url.hash;
      for (let i = 0; i < 2; i += 1) {
        try { decoded = decodeURIComponent(decoded); } catch { break; }
      }
      return { url, decoded };
    } catch { return null; }
  }

  function examContext() {
    let frame = window;
    while (frame) {
      try {
        if (EXAM.test(route(frame.location.href)?.decoded || "") ||
            EXAM.test(frame.document.title) ||
            [...frame.document.querySelectorAll(`${HEADING},${ROOT}`)].some(node => EXAM.test(text(node))) ||
            frame.document.querySelector("[data-exam-id],[data-examid],.exam-container")) {
          return true;
        }
        if (frame === frame.parent) break;
        frame = frame.parent;
      } catch {
        // Only the background's browser-supplied frame chain can certify inaccessible parents.
        return scope?.parentChapterCertified !== true;
      }
    }
    return false;
  }

  function chapterDocument() {
    const current = route(location.href);
    if (!current || examContext() ||
        !/(?:^|\/)(?:work|homework)(?:\/|$)/i.test(current.url.pathname)) return false;
    const chapterId = [...current.url.searchParams].some(([key, value]) =>
      /^(?:knowledgeid|chapterid)$/i.test(key) && /^[a-zA-Z0-9_-]+$/.test(value));
    return chapterId || CHAPTER.test(document.title) ||
      [...document.querySelectorAll(HEADING)].some(node => CHAPTER.test(text(node)));
  }

  function truncated(element) {
    return [element, ...element.querySelectorAll("*")].some(node => {
      if (!visible(node)) return false;
      const style = getComputedStyle(node);
      return (style.textOverflow === "ellipsis" && node.scrollWidth > node.clientWidth + 1) ||
        (parseInt(style.webkitLineClamp, 10) > 0 && node.scrollHeight > node.clientHeight + 1) ||
        node.getAttribute("aria-expanded") === "false";
    }) || /(?:\.\.\.|…)\s*$/.test(text(element));
  }

  function imageQuestion(container) {
    return !!container.querySelector(IMAGE) ||
      [container, ...container.querySelectorAll("*")].some(node =>
        visible(node) && getComputedStyle(node).backgroundImage !== "none");
  }

  // Cipher fonts can remap ordinary Unicode as well as private-use glyphs.
  const PRIVATE_USE = /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;

  function obfuscatedText(value) {
    return typeof value === "string" && PRIVATE_USE.test(value);
  }

  function textEvidence(element) {
    return [element, ...element.querySelectorAll("*")].flatMap(node => {
      const value = [...node.childNodes].filter(child => child.nodeType === 3)
        .map(child => child.nodeValue || "").join("").replace(/\s+/g, " ").trim();
      if (!value || !visible(node) || !text(node)) return [];
      return [{ text: value, font: getComputedStyle(node).fontFamily || "" }];
    });
  }

  function obfuscatedFont(element) {
    return textEvidence(element).some(run => run.font.toLowerCase().includes("cxsecret"));
  }

  function lectureContext(root) {
    const nodes = [...root.querySelectorAll("[data-lecture-context],.lecture-context,.chapter-context")];
    if (root.previousElementSibling?.matches("[data-lecture-context],.lecture-context,.chapter-context")) {
      nodes.push(root.previousElementSibling);
    }
    return nodes.filter(node => !node.closest(QUESTION) && text(node));
  }

  // Only structure may stand in for a missing declaration, and only when the
  // control set is unambiguous. Mixed or undersized sets stay unread.
  function inferQuestionType(declared, radios, checkboxes) {
    if (declared !== undefined) return Object.values(TYPE_NAMES).includes(declared) ? declared : null;
    if (radios && checkboxes) return null;
    if (checkboxes >= 2) return "multiple";
    if (radios > 2) return "single";
    if (radios === 2) return "true_false";
    return null;
  }

  function inputIdentity(input) {
    return { id: input.id, name: input.name, value: input.value,
      valueAttribute: input.getAttribute("value"), type: input.type, form: input.getAttribute("form") };
  }

  function formIdentity(form) {
    return { id: form.id, action: form.action, method: form.method, target: form.target,
      controls: [...form.elements].map(node => ({
        tag: node.tagName, id: node.id, name: node.getAttribute("name"),
        type: node.type, value: node.value,
        overrides: ["formaction", "formmethod", "formtarget", "formenctype", "formnovalidate"]
          .map(attribute => node.getAttribute(attribute))
      })) };
  }

  function optionMapping(input, container) {
    if (input.disabled || input.closest("fieldset[disabled]")) return null;
    const explicitValue = input.getAttribute("value");
    if (typeof explicitValue !== "string" || !explicitValue.trim() ||
        /^on$/i.test(explicitValue.trim()) || input.value !== explicitValue) return null;
    const id = input.id || explicitValue;
    if (!id.trim()) return null;
    if (input.id && [...document.querySelectorAll("[id]")].filter(node => node.id === input.id).length !== 1) {
      return null;
    }
    let labels = [...(input.labels || [])].filter(label => container.contains(label) && visible(label));
    if (!labels.length) {
      const row = input.closest("li,.answerOption,.answer-option,.option,.answer_p");
      if (row && container.contains(row)) labels = [row];
    }
    if (labels.length !== 1 || labels[0].querySelectorAll('input[type="radio"],input[type="checkbox"]').length > 1 ||
        truncated(labels[0])) return null;
    const optionText = text(labels[0]);
    if (!optionText || /^[A-Z][.、:：)）]?$/.test(optionText)) return null;
    if (obfuscatedText(optionText) || obfuscatedFont(labels[0])) return null;
    return { id, text: optionText, input, identity: inputIdentity(input) };
  }

  function extract(container, root) {
    if (!visible(container) || container.querySelector(QUESTION) || imageQuestion(container)) return null;
    const titles = [...container.querySelectorAll(TITLE)].filter(visible);
    if (titles.length !== 1 || truncated(titles[0])) return null;
    const heading = text(titles[0]);
    const typeNodes = [...container.querySelectorAll(".questionType,.question-type,.type_tit,.mark_type")];
    const titleType = heading.match(LEADING_TYPE);
    const declarations = typeNodes.map(text).filter(Boolean).map(value => value.match(EXACT_TYPE));
    if (declarations.some(match => !match) || (!titleType && LEADING_DECLARATION.test(heading))) return null;
    const labels = [titleType?.[1] || titleType?.[2],
      ...declarations.map(match => match[1])].filter(Boolean);
    const types = new Set(labels.map(label => TYPE_NAMES[label]));
    if (types.size > 1) return null;
    const declared = [...types][0];
    const stem = (titleType ? heading.slice(titleType[0].length) : heading)
      .replace(/^\s*\d+\s*[.、]\s*/, "").trim();
    if (stem.length < 2 || !/[\p{L}\p{N}]/u.test(stem) ||
        obfuscatedText(stem) || obfuscatedFont(titles[0])) return null;
    const inputs = [...container.querySelectorAll('input[type="radio"],input[type="checkbox"]')];
    if (inputs.length < 2 || inputs.length > 20) return null;
    const radios = inputs.filter(input => input.type === "radio").length;
    let type = inferQuestionType(declared, radios, inputs.length - radios);
    if (!type) return null;
    const guessed = !declared;
    // Validate inputs against inferred type before proceeding. This check must
    // happen after type inference succeeds to ensure type is not null.
    if (inputs.some(input => input.type !== (type === "multiple" ? "checkbox" : "radio") ||
          input.form !== container.closest("form"))) return null;
    const names = new Set(inputs.map(input => input.name));
    if (names.size !== 1 || !inputs[0].name) return null;
    if ([...root.querySelectorAll('input[type="radio"],input[type="checkbox"]')]
      .some(input => input.name === inputs[0].name && !container.contains(input))) return null;
    const mappings = inputs.map(input => optionMapping(input, container));
    if (mappings.some(mapping => !mapping) || new Set(mappings.map(mapping => mapping.id)).size !== mappings.length ||
        new Set(mappings.map(mapping => mapping.identity.value)).size !== mappings.length ||
        new Set(mappings.map(mapping => mapping.text)).size !== mappings.length) return null;
    if (type === "true_false") {
      const choices = mappings.map(mapping => mapping.text.replace(/^[A-Z][.、:：)）]?\s*/, "").trim());
      if (choices.length !== 2 || choices.filter(choice => /^(?:正确|对|是|√)$/.test(choice)).length !== 1 ||
          choices.filter(choice => /^(?:错误|错|否|×)$/.test(choice)).length !== 1) {
        // A declaration is authoritative; an inference may still be a plain
        // two-option single-choice question, which is just as safe to answer.
        if (!guessed) return null;
        type = "single";
        // Both judgement and single choice use radios; preserve that invariant.
        if (inputs.some(input => input.type !== "radio")) return null;
      }
    }
    const id = container.getAttribute("data-questionid") || container.getAttribute("data-question-id") ||
      container.id || inputs[0].name;
    if (!id.trim()) return null;
    const contextNodes = lectureContext(root);
    const context = contextNodes.map(text).join("\n");
    if (obfuscatedText(context) || contextNodes.some(obfuscatedFont)) return null;
    if (stem.length > 20000 || context.length > 50000) return null;
    const question = {
      id, type, stem, options: mappings.map(({ id: optionId, text: optionText }) =>
        ({ id: optionId, text: optionText })), complete: true, images: [], context
    };
    return { container, mappings, question,
      signature: JSON.stringify({ question, inputs: mappings.map(mapping => mapping.identity) }) };
  }

  function snapshot() {
    if (globalThis.__afkCoursePolicy?.isExcluded() === true) return null;
    if (globalThis.__afkVideoQuizAdapter?.matchesPage() === true) {
      if (globalThis.__afkQuestionPolicy?.videoQuiz === false) return null;
      if (!videoQuizContextAllowed()) return null;
      const quiz = globalThis.__afkVideoQuizAdapter.snapshot();
      if (!quiz) return null;
      return {
        ...quiz, adapterSnapshot: quiz,
        answerScope: scope.answerScope,
        parentPage: window.top.location.href, parentDocument: window.top.document,
        revision: JSON.stringify({ quiz: quiz.revision, scope: scope.answerScope,
          parentPage: window.top.location.href })
      };
    }
    if (globalThis.__afkQuestionPolicy?.chapterHomework === false) return null;
    if (!chapterDocument()) return null;
    const containers = [...document.querySelectorAll(QUESTION)];
    if (!containers.length) return null;
    const roots = [...document.querySelectorAll(ROOT)].filter(root =>
      visible(root) && containers.every(container => root.contains(container)));
    const selectedRoot = roots.find(candidate => !roots.some(other =>
      candidate !== other && candidate.contains(other)));
    if (!selectedRoot) return null;
    const root = selectedRoot.closest("form") || selectedRoot;
    const questions = containers.map(container => extract(container, root));
    const ids = questions.filter(Boolean).map(item => item.question.id);
    if (new Set(ids).size !== ids.length) return null;
    const revision = JSON.stringify({
      page: location.href,
      questions: questions.map((item, index) => item?.signature || JSON.stringify({
        id: containers[index].id, text: text(containers[index]),
        evidence: textEvidence(containers[index]),
        inputs: [...containers[index].querySelectorAll("input")].map(inputIdentity)
      })),
      context: lectureContext(root).map(node => ({ text: text(node), evidence: textEvidence(node) })),
      fields: [...root.querySelectorAll("input,textarea,select,[contenteditable='true']")]
        .map(node => node instanceof HTMLInputElement ? inputIdentity(node) :
          { tag: node.tagName, id: node.id, name: node.getAttribute("name") }),
      forms: [...new Set(containers.map(container => container.closest("form")).filter(Boolean))]
        .map(formIdentity),
      otherQuestions: [...document.querySelectorAll(OTHER_QUESTION)]
        .filter(node => !containers.includes(node)).map(node => ({ id: node.id, text: text(node) }))
    });
    return { root, containers, questions, revision, page: location.href, cancelled: false };
  }

  function videoQuizContextAllowed() {
    if (scope?.parentChapterCertified !== true || window === window.top || examContext()) return false;
    try {
      const top = window.top;
      if (top.location.origin !== location.origin ||
          top.__afkCoursePolicy?.isExcluded() === true) return false;
      // The live driver retains stops even when sessionStorage cannot write,
      // and observes risk/face prompts throughout the actual frame tree.
      if (top.__afkPlaybackRuntime?.quizAllowed?.() !== true ||
          top.__afkPlaybackRuntime?.faceRequired?.() === true ||
          top.__afkCourseNavigation?.faceRequired?.(top.document) === true) return false;
      return ![document, top.document].some(doc =>
        [...doc.querySelectorAll("div,p,span,[role='dialog']")].some(node => {
          const value = text(node);
          return value.length <= 160 &&
            /多端登录|异常学习|其它设备|账号.*下?线|账号在其他设备登录|帐号在其他设备登录|异地登录|登录已失效|请重新登录/.test(value);
        }));
    } catch { return false; }
  }

  function videoQuizRecord(records, original, remember = false) {
    if (original.kind !== "videoQuiz") return false;
    const owner = original.adapterSnapshot?.media || original.root;
    const key = JSON.stringify({ scope: scope?.answerScope,
      questions: original.questions.map(item => item?.question || null) });
    let keys = records.get(owner);
    if (remember) {
      if (!keys) records.set(owner, keys = new Set());
      keys.add(key);
    }
    return keys?.has(key) === true;
  }

  function currentPage(original) {
    if (stopped || original.cancelled || location.href !== original.page) return null;
    if (original.kind === "videoQuiz" && (!videoQuizContextAllowed() ||
        window.top.location.href !== original.parentPage ||
        window.top.document !== original.parentDocument)) return null;
    const current = snapshot();
    return current && current.root === original.root && current.revision === original.revision &&
      current.containers.every((container, index) => container === original.containers[index]) &&
      current.questions.every((item, index) => original.questions[index] ?
        item && item.mappings.every((mapping, option) =>
          mapping.input === original.questions[index].mappings[option].input) : !item) ? current : null;
  }

  function currentQuestion(original, question) {
    const current = currentPage(original);
    const item = current?.questions.find(candidate => candidate?.container === question.container);
    return item && item.signature === question.signature &&
      item.mappings.every((mapping, index) => mapping.input === question.mappings[index].input) ? item : null;
  }

  function validAnswer(question, answer) {
    return Array.isArray(answer) && answer.length > 0 && new Set(answer).size === answer.length &&
      (question.question.type === "multiple" || answer.length === 1) &&
      answer.every(id => typeof id === "string" && question.mappings.some(mapping => mapping.id === id));
  }

  function retryableVideoChoice(question) {
    const type = question?.question?.type;
    return type === "single" ||
      (type === "true_false" && question.mappings?.length === 2);
  }

  function randomVideoSingleChoice(original, question, used = new Set()) {
    if (original.kind !== "videoQuiz" || !retryableVideoChoice(question) ||
        globalThis.__afkQuestionPolicy?.videoQuizRandomSingleChoice !== true) return null;
    const current = currentQuestion(original, question);
    if (!current || current.mappings.length < 2 || current.mappings.length > 20) return null;
    if (!used.size) {
      const checked = current.mappings.filter(mapping => mapping.input.checked);
      if (checked.length) return checked.length === 1 ? checked[0].id : null;
    }
    const candidates = current.mappings.filter(mapping => !used.has(mapping.id));
    if (!candidates.length) return null;
    const sample = Math.random();
    if (!Number.isFinite(sample) || sample < 0 || sample >= 1) return null;
    return candidates[Math.floor(sample * candidates.length)]?.id || null;
  }

  function randomOnlyVideoQuiz(original) {
    return original.kind === "videoQuiz" &&
      globalThis.__afkQuestionPolicy?.videoQuizRandomSingleChoice === true &&
      original.questions.length === 1 && original.containers.length === 1 &&
      original.questions.every(retryableVideoChoice);
  }

  function refreshVideoQuizOriginal(original, quiz = globalThis.__afkVideoQuizAdapter?.snapshot?.()) {
    if (stopped || original.cancelled || location.href !== original.page ||
        !videoQuizContextAllowed() || globalThis.__afkCoursePolicy?.isExcluded() === true ||
        scope.answerScope !== original.answerScope ||
        window.top.location.href !== original.parentPage ||
        window.top.document !== original.parentDocument ||
        !quiz || quiz.root !== original.root || quiz.media !== original.media ||
        quiz.questions.length !== 1 || quiz.containers.length !== original.containers.length ||
        !retryableVideoChoice(quiz.questions[0]) ||
        quiz.containers.some((container, index) => container !== original.containers[index]) ||
        quiz.questions.some((question, index) =>
          question.signature !== original.questions[index]?.signature ||
          question.mappings.length !== original.questions[index].mappings.length ||
          question.mappings.some((mapping, option) =>
            mapping.input !== original.questions[index].mappings[option].input))) return null;
    original.adapterSnapshot = quiz;
    original.containers = quiz.containers;
    original.questions = quiz.questions;
    original.revision = JSON.stringify({
      quiz: quiz.revision, scope: scope.answerScope,
      parentPage: window.top.location.href
    });
    return original;
  }

  function fillRandomVideoChoice(original, question, optionId) {
    const current = currentQuestion(original, question);
    if (!current || !validAnswer(current, [optionId])) return null;
    const selected = current.mappings.find(mapping => mapping.id === optionId);
    if (!selected) return null;
    if (!selected.input.checked) {
      // Native activation can emit trusted input/change events during our own click.
      selectingVideoChoice = true;
      try { selected.input.click(); }
      finally { selectingVideoChoice = false; }
    }
    if (!currentPage(original)) {
      const quiz = globalThis.__afkVideoQuizAdapter?.refreshSelection?.(
        original.adapterSnapshot, [optionId]
      );
      const refreshed = quiz && refreshVideoQuizOriginal(original, quiz);
      if (!refreshed || refreshed.questions.length !== 1 ||
          refreshed.questions[0]?.signature !== question.signature ||
          !refreshed.questions[0].mappings.every((mapping, index) =>
            mapping.input === question.mappings[index].input &&
            mapping.input.checked === (mapping.id === optionId))) return null;
      return refreshed;
    }
    if (!current.mappings.every(mapping => mapping.input.checked === (mapping.id === optionId))) {
      return null;
    }
    return original;
  }

  function randomVideoAttemptRecord(original, question, create = false) {
    const owner = original.adapterSnapshot?.media || original.root;
    const key = JSON.stringify({ scope: scope?.answerScope, question: question.question });
    let byQuestion = videoQuizRandomAttempts.get(owner);
    if (!byQuestion && create) videoQuizRandomAttempts.set(owner, byQuestion = new Map());
    let record = byQuestion?.get(key);
    if (!record && create) byQuestion.set(key, record = {
      used: new Set(), parentPage: original.parentPage, parentDocument: original.parentDocument
    });
    return record;
  }

  function randomVideoAttemptSet(original, question, create = false) {
    return randomVideoAttemptRecord(original, question, create)?.used || new Set();
  }

  function randomRetryState(original) {
    if (!randomOnlyVideoQuiz(original)) return { history: false, allowed: false };
    const question = original.questions[0];
    const record = randomVideoAttemptRecord(original, question);
    if (!record?.used.size) return { history: false, allowed: false };
    const used = record.used;
    const remaining = question.mappings.some(mapping => !used.has(mapping.id));
    const failed = globalThis.__afkVideoQuizAdapter?.submissionFailed?.(
      original.adapterSnapshot
    ) === true;
    return { history: true, allowed: failed && remaining &&
      record.parentPage === original.parentPage &&
      record.parentDocument === original.parentDocument, exhausted: !remaining };
  }

  async function submitRandomVideoQuiz(original, approvals, retrying = false) {
    let current = original;
    let retries = 0;
    const adapter = globalThis.__afkVideoQuizAdapter;
    let button = retrying ? adapter?.retryButton?.(current.adapterSnapshot) :
      adapter?.submissionButton?.(current.adapterSnapshot);
    if (!button) return { ok: false, retries, reason: "initial_submit_unavailable" };
    while (true) {
      const adapter = globalThis.__afkVideoQuizAdapter;
      if (!button || (submitted.has(current.revision) && !retrying && retries === 0)) {
        return { ok: false, retries,
          reason: button ? "duplicate_attempt" :
            adapter?.retryFailure?.(current.adapterSnapshot) || "retry_button_unavailable" };
      }
      if (!currentPage(current)) return { ok: false, retries, reason: "submit_page_not_current" };
      const deadline = Date.now() + SUBMISSION_TIMEOUT_MS;
      const approved = approvals.get(current.questions[0].container);
      if (!approved || !validAnswer(current.questions[0], approved.answer) ||
          !current.questions[0].mappings.every(mapping =>
            mapping.input.checked === approved.answer.includes(mapping.id))) {
        return { ok: false, retries, reason: "submit_choice_not_current" };
      }
      randomVideoAttemptSet(current, current.questions[0], true).add(approved.answer[0]);
      submitted.add(current.revision);
      button.click();
      const outcome = await waitForSubmission(current, null, deadline);
      if (outcome === true) {
        videoQuizRecord(videoQuizAttempts, current, true);
        return { ok: true, retries, revision: current.revision };
      }
      if (outcome !== "retry") return { ok: false, retries, reason: "failure_not_confirmed" };
      const refreshed = refreshVideoQuizOriginal(current);
      if (!refreshed) return { ok: false, retries, reason: "question_changed_after_feedback" };
      const question = refreshed.questions[0];
      if (!globalThis.__afkVideoQuizAdapter?.retryButton?.(refreshed.adapterSnapshot)) {
        return { ok: false, retries, reason: "feedback_or_question_not_stable" };
      }
      const used = randomVideoAttemptSet(refreshed, question, true);
      const option = randomVideoSingleChoice(refreshed, question, used);
      if (!option) {
        return { ok: false, retries, reason: "no_unused_choices",
          usedCount: used.size, optionCount: question.mappings.length };
      }
      if (!currentPage(refreshed)) {
        return { ok: false, retries, reason: "retry_page_not_current" };
      }
      if (!currentQuestion(refreshed, question)) {
        return { ok: false, retries, reason: "retry_question_not_current" };
      }
      if (!validAnswer(question, [option])) {
        return { ok: false, retries, reason: "retry_answer_invalid" };
      }
      const selected = fillRandomVideoChoice(refreshed, question, option);
      if (!selected) {
        return { ok: false, retries, reason: "retry_selection_fill_failed" };
      }
      if (!globalThis.__afkVideoQuizAdapter?.recordRandomChoice?.(
        selected.adapterSnapshot, option
      )) return { ok: false, retries, reason: "retry_choice_not_verified" };
      button = globalThis.__afkVideoQuizAdapter?.retryButton?.(
        selected.adapterSnapshot
      );
      if (!button) return { ok: false, retries, reason: "retry_submit_unavailable" };
      approvals.set(selected.questions[0].container, {
        signature: selected.questions[0].signature, answer: [option]
      });
      retries += 1;
      retrying = true;
      current = selected;
    }
  }

  function fill(original, question, answer) {
    const current = currentQuestion(original, question);
    if (!current || !validAnswer(current, answer)) return false;
    if (original.kind === "videoQuiz") {
      // The platform wires selection styling and quiz state to normal clicks.
      // Its radio values may be empty, so keep the reviewed mapping by DOM identity.
      const targets = current.question.type === "multiple" ? current.mappings :
        current.mappings.filter(mapping => answer.includes(mapping.id));
      for (const mapping of targets) {
        if (!currentQuestion(original, question)) return false;
        if (mapping.input.checked !== answer.includes(mapping.id)) mapping.input.click();
      }
      return !!currentQuestion(original, question) && current.mappings.every(mapping =>
        mapping.input.checked === answer.includes(mapping.id));
    }
    const setChecked = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked").set;
    const changed = [];
    for (const mapping of current.mappings) {
      const checked = answer.includes(mapping.id);
      if (mapping.input.checked !== checked) {
        setChecked.call(mapping.input, checked);
        changed.push(mapping.input);
      }
    }
    for (const input of changed) {
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return !!currentQuestion(original, question) &&
      current.mappings.every(mapping => mapping.input.checked === answer.includes(mapping.id));
  }

  function submissionButton(original, approvals) {
    const current = currentPage(original);
    if (!current || current.questions.some(item => !item) ||
        approvals.size !== current.containers.length) return null;
    if (original.kind === "videoQuiz") {
      for (const item of current.questions) {
        const approved = approvals.get(item.container);
        if (!approved || approved.signature !== item.signature ||
            !validAnswer(item, approved.answer) || !currentQuestion(original, item) ||
            item.mappings.some(mapping => mapping.input.checked !== approved.answer.includes(mapping.id))) {
          return null;
        }
      }
      return globalThis.__afkVideoQuizAdapter.submissionButton(original.adapterSnapshot);
    }
    const mapped = new Set();
    const form = current.questions[0].container.closest("form");
    if (!form || !current.root.contains(form) ||
        current.containers.some(container => container.closest("form") !== form)) return null;
    for (const item of current.questions) {
      const approved = approvals.get(item.container);
      if (!approved || approved.signature !== item.signature || !validAnswer(item, approved.answer) ||
          !currentQuestion(original, item) ||
          item.mappings.some(mapping => mapping.input.form !== form ||
            mapping.input.checked !== approved.answer.includes(mapping.id))) return null;
      item.mappings.forEach(mapping => mapped.add(mapping.input));
    }
    const controls = [...form.elements];
    if ([...mapped].some(input => !controls.includes(input)) ||
        controls.some(control => {
          if (mapped.has(control)) return false;
          if (control instanceof HTMLButtonElement || control.tagName === "FIELDSET" ||
              control.tagName === "OUTPUT") return false;
          if (!(control instanceof HTMLInputElement)) return true;
          if (["submit", "button", "reset"].includes(control.type)) return false;
          return control.type !== "hidden" || !HIDDEN_METADATA.has(control.name.toLowerCase());
        }) ||
        current.root.querySelector('[contenteditable="true"]') ||
        document.querySelector("iframe,frame") ||
        [...document.querySelectorAll(OTHER_QUESTION)]
          .some(node => !current.containers.includes(node))) return null;
    const action = route(form.action || location.href);
    if (!action || action.url.origin !== location.origin || EXAM.test(action.decoded) ||
        !/(?:^|\/)(?:work|homework)(?:\/|$)/i.test(action.url.pathname)) return null;
    const buttons = [...form.querySelectorAll('button,input[type="submit"],input[type="button"],a,[role="button"]')]
      .filter(button => visible(button) && /^(?:提交|提交作业)$/.test(
        button instanceof HTMLInputElement ? button.value.trim() : text(button)));
    if (buttons.length !== 1) return null;
    const button = buttons[0];
    if (!(button instanceof HTMLButtonElement || button instanceof HTMLInputElement) ||
        button.form !== form || button.type !== "submit" || button.disabled ||
        ["formaction", "formmethod", "formtarget", "formenctype", "formnovalidate"]
          .some(attribute => button.hasAttribute(attribute)) ||
        button.closest('fieldset[disabled],[role="dialog"],.modal,.dialog,.confirm,.layui-layer')) return null;
    return button;
  }

  function submissionResults(original) {
    return new Map([...document.querySelectorAll(SUBMISSION_RESULT)].filter(node => {
      if (node.closest(`${QUESTION},${OTHER_QUESTION}`)) return false;
      const form = node.closest("form");
      if (form && form !== original.root) return false;
      // Generic .mark widgets also report unrelated progress; require a homework-bound
      // status or explicit submission wording before accepting their result.
      return !node.matches(".mark") || original.root.contains(node) ||
        EXPLICIT_SUBMISSION_SUCCESS.test(text(node));
    }).map(node => [node, text(node)])
      .filter(([, value]) => value && value.length <= 160 &&
        SUBMISSION_SUCCESS.test(value) && !SUBMISSION_FAILURE.test(value)));
  }

  function postSubmitSuccessPage(original) {
    const current = route(location.href);
    if (!current || location.href === original.page || current.url.origin !== new URL(original.page).origin ||
        EXAM.test(current.decoded) ||
        !/(?:^|\/)(?:work|homework)\/(?:success|submitSuccess|submitted|finish|result)(?:[/.]|$)/i
          .test(current.url.pathname)) return false;
    return [document.title, ...[...document.querySelectorAll(HEADING)].map(text)]
      .some(value => value && value.length <= 160 &&
        SUBMISSION_SUCCESS.test(value) && !SUBMISSION_FAILURE.test(value));
  }

  async function waitForSubmission(original, previousResults, deadline) {
    while (!stopped && !original.cancelled && Date.now() <= deadline) {
      if (examContext()) return false;
      if (original.kind === "videoQuiz") {
        if (!videoQuizContextAllowed() || window.top.location.href !== original.parentPage ||
            window.top.document !== original.parentDocument) return false;
        if (globalThis.__afkVideoQuizAdapter.submissionSucceeded(original.adapterSnapshot)) return true;
        if (randomOnlyVideoQuiz(original) &&
            globalThis.__afkVideoQuizAdapter.submissionFailed?.(original.adapterSnapshot)) {
          return "retry";
        }
      } else {
        if ([...submissionResults(original)].some(([node, value]) => previousResults.get(node) !== value) ||
            postSubmitSuccessPage(original)) return true;
      }
      if (location.href !== original.page || Date.now() >= deadline) return false;
      await sleep(Math.min(500, deadline - Date.now()));
    }
    return false;
  }

  function rpc(type, fields = {}, timeout = 12000) {
    return new Promise(resolve => {
      let done = false;
      const transportFailure = ["lectureStart", "lecturePoll"].includes(type) ?
        { status: "hold", reason: "lecture_transport_unavailable", retryable: true } : { status: "hold" };
      const finish = result => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result || { status: "hold" });
      };
      const timer = setTimeout(() => finish(type === "health" ? { status: "unavailable" } : transportFailure), timeout);
      try {
        chrome.runtime.sendMessage({ type, ...fields }, response => {
          if (chrome.runtime.lastError) finish(transportFailure);
          else finish(response);
        });
      } catch { finish({ status: "hold" }); }
    });
  }

  async function solve(original, question) {
    let lecture;
    if (original.kind === "videoQuiz" && globalThis.__afkVideoContext) {
      lecture = await videoTextForQuestion(original, question);
      if (!currentQuestion(original, question)) return { status: "hold" };
      if (lecture?.status !== "ready") return { status: "hold", retryable: lecture?.retryable === true };
    }
    const deadline = Date.now() + SOLVE_TIMEOUT_MS;
    const data = lecture ? { ...question.question, lecture_id: lecture.lecture_id } : question.question;
    let result = await rpc("solve", { page: original.page, question: data,
      ...(lecture ? { mediaSource: original.media.currentSrc || original.media.src } : {}) });
    const jobId = result.job_id;
    while (result.status === "pending") {
      if (typeof jobId !== "string" || !currentQuestion(original, question)) return { status: "hold" };
      const remaining = deadline - Date.now();
      if (remaining <= 5000) return { status: "hold" };
      await sleep(5000);
      if (!currentQuestion(original, question) || Date.now() >= deadline) return { status: "hold" };
      result = await rpc("poll", { job_id: jobId }, Math.min(12000, deadline - Date.now()));
    }
    return Date.now() < deadline ? { ...result, retryable: false } : { status: "hold" };
  }

  async function startVideoText(media, purpose = "prefetch") {
    if (!scope?.parentChapterCertified || !scope.answerScope || !videoQuizContextAllowed()) return { status: "hold" };
    const description = globalThis.__afkVideoContext?.describe(media);
    if (!description) return { status: "hold" };
    const key = JSON.stringify({ scope: scope.answerScope, page: location.href, media: description });
    const prior = lectureRequests.get(media);
    if (prior?.key === key && prior.promise) {
      if (purpose === "question") prior.requestedPurpose = "question";
      const result = await prior.promise;
      if (lectureRequests.get(media) !== prior) return { status: "hold" };
      const currentKey = JSON.stringify({ scope: scope?.answerScope, page: location.href,
        media: globalThis.__afkVideoContext?.describe(media) });
      if (currentKey !== key || !videoQuizContextAllowed()) return { status: "hold" };
      // An in-flight speculative RPC must not swallow a foreground promotion.
      if (prior.requestedPurpose === "question" && prior.sentPurpose !== "question") {
        return startVideoText(media, "question");
      }
      return result;
    }
    const record = prior?.key === key ? prior : { key, requestedPurpose: purpose };
    if (purpose === "question") record.requestedPurpose = "question";
    record.sentPurpose = record.requestedPurpose;
    const promise = rpc("lectureStart", { page: location.href, media: description,
      purpose: record.sentPurpose }, 15000)
      .then(result => {
        if (lectureRequests.get(media) !== record) return { status: "hold" };
        record.result = result;
        return result;
      }).finally(() => { record.promise = null; });
    record.promise = promise;
    lectureRequests.set(media, record);
    return promise;
  }

  async function videoTextForQuestion(original, question) {
    const description = globalThis.__afkVideoContext.describe(original.media);
    if (!description) return { status: "hold" };
    const signature = JSON.stringify(description);
    const deadline = Date.now() + 45 * 60 * 1000;
    let result = await startVideoText(original.media, "question");
    while (result.status === "pending") {
      if (!currentQuestion(original, question) ||
          JSON.stringify(globalThis.__afkVideoContext.describe(original.media)) !== signature) return { status: "hold" };
      if (Date.now() >= deadline) return { status: "hold", retryable: true };
      publish({ state: "处理中", videoTextProgress: result.progress || 0 });
      await sleep(5000);
      if (!currentQuestion(original, question)) return { status: "hold" };
      result = await rpc("lecturePoll", { lecture_id: result.lecture_id }, 15000);
    }
    publish({ videoTextProgress: result.status === "ready" ? 100 : null });
    if (JSON.stringify(globalThis.__afkVideoContext.describe(original.media)) !== signature) return { status: "hold" };
    return { ...result, retryable: result.status === "hold" && result.retryable === true &&
      ["lecture_transport_unavailable", "lecture_owner_lost"].includes(result.reason) };
  }

  function playbackState() {
    const videos = [...document.querySelectorAll("video")];
    if (videos.some(video => !video.paused && !video.ended)) return "播放中";
    if (videos.some(video => !video.ended)) return "已暂停";
    return videos.length ? "媒体已结束" : "等待视频";
  }

  function render() {
    const now = Date.now();
    const states = [...frameStates].filter(([key, state]) =>
      scope && key.startsWith(`afk-course:${scope.tab}:`) && state &&
      Number.isFinite(state.updated) && state.updated <= now &&
      now - state.updated < 25000).map(([, state]) => state);
    const homework = states.filter(state => state.total > 0);
    if (window === window.top) {
      clearTimeout(pendingReleaseTimer);
      globalThis.__afkHomeworkPending = !stopped && homework.some(state =>
        state.quizBlocking === true || PENDING_STATES.has(state.state) || (state.state === "提交已触发，等待页面结果" &&
          Number.isFinite(state.submissionDeadline) && state.submissionDeadline > now &&
          state.submissionDeadline <= now + SUBMISSION_TIMEOUT_MS));
      globalThis.__afkVideoQuizPending = !stopped && homework.some(state =>
        state.kind === "videoQuiz" && (state.quizBlocking === true || PENDING_STATES.has(state.state) ||
          (state.state === "提交已触发，等待页面结果" &&
            Number.isFinite(state.submissionDeadline) && state.submissionDeadline > now &&
            state.submissionDeadline <= now + SUBMISSION_TIMEOUT_MS)));
      const deadlines = homework.filter(state => state.state === "提交已触发，等待页面结果" &&
        Number.isFinite(state.submissionDeadline) && state.submissionDeadline > now &&
        state.submissionDeadline <= now + SUBMISSION_TIMEOUT_MS).map(state => state.submissionDeadline);
      if (!stopped && deadlines.length) {
        pendingReleaseTimer = setTimeout(render, Math.min(...deadlines) - now);
      }
    }
    if (!panelText) return;
    const approved = homework.reduce((sum, state) => sum + state.approved, 0);
    const hold = homework.reduce((sum, state) => sum + state.hold, 0);
    const total = homework.reduce((sum, state) => sum + state.total, 0);
    const scriptApproved = homework.reduce((sum, state) => sum + (state.scriptApproved || 0), 0);
    const aiApproved = homework.reduce((sum, state) => sum + (state.aiApproved || 0), 0);
    const randomSelected = homework.reduce((sum, state) => sum + (state.randomSelected || 0), 0);
    const state = homework.find(item => item.state === "处理中")?.state ||
      homework.find(item => item.state === "待确认提交")?.state ||
      homework.find(item => item.hold > 0)?.state || homework[0]?.state || summary.state;
    const playback = states.some(item => item.playback === "播放中") ? "播放中" :
      states.find(item => item.playback === "已暂停")?.playback ||
      states.find(item => item.playback === "媒体已结束")?.playback || playbackState();
    const extraction = homework.find(item => Number.isFinite(item.videoTextProgress));
    const contextStatus = extraction ? `\n视频文字提取 ${Math.floor(extraction.videoTextProgress)}%` : "";
    panelText.textContent = `课程助手 · GPT 6.1 Sol / xhigh\n播放：${playback} · ${homework[0]?.bridge || bridgeState}\n${state}${contextStatus}\n题干和选项完全一致才跳过 AI\n已选 ${approved}/${total}（脚本 ${scriptApproved} / AI ${aiApproved} / 随堂随机 ${randomSelected}）· 保留 ${hold}`;
  }

  function publish(next = {}) {
    if (stopped) return;
    summary = { ...summary, ...next };
    const record = { ...summary, bridge: bridgeState, updated: Date.now(), playback: playbackState() };
    if (scope) {
      const key = `afk-course:${scope.tab}:${scope.frame}`;
      frameStates.set(key, record);
      try { chrome.storage.local.set({ [key]: record }, () => { void chrome.runtime.lastError; }); } catch { /* Extension reloaded. */ }
    }
    render();
  }

  async function health() {
    lastHealthCheck = Date.now();
    const result = await rpc("health", {}, 38000);
    if (!result.scope && scope) scope = { ...scope, parentChapterCertified: false };
    if (result.scope) {
      scope = result.scope;
      if (panelText) {
        try {
          const records = await chrome.storage.local.get(null);
          for (const [key, value] of Object.entries(records)) {
            if (key.startsWith(`afk-course:${scope.tab}:`) && value?.updated) frameStates.set(key, value);
          }
        } catch { /* Extension reloaded. */ }
      }
    }
    bridgeState = result.status === "ready" ? "就绪" :
      result.status === "login_required" ? "需要登录" : "桥接未连接";
    if (result.status === "ready" && globalThis.__afkVideoContext &&
        globalThis.__afkVideoQuizAdapter?.matchesPage() === true &&
        globalThis.__afkQuestionPolicy?.videoQuiz !== false && videoQuizContextAllowed()) {
      const media = [...document.querySelectorAll("video")].filter(visible);
      if (media.length === 1) void startVideoText(media[0]);
    }
    publish();
    return ["ready", "login_required"].includes(result.status);
  }

  function randomVideoScopePage() {
    return window !== window.top &&
      globalThis.__afkVideoQuizAdapter?.matchesPage() === true &&
      globalThis.__afkQuestionPolicy?.videoQuiz === true &&
      globalThis.__afkQuestionPolicy?.videoQuizRandomSingleChoice === true;
  }

  async function videoQuizScope() {
    lastHealthCheck = Date.now();
    const result = await rpc("videoQuizScope", {}, 5000);
    const next = result.scope;
    if (result.status !== "ready" || !next ||
        !Number.isInteger(next.tab) || next.tab < 0 ||
        !Number.isInteger(next.frame) || next.frame <= 0 ||
        next.parentChapterCertified !== true ||
        typeof next.answerScope !== "string" || !next.answerScope.trim() ||
        (scope && (next.tab !== scope.tab || next.frame !== scope.frame))) {
      if (scope) scope = { ...scope, parentChapterCertified: false };
      return false;
    }
    scope = next;
    return !stopped && randomVideoScopePage() &&
      globalThis.__afkCoursePolicy?.isExcluded() !== true && videoQuizContextAllowed();
  }

  function refreshPageAccess() {
    return randomVideoScopePage() ? videoQuizScope() : health();
  }

  async function run() {
    if (busy || stopped) return;
    const retryingVideoText = !!retryInputCleanup;
    retryInputCleanup?.();
    retryInputCleanup = null;
    if (globalThis.__afkCoursePolicy?.isExcluded() === true) {
      randomInputCleanup?.();
      randomInputCleanup = null;
      publish({ state: "当前课程已跳过", total: 0, approved: 0,
        scriptApproved: 0, aiApproved: 0, randomSelected: 0,
        hold: 0, submissionDeadline: 0 });
      return;
    }
    const original = snapshot();
    if (!original) {
      randomInputCleanup?.();
      randomInputCleanup = null;
      const waiting = globalThis.__afkQuestionPolicy?.chapterHomework === false ?
        chapterDocument() ? "章节作业已暂停" : "等待视频随堂题" : "等待章节作业";
      publish({ state: examContext() ? "此页面停用" : waiting, total: 0, kind: "chapter",
        approved: 0, scriptApproved: 0, aiApproved: 0, randomSelected: 0,
        hold: 0, quizBlocking: false,
        videoTextProgress: null });
      return;
    }
    if (original.kind === "videoQuiz") publish({ kind: "videoQuiz", quizBlocking: true,
      total: original.containers.length });
    if (videoQuizRecord(manualVideoQuizzes, original)) {
      randomInputCleanup?.();
      randomInputCleanup = null;
      publish({ kind: "videoQuiz", state: "已手动接管，保留当前选择",
        total: original.containers.length, hold: original.containers.length });
      return;
    }
    const randomOnly = randomOnlyVideoQuiz(original);
    const randomRetry = randomRetryState(original);
    if (randomRetry.history && !randomRetry.allowed) {
      publish({ kind: "videoQuiz",
        state: randomRetry.exhausted ? "No untried choices remain; waiting" :
          "Waiting to confirm in-class question feedback",
        total: original.containers.length, hold: original.containers.length });
      reviewedRevision = original.revision;
      return;
    }
    if (original.revision === completedRevision ||
        (!randomRetry.allowed && (original.revision === reviewedRevision ||
          submitted.has(original.revision) || videoQuizRecord(videoQuizAttempts, original))) ||
        (original.kind !== "videoQuiz" && attemptedPages.has(original.page))) return;
    const expired = [...document.querySelectorAll("span,p,em,strong,.deadline,.work-time")]
      .filter(node => !node.closest(QUESTION))
      .some(node => {
        const notice = text(node);
        return notice.length <= 200 && /已截止|超过截止时间|作答时间已结束/.test(notice);
      });
    if (expired) {
      reviewedRevision = original.revision;
      publish({
        state: "已截止，保留待检查", total: original.containers.length,
        approved: 0, scriptApproved: 0, aiApproved: 0, randomSelected: 0,
        hold: original.containers.length, submissionDeadline: 0,
      });
      return;
    }
    busy = true;
    randomInputCleanup?.();
    randomInputCleanup = null;
    const approvals = new Map();
    let retryVideoText = retryingVideoText;
    let retryAfterRandomFailure = false;
    const touched = event => {
      if (event.isTrusted && !selectingVideoChoice) {
        original.cancelled = true;
        videoQuizRecord(manualVideoQuizzes, original, true);
      }
    };
    original.root.addEventListener("input", touched, true);
    original.root.addEventListener("change", touched, true);
    try {
      publish({ state: "连接中", kind: original.kind || "chapter",
        total: original.containers.length, approved: 0,
        scriptApproved: 0, aiApproved: 0, randomSelected: 0,
        hold: 0, submissionDeadline: 0 });
      if (!await (randomOnly ? videoQuizScope() : health())) {
        publish({ state: randomOnly ? "随堂题作用域未确认" : bridgeState,
          hold: original.containers.length });
        return;
      }
      if (!currentPage(original)) {
        publish({ state: "页面已变化，等待检查", hold: original.containers.length });
        return;
      }
      retryVideoText = false;
      let held = 0;
      let scriptApproved = 0, aiApproved = 0;
      let randomSelected = randomOnly ?
        randomVideoAttemptSet(original, original.questions[0]).size : 0;
      publish({ state: "处理中" });
      for (const question of original.questions) {
        if (!currentPage(original)) break;
        if (!question) { held += 1; publish({ hold: held }); continue; }
        if (randomOnly) {
          if (randomRetry.allowed &&
              !globalThis.__afkVideoQuizAdapter?.retryButton?.(original.adapterSnapshot)) {
            held += 1;
            publish({ hold: held });
            continue;
          }
          const used = randomVideoAttemptSet(original, question, true);
          const option = randomVideoSingleChoice(original, question, used);
          if (option && fillRandomVideoChoice(original, question, option)) {
            if (!globalThis.__afkVideoQuizAdapter?.recordRandomChoice?.(
              original.adapterSnapshot, option
            )) {
              held += 1;
              continue;
            }
            approvals.set(question.container, { signature: question.signature, answer: [option] });
            randomSelected += 1;
          } else {
            held += 1;
          }
        } else {
          let result;
          try {
            result = await solve(original, question);
          } catch {
            result = { status: "hold" };
          }
          retryVideoText ||= result.retryable === true;
          if (result.status === "approve" && fill(original, question, result.answer)) {
            approvals.set(question.container, { signature: question.signature, answer: [...result.answer] });
            if (result.source === "script") scriptApproved += 1;
            else if (result.source === "ai") aiApproved += 1;
          } else {
            held += 1;
          }
        }
        publish({ approved: approvals.size, scriptApproved, aiApproved,
          randomSelected, hold: held });
      }
      if (!currentPage(original)) {
        publish({ state: "页面已变化，等待检查", hold: original.containers.length - approvals.size });
        return;
      }
      if (approvals.size === original.containers.length && held === 0) {
        if (randomOnly) {
          publish({ state: "提交已发出，等待随堂题判题结果" });
          const outcome = await submitRandomVideoQuiz(original, approvals, randomRetry.allowed);
          randomSelected += outcome.retries;
          publish({ approved: approvals.size, scriptApproved, aiApproved,
            randomSelected, hold: held });
          if (outcome.ok) {
            completedRevision = outcome.revision;
            publish({ state: "视频随堂题已关闭", submissionDeadline: 0,
              quizBlocking: false });
          } else {
            publish({ state: "随堂题判错/未确认，保留并换选项重试",
              submissionDeadline: 0, quizBlocking: true,
              randomRetryReason: outcome.reason ||
                globalThis.__afkVideoQuizAdapter?.retryFailure?.(original.adapterSnapshot) ||
                "unknown", randomUsedCount: outcome.usedCount,
              randomOptionCount: outcome.optionCount });
            retryAfterRandomFailure = true;
          }
        } else {
        const button = submissionButton(original, approvals);
        if (button && !submitted.has(original.revision)) {
          // Only this fresh whole-page gate can trigger a submit click.
          const previousResults = original.kind === "videoQuiz" ? null : submissionResults(original);
          const submissionDeadline = Date.now() + SUBMISSION_TIMEOUT_MS;
          submitted.add(original.revision);
          videoQuizRecord(videoQuizAttempts, original, true);
          if (original.kind !== "videoQuiz") attemptedPages.add(original.page);
          publish({ state: "提交已触发，等待页面结果", submissionDeadline });
          button.click();
          if (await waitForSubmission(original, previousResults, submissionDeadline)) {
            completedRevision = original.revision;
            publish({ state: original.kind === "videoQuiz" ? "视频弹题已关闭" : "提交已确认",
              submissionDeadline: 0, quizBlocking: false });
          } else {
            publish({ state: "提交结果未确认，保留待检查", submissionDeadline: 0 });
          }
        } else {
          publish({ state: "待确认提交", submissionDeadline: 0 });
        }
        }
      } else {
        publish({ state: "保留待检查" });
      }
      if (!retryVideoText) reviewedRevision = original.revision;
    } catch {
      publish({ state: "保留待检查", hold: original.containers.length - approvals.size, submissionDeadline: 0 });
      reviewedRevision = original.revision;
      retryVideoText = false;
    } finally {
      const cleanup = () => {
        original.root.removeEventListener("input", touched, true);
        original.root.removeEventListener("change", touched, true);
      };
      // Keep trusted input ownership while lecture preparation or quiz feedback is pending.
      if (original.kind === "videoQuiz" && retryVideoText && currentPage(original)) retryInputCleanup = cleanup;
      else if (randomOnly && !original.cancelled && original.root.isConnected &&
          completedRevision !== original.revision) randomInputCleanup = cleanup;
      else cleanup();
      busy = false;
      if (retryAfterRandomFailure) queue();
    }
  }

  function queue() {
    if (stopped || queued) return;
    queued = setTimeout(() => { queued = undefined; void run(); }, 600);
  }

  if (window === window.top) {
    const panel = document.createElement("div");
    panel.id = "afk-course-assistant-panel";
    const shadow = panel.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = ":host{position:fixed;right:12px;bottom:148px;z-index:2147483647;pointer-events:none}pre{margin:0;padding:12px 14px;max-width:360px;background:#182333;color:#fff;border:1px solid #536176;border-radius:8px;font:14px/1.6 system-ui,'Microsoft YaHei',sans-serif;white-space:pre-wrap;box-shadow:0 2px 12px #0003}";
    panelText = document.createElement("pre");
    shadow.append(style, panelText);
    document.documentElement.append(panel);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !scope) return;
      for (const [key, change] of Object.entries(changes)) {
        if (key.startsWith(`afk-course:${scope.tab}:`)) {
          if (change.newValue) frameStates.set(key, change.newValue);
          else frameStates.delete(key);
        }
      }
      render();
    });
  }
  const observer = new MutationObserver(queue);
  window.addEventListener("afk-course-exclusion", queue);
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  const timer = setInterval(() => {
    publish();
    if (!busy && Date.now() - lastHealthCheck >= 30000) {
      busy = true;
      void refreshPageAccess().finally(() => { busy = false; queue(); });
    } else {
      queue();
    }
  }, 10000);
  for (const event of ["play", "pause", "ended"]) document.addEventListener(event, () => publish(), true);
  window.addEventListener("pagehide", () => {
    stopped = true;
    retryInputCleanup?.();
    retryInputCleanup = null;
    randomInputCleanup?.();
    randomInputCleanup = null;
    if (window === window.top) {
      globalThis.__afkHomeworkPending = false;
      globalThis.__afkVideoQuizPending = false;
    }
    clearInterval(timer);
    clearTimeout(queued);
    clearTimeout(pendingReleaseTimer);
    observer.disconnect();
    if (scope) {
      try { chrome.storage.local.remove(`afk-course:${scope.tab}:${scope.frame}`); } catch { /* Extension reloaded. */ }
    }
  }, { once: true });
  render();
  busy = true;
  void refreshPageAccess().finally(() => { busy = false; queue(); });
})();
