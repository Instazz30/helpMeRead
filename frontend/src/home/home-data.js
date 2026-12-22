import { accountFetch, bindAccount } from "../shared/account-session.js";
import { useCallback, useEffect, useRef, useState } from "react";

const recentPath = "/documents?view=recent&offset=0&limit=8";
const foldersPath = "/folders";

async function request(path, options = {}) {
  const response = await accountFetch("/api/v1" + path, { cache: "no-store", ...options });
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) {
    throw Object.assign(new Error(data?.error || "请求未完成，请重试。"), { status: response.status });
  }
  return data;
}

export function useHomeData() {
  // undefined while checking the session, null for a guest.
  const [account, setAccount] = useState(undefined);
  const [documents, setDocuments] = useState([]);
  const [folders, setFolders] = useState([]);
  const [previews, setPreviews] = useState([]);
  const [failed, setFailed] = useState(false);
  const accountId = useRef(null);
  const load = useRef(null);
  const generation = useRef(0);

  const expire = useCallback(() => {
    generation.current++;
    load.current?.abort();
    accountId.current = null;
    setAccount(null);
    setDocuments([]);
    setFolders([]);
    setPreviews([]);
    document.documentElement.dataset.theme = "system";
  }, []);

  const requestForSession = useCallback(async (path, options) => {
    try {
      return await request(path, options);
    } catch (error) {
      if (error.status === 401 && !options?.signal?.aborted) expire();
      throw error;
    }
  }, [expire]);

  const refresh = useCallback(async () => {
    load.current?.abort();
    const controller = new AbortController();
    load.current = controller;
    const version = ++generation.current;
    const options = { signal: controller.signal };
    function current() { return !controller.signal.aborted && version === generation.current; }
    function onError(error, visible = false) {
      if (!current()) return;
      if (error.status === 401) expire();
      else if (visible) setFailed(true);
    }
    setFailed(false);
    let user;
    try { user = await request("/me", options); }
    catch (error) { onError(error, true); return; }
    if (!current()) return;
    if (user.id !== accountId.current) {
      if (accountId.current !== null) {
        setDocuments([]);
        setFolders([]);
        setPreviews([]);
      }
      bindAccount(user.id);
      accountId.current = user.id;
    }
    setAccount(user);
    const accept = apply => value => { if (current()) apply(value); };
    const read = (path, apply, visible) => request(path, options).then(accept(apply)).catch(error => onError(error, visible));
    void read(foldersPath, setFolders, true);
    void read(foldersPath + "/previews", setPreviews, false);
    for (let attempt = 0; attempt < 9 && current() && !document.hidden; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1600));
      if (!current() || document.hidden) break;
      const pending = await request(recentPath, options).then(rows => {
        if (current()) setDocuments(rows.slice(0, 8));
        return rows.some(row => row.homeInfoPending || ["queued", "running"].includes(row.parseState));
      }).catch(error => { onError(error, attempt === 0); return false; });
      if (!pending) break;
    }
  }, [expire]);

  useEffect(() => {
    function resume(event) {
      if (!document.hidden && (event.type !== "pageshow" || event.persisted)) void refresh();
    }
    function suspend() {
      load.current?.abort();
    }
    void refresh();
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("pageshow", resume);
    window.addEventListener("pagehide", suspend);
    return () => {
      suspend();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("pageshow", resume);
      window.removeEventListener("pagehide", suspend);
    };
  }, [refresh]);

  return { account, documents, folders, previews, refresh, failed, request: requestForSession, expire };
}
