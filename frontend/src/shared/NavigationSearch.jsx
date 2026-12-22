import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import { Search, X } from "lucide-react";

const expandedWidth = 212;

export function NavigationSearch({ enabled, inputId, controls, onQueryChange, onExpandedChange, children, autoOpen = false }) {
  const [engaged, setEngaged] = useState(autoOpen);
  const root = useRef(null);
  const trigger = useRef(null);
  const field = useRef(null);
  const focusPending = useRef(autoOpen);
  const reducedMotion = useReducedMotion();
  const expanded = enabled && engaged;
  const enter = reducedMotion ? { duration: 0 } : { duration: 0.3, ease: "easeOut" };

  function close() {
    focusPending.current = false;
    setEngaged(false);
    onExpandedChange?.(false);
  }

  useLayoutEffect(() => {
    if (expanded && focusPending.current) {
      field.current?.focus({ preventScroll: true });
      focusPending.current = false;
    }
  }, [expanded]);

  useEffect(() => {
    if (!enabled) {
      close();
      return;
    }
    function shortcut(event) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k" ||
          document.querySelector("dialog:modal")) return;
      event.preventDefault();
      open();
    }
    function dismiss(event) {
      if (!root.current?.contains(event.target)) close();
    }
    window.addEventListener("keydown", shortcut);
    document.addEventListener("pointerdown", dismiss);
    return () => {
      window.removeEventListener("keydown", shortcut);
      document.removeEventListener("pointerdown", dismiss);
    };
  }, [enabled, expanded, onExpandedChange]);

  function open() {
    if (!enabled) return;
    setEngaged(true);
    onExpandedChange?.(true);
    if (expanded && field.current) field.current.focus({ preventScroll: true });
    else focusPending.current = true;
  }

  const shortcutLabel = /Mac|iPad|iPhone/.test(navigator.platform) ? "⌘ K" : "Ctrl K";
  return <motion.div className="home-search" style={{ "--search-expanded-size": `${expandedWidth}px` }}
    ref={root} role="search" aria-label="站内搜索"
    onBlur={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) close();
    }}
    onKeyDown={event => {
      if (event.key !== "Escape" || !expanded) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      trigger.current.focus({ preventScroll: true });
    }}>
    <motion.div className="home-search-capsule" data-expanded={expanded ? "" : undefined}
      data-disabled={!enabled ? "" : undefined} initial={false}
      animate={{ width: expanded ? expandedWidth : 44 }}
      transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 200, damping: 29 }}
      onClick={open}>
      <button ref={trigger} className="home-search-trigger" type="button" aria-label="搜索"
        aria-expanded={expanded} aria-controls={controls ?? inputId} aria-keyshortcuts="Meta+K Control+K"
        disabled={!enabled} onClick={event => { event.stopPropagation(); open(); }}>
        <motion.span animate={{ scale: expanded ? 1.08 : 1 }}
          transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 205, damping: 26 }}>
          <Search size={20} strokeWidth={2.2} aria-hidden="true" />
        </motion.span>
      </button>
      <motion.div className="home-search-input" inert={!expanded} aria-hidden={!expanded}
        initial={false} animate={{ opacity: expanded ? 1 : 0, x: expanded ? 0 : -8 }} transition={enter}>
        <input ref={field} id={inputId} type="search" aria-label="搜索文件名或正文"
          placeholder="搜文档名或正文" maxLength={255} onInput={event => onQueryChange?.(event.currentTarget.value)} />
        <button type="button" className="home-search-clear" aria-label="清除搜索"
          onClick={event => {
            event.stopPropagation();
            field.current.value = "";
            field.current.dispatchEvent(new Event("input", { bubbles: true }));
            field.current.focus();
          }}>
          <X size={13} strokeWidth={2.5} aria-hidden="true" />
        </button>
        <kbd className="home-search-shortcut" aria-hidden="true">{shortcutLabel}</kbd>
      </motion.div>
    </motion.div>
    {children}
  </motion.div>;
}
