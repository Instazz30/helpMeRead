import DocumentTabs from "./DocumentTabs.jsx";
import ConversationHistory from "./ConversationHistory.jsx";
import ConversationBar from "./ConversationBar.jsx";
import { Library, X, ChevronsUpDown, Tag, ArrowLeft, Eraser, Highlighter, ListTodo, Download, ListTree, MessageSquare, Search, SlidersHorizontal } from "lucide-react";
import { markerColors } from "./highlights.js";
import { updatePageView, usePageView } from "../shared/page.jsx";

function ReaderHeader({ current, open }) {
  return (
    <header className="app-header">
      <button type="button" className="brand" id="open-file"><Library size={18} aria-hidden="true" />helpMeRead</button>
      <div className="active-file">
        <span className="file" id="file-name">样本均值与方差.pdf</span>
        <span id="file-kind" hidden></span>
        <button type="button" className="quiet" id="reader-back" aria-label="返回上一步" data-tooltip="返回上一步" disabled>
          <ArrowLeft size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="toolbar" role="group" aria-label="阅读工具">
        <div id="markdown-views" role="group" aria-label="阅读与编辑" hidden>
          <span className="mode-pill" aria-hidden="true"></span>
          <canvas className="mode-canvas" aria-hidden="true"></canvas>
          <button type="button" id="markdown-read" className="mode-option" aria-pressed="true" aria-controls="reader"><span>阅读</span></button>
          <button type="button" id="markdown-source" className="mode-option" aria-pressed="false" aria-controls="markdown-edit-pane"><span>编辑</span></button>
          <button type="button" id="markdown-preview" aria-label="边阅读边编辑" className="mode-option" aria-pressed="false" aria-controls="markdown-edit-pane markdown-preview-pane"><span className="preview-long">边阅读边编辑</span><span className="preview-short">对照</span></button>
        </div>
        <button type="button" id="toggle-outline" className="quiet" aria-controls="outline" aria-expanded="false" aria-label="目录" data-tooltip="展开或收起目录"><ListTree size={18} aria-hidden="true" /></button>
        <button type="button" aria-label="查找" id="open-find" className="quiet" aria-controls="find-bar" aria-expanded="false" data-tooltip="查找正文（⌘/Ctrl+F）" disabled><Search size={18} aria-hidden="true" /></button>
        <details id="view-settings">
          <summary className="quiet" aria-label="阅读设置" data-tooltip="阅读设置"><SlidersHorizontal size={18} aria-hidden="true" /></summary>
          <div className="settings-menu">
            <label htmlFor="reader-theme">主题</label>
            <select id="reader-theme" defaultValue="system">
              <option value="system">跟随系统</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
            <label htmlFor="reader-size">正文字号</label>
            <select id="reader-size" defaultValue="17">
              <option value="15">小</option>
              <option value="17">标准</option>
              <option value="19">大</option>
              <option value="21">特大</option>
            </select>
            <label htmlFor="reader-width">正文宽度</label>
            <select id="reader-width" defaultValue="standard">
              <option value="compact">窄</option>
              <option value="standard">标准</option>
              <option value="wide">宽</option>
            </select>
            <span id="zoom-label">正文缩放</span>
            <div id="document-zoom" role="group" aria-labelledby="zoom-label">
              <button type="button" className="quiet" id="zoom-out" aria-label="缩小正文" title="缩小正文（⌘/Ctrl −）">−</button>
              <button type="button" className="quiet" id="zoom-reset" aria-label="恢复正文原始大小" title="恢复 100%（⌘/Ctrl 0）">100%</button>
              <button type="button" className="quiet" id="zoom-in" aria-label="放大正文" title="放大正文（⌘/Ctrl +）">+</button>
            </div>
            <a id="download" href="/sample.pdf" download="样本均值与方差.pdf"><Download aria-hidden="true" size={15} /> <span className="download-label" aria-live="polite">下载原件</span></a>
            <p id="reading-settings-status" role="status"></p>
            <p id="reading-settings-format-note" hidden>PDF 保留原文字号，阅读宽度按屏幕适配。</p>
            <button type="button" id="retry-reading-settings" className="quiet" hidden>重试同步</button>
          </div>
        </details>
        <button type="button" id="toggle-assistant" className="quiet" aria-controls="assistant" aria-expanded="true" aria-label="助手" data-tooltip="展开或收起阅读助手"><MessageSquare size={18} aria-hidden="true" /></button>
        <span id="reader-favorite" style={{ display: "contents" }} />
      </div>
      <DocumentTabs current={current} open={open} />
      <input id="pdf-file" type="file" accept=".pdf,.md,.markdown,.docx" hidden />
      <progress id="reading-progress" max="100" value={0} aria-label="阅读进度"></progress>
    </header>
  );
}

function DocumentOutline() {
  return (
    <nav id="outline" aria-label="文档目录">
      <div className="outline-head">
        <h2>目录</h2><span id="reading-position"></span>
      </div>
      <div id="outline-items" hidden></div>
      <p id="outline-empty" hidden>这份文档没有章节标题。</p>
      <footer id="document-stats"></footer>
    </nav>
  );
}

function ReadingPane({ notice, error, retryParse }) {
  return (
    <div className="reading-pane">
      <section id="reader" tabIndex="0" aria-label="文档阅读区">
        <div id="note-layer" />
        <div id="pages"></div>
      </section>
      <section id="markdown-edit-pane" aria-label="Markdown 编辑区" hidden>
        <div className="editor-shell">
          <div className="editor-bar">
            <label htmlFor="markdown-text">Markdown 编辑</label>
            <span id="markdown-state" role="status"></span>
            <select id="markdown-example" aria-label="插入示例" defaultValue="">
              <option value="" disabled>插入示例</option>
            </select>
            <button type="button" id="markdown-save" className="primary" title="保存（⌘/Ctrl+S）">保存</button>
          </div>
          <textarea id="markdown-text" spellCheck="false" autoCorrect="off" autoCapitalize="off"
            aria-describedby="markdown-state" wrap="soft"></textarea>
        </div>
      </section>
      <section id="markdown-preview-pane" aria-label="Markdown 实时预览区" hidden>
        <div className="editor-bar">
          <h2>预览</h2><span id="markdown-preview-state" role="status"></span>
        </div>
        <div id="markdown-preview-content" tabIndex="0" aria-label="草稿预览"></div>
      </section>
      <div id="revision-notice" hidden>
        <span>正在查看此文档的旧版</span>
        <button type="button" id="latest-version" className="quiet">返回最新版</button>
      </div>
      <output id="zoom-feedback" aria-label="正文缩放比例" hidden />
      <p id="reader-notice" role="status" hidden={!notice} data-error={error ? "" : undefined}>{notice} {retryParse && <button type="button" onClick={retryParse}>重试解析</button>}</p>
      <div id="find-bar" role="search" aria-label="文档内查找" hidden>
        <span className="search-lens" aria-hidden="true"></span>
        <input id="find-query" type="search" aria-label="查找正文" placeholder="查找正文" autoComplete="off" maxLength="120" />
        <span id="find-count" aria-live="polite"></span>
        <button type="button" className="quiet" id="find-previous" aria-label="上一处" title="上一处（Shift+Enter）" disabled>‹</button>
        <button type="button" className="quiet" id="find-next" aria-label="下一处" title="下一处（Enter）" disabled>›</button>
        <button type="button" className="quiet" id="close-find" aria-label="关闭查找">×</button>
      </div>
    </div>
  );
}

function DocumentChat({ hidden, quoted, questionHint = "问原文、了解概念或查资料", questionUnavailable = true, generating, conversation }) {
  const sendLabel = generating ? "停止生成" : "发送消息";
  return (
    <section hidden={hidden} id="document-chat" aria-labelledby="chat-title">
      <ConversationBar state={conversation || {}} disabled={!conversation || questionUnavailable || generating} />
      <div id="chat-messages" role="log" aria-label="对话记录" aria-live="polite" tabIndex="0" />
      <form id="chat-form" data-generating={generating ? "" : undefined}>
        <div id="chat-selection" hidden={!quoted}>
          <div className="chat-selection-head"><span>选中的原文</span><button type="button" id="remove-chat-selection" disabled={generating} className="quiet" aria-label="移除选区">×</button></div>
          <blockquote id="chat-selection-text">{quoted}</blockquote>
        </div>
        <label className="visually-hidden" htmlFor="chat-question">向阅读助手提问</label>
        <textarea id="chat-question" maxLength="1000" rows="2" required placeholder={questionHint} disabled={questionUnavailable || generating}></textarea>
        <div className="chat-compose-actions">
          <button id="chat-send" type={generating ? "button" : "submit"} className="primary" aria-label={sendLabel} title={sendLabel} disabled={questionUnavailable}>
            <svg className="chat-send-arrow" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
              <path d="M12 19V5m-6 6 6-6 6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <svg className="chat-send-stop" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">
              <rect x="5" y="5" width="14" height="14" rx="2" />
            </svg>
          </button>
        </div>
      </form>
    </section>
  );
}

const panels = [
  ["chat", "助手", MessageSquare, "document-chat qa-records"],
  ["anchor", "标记", Highlighter, "anchor-records"],
  ["todo", "待办", ListTodo, "todo-records"],
];

function ReadingAssistant({ view }) {
  const current = view.sidebarPanel || "chat";
  const active = current === "qa" ? "chat" : current;
  return (
    <aside id="assistant" data-panel={current} aria-label="阅读助手与阅读记录">
      <div className="sheet-controls">
        <button type="button" className="quiet" id="sheet-size" aria-label="展开助手" aria-expanded="false">
          <ChevronsUpDown aria-hidden="true" size={18} />
        </button>
        <button type="button" id="sheet-grip" aria-label="切换助手高度"><span /></button>
        <button type="button" className="quiet" id="sheet-close" aria-label="收起助手"><X aria-hidden="true" size={19} /></button>
      </div>
      <div className="panel-switch" role="group" aria-label="侧栏面板">
        {panels.map(([key, label, Icon, controls]) => <button key={key} type="button"
          aria-pressed={active === key} aria-controls={controls} onClick={() => updatePageView({ sidebarPanel: key })}>
          <Icon aria-hidden="true" size={16} strokeWidth={1.9} />{label}
        </button>)}
      </div>
      <DocumentChat {...view} hidden={current !== "chat"} />
      <button id="seam" className="quiet" disabled>查看跨页处 ↓</button>
      <p id="status" hidden={!view.status && !view.retryParse} role="status" data-error={view.error ? "" : undefined}>{view.status ?? "正在打开文档…"} {view.retryParse && <button type="button" onClick={view.retryParse}>重试解析</button>}</p>
      <p id="progress-sync" role="status" hidden></p>
      <div id="citations" aria-label="阅读记录">
        <section hidden={current !== "todo"} id="todo-records" className="record-section" data-record-kind="todo">
          <div className="record-heading">
            <span>阅读待办</span>
            <span className="todo-summary-progress">
              <progress id="todo-progress" max="1" value={0} aria-hidden="true" hidden></progress>
              <span className="todo-remaining">待完成 <span id="todo-count" className="record-count">0</span></span>
            </span>
          </div>
          <div id="todo-selection" hidden>
            <div className="todo-selection-head"><span>关联的原文</span><button id="todo-cancel-selection" className="quiet" type="button">取消关联</button></div>
            <blockquote id="todo-selection-text"></blockquote>
          </div>
          <form id="todo-form">
            <label className="visually-hidden" htmlFor="todo-input">新增阅读待办</label>
            <input id="todo-input" type="text" maxLength="500" placeholder="添加阅读待办" required />
            <button type="submit" className="quiet todo-add" aria-label="添加待办">+</button>
          </form>
          <div id="todo-list" className="record-list"></div>
          <p className="record-empty" id="todo-empty">记录接下来要读、要查或要弄懂的内容。</p>
        </section>
        <section hidden={current !== "qa"} id="qa-records" className="record-section" data-record-kind="qa">
          {view.conversation && <ConversationHistory active={current === "qa"} key={view.conversation.key} state={view.conversation}
            disabled={view.generating || view.questionUnavailable} />}
        </section>
        <section hidden={current !== "anchor"} id="anchor-records" className="record-section" data-record-kind="anchor">
          <div id="anchor-list" className="record-list"></div>
        </section>
      </div>
      <div hidden={current !== "anchor"}><details id="details" hidden>
        <summary>原文位置</summary>
        <p id="anchor-label"></p>
        <table>
          <thead><tr><th id="source-unit">页</th><th>文本条目</th><th>UTF-16 范围</th></tr></thead>
          <tbody id="source-ranges" />
        </table>
      </details></div>
    </aside>
  );
}

export function ReaderPage() {
  const view = usePageView();
  return (
    <>
      <ReaderHeader current={view.documentTab} open={view.openTab} />
      <main id="workspace">
        <DocumentOutline />
        <ReadingPane notice={view.notice} error={view.error} retryParse={view.retryParse} />
        <ReadingAssistant view={view} />
      </main>
      <div id="drop-hint" hidden>松开以打开文档</div>
      <div id="selection-menu" role="group" aria-label="选区操作" hidden>
        <div className="selection-actions">
          <button id="ask-selection">问这里</button><button id="explain">解释</button>
          <button id="add-highlight" aria-expanded="false" aria-controls="marker-palette">
            <Highlighter aria-hidden="true" size={15} />添加高光
          </button>
          <button id="add-note"><Tag aria-hidden="true" size={14} />注释</button>
          <button id="add-selection-todo">添加待办</button>
        </div>
        <div id="marker-palette" role="group" aria-label="高光颜色" hidden>
          {Object.entries(markerColors).map(([color, name]) =>
            <button type="button" key={color} data-marker={color} title={name} aria-label={name}><span /></button>)}
          <button type="button" data-marker="" aria-label="清除高光" title="清除高光"><Eraser size={17} /></button>
        </div>
      </div>
      <div id="note-editor-host" />
    </>
  );
}
