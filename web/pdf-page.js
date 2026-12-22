import { TextLayer, Util } from "/vendor/pdf.min.mjs";

export async function preparePage(pdf, pageNo, suppliedContent) {
  const page = await pdf.getPage(pageNo);
  const natural = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(1.5, 1400 / natural.width, 2200 / natural.height) });
  const sheet = document.createElement("div");
  sheet.className = "sheet";
  sheet.setAttribute("aria-label", `第 ${pageNo} 页`);
  sheet.style.width = `${viewport.width}px`;
  sheet.style.height = `${viewport.height}px`;
  sheet.style.setProperty("--total-scale-factor", viewport.scale * viewport.userUnit);
  const container = document.createElement("div");
  container.className = "textLayer";
  sheet.append(container);
  const content = suppliedContent === undefined ? await page.getTextContent() : suppliedContent;
  const layer = new TextLayer({ textContentSource: content, container, viewport });
  await layer.render();
  const items = content.items.filter(item => typeof item.str === "string");
  if (items.length !== layer.textDivs.length) throw new Error("PDF 文本层的条目数与提取结果不一致。");
  const runs = items.map((item, itemNo) => {
    const span = layer.textDivs[itemNo];
    if (span.textContent !== item.str) throw new Error("PDF 文字与文本节点不一致。");
    const [a, b, c, d, x, y] = Util.transform(viewport.transform, item.transform);
    return { text: item.str, node: span.firstChild, x, y, height: Math.hypot(c, d),
      endX: x + item.width * Math.hypot(a, b) / (Math.hypot(...item.transform.slice(0, 2)) || 1) };
  });
  return { pageNo, sheet, width: viewport.width, runs, page, viewport };
}
