const defaults = { theme: "system", fontSize: 17, width: "standard" };

// Only explicit changes are submitted; idle tabs never write their old settings.
export function setupReaderSettings({ remote, apply, signal }) {
  const fields = { theme: "reader-theme", fontSize: "reader-size", width: "reader-width" };
  const controls = Object.fromEntries(Object.entries(fields).map(([key, id]) => [key, document.getElementById(id)]));
  const notice = document.getElementById("reading-settings-status");
  const retry = document.getElementById("retry-reading-settings");
  let state, pending = {}, timer, inflight, sent, loading, conflicts = 0, sequence = 0;
  const clientId = crypto.randomUUID();
  const hasPending = () => Object.keys(pending).length > 0;
  const valid = (key, value) => [...controls[key].options].some(option => option.value === String(value));

  function label(text = "", failed = false, synced = false) {
    if (signal?.aborted) return;
    notice.dataset.synced = String(synced);
    notice.hidden = !text;
    notice.textContent = text;
    retry.hidden = !failed;
  }
  function render(defer = false) {
    const values = { ...defaults, ...state, ...pending };
    const applied = apply(values, { deferForSelection: defer });
    return applied !== false;
  }
  function synced() {
    const applied = render(true);
    label(applied ? "" : "结束划词后将应用新的阅读设置。", false, !hasPending() && applied);
  }
  function schedule() { clearTimeout(timer); timer = setTimeout(() => flush(), 250); }

  async function load({ flushPending = true } = {}) {
    if (signal?.aborted) return;
    if (loading) return loading;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    loading = (async () => {
      try {
        const latest = await remote.readSettings(controller.signal);
        if (signal?.aborted) return;
        if (state && latest.accountId !== state.accountId) {
          pending = {}; state = latest; render(true);
          label("登录账号已变化，请重新打开阅读器。", true); return;
        }
        if (!state || latest.revision >= state.revision) state = latest;
        synced();
        if (flushPending && hasPending()) schedule();
      } catch {
        label("暂未读取账号设置，可继续阅读。", true);
      } finally { clearTimeout(timeout); loading = null; }
    })();
    return loading;
  }

  async function flush(keepalive = false) {
    clearTimeout(timer);
    if (signal?.aborted) return;
    if (!hasPending()) return;
    if (!state) { if (!keepalive) await load(); return; }
    if (inflight && (!keepalive || sent === pending)) return;
    const changes = pending;
    const input = { accountId: state.accountId, revision: state.revision, clientId, sequence: ++sequence, ...changes };
    sent = changes;
    label();
    // These small patches also survive navigation when already in flight.
    const request = remote.writeSettings(input, true);
    inflight = request;
    let succeeded = false;
    try {
      const saved = await request;
      if (signal?.aborted) return;
      if (saved.accountId !== state.accountId) return;
      if (saved.revision >= state.revision) {
        state = saved;
        pending = Object.fromEntries(Object.entries(pending).filter(([key, value]) => changes[key] !== value));
        synced();
      }
      succeeded = true; conflicts = 0;
    } catch (error) {
      if (error.status === 409 || error.status === 403) {
        await load({ flushPending: false });
        if (hasPending() && ++conflicts <= 2) schedule();
        else if (hasPending()) label("阅读设置暂未同步，请重试。", true);
      } else label("阅读设置暂未同步，恢复连接后可重试。", true);
    } finally {
      if (inflight === request) inflight = null;
      if (succeeded && hasPending()) schedule();
    }
  }

  if (!remote) {
    const values = { ...defaults };
    for (const [key, id] of Object.entries(fields)) {
      try { const value = localStorage.getItem(id); if (valid(key, value)) values[key] = key === "fontSize" ? Number(value) : value; } catch { /* Session only. */ }
      controls[key].onchange = () => {
        values[key] = key === "fontSize" ? Number(controls[key].value) : controls[key].value;
        apply(values);
        try { localStorage.setItem(id, String(values[key])); } catch { /* Session only. */ }
      };
    }
    apply(values); label(); return;
  }

  apply(defaults);
  label();
  for (const key of Object.keys(fields)) controls[key].onchange = () => {
    const value = key === "fontSize" ? Number(controls[key].value) : controls[key].value;
    if (!valid(key, value)) return;
    conflicts = 0;
    pending = { ...pending, [key]: value };
    render(); label(); schedule();
  };
  retry.onclick = () => { conflicts = 0; load(); };
  window.addEventListener("online", () => load(), { signal });
  window.addEventListener("pagehide", () => flush(true), { signal });
  window.addEventListener("pageshow", event => { if (event.persisted) load(); }, { signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush(true); else load();
  }, { signal });
  load();
  return { applied() {
    if (retry.hidden) label("", false, !hasPending());
  } };
}
