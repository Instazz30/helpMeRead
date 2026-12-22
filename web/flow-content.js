const tags = new Set(("h1 h2 h3 h4 h5 h6 p div span a blockquote ul ol li pre code strong em " +
  "b i u s del sub sup br hr table thead tbody tfoot tr th td caption img").split(" "));
const blocks = "h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,th,td,caption,div";
const supplemental = new Set(["kbd", "mark", "details", "summary"]);
// Keep escaped dollar signs distinct even when identical TeX also occurs
// unescaped elsewhere. Never split the original indexed text node.
const escapes = new WeakMap();
const placeholder = () => crypto.getRandomValues(new Uint32Array(4)).join("-");
export function inlineText(node) {
  const offsets = escapes.get(node);
  if (!offsets) return node.data;
  const text = node.data.split("");
  for (const offset of offsets) text[offset] = "\0";
  return text.join("");
}

// Before these elements were supported their entire subtree was absent from
// the text index. Preserve those coordinates and use v1-compatible containers.
export function restoreSupplementalElements(article) {
  for (const node of article.querySelectorAll("[data-extra]")) {
    if (!supplemental.has(node.dataset.extra)) continue;
    const element = document.createElement(node.dataset.extra);
    element.className = "supplemental";
    if (element.localName === "details") element.open = node.hasAttribute("data-open");
    element.append(...node.childNodes);
    node.replaceWith(element);
  }
}

// Preserve the TeX *before* Marked consumes escapes such as \\ and \{.
// Keep Marked's normal inline nodes for compatibility with existing text anchors.
export function renderMarkdown(marked, markdown, document = globalThis.document) {
  const formulas = new Map();
  const renderer = new marked.Renderer();
  const escapedDollar = placeholder();
  const text = renderer.text;
  renderer.text = function (token) {
    if (token.type === "escape" && token.text === "$") return escapedDollar;
    return text.call(this, token);
  };
  const paragraph = renderer.paragraph;
  renderer.paragraph = function (token) {
    const html = paragraph.call(this, token);
    const source = token.text.trim();
    if (!source.startsWith("$$") || !source.endsWith("$$") || source.length <= 4 ||
        source.length > 10004 || source.slice(2, -2).includes("$$")) return html;
    // Raw HTML in the same document cannot claim a generated formula by index.
    const id = placeholder();
    formulas.set(id, source);
    return html.replace("<p>", `<p data-formula="${id}">`);
  };
  const notes = new Map();
  const html = marked.parse(markdown, { renderer, walkTokens(token) {
    // Marked consumes single-word footnotes as link definitions.
    if (token.type === "def" && token.tag.startsWith("^") && !notes.has(token.tag)) {
      notes.set(token.tag, token.raw.slice(token.raw.indexOf("]:") + 2).trim());
    }
  } });
  const flow = renderContent(html, false, document, formulas, escapedDollar);
  for (const [name, body] of notes) {
    const note = document.createElement("span");
    note.dataset.footnote = name.slice(1);
    note.dataset.body = body;
    flow.article.append(note);
  }
  return flow;
}

export function renderContent(html, allowImages, document = globalThis.document, formulas, escapedDollar) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const article = document.createElement("article");
  article.className = "flow-document";

  // Copy from an inert template. Document markup and network resources never run
  // in the reader; only the supported reading elements are constructed.
  function append(node, parent) {
    if (node.nodeType === 3) {
      if (!escapedDollar || !node.data.includes(escapedDollar)) parent.append(node.data);
      else {
        const parts = node.data.split(escapedDollar);
        const original = document.createTextNode(parts.join("$"));
        let offset = -1;
        escapes.set(original, parts.slice(0, -1).map(part => offset += part.length + 1));
        parent.append(original);
      }
      return;
    }
    if (node.nodeType !== 1) return;
    if (formulas && supplemental.has(node.localName)) {
      const container = document.createElement(node.localName === "details" ? "div" : "span");
      container.dataset.extra = node.localName;
      if (node.localName === "details" && node.hasAttribute("open")) container.dataset.open = "";
      for (const child of node.childNodes) append(child, container);
      parent.append(container);
      return;
    }
    if (!tags.has(node.localName)) return;
    const element = document.createElement(node.localName);
    if (element.localName === "img") {
      const source = node.getAttribute("src") || "";
      const alt = node.getAttribute("alt") || "";
      if (!allowImages || !/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(source)) {
        if (alt) parent.append(alt);
        return;
      }
      element.src = source;
      element.alt = alt;
    } else if (element.localName === "a") {
      const href = node.getAttribute("href") || "";
      if (href.startsWith("#")) element.href = "#document-" + href.slice(1);
      if (/^https?:\/\//i.test(href)) {
        element.href = href;
        element.target = "_blank";
        element.rel = "noopener noreferrer";
      }
    } else if (element.localName === "p" && formulas) {
      const formula = formulas.get(node.getAttribute("data-formula"));
      if (formula) element.dataset.formula = formula;
    } else if (!allowImages && element.localName === "li") {
      // Store only task state. Never copy form controls or change the indexed text.
      const task = node.querySelector(':scope > input[type="checkbox"]:first-child, :scope > p:first-child > input[type="checkbox"]:first-child');
      if (task) element.dataset.task = task.checked ? "done" : "open";
    } else if (element.localName === "code" && node.parentElement?.localName === "pre") {
      for (const name of node.classList) {
        const language = /^language-(?:\{\.?([a-z0-9_+#.-]{1,30})\}|([a-z0-9_+#.-]{1,30}))$/i.exec(name);
        if (!language) continue;
        element.dataset.language = (language[1] || language[2]).toLowerCase();
        break;
      }
    } else if (["th", "td"].includes(element.localName)) {
      const align = node.getAttribute("align");
      if (["left", "right", "center"].includes(align)) element.dataset.align = align;
    }
    if (node.id) element.id = "document-" + node.id;
    for (const attr of ["colspan", "rowspan", "start"]) {
      const value = node.getAttribute(attr);
      if (value && /^\d{1,4}$/.test(value)) element.setAttribute(attr, value);
    }
    parent.append(element);
    for (const child of node.childNodes) append(child, element);
    if (element.localName === "br") parent.append("\n");
  }

  for (const node of template.content.childNodes) append(node, article);
  const walker = document.createTreeWalker(article, 4);
  const pages = [];
  let previousBlock;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement.closest("[data-extra]")) continue;
    const block = node.parentElement.closest(blocks);
    if (!node.data.trim() && (!block || previousBlock !== block)) continue;
    const sheet = block || node.parentElement;
    if (sheet !== previousBlock) {
      pages.push({ pageNo: pages.length + 1, sheet, runs: [] });
      previousBlock = sheet;
    }
    pages.at(-1).runs.push({ text: node.data, node });
  }
  if (!pages.length && allowImages) throw new Error("文档中没有可划选的正文。");
  return { article, pages, layout: { paragraph_starts: pages.map(p => [p.pageNo, 0]) } };
}

export function serializeFlowDocument(flow) {
  const ids = new WeakMap([[flow.article, 0]]);
  let next = 1;
  function serialize(node) {
    const id = next++;
    ids.set(node, id);
    if (node.nodeType === 3) return { id, text: node.data, escapes: escapes.get(node) };
    return { id, tag: node.localName,
      attrs: Object.fromEntries([...node.attributes].map(attribute => [attribute.name, attribute.value])),
      children: [...node.childNodes].map(serialize) };
  }
  return {
    presentationVersion: 2,
    nodes: [...flow.article.childNodes].map(serialize),
    blocks: flow.pages.map(page => ({ sheet: ids.get(page.sheet), runs: page.runs.map(run => ids.get(run.node)) })),
  };
}

export function restoreFlowDocument(flow, texts) {
  if (!flow || !Array.isArray(flow.nodes) || flow.blocks?.length !== texts.length) throw new Error("正文快照格式无效。");
  const article = document.createElement("article");
  article.className = "flow-document";
  const nodes = new Map([[0, article]]);
  function restore(source) {
    if (!Number.isInteger(source.id) || nodes.has(source.id)) throw new Error("正文节点标识无效。");
    let node;
    if (typeof source.text === "string") {
      node = document.createTextNode(source.text);
      if (Array.isArray(source.escapes)) {
        escapes.set(node, source.escapes.filter(index => Number.isInteger(index) && source.text[index] === "$"));
      }
    }
    else {
      if (!tags.has(source.tag)) throw new Error("正文元素无效。");
      node = document.createElement(source.tag);
      for (const [name, value] of Object.entries(source.attrs || {})) {
        if (["id", "colspan", "rowspan", "start", "data-language", "alt"].includes(name)) node.setAttribute(name, value);
        else if (source.tag === "li" && name === "data-task" && ["done", "open"].includes(value)) node.dataset.task = value;
        else if (["div", "span"].includes(source.tag) && name === "data-extra" && supplemental.has(value)) node.dataset.extra = value;
        else if (source.tag === "div" && name === "data-open") node.dataset.open = "";
        else if (source.tag === "span" && ["data-footnote", "data-body"].includes(name)) node.setAttribute(name, value);
        else if (["th", "td"].includes(source.tag) && name === "data-align" && ["left", "right", "center"].includes(value)) node.dataset.align = value;
        else if (source.tag === "p" && name === "data-formula" && typeof value === "string" && value.length <= 10004) node.dataset.formula = value;
        else if (name === "href" && /^(?:https?:\/\/|#)/i.test(value)) {
          node.href = value;
          if (!value.startsWith("#")) {
            node.target = "_blank";
            node.rel = "noopener noreferrer";
          }
        } else if (name === "src" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)) node.src = value;
      }
    }
    nodes.set(source.id, node);
    if (source.children) node.append(...source.children.map(restore));
    return node;
  }
  article.append(...flow.nodes.map(restore));
  const pages = flow.blocks.map((block, index) => {
    const sheet = nodes.get(block.sheet);
    if (!sheet || sheet.nodeType !== 1 || block.runs.length !== texts[index].length) throw new Error("正文块与快照不一致。");
    const runs = block.runs.map((id, item) => {
      const node = nodes.get(id);
      if (!node || node.nodeType !== 3 || node.data !== texts[index][item]) throw new Error("正文文字与快照不一致。");
      return { node, text: node.data };
    });
    return { pageNo: index + 1, sheet, runs };
  });
  return { article, pages };
}

