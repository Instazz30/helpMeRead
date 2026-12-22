// Zoom is local to the open document. It does not change saved reading preferences.
export function setupDocumentZoom(reader, beforeChange) {
  const preview = document.querySelector("#markdown-preview-content");
  const pages = document.querySelector("#pages");
  const container = reader.closest(".reading-pane");
  const feedback = document.querySelector("#zoom-feedback");
  const increase = document.querySelector("#zoom-in");
  const decrease = document.querySelector("#zoom-out");
  const reset = document.querySelector("#zoom-reset");
  const min = 0.5, max = 4;
  let scale = 1, timer;

  function apply(value) {
    scale = value;
    container.style.setProperty("--article-scale", scale);
    increase.disabled = scale >= max;
    decrease.disabled = scale <= min;
    reset.textContent = feedback.textContent = Math.round(scale * 100) + "%";
  }

  function zoom(value, point) {
    const next = Math.max(min, Math.min(max, value));
    const pane = reader.hidden ? preview : reader;
    const paper = pane === reader ? pages : preview.firstElementChild;
    if (!paper || !pane.clientWidth || !Number.isFinite(next) || next === scale) return;
    if (pane === reader) beforeChange();
    const viewport = pane.getBoundingClientRect();
    const x = point?.clientX ?? viewport.left + pane.clientWidth / 2;
    const y = point?.clientY ?? viewport.top + pane.clientHeight / 2;
    // Anchor to a nearby block so rounding in earlier paragraphs doesn't
    // accumulate into a jump halfway through a long document.
    const hit = document.elementFromPoint(x, y)?.closest("p,li,table,h1,h2,h3,h4,h5,h6,.code-block,.sheet");
    const anchor = hit && paper.contains(hit) ? hit : paper;
    const before = anchor.getBoundingClientRect();
    const keepTop = !point && !pane.scrollTop;
    apply(next);
    const after = anchor.getBoundingClientRect();
    if (before.width) pane.scrollLeft += after.left - x + (x - before.left) * after.width / before.width;
    if (!keepTop && before.height) pane.scrollTop += after.top - y + (y - before.top) * after.height / before.height;
    pane.dispatchEvent(new Event("documentzoom"));
    feedback.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => { feedback.hidden = true; }, 900);
  }

  const step = direction => zoom((Math.round(scale * 10) + direction) / 10);
  increase.onclick = () => step(1);
  decrease.onclick = () => step(-1);
  reset.onclick = () => zoom(1);
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.altKey || event.isComposing || !(event.metaKey || event.ctrlKey)
        || (reader.hidden && !preview.clientWidth)) return;
    const key = event.key;
    if (!["+", "=", "-", "_", "0"].includes(key)) return;
    event.preventDefault();
    if (key === "0") zoom(1);
    else step(key === "-" || key === "_" ? -1 : 1);
  });

  for (const pane of [reader, preview]) {
    let gestureStart;
    // Chromium/Firefox expose trackpad pinch as Ctrl+wheel. A normal
    // two-finger scroll, including horizontal panning, stays native.
    pane.addEventListener("wheel", event => {
      if (!event.ctrlKey || event.altKey || !event.cancelable) return;
      event.preventDefault();
      if (gestureStart != null) return;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pane.clientHeight : 1);
      zoom(scale * Math.exp(-Math.min(50, Math.max(-50, delta)) / 200), event);
    }, { passive: false });
    // WebKit reports the cumulative scale since gesturestart.
    pane.addEventListener("gesturestart", event => {
      event.preventDefault();
      gestureStart = scale;
    }, { passive: false });
    pane.addEventListener("gesturechange", event => {
      if (gestureStart == null) return;
      event.preventDefault();
      zoom(gestureStart * event.scale, event);
    }, { passive: false });
    pane.addEventListener("gestureend", event => {
      event.preventDefault();
      gestureStart = null;
    }, { passive: false });
  }
  return {
    reset() {
      apply(1);
      reader.scrollLeft = preview.scrollLeft = 0;
      feedback.hidden = true;
    },
  };
}
