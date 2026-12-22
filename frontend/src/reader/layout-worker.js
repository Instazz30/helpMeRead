// The worker receives text only and returns SVG for image decoding, never DOM markup.
import * as Viz from "@viz-js/viz";
import { renderToString } from "@plantuml/core";
import { DOMImplementation, DOMParser, XMLSerializer } from "@xmldom/xmldom";

globalThis.PLANTUML_VIZ = Viz;
globalThis.PLANTUML_STDLIB_LOADER = (_name, _ok, fail) => fail("Unavailable offline");

async function render({ type, text }) {
  if (type === "dot") {
    const graphviz = await Viz.instance();
    return graphviz.renderString(text, { format: "svg", engine: "dot" });
  }
  // No file, network, library or theme imports. External dependencies must
  // fall back to source rather than showing an incomplete diagram.
  if (/^\s*!(?:include|import|theme|pragma|defineurl)|%load_|<img[:\s]/im.test(text)) throw new Error();
  if (type === "sequence") text = text.replace(/^title:\s*/im, "title ");
  if (!/^\s*@start/im.test(text)) text = "@startuml\n" + text + "\n@enduml";
  if ((text.match(/^\s*@start/gim) || []).length !== 1) throw new Error();
  // PlantUML's JS backend uses the DOM for SVG construction and a 2D
  // canvas for font metrics. Both stay private to this worker.
  const document = new DOMImplementation().createDocument(null, "root", null);
  const element = document.createElement.bind(document);
  document.createElement = name => name === "canvas" ? new OffscreenCanvas(1, 1) : element(name);
  const createSvg = document.createElementNS.bind(document);
  const context = new OffscreenCanvas(1, 1).getContext("2d");
  document.body = document.documentElement;
  document.createElementNS = (ns, name) => {
    const node = createSvg(ns, name);
    if (name === "svg") node.style = {};
    if (name === "text") node.getBBox = () => {
      const size = parseFloat(node.getAttribute("font-size")) || 14;
      context.font = `${size}px ${node.getAttribute("font-family") || "sans-serif"}`;
      const metrics = context.measureText(node.textContent);
      const ascent = metrics.fontBoundingBoxAscent || size * 0.9;
      return { x: 0, y: -ascent, width: metrics.width, height: ascent + (metrics.fontBoundingBoxDescent || size * 0.3) };
    };
    return node;
  };
  Object.assign(globalThis, { window: self, document, DOMParser, XMLSerializer });
  const svg = await new Promise((resolve, reject) => renderToString(text.split(/\r?\n/), resolve, reject));
  // The JS backend may resolve a diagnostics image instead of rejecting.
  if (svg.slice(0, 512).includes(">PlantUML version ") && /syntax error|error line|cannot find/i.test(svg)) throw new Error();
  return svg;
}

self.onmessage = async ({ data }) => {
  try { self.postMessage(await render(data)); }
  catch { self.postMessage(null); }
};
