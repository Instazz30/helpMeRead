import { applyReadingPoint, encodeReadingPoint } from "/reading-position.js";

// Account progress uses canonical text coordinates. View-only layout changes never write.
export function setupReaderProgress({ reader, remote, snapshot }) {
  const notice = document.querySelector("#progress-sync");
  const noop = () => {};
  if (!remote) return { beginOpen: noop, open: async () => {}, beforeLeaveReading: noop, setReading: noop, navigate: noop, cancelRestore: noop, beforeRelayout: noop };
  const clientId = crypto.randomUUID();
  let current, sequence = 0;
  const reading = () => !reader.hidden && document.querySelector("#workspace").dataset.mode === "reading";
  const signature = point => point && JSON.stringify([point.parse_id, point.page_no, point.item_no, point.offset16,
    +point.page_fraction.toFixed(5), +point.viewport_ratio.toFixed(5)]);
  const active = ctx => ctx === current && !ctx.paused && !ctx.historical;

  function visit(ctx, signal) {
    if (!ctx || !active(ctx) || !ctx.parseId || ctx.visited || ctx.visiting || !reading()) return;
    ctx.visiting = true;
    remote.visit(ctx.parseId, signal).then(() => { ctx.visited = true; }).catch(() => {
      // Reading history is optional; a failed visit must never block the document.
    }).finally(() => { ctx.visiting = false; });
  }

  function label(ctx, message, synced = false) {
    if (!active(ctx)) return;
    notice.dataset.synced = String(synced);
    notice.textContent = message; notice.hidden = !message;
  }
  function clearTimers(ctx) {
    clearTimeout(ctx?.timer); clearTimeout(ctx?.maximum);
    if (ctx) ctx.timer = ctx.maximum = null;
  }
  function cache(ctx) {
    if (!ctx.key || ctx !== current) return;
    try {
      if (ctx.pending) localStorage.setItem(ctx.key, JSON.stringify({ position: ctx.pending.position, revision: ctx.revision }));
      else localStorage.removeItem(ctx.key);
    } catch { /* Network sync continues when browser storage is unavailable. */ }
  }
  function readState(ctx, signal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 3500);
    return remote.readProgress(ctx.parseId, controller.signal).finally(() => {
      clearTimeout(timeout); signal?.removeEventListener("abort", abort);
    });
  }
  function capture(ctx) {
    if (!active(ctx) || !ctx.dirty || !reading() || snapshot().parseId !== ctx.parseId) return;
    ctx.dirty = false;
    const state = snapshot(), point = encodeReadingPoint(reader, state.pages, state.parseId);
    if (!point || signature(point) === signature(ctx.pending?.position)) return;
    if (signature(point) === ctx.saved && !ctx.inflight) {
      ctx.pending = null; cache(ctx); label(ctx, "", true); return;
    }
    ctx.pending = { position: point };
    cache(ctx);
  }
  function oldVersion(ctx) {
    ctx.pending = null; ctx.dirty = false; cache(ctx);
    ctx.historical = true; ctx.ready = false; clearTimers(ctx);
    if (ctx === current && !ctx.paused) {
      notice.textContent = "文档已更新，请从资料库重新打开最新版以同步进度。";
      notice.hidden = false;
    }
  }

  async function flush(ctx = current, keepalive = false) {
    if (!ctx || ctx.historical) return;
    capture(ctx); clearTimers(ctx);
    if (!ctx.ready) { if (active(ctx) && ctx.parseId && !ctx.loading && !keepalive) await load(ctx, false); return; }
    if (!ctx.pending || (ctx.inflight && (!keepalive || ctx.sent === ctx.pending))) return;
    const pending = ctx.pending;
    const message = { position: pending.position, revision: ctx.revision, clientId, sequence: ++sequence };
    ctx.sent = pending;
    label(ctx, "");
    const request = remote.writeProgress(message, keepalive);
    ctx.inflight = request;
    let succeeded = false;
    try {
      const saved = await request;
      ctx.revision = Math.max(ctx.revision, saved.revision);
      if (ctx.pending === pending) { ctx.pending = null; ctx.saved = signature(saved.position); }
      cache(ctx);
      label(ctx, "", !ctx.pending);
      succeeded = true;
    } catch (error) {
      if (error.status === 409) {
        try {
          const latest = await readState(ctx);
          if (latest.currentVersion === false) { oldVersion(ctx); return; }
          ctx.revision = Math.max(ctx.revision, latest.revision);
          ctx.saved = signature(latest.position);
          ctx.pending = null; ctx.dirty = false; cache(ctx);
          label(ctx, "其他设备已更新进度；继续阅读时同步当前位置。");
        } catch { label(ctx, "阅读进度暂未同步，可继续阅读。"); }
      } else label(ctx, "阅读进度暂未同步，连接恢复后重试。");
    } finally {
      if (ctx.inflight === request) ctx.inflight = null;
      if (succeeded && ctx.pending && active(ctx)) ctx.timer = setTimeout(() => flush(ctx), 200);
    }
  }

  function schedule(ctx) {
    clearTimeout(ctx.timer);
    ctx.timer = setTimeout(() => flush(ctx), 850);
    if (!ctx.maximum) ctx.maximum = setTimeout(() => flush(ctx), 3000);
  }
  function intent() {
    const ctx = current;
    if (!ctx || ctx.paused || ctx.historical || !reading()) return;
    ctx.cancelled = true; ctx.intentUntil = performance.now() + 2500; ctx.suppressUntil = 0;
  }
  reader.addEventListener("wheel", intent, { passive: true });
  reader.addEventListener("pointerdown", intent, { passive: true });
  reader.addEventListener("pointermove", event => { if (event.buttons & 1) intent(); }, { passive: true });
  reader.addEventListener("touchstart", intent, { passive: true });
  reader.addEventListener("touchmove", intent, { passive: true });
  reader.addEventListener("keydown", event => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
        && !event.target.closest("input,textarea,select,button,[contenteditable]")) intent();
  });
  reader.addEventListener("scroll", () => {
    const ctx = current;
    if (!ctx || !active(ctx) || !ctx.parseId || !reading() || performance.now() > (ctx.intentUntil || 0)
        || performance.now() < (ctx.suppressUntil || 0)) return;
    ctx.dirty = true; schedule(ctx);
  }, { passive: true });
  document.addEventListener("selectionchange", () => {
    const selection = window.getSelection();
    if (!reading() || !selection.rangeCount || selection.isCollapsed || !reader.contains(selection.getRangeAt(0).startContainer)) return;
    intent();
  });
  function leaving() {
    if (!current) return;
    if (active(current) && reading() && performance.now() <= (current.intentUntil || 0)) current.dirty = true;
    flush(current, true);
  }
  window.addEventListener("pagehide", leaving);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") leaving(); });
  window.addEventListener("online", () => {
    const ctx = current;
    if (!ctx || !active(ctx) || !ctx.parseId) return;
    visit(ctx);
    if (ctx.ready) flush(ctx);
    else load(ctx, false);
  });

  async function load(ctx, restore, signal) {
    ctx.loading = true;
    try {
      const state = await readState(ctx, signal);
      if (!active(ctx) || signal?.aborted) return;
      if (state.currentVersion === false) { oldVersion(ctx); return; }
      ctx.revision = state.revision; ctx.ready = true;
      ctx.key = `reader-progress:${state.accountId}:${remote.documentId}`;
      ctx.saved = signature(state.position);
      if (!ctx.pending) {
        try {
          const pending = JSON.parse(localStorage.getItem(ctx.key) || "null");
          if (pending?.revision === state.revision && pending.position?.parse_id === ctx.parseId) ctx.pending = { position: pending.position };
          else if (pending) localStorage.removeItem(ctx.key);
        } catch { /* A browser cache is optional. */ }
      }
      const resume = ctx.pending?.position || state.position;
      if (restore && !ctx.cancelled && reading() && snapshot().parseId === ctx.parseId && resume) {
        ctx.suppressUntil = performance.now() + 250;
        const view = snapshot();
        applyReadingPoint(reader, view.pages, resume, view.parseId);
      }
      cache(ctx);
      label(ctx, ctx.pending || ctx.dirty ? "" : state.revision ?
        (state.exact ? "" : "原文已更新，已恢复到附近位置。") : "", Boolean(state.exact && state.revision && !ctx.pending && !ctx.dirty));
      if (ctx.dirty || ctx.pending) schedule(ctx);
    } catch (error) {
      if (!signal?.aborted) label(ctx, "暂未读取云端进度，可继续阅读。");
    } finally { ctx.loading = false; }
  }

  return {
    beginOpen() {
      if (current) { flush(current, true); current.paused = true; clearTimers(current); }
      current = { revision: 0, ready: false, cancelled: false, paused: false };
      notice.hidden = true;
    },
    async open({ restore = true, historical = false } = {}, signal) {
      const ctx = current;
      ctx.parseId = snapshot().parseId; ctx.historical = historical;
      if (historical) { notice.hidden = true; return; }
      visit(ctx, signal);
      label(ctx, "");
      await load(ctx, restore, signal);
    },
    beforeLeaveReading() {
      if (!current) return;
      current.cancelled = true;
      capture(current); flush(current, true);
    },
    setReading(value) {
      if (current && value) { current.suppressUntil = performance.now() + 250; visit(current); }
    },
    cancelRestore() { if (current) current.cancelled = true; },
    beforeRelayout() {
      if (!current || !active(current)) return;
      capture(current);
      current.intentUntil = 0; current.suppressUntil = performance.now() + 250;
    },
    navigate() {
      const ctx = current;
      if (!ctx || !active(ctx) || !ctx.parseId || !reading()) return;
      ctx.cancelled = true; ctx.dirty = true; ctx.suppressUntil = 0;
      capture(ctx); schedule(ctx);
    },
  };
}
