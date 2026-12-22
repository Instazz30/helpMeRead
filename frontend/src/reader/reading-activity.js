// Only timing and approximate amounts leave the page, never the selected text.
export function trackReading(reader, remote) {
  const idleMs = 5 * 60_000;
  let opened = false, lastInput = 0, since = 0, timer, observer;
  const visible = new Map();
  const credit = new Map();

  function estimate(elapsed) {
    // Cap reading speed at 360 characters/minute and count a block at most once per open.
    let remaining = Math.floor(elapsed * 6 / 1000);
    let total = 0;
    for (const [sheet, ratio] of visible) {
      if (!remaining) break;
      const block = credit.get(sheet);
      const count = Math.min(remaining, block.size - block.read, Math.ceil(block.size * ratio));
      block.read += count;
      total += count;
      remaining -= count;
    }
    return total;
  }

  function flush(end = Date.now()) {
    if (!since) return;
    const endMs = Math.min(end, lastInput + idleMs);
    const elapsedMs = Math.min(30000, endMs - since);
    since = endMs;
    if (elapsedMs > 0) {
      remote.recordActivity({ endMs, elapsedMs, characters: estimate(elapsedMs) })
        .catch(() => {}); // A failed sample must not interrupt reading.
    }
    if (end >= lastInput + idleMs) stop();
  }

  function stop() {
    clearInterval(timer);
    since = 0;
  }
  function pause() {
    flush();
    stop();
  }
  function resume() {
    if (!opened || reader.hidden || document.hidden || !document.hasFocus()) return;
    const now = Date.now();
    if (since && now >= lastInput + idleMs) flush(now);
    lastInput = now;
    if (!since) {
      since = now;
      timer = setInterval(flush, 15000);
    }
  }
  function close() {
    pause();
    opened = false;
    observer?.disconnect();
    visible.clear();
    credit.clear();
  }
  function open(pages) {
    close();
    opened = true;
    observer = new IntersectionObserver(entries => {
      if (observer !== current) return;
      for (const { target, intersectionRatio } of entries) {
        if (intersectionRatio > 0) visible.set(target, intersectionRatio);
        else visible.delete(target);
      }
    }, { root: reader, threshold: [0, .01, .25, .5, .75, 1] });
    const current = observer;
    for (const { sheet, runs } of pages) {
      if (!credit.has(sheet)) {
        credit.set(sheet, { size: 0, read: 0 });
        observer.observe(sheet);
      }
      const block = credit.get(sheet);
      for (const run of runs) block.size += run.text.replace(/\s/g, "").length;
    }
    resume();
  }
  for (const type of ["pointerdown", "keydown", "wheel", "touchmove"]) {
    document.addEventListener(type, resume, { passive: true, capture: true });
  }
  reader.addEventListener("scroll", resume, { passive: true });
  document.addEventListener("visibilitychange", () => document.hidden ? pause() : resume());
  window.addEventListener("pagehide", pause);
  window.addEventListener("blur", pause);
  window.addEventListener("focus", resume);
  window.addEventListener("pageshow", resume);
  return { open, close, pause, resume };
}
