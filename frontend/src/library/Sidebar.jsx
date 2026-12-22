import { createContext, useContext, useEffect, useState } from "react";
import { LayoutGroup, MotionConfig } from "framer-motion";
import { PanelLeft } from "lucide-react";

const SidebarContext = createContext(null);
const useSidebar = () => useContext(SidebarContext);

export function SidebarProvider({ enabled, children }) {
  const [open, setOpen] = useState(true);
  useEffect(() => {
    if (!enabled) {
      setOpen(true);
      return;
    }
    function shortcut(event) {
      if (event.defaultPrevented || document.querySelector("dialog:modal")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        if (!event.repeat) setOpen(value => !value);
      } else if (event.key === "Escape" && open &&
          event.target.closest?.("#library-sidebar, [aria-controls='library-sidebar']")) {
        event.preventDefault();
        setOpen(false);
        document.querySelector("[aria-controls='library-sidebar']")?.focus();
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [enabled, open]);

  return <SidebarContext.Provider value={{ open: enabled && open, setOpen }}>{children}</SidebarContext.Provider>;
}

export function SidebarTrigger() {
  const { open, setOpen } = useSidebar();
  const label = open ? "收起侧栏" : "展开侧栏";
  return <button type="button" className="home-icon" aria-label={label} title={label}
    aria-expanded={Boolean(open)} aria-controls="library-sidebar" onClick={() => setOpen(value => !value)}><PanelLeft /></button>;
}

export function Sidebar({ children }) {
  const { open } = useSidebar();

  return <aside id="library-sidebar" aria-label="资料库导航" hidden={!open}>
    <MotionConfig reducedMotion="user"><LayoutGroup id="library-dock">
      {children}
    </LayoutGroup></MotionConfig>
  </aside>;
}
