import { useRef, useState, useSyncExternalStore } from "react";
import { ChartNoAxesColumn, Folder, House, Library, Menu, PanelLeft, Star, X } from "lucide-react";
import { learning } from "./learning.js";
import { openLibrary } from "./library-intent.js";

export const phone = matchMedia("(max-width: 700px)");
function subscribe(listener) {
  phone.addEventListener("change", listener);
  return () => phone.removeEventListener("change", listener);
}
export const usePhone = () => useSyncExternalStore(subscribe, () => phone.matches);

export function NavigationDrawer({ account, navigate, current = "home" }) {
  const dialog = useRef(null);
  const [open, setOpen] = useState(false);
  function select(action) {
    dialog.current.close();
    if (navigate) navigate(action);
    else openLibrary(account.id, action);
  }
  const items = [
    ["all", "资料库", Library], ["folders", "文件夹", Folder], ["favorites", "我的收藏", Star],
  ];
  return <>
    <button type="button" className="home-icon drawer-trigger" aria-label="展开侧栏" aria-controls="home-sidebar"
      aria-expanded={open} onClick={() => { dialog.current.showModal(); setOpen(true); }}>
      <Menu className="drawer-mobile-icon" /><PanelLeft className="drawer-desktop-icon" />
    </button>
    <dialog id="home-sidebar" className="home-sidebar" ref={dialog} aria-label="侧栏" onClose={() => setOpen(false)}
      onClick={event => {
        if (event.target === dialog.current && event.clientX >= dialog.current.getBoundingClientRect().right) dialog.current.close();
      }}>
      <div className="drawer-title">helpMeRead
        <button type="button" className="home-icon" onClick={() => dialog.current.close()} aria-label="收起侧栏"><X /></button>
      </div>
      <nav aria-label="站点导航" onClick={event => { if (event.target.closest("a")) dialog.current.close(); }}>
        <a href="/" aria-current={current === "home" ? "page" : undefined}><House />首页</a>
        {items.map(([key, label, Icon]) => <button key={key} type="button"
          aria-current={current === key ? "page" : undefined} onClick={() => select(key)}><Icon />{label}</button>)}
        <h2>学习记录</h2>
        {Object.entries(learning).map(([key, { label, icon: Icon }]) =>
          <button key={key} type="button" aria-current={current === key ? "page" : undefined} onClick={() => select(key)}>
            <Icon />{label}</button>)}
        <a href="/#reading-calendar"><ChartNoAxesColumn />阅读足迹</a>
      </nav>
    </dialog>
  </>;
}
