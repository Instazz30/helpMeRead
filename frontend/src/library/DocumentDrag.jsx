import { useLayoutEffect, useRef } from "react";
import { paperCrumple } from "./paper-crumple.js";

export function TrashLayer() {
  return <div id="document-drag" hidden>
    <div className="document-trash" role="status" aria-label="垃圾篓">
      <span className="trash-basket" aria-hidden="true"><i /></span>
      <span className="trash-hint">拖到此处删除</span>
      <span className="trash-release">松手删除</span>
    </div>
    <canvas className="drag-paper" aria-hidden="true" />
  </div>;
}

function center(rect) {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function liftPaper(link, doc, start) {
  const layer = document.getElementById("document-drag");
  const bin = layer.querySelector(".document-trash");
  const paper = layer.querySelector("canvas");
  const source = link.querySelector(".home-cover, .favorite-document-paper") || link;
  const rect = source.getBoundingClientRect();
  const origin = center(rect);
  const size = Math.min(136, Math.max(80, rect.width));
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const paint = paperCrumple(paper, doc, getComputedStyle(link).fontFamily);
  const started = performance.now();
  let frame;
  let amount = 0;
  let position = start;
  let pointer = start;

  layer.hidden = false;
  layer.toggleAttribute("data-top", start.y > innerHeight - 155);
  link.setAttribute("data-lifted", "");
  paper.style.width = size + "px";

  function draw(point, fold, scale = 1) {
    if (amount !== fold) paint(fold);
    amount = fold;
    position = point;
    paper.style.transform = `translate3d(${point.x}px, ${point.y}px, 0) translate(-50%, -50%) rotate(${fold * -14}deg) scale(${scale})`;
  }

  function animate(now) {
    const elapsed = Math.min(1, Math.max(0, (now - started) / 550));
    const fold = reduced ? 0 : 1 - (1 - elapsed) ** 3;
    const offset = reduced ? 0 : 1 - fold;
    draw({
      x: pointer.x + (origin.x - start.x) * offset,
      y: pointer.y + (origin.y - start.y) * offset - fold * 28,
    }, fold);
    frame = elapsed < 1 && !reduced ? requestAnimationFrame(animate) : null;
  }

  function move(point) {
    pointer = point;
    const bounds = bin.getBoundingClientRect();
    const inside = point.x >= bounds.left && point.x <= bounds.right &&
      point.y >= bounds.top && point.y <= bounds.bottom;
    layer.toggleAttribute("data-over", inside);
    if (!frame) frame = requestAnimationFrame(animate);
    return inside;
  }

  function reset() {
    cancelAnimationFrame(frame);
    link.removeAttribute("data-lifted");
    layer.hidden = true;
    layer.removeAttribute("data-over");
    layer.removeAttribute("data-dropping");
  }

  function release(drop) {
    cancelAnimationFrame(frame);
    if (reduced) return reset();
    layer.toggleAttribute("data-dropping", drop);
    const destination = center((drop ? bin : source).getBoundingClientRect());
    const from = drop ? { x: pointer.x, y: pointer.y - amount * 28 } : position;
    const initial = amount;
    const released = performance.now();
    function settle(now) {
      const time = Math.min(1, Math.max(0, (now - released) / (drop ? 260 : 400)));
      const progress = drop ? time * time : 1 - (1 - time) ** 3;
      draw({
        x: from.x + (destination.x - from.x) * progress,
        y: from.y + (destination.y - from.y) * progress - (drop ? Math.sin(time * Math.PI) * 22 : 0),
      }, drop ? initial + (1 - initial) * time : initial * (1 - progress), drop ? 1 - progress : 1);
      if (time < 1) frame = requestAnimationFrame(settle);
      else reset();
    }
    frame = requestAnimationFrame(settle);
  }

  paint(0);
  move(start);
  return { move, release, reset };
}

export function DocumentLink({ doc, onDelete, ...props }) {
  const gesture = useRef(null);
  const suppressClick = useRef(false);

  useLayoutEffect(() => () => gesture.current?.cancel(true), [doc.id, doc.revision]);

  function begin(event) {
    if (matchMedia("(max-width: 700px)").matches) return;
    if (!event.isPrimary || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (gesture.current) return;
    suppressClick.current = false;
    if (!document.getElementById("document-drag").hidden) return;

    const link = event.currentTarget;
    const touch = event.pointerType === "touch";
    const start = { x: event.clientX, y: event.clientY };
    const lifetime = new AbortController();
    const options = { signal: lifetime.signal };
    let paper;
    let timer;

    function startDrag() {
      suppressClick.current = true;
      paper = liftPaper(link, doc, start);
      link.setPointerCapture(event.pointerId);
    }

    function finish(drop, immediate = false) {
      clearTimeout(timer);
      lifetime.abort();
      gesture.current = null;
      if (!paper) return;
      if (immediate) paper.reset();
      else paper.release(drop);
      if (drop) onDelete();
    }

    function move(e) {
      if (e.pointerId !== event.pointerId) return;
      const point = { x: e.clientX, y: e.clientY };
      if (!paper) {
        if (Math.hypot(point.x - start.x, point.y - start.y) < 7) return;
        if (touch) return finish(false);
        startDrag();
      }
      paper.move(point);
    }

    function end(e) {
      if (e.pointerId !== event.pointerId) return;
      const inside = paper?.move({ x: e.clientX, y: e.clientY });
      finish(Boolean(inside) && !document.querySelector("dialog:modal"));
    }

    const cancel = () => finish(false);
    gesture.current = { cancel: immediate => finish(false, immediate) };
    window.addEventListener("pointermove", move, options);
    window.addEventListener("pointerup", end, options);
    window.addEventListener("pointercancel", e => { if (e.pointerId === event.pointerId) cancel(); }, options);
    link.addEventListener("lostpointercapture", e => {
      if (e.target === link && e.pointerId === event.pointerId) cancel();
    }, options);
    window.addEventListener("blur", cancel, options);
    window.addEventListener("resize", cancel, options);
    document.addEventListener("visibilitychange", cancel, options);
    window.addEventListener("keydown", e => { if (e.key === "Escape") cancel(); }, options);
    if (touch) {
      // Let normal swipes scroll. Only claim the touch after a stationary press.
      timer = setTimeout(startDrag, 280);
      window.addEventListener("touchmove", e => {
        if (paper && e.cancelable) e.preventDefault();
      }, { ...options, passive: false });
      window.addEventListener("touchstart", e => { if (e.touches.length > 1) cancel(); }, options);
    }
  }

  return <a {...props} className="document-link" draggable={false} onPointerDown={begin}
    onContextMenu={event => { if (gesture.current) event.preventDefault(); }}
    onClick={event => {
      if (event.detail && suppressClick.current) event.preventDefault();
      suppressClick.current = false;
    }} />;
}
