import { compile } from "vega-lite";
import { parse, View, None, logger } from "vega";
import { expressionInterpreter } from "vega-interpreter";

// Inline datasets only. The interpreter avoids generating executable code.
const deny = async () => { throw new Error(); };
self.onmessage = async ({ data: { text, type } }) => {
  let view;
  try {
    const spec = JSON.parse(text, (key, value) => {
      if (["url", "href", "__proto__", "prototype", "constructor"].includes(key)) throw new Error();
      return value;
    });
    const quiet = logger(None);
    const chart = type === "vega" ? spec : compile(spec, { logger: quiet }).spec;
    view = new View(parse(chart, null, { ast: true }), {
      renderer: "none", expr: expressionInterpreter, logger: quiet, loader: { load: deny, sanitize: deny },
    });
    self.postMessage(await view.toSVG());
  } catch {
    self.postMessage(null);
  } finally {
    view?.finalize();
  }
};
