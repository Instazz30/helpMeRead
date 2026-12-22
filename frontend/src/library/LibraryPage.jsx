import { ChartNoAxesColumn, ChevronLeft, Search, LayoutGrid, List, Folder, FolderPlus, Pin, PinOff, RefreshCw, Star, Upload } from "lucide-react";
import { learning } from "../shared/learning.js";
import { FolderBrowser, LibraryTabs, useTabSwipe } from "./MobileLibrary.jsx";
import LibraryHeader from "./LibraryHeader.jsx";
import { TrashLayer } from "./DocumentDrag.jsx";
import { DockButton } from "./DockButton.jsx";
import { Sidebar, SidebarProvider } from "./Sidebar.jsx";
import { usePageView } from "../shared/page.jsx";

function LibraryWorkspace({ signedIn, view = "all", folderId, folder, title = "全部文档",
    recordDoc, recordPrompt, previews, coverView, more, searchSummary, folders = [], navigateFolder, navigate, phone, toggleLayout, query = "" }) {
  const favorites = view === "favorites";
  const browsing = view === "folders";
  const records = Object.hasOwn(learning, view);
  const active = records ? null : folderId ? "folders" : view;
  const swipe = useTabSwipe(phone && active, navigate);
  return (
    <div id="workspace" className="workspace" hidden={!signedIn}>
      <Sidebar>
        <nav className="library-nav" aria-label="资料库">
          <DockButton id="all-documents" active={view === "all" && !folderId} label="全部文档" />
          <DockButton icon={Folder} label="文件夹" active={active === "folders"} onClick={() => navigate("folders")} />
        </nav>
        <nav className="favorites-nav" aria-label="收藏">
          <DockButton id="all-favorites" icon={Star} active={favorites} label="我的收藏" />
        </nav>
        <nav aria-label="学习记录">
          {Object.entries(learning).map(([key, { label, icon }]) =>
            <DockButton key={key} icon={icon} label={label} active={view === key} onClick={() => navigate(key)} />)}
          <DockButton icon={ChartNoAxesColumn} label="阅读足迹" onClick={() => location.assign("/#reading-calendar")} />
        </nav>
      </Sidebar>
      <main className="library-content" id="drop-area" data-view={view} {...swipe}>
        {phone && active && <LibraryTabs active={active} navigate={navigate} />}
        <div id="library-panel" role={phone && active ? "tabpanel" : undefined} aria-labelledby={phone && active ? "tab-" + active : undefined}>
          {recordDoc && <button className="learning-back" type="button" onClick={() => history.back()}>
            <ChevronLeft size={16} />{learning[view].label}</button>}
          <div className="library-heading">
            {phone && !recordDoc && (folderId || records) && <button className="library-parent" aria-label="返回上级"
              onClick={() => navigate(records ? "all" : active)}><ChevronLeft size={20} /></button>}
            <h1 id="folder-title" tabIndex="-1">{title}</h1>
            <div id="upload-controls" hidden={favorites || browsing || records}>
              <button type="button" id="upload" className="transfer-upload" aria-label="上传文件" data-state="idle">
                <span className="upload-scene" aria-hidden="true">
                  <span className="upload-package"><svg viewBox="0 0 24 24"><path d="m12 3 9 5v8l-9 5-9-5V8l9-5Zm-9 5 9 5 9-5m-9 5v8M7.5 5.5l9 5"/></svg></span>
                  <span className="upload-road"></span>
                  <span className="upload-truck"><span className="upload-trailer"></span><span className="upload-cab"></span><span className="upload-headlight"></span></span>
                  <span className="upload-meter"></span>
                </span>
                <span className="upload-caption">
                  <svg className="upload-check" aria-hidden="true" viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg>
                  <Upload className="upload-symbol" size={15} aria-hidden="true" /><span className="upload-text">上传文件</span>
                </span>
              </button>
            </div>
            <div className="toolbar">
              {phone && !records && !favorites && !browsing && !query && <button type="button" className="layout-switch"
                aria-label={coverView ? "切换为列表" : "切换为封面"} onClick={toggleLayout}>
                {coverView ? <List size={19} /> : <LayoutGrid size={18} />}</button>}
              <button type="button" id="new-folder" title="新建文件夹" aria-label="新建文件夹" hidden={records || favorites || !!folderId}>
                <FolderPlus size={16} aria-hidden="true" />
              </button>
              <button id="refresh" title="刷新" aria-label="刷新"><RefreshCw size={16} /></button>
              <button id="add-documents" hidden={!folder}>添加文档</button>
              <button id="pin-folder" type="button" hidden={!folder}>
                {folder?.starred ? <><PinOff size={14} />取消置顶</> : <><Pin size={14} />置顶</>}
              </button>
              <button id="manage-folder" hidden={!folder}>管理文件夹</button>
            </div>
            <input id="file-input" type="file" accept=".pdf,.md,.markdown,.docx" multiple hidden />
          </div>
          <div id="upload-hint" className="file-hint" hidden={favorites || browsing || records}>
            <p className="supported-formats" aria-label="我们支持 PDF、Markdown 和 Word">支持 <span id="format-reel" aria-hidden="true"><span className="reel-current">PDF</span><span>Markdown</span><span>Word</span></span><span className="format-static" aria-hidden="true">PDF · Markdown · Word</span></p>
            <span>可拖入文件，单个最大 50 MB</span>
          </div>
          {recordPrompt && <label className="learning-search">
            <Search size={18} aria-hidden="true" />
            <input id="search" type="search" aria-label={recordPrompt} placeholder={recordPrompt} maxLength={255} />
          </label>}
          <p id="search-summary" role="status" hidden={!searchSummary}>{searchSummary}</p>
          {browsing && <FolderBrowser folders={folders} previews={previews} navigateFolder={navigateFolder} query={query} />}
          <div id="documents" aria-live="polite" hidden={browsing} data-icon-view={favorites ? "" : undefined}
            data-cover-view={coverView ? "" : undefined}></div><button id="load-more" hidden={!more}>加载更多</button>
        </div>
      </main>
    </div>
  );
}

export function LibraryPage() {
  const view = usePageView();
  return (
    <SidebarProvider enabled={view.signedIn}>
      <div className="library-shell">
        <LibraryHeader {...view} />
      </div>
      <LibraryWorkspace {...view} />
      <TrashLayer />
      <p id="status" role="status" aria-live="polite" className={view.noticeError ? "error" : undefined}>{view.notice}</p>
      <div id="folder-dialog-host" />
    </SidebarProvider>
  );
}
