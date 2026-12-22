import { displayedNodes } from "/text-ranges.js";

// View bookmarks are independent of citation anchors. Never change the native selection.
const blocks = "h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,td,th";

// A diagram occupies the place of its source, which still owns the text coordinates.
function visibleSheet(sheet) {
  return sheet.hidden && sheet.parentElement?.classList.contains("code-block") ? sheet.parentElement : sheet;
}

function character(node, offset) {
  if (!node?.length) return null;
  offset = Math.max(0, Math.min(offset, node.length - 1));
  if (offset && /[\uDC00-\uDFFF]/.test(node.data[offset])) offset--;
  const range = document.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + (/^[\uD800-\uDBFF]/.test(node.data[offset]) ? 2 : 1));
  return { range, offset, rect: range.getBoundingClientRect() };
}

export function captureReadingPosition(reader) {
  if (reader.hidden || !reader.clientHeight) return null;
  const viewport = reader.getBoundingClientRect();
  const y = viewport.top + Math.min(36, reader.clientHeight / 5);
  const saved = { top: reader.scrollTop, fraction: reader.scrollTop / Math.max(1, reader.scrollHeight - reader.clientHeight) };
  const roots = reader.querySelectorAll(".sheet, " + blocks.split(",").map(tag => `.flow-document ${tag}`).join(","));
  for (const root of roots) {
    const visible = visibleSheet(root);
    const edge = visible.getBoundingClientRect();
    if (edge.bottom <= y || edge.top >= viewport.bottom) continue;
    if (visible !== root) {
      const node = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode();
      if (!node?.length) continue;
      const top = Math.max(y, edge.top);
      return { ...saved, node, offset: 0, text: node.data, y: top - viewport.top,
        page: root, pageY: top - viewport.top, pageFraction: (top - edge.top) / edge.height };
    }
    if (root.classList.contains("sheet")) {
      saved.page = root;
      saved.pageY = y - viewport.top;
      saved.pageFraction = (y - edge.top) / Math.max(1, edge.height);
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (!node.data.trim() || node.parentElement.closest("button,.code-toolbar,.supplemental,.footnote-body")) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.bottom <= y || rect.top >= viewport.bottom || !rect.height) continue;
      let low = 0, high = node.length - 1;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (character(node, middle).rect.bottom <= y) low = middle + 1;
        else high = middle;
      }
      const hit = character(node, low);
      if (!hit?.rect.height) continue;
      Object.assign(saved, { node, text: node.data, offset: hit.offset, y: hit.rect.top - viewport.top });
      const block = node.parentElement.closest(blocks);
      if (block && reader.querySelector(".flow-document")?.contains(block)) {
        const prefix = document.createRange(); prefix.selectNodeContents(block); prefix.setEnd(node, hit.offset);
        Object.assign(saved, { blockTag: block.localName, blockText: block.textContent, blockOffset: prefix.toString().length,
          blockIndex: [...reader.querySelectorAll(`.flow-document ${block.localName}`)].indexOf(block) });
      }
      return saved;
    }
  }
  return saved;
}

export function restoreReadingPosition(reader, saved) {
  if (!saved || reader.hidden || !reader.clientHeight) return;
  let node = saved.node, offset = saved.offset;
  if (!node?.isConnected || !reader.contains(node) || node.data !== saved.text) {
    node = null;
    if (saved.blockTag) {
      const candidates = [...reader.querySelectorAll(`.flow-document ${saved.blockTag}`)];
      const matches = candidates.filter(block => block.textContent === saved.blockText);
      const block = matches.length ? matches.reduce((a, b) => Math.abs(candidates.indexOf(a) - saved.blockIndex) <= Math.abs(candidates.indexOf(b) - saved.blockIndex) ? a : b)
        : candidates[Math.min(saved.blockIndex, candidates.length - 1)];
      if (block) {
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        let remaining = Math.min(saved.blockOffset, Math.max(0, block.textContent.length - 1));
        while (walker.nextNode()) {
          node = walker.currentNode;
          if (remaining < node.length) break;
          remaining -= node.length;
        }
        offset = Math.min(remaining, Math.max(0, (node?.length || 1) - 1));
      }
    }
  }
  const hit = character(node, offset);
  if (hit?.rect.height) reader.scrollTop += hit.rect.top - reader.getBoundingClientRect().top - saved.y;
  else if (saved.page?.isConnected && reader.contains(saved.page)) {
    const page = visibleSheet(saved.page).getBoundingClientRect();
    reader.scrollTop += page.top + page.height * saved.pageFraction - reader.getBoundingClientRect().top - saved.pageY;
  } else reader.scrollTop = saved.fraction * Math.max(0, reader.scrollHeight - reader.clientHeight);
}

const catalogs = new WeakMap();
export function encodeReadingPoint(reader, pages, parseId) {
  const saved = captureReadingPosition(reader);
  if (!saved || !pages.length || !parseId) return null;
  let catalog = catalogs.get(pages);
  if (!catalog) {
    catalog = new WeakMap();
    for (const page of pages) page.runs.forEach((run, item) => {
      if (!run.node) return;
      let offset = 0;
      for (const piece of displayedNodes(run.node)) {
        catalog.set(piece, { page_no: page.pageNo, item_no: item, offset });
        offset += piece.length;
      }
    });
    catalogs.set(pages, catalog);
  }
  const text = saved.node && catalog.get(saved.node);
  const pageIndex = saved.page ? pages.findIndex(page => page.sheet === saved.page) : -1;
  if (!text && pageIndex < 0) return null;
  const page = pages[(text?.page_no || pageIndex + 1) - 1];
  const box = visibleSheet(page.sheet).getBoundingClientRect(), viewport = reader.getBoundingClientRect();
  const y = saved.node ? saved.y : saved.pageY;
  return { parse_id: parseId, page_no: text?.page_no || pageIndex + 1, item_no: text?.item_no ?? null, offset16: text ? text.offset + saved.offset : null,
    page_fraction: Math.max(0, Math.min(1, (viewport.top + y - box.top) / Math.max(1, box.height))),
    viewport_ratio: Math.max(0, Math.min(0.9, y / reader.clientHeight)) };
}

export function applyReadingPoint(reader, pages, point, parseId) {
  if (!point || point.parse_id !== parseId || reader.hidden || !reader.clientHeight) return false;
  const page = pages[point.page_no - 1];
  if (!page) return false;
  const node = page.runs[point.item_no]?.node;
  let hit, offset = point.offset16;
  if (node) for (const piece of displayedNodes(node)) {
    if (offset < piece.length) { hit = character(piece, offset); break; }
    offset -= piece.length;
  }
  const target = reader.clientHeight * point.viewport_ratio;
  if (hit?.rect.height) reader.scrollTop += hit.rect.top - reader.getBoundingClientRect().top - target;
  else {
    const box = visibleSheet(page.sheet).getBoundingClientRect();
    reader.scrollTop += box.top + box.height * point.page_fraction - reader.getBoundingClientRect().top - target;
  }
  return true;
}
