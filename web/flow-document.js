import { inlineText, renderContent, renderMarkdown, restoreSupplementalElements } from "/flow-content.js";
import { rangesForText, textNodes, replaceInline } from "/text-ranges.js";

export const formats = {
  md: { label: "Markdown", mime: "text/markdown", parser: "marked-17.0.5/blocks-v1" },
  docx: { label: "Word", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    parser: "mammoth-1.13.1/blocks-v1" },
};

const tokenGroups = {
  keyword: "keyword", built_in: "keyword", type: "keyword", operator: "keyword", meta: "keyword",
  title: "name", function: "name", name: "name", section: "name", attr: "name",
  variable: "name", params: "name", property: "name",
  string: "string", regexp: "string", symbol: "string", addition: "string",
  number: "literal", literal: "literal", boolean: "literal",
  comment: "comment", quote: "comment", doctag: "comment", deletion: "comment",
};
const tokenNames = new Set(Object.values(tokenGroups));

function buildSyntaxRanges(code, language, highlights) {
  if (!globalThis.hljs?.getLanguage(language)) return;
  const source = rangesForText(textNodes(code));
  if (!source.text || source.text.length > 22000) return;
  const markup = document.createElement("template");
  markup.innerHTML = globalThis.hljs.highlight(source.text, { language, ignoreIllegals: true }).value;
  if (markup.content.textContent !== source.text) return;
  let offset = 0;
  for (const node of textNodes(markup.content)) {
    let span = node.parentElement;
    let kind;
    while (span && !kind) {
      const token = [...span.classList].find(name => name.startsWith("hljs-"));
      kind = tokenGroups[token?.slice(5)];
      span = span.parentElement;
    }
    if (kind) {
      const range = source.range(offset, offset + node.length);
      if (range) highlights.get(kind).add(range);
    }
    offset += node.length;
  }
}

// The shadow tree holds presentation only. Native ranges still read the
// original Markdown, including its delimiters and UTF-16 offsets.
async function inlineMath(host, source) {
  host.className = "inline-formula";
  host.setAttribute("aria-pressed", "false");
  host.onclick = () => host.setAttribute("aria-pressed", "true");
  try {
    const katex = await import("/assets/katex.js");
    if (!host.isConnected) return;
    const output = document.createElement("span");
    katex.render(source, output, { output: "mathml", trust: false, maxSize: 10 });
    const root = host.attachShadow({ mode: "open" });
    const slot = document.createElement("slot");
    host.setAttribute("role", "button");
    host.tabIndex = 0;
    host.title = "切换公式和原文";
    function showSource(show) {
      host.setAttribute("aria-pressed", String(show));
      root.replaceChildren(show ? slot : output);
    }
    host.onclick = () => showSource(host.getAttribute("aria-pressed") !== "true");
    host.onkeydown = event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        host.click();
      }
    };
    showSource(host.getAttribute("aria-pressed") === "true");
  } catch {
    host.removeAttribute("aria-pressed");
    host.className = "";
    host.onclick = null;
  }
}

const alertTitles = { note: "说明", tip: "提示", important: "重要", warning: "警告", caution: "注意" };
function decorateInline(article, markdown) {
  if (!markdown.includes("$") && !markdown.includes("[^") && !markdown.includes("[!")) return;
  const alerts = new Map();
  for (const quote of article.querySelectorAll("blockquote")) {
    const first = quote.firstElementChild;
    if (first?.localName !== "p") continue;
    const alert = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?=[ \t]*\n|$)/i.exec(first.firstChild?.data);
    if (!alert) continue;
    quote.dataset.alert = alert[1].toLowerCase();
    alerts.set(first.firstChild, alert[0]);
  }
  const notes = new Map();
  for (const note of article.querySelectorAll("[data-footnote]")) {
    const body = document.createElement("p");
    body.className = "footnote-body";
    body.textContent = note.dataset.body;
    notes.set(note.dataset.footnote, body);
    note.remove();
  }
  for (const paragraph of article.querySelectorAll("p")) {
    const match = /^\[\^([^\]\s]+)\]:\s+/.exec(paragraph.textContent);
    if (match) notes.set(match[1].toLowerCase(), paragraph);
  }
  function linkNote(link, name) {
    const body = notes.get(name.toLowerCase());
    if (!body) return;
    if (!body.parentNode) {
      body.dataset.label = name;
      article.append(body);
    }
    link.className = "footnote-link";
    link.removeAttribute("href");
    link.setAttribute("role", "link");
    link.tabIndex = 0;
    link.title = body.textContent.slice(0, 240);
    link.onclick = () => {
      body.tabIndex = -1;
      body.focus({ preventScroll: true });
      body.scrollIntoView({ block: "center" });
    };
    link.onkeydown = event => { if (event.key === "Enter") link.click(); };
  }
  for (const link of article.querySelectorAll("a")) {
    if (link.textContent.startsWith("^")) linkNote(link, link.textContent.slice(1));
  }

  // Only match a formula that survived Markdown unchanged, outside code,
  // links and block formulas. In particular, don't pair currency amounts.
  const pattern = /(?<![\\$])\$(?![\s$]|\d[\d.,]*[，。！？；、：\p{Script=Han}])[^$\n\0]{1,2000}(?<!\s)\$(?![\d$])|\[\^([^\]\s]+)\](?!:)/gu;
  const original = new Set(Array.from(markdown.matchAll(pattern), m => m[0]));
  if (!original.size && !alerts.size) return;
  for (const node of [...textNodes(article)]) {
    if (node.parentElement.closest("code,pre,a,p[data-formula],.footnote-body")) continue;
    let start = 0;
    const content = document.createDocumentFragment();
    if (alerts.has(node)) {
      const title = document.createElement("span");
      title.textContent = alerts.get(node);
      title.title = title.textContent;
      title.className = "alert-title";
      title.attachShadow({ mode: "open" }).textContent = alertTitles[node.parentElement.parentElement.dataset.alert];
      content.append(title);
      start = title.textContent.length;
    }
    for (const match of inlineText(node).matchAll(pattern)) {
      const [raw, note] = match;
      if (!original.has(raw) || (note && !notes.has(note.toLowerCase()))) continue;
      if (start < match.index) content.append(node.data.slice(start, match.index));
      const span = document.createElement("span");
      span.textContent = raw;
      content.append(span);
      if (note) linkNote(span, note);
      else inlineMath(span, raw.slice(1, -1));
      start = match.index + raw.length;
    }
    if (!start) continue;
    if (start < node.length) content.append(node.data.slice(start));
    replaceInline(node, content);
  }
}

let queue = Promise.resolve();
function renderBlock(block, source, wrap, text, renderer) {
  const output = document.createElement("div");
  output.className = renderer.output + "-output";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "show-source";
  toggle.textContent = source.dataset.formula ? "原文" : "源码";
  function showSource(show) {
    toggle.setAttribute("aria-pressed", String(show));
    source.hidden = !show;
    wrap.hidden = !show;
    output.hidden = show;
  }
  toggle.onclick = () => showSource(source.hidden);
  wrap.before(toggle);
  block.append(output);
  output.textContent = "正在渲染…";
  showSource(false);
  async function render() {
    if (!block.isConnected) return;
    const result = document.createElement("div");
    try {
      await renderer.draw(result, text, renderer);
    } catch {
      result.replaceChildren();
    }
    if (!block.isConnected) return;
    // The reader may already have restored a bookmark below this diagram.
    const pane = block.closest("#reader, #markdown-preview-content");
    const before = block.getBoundingClientRect();
    const scroll = pane?.scrollTop;
    const above = scroll && Math.min(1, (pane.getBoundingClientRect().top - before.top) / before.height);
    if (result.hasChildNodes()) {
      output.replaceChildren(...result.childNodes);
    } else {
      showSource(true);
      toggle.remove();
      output.hidden = false;
      output.className = "render-error";
      output.textContent = "无法渲染，已显示原文。";
      source.before(output);
    }
    if (above > 0) pane.scrollTop = scroll + above * (block.getBoundingClientRect().height - before.height);
  }
  // Serialize diagram layout and drop obsolete previews before they reach the frame.
  if (renderer.output === "diagram") queue = queue.then(render, render);
  else queueMicrotask(render);
}

export function decorateFlowDocument(article, { prefix = "syntax", markdown, blockRenderer }) {
  for (const name of tokenNames) CSS.highlights.delete(`${prefix}-${name}`);
  if (!article) return;
  restoreSupplementalElements(article);
  if (markdown) decorateInline(article, markdown);
  for (const item of article.querySelectorAll("li[data-task]")) {
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.disabled = true;
    checkbox.checked = item.dataset.task === "done";
    (item.querySelector(":scope > p:first-child") || item).prepend(checkbox);
  }
  // Finish moving nodes before creating live Ranges. Reparenting a marked
  // node would move its Range endpoints out of the original text.
  for (const table of article.querySelectorAll("table")) {
    const scroll = document.createElement("div");
    scroll.className = "doc-table-scroll";
    table.replaceWith(scroll);
    scroll.append(table);
  }
  const highlights = new Map([...tokenNames].map(name => [name, new Highlight()]));
  for (const pre of article.querySelectorAll("pre, p[data-formula]")) {
    const formula = pre.dataset.formula;
    const code = formula ? pre : pre.querySelector(":scope > code");
    if (!code) continue;
    const language = formula ? "math" : code.dataset.language || "";
    const renderer = blockRenderer(language);
    const block = document.createElement("div");
    block.className = "code-block";
    const toolbar = document.createElement("div");
    toolbar.className = "code-toolbar";
    const label = document.createElement("span");
    label.textContent = renderer?.label || globalThis.hljs?.getLanguage(language)?.name || language || "代码";
    const wrap = document.createElement("button");
    wrap.type = "button";
    wrap.textContent = "换行";
    wrap.setAttribute("aria-label", "切换代码换行");
    wrap.setAttribute("aria-pressed", "false");
    wrap.onclick = () => wrap.setAttribute("aria-pressed", String(block.classList.toggle("wrap-code")));
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "复制";
    copy.setAttribute("aria-label", formula ? "复制公式" : "复制代码");
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(formula || code.textContent);
        copy.textContent = "已复制";
      } catch {
        copy.textContent = "请选中复制";
      }
    };
    toolbar.append(label, wrap, copy);
    pre.replaceWith(block);
    block.append(toolbar, pre);
    if (renderer) {
      renderBlock(block, pre, wrap, formula ? formula.slice(2, -2) : code.textContent, renderer);
    } else buildSyntaxRanges(code, language, highlights);
  }
  for (const [name, highlight] of highlights) {
    highlight.priority = -1;
    if (highlight.size) CSS.highlights.set(`${prefix}-${name}`, highlight);
  }
}

export async function prepareFlowDocument(bytes, kind) {
  if (kind === "md") {
    let markdown;
    try {
      markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("无法读取 Markdown，请使用 UTF-8 编码。");
    }
    if (/^%PDF-|\x00/u.test(markdown)) throw new Error("文件内容与 Markdown 格式不符。");
    const { marked } = await import("/vendor/marked.esm.js");
    return renderMarkdown(marked, markdown);
  }

  await import("/vendor/mammoth.browser.min.js");
  let result;
  try {
    result = await window.mammoth.convertToHtml({ arrayBuffer: bytes });
  } catch {
    throw new Error("无法读取这份 Word 文档。请确认文件为可打开的 .docx。");
  }
  return renderContent(result.value, true);
}

