import { useRef, useState } from "react";
import { motion, useMotionValue, useReducedMotion, animate } from "framer-motion";
import { Ellipsis } from "lucide-react";

export default function SwipeRow({ children, actions, label, onError, ...props }) {
  const x = useMotionValue(0);
  const frame = useRef(null);
  const dragging = useRef(false);
  const locked = useRef(false);
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const drawerWidth = actions.length * 80;

  function settle(value) {
    setOpen(value !== 0);
    animate(x, value, reduced ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 32, bounce: .2 });
  }
  async function commit(action) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      await action.run();
    } catch (error) { onError?.(error.message); }
    finally {
      locked.current = false;
      setBusy(false);
      settle(0);
    }
  }

  return <div {...props} className="swipe-row" ref={frame} data-open={open} aria-busy={busy}
    onKeyDown={event => { if (event.key === "Escape") { settle(0); frame.current.querySelector(".swipe-toggle")?.focus(); } }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && !locked.current) settle(0); }}>
    <div className="swipe-drawer" style={{ width: drawerWidth }} inert={!open}>
      {actions.map(action => <button key={action.id} type="button" ref={action.buttonRef} disabled={busy}
        className={action.danger ? "swipe-action danger" : "swipe-action"} aria-label={action.label}
        title={action.label} onClick={() => commit(action)}>
        {action.icon}<span>{action.shortLabel || action.label}</span>
      </button>)}
    </div>
    <motion.div className="swipe-content" style={{ x }} drag={busy ? false : "x"} dragMomentum={false}
      dragConstraints={{ left: -drawerWidth, right: 0 }} dragElastic={{ left: .55, right: .06 }}
      onDragStart={() => { dragging.current = true; document.activeElement?.blur(); setOpen(true); }}
      onDragEnd={(_, info) => {
        const width = frame.current.getBoundingClientRect().width;
        if (actions[0]?.fullSwipe && info.offset.x < -width * .6) commit(actions[0]);
        else settle(x.get() < -drawerWidth * .35 || info.velocity.x < -450 ? -drawerWidth : 0);
        requestAnimationFrame(() => { dragging.current = false; });
      }}
      onClickCapture={event => {
        if (dragging.current || open) { event.preventDefault(); event.stopPropagation(); if (!dragging.current) settle(0); }
      }}>
      {children}
      <button type="button" className="swipe-toggle" aria-label={`操作${label}`} title="操作"
        aria-expanded={open} disabled={busy} onClick={event => { event.stopPropagation(); settle(open ? 0 : -drawerWidth); }}>
        <Ellipsis size={16} aria-hidden="true" />
      </button>
    </motion.div>
  </div>;
}
