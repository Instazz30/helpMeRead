import { revealReadingMode, setupGooeyModes } from "/reader-motion.js";
import { captureReadingPosition, restoreReadingPosition } from "/reading-position.js";
const $ = selector => document.querySelector(selector);

export function setupMarkdownEditor(reader, { examples, save, setReading, preview, decoratePreview, beforeLeaveReading = () => {}, afterEnterReading = () => {} }) {
  const workspace = $("#workspace");
  const views = $("#markdown-views");
  const read = $("#markdown-read");
  const edit = $("#markdown-source");
  const split = $("#markdown-preview");
  const selectMode = setupGooeyModes(views);
  const modeButtons = { reading: read, source: edit, preview: split };
  const area = $("#markdown-text");
  const pane = $("#markdown-edit-pane");
  const previewPane = $("#markdown-preview-pane");
  const previewContent = $("#markdown-preview-content");
  const previewState = $("#markdown-preview-state");
  const state = $("#markdown-state");
  const saveButton = $("#markdown-save");
  const insert = $("#markdown-example");
  let baseline = "", encoding, enabled = false, saving = false, historical = false;
  let mode = "reading", readingPosition, previewScroll = 0, previewTimer, previewTicket = 0;
  let editPosition = { start: 0, end: 0, top: 0, left: 0 };
  const rememberEditor = () => ({ start: area.selectionStart, end: area.selectionEnd, top: area.scrollTop, left: area.scrollLeft });

  const dirty = () => enabled && area.value !== baseline;

  for (const [group, items] of Object.entries(examples)) {
    const options = document.createElement("optgroup");
    options.label = group;
    for (const [label, text] of items) options.append(new Option(label, text));
    insert.append(options);
  }
  insert.onchange = () => {
    const sample = insert.value;
    insert.value = "";
    if (!sample || !enabled || saving || historical) return;
    // Keep selected text. Start a fresh block after the current selection.
    const offset = area.selectionEnd;
    const before = area.value.slice(0, offset), after = area.value.slice(offset);
    const content = (before && !before.endsWith("\n\n") ? before.endsWith("\n") ? "\n" : "\n\n" : "") +
      sample + (after.startsWith("\n") ? "\n" : "\n\n");
    area.focus();
    area.setSelectionRange(offset, offset);
    // Use the textarea's native undo history where available.
    if (!document.execCommand?.("insertText", false, content)) {
      area.setRangeText(content, offset, offset, "end");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    }
  };

  function updateControls(message, animate = false) {
    saveButton.disabled = historical || saving || !dirty();
    insert.disabled = historical || saving || !enabled;
    read.disabled = edit.disabled = split.disabled = saving;
    read.title = dirty() ? "保存并切换到阅读" : "切换到阅读";
    state.textContent = message || (historical ? "历史版本，只读" : saving ? "正在保存…" : dirty() ? "有未保存的修改" : "");
    for (const [value, button] of Object.entries(modeButtons)) button.setAttribute("aria-pressed", value === mode);
    selectMode(modeButtons[mode], animate);
    if (mode === "preview") previewState.textContent = dirty() ? "草稿预览" : "";
  }

  function cancelPreview() {
    clearTimeout(previewTimer);
    previewTicket++;
  }

  async function renderPreview() {
    const ticket = ++previewTicket;
    const value = area.value;
    try {
      const article = await preview(value);
      if (ticket !== previewTicket || mode !== "preview") return;
      const scroll = previewContent.childElementCount ? previewContent.scrollTop : previewScroll;
      decoratePreview(article, value);
      previewContent.replaceChildren(article);
      previewContent.scrollTop = scroll;
      previewState.textContent = dirty() ? "草稿预览" : "";
    } catch (error) {
      if (ticket !== previewTicket || mode !== "preview") return;
      decoratePreview(null);
      const message = document.createElement("p");
      message.className = "preview-error";
      message.textContent = `预览未完成。${error.message}`;
      previewContent.replaceChildren(message);
      previewState.textContent = "预览暂不可用";
    }
  }

  function setMode(next, { animate = true, refresh = false } = {}) {
    if (next !== "reading" && !enabled) return;
    const changed = mode !== next;
    if (!changed && !refresh) { updateControls(); return; }
    if (!refresh) {
      if (mode === "reading" && next !== "reading") {
        readingPosition = captureReadingPosition(reader);
        beforeLeaveReading();
      }
      if (mode !== "reading") editPosition = rememberEditor();
      if (mode === "preview") previewScroll = previewContent.scrollTop;
    }
    cancelPreview();
    mode = next;
    workspace.dataset.mode = mode;
    reader.hidden = mode !== "reading";
    pane.hidden = mode === "reading";
    previewPane.hidden = mode !== "preview";
    setReading(mode === "reading");
    if (mode === "reading") {
      restoreReadingPosition(reader, readingPosition);
      reader.focus({ preventScroll: true });
      if (changed && !refresh) afterEnterReading();
    } else {
      area.setSelectionRange(editPosition.start, editPosition.end);
      area.focus({ preventScroll: true });
      area.scrollTop = editPosition.top;
      area.scrollLeft = editPosition.left;
    }
    if (mode === "preview") renderPreview();
    else {
      decoratePreview(null);
      previewContent.replaceChildren();
    }
    revealReadingMode($(".reading-pane"), animate && changed);
    updateControls(undefined, animate && changed && !refresh);
  }

  async function saveDraft(readAfter) {
    if (saving || historical) return;
    if (!dirty()) {
      if (readAfter) setMode("reading");
      return;
    }
    saving = true;
    area.readOnly = true;
    updateControls();
    try {
      const text = encoding.crlf ? area.value.replaceAll("\n", "\r\n") : area.value;
      const sourceText = (encoding.bom ? "\uFEFF" : "") + text;
      if (await save(sourceText)) {
        if (readAfter) setMode("reading");
      } else updateControls($("#status").textContent);
    } finally {
      saving = false;
      area.readOnly = historical;
      updateControls(dirty() ? $("#status").textContent : undefined);
    }
  }

  edit.onclick = () => setMode("source");
  split.onclick = () => setMode("preview");
  read.onclick = () => { if (dirty()) saveDraft(true); else setMode("reading"); };
  saveButton.onclick = () => saveDraft(false);
  area.oninput = () => {
    updateControls();
    cancelPreview();
    if (mode === "preview") previewTimer = setTimeout(renderPreview, 160);
  };
  document.addEventListener("keydown", event => {
    if (mode !== "reading" && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveDraft(false);
    }
  });
  window.addEventListener("beforeunload", event => {
    if (dirty() || saving) {
      event.preventDefault();
      event.returnValue = true;
    }
  });

  return {
    get pendingChanges() { return saving || dirty(); },
    get editing() { return mode !== "reading"; },
    canOpenDocument() {
      return !saving && (!dirty() || window.confirm("编辑内容尚未保存。要离开这份文档吗？"));
    },
    setDocument(markdown, { keepSource = false, oldVersion = false } = {}) {
      cancelPreview();
      const previousMode = mode;
      const cursor = keepSource ? rememberEditor() : null;
      if (keepSource && previousMode === "preview") previewScroll = previewContent.scrollTop;
      enabled = Boolean(markdown);
      historical = oldVersion;
      views.hidden = !enabled;
      encoding = markdown;
      const normalized = markdown?.text.replace(/\r\n?/g, "\n") || "";
      if (area.value !== normalized) area.value = normalized;
      baseline = normalized;
      area.readOnly = historical || saving;
      if (!keepSource) { readingPosition = null; previewScroll = 0; }
      editPosition = cursor || { start: 0, end: 0, top: 0, left: 0 };
      setMode(keepSource && enabled ? previousMode : "reading", { animate: false, refresh: true });
      if (cursor) {
        area.setSelectionRange(cursor.start, cursor.end);
        area.scrollTop = cursor.top;
        area.scrollLeft = cursor.left;
        area.focus({ preventScroll: true });
      } else {
        area.setSelectionRange(0, 0);
        area.scrollTop = 0;
      }
    },
  };
}
