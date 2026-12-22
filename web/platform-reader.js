// The legacy local reader and authenticated platform share the same rendering UI.
const match = /^\/read\/([a-f0-9-]{36})\/?$/i.exec(location.pathname);

function createReader(documentId, request) {
  const root = `/api/v1/documents/${documentId}/reader`;
  let version;
  let progressCsrf;
  let settingsCsrf;
  let accountId;
  const initialVersion = new URL(location.href).searchParams.get("version");

  async function checked(response) {
    if (response.status === 401) {
      if (documentId) location.replace(`/?returnTo=${encodeURIComponent(location.pathname + location.search)}`);
      throw new Error("请先登录。");
    }
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || "请求未完成，请重试。");
    }
    return response;
  }

  async function write(url, body, signal, json = true, method = "POST") {
    const csrf = await (await checked(await request("/api/v1/auth/csrf", { signal }))).json();
    const headers = { [csrf.headerName]: csrf.token };
    if (json) headers["Content-Type"] = "application/json";
    const response = await request(url, { method, headers, body: json ? JSON.stringify(body) : body, signal });
    return (await checked(response)).json();
  }

  return {
    documentId,
    bind(id, boundRequest) { accountId = id; request = boundRequest; },
    async canResume(id) {
      progressCsrf = settingsCsrf = null;
      if (!version) return true;
      const response = await fetch(`/api/v1/documents/${documentId}`, {
        cache: "no-store", headers: { "X-Reader-Account": id }, signal: AbortSignal.timeout(6000),
      });
      return response.ok && (await response.json()).currentVersionId === version;
    },
    get accountId() { return accountId; },
    async ask(data, signal, onEvent) {
      const csrf = await (await checked(await request("/api/v1/auth/csrf", { signal }))).json();
      const response = await checked(await request(root + "/ask", {
        method: "POST", signal, headers: { Accept: "text/event-stream", "Content-Type": "application/json",
          [csrf.headerName]: csrf.token }, body: JSON.stringify(data),
      }));
      if (!response.headers.get("Content-Type")?.includes("text/event-stream")) return response.json();
      const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "", event = "", payload = [];
      try {
        while (true) {
          const { done, value } = await stream.read();
          if (done) break;
          buffer += value;
          let newline;
          while ((newline = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, newline).replace(/\r$/, "");
            buffer = buffer.slice(newline + 1);
            if (line.startsWith("event:")) event = line.slice(6).trim();
            if (line.startsWith("data:")) payload.push(line.slice(5).replace(/^ /, ""));
            if (line || !payload.length) continue;
            const body = JSON.parse(payload.join("\n"));
            if (event === "result") return body;
            if (event === "error") throw new Error(body.message || "阅读助手暂时无法回答。");
            onEvent(event, body);
            event = "";
            payload = [];
          }
        }
        throw new Error("回答连接提前结束，请重试。");
      } finally {
        await stream.cancel().catch(() => {});
        stream.releaseLock();
      }
    },
    async favoriteRequest(method, path, body) {
      const url = `/api/v1${path}`;
      if (method === "GET") return (await checked(await request(url))).json();
      return write(url, body, undefined, true, method);
    },
    async readSettings(signal) {
      const [response, csrf] = await Promise.all([
        request("/api/v1/me/reading-settings", { signal }).then(checked),
        request("/api/v1/auth/csrf", { signal }).then(checked).then(r => r.json()),
      ]);
      settingsCsrf = csrf;
      const settings = await response.json();
      accountId ??= settings.accountId;
      return settings;
    },
    async writeSettings(body, keepalive = false) {
      if (!settingsCsrf) settingsCsrf = await (await checked(await request("/api/v1/auth/csrf"))).json();
      const response = await request("/api/v1/me/reading-settings", { method: "PATCH", keepalive,
        headers: { "Content-Type": "application/json", [settingsCsrf.headerName]: settingsCsrf.token }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 403) settingsCsrf = null;
        const error = new Error(result.error || "阅读设置暂未同步。"); error.status = response.status; throw error;
      }
      return result;
    },
    visit(parseId, signal) { return write(`${root}/progress/visit`, { parseId }, signal); },
    async recordActivity(sample) {
      if (!progressCsrf) progressCsrf = await (await checked(await request("/api/v1/auth/csrf"))).json();
      const response = await request(root + "/activity", {
        method: "POST", keepalive: true,
        headers: { "Content-Type": "application/json", [progressCsrf.headerName]: progressCsrf.token },
        body: JSON.stringify(sample),
      });
      if (response.status === 403) progressCsrf = null;
      if (!response.ok) throw new Error("阅读统计暂未同步。");
    },
    async readProgress(parseId, signal) {
      const [response, csrf] = await Promise.all([
        request(`${root}/progress?parse=${parseId}`, { signal }).then(checked),
        request("/api/v1/auth/csrf", { signal }).then(checked).then(response => response.json()),
      ]);
      progressCsrf = csrf;
      return response.json();
    },
    async writeProgress(body, keepalive = false) {
      if (!progressCsrf) progressCsrf = await (await checked(await request("/api/v1/auth/csrf"))).json();
      const response = await request(`${root}/progress`, { method: "POST", keepalive,
        headers: { "Content-Type": "application/json", [progressCsrf.headerName]: progressCsrf.token }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 403) progressCsrf = null;
        const error = new Error(result.error || "阅读进度暂未同步，请稍后重试。");
        error.status = response.status;
        throw error;
      }
      return result;
    },
    createThread(data) { return write(root + "/threads", data); },
    threadTopic(id, parse) { return write(root + "/threads/" + id + "/title?parse=" + parse, {}); },
    renameThread(id, data) { return write(root + "/threads/" + id, data, undefined, true, "PUT"); },
    deleteThread(id, parse, lastAnswer) {
      return write(root + "/threads/" + id + "?" + new URLSearchParams({ parse, lastAnswer }), undefined, undefined, true, "DELETE");
    },
    saveLearning(data) { return write(root + "/learning", data, undefined, true, "PUT"); },
    async deleteRecord(answerId) {
      return write(`${root}/records/${answerId}`, undefined, undefined, true, "DELETE");
    },
    async todos(method, suffix = "", body) {
      const url = `/api/v1/documents/${documentId}/todos${suffix}`;
      if (method === "GET") return (await checked(await request(url))).json();
      return write(url, body, undefined, true, method);
    },
    async api(path, data, signal) {
      const url = root + path.replace(/^\/api/, "");
      if (data === undefined) return (await checked(await request(url, { signal }))).json();
      return write(url, data, signal);
    },
    async file(hash, signal, versionId) {
      const query = new URLSearchParams();
      if (versionId) query.set("version", versionId);
      else if (hash) query.set("sha256", hash);
      else if (!version && initialVersion) query.set("version", initialVersion);
      const response = await checked(await request(`${root}/file?${query}`, { signal }));
      return response;
    },
    async save(file, signal) {
      const form = new FormData();
      form.set("file", file);
      form.set("baseVersion", version);
      const result = await write(`${root}/save`, form, signal, false);
      version = result.version_id;
      return result;
    },
    async snapshot(versionId, parseId, signal, progress) {
      const query = new URLSearchParams({ version: versionId });
      if (parseId) query.set("parse", parseId);
      while (true) {
        signal.throwIfAborted();
        const response = await request(`${root}/snapshot?${query}`, { signal });
        if (response.status === 422) {
          const error = await response.json();
          const failure = new Error((error.error || "文档解析失败。") + " 解析任务编号 " + versionId);
          failure.retryVersion = versionId;
          throw failure;
        }
        const result = await (await checked(response)).json();
        if (result.state === "ready") {
          version = result.version_id;
          return result;
        }
        progress(result.state === "running" ? "正在由服务端解析并建立索引…" : "正在等待服务端解析…");
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, 700);
          const abort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
          signal.addEventListener("abort", abort, { once: true });
        });
      }
    },
    async importFile(file) {
      const form = new FormData();
      form.set("file", file);
      const uploaded = await write("/api/v1/documents", form, undefined, false);
      location.assign(`/read/${uploaded.id}`);
    },
    url(versionId) { return `/read/${documentId}?version=${versionId}`; },
    download() { return `${root}/file?version=${version}`; },
  };
}

export const platformReader = match ? createReader(match[1]) : null;
export const accountReadingSettings = request => createReader(null, request);
