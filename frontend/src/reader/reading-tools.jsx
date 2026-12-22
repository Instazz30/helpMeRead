import { renderRegions } from "../shared/page.jsx";
import { rangesForText, revealRange, textNodes } from "/text-ranges.js";
import { transitionSidebars } from "/reader-motion.js";
import { captureReadingPosition, restoreReadingPosition } from "/reading-position.js";
import { setupReaderSettings } from "/reader-settings.js";

// Older snapshots have no anchor coordinates for some inline HTML. Index
// the visible paragraph as a whole so searches never silently skip words.
function searchIndex(article, pages) {
  if (!article?.querySelector(".supplemental, .footnote-body")) {
    return pages.map(page => rangesForText(page.runs.map(run => run.node).filter(Boolean)));
  }
  const groups = [];
  let previous;
  for (const node of textNodes(article)) {
    const parent = node.parentElement;
    if (parent.closest(".code-block") && !parent.closest("pre, p[data-formula]")) continue;
    const block = parent.closest("h1,h2,h3,h4,h5,h6,p,li,pre,blockquote,th,td,caption,div,summary,details,article");
    if (previous !== block) groups.push([]);
    groups.at(-1).push(node);
    previous = block;
  }
  return groups.map(rangesForText);
}

const $ = selector => document.querySelector(selector);

function Stroke({ kind, viewBox, path }) {
  return (
    <svg className={`outline-geometry outline-${kind}`} viewBox={viewBox} preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <path className="outline-curve-base" d={path} />
      <path className="outline-curve-active" d={path} pathLength={1} />
    </svg>
  );
}

function OutlineNode({ heading, kind, navigate, toggle }) {
  const { index, title, parent, descendants, open } = heading;
  const branch = descendants.length > 0;
  const branchId = `outline-branch-${index}`;
  const draw = parent || kind === "pdf";
  return (
    <li className="outline-node" data-outline-index={index}>
      {draw && <Stroke kind="stem" viewBox="0 0 40 1" path="M14 0V1" />}
      <div className="outline-row">
        {draw && <Stroke kind="curve" viewBox="0 0 40 36" path="M14 0V8a10 10 0 0 0 10 10h8" />}
        <button type="button" className="outline-link" title={title}
          aria-controls={branch ? branchId : undefined} aria-expanded={branch ? open : undefined}
          onClick={() => branch ? toggle(heading) : navigate(heading.target)}>
          {!branch && draw && <span className="outline-leaf-icon" aria-hidden="true" />}
          <span className="outline-label">{title}</span>
        </button>
        {branch && <button type="button" className="outline-jump" aria-label={`跳转到「${title}」`} title="跳转到正文"
          onClick={() => navigate(heading.target)}>↗</button>}
      </div>
      {branch && (
        <div id={branchId} className="outline-subtree" aria-hidden={!open} data-open={open ? "" : undefined}>
          <Stroke kind="bridge" viewBox="0 0 40 19" path="M0 0v2q0 8 8 8h24q8 0 8 8v1" />
          <ul className="outline-list outline-branches" inert={!open}>
            {descendants.map(child => <OutlineNode key={child.index} heading={child} kind={kind} navigate={navigate} toggle={toggle} />)}
          </ul>
        </div>
      )}
    </li>
  );
}

export function setupReadingTools(reader, { relayout = () => {}, onNavigate = () => {}, settingsRemote = null, beforeSettings = () => {} } = {}) {
  const workspace = $("#workspace");
  const outlinePanel = $("#outline");
  const outline = $("#outline-items");
  const findBar = $("#find-bar");
  const findInput = $("#find-query");
  const findButton = $("#open-find");
  const prev = $("#find-previous");
  const next = $("#find-next");
  const desktop = matchMedia("(min-width: 1180px)");
  const compact = matchMedia("(max-width: 700px)");
  let outlinePreference, assistantPreference, compactPanel = null;
  let headings = [], indexed = [], found = [];
  let currentHeading = -1, currentMatch = -1, truncated = false;
  let visibleHeading, revealOutlineHeading = false;
  let searchTimer, frame = 0;
  let isReading = true;

  const assistant = $("#assistant");
  const grip = $("#sheet-grip");
  const viewport = window.visualViewport;
  function resizeSheet() {
    if (!compact.matches || !viewport || viewport.scale !== 1) {
      assistant.style.removeProperty("--keyboard-inset");
      return;
    }
    const inset = Math.max(0, workspace.getBoundingClientRect().bottom - viewport.height - viewport.offsetTop);
    assistant.style.setProperty("--keyboard-inset", inset + "px");
  }
  viewport?.addEventListener("resize", resizeSheet);
  viewport?.addEventListener("scroll", resizeSheet);
  function expandSheet(full) {
    assistant.dataset.sheet = full ? "full" : "half";
    $("#sheet-size").setAttribute("aria-expanded", String(full));
    $("#sheet-size").setAttribute("aria-label", full ? "缩小助手" : "展开助手");
    resizeSheet();
  }
  function closeSheet() {
    if (!compact.matches || compactPanel !== "assistant") return;
    compactPanel = null;
    updatePanels();
  }
  $("#sheet-close").onclick = closeSheet;
  $("#sheet-size").onclick = () => expandSheet(assistant.dataset.sheet !== "full");
  assistant.addEventListener("focusin", event => {
    if (compact.matches && event.target.matches("input, textarea")) expandSheet(true);
  });
  assistant.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented) closeSheet();
  });
  let drag, moved = false;
  grip.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    grip.setPointerCapture(event.pointerId);
    drag = { y: event.clientY, height: assistant.offsetHeight };
    moved = false;
  };
  grip.onpointermove = event => {
    if (!drag) return;
    const delta = event.clientY - drag.y;
    if (Math.abs(delta) > 5) moved = true;
    if (moved) assistant.style.setProperty("--drag-height", Math.max(90, drag.height - delta) + "px");
  };
  function endDrag() {
    drag = null;
    assistant.style.removeProperty("--drag-height");
  }
  grip.onpointercancel = endDrag;
  grip.onlostpointercapture = endDrag;
  grip.onpointerup = event => {
    if (!drag) return;
    const delta = event.clientY - drag.y;
    endDrag();
    if (delta < -38) expandSheet(true);
    else if (delta > 38) {
      if (assistant.dataset.sheet === "full" && delta < workspace.clientHeight * .48) expandSheet(false);
      else closeSheet();
    }
  };
  grip.onclick = event => {
    if (!moved || !event.detail) expandSheet(assistant.dataset.sheet !== "full");
  };

  function updatePanels({ animate = true, preserve = true } = {}) {
    const position = preserve && isReading ? captureReadingPosition(reader) : null;
    const showOutline = compact.matches ? compactPanel === "outline" : (outlinePreference ?? desktop.matches);
    const showAssistant = compact.matches ? compactPanel === "assistant" : (assistantPreference ?? true);
    if (compact.matches && showAssistant && workspace.dataset.assistant !== "open") expandSheet(false);
    transitionSidebars(workspace, [
      { element: outlinePanel, scroller: outline, visible: isReading && showOutline, trigger: $("#toggle-outline"), side: "left" },
      { element: $("#assistant"), visible: isReading && showAssistant, trigger: $("#toggle-assistant"), side: compact.matches ? "bottom" : "right" },
    ], () => {
      workspace.dataset.outline = showOutline ? "open" : "closed";
      workspace.dataset.assistant = showAssistant ? "open" : "closed";
      $("#toggle-outline").setAttribute("aria-expanded", isReading && showOutline);
      $("#toggle-assistant").setAttribute("aria-expanded", isReading && showAssistant);
    }, { animate });
    relayout();
    restoreReadingPosition(reader, position);
    if (showOutline && revealOutlineHeading) showCurrentHeading(currentHeading, true);
    updateAfterScroll();
  }

  $("#toggle-outline").onclick = () => {
    const open = workspace.dataset.outline !== "open";
    if (compact.matches) compactPanel = open ? "outline" : null;
    else outlinePreference = open;
    updatePanels();
  };
  $("#toggle-assistant").onclick = () => {
    const open = workspace.dataset.assistant !== "open";
    if (compact.matches) compactPanel = open ? "assistant" : null;
    else assistantPreference = open;
    updatePanels();
  };
  desktop.addEventListener("change", () => updatePanels({ animate: false }));
  compact.addEventListener("change", () => updatePanels({ animate: false }));

  const view = $("#view-settings");
  document.addEventListener("pointerdown", event => {
    if (view.open && !view.contains(event.target)) view.open = false;
  });
  view.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      view.open = false;
      view.querySelector("summary").focus();
    }
  });
  let deferredSettings, settingsSync;
  function hasSelection() {
    const selection = window.getSelection();
    return selection.rangeCount && !selection.isCollapsed && reader.contains(selection.getRangeAt(0).startContainer);
  }
  function applySettings(settings, { deferForSelection = false } = {}) {
    const unchanged = document.documentElement.dataset.theme === settings.theme
      && document.documentElement.dataset.documentWidth === settings.width
      && document.documentElement.style.getPropertyValue("--document-size") === `${settings.fontSize}px`;
    if (unchanged) {
      deferredSettings = null;
      $("#reader-theme").value = settings.theme; $("#reader-size").value = String(settings.fontSize); $("#reader-width").value = settings.width;
      return true;
    }
    if (deferForSelection && hasSelection()) { deferredSettings = settings; return false; }
    deferredSettings = null;
    if (indexed.length) beforeSettings();
    const position = isReading ? captureReadingPosition(reader) : null;
    $("#reader-theme").value = settings.theme;
    $("#reader-size").value = String(settings.fontSize);
    $("#reader-width").value = settings.width;
    document.documentElement.dataset.theme = settings.theme;
    document.documentElement.style.setProperty("--document-size", `${settings.fontSize}px`);
    document.documentElement.dataset.documentWidth = settings.width;
    relayout(); restoreReadingPosition(reader, position); updateAfterScroll();
    return true;
  }
  document.addEventListener("selectionchange", () => {
    if (deferredSettings && !hasSelection()) {
      applySettings(deferredSettings);
      settingsSync?.applied();
    }
  });
  settingsSync = setupReaderSettings({ remote: settingsRemote, apply: applySettings });

  function showCurrentHeading(index, reveal) {
    const current = headings[index];
    if (!current) return;
    if (index !== currentHeading) {
      for (let entry = headings[currentHeading]; entry; entry = entry.parent) delete entry.node.dataset.currentPath;
      for (let entry = current; entry; entry = entry.parent) entry.node.dataset.currentPath = "";
      currentHeading = index;
    }
    let shown = current;
    for (let ancestor = current.parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor.children?.inert) shown = ancestor;
    }
    if (shown !== visibleHeading) {
      visibleHeading?.button.removeAttribute("aria-current");
      shown.button.setAttribute("aria-current", "location");
      visibleHeading = shown;
    }
    if (!reveal) return;
    revealOutlineHeading = outlinePanel.inert;
    if (revealOutlineHeading) return;
    const entry = shown.button.getBoundingClientRect(), pane = outline.getBoundingClientRect();
    if (entry.top < pane.top) outline.scrollTop += entry.top - pane.top;
    else if (entry.bottom > pane.bottom) outline.scrollTop += entry.bottom - pane.bottom;
  }

  function updateAfterScroll() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const maxScroll = reader.scrollHeight - reader.clientHeight;
      const progress = maxScroll > 0 ? Math.min(100, Math.round(reader.scrollTop / maxScroll * 100)) : 0;
      $("#reading-progress").value = progress;
      $("#reading-position").textContent = headings.length ? `${progress}%` : "";
      if (!headings.length) return;
      const cutoff = reader.getBoundingClientRect().top + Math.min(130, reader.clientHeight * .22);
      let low = 0, high = headings.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (headings[mid].target.getBoundingClientRect().top <= cutoff) low = mid + 1;
        else high = mid;
      }
      const index = Math.max(0, low - 1);
      if (index !== currentHeading) showCurrentHeading(index, true);
    });
  }
  reader.addEventListener("scroll", updateAfterScroll, { passive: true });
  new ResizeObserver(updateAfterScroll).observe(reader);
  new ResizeObserver(updateAfterScroll).observe($("#pages"));

  function showMatch(index) {
    currentMatch = index;
    CSS.highlights.delete("find-current");
    if (index >= 0) {
      const highlight = new Highlight(found[index]);
      highlight.priority = 2;
      CSS.highlights.set("find-current", highlight);
      revealRange(reader, found[index]);
      onNavigate();
    }
    $("#find-count").textContent = !findInput.value.trim() ? "" :
      found.length ? `${index + 1}/${found.length}${truncated ? "+" : ""}` : "无匹配";
    prev.disabled = next.disabled = found.length < 2;
  }

  function updateSearch() {
    clearTimeout(searchTimer);
    searchTimer = undefined;
    found = [];
    truncated = false;
    CSS.highlights.delete("find-all");
    const query = findInput.value.trim();
    if (query) {
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      scan: for (const block of indexed) {
        for (const match of block.text.matchAll(pattern)) {
          if (found.length >= 1000) { truncated = true; break scan; }
          const range = block.range(match.index, match.index + match[0].length);
          if (range) found.push(range);
        }
      }
      const highlight = new Highlight(...found);
      highlight.priority = 1;
      if (highlight.size) CSS.highlights.set("find-all", highlight);
    }
    showMatch(found.length ? 0 : -1);
  }

  function openFind() {
    if (findButton.disabled) return;
    findBar.hidden = false;
    findButton.setAttribute("aria-expanded", "true");
    findInput.focus();
    findInput.select();
  }

  function closeFind(restoreFocus) {
    findBar.hidden = true;
    findButton.setAttribute("aria-expanded", "false");
    findInput.value = "";
    updateSearch();
    if (restoreFocus) reader.focus({ preventScroll: true });
  }

  function navigate(step) {
    if (found.length) showMatch((currentMatch + step + found.length) % found.length);
  }

  findButton.onclick = openFind;
  $("#close-find").onclick = () => closeFind(true);
  findInput.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(updateSearch, 120);
  };
  prev.onclick = () => navigate(-1);
  next.onclick = () => navigate(1);
  findBar.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeFind(true);
    } else if (event.target === findInput && event.key === "Enter") {
      event.preventDefault();
      if (searchTimer) updateSearch();
      else navigate(event.shiftKey ? -1 : 1);
    }
  });
  document.addEventListener("keydown", event => {
    if (!findButton.disabled && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      openFind();
    }
  });

  function renderOutline(entries, kind) {
    const roots = [];
    const parents = [];
    const navigateToHeading = target => {
      reader.scrollLeft = 0;
      reader.scrollTop += target.getBoundingClientRect().top - reader.getBoundingClientRect().top - 28;
      if (!desktop.matches) {
        if (compact.matches) compactPanel = null;
        else outlinePreference = false;
        updatePanels();
      }
      reader.focus({ preventScroll: true });
      onNavigate();
    };
    headings = entries.map((entry, index) => {
      while (parents.length && parents.at(-1).level >= entry.level) parents.pop();
      const parent = parents.at(-1);
      const siblings = parent?.descendants || roots;
      const heading = { ...entry, index, parent, descendants: [], open: siblings.length === 0 && (!parent || parent.open) };
      siblings.push(heading);
      parents.push(heading);
      return heading;
    });
    function toggle(heading) {
      const { children, button } = heading;
      const open = children.inert;
      if (!open && children.contains(document.activeElement)) button.focus({ preventScroll: true });
      children.inert = !open;
      children.parentElement.setAttribute("aria-hidden", String(!open));
      children.parentElement.toggleAttribute("data-open", open);
      button.setAttribute("aria-expanded", String(open));
      showCurrentHeading(currentHeading, false);
    }
    renderRegions({ "outline-items": (
      <ul className={`outline-list outline-tree${kind === "pdf" ? " outline-branches" : ""}`}>
        {roots.map(heading => <OutlineNode key={heading.index} heading={heading} kind={kind} navigate={navigateToHeading} toggle={toggle} />)}
      </ul>
    ) });
    for (const node of outline.querySelectorAll("[data-outline-index]")) {
      const heading = headings[Number(node.dataset.outlineIndex)];
      heading.node = node;
      heading.button = node.querySelector(":scope > .outline-row > .outline-link");
      heading.children = node.querySelector(":scope > .outline-subtree > ul");
      delete node.dataset.currentPath;
      heading.button.removeAttribute("aria-current");
      if (heading.children) {
        // A different document can reuse a heading at the same tree position.
        heading.children.inert = !heading.open;
        heading.children.parentElement.setAttribute("aria-hidden", String(!heading.open));
        heading.children.parentElement.toggleAttribute("data-open", heading.open);
        heading.button.setAttribute("aria-expanded", String(heading.open));
      }
    }
    currentHeading = -1;
    visibleHeading = undefined;
    revealOutlineHeading = false;
    outline.scrollTop = 0;
    outline.hidden = !headings.length;
    $("#outline-empty").hidden = Boolean(headings.length);
  }

  updatePanels({ animate: false, preserve: false });
  return {
    sectionFor(node) {
      let low = 0, high = headings.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (headings[mid].target.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) low = mid + 1;
        else high = mid;
      }
      return headings[low - 1];
    },
    closeSheet,
    showAssistant() {
      if (compact.matches) compactPanel = "assistant";
      else assistantPreference = true;
      updatePanels();
    },
    setReading(reading) {
      isReading = reading;
      if (!reading) closeFind(false);
      updatePanels({ animate: false, preserve: false });
      $("#toggle-outline").disabled = $("#toggle-assistant").disabled = !reading;
      findButton.disabled = !reading || !indexed.some(block => block.text.trim());
      if (reading) updateAfterScroll();
    },
    setDocument({ article, pages, kind, label }) {
      $("#reading-settings-format-note").hidden = kind !== "pdf";
      closeFind(false);
      const entries = article
        ? [...article.querySelectorAll("h1,h2,h3,h4,h5,h6")]
            .map(heading => ({ target: heading, title: heading.textContent.trim(), level: Number(heading.tagName[1]) }))
            .filter(entry => entry.title)
        : pages.map(p => ({ target: p.sheet, title: `第 ${p.pageNo} 页`, level: 1 }));
      renderOutline(entries, kind);
      indexed = searchIndex(article, pages);
      findButton.disabled = !indexed.some(block => block.text.trim());
      $("#file-kind").hidden = false;
      $("#file-kind").textContent = label;
      const count = indexed.reduce((total, block) => total + block.text.replace(/\s/gu, "").length, 0);
      $("#document-stats").textContent = kind === "pdf" ? `${pages.length} 页` :
        `${count.toLocaleString("zh-CN")} 字符（不含空白）`;
      updateAfterScroll();
    },
  };
}
