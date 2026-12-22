import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { JSDOM } from "jsdom";
import { DOMMatrix, Path2D, ImageData } from "@napi-rs/canvas";
import { renderContent, renderMarkdown, serializeFlowDocument } from "../web/flow-content.js";
import { paragraphLayout } from "../web/document-layout.js";

const require = createRequire(import.meta.url);
const formats = {
  pdf: "pdfjs-5.6.205/server-v1",
  md: "marked-17.0.5/server-v1",
  docx: "mammoth-1.13.1/server-v1",
};
// PDF.js diagnostics belong to stderr. Stdout carries one structured result.
console.log = (...values) => console.error(...values);
Object.assign(globalThis, { DOMMatrix, Path2D, ImageData });
if (!Uint8Array.prototype.toHex) {
  Object.defineProperty(Uint8Array.prototype, "toHex", {
    value() { return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString("hex"); },
  });
}
if (!Uint8Array.prototype.toBase64) {
  Object.defineProperty(Uint8Array.prototype, "toBase64", {
    value() { return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString("base64"); },
  });
}
if (!Uint8Array.fromBase64) {
  Uint8Array.fromBase64 = value => new Uint8Array(Buffer.from(value, "base64"));
}

async function parse(bytes, kind) {
  if (!formats[kind]) throw new Error("不支持这个文件格式。");
  let pages, layout, renderData;
  if (kind === "pdf") {
    const { getDocument, Util, GlobalWorkerOptions } = await import("../web/vendor/pdf.min.mjs");
    GlobalWorkerOptions.workerSrc = new URL("../web/vendor/pdf.worker.min.mjs", import.meta.url).href;
    const assets = process.env.READER_PDF_ASSETS;
    if (!assets) throw new Error("服务端 PDF 资源尚未就绪。");
    const task = getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false,
      cMapUrl: path.join(assets, "cmaps/"), cMapPacked: true,
      standardFontDataUrl: path.join(assets, "standard_fonts/"), wasmUrl: path.join(assets, "wasm/"),
      iccUrl: path.join(assets, "iccs/") });
    try {
      const pdf = await task.promise;
      if (pdf.numPages > 5000) throw new Error("文档页数超过当前处理范围。");
      const coordinates = [], contents = [];
      let characters = 0, count = 0;
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const natural = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(1.5, 1400 / natural.width, 2200 / natural.height) });
        const content = await page.getTextContent();
        const runs = content.items.filter(item => typeof item.str === "string").map(item => {
          characters += item.str.length;
          count++;
          const [a, b, c, d, x, y] = Util.transform(viewport.transform, item.transform);
          return { text: item.str, x, y, height: Math.hypot(c, d),
            endX: x + item.width * Math.hypot(a, b) / (Math.hypot(...item.transform.slice(0, 2)) || 1) };
        });
        if (characters > 8000000 || count > 200000) throw new Error("文档文本超过当前处理范围。");
        contents.push(content);
        coordinates.push({ pageNo: n, runs });
        page.cleanup();
      }
      pages = coordinates.map(page => page.runs.map(run => run.text));
      layout = paragraphLayout(coordinates);
      const outline = [];
      async function bookmarks(entries, level = 1) {
        for (const entry of entries || []) {
          if (outline.length >= 2000 || level > 12) return;
          try {
            const destination = typeof entry.dest === "string" ? await pdf.getDestination(entry.dest) : entry.dest;
            if (destination?.length) {
              const page = typeof destination[0] === "number" ? destination[0] : await pdf.getPageIndex(destination[0]);
              if (page >= 0 && page < pdf.numPages) outline.push({ title: String(entry.title || "").slice(0, 240), level, page_no: page + 1 });
            }
          } catch { /* Broken bookmarks do not invalidate selectable text. */ }
          await bookmarks(entry.items, level + 1);
        }
      }
      await bookmarks(await pdf.getOutline());
      renderData = { text_contents: contents, outline };
    } finally { await task.destroy(); }
  } else {
    // Scripts and external resources are disabled by jsdom's default settings.
    const dom = new JSDOM("");
    let flow;
    try {
      if (kind === "md") {
        const markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (/^%PDF-|\x00/u.test(markdown)) throw new Error("Markdown 内容无效。");
        const { marked } = await import("../web/vendor/marked.esm.js");
        flow = renderMarkdown(marked, markdown, dom.window.document);
      } else {
        globalThis.window = dom.window;
        globalThis.document = dom.window.document;
        const mammoth = require("../web/vendor/mammoth.browser.min.js");
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        const html = (await mammoth.convertToHtml({ arrayBuffer: buffer })).value;
        flow = renderContent(html, true, dom.window.document);
      }
      pages = flow.pages.map(page => page.runs.map(run => run.text));
      layout = { ...flow.layout, line_starts: [] };
      renderData = { flow: serializeFlowDocument(flow) };
    } finally { dom.window.close(); }
  }
  return { sha256: createHash("sha256").update(bytes).digest("hex"), parser_key: formats[kind], pages,
    ...layout, render_data: renderData };
}

try {
  const bytes = await fs.readFile(process.argv[2]);
  if (bytes.length > 50 * 1024 * 1024) throw new Error("文件超过 50 MB。");
  process.stdout.write(JSON.stringify(await parse(bytes, process.argv[3])));
} catch (error) {
  const message = error.name === "PasswordException" ? "请先解锁 PDF 后重新上传。" :
    error.name === "InvalidPDFException" ? "PDF 文件无法解析，请检查原文件。" : error.message;
  process.stderr.write(JSON.stringify({ error: message }) + "\n");
  process.exitCode = 1;
}
