// Anonymous, read-only smoke test. Exercise the header again after browser history navigation.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const { join } = require("node:path");

const base = process.env.READER_TEST_URL || "http://127.0.0.1:8080";
async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.READER_TEST_CHROME,
    args: process.platform === "darwin" ? ["--enable-gpu", "--use-angle=metal"] : [],
  });
  try {
    for (const [width, blockFont, disableGL] of [[1280, false, false], [1280, true, false], [390, false, false], [390, true, true]]) {
      const page = await browser.newPage({ viewport: { width, height: 800 }, deviceScaleFactor: 2 });
      page.setDefaultTimeout(10000);
      await page.route("**/*", route => {
        const url = new URL(route.request().url());
        if (url.origin !== base || route.request().method() !== "GET" ||
            (blockFont && url.pathname.endsWith("/caveat-logo.woff2"))) return route.abort();
        return route.continue();
      });
      await page.addInitScript(disable => {
        const original = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
          if (disable && kind === "webgl2") return null;
          return original.call(this, kind, ...args);
        };
        window.logoFrames = { overlap: 0, textDraws: 0 };
        const fill = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function(text, ...args) {
          if (text === "helpMeRead") window.logoFrames.textDraws++;
          return fill.call(this, text, ...args);
        };
        function sample() {
          const fallback = document.querySelector(".home-brand-fallback");
          const canvas = document.querySelector(".neon-logo-canvas");
          if (fallback && canvas && getComputedStyle(fallback).visibility === "visible" &&
              getComputedStyle(canvas).visibility === "visible") window.logoFrames.overlap++;
          requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      }, disableGL);
      await page.goto(base + "/");
      for (const visit of ["first", "return"]) {
        if (visit === "return") {
          await page.goto(base + "/assets/app-navigation.css");
          await page.goBack();
        }
        const brand = page.getByRole("img", { name: "helpMeRead", exact: true });
        await brand.waitFor();
        const canvas = brand.locator(".neon-logo-canvas");
        if (!disableGL) await brand.locator("canvas[data-rendered]").waitFor();
        else await page.evaluate(() => document.fonts.ready);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const stats = await page.evaluate(() => window.logoFrames);
        assert.equal(stats.overlap, 0, JSON.stringify(stats));
        assert.equal(stats.textDraws, 0, "The dynamic wordmark must not depend on system fonts");
        assert.equal(await canvas.isVisible(), !disableGL);
        assert.equal(await brand.locator(".home-brand-fallback").isVisible(), disableGL);
        const mask = await brand.locator(".home-brand-fallback").evaluate(node => getComputedStyle(node).maskImage);
        assert.ok(mask.includes("data:image/svg+xml"), "Missing embedded Caveat outline");
        if (process.env.READER_LOGO_SCREENSHOTS) await brand.screenshot({
          path: join(process.env.READER_LOGO_SCREENSHOTS, `logo-${width}-${blockFont}-${visit}.png`),
        });
      }
      await page.close();
      console.log("Logo OK", { width, blockFont, disableGL });
    }
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
