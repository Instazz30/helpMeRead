export function* textNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) if (walker.currentNode.length) yield walker.currentNode;
}

// Inline formulas can split a single indexed run into several visible nodes.
// Keep the original run (and its offsets) authoritative for storage.
const fragments = new WeakMap();
export function replaceInline(node, content) {
  if (content.textContent !== node.data) throw new Error("排版改变了原文。");
  fragments.set(node, [...textNodes(content)]);
  node.replaceWith(content);
}

export function displayedNodes(node) {
  return fragments.get(node) || [node];
}

export function selectedOffsets(range, node) {
  let start, end, offset = 0;
  for (const piece of displayedNodes(node)) {
    if (range.intersectsNode(piece)) {
      start ??= offset + (piece === range.startContainer ? range.startOffset : 0);
      end = offset + (piece === range.endContainer ? range.endOffset : piece.length);
    }
    offset += piece.length;
  }
  return start < end ? { start16: start, end16: end } : null;
}

export function rangesForText(nodes) {
  let length = 0;
  const parts = Array.from(nodes).flatMap(displayedNodes).map(node => {
    const part = { node, offset: length };
    length += node.length;
    return part;
  });
  return {
    text: parts.map(part => part.node.data).join(""),
    range(start, end) {
      const first = parts.find(part => part.offset + part.node.length > start);
      const last = parts.find(part => part.offset + part.node.length >= end);
      if (!first || !last || end <= start) return null;
      const range = document.createRange();
      range.setStart(first.node, start - first.offset);
      range.setEnd(last.node, end - last.offset);
      return range;
    },
  };
}

export function revealRange(reader, range) {
  const parent = range.startContainer.parentElement;
  if (parent.classList.contains("alert-title")) parent.shadowRoot.replaceChildren(document.createElement("slot"));
  for (let details = parent.closest("details"); details; details = details.parentElement.closest("details")) details.open = true;
  parent.closest('.inline-formula[aria-pressed="false"]')?.click();
  parent.closest(".code-block")?.querySelector('.show-source[aria-pressed="false"]')?.click();
  // The inner code/table and the zoomed article can both be panned.
  // Geometry is in screen pixels, scrollLeft is in each box's layout pixels.
  for (const scroller of [parent.closest("pre, p[data-formula], .doc-table-scroll"), reader]) {
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth) continue;
    const edge = scroller.getBoundingClientRect();
    const text = range.getClientRects()[0];
    if (edge.width && text && (text.left < edge.left || text.right > edge.right)) {
      scroller.scrollLeft += (text.left - edge.left - 24) * scroller.offsetWidth / edge.width;
    }
  }
  const rect = range.getClientRects()[0] || range.getBoundingClientRect();
  reader.scrollTop += rect.top - reader.getBoundingClientRect().top - Math.min(125, reader.clientHeight * .22);
}
