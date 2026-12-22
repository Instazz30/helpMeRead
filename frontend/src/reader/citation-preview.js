// A preview must never navigate, replace a version, or move the reader's selection.
let active;

function position(bubble, link) {
  const rect = link.getBoundingClientRect();
  const above = rect.top > innerHeight - rect.bottom;
  bubble.style.maxHeight = Math.max(0, (above ? rect.top : innerHeight - rect.bottom) - 20) + "px";
  const left = Math.max(10, Math.min(innerWidth - bubble.offsetWidth - 10, rect.right - bubble.offsetWidth));
  bubble.style.left = left + "px";
  bubble.style.top = (above ? rect.top - bubble.offsetHeight - 8 : rect.bottom + 8) + "px";
}

export function dismissPreview(container) {
  if (!active || (container && !container.contains(active.link))) return;
  active.controller.abort();
  active.link.removeAttribute("aria-describedby");
  active.bubble.remove();
  active = null;
}

export function bindPreview(link, load) {
  function show() {
    if (active?.link === link) {
      clearTimeout(active.leave);
      return;
    }
    dismissPreview();
    const controller = new AbortController();
    const { signal } = controller;
    const bubble = document.createElement("div");
    active = { link, controller, bubble };
    const hide = () => dismissPreview(link);
    bubble.onpointerenter = () => clearTimeout(active?.leave);
    bubble.onpointerleave = hide;
    const timer = setTimeout(async () => {
      if (!link.isConnected) return hide();
      bubble.id = "citation-preview";
      bubble.setAttribute("role", "tooltip");
      bubble.textContent = "正在读取原文…";
      link.setAttribute("aria-describedby", bubble.id);
      document.body.append(bubble);
      position(bubble, link);
      try {
        const { label, before, quote, after } = await load(signal);
        if (signal.aborted) return;
        const heading = document.createElement("strong");
        heading.textContent = label;
        const text = document.createElement("mark");
        text.textContent = quote.length > 220 ? quote.slice(0, 220) + "…" : quote;
        bubble.replaceChildren(heading, before, text, after);
      } catch {
        if (signal.aborted) return;
        bubble.textContent = "暂时无法预览，点击引用重试。";
      }
      position(bubble, link);
    }, 180);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    window.addEventListener("resize", hide, { signal });
    window.addEventListener("scroll", event => {
      if (event.target !== bubble) hide();
    }, { capture: true, signal });
    window.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); hide(); }
    }, { capture: true, signal });
  }
  link.onpointerenter = event => { if (event.pointerType !== "touch") show(); };
  link.onfocus = () => { if (link.matches(":focus-visible")) show(); };
  link.onblur = () => dismissPreview(link);
  link.onpointerleave = () => {
    if (active?.link !== link) return;
    if (!active.bubble.isConnected) return dismissPreview(link);
    const preview = active;
    preview.leave = setTimeout(() => { if (active === preview) dismissPreview(link); }, 150);
  };
}
