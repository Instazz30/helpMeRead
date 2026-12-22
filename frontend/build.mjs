import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL(".", import.meta.url));
const lock = await readFile(new URL("package-lock.json", import.meta.url));
const digest = createHash("sha256").update(lock).digest("hex");
const stamp = new URL("node_modules/.helpmeread-lock", import.meta.url);
if (await readFile(stamp, "utf8").catch(error => {
  if (error.code === "ENOENT") return "";
  throw error;
}) !== digest) {
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: project, stdio: "inherit" });
  await writeFile(stamp, digest);
}

const { build } = await import("esbuild");
const config = {
  absWorkingDir: project,
  entryPoints: { library: "src/library/main.jsx", reader: "src/reader/main.jsx", home: "src/home/main.jsx",
    katex: "node_modules/katex/dist/katex.mjs", "data-table": "src/reader/data-table.js",
    "chart-worker": "src/reader/chart-worker.js", "layout-worker": "src/reader/layout-worker.js",
    "flow-frame": "src/reader/flow-frame.js" },
  outdir: "../web/react-build",
  bundle: true,
  format: "esm",
  jsx: "automatic",
  loader: { ".svg": "dataurl" },
  minify: true,
  target: "es2022",
  plugins: [{
    name: "server-assets",
    setup(build) {
      build.onResolve({ filter: /^\// }, ({ path }) => ({ path, external: true }));
    },
  }],
  write: false,
};
const { outputFiles } = await build({...config,define:{__LOCAL_MANAGEMENT__:"false"}});

// Never put staff code under web/ or Spring's static resource roots.
if (process.argv.includes("--platform")) {
  const output = "../platform/target/generated-ui/";
  const local = await build({...config,entryPoints:{home:"src/home/main.jsx",library:"src/library/main.jsx"},
    define:{__LOCAL_MANAGEMENT__:"true"},outdir:output+"local-ui"});
  const admin = await build({...config,entryPoints:{console:"src/admin/main.jsx"},outdir:output+"private-ui"});
  outputFiles.push(...local.outputFiles.filter(file=>file.path.endsWith(".js")),...admin.outputFiles);
  const css = await Promise.all(["../platform/src/main/resources/static/assets/account.css","src/admin/desk.css"]
    .map(path=>readFile(new URL(path,import.meta.url),"utf8")));
  outputFiles.push({path:fileURLToPath(new URL(output+"local-ui/account.css",import.meta.url)),contents:css.join("\n")});
}

// The sandbox loads a single classic script without module imports or CDN access.
const asset = path => readFile(new URL(path, import.meta.url), "utf8");
outputFiles.push({
  path: fileURLToPath(new URL("../web/react-build/mermaid-frame.js", import.meta.url)),
  contents: [await asset("node_modules/mermaid/dist/mermaid.min.js"),
    await asset("src/reader/mermaid-frame.js")].join("\n"),
});
const licenses = {
  "katex.js": ["katex/LICENSE"], "mermaid-frame.js": ["mermaid/LICENSE"],
  "chart-worker.js": ["vega/LICENSE", "vega-lite/LICENSE", "vega-interpreter/LICENSE"],
  "flow-frame.js": ["flowchart.js/license", "raphael/license.txt"],
  "data-table.js": ["papaparse/LICENSE"], "layout-worker.js": ["@plantuml/core/LICENSE", "@xmldom/xmldom/LICENSE"],
};
for (const file of outputFiles) {
  const notices = licenses[basename(file.path)] || [];
  const license = (await Promise.all(notices.map(path => asset("node_modules/" + path)))).join("\n").replaceAll("*/", "* /");
  await mkdir(dirname(file.path), { recursive: true });
  const temporary = file.path + "." + randomUUID() + ".tmp";
  await writeFile(temporary, license ? Buffer.concat([Buffer.from(`/*! ${license} */\n`), Buffer.from(file.contents)]) : file.contents);
  await rename(temporary, file.path);
}
