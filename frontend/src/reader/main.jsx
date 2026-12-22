import { mountPage } from "../shared/page.jsx";
import { ReaderPage } from "./ReaderPage.jsx";

import { platformReader } from "/platform-reader.js";
import { accountFetch, bindAccount } from "../shared/account-session.js";

async function start() {
  if (platformReader) {
    const response = await fetch("/api/v1/me", { cache: "no-store" });
    if (response.status === 401) return location.replace("/?returnTo=" + encodeURIComponent(location.pathname + location.search));
    if (!response.ok) throw Error("account");
    const { id } = await response.json();
    bindAccount(id, platformReader.canResume);
    platformReader.bind(id, accountFetch);
  }
  mountPage(ReaderPage);
  await import("./controller.jsx");
}

try { await start(); }
catch (error) {
  document.body.textContent = "暂时无法打开阅读器，请刷新重试。";
  throw error;
}
