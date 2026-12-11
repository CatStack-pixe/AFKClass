(() => {
  "use strict";

  if (globalThis.__afkVideoQuizAdapter) return;

  const PATH = "/ananas/modules/video/index.html";
  const TYPES = {
    "单选题": "single", "单项选择题": "single",
    "多选题": "multiple", "多项选择题": "multiple", "判断题": "true_false"
  };
  const CHOICES = 'input[type="radio"],input[type="checkbox"]';
  const OTHER_QUESTIONS = ".tkItem,.TiMu,.questionLi,.question,.question-item,.questionItem,[data-question-id],[data-questionid]";
  const MULTIMODAL = "img,picture,svg,canvas,math,mjx-container,video,audio,object,embed,iframe";
  const ERRORS = ".ans-videoquiz-error,.videoquiz-error,.tkTopic_error,.tkItem_error,.error,.errorMsg,.error-message," +
    ".ans-videoquiz-tip,.tkTopic_tip,.tkTopic_msg,.layui-layer-dialog,.layui-layer-msg,.alert-danger," +
    '[role="alert"],[aria-invalid="true"]';
  const WRONG_FEEDBACK = /(?:答案|回答|选项|选择|作答).{0,8}(?:错误|错(?:了)?|不正确|不对)|(?:错误|错(?:了)?|不正确|不对).{0,8}(?:答案|回答|选项|选择|作答)|(?:^|\s)(?:答错|错误|错了|wrong|incorrect)(?:$|\s|[，,。.!])/i;
  const snapshots = new WeakMap();
  const watches = new WeakMap();
  const closedRoots = new WeakSet();
  const retryExpectations = new WeakMap();
  const retryArmed = new WeakSet();

  function matchesPage() {
    try {
      const url = new URL(location.href);
      return url.protocol === "https:" && !url.username && !url.password && !url.port &&
        (/(?:^|\.)chaoxing\.com$/.test(url.hostname) || url.hostname === "mooc1.xuexitong.com") &&
        url.pathname === PATH;
    } catch { return false; }
  }

  function visible(element) {
    if (!element?.isConnected || element.ownerDocument !== document ||
        !element.getClientRects().length) return false;
    for (let node = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || node.getAttribute("aria-hidden") === "true" ||
          style.display === "none" || style.visibility !== "visible" ||
          style.contentVisibility === "hidden" || Number(style.opacity) === 0) return false;
    }
    return true;
  }

  // innerText is used only for the visible type, full stem, labels, and submit.
  // Reject concealed text descendants before reading it: opacity/aria-hidden
  // descendants can otherwise still contribute to a browser's innerText.
  function text(element) {
    if (!visible(element)) return null;
    for (const node of element.querySelectorAll("*")) {
      if (node.matches("script,style,template,noscript")) return null;
      if (!visible(node) && !node.matches("input") &&
          [node, ...node.querySelectorAll("*")].some(child =>
            [...child.childNodes].some(part => part.nodeType === 3))) return null;
    }
    return (element.innerText || "").replace(/\s+/g, " ").trim();
  }

  function truncated(element) {
    return [element, ...element.querySelectorAll("*")].some(node => {
      if (!visible(node) || node.matches("input")) return false;
      const style = getComputedStyle(node);
      return node.getAttribute("aria-expanded") === "false" ||
        (style.textOverflow === "ellipsis" && node.scrollWidth > node.clientWidth + 1) ||
        (parseInt(style.webkitLineClamp, 10) > 0 && node.scrollHeight > node.clientHeight + 1) ||
        (/^(?:hidden|clip)$/.test(style.overflowX) && node.scrollWidth > node.clientWidth + 1) ||
        (/^(?:hidden|clip)$/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1);
    }) || /(?:\.\.\.|…)\s*$/.test(text(element) || "");
  }

  function multimodal(container) {
    return [...container.querySelectorAll(MULTIMODAL)].some(visible) ||
      [container, ...container.querySelectorAll("*")].some(node =>
        visible(node) && !node.matches("input") &&
        !(node.matches(".tkRadio") && node.parentElement?.matches("label") &&
          node.querySelectorAll(CHOICES).length === 1) &&
        !(node.tagName === "I" && !node.childNodes.length &&
          (node.parentElement?.matches("li.ans-videoquiz-opt") ||
            (node.parentElement?.matches(".tkRadio") &&
              node.parentElement.parentElement?.matches("label") &&
              node.parentElement.querySelectorAll(CHOICES).length === 1))) &&
        getComputedStyle(node).backgroundImage !== "none");
  }

  // Matches content.js's identity contract. Never inspect hidden input values.
  function inputIdentity(input) {
    return {
      id: input.id, name: input.name, value: input.value,
      valueAttribute: input.getAttribute("value"), type: input.type, form: input.getAttribute("form"),
      disabled: input.disabled
    };
  }

  function retryableChoice(question) {
    return question?.question?.type === "single" ||
      (question?.question?.type === "true_false" && question.mappings?.length === 2);
  }

  function optionContent(value) {
    return value.normalize("NFKC").replace(/^[A-Z]\s*[.、:：)）]\s*/i, "").trim();
  }

  function extract(container, root, index, type) {
    if (!type || !visible(container) || container.closest(".tkTopic") !== root ||
        container.querySelector(".tkItem") || multimodal(container)) return null;
    const sections = [...root.querySelectorAll(".tkTopic_con")];
    if (sections.length !== 1 || sections[0].parentElement !== root ||
        container.parentElement !== sections[0] || !visible(sections[0])) return null;
    const titles = [...container.querySelectorAll(".tkItem_title")];
    const lists = [...container.querySelectorAll("ul.tkItem_ul")];
    if (titles.length !== 1 || lists.length !== 1 ||
        titles[0].parentElement !== container || lists[0].parentElement !== container ||
        !visible(lists[0]) || truncated(titles[0])) return null;
    if ([...container.children].some(child =>
      visible(child) && child !== titles[0] && child !== lists[0])) return null;
    if (!text(titles[0])) return null;
    const title = globalThis.__afkQuestionText.capture(titles[0], visible);
    const stem = title.text;
    if (title.obfuscated || stem.trim().length < 2 || stem.length > 20000 || !/[\p{L}\p{N}]/u.test(stem)) return null;
    const rows = [...lists[0].children];
    if (rows.length < 2 || rows.length > 20 ||
        rows.some(row => !row.matches("li.ans-videoquiz-opt") || !visible(row)) ||
        lists[0].querySelectorAll(".ans-videoquiz-opt").length !== rows.length) return null;
    const inputs = [...container.querySelectorAll(CHOICES)];
    if (inputs.length !== rows.length) return null;
    const mappings = [];
    for (let option = 0; option < rows.length; option += 1) {
      const row = rows[option];
      const labels = [...row.querySelectorAll("label")];
      const choices = [...row.querySelectorAll(CHOICES)];
      if (labels.length !== 1 || choices.length !== 1 || !visible(labels[0]) ||
          truncated(labels[0])) return null;
      const input = choices[0];
      if (!labels[0].contains(input) || input !== inputs[option] ||
          input.type !== (type === "multiple" ? "checkbox" : "radio") || input.disabled ||
          input.closest("fieldset[disabled]") || !input.name ||
          input.form !== container.closest("form")) return null;
      if ([...row.querySelectorAll("input,textarea,select,[contenteditable]")].some(node => node !== input)) {
        return null;
      }
      if (input.id && [...document.querySelectorAll("[id]")].filter(node => node.id === input.id).length !== 1) {
        return null;
      }
      const label = text(labels[0]);
      const optionText = globalThis.__afkQuestionText.capture(labels[0], visible);
      const value = optionText.text;
      if (!label || text(row) !== label || optionText.obfuscated || value.length > 20000 ||
          !optionContent(value.trim()) || /^[A-Z][.、:：)）]?$/.test(value.trim())) return null;
      mappings.push({
        id: `videoquiz-option-${option}`, text: value, input, identity: inputIdentity(input)
      });
    }
    if (new Set(inputs.map(input => input.name)).size !== 1 ||
        [...document.querySelectorAll(CHOICES)].some(input =>
          input.name === inputs[0].name && input.form === inputs[0].form && !container.contains(input) &&
          !(closedRoots.has(input.closest(".tkTopic")) && !visible(input.closest(".tkTopic"))))) return null;
    const contents = mappings.map(mapping => optionContent(mapping.text.trim()));
    if (new Set(contents).size !== contents.length) return null;
    if (type === "true_false" && (contents.length !== 2 ||
        contents.filter(value => /^(?:正确|对|是|√)$/.test(value)).length !== 1 ||
        contents.filter(value => /^(?:错误|错|否|×)$/.test(value)).length !== 1)) return null;
    const question = {
      id: `videoquiz-item-${index}`, type, stem,
      options: mappings.map(({ id, text: value }) => ({ id, text: value })),
      complete: true, images: [], context: ""
    };
    return {
      container, mappings, question,
      signature: JSON.stringify({ question, inputs: mappings.map(mapping => mapping.identity) })
    };
  }

  function tree(root) {
    const nodes = [];
    const visit = node => {
      nodes.push(node);
      for (const child of node.childNodes || []) visit(child);
    };
    visit(root);
    return nodes;
  }

  function selectionProjection(root) {
    const nodes = [], textNodes = [];
    const visit = node => {
      if (node.nodeType === 1 && node !== root && node.matches?.(ERRORS) &&
          !node.matches(".tkItem_title") && !node.matches(CHOICES) &&
          !node.querySelector(CHOICES)) return;
      nodes.push(node);
      if (node.nodeType === 3) textNodes.push([node, node.nodeValue]);
      for (const child of node.childNodes || []) visit(child);
    };
    visit(root);
    const indexes = new Map(nodes.map((node, index) => [node, index]));
    const structure = nodes.filter(node => node.nodeType === 1).map(node => ({
      tag: node.tagName,
      parent: indexes.get(node.parentElement),
      attributes: ["id", "class", "name", "type", "form", "role", "disabled",
        "aria-disabled", "aria-invalid", "value", "href", "target", "rel",
        "download", "contenteditable"].map(key =>
          (key === "class" && node.closest("li.ans-videoquiz-opt")) ||
          (key === "aria-invalid" && node.matches(CHOICES)) ? null : node.getAttribute(key))
    }));
    return { nodes, textNodes, structure: JSON.stringify(structure) };
  }

  function sameNodes(left, right) {
    return left.length === right.length && left.every((node, index) => node === right[index]);
  }

  function ancestors(element) {
    const nodes = [];
    for (let node = element.parentElement; node; node = node.parentElement) nodes.push(node);
    return nodes;
  }

  // Character-data changes in an already hidden popup must not be read back.
  // An observer records only the fact of a mutation, without old/new text.
  // Sharing one watcher per root avoids a new persistent observer per snapshot.
  function watch(root) {
    let value = watches.get(root);
    if (!value) {
      value = { version: 0, observer: null };
      if (typeof MutationObserver === "function") {
        value.observer = new MutationObserver(records => { if (records.length) value.version += 1; });
        value.observer.observe(root, {
          subtree: true, childList: true, characterData: true, attributes: true,
          attributeFilter: ["class", "aria-invalid", "aria-live", "role", "data-state"]
        });
      }
      watches.set(root, value);
    }
    if (value.observer?.takeRecords().length) value.version += 1;
    return value;
  }

  // Only structural attributes are inspected here, including for hidden nodes.
  // No inline handlers, script bodies, hidden values, or caption text are read.
  function structure(root, includeVisibility) {
    const nodes = [root, ...root.querySelectorAll("*")];
    return nodes.map(node => ({
      tag: node.tagName, parent: nodes.indexOf(node.parentElement),
      attributes: ["id", "class", "name", "type", "form", "role", "disabled", "aria-disabled",
        "href", "target", "rel", "download", "contenteditable"]
        .map(key => node.getAttribute(key)),
      ...(includeVisibility ? { visible: visible(node) } : {})
    }));
  }

  function mediaIdentity(media) {
    return JSON.stringify({
      currentSrc: media.currentSrc || "", src: media.getAttribute("src"),
      sources: [...media.querySelectorAll("source")].map(node =>
        ["src", "type", "media"].map(key => node.getAttribute(key)))
    });
  }

  function currentMedia() {
    const media = [...document.querySelectorAll("video")].filter(node =>
      visible(node) && !node.closest(".tkTopic"));
    return media.length === 1 ? media[0] : null;
  }

  function hasError(root = document) {
    return [...root.querySelectorAll(ERRORS)].some(visible);
  }

  function submitCandidates(root) {
    return [...root.querySelectorAll("#videoquiz-submit")].filter(visible);
  }

  function snapshot() {
    if (!matchesPage()) return null;
    const allRoots = [...document.querySelectorAll("div.tkTopic")];
    const roots = allRoots.filter(visible);
    if (!roots.length) return null;
    const root = roots[0];
    const containers = [];
    for (const candidate of roots) {
      const items = [...candidate.querySelectorAll(".tkItem")].filter(node =>
        node.closest(".tkTopic") === candidate);
      containers.push(...(items.length ? items : [candidate]));
    }
    for (const node of document.querySelectorAll(OTHER_QUESTIONS)) {
      if (visible(node) && !roots.some(candidate => candidate.contains(node)) &&
          !containers.some(container => container.contains(node))) containers.push(node);
    }
    const headings = [...root.querySelectorAll("div.tkTopic_title")];
    const heading = headings.length === 1 && headings[0].parentElement === root &&
      !truncated(headings[0]) ? text(headings[0]) : null;
    const type = Object.hasOwn(TYPES, heading) ? TYPES[heading] : null;
    const media = currentMedia();
    const unambiguous = roots.length === 1 && media !== null;
    const questions = containers.map((container, index) =>
      unambiguous ? extract(container, root, index, type) : null);
    const buttons = submitCandidates(root);
    const watcher = watch(root);
    const revision = JSON.stringify({
      page: location.href, type: heading,
      questions: questions.map(item => item?.signature || null),
      roots: roots.length, structure: roots.map(candidate => structure(candidate, true)),
      others: containers.filter(container => !root.contains(container)).map(container => structure(container, true)),
      submit: buttons.map(button => ({ structure: structure(button, true), text: text(button) })),
      media: media ? mediaIdentity(media) : null, contentVersion: watcher.version
    });
    const result = {
      kind: "videoQuiz", root, containers, questions, revision,
      page: location.href, cancelled: false, media
    };
    snapshots.set(result, {
      document, roots: allRoots, nodes: tree(root), ancestors: ancestors(root),
      structure: JSON.stringify(structure(root, false)),
      selection: selectionProjection(root),
      buttons, media, mediaIdentity: media ? mediaIdentity(media) : null,
      version: watcher.version, observed: !!watcher.observer,
      retryExpected: retryExpectations.get(root) || null,
      retryAllowed: retryArmed.has(root),
      // Detect new visible, unclassified error UI without reading its text.
      // Keep node identity only; hidden text/value content is never inspected.
      visibleNodes: new Set([...document.querySelectorAll("*")].filter(visible)),
      documentNodes: new Set([...document.querySelectorAll("*")])
    });
    return result;
  }

  function sameContext(original, saved) {
    return saved && !original.cancelled && original.kind === "videoQuiz" && matchesPage() &&
      saved.document === document && location.href === original.page &&
      saved.media && saved.media === original.media && currentMedia() === saved.media &&
      mediaIdentity(saved.media) === saved.mediaIdentity;
  }

  function refreshSelection(original, answer) {
    const saved = original && snapshots.get(original);
    if (!sameContext(original, saved) || !original.root.isConnected ||
        !sameNodes(ancestors(original.root), saved.ancestors) ||
        !Array.isArray(answer) || answer.length !== 1) return null;
    const current = snapshot();
    if (!current || current.root !== original.root || current.media !== original.media ||
        !sameNodes(current.containers, original.containers) ||
        current.questions.length !== 1 || original.questions.length !== 1) return null;
    const item = current.questions[0], previous = original.questions[0];
    if (!item || !previous || !retryableChoice(item) || item.signature !== previous.signature ||
        !sameNodes(item.mappings.map(mapping => mapping.input),
          previous.mappings.map(mapping => mapping.input)) ||
        !item.mappings.some(mapping => mapping.id === answer[0]) ||
        !item.mappings.every(mapping => mapping.input.checked === answer.includes(mapping.id))) return null;
    const projection = selectionProjection(current.root);
    if (projection.structure !== saved.selection.structure ||
        !sameNodes(projection.nodes, saved.selection.nodes) ||
        projection.textNodes.some(([node, value], index) =>
          node !== saved.selection.textNodes[index]?.[0] ||
          value !== saved.selection.textNodes[index]?.[1])) return null;
    return current;
  }

  function submissionButton(original, allowRetry = false) {
    const saved = original && snapshots.get(original);
    if (!sameContext(original, saved) || !original.root.isConnected ||
        !sameNodes(ancestors(original.root), saved.ancestors) ||
        (allowRetry ? !retryButton(original) : hasError())) return null;
    const current = snapshot();
    if (!current || current.root !== original.root || current.revision !== original.revision ||
        !sameNodes(current.containers, original.containers) ||
        (!allowRetry && !sameNodes(tree(original.root), saved.nodes)) ||
        current.questions.length !== original.questions.length ||
        !current.questions.length || current.questions.some((item, index) =>
          !item || !original.questions[index] || item.signature !== original.questions[index].signature ||
          !sameNodes(item.mappings.map(mapping => mapping.input),
            original.questions[index].mappings.map(mapping => mapping.input)))) return null;
    const buttons = submitCandidates(current.root);
    const globalButtons = [...document.querySelectorAll("#videoquiz-submit")].filter(visible);
    if (buttons.length !== 1 || globalButtons.length !== 1 || buttons[0] !== saved.buttons[0]) return null;
    const button = buttons[0], operations = [...current.root.querySelectorAll("div.tkTopic_oper")];
    if (operations.length !== 1 || operations[0].parentElement !== current.root ||
        button.parentElement !== operations[0] || button.tagName !== "A" ||
        !button.matches(".ans-videoquiz-submit") || text(button) !== "提交" ||
        button.disabled || button.getAttribute("aria-disabled") === "true" ||
        button.closest("fieldset[disabled]")) return null;
    return button;
  }

  function submissionSucceeded(original) {
    const saved = original && snapshots.get(original);
    if (!sameContext(original, saved) || !saved.observed || hasError() ||
        !original.questions.length || original.questions.some(item => !item)) return false;
    const root = original.root;
    const allRoots = [...document.querySelectorAll("div.tkTopic")];
    if (allRoots.some(node => node !== root && (visible(node) || !saved.roots.includes(node)))) return false;
    if (saved.retryExpected) {
      if (saved.retryExpected.signatures.length !== original.questions.length ||
          saved.retryExpected.signatures.some((signature, index) =>
            signature !== original.questions[index]?.signature) ||
          saved.retryExpected.inputs.some(({ input, identity, checked }) =>
          (root.isConnected && !input.isConnected) ||
          JSON.stringify(inputIdentity(input)) !== identity ||
            input.checked !== checked)) return false;
    } else if (watch(root).version !== saved.version || !sameNodes(tree(root), saved.nodes) ||
        JSON.stringify(structure(root, false)) !== saved.structure) return false;
    if ([...document.querySelectorAll(OTHER_QUESTIONS)].some(node =>
      visible(node) && !root.contains(node))) return false;
    if ([...document.querySelectorAll("*")].some(node =>
      !saved.visibleNodes.has(node) && visible(node) && !saved.media.contains(node))) return false;
    // A visibility/opacity change or a hidden ancestor is not an explicit close.
    if (root.isConnected && !root.hidden && getComputedStyle(root).display !== "none") return false;
    if (root.isConnected && !sameNodes(ancestors(root), saved.ancestors)) return false;
    closedRoots.add(root);
    retryExpectations.delete(root);
    retryArmed.delete(root);
    return "closed";
  }

  function retryContextMatches(original, saved) {
    const expected = saved?.retryExpected;
    return sameContext(original, saved) && expected &&
      expected.document === document && expected.page === original.page &&
      expected.media === saved.media && expected.mediaIdentity === saved.mediaIdentity &&
      sameNodes(ancestors(original.root), expected.ancestors);
  }

  function submissionFailed(original) {
    const saved = original && snapshots.get(original);
    const expected = saved?.retryExpected;
    const freshError = expected && [...document.querySelectorAll(ERRORS)]
      .filter(visible).some(node => {
        const previous = expected.errorStates.get(node);
        const current = text(node);
        const explicitWrongText = WRONG_FEEDBACK.test(current || "") &&
          (previous === undefined || previous !== current);
        const newlyInvalidChoice = expected.inputs.some(({ input, ariaInvalid }) =>
          node === input && ariaInvalid !== "true" &&
          input.getAttribute("aria-invalid") === "true");
        return explicitWrongText || newlyInvalidChoice;
      });
    if (!retryContextMatches(original, saved) || !saved.observed ||
        !freshError ||
        !original.root.isConnected || !visible(original.root)) {
      return false;
    }
    const current = snapshot();
    return current?.root === original.root &&
      saved.retryExpected.signatures.length === current.questions.length &&
      saved.retryExpected.signatures.every((signature, index) =>
        signature === current.questions[index]?.signature) &&
      saved.retryExpected.inputs.every(({ input, identity, checked }) =>
        input.isConnected && JSON.stringify(inputIdentity(input)) === identity &&
        input.checked === checked);
  }

  function retrySelectionMatches(saved, current) {
    return !!saved?.retryAllowed && !!saved.retryExpected &&
      current?.questions?.length === saved.retryExpected.signatures.length &&
      saved.retryExpected.signatures.every((signature, index) =>
        signature === current.questions[index]?.signature) &&
      saved.retryExpected.inputs.every(({ input, identity, checked }) =>
        input.isConnected && JSON.stringify(inputIdentity(input)) === identity &&
        input.checked === checked);
  }

  function retryButton(original) {
    const saved = snapshots.get(original);
    if (!retryContextMatches(original, saved)) {
      if (saved) saved.retryFailure = "retry_context_changed";
      return null;
    }
    const current = snapshot();
    if (!submissionFailed(original) && !retrySelectionMatches(saved, current)) {
      if (saved) saved.retryFailure = "feedback_not_confirmed";
      return null;
    }
    if (!current || current.root !== original.root ||
        current.containers.length !== original.containers.length ||
        current.questions.length !== original.questions.length ||
        current.questions.some((item, index) =>
          !item || !original.questions[index] ||
          !retryableChoice(item) ||
          item.signature !== original.questions[index].signature ||
          !sameNodes(item.mappings.map(mapping => mapping.input),
            original.questions[index].mappings.map(mapping => mapping.input)))) {
      saved.retryFailure = "question_identity_mismatch";
      return null;
    }
    const buttons = submitCandidates(current.root);
    const globalButtons = [...document.querySelectorAll("#videoquiz-submit")].filter(visible);
    if (buttons.length !== 1 || globalButtons.length !== 1 ||
        buttons[0] !== saved.buttons[0]) {
      saved.retryFailure = "submit_identity_mismatch";
      return null;
    }
    const retryButton = buttons[0];
    const operations = [...current.root.querySelectorAll("div.tkTopic_oper")];
    if (operations.length !== 1 || operations[0].parentElement !== current.root ||
        retryButton.parentElement !== operations[0] || retryButton.tagName !== "A" ||
        !retryButton.matches(".ans-videoquiz-submit") || text(retryButton) !== "提交" ||
        retryButton.disabled || retryButton.getAttribute("aria-disabled") === "true" ||
        retryButton.closest("fieldset[disabled]")) {
      saved.retryFailure = "submit_not_eligible";
      return null;
    }
    saved.retryAllowed = true;
    retryArmed.add(current.root);
    return retryButton;
  }

  function retryFailure(original) {
    return snapshots.get(original)?.retryFailure || null;
  }

  function recordRandomChoice(original, optionId) {
    const saved = original && snapshots.get(original);
    if (!sameContext(original, saved) || !original.questions.length ||
        original.questions.some(item => !retryableChoice(item))) return false;
    const current = snapshot();
    if (!current || current.root !== original.root ||
        current.questions.length !== original.questions.length ||
        current.questions.some((item, index) =>
          !item || item.signature !== original.questions[index].signature ||
          !sameNodes(item.mappings.map(mapping => mapping.input),
            original.questions[index].mappings.map(mapping => mapping.input)))) return false;
    const question = current.questions[0];
    if (!question.mappings.some(mapping => mapping.id === optionId && mapping.input.checked) ||
        question.mappings.some(mapping => mapping.id !== optionId && mapping.input.checked)) {
      return false;
    }
    const expected = {
      document: saved.document, page: original.page,
      media: saved.media, mediaIdentity: saved.mediaIdentity, ancestors: saved.ancestors,
      signatures: current.questions.map(item => item.signature),
      errorStates: new Map([...document.querySelectorAll(ERRORS)]
        .filter(visible).map(node => [node, text(node)])),
      version: watch(current.root).version,
      inputs: question.mappings.map(({ input }) => ({
        input, identity: JSON.stringify(inputIdentity(input)), checked: input.checked,
        ariaInvalid: input.getAttribute("aria-invalid")
      }))
    };
    saved.retryExpected = expected;
    retryExpectations.set(current.root, expected);
    return true;
  }

  // Caller owns authentication, answer review, filling, clicking, and waiting.
  // A null question is pending, not absent. "closed" never asserts grading.
  // Caller must also compare current containers and mapping.input by identity.
  globalThis.__afkVideoQuizAdapter = Object.freeze({
    matchesPage, snapshot, submissionButton, submissionSucceeded,
    submissionFailed, retryButton, recordRandomChoice, retryFailure, refreshSelection
  });
})();
