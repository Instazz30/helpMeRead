// Runs only inside the reader's opaque-origin iframe. Return static images, never interactive markup.
mermaid.initialize({
  startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true,
  htmlLabels: false, theme: "base", fontFamily: "system-ui, sans-serif",
  themeVariables: { primaryColor: "#e5f1ed", primaryBorderColor: "#14645e",
    primaryTextColor: "#19283a", lineColor: "#536478", edgeLabelBackground: "#fffefa" },
});

window.addEventListener("message", async event => {
  const port = event.ports[0];
  if (event.source !== parent || !port || typeof event.data !== "string") return;
  try {
    const { svg } = await mermaid.render("diagram", event.data);
    // Preserve the intrinsic aspect ratio. The reading pane fits the image to the article.
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    const box = root.viewBox.baseVal;
    if (box.width && box.height) {
      root.setAttribute("width", box.width);
      root.setAttribute("height", box.height);
    }
    port.postMessage(new XMLSerializer().serializeToString(root));
  } catch {
    port.postMessage(null);
  } finally {
    port.close();
  }
});
