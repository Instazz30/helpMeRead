import { accountFetch, bindAccount, bindUpload } from "../shared/account-session.js";
import { ArrowDownToLine, FolderPlus, FolderMinus, PencilLine } from "lucide-react";
import { HoldButton } from "./HoldButton.jsx";
import { DocumentLink } from "./DocumentDrag.jsx";
import { useLayoutEffect, useRef } from "react";
import { learning } from "../shared/learning.js";
import { LearningList } from "./LearningList.jsx";
import { phone } from "../shared/NavigationDrawer.jsx";
import { takeLibraryIntent } from "../shared/library-intent.js";
import { pickDownloadFile } from "../shared/download-location.js";
import { DocumentCover } from "../shared/DocumentCover.jsx";
import { BodyHits, hitUrl } from "../shared/search-results.jsx";
import { renderRegions, updatePageView } from "../shared/page.jsx";
import { setupFavorites } from "../shared/favorites.jsx";
import { FolderDialog } from "./FolderDialog.jsx";
import { bindDownloads, configureDownload, startFormatReel } from "/reader-controls.js";

const $ = (selector) => document.querySelector(selector);
let csrf;
let selectedFolder = null;
let recordDoc = null;
let selectedView = "all";
let accountId;
let listLayout = false;
const layoutKey = () => "helpmeread.library.layout." + accountId;
function toggleLayout() {
  listLayout = !listLayout;
  try { localStorage.setItem(layoutKey(), listLayout ? "list" : "cover"); } catch { /* current tab only */ }
  renderDocuments();
}
phone.addEventListener("change", () => {
  updatePageView({ phone: phone.matches });
  if (accountId && documentScope && selectedView !== "folders" && documents.length) renderDocuments();
});
let historyPosition = 0;
let lastHistoryPosition = 0;
let pendingScroll;
let folders = [];
let documents = [];
let documentScope;
let generation = 0;
let libraryGeneration = 0;
let noticeTimer;
let parseTimer;
let searchTimer;
let uploading = false;
let uploadResetTimer;
bindDownloads(message => notice(message, true), name => pickDownloadFile(accountId, name), accountFetch);
startFormatReel($("#format-reel"));

function notice(message, error = false) {
  clearTimeout(noticeTimer);
  updatePageView({ notice: message, noticeError: error });
  noticeTimer = setTimeout(() => updatePageView({ notice: "", noticeError: false }), error ? 10000 : 5000);
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.method && options.method !== "GET") headers.set(csrf.headerName, csrf.token);
  const response = await accountFetch(`/api/v1${path}`, { ...options, headers });
  const body = await response.json();
  if (!response.ok) {
    if (response.status === 401) showAuth();
    throw new Error(body.error || "请求失败，请稍后重试。");
  }
  return body;
}

async function refreshCsrf() { csrf = await api("/auth/csrf"); }
function json(method, body) { return { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }; }
const request = (method, path, body) => api(path, body === undefined ? { method } : json(method, body));
const favorites = setupFavorites({
  request,
  async onChange({ documentId, favorite }) {
    if (selectedView === "favorites" && !favorite.saved) {
      documents = documents.filter(doc => doc.id !== documentId);
    } else {
      documents = documents.map(doc => doc.id === documentId ? { ...doc, favorite: favorite.saved } : doc);
    }
    renderDocuments();
    notice(favorite.saved ? "已收藏。" : "已取消收藏。");
  },
  onError: message => notice(message, true),
});

function closeFolders() {
  renderRegions({ "folder-dialog-host": null });
}

function openFolders(options = {}) {
  function changed({ removed, created, added }) {
    const action = removed ? openLibraryLocation("folders") : created ? chooseFolder(created.id) : refreshLibrary();
    action.then(() => {
      if (removed) notice("文件夹已删除，文档仍保留在资料库。");
      if (added) notice("已加入文件夹。");
    }).catch(error => notice(error.message, true));
  }
  renderRegions({ "folder-dialog-host": <FolderDialog {...options} folders={folders} request={request}
    close={closeFolders} changed={changed} /> });
}

function showAuth() {
  document.documentElement.dataset.theme = "system";
  accountId = undefined;
  clearTimeout(parseTimer);
  clearTimeout(searchTimer);
  updatePageView({ signedIn: false, account: undefined });
  closeFolders();
  generation++;
  libraryGeneration++;
  documents = [];
  documentScope = undefined;
  renderRegions({ documents: null });
  location.replace("/");
}

function Action({ children, run, ...props }) {
  async function click(event) {
    const button = event.currentTarget;
    button.disabled = true;
    try { await run(); } catch (error) { notice(error.message, true); }
    finally { button.disabled = false; }
  }
  return <button type="button" {...props} onClick={click}>{children}</button>;
}

async function showLibrary() {
  const account = await api("/me");
  const intent = takeLibraryIntent(account.id);
  bindAccount(account.id, async id => {
    const response = await fetch("/api/v1/auth/csrf", { cache: "no-store", headers: { "X-Reader-Account": id } });
    if (!response.ok) return false;
    csrf = await response.json();
    return csrf.accountId === id;
  });
  accountId = account.id;
  try { listLayout = localStorage.getItem(layoutKey()) === "list"; } catch { listLayout = false; }
  restoreLibraryLocation(history.state);
  if (["folders", "favorites", "all", ...Object.keys(learning)].includes(intent?.action)) selectedView = intent.action;
  updatePageView({ signedIn: true, account, expire: showAuth, phone: phone.matches, navigate, toggleLayout });
  await refreshLibrary();
  if (intent?.action === "folder" && folders.some(folder => folder.id === intent.folderId)) {
    await openLibraryLocation("folders", null, true);
    await chooseFolder(intent.folderId);
    $("#folder-title").focus();
  }
}

async function refreshLibrary() {
  const current = ++libraryGeneration;
  ++generation;
  clearTimeout(parseTimer);
  const stored = Object.hasOwn(learning, selectedView) ? folders : await api("/folders");
  if (current !== libraryGeneration) return;
  folders = stored;
  const folder = folders.find(item => item.id === selectedFolder);
  if (!folder) selectedFolder = null;
  const title = recordDoc?.name || learning[selectedView]?.label || (selectedView === "favorites" ? "我的收藏" : selectedView === "folders" ? "文件夹" :
    folder?.name || "全部文档");
  saveLibraryLocation();
  const search = $("#search").value;
  const recordPrompt = learning[selectedView] && (recordDoc ? "搜索本文档的" : "搜索全部文档的") + learning[selectedView].search;
  updatePageView({ title, folders, navigateFolder, view: selectedView, folderId: selectedFolder, folder, recordDoc, recordPrompt });
  $("#search").value = search;
  await loadDocuments();
  if (current === libraryGeneration && pendingScroll != null) {
    window.scrollTo(0, pendingScroll);
    pendingScroll = undefined;
  }
}

function navigate(action) {
  openLibraryLocation(action).catch(error => notice(error.message, true));
}

function navigateFolder(id) {
  chooseFolder(id).catch(error => notice(error.message, true));
}

function saveLibraryLocation(method = "replaceState") {
  if (!accountId) return;
  history[method]({ ...history.state, library: {
    accountId, position: historyPosition, view: selectedView, folderId: selectedFolder, recordDoc,
    search: $("#search").value, scroll: window.scrollY,
  } }, "");
}

function updateHistoryButtons() {
  updatePageView({ pageHistory: { back: historyPosition > 0, forward: historyPosition < lastHistoryPosition } });
}

function restoreLibraryLocation(state) {
  const entry = state?.library?.accountId === accountId ? state.library : null;
  historyPosition = entry?.position ?? 0;
  pendingScroll = phone.matches || Object.hasOwn(learning, entry?.view) ? entry?.scroll : undefined;
  lastHistoryPosition = Math.max(lastHistoryPosition, historyPosition);
  selectedView = ["favorites", "folders", ...Object.keys(learning)].includes(entry?.view) ? entry.view : "all";
  selectedFolder = entry?.folderId ?? null;
  if (entry?.favoriteId && entry.favoriteId !== "uncategorized") {
    selectedView = "all";
    selectedFolder = entry.favoriteId;
  }
  recordDoc = Object.hasOwn(learning, selectedView) ? entry?.recordDoc ?? null : null;
  $("#search").value = entry?.search ?? "";
  updateHistoryButtons();
}

async function openLibraryLocation(view, folderId = null, replace = false, nextDoc = null) {
  if (view !== selectedView || folderId !== selectedFolder || recordDoc?.id !== nextDoc?.id) {
    saveLibraryLocation();
    clearTimeout(searchTimer);
    if ((recordDoc && !nextDoc) || (view !== selectedView && (phone.matches || Object.hasOwn(learning, view) || Object.hasOwn(learning, selectedView)
        || view === "folders" || selectedView === "folders"))) {
      $("#search").value = "";
    }
    selectedView = view;
    selectedFolder = folderId;
    recordDoc = nextDoc;
    pendingScroll = undefined;
    if (phone.matches || Object.hasOwn(learning, view)) window.scrollTo(0, 0);
    if (!replace) lastHistoryPosition = ++historyPosition;
    saveLibraryLocation(replace ? "replaceState" : "pushState");
    updateHistoryButtons();
  }
  await refreshLibrary();
}

function chooseFolder(id) { return openLibraryLocation("all", id); }

async function loadDocuments(more = false) {
  const current = ++generation;
  clearTimeout(parseTimer);
  const search = $("#search").value.trim();
  const scope = JSON.stringify([selectedView, selectedFolder, recordDoc?.id, search]);
  if (scope !== documentScope) {
    documentScope = scope;
    documents = [];
    renderRegions({ documents: null });
    updatePageView({ more: false, searchSummary: undefined });
    more = false;
  }
  updatePageView({ query: search });
  const records = Object.hasOwn(learning, selectedView);
  if (!records) {
    const prompt = selectedView === "folders" ? "搜索文件夹" : "搜索文件名或正文";
    $("#search").placeholder = prompt;
    $("#search").setAttribute("aria-label", prompt);
  }
  if (selectedView === "folders") {
    updatePageView({ searchSummary: search && "搜索结果 · " + search });
    const previews = await api("/folders/previews").catch(() => null);
    if (generation === current) updatePageView({ previews });
    return;
  }
  const query = new URLSearchParams({ offset: more ? documents.length : 0 });
  if (recordDoc) query.set("documentId", recordDoc.id);
  if (!records) query.set("view", selectedView);
  if (selectedFolder) query.set("folderId", selectedFolder);
  if (search) query.set("q", search);
  if (!documents.length) renderRegions({ documents: <p className="empty">正在加载…</p> });
  let rows;
  try {
    rows = await api(records ? `/learning/${selectedView}?${query}` : `/documents?${query}`);
  } catch (error) {
    if (generation !== current) return;
    if (documents.length) throw error;
    renderRegions({ documents: <div className="empty" role="alert">
      暂时无法加载。 <Action run={refreshLibrary}>重新加载</Action>
    </div> });
    return;
  }
  if (generation !== current) return;
  documents = more ? [...documents, ...rows] : rows;
  if (documents.some(doc => ["queued", "running"].includes(doc.parseState))) {
    parseTimer = setTimeout(() => {
      if (!$("#workspace").hidden) loadDocuments().catch(error => notice(error.message, true));
    }, 2000);
  }
  updatePageView({ more: rows.length === 100 });
  renderDocuments(search);
}

function renderDocuments(search = $("#search").value.trim()) {
  // A resize can land between choosing a new destination and receiving its rows.
  if (documentScope !== JSON.stringify([selectedView, selectedFolder, recordDoc?.id, search])) return;
  if (Object.hasOwn(learning, selectedView)) {
    updatePageView({ coverView: false, searchSummary: "" });
    const open = row => {
      if (documentScope !== JSON.stringify([selectedView, selectedFolder, null, $("#search").value.trim()])) return;
      openLibraryLocation(selectedView, null, false, { id: row.documentId, name: row.name })
        .catch(error => notice(error.message, true));
    };
    renderRegions({ documents: <LearningList view={selectedView} rows={documents} search={search}
      detail={Boolean(recordDoc)} open={open} /> });
    return;
  }
  const mobile = phone.matches;
  const iconView = selectedView === "favorites";
  const coverView = !iconView && !search && (mobile ? !listLayout : selectedView === "all" && !selectedFolder);
  const searchSummary = search && (documents.length ?
    `已显示 ${documents.length} 份匹配文档，点击正文片段定位原文。` : "搜索文件名和已解析正文。文档解析完成后即可搜索正文。");
  updatePageView({ coverView, searchSummary });
  const emptyText = {
    favorites: "这里还没有收藏。在文档列表或阅读页点击星标即可收藏。",
    all: "这里还没有文档。上传一份，开始整理你的资料。" };
  renderRegions({ documents: documents.length ?
    documents.map(doc => <DocumentRow key={doc.id} doc={doc} mobile={mobile} iconView={iconView} coverView={coverView} search={search} />) :
    <p className="empty">{search ? "没有找到匹配的文档。" : emptyText[selectedView]}</p> });
}

function ReadingSummary({ doc }) {
  const value = Number.isFinite(doc.readingPercent) ? Math.max(0, Math.min(100, doc.readingPercent)) : 0;
  const last = new Date(doc.lastReadAt);
  return (
    <div className="reading-summary">
      <progress max={100} value={value} aria-label="阅读进度" title="按上次保存的原文位置估算" />
      {doc.lastReadAt && <span className="reading-percent">进度 {value}%</span>}
      {doc.lastReadAt && Number.isFinite(last.getTime()) ?
        <time dateTime={last.toISOString()} title={new Intl.DateTimeFormat("zh-CN", { dateStyle: "full", timeStyle: "long" }).format(last)}>
          上次阅读：{new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(last)}
        </time> : <span className="last-read">尚未阅读</span>}
      {doc.readingVersionId && doc.readingVersionId !== doc.currentVersionId && <span className="reading-updated">原文已更新</span>}
    </div>
  );
}

function Download({ doc }) {
  const link = useRef(null);
  useLayoutEffect(() => {
    configureDownload(link.current, { href: `/api/v1/documents/${doc.id}/file`, filename: doc.name, label: "下载", compact: true });
  }, [doc.id, doc.name]);
  return <a ref={link} className="action-pill"><ArrowDownToLine size={14} /><span className="download-label" aria-live="polite">下载</span></a>;
}

const deleting = new Set();

async function deleteDocument(doc) {
  if (deleting.has(doc.id)) return;
  deleting.add(doc.id);
  try {
    await api(`/documents/${doc.id}?revision=${doc.revision}`, { method: "DELETE" });
    notice(`已删除「${doc.name}」。`);
    await loadDocuments();
  } catch (error) {
    notice(error.message, true);
  } finally {
    deleting.delete(doc.id);
  }
}

function DocumentActions({ doc, iconView }) {
  const FavoriteButton = favorites.FavoriteButton;
  return (
    <div className="actions" role="group" aria-label={`操作「${doc.name}」`}>
      <div className="pill-actions">
        {!iconView && <FavoriteButton doc={doc} compact />}
        <button className="action-pill" type="button" onClick={event => {
          const menu = event.currentTarget.closest("details");
          if (menu) menu.open = false;
          openFolders({ doc });
        }}><FolderPlus size={14} /><span>加入文件夹</span></button>
        {selectedFolder && <Action className="action-pill" run={async () => {
          await request("DELETE", `/folders/${selectedFolder}/documents/${doc.id}`);
          await loadDocuments();
          notice("已移出文件夹，文档仍在资料库中。");
        }}><FolderMinus size={14} /><span>移出文件夹</span></Action>}
        <Download doc={doc} />
        <Action className="action-pill" run={async () => {
          const name = prompt("文档名称", doc.name);
          if (!name || name === doc.name) return;
          await api(`/documents/${doc.id}`, json("PATCH", { name, folderId: doc.folderId, revision: doc.revision }));
          await loadDocuments();
        }}><PencilLine size={14} /><span>重命名</span></Action>
      </div>
      <HoldButton name={doc.name} onHold={() => deleteDocument(doc)} />
    </div>
  );
}

function DocumentRow({ doc, mobile, iconView, coverView, search }) {
  const parsing = { queued: "等待解析", running: "正在解析", ready: "可阅读", failed: "解析失败" }[doc.parseState] || "等待解析";
  const size = doc.byteSize < 1024 ? `${doc.byteSize} B` : `${new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(doc.byteSize / 1024)} KB`;
  const hasHits = Boolean(doc.bodyHits?.length);
  const url = hasHits ? hitUrl(doc, doc.bodyHits[0], search) : `/read/${doc.id}`;
  return (
    <article className="document">
      {!iconView && !coverView && <span className="file-emblem" aria-hidden="true" data-format={doc.format}>{doc.format.toUpperCase()}</span>}
      <div>
        <h2><DocumentLink doc={doc} onDelete={() => deleteDocument(doc)} href={url}
          aria-label={coverView ? doc.name : undefined} title={mobile ? doc.name : `${doc.name} · 拖到垃圾篓删除`}>
          {coverView ? <DocumentCover item={doc} /> : iconView ? <>
            <span className="favorite-document-paper" aria-hidden="true">{doc.format.toUpperCase()}</span>
            <span className="favorite-document-title">{doc.name}</span>
          </> : doc.name}
        </DocumentLink></h2>
        {iconView ? doc.parseState !== "ready" && <p>{parsing}</p> :
          <>{mobile && coverView ? (doc.parseState !== "ready" && <p>{parsing}</p>) :
            <p>{!coverView && `${doc.format.toUpperCase()} · `}{size} · {parsing}</p>}
            <ReadingSummary doc={doc} /></>}
        {hasHits ? <BodyHits doc={doc} search={search} /> : doc.nameMatched && <p className="name-match">文件名匹配</p>}
        {doc.parseState === "failed" && doc.parseError && <p>{doc.parseError}</p>}
      </div>
      {iconView && <favorites.FavoriteButton doc={doc} />}
      {(mobile || iconView || coverView) ? <details className="favorite-document-menu" name="document-actions">
        <summary aria-label={`操作「${doc.name}」`}>⋯</summary>
        <DocumentActions doc={doc} iconView={iconView} />
      </details> : <DocumentActions doc={doc} />}
    </article>
  );
}

async function upload(files) {
  if (!files.length || uploading) return;
  uploading = true;
  clearTimeout(uploadResetTimer);
  const input = $("#file-input");
  const button = $("#upload");
  const label = button.querySelector(".upload-text");
  const setLabel = text => {
    if (label.textContent !== text) label.textContent = text;
    if (button.getAttribute("aria-label") !== text) button.setAttribute("aria-label", text);
  };
  input.disabled = true;
  button.disabled = true;
  button.dataset.state = "sliding";
  button.setAttribute("aria-busy", "true");
  button.style.setProperty("--upload-progress", "0%");
  setLabel("上传中…");
  let progressLabel = "上传中…";
  const motion = button.querySelector(".upload-truck").getAnimations();
  const slide = Promise.allSettled(motion.map(animation => animation.finished)).then(() => {
    if (button.dataset.state === "sliding") {
      button.dataset.state = "waiting";
      setLabel(progressLabel);
    }
  });
  let completed = 0;
  const destination = selectedFolder;
  try {
    for (const file of files) {
      if (file.size > 50 * 1024 * 1024) throw new Error(`${file.name} 超过 50 MB。`);
      notice(`正在上传 ${file.name}`);
      const form = new FormData();
      form.set("file", file);
      if (destination) form.set("folderId", destination);
      await uploadFile(form, ratio => {
        const percent = Math.min(100, Math.floor((completed + ratio) / files.length * 100));
        button.style.setProperty("--upload-progress", `${percent}%`);
        progressLabel = percent === 100 ? "正在保存…" : `上传中 ${percent}%`;
        if (button.dataset.state === "waiting") setLabel(progressLabel);
      });
      completed++;
    }
    await slide;
    button.dataset.state = "done";
    setLabel("上传完成");
    notice(`已上传 ${completed} 份文档。`);
    uploadResetTimer = setTimeout(() => {
      button.dataset.state = "idle";
      setLabel("上传文件");
    }, 2200);
  } catch (error) {
    button.dataset.state = "failed";
    setLabel("重新上传");
    notice(`${error.message} 已完成 ${completed} 份。`, true);
  }
  finally {
    uploading = false;
    input.disabled = false;
    input.value = "";
    button.disabled = false;
    button.removeAttribute("aria-busy");
    button.style.removeProperty("--upload-progress");
    if (!$("#workspace").hidden) await loadDocuments().catch(error => notice(error.message, true));
  }
}

function uploadFile(form, progress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", "/api/v1/documents");
    bindUpload(request);
    request.setRequestHeader(csrf.headerName, csrf.token);
    request.responseType = "json";
    request.timeout = 180_000;
    request.upload.onprogress = event => { if (event.lengthComputable) progress(event.loaded / event.total); };
    request.onload = () => {
      if (request.status === 401) showAuth();
      if (request.status >= 200 && request.status < 300) resolve();
      else reject(new Error(request.response?.error || "上传失败，请重试。"));
    };
    request.onerror = request.ontimeout = request.onabort = () => reject(new Error("上传连接中断，请重试。"));
    request.send(form);
  });
}

$("#all-documents").addEventListener("click", () => chooseFolder(null).catch((error) => notice(error.message, true)));
$("#all-favorites").addEventListener("click", () => navigate("favorites"));
const currentFolder = () => folders.find(folder => folder.id === selectedFolder);
$("#pin-folder").addEventListener("click", async event => {
  const folder = currentFolder();
  if (!folder) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await request("PUT", `/folders/${folder.id}/star`, { starred: !folder.starred });
    await refreshLibrary();
  } catch (error) {
    notice(error.message, true);
  } finally {
    button.disabled = false;
  }
});
$("#manage-folder").addEventListener("click", () => openFolders({ folder: currentFolder() }));
$("#add-documents").addEventListener("click", () => openFolders({ folder: currentFolder(), picking: true }));
$("#refresh").addEventListener("click", () => refreshLibrary().catch((error) => notice(error.message, true)));
$("#load-more").addEventListener("click", () => loadDocuments(true).catch((error) => notice(error.message, true)));
document.addEventListener("pointerdown", event => {
  const menu = document.querySelector(".favorite-document-menu[open]");
  if (menu && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener("keydown", event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" &&
      document.querySelector(".learning-search") && !document.querySelector("dialog:modal")) {
    event.preventDefault();
    $("#search").focus();
  }
});
document.addEventListener("input", event => {
  if (event.target.id !== "search") return;
  ++generation;
  saveLibraryLocation();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadDocuments().catch(error => notice(error.message, true)), 200);
});
$("#new-folder").addEventListener("click", () => openFolders());
$("#file-input").addEventListener("change", (event) => upload([...event.target.files]));
$("#upload").addEventListener("click", () => $("#file-input").click());
for (const type of ["dragenter", "dragover"]) $("#drop-area").addEventListener(type, (event) => {
  event.preventDefault();
  if (selectedView === "all") $("#drop-area").classList.add("dragging");
});
$("#drop-area").addEventListener("dragleave", () => $("#drop-area").classList.remove("dragging"));
$("#drop-area").addEventListener("drop", (event) => {
  event.preventDefault();
  $("#drop-area").classList.remove("dragging");
  if (selectedView === "all") upload([...event.dataTransfer.files]);
});
window.addEventListener("dragover", (event) => event.preventDefault());
window.addEventListener("drop", (event) => event.preventDefault());
function restoreHistory() {
  if (!accountId || $("#workspace").hidden) return;
  clearTimeout(searchTimer);
  restoreLibraryLocation(history.state);
  refreshLibrary().catch(error => notice(error.message, true));
}
window.addEventListener("popstate", restoreHistory);
window.addEventListener("pagehide", () => { if (phone.matches) saveLibraryLocation(); });
window.addEventListener("pageshow", event => { if (event.persisted) restoreHistory(); });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && !$("#workspace").hidden) refreshLibrary().catch(error => notice(error.message, true));
});

try { await refreshCsrf(); await showLibrary(); }
catch (error) { notice("暂时无法连接资料库，请稍后刷新。", true); }
