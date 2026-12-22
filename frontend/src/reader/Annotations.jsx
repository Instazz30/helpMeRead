import { useLayoutEffect, useRef, useState } from "react";
import { Tag, Trash2, X } from "lucide-react";
import { markerRange } from "./highlights.js";

export function NotePins({ pages, notes, edit }) {
  const pins = useRef(null);
  useLayoutEffect(() => {
    const reader = pins.current.closest("#reader");
    const ranges = notes.map(note => note.parts.map(part => markerRange(pages, part)));
    const layer = new Highlight();
    for (const group of ranges) for (const range of group) if (range) layer.add(range);
    layer.priority = -1;
    CSS.highlights.set("reader-note", layer);
    let frame;
    function position() {
      const origin = pins.current.getBoundingClientRect();
      const width = Math.max(origin.width, document.getElementById("pages").getBoundingClientRect().width);
      const used = [];
      const points = ranges.map(group => {
        const rect = group.at(-1)?.getClientRects();
        const end = rect?.[rect.length - 1];
        if (!end || !end.height) return null;
        const scroller = group.at(-1).endContainer.parentElement.closest("pre, .doc-table-scroll");
        if (scroller) {
          const box = scroller.getBoundingClientRect();
          if (end.right < box.left || end.right > box.right || end.top < box.top || end.top > box.bottom) return null;
        }
        let x = Math.min(width - 22, end.right - origin.left - 4);
        const y = Math.max(0, end.top - origin.top - 15);
        while (x > 21 && used.some(p => Math.abs(p.x - x) < 20 && Math.abs(p.y - y) < 18)) x -= 21;
        const point = { x: Math.max(0, x), y };
        used.push(point);
        return point;
      });
      points.forEach((point, i) => {
        const pin = pins.current.children[i];
        pin.hidden = !point;
        if (point) pin.style.transform = `translate(${point.x}px, ${point.y}px)`;
      });
    }
    function schedule(event) {
      if (event?.type === "scroll" && event.target === reader) return; // The pins scroll with the document.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(position);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(reader);
    observer.observe(document.getElementById("pages"));
    reader.addEventListener("documentzoom", schedule);
    reader.addEventListener("scroll", schedule, true);
    document.fonts.addEventListener("loadingdone", schedule);
    position();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      reader.removeEventListener("documentzoom", schedule);
      reader.removeEventListener("scroll", schedule, true);
      document.fonts.removeEventListener("loadingdone", schedule);
      CSS.highlights.delete("reader-note");
    };
  }, [notes, pages]);
  return <div ref={pins} className="note-pins">
    {notes.map(note => <button key={note.id} className="note-pin" type="button" aria-label="查看注释"
      title={note.text} onClick={() => edit(note)}><Tag size={13} strokeWidth={2.3} /></button>)}
  </div>;
}

export function NoteEditor({ note, deleting, quote, close, save }) {
  const dialog = useRef(null);
  const [text, setText] = useState(note.text || "");
  const [confirm, setConfirm] = useState(deleting);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    node.querySelector("textarea").focus({ preventScroll: true });
    return () => node.close();
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (busy || (!confirm && !text.trim())) return;
    setBusy(true);
    setError("");
    try {
      await save(confirm ? null : text.trim());
      close();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return <dialog ref={dialog} className="note-editor" aria-labelledby="note-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={submit}>
      <header><Tag size={17} /><strong id="note-title">{confirm ? "删除这条注释？" : note.id ? "编辑注释" : "添加注释"}</strong>
        <button type="button" className="quiet" aria-label="关闭注释" disabled={busy} onClick={close}><X size={17} /></button>
      </header>
      <blockquote>{quote}</blockquote>
      <textarea aria-label="注释内容" placeholder="写下你的想法…" maxLength={2000} value={text} readOnly={busy || confirm}
        onChange={event => setText(event.target.value)}
        onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form.requestSubmit();
          }
        }} />
      {error && <p role="alert">{error}</p>}
      <footer>
        {note.id && !confirm && <button type="button" className="quiet note-remove" aria-label="删除注释"
          onClick={() => setConfirm(true)} disabled={busy}><Trash2 size={16} /></button>}
        <button type="button" className="quiet" disabled={busy} onClick={() => confirm ? setConfirm(false) : close()}>取消</button>
        <button type="submit" className={confirm ? "primary danger" : "primary"} disabled={busy || (!confirm && !text.trim())}>
          {confirm ? "确认删除" : "保存注释"}</button>
      </footer>
    </form>
  </dialog>;
}

