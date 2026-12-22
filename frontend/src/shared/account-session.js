// One binding per page. Never derive a write's target from freshly fetched CSRF data.
let owner;
let requests = new AbortController();
let checkNumber = 0;
let locked = false;
let channel;
let canResume;
let cover;
let previousTitle;
let heartbeat;
const denied = () => new Error("登录账户已变化，请重新打开页面。");

export function notifyAccountChange() {
  if (!("BroadcastChannel" in window)) return;
  const sender = new BroadcastChannel("reader-session");
  sender.postMessage("check");
  sender.close();
}

export function bindAccount(id, resume) {
  if (!id || (owner && id !== owner)) {
    lock();
    throw denied();
  }
  owner = id;
  canResume = resume;
  heartbeat ??= setInterval(() => {
    if (!document.hidden && !locked && !cover) verify();
  }, 20000);
  if (!channel && "BroadcastChannel" in window) {
    channel = new BroadcastChannel("reader-session");
    channel.onmessage = () => verify(true);
  }
}

export function endAccount() {
  checkNumber++;
  owner = undefined;
  clearInterval(heartbeat);
  heartbeat = null;
  requests.abort();
  requests = new AbortController();
  channel?.close();
  channel = null;
  notifyAccountChange();
}

function conceal(message) {
  if (!cover) {
    previousTitle = document.title;
    document.title = "账户与安全 · helpMeRead";
    // Keep unsaved changes in this tab only. Hide the whole document including open dialogs.
    document.body.inert = true;
    document.body.style.setProperty("display", "none", "important");
    // The previous page may have a modal open. A regular overlay would be inert.
    cover = document.createElement("dialog");
    cover.setAttribute("aria-label", "账户验证");
    cover.addEventListener("cancel", event => event.preventDefault());
    cover.style.cssText = "position:fixed;inset:0;margin:0;border:0;width:100%;max-width:none;height:100%;max-height:none;box-sizing:border-box;display:grid;place-content:center;justify-items:center;gap:18px;padding:24px;background:#faf9f6;color:#272722;font:16px/1.7 system-ui;text-align:center";
    const heading = document.createElement("strong");
    heading.textContent = "账户验证";
    heading.style.cssText = "font-size:24px;line-height:1.3";
    const text = document.createElement("div");
    text.setAttribute("role", "status");
    text.style.cssText = "max-width:26em;color:#575651;text-wrap:pretty";
    const login = document.createElement("a");
    login.href = "/";
    login.target = "_blank";
    login.rel = "noopener noreferrer";
    login.textContent = "在新标签页登录原账户";
    const retry = document.createElement("button");
    retry.textContent = "重新验证";
    retry.style.cssText = "font:inherit;padding:10px 32px;border:0;border-radius:24px;background:#272722;color:white;cursor:pointer";
    retry.onclick = () => verify(true);
    const home = document.createElement("a");
    home.href = "/";
    home.textContent = "返回首页";
    login.style.cssText = home.style.cssText = "color:inherit;text-underline-offset:4px";
    cover.append(heading, text, login, retry, home);
    document.documentElement.append(cover);
    cover.showModal();
  }
  cover.querySelector('[role="status"]').textContent = message;
}

function lock(message = "登录账户已变化或已退出。请重新打开资料库。未保存内容仅保留在此页，关闭后会丢失。") {
  checkNumber++;
  locked = true;
  requests.abort();
  conceal(message);
}

async function verify(immediate = false) {
  if (!owner) return;
  const check = ++checkNumber;
  if (immediate && !locked) conceal("正在确认登录账户…");
  try {
    const response = await fetch("/api/v1/auth/session", {
      cache: "no-store", headers: { "X-Reader-Account": owner }, signal: AbortSignal.timeout(6000),
    });
    if (check !== checkNumber) return;
    if (response.status === 401) return lock();
    if (response.status !== 204) throw denied();
    if (locked && canResume && !await canResume(owner)) {
      if (check === checkNumber) lock("原文版本已变化或无法访问，旧页面已暂停。请在新标签页打开资料库。");
      return;
    }
    if (check !== checkNumber) return;
    if (locked) requests = new AbortController();
    locked = false;
    if (cover) {
      document.title = previousTitle;
      document.body.style.removeProperty("display");
      document.body.inert = false;
      cover.close();
      cover.remove();
      cover = null;
    }
    return true;
  } catch {
    if (check === checkNumber) lock("暂时无法验证账户，已暂停读写。请检查网络后重新验证，未保存内容仅保留在此页。");
  }
}

// A marker export can come entirely from memory, including after a file picker was open.
export async function requireAccount(id) {
  if (owner !== id || locked) throw denied();
  if (!await verify() || owner !== id || locked || cover) throw denied();
}

export function bindUpload(request) {
  if (!owner || locked) throw denied();
  request.setRequestHeader("X-Reader-Account", owner);
  if (crypto.randomUUID) request.setRequestHeader("Idempotency-Key",crypto.randomUUID());
  const abort = () => request.abort();
  const signal = requests.signal;
  signal.addEventListener("abort", abort, { once: true });
  request.addEventListener("loadend", () => {
    signal.removeEventListener("abort", abort);
    if (request.status === 401 || request.response?.code === "ACCOUNT_CHANGED") lock();
    else if (request.status === 403) void verify();
  }, { once: true });
}

export async function accountFetch(url, options = {}) {
  if (locked || (!owner && options.method && options.method !== "GET")) throw denied();
  const headers = new Headers(options.headers);
  if (owner) headers.set("X-Reader-Account", owner);
  if (options.method === "POST" && crypto.randomUUID && !headers.has("Idempotency-Key") &&
      (url === "/api/v1/documents" || /\/reader\/(ask|explain|threads\/[^/]+\/title)(?:\?|$)/.test(url)))
    headers.set("Idempotency-Key",crypto.randomUUID());
  const signal = options.signal ? AbortSignal.any([requests.signal, options.signal]) : requests.signal;
  const response = await fetch(url, { ...options, headers, signal });
  if (signal.aborted) throw denied();
  if (owner && (response.status === 401 || (response.status === 409 &&
      (await response.clone().json().catch(() => null))?.code === "ACCOUNT_CHANGED"))) {
    lock();
    throw denied();
  }
  if (owner && response.status === 403) void verify();
  return response;
}

window.addEventListener("focus", () => verify());
window.addEventListener("online", () => verify(true));
window.addEventListener("pagehide", event => {
  if (owner && event.persisted) conceal("正在确认登录账户…");
});
window.addEventListener("pageshow", event => { if (event.persisted) verify(true); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) verify(true); });
for (const event of ["drop", "keydown", "paste"]) {
  window.addEventListener(event, e => {
    if (!cover || (e.type !== "drop" && e.target instanceof Node && cover.contains(e.target))) return;
    e.stopImmediatePropagation();
    e.preventDefault();
  }, true);
}
