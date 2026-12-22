import { useRef } from "react";
import { FolderTile } from "./FolderGallery.jsx";

const tabs = [["all", "全部文档"], ["folders", "文件夹"], ["favorites", "我的收藏"]];

export function LibraryTabs({ active, navigate }) {
  return <div className="library-tabs" role="tablist" aria-label="资料库分类">
    {tabs.map(([key, label], i) => <button type="button" key={key} id={"tab-" + key}
      role="tab" aria-selected={active === key} tabIndex={active === key ? 0 : -1}
      aria-controls="library-panel" onClick={() => navigate(key)} onKeyDown={event => {
        const next = { ArrowLeft: (i + 2) % 3, ArrowRight: (i + 1) % 3, Home: 0, End: 2 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        event.currentTarget.parentNode.children[next].focus();
        navigate(tabs[next][0]);
      }}>{label}</button>)}
  </div>;
}

export function useTabSwipe(active, navigate) {
  const start = useRef(null);
  return {
    onTouchStart(event) {
      const point = event.touches[0];
      start.current = null;
      if (!active || event.touches.length !== 1 || point.clientX < 28 || point.clientX > innerWidth - 28 ||
          event.target.closest("input, textarea, select, details, .toolbar, #upload-controls")) return;
      start.current = { x: point.clientX, y: point.clientY, scrollY, active };
    },
    onTouchCancel() { start.current = null; },
    onTouchEnd(event) {
      const origin = start.current;
      start.current = null;
      if (!origin || origin.active !== active || Math.abs(scrollY - origin.scrollY) > 8) return;
      const dx = event.changedTouches[0].clientX - origin.x;
      const dy = event.changedTouches[0].clientY - origin.y;
      if (Math.abs(dx) < Math.max(54, Math.abs(dy) * 1.6)) return;
      const next = tabs[tabs.findIndex(([key]) => key === active) - Math.sign(dx)];
      if (next) navigate(next[0]);
    },
  };
}

export function FolderBrowser({ folders, previews, navigateFolder, query }) {
  const byFolder = new Map(previews?.map(item => [item.folderId, item]));
  const visible = folders.filter(folder => folder.name.toLowerCase().includes(query.toLowerCase()));
  return <div id="folder-browser" className="favorite-gallery-grid">
    {visible.map(folder => <FolderTile key={folder.id} folder={folder} loaded={!!previews} preview={byFolder.get(folder.id)}
      idPrefix="storage-folder" open={() => navigateFolder(folder.id)} />)}
    {!visible.length && <p className="empty">{query ? "没有找到匹配的文件夹。" : "还没有文件夹。点击上方的新建文件夹按钮开始整理。"}</p>}
  </div>;
}
