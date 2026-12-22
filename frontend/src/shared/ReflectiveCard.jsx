import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { brand } from "./AppHeader.jsx";
import { useCardFinishes } from "./CardFinishes.jsx";
import { LockKeyhole, X } from "lucide-react";

function calendarDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function useMembershipDays(createdAt) {
  const [today, setToday] = useState(() => calendarDay(new Date()));
  useEffect(() => {
    let timer;
    function update() {
      const now = new Date();
      setToday(calendarDay(now));
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      clearTimeout(timer);
      timer = setTimeout(update, midnight - now);
    }
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return Math.max(1, today - calendarDay(new Date(createdAt)) + 1);
}

// A fine-line pattern printed on the lower edge of the pass.
function Engraving({ finish }) {
  const canvas = useRef(null);
  useLayoutEffect(() => {
    const ctx = canvas.current.getContext("2d");
    ctx.setTransform(3, 0, 0, 3, 0, 0);
    ctx.clearRect(0, 0, 240, 148);
    ctx.strokeStyle = finish === "onyx" ? "#f5ce85ad" : "#ffffffb0";
    ctx.lineWidth = .65;
    for (let i = 0; i <= 90; i++) {
      const t = i / 90;
      ctx.beginPath();
      if (finish === "gold") {
        ctx.ellipse(125, 215, 178 + t * 105, 110 + t * 85, -.33, 0, Math.PI * 2);
      } else if (finish === "ice") {
        ctx.moveTo(-2, 108 - 85 * t);
        ctx.lineTo(84 + t * 42, 43 + t * 77);
        ctx.lineTo(169 - t * 15, 99 - t * 80);
        ctx.lineTo(242, 12 + t * 90);
      } else if (finish === "onyx") {
        ctx.moveTo(-2, 115 - t * 115);
        ctx.quadraticCurveTo(120, 20 + t * 145, 242, 115 - t * 115);
      } else if (finish === "aurora") {
        ctx.moveTo(-2, 90 - t * 40);
        ctx.bezierCurveTo(90, 162 - t * 262, 144, -98 + t * 298, 242, 60 - t * 40);
      } else {
        ctx.moveTo(-2, 42 + t * 90);
        ctx.bezierCurveTo(76, -49 + t * 224, 151, 138 - t * 155, 242, 6 + t * 99);
      }
      ctx.stroke();
    }
  }, [finish]);
  return <canvas className="pass-engraving" width="720" height="444" ref={canvas} aria-hidden="true" />;
}

function Reflection({ videoSrc, paused }) {
  const video = useRef(null);
  useEffect(() => {
    const node = video.current;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    function update() {
      if (paused || reduced.matches || document.hidden) node.pause();
      else node.play().catch(() => {}); // The static metal and pointer highlight work without autoplay.
    }
    update();
    reduced.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      node.pause();
      reduced.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [paused]);
  return <video ref={video} className="pass-reflection" src={videoSrc} muted loop playsInline
    preload="none" aria-hidden="true" onPlaying={e => { e.currentTarget.hidden = false; }}
    onError={e => { e.currentTarget.hidden = true; }} />;
}

// The soft reflections are pre-rendered. Only translate the highlight on pointer movement.
export function ReflectiveCard({ name, role, readerId, finish, paused = false, videoSrc = "/videos/reflection.mp4", className = "" }) {
  const highlight = useRef(null);
  function illuminate(event) {
    const { offsetX, offsetY } = event.nativeEvent;
    const card = event.currentTarget;
    const x = offsetX / card.clientWidth - .5;
    const y = offsetY / card.clientHeight - .5;
    highlight.current.style.transform = `translate3d(${x * 56}%, ${y * 38}%, 0)`;
  }
  return <div className={`reflective-card ${className}`.trim()} data-finish={finish} title={name} onPointerMove={illuminate}
    onPointerLeave={() => { highlight.current.style.transform = ""; }}>
    {videoSrc && <Reflection videoSrc={videoSrc} paused={paused} />}
    <span className="pass-shine" ref={highlight} aria-hidden="true" />
    <Engraving finish={finish} />
    <span className="pass-wordmark">{brand}</span>
    {readerId && <span className="pass-id">ID <span>{readerId}</span></span>}
    {name && <div className="pass-holder">
      <span className="pass-name">{name}</span>
      <span className="pass-days">{role}</span>
    </div>}
  </div>;
}

function FinishPreview({ preview, close }) {
  const modal = useRef(null);
  useLayoutEffect(() => {
    const dialog = modal.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={modal} className="finish-preview" aria-label={preview.name + "款式预览"}
    onClose={e => { e.stopPropagation(); close(); }}
    onClick={e => { if (e.target === e.currentTarget) modal.current.close(); }}>
    <div className="finish-window">
      <div className="finish-heading">
        <strong>{preview.name}</strong>
        <span><LockKeyhole size={13} />未解锁</span>
        <button type="button" aria-label="关闭款式预览" onClick={() => modal.current.close()}><X size={18} /></button>
      </div>
      <ReflectiveCard finish={preview.key} />
      <div className="finish-requirement">
        累计阅读 {preview.hours} 小时解锁
        <progress aria-label="解锁进度" value={preview.progress} max="1" />
        <small>已读 {preview.elapsed}</small>
      </div>
    </div>
  </dialog>;
}

export default function ReaderCard({ account }) {
  const { finish, picker, preview, closePreview } = useCardFinishes(account.id);
  const days = useMembershipDays(account.createdAt);
  return <div className="reader-card">
    <ReflectiveCard finish={finish} name={account.displayName} readerId={account.readerId}
      role={`已加入 ${days} 天`} paused={Boolean(preview)} />
    {picker}
    {preview && <FinishPreview preview={preview} close={closePreview} />}
  </div>;
}
