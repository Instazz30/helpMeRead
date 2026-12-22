// Native controls adapted from the supplied Rewamp UI interaction references.
export function bindSkyToggle(button, control) {
  const root = document.documentElement;
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const dark = () => root.dataset.theme === "dark" || (root.dataset.theme !== "light" && scheme.matches);
  const sync = () => {
    button.dataset.night = String(dark());
    button.setAttribute("aria-pressed", String(dark()));
  };
  button.addEventListener("click", () => {
    control.value = dark() ? "light" : "dark";
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
  scheme.addEventListener("change", sync);
  new MutationObserver(sync).observe(root, { attributeFilter: ["data-theme"] });
  sync();
}

export function bindPillNavigation(nav) {
  document.addEventListener("pointerdown", event => { if (!nav.contains(event.target)) nav.open = false; });
  nav.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !nav.open) return;
    nav.open = false;
    nav.querySelector("summary").focus();
  });
}

const activeDownloads = new Map();
const svgNamespace = "http://www.w3.org/2000/svg";

function svgNode(tag, attributes) {
  const node = document.createElementNS(svgNamespace, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  return node;
}

function downloadIcon(cssClass, path) {
  const icon = svgNode("svg", { class: cssClass, viewBox: "0 0 24 24", fill: "none",
    stroke: "currentColor", "stroke-width": cssClass === "download-check" ? 2.2 : 1.8,
    "stroke-linecap": "round", "stroke-linejoin": "round" });
  icon.append(svgNode("path", { d: path }));
  return icon;
}

export function configureDownload(link, { href, filename, label, compact = false }) {
  link.href = href;
  link.download = filename;
  link.dataset.idleLabel = label;
  link.dataset.download = "";
  if (!compact) link.classList.add("soft-download");
  if (!compact && !link.querySelector(".download-ring")) {
    const dial = document.createElement("span");
    dial.className = "download-dial";
    dial.setAttribute("aria-hidden", "true");
    const ring = svgNode("svg", { class: "download-ring", viewBox: "0 0 58 58", fill: "none" });
    for (const className of ["download-track", "download-arc"]) {
      ring.append(svgNode("circle", { class: className, cx: 29, cy: 29, r: 27, pathLength: 100 }));
    }
    const disc = document.createElement("span");
    disc.className = "download-disc";
    disc.append(
      downloadIcon("download-cloud", "M4 16a5 5 0 0 1 3-9 6 6 0 0 1 11.7 2H19a4 4 0 0 1 0 8h-2M12 12v9m-3-3 3 3 3-3"),
      downloadIcon("download-check", "m5 12 4 4L19 6"),
    );
    dial.append(ring, disc);
    const caption = document.createElement("span");
    caption.className = "download-label";
    caption.setAttribute("aria-live", "polite");
    link.replaceChildren(dial, caption);
  }
  renderDownload(link, activeDownloads.get(link.href));
}

function renderDownload(link, transfer) {
  const state = transfer?.state || "idle";
  link.dataset.state = state;
  link.toggleAttribute("data-indeterminate", state === "busy" && transfer.progress === null);
  if (state === "busy") link.setAttribute("aria-busy", "true");
  else link.removeAttribute("aria-busy");
  const progress = transfer?.progress ?? 0;
  link.style.setProperty("--download-offset", 100 - progress);
  link.style.setProperty("--download-color-mix", `${Math.min(100, progress * 1.3)}%`);
  const caption = link.querySelector(".download-label");
  const text = { busy: "下载中…", done: "已下载", failed: "重试下载" }[state] || link.dataset.idleLabel;
  if (caption.textContent !== text) caption.textContent = text;
}

function updateDownload(href, transfer) {
  for (const link of document.querySelectorAll("a[data-download]")) {
    if (link.href === href) renderDownload(link, transfer);
  }
}

export function bindDownloads(onError, pickFile, request = fetch) {
  document.addEventListener("click", async event => {
    const link = event.target.closest("a[data-download]");
    if (!link || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const href = link.href;
    const existing = activeDownloads.get(href);
    if (existing?.state === "busy" || existing?.state === "done") return;
    const fallbackName = link.download;
    const transfer = { state: "busy", progress: null };
    activeDownloads.set(href, transfer);
    updateDownload(href, transfer);
    try {
      const destination = await pickFile?.(fallbackName);
      const response = await request(href);
      if (!response.ok) throw new Error("下载失败，请重试。");
      const total = Number(response.headers.get("Content-Length"));
      const disposition = response.headers.get("Content-Disposition") || "";
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      const name = encoded ? decodeURIComponent(encoded) : fallbackName || "文档";
      let file;
      if (response.body && total > 0) {
        transfer.progress = 0;
        updateDownload(href, transfer);
        const reader = response.body.getReader();
        const chunks = [];
        let loaded = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            loaded += value.length;
            const progress = Math.min(100, Math.floor(loaded / total * 100));
            if (progress !== transfer.progress) {
              transfer.progress = progress;
              updateDownload(href, transfer);
            }
          }
        } finally { reader.releaseLock(); }
        file = new Blob(chunks, { type: response.headers.get("Content-Type") || "application/octet-stream" });
      } else file = await response.blob();
      if (destination) {
        const writer = await destination.createWritable();
        await file.stream().pipeTo(writer);
      } else {
        const url = URL.createObjectURL(file);
        const save = document.createElement("a");
        save.href = url;
        save.download = name;
        document.body.append(save);
        save.click();
        save.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      transfer.progress = 100;
      updateDownload(href, transfer);
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) await new Promise(resolve => setTimeout(resolve, 180));
      transfer.state = "done";
      updateDownload(href, transfer);
      setTimeout(() => {
        if (activeDownloads.get(href) !== transfer) return;
        activeDownloads.delete(href);
        updateDownload(href);
      }, 1800);
    } catch (error) {
      activeDownloads.delete(href);
      if (error.name === "AbortError") {
        updateDownload(href);
        return;
      }
      updateDownload(href, { state: "failed", progress: null });
      onError(error.message || "下载失败，请重试。");
    }
  });
}

export function startFormatReel(reel) {
  const values = [...reel.querySelectorAll("span")];
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let index = 0;
  setInterval(() => {
    if (reduced.matches || document.hidden || !reel.getClientRects().length) return;
    values[index].classList.remove("reel-current");
    index = (index + 1) % values.length;
    values[index].classList.add("reel-current");
  }, 2200);
}
