import { bindPreview, dismissPreview } from "./citation-preview.js";
import { defaults } from "./ConversationBar.jsx";
import { GitBranch, ListPlus, Tag, Trash2 } from "lucide-react";
import SwipeRow from "./SwipeRow.jsx";
import MarkerList from "./MarkerList.jsx";
import { useLayoutEffect, useRef } from "react";
import { renderRegions, updatePageView } from "../shared/page.jsx";
import { setupFavorites } from "../shared/favorites.jsx";
import { preparePage } from "/pdf-page.js";
import { paragraphLayout } from "/document-layout.js";
import { renderContent, restoreFlowDocument } from "/flow-content.js";
import { getDocument, GlobalWorkerOptions, version } from "/vendor/pdf.min.mjs";
import { decorateFlowDocument, formats as flowFormats, prepareFlowDocument } from "/flow-document.js";
import { displayedNodes, selectedOffsets, revealRange } from "/text-ranges.js";
import { setupReadingTools } from "./reading-tools.jsx";
import { NoteEditor, NotePins } from "./Annotations.jsx";
import { editMarks, markerColors, markerEntries, markerRange, paintMarks, restoreMarkers } from "./highlights.js";
import { setupMarkdownEditor } from "/markdown-editor.js";
import { blockRenderer, examples } from "./markdown-blocks.js";
import { setupDocumentZoom } from "./document-zoom.js";
import { platformReader } from "/platform-reader.js";
import { setupReaderTodos } from "./todos.jsx";
import { applyReadingPoint, captureReadingPosition, encodeReadingPoint, restoreReadingPosition } from "/reading-position.js";
import { setupReaderProgress } from "/reader-progress.js";
import { trackReading } from "./reading-activity.js";
import { bindDownloads, configureDownload } from "/reader-controls.js";
import { accountFetch } from "../shared/account-session.js";
import { pickDownloadFile } from "../shared/download-location.js";

GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.min.mjs";
const formats = { pdf: { label: "PDF", mime: "application/pdf",
  parser: `pdfjs-${version}/default-text-items-v1` }, ...flowFormats };
const $ = selector => document.querySelector(selector);
const reader = $("#reader");
const activity = platformReader && trackReading(reader, platformReader);
const menu = $("#selection-menu");
const palette = $("#marker-palette");
const markerButton = $("#add-highlight");
let markers, localMarkerKey;
const chatForm = $("#chat-form");
const chatInput = $("#chat-question");
const chatSend = $("#chat-send");
const chatLog = $("#chat-messages");
let chatPending;
let answerMarkdown, answerMarkdownLoad;
let todoAskTicket = 0;
let chatSelection;
let pages = [];
let format = formats.pdf;
const readingTools = setupReadingTools(reader, { relayout: fitPages, onNavigate: () => readingProgress.navigate(),
  settingsRemote: platformReader, beforeSettings: () => readingProgress.beforeRelayout() });
const references = [];
let digest, parseId, activeParser, activeVersion, draft, busy = false, jumpRequest = 0;
let opening, activeTask, canvasObserver, pendingSave;
let explanationRequest;
let editionId, latestHash, currentFileName, visibleAnswer;
let selectionFrame = 0;
let todosReady;
const readingProgress = setupReaderProgress({ reader, remote: platformReader,
  snapshot: () => ({ parseId, pages }) });
const documentZoom = setupDocumentZoom(reader, () => readingProgress.beforeRelayout());
const todos = setupReaderTodos({
  request: platformReader ? (method, suffix, body) => platformReader.todos(method, suffix, body) : null,
  validateSource: source => api("/api/todo-source", source),
  onJump: todo => jump({ todo }),
  onAsk: askTodo,
  onExpand: () => updatePageView({ sidebarPanel: "todo" }),
  canCreate: () => !opening && !editor.editing,
  onError: message => status(message, Boolean(message)),
});
const editor = setupMarkdownEditor(reader, {
  examples,
  beforeLeaveReading: () => readingProgress.beforeLeaveReading(),
  afterEnterReading: () => readingProgress.navigate(),
  preview: async text => {
    const flow = await prepareFlowDocument(new TextEncoder().encode(text), "md");
    for (const element of flow.article.querySelectorAll("[id]")) element.id = "preview-" + element.id;
    for (const link of flow.article.querySelectorAll('a[href^="#"]')) link.setAttribute("href", "#preview-" + link.getAttribute("href").slice(1));
    return flow.article;
  },
  decoratePreview: (article, markdown) => decorateFlowDocument(article, { prefix: "preview-syntax", markdown, blockRenderer }),
  save: text => openDocument(new File([text], currentFileName, { type: formats.md.mime }), null,
    { editBase: digest, edition: editionId, keepSource: true }),
  setReading: isReading => {
    if (isReading) activity?.resume();
    else activity?.pause();
    readingTools.setReading(isReading);
    readingProgress.setReading(isReading);
    if (!isReading) dismissDraft();
    updateQuestionControls();
  },
});

const incompleteSelection = "选区含折叠说明、高亮、按键或脚注，摘录可能漏字。请直接复制或缩小选区。";
let selectionWarning = false;
function status(message, error = false) {
  selectionWarning = message === incompleteSelection;
  updatePageView({ status: message, error, notice: error || message.startsWith("正在") ? message : "" });
}

async function api(path, data, signal) {
  if (platformReader) return platformReader.api(path, data, signal);
  const response = await fetch(path, data === undefined ? { signal } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "读取失败，请重试。");
  return result;
}

// 文本层一直保留，跨页选区与引用不会随滚动失效。位图只绘制在视口附近。
function observeCanvases() {
  const bySheet = new Map(pages.map(p => [p.sheet, p]));
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const p = bySheet.get(target);
      if (!target.isConnected) continue;
      if (!isIntersecting) {
        p.paint?.cancel();
        p.paint = null;
        target.querySelector("canvas")?.remove();
        continue;
      }
      if (target.querySelector("canvas")) continue;
      const canvas = document.createElement("canvas");
      canvas.setAttribute("aria-hidden", "true");
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.ceil(p.viewport.width * ratio);
      canvas.height = Math.ceil(p.viewport.height * ratio);
      target.prepend(canvas);
      p.paint = p.page.render({ canvasContext: canvas.getContext("2d"),
        viewport: p.viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      p.paint.promise.catch(err => {
        if (err.name !== "RenderingCancelledException" && target.isConnected) status(err.message, true);
      });
    }
  }, { root: reader, rootMargin: "80% 0px" });
  pages.forEach(p => observer.observe(p.sheet));
  return observer;
}

function fitPages() {
  if (format !== formats.pdf) return;
  const position = captureReadingPosition(reader);
  const readingWidth = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--document-width"));
  for (const { sheet, width } of pages) {
    sheet.style.zoom = Math.min(1, Math.min(reader.clientWidth - 32, readingWidth) / width);
  }
  restoreReadingPosition(reader, position);
}

function joinParts(parts, getText) {
  return parts.map((part, i) => {
    const separator = format !== formats.pdf && i > 0 && parts[i - 1].page_no !== part.page_no ? "\n" : "";
    return separator + getText(part, i);
  }).join("");
}

// DOM Range 的 start/end 自动按文档顺序排列，反向拖选也走同一路径。
function selectedParts(range) {
  if (!reader.contains(range.startContainer) || !reader.contains(range.endContainer)) return [];
  const parts = [];
  for (const { pageNo, sheet, runs } of pages) {
    if (sheet.hidden || !range.intersectsNode(sheet)) continue;
    runs.forEach(({ node }, itemNo) => {
      const offsets = node && selectedOffsets(range, node);
      if (offsets) parts.push({ page_no: pageNo, item_no: itemNo, ...offsets });
    });
  }
  return parts;
}

function showPalette(open) {
  palette.hidden = !open;
  markerButton.setAttribute("aria-expanded", String(open));
}

function dismissDraft() {
  draft = undefined;
  menu.hidden = true;
  showPalette(false);
}

function captureSelection() {
  if (editor.editing) return dismissDraft();
  if (!parseId || busy || opening) return;
  const selection = window.getSelection();
  if (!selection.rangeCount || selection.isCollapsed) return dismissDraft();
  const range = selection.getRangeAt(0);
  if (reader.contains(range.startContainer) && reader.contains(range.endContainer) &&
      [...reader.querySelectorAll(".supplemental, .footnote-body")].some(el => range.intersectsNode(el))) {
    status(incompleteSelection, true);
    return dismissDraft();
  }
  const parts = selectedParts(range);
  if (!parts.length) return dismissDraft();
  if (selectionWarning) status("");
  const changed = JSON.stringify(parts) !== JSON.stringify(draft);
  if (changed) showPalette(false);
  draft = parts;
  // Measure only the two endpoints, even for selections spanning many PDF pages.
  const tip = range.cloneRange();
  const reverse = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
  tip.collapse(reverse);
  const rect = tip.getBoundingClientRect();
  const other = range.cloneRange();
  other.collapse(!reverse);
  const opposite = other.getBoundingClientRect();
  const pane = reader.getBoundingClientRect();
  menu.hidden = false;
  const rightmost = Math.min(innerWidth - 6, pane.right - 4) - menu.offsetWidth;
  menu.style.left = `${Math.max(6, Math.min(Math.max(rect.left, pane.left + 4), rightmost))}px`;
  const bottommost = pane.bottom - menu.offsetHeight - 4;
  const above = (reverse ? rect : opposite).top - menu.offsetHeight - 6;
  const below = (reverse ? opposite : rect).bottom + 6;
  const options = reverse ? [above, below] : [below, above];
  const top = options.find(y => y >= pane.top + 4 && y <= bottommost) ?? options[0];
  menu.style.top = `${Math.max(pane.top + 4, Math.min(top, bottommost))}px`;
}

function historicalReference(ref) {
  return ref.version_id && activeVersion ? ref.version_id !== activeVersion : ref.parse_id && ref.parse_id !== parseId;
}

function recordKind(ref) { return ref.question || ref.explanation ? "qa" : "anchor"; }

const localLearningKey = "helpMeRead:local:profile:v1";
function localProfile() {
  return JSON.parse(localStorage.getItem(localLearningKey) ?? localStorage.getItem("helpMeRead:local:learning")) || defaults;
}
let threads = [], currentThread, threadKey, creatingThread = false, learning = defaults;
const threadDrafts = new Map();

function loadThreads(data) {
  threadDrafts.clear();
  threads = [{ id: 0 }, ...(data.threads || [])].map(row => ({ ...row, title: data.thread_titles?.[row.id], topic: data.thread_topics?.[row.id], inherited: new Set(row.inherited) }));
  threadKey = platformReader ? `helpMeRead:thread:${platformReader.documentId}:${activeVersion}` : `helpMeRead:local:thread:${digest}:${parseId}`;
  currentThread = threads[0];
  learning = { ...(data.learning || defaults), preferred_name: data.preferred_name, revision: data.learning_revision ?? 0 };
  creatingThread = false;
  try {
    const last = Number(sessionStorage.getItem(threadKey) ?? localStorage.getItem(threadKey));
    currentThread = threads.find(row => row.id === last) || currentThread;
    if (!platformReader) learning = localProfile();
  } catch { /* Storage may be unavailable in private windows. */ }
}

function inThread(ref) {
  return !historicalReference(ref) && ((ref.thread_id ?? 0) === currentThread.id || currentThread.inherited.has(ref.answer_id));
}

// Only explicit renames use thread.title. Never block sending or navigating on a title request.
async function suggestTitle(thread, latest) {
  if (!threads.includes(thread) || thread.title || thread.topic || !latest) return;
  if (thread.naming) {
    const pending = thread.naming;
    await pending.request;
    if (pending.latest !== latest) return suggestTitle(thread, latest);
    return;
  }
  const request = platformReader ? platformReader.threadTopic(thread.id, parseId) :
    api("/api/thread-title", { parse_id: parseId, thread_id: thread.id, sha256: digest });
  const pending = { latest, request: request.catch(() => null) };
  thread.naming = pending;
  const result = await pending.request;
  if (thread.naming !== pending || !threads.includes(thread)) return;
  thread.naming = null;
  if (result?.title && !thread.title) {
    thread.topic = result.title;
    syncConversation();
  }
}

function syncConversation(error = "") {
  const byId = new Map(), own = new Map();
  for (const ref of references) {
    if (!ref.explanation || historicalReference(ref)) continue;
    byId.set(ref.answer_id, ref);
    const id = ref.thread_id ?? 0;
    if (!own.has(id)) own.set(id, []);
    own.get(id).push(ref);
  }
  const choices = threads.map((thread, index) => {
    const { id, title, topic, parent_id, inherited } = thread;
    const local = own.get(id) || [];
    const fallback = id ? (parent_id != null ? "分支 " : "对话 ") + index : "主对话";
    const turns = [...local, ...Array.from(inherited, answer => byId.get(answer)).filter(Boolean).sort((a,b) => b.answer_id - a.answer_id)];
    return { id, parent_id, title: title || topic || fallback, turns,
      lastAnswer: local[0]?.answer_id || 0, named: Boolean(title),
      suggest: () => suggestTitle(thread, turns[0]?.answer_id) };
  });
  updatePageView({ conversation: { current: currentThread, choices, change: switchThread, create: createThread,
    documentName: currentFileName, key: threadKey, edit: editThread, referenceRow,
    learning, save: saveLearning, remote: Boolean(platformReader), error } });
}

function rememberThread() {
  try {
    sessionStorage.setItem(threadKey, String(currentThread.id));
    localStorage.setItem(threadKey, String(currentThread.id));
  } catch { /* The current conversation is still usable. */ }
}

async function editThread(item, action, title) {
  const { id, lastAnswer } = item;
  const target = threads.find(t => t.id === id);
  if (!target || opening || creatingThread || explanationRequest) throw new Error("请等当前操作完成后重试。");
  const data = { parse_id: parseId, title };
  const result = platformReader ?
    await (action === "rename" ? platformReader.renameThread(id, data) : platformReader.deleteThread(id, parseId, lastAnswer)) :
    await api("/api/edit-thread", { ...data, action, thread_id:id, sha256:digest, last_answer:lastAnswer });
  if (!threads.includes(target)) return;
  if (action === "rename") {
    target.title = result.title;
    syncConversation();
    return;
  }

  threadDrafts.delete(id);
  if (id === 0) {
    target.title = target.topic = target.naming = null;
  }
  else threads = threads.filter(t => t !== target);
  for (const t of threads) if (t.parent_id === id) t.parent_id = null;
  const shared = new Set(threads.flatMap(t => [...t.inherited]));
  for (let i = references.length - 1; i >= 0; --i) {
    const ref = references[i];
    if (!ref.explanation || historicalReference(ref)) continue;
    if ((ref.thread_id ?? 0) === id) ref.thread_id = -1;
    if (ref.thread_id === -1 && !shared.has(ref.answer_id)) references.splice(i, 1);
  }
  if (currentThread === target) {
    resetChat();
    currentThread = threads.find(t => t.id === target.parent_id) || threads[0];
    restoreThreadDraft();
    CSS.highlights.delete("citation");
  }
  listReferences();
}

function restoreThreadDraft() {
  const draft = threadDrafts.get(currentThread.id);
  chatInput.value = draft?.text || "";
  setChatSelection(draft?.selection || null);
  visibleAnswer = references.includes(draft?.answer) ? draft.answer : null;
  rememberThread();
}

function useSavedProfile(profile) {
  learning = { ...profile.learning, preferred_name: profile.preferred_name, revision: profile.revision };
}

async function saveLearning(values) {
  const preferred_name = values.preferred_name?.trim() ?? null;
  if (preferred_name && (!/^[\p{L}\p{M}\p{N} ·.'’_-]+$/u.test(preferred_name) || !/\p{L}/u.test(preferred_name)))
    throw new Error("请填写姓名或昵称，不能含有特殊符号。");
  const next = { ...values, preferred_name, revision: learning.revision ?? 0 };
  if (platformReader) {
    useSavedProfile(await platformReader.saveLearning(next));
  } else {
    const stored = JSON.parse(localStorage.getItem(localLearningKey));
    if ((stored?.revision ?? 0) !== next.revision) throw new Error("学习偏好已更新，请刷新后重试。");
    next.revision++;
    localStorage.setItem(localLearningKey, JSON.stringify(next));
    learning = next;
  }
  syncConversation();
}

function switchThread(id) {
  const next = threads.find(row => row.id === id);
  if (opening || explanationRequest || creatingThread || !next) return;
  if (next === currentThread) return revealChat(true);
  threadDrafts.set(currentThread.id, { text: chatInput.value, selection: chatSelection, answer: visibleAnswer });
  resetChat();
  currentThread = next;
  restoreThreadDraft();
  CSS.highlights.delete("citation");
  listReferences();
  revealChat(true);
  if (!visibleAnswer) chatLog.scrollTop = chatLog.scrollHeight;
}

async function createThread(ref) {
  if (opening || explanationRequest || creatingThread || !currentThread) return;
  const before = currentThread;
  const data = { parse_id: parseId };
  if (ref) Object.assign(data, { parent_id: currentThread.id, fork_answer_id: ref.answer_id });
  creatingThread = true;
  updateQuestionControls();
  syncConversation();
  try {
    const thread = platformReader ? await platformReader.createThread(data) :
      await api("/api/threads", { ...data, sha256: digest });
    if (before !== currentThread) return;
    threads.push({ ...thread, inherited: new Set(thread.inherited) });
    creatingThread = false;
    updateQuestionControls();
    switchThread(thread.id);
  } catch (err) {
    if (before === currentThread) syncConversation(err.message);
  } finally {
    if (currentThread === before) {
      creatingThread = false;
      updateQuestionControls();
    }
  }
}


async function deleteRecord(ref) {
  if (threads.some(t => t.inherited.has(ref.answer_id)) &&
      !window.confirm("这条回答也在其他对话中。删除后，所有引用它的分支都会移除这条记录。确定删除吗？")) return;
  if (platformReader) await platformReader.deleteRecord(ref.answer_id);
  else await api("/api/delete-record", { answer_id: ref.answer_id, parse_id: ref.parse_id });
  for (let i = references.length - 1; i >= 0; i--) {
    if (references[i].answer_id === ref.answer_id) references.splice(i, 1);
  }
  if (visibleAnswer?.answer_id === ref.answer_id) visibleAnswer = null;
  for (const thread of threads) {
    if (thread.inherited.delete(ref.answer_id) || (ref.thread_id ?? 0) === thread.id) {
      thread.topic = thread.naming = null;
    }
  }
  for (const draft of threadDrafts.values()) {
    if (draft.answer?.answer_id === ref.answer_id) draft.answer = null;
    if (draft.selection?.anchorId === ref.answer_id) draft.selection = null;
  }
  if (chatSelection?.anchorId === ref.answer_id) setChatSelection(null);
  CSS.highlights.delete("citation");
  $("#details").hidden = true;
  listReferences();
}

function legacyExcerpt(ref) {
  return recordKind(ref) === "anchor" && ref.parse_id === parseId && ref.parts?.length;
}

function referenceRow(ref, threadId) {
  return <SwipeRow key={`ref:${ref.answer_id}:${ref.source_no || 0}`} label={ref.question || ref.quoted_text}
    onError={message => status(message, true)} actions={[
      { id: "delete", label: "删除", danger: true, fullSwipe: true, icon: <Trash2 size={18} />, run: () => deleteRecord(ref) },
    ]}>
    <button type="button" className="citation" data-answer={ref.answer_id} onClick={() => {
      if (ref.explanation) {
        if (threadId != null && currentThread.id !== threadId) switchThread(threadId);
        showChatAnswer(ref);
      }
      else jump(ref).catch(err => status(err.message, true));
    }}>
      {ref.question || ref.quoted_text}
    </button>
  </SwipeRow>;
}

function listReferences() {
  syncConversation();
  renderMarkers();
  renderChat();
}

function noteToTodo(note, quote) {
  if (opening || busy) throw new Error("请等待文档加载或保存完成。");
  if (quote.length > 4000) throw new Error("关联原文超过 4000 字，请重新选取较短的内容。");
  todos.selectSource({ parse_id: parseId, sha256: digest, parts: note.parts }, quote, note.text);
  if (note.text.length > 500) status("待办最多 500 字，已填入前 500 字，原注释保持完整。");
}

const earlierVersion = { index: "history", title: "其他版本的摘录" };

function renderMarkers() {
  paintMarks(pages, markers.marks);
  const rows = markerEntries(markers).map(entry => {
    const first = entry.parts[0];
    const quote = quoteSelection(entry.parts);
    const key = entry.id ? "note:" + entry.id : [first.page_no, first.item_no, first.start16, first.end16].join(":");
    const label = entry.id ? "注释" : markerColors[entry.color];
    const section = readingTools.sectionFor(displayedNodes(pages[first.page_no - 1].runs[first.item_no].node)[0]);
    const content = <SwipeRow key={key} label={quote.slice(0, 60)} onError={message => status(message, true)} actions={[
      ...(entry.id ? [{ id: "todo", label: "转为待办", icon: <ListPlus size={18} />, run: () => noteToTodo(entry, quote) }] : []),
      { id: "delete", label: "删除", danger: true, fullSwipe: !entry.id, icon: <Trash2 size={18} />,
        run: () => entry.id ? openNote(entry, true) : saveMarkers({ ...markers, marks: markers.marks.filter(m => !entry.parts.includes(m)) }) },
    ]}>
      <button className="citation" data-mark={key} type="button" onClick={() => {
        const range = markerRange(pages, first);
        if (!range) return;
        readingProgress.cancelRestore();
        jumpRequest++;
        CSS.highlights.delete("citation");
        $("#details").hidden = true;
        readingTools.closeSheet();
        revealRange(reader, range);
        readingProgress.navigate();
        if (entry.id) openNote(entry);
      }}>
        <span className="marker-quote" data-marker={entry.color}>
          {entry.id ? <Tag size={14} aria-label={label} /> : <i aria-label={label} />}
          <span>{quote}</span>
        </span>
        {entry.id && <small>{entry.text}</small>}
      </button>
    </SwipeRow>;
    return { content, section, quote, note: entry.text, color: entry.color };
  });
  // Older versions still use the original citation resolver.
  for (const ref of references) {
    if (recordKind(ref) === "anchor" && !legacyExcerpt(ref)) {
      rows.push({ section: earlierVersion, quote: ref.quoted_text, content: referenceRow(ref), color: "yellow" });
    }
  }
  renderRegions({
    "anchor-list": <MarkerList key={parseId} rows={rows} name={currentFileName} accountId={platformReader?.accountId}
      onError={message => status(message, true)} />,
    "note-layer": markers.notes.length ? <NotePins pages={pages} notes={markers.notes} edit={openNote} /> : null,
  });
}

function AnswerContent({ response, markdown }) {
  const content = useRef(null);
  useLayoutEffect(() => {
    const body = content.current;
    renderAnswer(body, response, markdown);
    return () => dismissPreview(body);
  }, [response, markdown]);
  return <div ref={content} className="chat-bubble chat-answer" role="group" aria-label="阅读助手" />;
}

function ChatTurn({ response }) {
  const steps = response.steps || [{ label: "正在准备回答…" }];
  return (
    <article className="chat-turn" data-answer={response.answer_id}>
      <div className="chat-bubble chat-question-bubble" role="group" aria-label="你">
        {response.quoted_text && <blockquote className="chat-source">{response.quoted_text}</blockquote>}
        <p className="chat-user">{response.question || "解释这段原文"}</p>
      </div>
      {response.explanation ? <AnswerContent response={response} markdown={answerMarkdown} /> : (
        <div className={`chat-bubble chat-answer${response.error ? " chat-error" : ""}`} role="group" aria-label="阅读助手">
          {response.error || <>
            <div className="assistant-activity">
              <span className="assistant-orb" aria-hidden="true" />
              <ol className="assistant-steps" aria-label="执行进度">
                {steps.map(({ label, count }, index) => <li key={index}>{count === undefined ? label : `${label} · ${count} 项`}</li>)}
              </ol>
            </div>
            <p className="assistant-preview" aria-live="off" hidden={!response.preview}>{response.preview || ""}</p>
          </>}
        </div>
      )}
      {response.memoryNotice && <small className="memory-notice" role="status">{response.memoryNotice}</small>}
      {response.question && response.explanation && inThread(response) &&
        <button type="button" className="quiet fork-answer" title="从这条回答创建分支"
          disabled={Boolean(chatPending && !chatPending.error)} onClick={() => createThread(response)}>
          <GitBranch size={13} aria-hidden="true" />创建分支
        </button>}
      {response.answer_id && response.answer_id === currentThread?.fork_answer_id && currentThread.inherited.has(response.answer_id) &&
        <div className="fork-divider"><GitBranch size={13} aria-hidden="true" />分支起点</div>}
    </article>
  );
}

function renderChat({ follow = false } = {}) {
  const turns = references.filter(ref => ref.question && ref.explanation && inThread(ref)).slice(0, 8);
  if (visibleAnswer && !turns.includes(visibleAnswer)) turns.push(visibleAnswer);
  turns.sort((a, b) => a.answer_id - b.answer_id);
  const scrollTop = chatLog.scrollTop;
  const following = follow || chatLog.scrollHeight - scrollTop - chatLog.clientHeight < 45;
  renderRegions({ "chat-messages": <>
    <p id="chat-empty" className="chat-bubble" hidden={Boolean(turns.length || chatPending)}>划选一段原文，或直接输入问题。</p>
    {turns.map(ref => <ChatTurn key={ref.answer_id} response={ref} />)}
    {chatPending && <ChatTurn key="pending" response={chatPending} />}
  </> });
  const highlighted = visibleAnswer && chatLog.querySelector(`[data-answer="${CSS.escape(String(visibleAnswer.answer_id))}"]`);
  if (highlighted && !chatPending) chatLog.scrollTop += highlighted.getBoundingClientRect().top - chatLog.getBoundingClientRect().top;
  else chatLog.scrollTop = following ? chatLog.scrollHeight : scrollTop;
}

function updateQuestionControls() {
  const unavailable = !parseId || creatingThread || Boolean(opening) || $("#workspace").dataset.mode !== "reading"
    || (!platformReader && !pages.some(page => page.runs.some(run => run.text.trim())));
  updatePageView({ questionUnavailable: unavailable, generating: Boolean(explanationRequest) });
}

function readCitation(ref, signal) {
  const query = editionId ? `?edition=${editionId}&parse=${parseId}` : "";
  return api(`/api/citations/${ref.answer_id}/${ref.source_no}${query}`, undefined, signal);
}

function citationRanges(result) {
  if (result.content_sha256 !== digest || result.parse_id !== parseId || result.parser_key !== activeParser) {
    throw new Error("该引用属于其他文档版本。");
  }
  const ranges = result.parts.map(part => {
    const node = pages[part.page_no - 1]?.runs[part.item_no]?.node;
    if (!node || node.data !== part.raw_text || part.end16 > node.length) {
      throw new Error("引用与当前文本层不一致。");
    }
    const range = markerRange(pages, part);
    if (!range) throw new Error("引用与当前文本层不一致。");
    return range;
  });
  if (!ranges.length || joinParts(result.parts, (_, i) => ranges[i].toString()) !== result.quoted_text) {
    throw new Error("引用未通过原文校验。");
  }
  return ranges;
}

async function citationPreview(ref, signal) {
  const result = await readCitation(ref, signal);
  signal.throwIfAborted();
  if (!result.historical) citationRanges(result);
  const first = result.parts[0], last = result.parts.at(-1);
  const unit = format === formats.pdf ? "页" : "段";
  const location = first.page_no === last.page_no ? first.page_no : `${first.page_no}–${last.page_no}`;
  let before = first.raw_text.slice(0, first.start16);
  let after = last.raw_text.slice(last.end16);
  if (!result.historical) {
    const start = pages[first.page_no - 1].runs;
    const end = pages[last.page_no - 1].runs;
    for (let i = first.item_no - 1; i >= 0 && before.length < 65; i--) before = start[i].text + before;
    for (let i = last.item_no + 1; i < end.length && after.length < 65; i++) after += end[i].text;
    if (!before.trim()) before = (pages[first.page_no - 2]?.runs.at(-1)?.text || "") + "\n";
    if (!after.trim()) after = "\n" + (pages[last.page_no]?.runs[0]?.text || "");
  }
  return { label: `${result.historical ? "历史版本 · " : ""}第 ${location} ${unit}`,
    before: before.length > 65 ? "…" + before.slice(-65) : before,
    quote: result.quoted_text, after: after.length > 65 ? after.slice(0, 65) + "…" : after };
}

async function jump(ref) {
  dismissPreview();
  readingProgress.cancelRestore();
  const ticket = ++jumpRequest;
  const result = ref.search ? await api(`/api/search-hit?${new URLSearchParams({parse:ref.search.parse,paragraph:ref.search.paragraph,q:ref.search.query,targetParse:parseId})}`) : ref.todo ? (platformReader ?
    await platformReader.todos("GET", `/${ref.todo.id}/source?parse=${parseId}`) :
    await api("/api/todo-source", { ...ref.todo.source, edition_id: editionId, target_parse: parseId })) :
    await readCitation(ref);
  if (ticket !== jumpRequest) return;
  if (result.historical) {
    const answer = visibleAnswer;
    if (!await openDocument(null, result.content_sha256, { edition: editionId, versionId: result.version_id, parseId: result.parse_id, navigation: true })) return;
    if (answer && !opening) showChatAnswer(references.find(ref => ref.answer_id === answer.answer_id) || answer);
  }
  const ranges = citationRanges(result);
  window.getSelection().removeAllRanges();
  const highlight = new Highlight(...ranges);
  highlight.priority = 3;
  CSS.highlights.set("citation", highlight);
  readingTools.closeSheet();
  revealRange(reader, ranges[0]);
  $("#details").hidden = false;
  $("#anchor-label").textContent = `${ref.search ? "搜索命中" : `原文位置 ${result.anchor_id}`} · ${ranges.length} 个原文范围`;
  renderRegions({ "source-ranges": result.parts.map(part => (
    <tr key={`${part.page_no}:${part.item_no}:${part.start16}:${part.end16}`}>
      <td>{part.page_no}</td><td>{part.item_no}</td><td>{`[${part.start16}, ${part.end16})`}</td>
    </tr>
  )) });
  for (const button of document.querySelectorAll(".citation")) {
    button.setAttribute("aria-current", String(button.dataset.answer === String(ref.answer_id)));
  }
  for (const button of document.querySelectorAll(".todo-text")) {
    button.setAttribute("aria-current", String(Boolean(ref.todo) && button.closest(".todo-item")?.dataset.id === ref.todo.id));
  }
  status("");
  readingProgress.navigate();
  return result;
}

// 仅阻止鼠标获取焦点，WebKit 触屏需要 pointerdown 的默认行为来生成 click。
menu.onmousedown = e => e.preventDefault();
markerButton.onclick = () => {
  showPalette(palette.hidden);
  captureSelection();
};
async function saveMarkers(next) {
  if (busy || opening) throw new Error("正在保存或切换文档，请稍后再试。");
  busy = true;
  try {
    if (platformReader) {
      pendingSave = api("/api/highlights", { parse_id: parseId, revision: markers.revision, marks: next.marks, notes: next.notes });
      const result = await pendingSave;
      if (result.conflict) {
        markers = restoreMarkers(result.current, references.filter(legacyExcerpt));
        throw new Error("另一窗口已更新标记，已载入最新内容，请核对后重试。");
      }
      markers = { ...next, revision: result.revision };
    } else {
      localStorage.setItem(localMarkerKey, JSON.stringify(next));
      markers = next;
    }
    status("");
  } finally {
    busy = false;
    pendingSave = null;
    renderMarkers();
  }
}

palette.onclick = async event => {
  const button = event.target.closest("button[data-marker]");
  if (!button || !draft || busy || opening) return;
  const marks = editMarks(markers.marks, draft, button.dataset.marker);
  clearReadingSelection();
  CSS.highlights.delete("citation");
  paintMarks(pages, marks);
  try {
    await saveMarkers({ ...markers, marks });
  } catch (error) {
    status("高光未保存。" + (platformReader ? error.message : "请检查浏览器存储空间。"), true);
  }
};

function closeNote() {
  renderRegions({ "note-editor-host": null });
}

function openNote(note, deleting = false) {
  if (opening) return;
  async function save(text) {
    if (note.id && markers.notes.find(n => n.id === note.id)?.text !== note.text) {
      throw new Error("这条注释已被修改或删除，请复制草稿并重新打开。");
    }
    const notes = markers.notes.filter(n => n.id !== note.id);
    if (text) notes.push({ id: note.id || crypto.randomUUID(), parts: note.parts, text });
    await saveMarkers({ ...markers, notes });
  }
  renderRegions({ "note-editor-host": <NoteEditor note={note} deleting={deleting} quote={quoteSelection(note.parts)}
    close={closeNote} save={save} /> });
}

$("#add-note").onclick = () => {
  if (!draft || busy || opening) return;
  const parts = draft;
  clearReadingSelection();
  CSS.highlights.delete("citation");
  openNote({ parts });
};

function setChatSelection(selection) {
  chatSelection = selection;
  const questionHint = platformReader ? "问原文、了解概念或查资料" : "对这份文档有什么疑问？";
  updatePageView({ quoted: selection?.quote, questionHint: selection ? "你想了解这段原文的什么？" : questionHint });
}

function clearReadingSelection() {
  const selection = window.getSelection();
  if (reader.contains(selection.anchorNode)) selection.removeAllRanges();
  dismissDraft();
}

function resetChat() {
  explanationRequest?.abort();
  explanationRequest = null;
  chatPending = null;
  visibleAnswer = null;
  chatForm.reset();
  setChatSelection(null);
  clearReadingSelection();
}

function revealChat(focus = false) {
  updatePageView({ sidebarPanel: "chat" });
  readingTools.showAssistant();
  $("#assistant").scrollTop = 0;
  if (focus) {
    chatInput.scrollIntoView({ block: "nearest" });
    chatInput.focus({ preventScroll: true });
  }
}

function showChatAnswer(ref) {
  visibleAnswer = ref;
  revealChat();
  renderChat();
}

function renderAnswer(body, ref, markdownParser) {
  let article;
  if (markdownParser) {
    const markdown = ref.explanation.replace(/^(是什么|在这段代码里|举个例子)\n/gm, "### $1\n\n");
    article = renderContent(markdownParser.parse(markdown, { breaks: true }), false).article;
  } else {
    // The platform can display its reader snapshot even if the Markdown module is unavailable.
    article = document.createElement("article");
    const plain = document.createElement("p");
    plain.className = "chat-answer-plain";
    plain.textContent = ref.explanation;
    article.append(plain);
    answerMarkdownLoad ??= import("/vendor/marked.esm.js").then(({ marked }) => {
      answerMarkdown = marked;
      renderChat();
    }, () => {});
  }
  // Source links come from the persisted citation records. Treat links written by the model as text.
  for (const link of article.querySelectorAll("a")) link.replaceWith(...link.childNodes);
  const webSources = new Map((ref.web_sources || []).map(source => [source.source_no, source]));
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    if (!walker.currentNode.parentElement.closest("pre, code") && /\[[SW]\d+\]/.test(walker.currentNode.data))
      nodes.push(walker.currentNode);
  }
  for (const node of nodes) {
    node.replaceWith(...node.data.split(/(\[[SW]\d+\])/g).map(part => {
      const match = /^\[([SW])(\d+)\]$/.exec(part);
      if (!match) return part;
      const number = Number(match[2]);
      if (match[1] === "W") {
        const web = webSources.get(number);
        if (!web || !/^https:\/\//i.test(web.url)) return part;
        const link = document.createElement("a");
        link.className = "source-link web-source";
        link.textContent = `[网页 ${number}]`;
        link.title = web.title;
        link.href = web.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        return link;
      }
      const link = document.createElement("button");
      link.className = "source-link";
      link.textContent = part;
      link.setAttribute("aria-label", `查看原文 S${number}`);
      const source = { answer_id: ref.answer_id, source_no: number };
      bindPreview(link, signal => citationPreview(source, signal));
      link.onclick = () => jump(source)
        .catch(err => status(err.message, true));
      return link;
    }));
  }
  body.replaceChildren(...article.childNodes);
}

function quoteSelection(parts) {
  return joinParts(parts, p => pages[p.page_no - 1].runs[p.item_no].node.data.slice(p.start16, p.end16));
}

function attachDraft(focus = true) {
  if (!draft || !parseId || opening || explanationRequest) return false;
  const quote = quoteSelection(draft);
  if (!quote.trim() || quote.length > 4000) {
    status("请选择一句或一小段原文。", true);
    return false;
  }
  ++todoAskTicket;
  setChatSelection({ parts: draft, quote });
  clearReadingSelection();
  revealChat(focus);
  return true;
}

async function askTodo(todo) {
  if (!parseId || opening || editor.editing || explanationRequest) return;
  const previous = references.find(ref => ref.question === todo.text && ref.explanation && inThread(ref)
    && (todo.parseId == null || ref.quoted_text === todo.quotedText));
  if (previous) { showChatAnswer(previous); return; }
  const ticket = ++todoAskTicket;
  let selection = null;
  if (todo.parseId != null) {
    const source = await jump({ todo });
    if (!source || ticket !== todoAskTicket) return;
    selection = { quote: source.quoted_text, parts: source.parts.map(({ page_no, item_no, start16, end16 }) => ({ page_no, item_no, start16, end16 })) };
  }
  clearReadingSelection();
  setChatSelection(selection);
  chatInput.value = todo.text;
  revealChat(true);
}

$("#ask-selection").onclick = () => attachDraft();
$("#explain").onclick = () => {
  if (attachDraft(false)) submitQuestion("解释这段原文", chatSelection);
};
$("#remove-chat-selection").onclick = () => {
  clearReadingSelection();
  setChatSelection(null);
  chatInput.focus({ preventScroll: true });
};
$("#add-selection-todo").onclick = () => {
  if (!draft || opening || busy) return;
  const source = { parse_id: parseId, sha256: digest, parts: draft };
  const quote = quoteSelection(draft);
  clearReadingSelection();
  readingTools.showAssistant();
  todos.selectSource(source, quote);
};

async function submitQuestion(question, selection) {
  if (!question || !parseId || opening || explanationRequest || creatingThread) return;
  const request = new AbortController();
  explanationRequest = request;

  const previousAnswer = visibleAnswer;
  // Pin the visible parent even if another tab has saved a newer answer.
  const parent = visibleAnswer && inThread(visibleAnswer) ? visibleAnswer :
    references.find(ref => ref.question && ref.explanation && inThread(ref));
  const historyEnd = parent?.question ? parent.answer_id : null;
  const data = { parse_id: parseId, sha256: digest, question, thread_id: currentThread.id };
  if (platformReader) {
    if (historyEnd !== null) data.history_through = historyEnd;
    else data.history = [];
  } else {
    try { learning = localProfile(); } catch { /* private mode */ }
    const { preferred_name, proficiency, style, detail } = learning;
    data.learning = { proficiency, style, detail };
    data.preferred_name = preferred_name;
    if (historyEnd !== null) data.history_through = historyEnd;
    data.history = references.filter(ref => ref.question && ref.explanation && inThread(ref)
      && historyEnd !== null && ref.answer_id <= historyEnd).slice(0, 5).reverse().map(ref => ref.answer_id);
  }
  if (selection?.parts) data.parts = selection.parts;
  if (selection?.anchorId) data.selection_anchor_id = selection.anchorId;

  clearReadingSelection();
  if (question !== "解释这段原文") setChatSelection(null);
  chatInput.value = "";
  visibleAnswer = null;
  const pending = { question, quoted_text: selection?.quote };
  chatPending = pending;
  renderChat({ follow: true });
  const focusWasInChat = chatForm.contains(document.activeElement);
  updateQuestionControls();
  try {
    const ref = platformReader ? await platformReader.ask(data, request.signal, (event, payload) => {
      if (request.signal.aborted || chatPending !== pending) return;
      if (event === "progress") {
        pending.steps ??= [];
        const last = pending.steps.at(-1);
        if (last?.stage === payload.stage && last.count === undefined) pending.steps.pop();
        pending.steps.push(payload);
        if (pending.steps.length > 6) pending.steps.shift();
      } else if (event === "preview") pending.preview = payload.text;
      else return;
      renderChat();
    }) : await api("/api/ask", data, request.signal);
    request.signal.throwIfAborted();
    if (ref.reader_profile) {
      useSavedProfile(ref.reader_profile);
      ref.memoryNotice = "已更新长期记忆，可在学习偏好中修改。";
      delete ref.reader_profile;
    } else if (!platformReader && Object.keys(ref.profile_update || {}).length) {
      try {
        await saveLearning({ ...learning, ...ref.profile_update });
        ref.memoryNotice = "已更新长期记忆，可在学习偏好中修改。";
      } catch {
        ref.memoryNotice = "回答已保存，长期记忆未更新。请在学习偏好中检查。";
      }
      delete ref.profile_update;
    }
    ref.parse_id ??= parseId;
    ref.thread_id ??= currentThread.id;
    chatPending = null;
    setChatSelection(null);
    if (currentThread.inherited.size && !references.some(row => row.thread_id === currentThread.id && row.explanation && !historicalReference(row))) {
      currentThread.topic = currentThread.naming = null;
    }
    references.unshift(ref);
    listReferences();
    void suggestTitle(currentThread, ref.answer_id);
  } catch (err) {
    if (explanationRequest !== request) return;
    chatInput.value = question;
    setChatSelection(selection);
    visibleAnswer = previousAnswer;
    if (request.signal.aborted) {
      chatPending = null;
    } else {
      pending.error = err.message;
    }
  } finally {
    if (explanationRequest === request) {
      explanationRequest = null;
      renderChat();
      updateQuestionControls();
      if (!$("#assistant").inert && (document.activeElement === chatSend
          || (focusWasInChat && document.activeElement === document.body)))
        chatInput.focus({ preventScroll: true });
    }
  }
}

chatForm.onsubmit = event => {
  event.preventDefault();
  ++todoAskTicket;
  submitQuestion(chatInput.value.trim(), chatSelection);
};
chatSend.addEventListener("click", event => {
  if (!explanationRequest) return;
  event.preventDefault();
  explanationRequest.abort();
});
chatInput.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    chatForm.requestSubmit();
  }
});

document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.defaultPrevented) clearReadingSelection();
});
const localPositions = new Map();

function openTab(item) {
  if (!platformReader) return openDocument(null, item.hash, { edition: item.edition, resumeTab: true });
  if (editor.pendingChanges) {
    $("#markdown-state").textContent = "请先保存修改，再切换文档。";
    return false;
  }
  location.assign(`/read/${item.id}`);
  return true;
}

async function openDocument(file, savedHash, options = {}) {
  if (!options.editBase && !editor.canOpenDocument()) return false;
  if (platformReader && file && !options.editBase) {
    try { await platformReader.importFile(file); }
    catch (error) { status(error.message, true); }
    return false;
  }
  updatePageView({ retryParse: undefined });
  activity?.close();
  readingProgress.beginOpen();
  explanationRequest?.abort();
  explanationRequest = null;
  if (chatPending) {
    chatPending = null;
    renderChat();
  }
  todos.clearSelection();
  opening?.abort();
  const request = new AbortController();
  const { signal } = request;
  opening = request;
  updateQuestionControls();
  ++jumpRequest;
  dismissDraft();
  status(options.editBase ? "正在保存 Markdown…" : file ? `正在打开 ${file.name}…` : "正在打开文档…");
  let task;
  try {
    if (!globalThis.Highlight || !CSS.highlights) throw new Error("请用支持文本高亮的新版浏览器打开。");
    let name, bytes, kind, loadedVersion;
    if (file) {
      name = file.name;
      kind = options.editBase ? "md" : name.split(".").at(-1).toLowerCase();
      if (kind === "markdown") kind = "md";
      if (!Object.hasOwn(formats, kind)) {
        throw new Error(kind === "doc" ? "请将旧版 Word 文件另存为 .docx 后打开。"
          : "请选择 PDF、Markdown (.md、.markdown) 或 Word (.docx) 文件。");
      }
      bytes = await file.arrayBuffer();
    } else {
      const url = savedHash ? `/api/files/${encodeURIComponent(savedHash)}` : "/sample.pdf";
      const response = platformReader ? await platformReader.file(savedHash, signal, options.versionId) : await fetch(url, { signal });
      if (!response.ok) throw new Error("找不到这份文档，请重新拖入原文件。");
      name = decodeURIComponent(response.headers.get("X-File-Name") || "样本均值与方差.pdf");
      loadedVersion = Number(response.headers.get("X-Reader-Version")) || null;
      const mime = response.headers.get("Content-Type")?.split(";")[0];
      kind = Object.keys(formats).find(key => formats[key].mime === mime);
      if (!kind) throw new Error("无法识别文档格式。");
      bytes = await response.arrayBuffer();
    }
    const nextFormat = formats[kind];
    let markdown = null;
    if (kind === "md") {
      const start = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 3));
      const text = new TextDecoder("utf-8").decode(bytes);
      markdown = { text, crlf: text.includes("\r\n"), bom: start[0] === 239 && start[1] === 187 && start[2] === 191 };
    }
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const nextDigest = Array.from(new Uint8Array(hash), v => v.toString(16).padStart(2, "0")).join("");
    if (savedHash && savedHash !== nextDigest) throw new Error("本地文件校验失败，请重新拖入原文件。");
    signal.throwIfAborted();
    let data;
    await pendingSave?.catch(() => {});
    signal.throwIfAborted();
    if (platformReader) {
      if (options.editBase) {
        const saved = await platformReader.save(file, signal);
        loadedVersion = saved.version_id;
      }
      data = await platformReader.snapshot(loadedVersion, options.parseId, signal, message => status(message));
      if (data.content_sha256 !== nextDigest) throw new Error("文件与服务端快照的版本不一致。");
    }
    let nextPages, layout, content;
    if (kind === "pdf") {
      task = getDocument({ data: bytes, isEvalSupported: false,
        cMapUrl: "/pdfjs-assets/cmaps/", cMapPacked: true, standardFontDataUrl: "/pdfjs-assets/standard_fonts/",
        wasmUrl: "/pdfjs-assets/wasm/", iccUrl: "/pdfjs-assets/iccs/" });
      const pdf = await task.promise;
      if (platformReader && (data.pages.length !== pdf.numPages || data.render_data.text_contents?.length !== pdf.numPages)) {
        throw new Error("PDF 页数与服务端快照不一致。");
      }
      nextPages = [];
      content = document.createDocumentFragment();
      for (let n = 1; n <= pdf.numPages; n++) {
        signal.throwIfAborted();
        status(`正在${platformReader ? "显示" : "解析"} ${name}（${n} / ${pdf.numPages} 页）…`);
        const supplied = platformReader ? data.render_data.text_contents[n - 1] : undefined;
        if (platformReader && !supplied) throw new Error("缺少服务端 PDF 文本层快照。");
        const page = await preparePage(pdf, n, supplied);
        nextPages.push(page);
        content.append(page.sheet);
      }
      if (!platformReader) layout = paragraphLayout(nextPages);
    } else {
      let flow = platformReader ? restoreFlowDocument(data.render_data.flow, data.pages) : await prepareFlowDocument(bytes, kind);
      // Older Markdown snapshots omitted presentation hints such as task
      // states and table alignment. Only enrich an exact anchor-for-anchor match.
      if (platformReader && markdown && !data.render_data.flow.presentationVersion) {
        const updated = await prepareFlowDocument(bytes, kind).catch(() => null);
        if (updated?.pages.length === data.pages.length && updated.pages.every(({ runs }, i) =>
          runs.length === data.pages[i].length && runs.every(({ text }, j) => text === data.pages[i][j]))) {
          flow = updated;
        }
      }
      nextPages = flow.pages;
      content = flow.article;
      layout = flow.layout;
    }
    signal.throwIfAborted();
    if (file && !platformReader) {
      const upload = await fetch(`/api/files/${nextDigest}`, {
        method: "PUT", headers: { "Content-Type": nextFormat.mime }, body: file, signal,
      });
      if (!upload.ok) throw new Error("保存文档失败，请重试。");
    }
    if (platformReader) {
      const rendered = nextPages.map(page => page.runs.map(run => run.text));
      if (JSON.stringify(rendered) !== JSON.stringify(data.pages)) throw new Error("渲染文字与服务端快照不一致。");
    } else {
      data = await api("/api/parse", { sha256: nextDigest, file_name: name, parser_key: nextFormat.parser,
        pages: nextPages.map(p => p.runs.map(run => run.text)), ...layout,
        edition_id: options.edition ?? null, ...(options.editBase ? { edit_base: options.editBase } : {}) }, signal);
    }
    signal.throwIfAborted();

    // 解析和数据库登记成功后才替换阅读区。打开失败时仍可继续使用上一份文件。
    if (!platformReader && parseId && !editor.editing) {
      localPositions.set(parseId, encodeReadingPoint(reader, pages, parseId));
    }
    ++jumpRequest;
    resetChat();
    canvasObserver?.disconnect();
    const previousTask = activeTask;
    activeTask = task;
    pages = nextPages;
    format = nextFormat;
    digest = nextDigest;
    parseId = data.parse_id;
    activeParser = data.parser_key || nextFormat.parser;
    activeVersion = data.version_id || null;
    editionId = data.edition_id;
    latestHash = data.latest_sha256;
    currentFileName = name;
    references.splice(0, references.length, ...data.citations);
    loadThreads(data);
    window.getSelection().removeAllRanges();
    CSS.highlights.delete("citation");
    closeNote();
    if (!options.keepSource) documentZoom.reset();
    $("#pages").replaceChildren(content);
    markers = data.highlights || { revision: 0, marks: [] };
    if (!platformReader) {
      localMarkerKey = `helpMeRead:markers:${digest}:${activeParser}`;
      try {
        const saved = JSON.parse(localStorage.getItem(localMarkerKey));
        const valid = part => part && Number.isInteger(part.start16) && Number.isInteger(part.end16) && markerRange(pages, part);
        const marks = Array.isArray(saved) ? saved : saved?.marks;
        if (Array.isArray(marks)) markers.marks = marks.filter(m => valid(m) && Object.hasOwn(markerColors, m.color));
        if (Array.isArray(saved?.notes)) markers.notes = saved.notes.filter(n => n?.id && typeof n.text === "string" &&
          Array.isArray(n.parts) && n.parts.length && n.parts.every(valid));
      } catch { /* Storage may be disabled. The document can still be read. */ }
    }
    markers = restoreMarkers(markers, references.filter(legacyExcerpt));
    const article = kind === "pdf" ? null : content;
    if (markdown && !pages.length && !article.querySelector("[data-extra]")) {
      const empty = document.createElement("p");
      empty.className = "empty-document";
      empty.textContent = "还没有可阅读的正文。点「编辑」输入内容。";
      article.append(empty);
    }
    decorateFlowDocument(article, { markdown: markdown?.text, blockRenderer });
    readingTools.setDocument({ article, pages, kind, label: format.label });
    const oldVersion = platformReader ? data.version_id !== data.latest_version_id : Boolean(editionId && latestHash !== digest);
    $("#revision-notice").hidden = !oldVersion;
    editor.setDocument(markdown, { keepSource: options.keepSource, oldVersion });
    previousTask?.destroy().catch(console.error);
    if (!options.keepSource) reader.scrollTop = 0;
    fitPages();
    if (options.resumeTab) applyReadingPoint(reader, pages, localPositions.get(parseId), parseId);
    canvasObserver = kind === "pdf" ? observeCanvases() : null;
    $("#details").hidden = true;
    listReferences();
    todosReady = todos.setDocument(platformReader ? platformReader.documentId : editionId || digest, { inherit: Boolean(options.keepSource) });
    $("#file-name").textContent = name;
    document.title = `${name} · helpMeRead`;
    const documentTab = platformReader ? { id: platformReader.documentId, name } : {
      id: editionId ? `edition:${editionId}` : digest, name, hash: latestHash || digest,
      edition: editionId, previous: options.editBase,
    };
    updatePageView({ documentTab, openTab });
    configureDownload($("#download"), {
      href: platformReader ? platformReader.download() : `/api/files/${digest}`,
      filename: name, compact: true, label: editionId ? "下载当前版本" : "下载原件",
    });
    const showSeam = kind === "pdf" && pages.length >= 2;
    $("#seam").hidden = !showSeam;
    $("#seam").disabled = !showSeam;
    $("#source-unit").textContent = kind === "pdf" ? "页" : "段";
    history.replaceState(null, "", platformReader ? platformReader.url(data.version_id) : `?doc=${digest}${editionId ? `&edition=${editionId}` : ""}`);
    const selectable = pages.some(p => p.runs.some(r => r.text.trim()));
    readingProgress.open({ restore: !options.keepSource && !options.navigation, historical: oldVersion }, signal);
    if (!oldVersion && parseId) activity?.open(pages);
    status(kind === "pdf" && !selectable ? "文档没有可选文字，划词需要文字层。" : "");
    return true;
  } catch (err) {
    if (!signal.aborted) {
      const message = err.name === "PasswordException" ? "请解锁 PDF 后重新拖入。" :
        err.name === "InvalidPDFException" ? "无法读取这份 PDF，请检查文件是否完整。" : err.message;
      status(message, true);
      if (err.retryVersion) {
        const retryParse = async () => {
          updatePageView({ retryParse: undefined });
          try {
            await platformReader.api(`/api/parse-retry?version=${err.retryVersion}`, {}, signal);
            if (!signal.aborted) location.assign(platformReader.url(err.retryVersion));
          } catch (error) {
            if (!signal.aborted) { status(error.message, true); updatePageView({ retryParse }); }
          }
        };
        updatePageView({ retryParse });
      }
    }
    return false;
  } finally {
    if (task && task !== activeTask) await task.destroy().catch(console.error);
    if (opening === request) {
      opening = null;
      updateQuestionControls();
    }
  }
}

$("#latest-version").onclick = () => openDocument(null, latestHash, { edition: editionId });

$("#seam").onclick = () => {
  if (pages[1]) reader.scrollTop += pages[1].sheet.getBoundingClientRect().top -
    reader.getBoundingClientRect().top - reader.clientHeight / 2;
  readingProgress.navigate();
};
$("#open-file").title = platformReader ? "返回资料库" : "打开文件";
$("#open-file").setAttribute("aria-label", $("#open-file").title);
$("#open-file").onclick = () => {
  if (platformReader) {
    if (editor.canOpenDocument()) location.assign("/library.html");
  } else $("#pdf-file").click();
};

const back = $("#reader-back");
const canGoBack = () => window.navigation?.canGoBack ?? (history.length > 1);
function updateBackButton() {
  back.disabled = !platformReader && !canGoBack();
}
updateBackButton();
window.addEventListener("pageshow", updateBackButton);
window.navigation?.addEventListener("currententrychange", updateBackButton);
back.onclick = () => {
  if (canGoBack()) history.back();
  else if (platformReader) location.assign("/library.html");
};

configureDownload($("#download"), { href: $("#download").href, filename: $("#download").download, compact: true, label: "下载原件" });
bindDownloads(message => status(message, true), name => pickDownloadFile(platformReader?.accountId, name),
  platformReader ? accountFetch : fetch);
$("#pdf-file").onchange = e => {
  const file = e.target.files[0];
  e.target.value = "";
  if (file) openDocument(file);
};
let dragDepth = 0;
function showDrag(visible) { $("#drop-hint").hidden = !visible; }
window.addEventListener("dragenter", e => {
  if (!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  dragDepth++;
  showDrag(true);
});
window.addEventListener("dragover", e => {
  if (e.dataTransfer.types.includes("Files")) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) showDrag(false);
});
window.addEventListener("drop", e => {
  if (!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  dragDepth = 0;
  showDrag(false);
  const files = e.dataTransfer.files;
  if (files.length === 1) openDocument(files[0]);
  else status("请一次拖入一份文档。", true);
});
new ResizeObserver(fitPages).observe(reader);
reader.addEventListener("pointerup", () => requestAnimationFrame(captureSelection));
document.addEventListener("selectionchange", () => {
  const selection = window.getSelection();
  if (selection.isCollapsed && !busy) dismissDraft();
  else if (reader.contains(selection.anchorNode) && reader.contains(selection.focusNode)) {
    cancelAnimationFrame(selectionFrame);
    selectionFrame = requestAnimationFrame(captureSelection);
  }
});
reader.addEventListener("pointerdown", dismissDraft);
reader.addEventListener("keyup", captureSelection);
function repositionSelection() { if (draft) captureSelection(); }
reader.addEventListener("scroll", repositionSelection, { passive: true });
reader.addEventListener("documentzoom", repositionSelection);
const locationParams = new URL(location.href).searchParams;
const searchEntry = platformReader && locationParams.get("search") ? {
  parse:Number(locationParams.get("searchParse")),paragraph:Number(locationParams.get("searchParagraph")),query:locationParams.get("search"),
} : null;
async function startReader() {
  const searching = searchEntry && Number.isSafeInteger(searchEntry.parse) && searchEntry.parse>0
    && Number.isSafeInteger(searchEntry.paragraph) && searchEntry.paragraph>0 && searchEntry.query.length<=255;
  updatePageView({ openTab });
  const opened = await openDocument(null,platformReader ? null : locationParams.get("doc"),
    {edition:Number(locationParams.get("edition")) || null,navigation:Boolean(searching)});
  if (opened && platformReader) {
    try {
      const { FavoriteButton, refresh: refreshFavorite } = setupFavorites({
        request: platformReader.favoriteRequest,
        onError: message => status(message, true),

      });
      const doc = { id: platformReader.documentId, name: $("#file-name").textContent };
      renderRegions({ "reader-favorite": <FavoriteButton doc={doc} inlineTooltip /> });
      const button = $("#reader-favorite .favorite-button");
      const refresh = () => refreshFavorite(button).catch(() => {});
      refresh();
      window.addEventListener("pageshow", event => { if (event.persisted) refresh(); });
      document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
    } catch (error) { status(error.message, true); }
  }
  const panel = locationParams.get("panel");
  if (opened && platformReader && !searching && ["chat", "anchor", "todo"].includes(panel)) {
    if (panel === "chat") {
      const thread = threads.find(item => item.id === Number(locationParams.get("thread")));
      if (!thread) return status("这段对话已不可用。", true);
      currentThread = thread;
      const answer = locationParams.get("answer");
      visibleAnswer = references.find(ref => inThread(ref) && ref.question && ref.explanation && String(ref.answer_id) === answer);
      if (answer && !visibleAnswer) status("这条提问已不可用。", true);
      rememberThread();
      listReferences();
    }
    updatePageView({ sidebarPanel: panel });
    readingTools.showAssistant();
    if (panel === "chat" && visibleAnswer) renderChat();
    if (panel === "anchor" && locationParams.has("mark")) {
      const target = Array.from(document.querySelectorAll("#anchor-list [data-mark]"))
        .find(item => item.dataset.mark === locationParams.get("mark"));
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: "nearest" });
      } else status("这条标记已不可用。", true);
    }
    if (panel === "todo" && locationParams.has("todo")) {
      const id = locationParams.get("todo");
      await todosReady;
      if ($("#assistant").inert || $("#assistant").dataset.panel !== "todo") return;
      const row = Array.from($("#todo-list").children).find(item => item.dataset.id === id);
      row?.querySelector(".todo-text")?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: "nearest" });
    }
  }
  if(opened && searching) {
    await jump({search:searchEntry});
    const url=new URL(location.href);url.searchParams.set("search",searchEntry.query);
    url.searchParams.set("searchParse",String(searchEntry.parse));url.searchParams.set("searchParagraph",String(searchEntry.paragraph));
    history.replaceState(null,"",url.pathname+url.search);
  }
}
renderChat();
startReader().catch(error=>status(error.message,true));
