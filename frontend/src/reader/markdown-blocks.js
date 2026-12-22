// Only explicitly named fences can invoke a renderer. Other languages retain
// their ordinary code view, even if their contents look like a diagram.
const renderers = new Map();
function register(names, label, output, draw) {
  const type = names[0];
  for (const name of names) renderers.set(name, { type, label, output, draw });
}

register(["mermaid", "mmd"], "Mermaid", "diagram", drawImage);
register(["dot", "graphviz"], "Graphviz", "diagram", drawImage);
register(["plantuml", "puml", "plant-uml"], "PlantUML", "diagram", drawImage);
register(["sequence", "sequence-diagram"], "时序图", "diagram", drawImage);
register(["flow", "flowchart", "flowchart.js"], "流程图", "diagram", drawImage);
register(["vega"], "Vega", "diagram", drawImage);
register(["vega-lite", "vegalite", "vl"], "Vega-Lite", "diagram", drawImage);
register(["svg"], "SVG", "diagram", drawImage);
register(["math", "latex", "tex", "katex"], "LaTeX", "math", drawMath);
register(["csv"], "CSV", "data", drawTable);
register(["tsv"], "TSV", "data", drawTable);

export function blockRenderer(language) {
  return renderers.get(language);
}

// Layout engines that measure text in a DOM run in opaque-origin frames.
// No external styles, scripts, images or connections are allowed.
const frames = new Map();
function renderInFrame(type, text) {
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    let frame = frames.get(type);
    const timeout = setTimeout(() => {
      frame.remove();
      frames.delete(type);
      port1.close();
      reject();
    }, 15000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timeout);
      port1.close();
      if (typeof data === "string") resolve(data);
      else reject();
    };
    const send = () => frame.contentWindow.postMessage(text, "*", [port2]);
    if (frame) return send();
    frame = document.createElement("iframe");
    frames.set(type, frame);
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    frame.style.cssText = "position:fixed;visibility:hidden;pointer-events:none;width:1200px;height:800px";
    const script = location.origin + "/assets/" + type + "-frame.js";
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src ${script}; style-src 'unsafe-inline'">
      <script src="${script}"></script>`;
    frame.addEventListener("load", send, { once: true });
    document.body.append(frame);
  });
}

// One job per worker bounds computation time and keeps macros and datasets
// private to their block. Worker responses have their own network-denying CSP.
function renderInWorker(type, text) {
  return new Promise((resolve, reject) => {
    const chart = type === "vega" || type === "vega-lite";
    const worker = new Worker(chart ? "/react-build/chart-worker.js" : "/react-build/layout-worker.js", { type: "module" });
    const timer = setTimeout(() => finish(null), 12000);
    function finish(svg) {
      clearTimeout(timer);
      worker.terminate();
      if (typeof svg === "string") resolve(svg);
      else reject();
    }
    worker.onmessage = event => finish(event.data);
    worker.onerror = () => finish(null);
    worker.postMessage({ type, text });
  });
}

async function drawImage(output, text, { type, label }) {
  if (text.length > (type.startsWith("vega") || type === "svg" ? 500000 : 50000)) throw new Error();
  let svg;
  if (type === "svg") svg = text;
  else if (type === "mermaid" || type === "flow") svg = await renderInFrame(type, text);
  else svg = await renderInWorker(type, text);
  // Never put a document's SVG into the reader DOM.
  const image = new Image();
  image.alt = label + " 图表";
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  await image.decode();
  if (image.naturalWidth > 16000 || image.naturalHeight > 16000) throw new Error();
  output.append(image);
}

async function drawTable(output, text, { type }) {
  if (text.length > 500000) throw new Error();
  const { dataTable } = await import("/react-build/data-table.js");
  output.append(dataTable(text, type === "csv" ? "," : "\t"));
}

async function drawMath(output, source) {
  if (source.length > 10000) throw new Error();
  const katex = await import("/assets/katex.js");
  katex.render(source, output, { displayMode: true, output: "mathml", trust: false, maxSize: 20 });
}

function fence(language, body) {
  return "```" + language + "\n" + body + "\n```";
}

export const examples = {
  "图解": [
    ["流程图 · Mermaid", fence("mermaid", "flowchart LR\n  A[提交申请] --> B{审核通过吗}\n  B -->|是| C[完成]\n  B -->|否| D[补充材料]")],
    ["时序图 · PlantUML", fence("plantuml", "@startuml\n读者 -> 服务 : 打开文档\n服务 --> 读者 : 返回正文\n@enduml")],
    ["依赖图 · Graphviz", fence("dot", 'digraph {\n  rankdir=LR\n  "解析" -> "排版" -> "预览"\n}')],
    ["思维导图 · Mermaid", fence("mermaid", "mindmap\n  root((读书笔记))\n    观点\n    例子\n    问题")],
    ["类图 · Mermaid", fence("mermaid", 'classDiagram\n  Book "1" *-- "*" Chapter\n  Book : +String title\n  Chapter : +String text')],
    ["甘特图 · Mermaid", fence("mermaid", "gantt\n  dateFormat YYYY-MM-DD\n  section 编辑计划\n    初稿 :a, 2026-12-01, 3d\n    校对 :after a, 2d")],
    ["流程图 · flow", fence("flow", "st=>start: 开始\nop=>operation: 阅读\ne=>end: 结束\nst->op->e")],
    ["时序图 · sequence", fence("sequence", "Alice->Bob: Ready?\nBob-->Alice: Yes")],
    ["矢量图 · SVG", fence("svg", '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80">\n  <circle cx="80" cy="40" r="30" fill="#14645e"/>\n</svg>')],
  ],
  "数据与公式": [
    ["柱状图 · Vega-Lite", fence("vega-lite", JSON.stringify({
      data: { values: [{ day: "周一", count: 12 }, { day: "周二", count: 18 }, { day: "周三", count: 15 }] },
      mark: { type: "bar", color: "#14645e" }, width: 240, height: 140,
      encoding: { x: { field: "day", type: "ordinal", title: null, sort: null, axis: { labelAngle: 0 } },
        y: { field: "count", type: "quantitative", title: "阅读页数" } },
    }, null, 2))],
    ["饼图 · Mermaid", fence("mermaid", 'pie title 阅读进度\n  "已读" : 60\n  "未读" : 40')],
    ["表格 · Markdown", "| 章节 | 页数 |\n| :--- | ---: |\n| 引言 | 6 |\n| 正文 | 32 |"],
    ["表格 · CSV", fence("csv", "章节,页数\n引言,6\n正文,32")],
    ["表格 · TSV", fence("tsv", "章节\t页数\n引言\t6\n正文\t32")],
    ["数学公式 · LaTeX", fence("math", "\\frac{1}{n} \\sum_{i=1}^{n} x_i")],
    ["行内公式", "能量与质量的关系为 $E=mc^2$。"],
  ],
  "正文": [
    ["提示框", "> [!TIP]\n> 在这里写下提示。"],
    ["任务列表", "- [x] 阅读原文\n- [ ] 整理笔记"],
    ["脚注", "这句话有补充说明[^note]。\n\n[^note]: 在这里写下出处。"],
    ["折叠说明", "<details>\n<summary>展开说明</summary>\n\n在这里补充细节。\n\n</details>"],
    ["快捷键与高亮", "按 <kbd>Ctrl</kbd> + <kbd>S</kbd> 保存。<mark>请检查修改。</mark>"],
    ["代码块 · Python", fence("python", 'def hello():\n    print("你好")')],
  ],
};
