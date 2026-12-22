const assert = require("node:assert/strict");

// The selection menu now saves a highlight instead of a standalone anchor.
async function markAndRevisit(page, quote) {
  await page.locator("#selection-menu:not([hidden])").waitFor();
  await page.locator("#add-highlight").click();
  const saved = page.waitForResponse(r => r.url().endsWith("/reader/highlights"));
  await page.getByRole("button", { name: "荧光黄", exact: true }).click();
  assert.equal((await saved).status(), 200);
  if (await page.locator("#toggle-assistant").getAttribute("aria-expanded") !== "true") {
    await page.locator("#toggle-assistant").click();
  }
  await page.getByRole("button", { name: "标记", exact: true }).click();
  const marker = page.locator("#anchor-list .citation").filter({ hasText: quote }).first();
  await marker.waitFor();
  await page.locator("#reader").evaluate(el => el.scrollTop = 0);
  await marker.click();
  await page.waitForFunction(expected => {
    const pane = document.querySelector("#reader").getBoundingClientRect();
    return [...(CSS.highlights.get("marker-yellow") || [])].some(range => {
      const rect = range.getBoundingClientRect();
      return range.toString() === expected && rect.top >= pane.top && rect.bottom <= pane.bottom;
    });
  }, quote);
}

module.exports = { markAndRevisit };
