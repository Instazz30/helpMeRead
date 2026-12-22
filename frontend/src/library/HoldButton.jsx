import { useCallback, useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";

const holdTime = 2000;
export function HoldButton({ onHold, name }) {
  const timer = useRef(null);
  const active = useRef(null);
  const busy = useRef(false);
  const [phase, setPhase] = useState("idle");

  const cancel = useCallback(() => {
    if (active.current === null) return;
    clearTimeout(timer.current);
    active.current = null;
    setPhase("idle");
  }, []);
  useEffect(() => {
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, [cancel]);

  function start(source) {
    if (active.current !== null || busy.current) return;
    active.current = source;
    setPhase("holding");
    timer.current = setTimeout(async () => {
      active.current = null;
      busy.current = true;
      setPhase("submitting");
      try { await onHold(); }
      finally { busy.current = false; setPhase("idle"); }
    }, holdTime);
  }

  return <button type="button" className="hold-delete" data-phase={phase}
    style={{ "--hold-time": `${holdTime}ms` }}
    title={`长按 2 秒删除「${name}」，提前松开可取消`} aria-label={`长按 2 秒删除「${name}」`}
    aria-busy={phase === "submitting"} onBlur={cancel} onContextMenu={e => e.preventDefault()}
    onPointerDown={e => {
      if (!e.isPrimary || e.button !== 0) return;
      // WebKit's compatibility mousedown would otherwise move focus off the button.
      e.preventDefault();
      e.currentTarget.focus({ preventScroll: true });
      e.currentTarget.setPointerCapture(e.pointerId);
      start(e.pointerId);
    }}
    onPointerMove={e => {
      if (active.current !== e.pointerId) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) cancel();
    }}
    onPointerUp={e => { if (active.current === e.pointerId) cancel(); }}
    onLostPointerCapture={e => { if (active.current === e.pointerId) cancel(); }}
    onPointerCancel={cancel}
    onKeyDown={e => {
      if (e.key === "Escape") cancel();
      if (e.key !== " " && e.key !== "Enter") return;
      e.preventDefault();
      if (!e.repeat) start(e.key);
    }}
    onKeyUp={e => { if (active.current === e.key) { e.preventDefault(); cancel(); } }}>
    <span className="hold-fill" aria-hidden="true" />
    <span className="hold-label"><Trash2 size={14} />{phase === "submitting" ? "删除中…" : "长按删除"}</span>
  </button>;
}
