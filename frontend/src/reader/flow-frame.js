import flowchart from "flowchart.js";

window.addEventListener("message", event => {
  const port = event.ports[0];
  if (event.source !== parent || !port || typeof event.data !== "string") return;
  const target = document.createElement("div");
  document.body.append(target);
  try {
    if (!event.data.includes("=>") || !event.data.includes("->")) throw new Error();
    const chart = flowchart.parse(event.data);
    chart.drawSVG(target, {
      "font-family": "system-ui, sans-serif", "font-size": 15, "line-width": 2,
      "line-color": "#536478", "element-color": "#14645e", fill: "#e5f1ed",
    });
    port.postMessage(new XMLSerializer().serializeToString(target.querySelector("svg")));
  } catch {
    port.postMessage(null);
  } finally {
    target.remove();
    port.close();
  }
});
