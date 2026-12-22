const { waitForLibraryContent } = require("./library-sidebar.cjs");
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { readFile } = require("node:fs/promises");
const { setTimeout: delay } = require("node:timers/promises");

const base = process.env.READER_TEST_URL || "http://127.0.0.1:8080";
const home = base + "/";

async function api(page, method, path, body, expected = 200) {
  const result = await page.evaluate(async ({ method, path, body }) => {
    const headers = {};
    let payload;
    if (method !== "GET") {
      const csrf = await fetch("/api/v1/auth/csrf").then(response => response.json());
      headers[csrf.headerName] = csrf.token;
      headers["X-Reader-Account"] = csrf.accountId || "";
      if (body?.upload) {
        payload = new FormData();
        payload.append("file", new Blob([new Uint8Array(body.bytes ?? new TextEncoder().encode(body.text))]), body.upload);
      } else if (body !== undefined) {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
      }
    }
    const response = await fetch("/api/v1" + path, { method, headers, body: payload });
    return { status: response.status, data: await response.json() };
  }, { method, path, body });
  assert.equal(result.status, expected, JSON.stringify(result));
  return result.data;
}

async function login(page, email, password, register = false, expectedFinish = "silver") {
  await page.goto(home);
  await page.locator(".guest-login").waitFor();
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.getByRole("button", { name: "试读全文" }).click();
  await page.getByRole("dialog", { name: "试读文档" }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "资料库" }).click();
  await page.getByRole("dialog", { name: "登录 helpMeRead" }).waitFor();
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.getByRole("button", { name: register ? "登录账户" : "搜索", exact: true }).click();
  if (register) await require("./invited.cjs").inviteForm(page, email, "林晓", password);
  else {
    await page.getByLabel("邮箱").fill(email);
    await page.getByLabel("密码", { exact: true }).fill(password); await page.locator('input[name="agreement"]').check();
  }
  await page.evaluate(() => {
    window.passFlights = [];
    document.addEventListener("animationstart", event => {
      if (event.animationName !== "signin-across") return;
      const card = event.target.querySelector(".signin-pass");
      window.passFlights.push(card?.dataset.finish);
    });
  });
  await page.getByRole("button", { name: register ? "创建账号" : "登录", exact: true }).click();
  await page.waitForURL(home);
  await page.getByRole("button", { name: "展开侧栏" }).waitFor();
  const reduced = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  assert.deepEqual(await page.evaluate(() => window.passFlights), reduced ? [] : [expectedFinish]);
  assert.equal(await page.locator(".signin-flight").count(), 0);
  if (!register) {
    const field = page.getByRole("searchbox");
    await field.waitFor();
    assert(await field.evaluate(input => document.activeElement === input));
    await page.keyboard.press("Escape");
  }
}

async function visit(page, item) {
  const path = "/documents/" + item.id + "/reader";
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await page.request.get(base + "/api/v1" + path + "/snapshot");
    const snapshot = await response.json();
    if (snapshot.state === "ready") {
      await api(page, "POST", path + "/progress/visit", { parseId: snapshot.parse_id });
      return;
    }
    assert.notEqual(snapshot.state, "failed", JSON.stringify(snapshot));
    await delay(250);
  }
  assert.fail("解析超时：" + item.name);
}

async function assertCentered(page, expected) {
  await page.waitForFunction(expected => {
    const tile = document.querySelector(".home-tile[data-selected]");
    const box = tile?.getBoundingClientRect();
    return box && document.querySelectorAll(".home-tile").length === expected &&
      Math.abs(box.x + box.width / 2 - innerWidth / 2) < 2 && document.documentElement.scrollWidth <= innerWidth;
  }, expected);
}

async function assertFits(page, expected) {
  await page.waitForFunction(expected => {
    const row = document.querySelector(".home-recent");
    const cards = [...row.querySelectorAll(".home-tile-face")];
    if (cards.length !== expected) return false;
    const bounds = row.getBoundingClientRect();
    const tiles = cards.map(card => card.getBoundingClientRect());
    return tiles.every((tile, index) => tile.left >= bounds.left && tile.right <= bounds.right - 2 &&
      Math.abs(tile.bottom - tiles[0].bottom) < 1 && (index === 0 || tile.left >= tiles[index - 1].right)) &&
      document.documentElement.scrollWidth <= document.documentElement.clientWidth;
  }, expected);
}

async function screenshot(page, name) {
  if (process.env.READER_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.READER_SCREENSHOT_DIR, name), animations: "disabled" });
  }
}

(async () => {
  const engine = process.env.READER_TEST_BROWSER === "webkit" ? webkit : chromium;
  const browser = await engine.launch();
  const password = require("./invited.cjs").samplePassword();
  const email = `home-preview-${randomUUID()}@example.invalid`;
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let registered = false;
  try {
    await login(page, email, password, true);
    registered = true;
    const notes = [
      ["海岸气象笔记.md", "潮间带的风速在日出后上升，岩面温度随潮水退去而变化。记录覆盖三个观测时段。"],
      ["山脊植被报告.md", "北坡的灌木沿裸露岩面分布，高处样地的植株密度较低。"],
      ["云层识别教程.md", "先观察云底高度，再比较云块的边界和阴影。示例选自山脊观测。"],
      ["港口夜航笔记.md", "记录夜间航标的灯色、周期与方位，方便回看当晚的航线。"],
      ["纸质档案整理指南.md", "按档案来源分组，登记日期，再把同一批文件夹入保护封套。"],
      ["城市树冠调查报告.md", "调查员逐街记录树种和冠幅，估算街道在正午的遮阴范围。"],
      ["星空观测笔记.md", "入夜后以天顶附近的明亮星座校准方向，再记录云层变化。"],
      ["珊瑚礁长期监测报告与逐站观测记录及现场采样说明".repeat(3) + ".md", "采样记录包括水温、深度以及相邻站点的差异。"],
    ];
    const documents = [];
    for (const [upload, text] of notes) documents.push(await api(page, "POST", "/documents", { upload, text }, 201));
    const fixtures = join(__dirname, "../../tests/fixtures");
    for (const name of ["field-notes.pdf", "admission-rules.docx"]) {
      documents.push(await api(page, "POST", "/documents", { upload: name, bytes: [...await readFile(join(fixtures, name))] }, 201));
    }
    const unread = await api(page, "POST", "/documents", { upload: "unread.md", text: "尚未打开的文档。" }, 201);
    const sample = { endMs: Date.now() - 2000, elapsedMs: 15000, characters: 65 };
    const record = id => api(page, "POST", "/documents/" + id + "/reader/activity", sample);
    assert.equal((await record(documents[0].id)).acceptedMs, 15000);
    assert.equal((await record(documents[1].id)).acceptedMs, 0);
    assert.equal((await api(page, "GET", "/me/reader-card")).totalMs, 15000);
    const accountId = (await api(page, "GET", "/me")).id;
    await api(page, "PATCH", "/me/reader-card", { accountId, finish: "gold" }, 400);
    await api(page, "PATCH", "/me/reader-card", { accountId, finish: "silver" });
    for (const item of [...documents].reverse()) await visit(page, item);
    const storageFolder = await api(page, "POST", "/folders", { name: "普通存档" }, 201);
    for (const item of documents.slice(0, 2)) {
      await api(page, "PATCH", "/documents/" + item.id, { name: item.name, folderId: storageFolder.id, revision: item.revision });
    }
    const withPaper = await api(page, "POST", "/folders", { name: "野外观测" }, 201);
    const empty = await api(page, "POST", "/folders", { name: "待整理" }, 201);
    await api(page, "PUT", "/documents/" + documents[0].id + "/favorite", {});

    await api(page, "PUT", "/folders/" + withPaper.id + "/documents", { documentIds: [documents[0].id] });
    await page.goto(base + "/library.html");
    await page.locator("#library-sidebar").waitFor();
    await page.locator("#library-sidebar").getByRole("button", { name: "文件夹", exact: true }).click();
    const gallery = page.locator("#folder-browser");
    assert.equal(await page.getByRole("button", { name: "置顶", exact: true }).count(), 0);
    const galleryOrder = () => gallery.locator(".gallery-folder-caption h3").allTextContents();
    const waitForGalleryOrder = names => page.waitForFunction(names => {
      const rendered = [...document.querySelectorAll("#folder-browser .gallery-folder-caption h3")];
      return rendered.map(node => node.textContent).join("|") === names.join("|");
    }, names);
    const firstFolder = gallery.getByRole("button", { name: "野外观测", exact: true });
    await firstFolder.click({ button: "right" });
    assert.equal(await page.getByRole("menu").count(), 0);
    assert.deepEqual(await galleryOrder(), ["普通存档", "野外观测", "待整理"]);
    assert.equal(await gallery.getByRole("img", { name: "已置顶" }).count(), 0);
    assert.equal(await firstFolder.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(61, 139, 255)");
    await firstFolder.click();
    await page.getByRole("button", { name: "置顶", exact: true }).waitFor();
    await screenshot(page, "favorite-folder-pin.png");
    await page.getByRole("button", { name: "置顶", exact: true }).click();
    await page.getByRole("button", { name: "取消置顶", exact: true }).waitFor();
    const sidebar = page.locator("#library-sidebar");
    assert.equal(await sidebar.getByText("野外观测").count(), 0);
    assert.equal(await sidebar.getByText("普通存档").count(), 0);
    const activeFolder = sidebar.getByRole("button", { name: "文件夹", exact: true });
    assert.equal(await activeFolder.getAttribute("aria-current"), "page");
    assert.equal(await page.locator("#library-sidebar [aria-current=page]").count(), 1);
    await page.getByRole("button", { name: "上一步", exact: true }).click();
    await firstFolder.waitFor();
    await waitForGalleryOrder(["野外观测", "普通存档", "待整理"]);
    assert.equal(await page.locator("#library-sidebar").getByRole("button", { name: "文件夹", exact: true }).getAttribute("aria-current"), "page");
    assert.equal(await sidebar.getByRole("button", { name: "文件夹", exact: true }).count(), 1);
    const pinnedFolder = gallery.locator(".gallery-folder").first();
    await pinnedFolder.getByRole("img", { name: "已置顶" }).waitFor();
    assert.equal(await page.locator("#library-sidebar .favorites-nav button").count(), 1);
    await screenshot(page, "favorites-blue-pinned.png");
    await gallery.getByRole("button", { name: "待整理", exact: true }).click();
    await page.getByRole("button", { name: "置顶", exact: true }).click();
    await page.getByRole("button", { name: "取消置顶", exact: true }).waitFor();
    await page.getByRole("button", { name: "上一步", exact: true }).click();
    await firstFolder.waitFor();
    await waitForGalleryOrder(["待整理", "野外观测", "普通存档"]);

    await page.goto(home);
    const tiles = page.locator(".home-tile");
    const folders = page.locator(".home-folder-row .gallery-folder");
    await assertFits(page, 8);
    await page.waitForFunction(() => document.querySelectorAll(".home-folder-row .gallery-folder").length === 2);
    assert.equal(await page.locator(".home-nav").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0)");
    assert.deepEqual(await folders.locator("h3").allTextContents(), ["待整理", "野外观测"]);
    assert.equal(await folders.getByRole("img", { name: "已置顶" }).count(), 2);
    assert.equal(await folders.first().locator(".gallery-folder-cover").evaluate(node =>
      getComputedStyle(node).backgroundColor), "rgb(61, 139, 255)");
    await page.getByRole("img", { name: "helpMeRead", exact: true }).waitFor();
    const snow = page.locator(".home-snow");
    await snow.locator("canvas").waitFor();
    assert.deepEqual(await snow.evaluate(node => {
      const style = getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      const homeBounds = node.parentElement.getBoundingClientRect();
      return [style.pointerEvents, style.zIndex, bounds.width === homeBounds.width,
        bounds.height === homeBounds.height, bounds.height >= innerHeight];
    }), ["none", "-1", true, true, true]);
    await page.locator(".home-brand").click();
    assert.equal(await page.locator(".home-wordmark").evaluate(node => getComputedStyle(node).zIndex), "-2");
    await page.locator(".home-wordmark canvas").hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".tech-text")).cursor === "pointer");
    await page.waitForFunction(() => {
      const canvas = document.querySelector(".home-wordmark canvas");
      if (!canvas?.width || !canvas.height) return false;
      return canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data
        .some((value, index) => index % 4 === 3 && value > 0);
    });
    assert.equal(await page.locator(".console-home").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(255, 255, 255)");
    assert.equal(await page.locator(".home-shelves").evaluate(node => getComputedStyle(node).backgroundColor), "rgba(0, 0, 0, 0)");
    assert((await page.locator(".home-info").boundingBox()).x >= 640);
    const before = await api(page, "GET", "/documents?view=recent&offset=0");
    assert(!before.some(item => item.id === unread.id));
    await page.waitForFunction(() => document.querySelector(".home-info p")?.textContent.includes("潮间带"));
    assert.equal(await page.locator(".home-info h1").textContent(), notes[0][0]);
    const homeMeta = page.locator(".home-info-meta");
    assert.deepEqual(await homeMeta.locator("span").allTextContents(), ["林晓", "普通存档、野外观测"]);
    assert(Math.abs((await folders.first().boundingBox()).width / (await tiles.nth(1).boundingBox()).width - 2) < .01);
    await screenshot(page, "home-fixed-tiles-desktop.png");
    const calendar = page.locator(".reading-calendar");
    await calendar.locator('button[data-level="1"]').last().waitFor();
    assert.equal(await calendar.locator("button[data-date]").count(), 365);
    await calendar.getByLabel("统计指标").selectOption("characters");
    await calendar.getByText(/累计约 65 字/).waitFor();
    await calendar.locator('button[data-level="1"]').last().click();
    await calendar.getByRole("link", { name: /海岸气象笔记/ }).waitFor();
    await screenshot(page, "home-calendar.png");
    await calendar.getByLabel("收起当日记录").click();
    await calendar.getByLabel("统计指标").selectOption("elapsedMs");
    await page.evaluate(() => window.scrollTo(0, 0));

    const recent = page.locator(".home-recent");
    const fixedPositions = () => page.locator(".home-tile, .home-recent, .home-folder-row").evaluateAll(nodes =>
      nodes.map(node => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y, width, height];
      }));
    const initialPositions = await fixedPositions();
    await recent.evaluate(row => {
      row.dataset.motionCount = "0";
      row.addEventListener("transitionrun", event => {
        if (event.propertyName === "transform") {
          row.dataset.motionCount = String(Number(row.dataset.motionCount) + 1);
        }
      });
    });
    const tileTargets = await tiles.evaluateAll(cards => cards.map(card => {
      const rect = card.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }));
    await page.mouse.move(tileTargets[1].x, tileTargets[1].y);
    await homeMeta.getByText("普通存档", { exact: true }).waitFor();
    await page.mouse.move(tileTargets[2].x, tileTargets[2].y);
    await homeMeta.getByText("未归类", { exact: true }).waitFor();
    for (const index of [2, 4, 7]) {
      await page.mouse.move(tileTargets[index].x, tileTargets[index].y);
      assert.deepEqual(await fixedPositions(), initialPositions);
    }
    await page.waitForFunction(name => document.querySelector(".home-info h1")?.textContent === name, notes[7][0]);
    await page.waitForFunction(() => {
      const row = document.querySelector(".home-recent");
      return Number(row.dataset.motionCount) >= 2 && row.getAnimations({ subtree: true }).length === 0;
    });
    await assertFits(page, 8);
    assert.deepEqual(await fixedPositions(), initialPositions);
    const restingScale = await tiles.last().locator(".home-tile-face").evaluate(node =>
      new DOMMatrix(getComputedStyle(node).transform).a);
    assert(restingScale > 1.19 && restingScale < 1.22);
    await screenshot(page, "home-fixed-tiles-desktop-alt.png");
    await page.mouse.move(3, 3);
    assert.equal(await recent.evaluate(row => row.getAnimations({ subtree: true }).length), 0);
    assert.equal(await tiles.last().getAttribute("aria-current"), "true");
    assert.equal(await page.locator(".home-info h1").textContent(), notes[7][0]);
    assert.deepEqual((await api(page, "GET", "/documents?view=recent&offset=0")).map(row => row.lastReadAt), before.map(row => row.lastReadAt));

    await page.emulateMedia({ reducedMotion: "reduce" });
    await tiles.nth(3).hover();
    await page.waitForFunction(name => document.querySelector(".home-info h1")?.textContent === name, notes[3][0]);
    assert.equal(await recent.evaluate(row => row.getAnimations({ subtree: true }).length), 0);
    await page.mouse.move(2, 2);
    await page.getByRole("button", { name: "展开侧栏" }).focus();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      if (await recent.evaluate(row => row.contains(document.activeElement))) break;
    }
    assert(await recent.evaluate(row => row.contains(document.activeElement)));
    await page.keyboard.press("Home");
    assert.equal(await page.locator(".home-info h1").textContent(), notes[0][0]);
    await page.keyboard.press("End");
    assert.equal(await page.locator(".home-info h1").textContent(), notes[7][0]);
    await page.setViewportSize({ width: 320, height: 510 });
    await assertCentered(page, 8);
    assert.equal(await page.locator(".home-info h1").textContent(), notes[7][0]);
    assert(await page.locator(".home-tile[data-selected]").evaluate(node => document.activeElement === node));

    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" });
    await login(mobile, email, password);
    await assertCentered(mobile, 8);
    await mobile.getByRole("button", { name: "待整理", exact: true }).waitFor();
    assert.deepEqual(await mobile.locator(".home-tile").evaluateAll(nodes => nodes.map(n => n.getAttribute("href"))),
      before.slice(0,8).map(doc => "/read/" + doc.id));
    const flap = mobile.locator(".home-folder-row .gallery-folder-cover").last();
    await flap.hover();
    assert.equal(await flap.evaluate(el => getComputedStyle(el).getPropertyValue("--flap-angle").trim()), "0deg");
    await screenshot(mobile, "home-fixed-tiles-mobile.png");
    const mobileCards = mobile.locator(".home-tile");
    await mobileCards.nth(1).tap();
    assert.equal(mobile.url(), home);
    assert.equal(await mobile.locator(".home-info h1").textContent(), notes[1][0]);
    await assertCentered(mobile, 8);
    const opened = mobile.waitForResponse(response => response.url().endsWith("/reader/progress/visit") && response.ok());
    await mobileCards.nth(1).tap();
    await mobile.waitForURL(base + "/read/" + documents[1].id);
    await opened;
    await mobile.goBack();
    await mobile.waitForURL(home);
    await mobile.waitForFunction(name => document.querySelector(".home-tile")?.getAttribute("aria-label") === name, notes[1][0]);
    await mobile.getByRole("button", { name: "搜索", exact: true }).tap();
    const mobileSearch = mobile.getByRole("search", { name: "站内搜索" });
    await mobileSearch.getByRole("searchbox").waitFor();
    assert.equal(mobile.url(), home);
    assert.equal(await mobile.getByRole("dialog").count(), 0);
    assert(await mobileSearch.locator(".home-search-capsule").evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && document.documentElement.scrollWidth === innerWidth;
    }));
    await mobile.locator(".home-info h1").tap();
    await mobileSearch.getByRole("searchbox").waitFor({ state: "hidden" });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("button", { name: "展开侧栏" }).click();
    await page.getByRole("dialog", { name: "侧栏" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    assert(await page.getByRole("button", { name: "展开侧栏" }).evaluate(node => node === document.activeElement));

    const pinned = page.getByRole("button", { name: "野外观测", exact: true });
    const paper = folders.filter({ hasText: "野外观测" }).locator(".gallery-paper");
    await paper.waitFor();
    assert.equal(await paper.getAttribute("href"), "/read/" + documents[0].id);
    await pinned.click();
    await page.waitForURL(base + "/library.html");
    await waitForLibraryContent(page, "野外观测");

    await page.getByRole("button", { name: "上一步", exact: true }).click();
    await page.getByRole("heading", { name: "文件夹", exact: true, level: 1 }).waitFor();
    await page.getByRole("button", { name: "上一步", exact: true }).click();
    await page.waitForURL(home);
    await page.getByRole("button", { name: "下一步", exact: true }).click();
    await waitForLibraryContent(page, "文件夹");
    await page.getByRole("button", { name: "上一步", exact: true }).click();
    await page.waitForURL(home);
    await page.getByRole("button", { name: "账户", exact: true }).click();
    assert.deepEqual(await page.locator("#account-options button").allTextContents(), ["个人资料", "设置", "账户与安全", "退出账户"]);
    await page.getByRole("button", { name: "个人资料", exact: true }).click();
    const account = page.getByRole("dialog", { name: "账户", exact: true });
    assert.equal(await account.getByText("登录设备").count(), 0);
    const { readerId } = await api(page, "GET", "/me");
    assert.match(readerId, /^\d{5,}$/);
    await account.getByText(readerId, { exact: true }).waitFor();
    const card = account.locator(".reader-card > .reflective-card");
    await card.getByText("林晓", { exact: true }).waitFor();
    assert.match(await card.locator(".pass-days").textContent(), /^已加入 \d+ 天$/);
    assert.equal(await card.locator(".pass-wordmark").textContent(), "helpMeRead");
    const locked = account.getByRole("button", { name: /预览香槟金/ });
    await locked.hover();
    assert.equal(await card.getAttribute("data-finish"), "silver");
    await locked.click();
    const preview = page.getByRole("dialog", { name: "香槟金款式预览" });
    await preview.getByText("未解锁").waitFor();
    assert.equal(await preview.locator(".reflective-card").getAttribute("data-finish"), "gold");
    assert.equal(await card.getAttribute("data-finish"), "silver");
    assert(await card.locator("video").evaluate(node => node.paused));
    await page.keyboard.press("Escape");
    await preview.waitFor({ state: "hidden" });
    assert(await locked.evaluate(node => document.activeElement === node));
    assert.equal((await api(page, "GET", "/me/reader-card")).finish, "silver");
    await account.getByRole("button", { name: "账户与安全" }).click();
    assert.equal(await account.locator(".account-info dd").nth(1).textContent(), email + "已验证");
    await account.getByRole("button", { name: "阅读设置" }).click();
    assert.equal(page.url(), home);
    const savedTheme = page.waitForResponse(response => response.url().endsWith("/me/reading-settings") &&
      response.request().method() === "PATCH" && response.ok());
    await account.getByLabel("阅读主题").selectOption("dark");
    await savedTheme;
    await screenshot(page, "home-account-page.png");
    await page.keyboard.press("Escape");
    await account.waitFor({ state: "hidden" });
    assert(await page.getByRole("button", { name: "账户", exact: true }).evaluate(node => node === document.activeElement));

    const search = page.getByRole("search", { name: "站内搜索" });
    const toggle = search.getByRole("button", { name: "搜索", exact: true });
    const toggleBounds = await toggle.boundingBox();
    const libraryBounds = await page.getByRole("link", { name: "资料库", exact: true }).boundingBox();
    const accountBounds = await page.getByRole("button", { name: "账户", exact: true }).boundingBox();
    const layoutBeforeSearch = await fixedPositions();
    assert(toggleBounds.x >= libraryBounds.x + libraryBounds.width && toggleBounds.x < accountBounds.x);
    assert(toggleBounds.x - (libraryBounds.x + libraryBounds.width) < 10);
    await toggle.hover();
    const searchInput = search.getByRole("searchbox", { name: "搜索文件名或正文" });
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.equal(await searchInput.count(), 0);
    await toggle.click();
    await searchInput.waitFor();
    await page.waitForFunction(() => document.querySelector(".home-search-capsule").getBoundingClientRect().width >= 209);
    assert.equal(await page.getByRole("dialog").count(), 0);
    assert.deepEqual(await fixedPositions(), layoutBeforeSearch);
    await page.locator(".home-info h1").click();
    await searchInput.waitFor({ state: "hidden" });
    await page.keyboard.press("Control+k");
    await searchInput.waitFor();
    assert(await searchInput.evaluate(node => node === document.activeElement));
    assert.equal(await search.locator(".home-search-capsule").evaluate(node => getComputedStyle(node).outlineStyle), "none");
    await searchInput.fill("海岸气象");
    const named = search.getByRole("link", { name: notes[0][0], exact: true });
    await named.waitFor();
    assert.equal(await named.getAttribute("href"), "/read/" + documents[0].id);
    assert.equal(page.url(), home);
    await search.getByRole("button", { name: "清除搜索" }).click();
    assert.equal(await searchInput.inputValue(), "");
    await named.waitFor({ state: "hidden" });
    await searchInput.fill("岩面温度");
    const hit = search.locator(".body-hit").filter({ hasText: "岩面温度" });
    await hit.locator("mark").getByText("岩面温度", { exact: true }).waitFor();
    assert.equal(page.url(), home);
    await screenshot(page, "home-search-compact.png");
    const found = page.waitForResponse(response => response.url().includes("/reader/search-hit?") && response.ok());
    await hit.click();
    await found;
    await page.waitForFunction(() => [...(CSS.highlights.get("citation") || [])]
      .map(range => range.toString()).join("") === "岩面温度");

    await page.route("**/folders/previews", route => route.fulfill({ status: 503, json: {} }));
    await page.goto(home);
    await page.getByRole("button", { name: "待整理", exact: true }).waitFor();
    const failedPin = `**/folders/${empty.id}/star`;
    await page.route(failedPin, route => route.fulfill({ status: 503, json: { error: "请求失败，请稍后重试。" } }));
    await page.getByRole("button", { name: "待整理", exact: true }).click({ button: "right" });
    assert.equal(await page.getByRole("menu").count(), 0);
    await page.getByRole("button", { name: "待整理", exact: true }).click();
    await waitForLibraryContent(page, "待整理");
    await page.getByRole("button", { name: "取消置顶", exact: true }).click();
    await page.locator("#status").getByText("请求失败，请稍后重试。").waitFor();
    await page.unroute(failedPin);
    await page.getByRole("button", { name: "取消置顶", exact: true }).click();
    await page.getByRole("button", { name: "置顶", exact: true }).waitFor();
    await page.goto(home);
    await page.getByRole("button", { name: "野外观测", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "待整理", exact: true }).count(), 0);
    await page.getByRole("button", { name: "野外观测", exact: true }).click();
    await waitForLibraryContent(page, "野外观测");
    await page.getByRole("button", { name: "取消置顶", exact: true }).click();
    await page.getByRole("button", { name: "置顶", exact: true }).waitFor();
    await page.goto(home);
    await page.locator(".home-recent .home-tile").first().waitFor();
    assert.equal(await page.locator(".home-folder-row").count(), 0);
    assert.equal((await api(page, "GET", "/documents/" + documents[0].id + "/favorite")).saved, true);
    await page.getByRole("button", { name: "账户", exact: true }).click();
    await page.getByRole("button", { name: "退出账户", exact: true }).click();
    await page.locator(".guest-login").waitFor();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    // A saved selection takes priority even when a higher tier is unlocked.
    await page.route("**/me/reader-card", route => route.fulfill({ json: {
      finish: "aurora", totalMs: 350 * 3600000, hours: { silver: 0, gold: 10, ice: 50, aurora: 100, onyx: 300 },
    } }), { times: 1 });
    await login(page, email, password, false, "aurora");
    assert.deepEqual(errors, []);
    console.log("首页浏览器验收通过：全文与文件名搜索、原文定位、账户与偏好、触屏和收藏夹");
  } finally {
    if (registered) await api(page, "DELETE", "/me", { password }).catch(() => {});
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
