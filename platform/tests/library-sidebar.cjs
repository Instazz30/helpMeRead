async function waitForLibraryContent(page, name = "全部文档") {
  const heading = page.getByRole("heading", { name, exact: true, level: 1 });
  await heading.waitFor();
  const close = page.getByRole("button", { name: "收起侧栏", exact: true });
  if (await close.isVisible()) await close.click();
}

module.exports = { waitForLibraryContent };
