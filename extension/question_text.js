(() => {
  "use strict";

  const PRIVATE_USE = /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;
  const BLOCK = /^(?:block|flow-root|flex|grid|list-item|table|table-row)$/;

  // innerText collapses spaces according to CSS, even inside a code literal.
  // Read visible text nodes and retain explicit line breaks and block boundaries.
  function capture(element, visible) {
    const parts = [], runs = [];
    let blockBoundary = false;

    function visit(node, root = false) {
      if (node.matches("script,style,template,noscript") || !visible(node)) return;
      if (node.tagName === "BR") {
        parts.push("\n");
        blockBoundary = false;
        return;
      }
      const style = getComputedStyle(node);
      const block = !root && BLOCK.test(style.display);
      if (block && parts.length) blockBoundary = true;
      for (const child of node.childNodes) {
        if (child.nodeType === 1) visit(child);
        if (child.nodeType !== 3 || !child.nodeValue) continue;
        if (blockBoundary && !parts.at(-1)?.endsWith("\n") && !child.nodeValue.startsWith("\n")) {
          parts.push("\n");
        }
        blockBoundary = false;
        parts.push(child.nodeValue);
        if (child.nodeValue.trim()) runs.push({ text: child.nodeValue, font: style.fontFamily || "" });
      }
      if (block && parts.length) blockBoundary = true;
    }

    visit(element, true);
    const text = parts.join("");
    return { text, runs, obfuscated: obfuscatedText(text) ||
      runs.some(run => run.font.toLowerCase().includes("cxsecret")) };
  }

  function obfuscatedText(value) {
    return typeof value === "string" && PRIVATE_USE.test(value);
  }

  globalThis.__afkQuestionText = Object.freeze({ capture, obfuscatedText });
})();
