import { useState } from "react";
import { motion, useReducedMotion } from "framer-motion";

const spring = { type: "spring", stiffness: 420, damping: 32 };
function DashboardIcon({ animated }) {
  return <span className="dock-quadrants" aria-hidden="true">
    {[0, 1, 3, 2].map((delay, i) => <motion.i key={i}
      animate={animated ? { scale: [1, 1.22, 1], rotate: [0, i % 2 ? -8 : 8, 0] } : { scale: 1, rotate: 0 }}
      transition={{ duration: .45, delay: animated ? delay * .05 : 0 }} />)}
  </span>;
}

export function DockButton({ id, label, icon: Icon, active, onClick, className = "" }) {
  const [engaged, setEngaged] = useState(false);
  const reduced = useReducedMotion();
  const animated = engaged && !reduced;
  return (
    <button type="button" id={id} className={`dock-button folder ${className}${active ? " active" : ""}`}
      aria-label={label} aria-current={active ? "page" : undefined}
      onPointerEnter={e => { if (e.pointerType !== "touch") setEngaged(true); }}
      onPointerLeave={() => setEngaged(false)} onFocus={e => { if (e.currentTarget.matches(":focus-visible")) setEngaged(true); }}
      onBlur={() => setEngaged(false)} onKeyDown={e => { if (e.key === "Escape") setEngaged(false); }}
      onClick={e => { setEngaged(false); onClick?.(e); }}>
      {active && <><motion.span aria-hidden="true" layoutId="dock-active-pill" className="dock-active-pill" transition={spring} />
        <motion.span aria-hidden="true" layoutId="dock-active-pip" className="dock-active-pip" transition={spring} /></>}
      {Icon ? <motion.span aria-hidden="true" className="dock-glyph"
        animate={animated ? { rotate: [0, -9, 8, 0], scale: [1, 1.13, 1] } : { rotate: 0, scale: 1 }}
        transition={{ duration: .4 }}><Icon size={20} strokeWidth={1.85} /></motion.span>
        : <DashboardIcon animated={animated} />}
      <span className="dock-label">{label}</span>
    </button>
  );
}
