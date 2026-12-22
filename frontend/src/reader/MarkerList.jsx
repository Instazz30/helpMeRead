import { useState } from "react";
import { Download, Palette, Search } from "lucide-react";
import { markerColors } from "./highlights.js";
import { requireAccount } from "../shared/account-session.js";
import { pickDownloadFile } from "../shared/download-location.js";

const filters = [["all", "全部"], ["highlight", "高光"], ["note", "注释"]];

function groupRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.section)) groups.set(row.section, []);
    groups.get(row.section).push(row);
  }
  return [...groups];
}

function markdown(text) {
  return text.replace(/[\\\x60*_[\]<>#~|]/g, "\\$&");
}

async function exportMarkers(groups, name, accountId) {
  if (accountId) await requireAccount(accountId);
  const file = name.replace(/\.[^.]+$/, "") + "-阅读标记.md";
  const lines = ["# " + markdown(name) + " · 阅读标记", ""];
  for (const [section, rows] of groups) {
    if (section) lines.push("## " + markdown(section.title), "");
    for (const row of rows) {
      lines.push("**" + (row.note ? "注释" : markerColors[row.color]) + "**", "",
        markdown(row.quote).replace(/^/gm, "> "), "");
      if (row.note) lines.push(markdown(row.note), "");
    }
  }
  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  const destination = await pickDownloadFile(accountId, file);
  if (accountId) await requireAccount(accountId);
  if (destination) {
    await blob.stream().pipeTo(await destination.createWritable());
  } else {
    const link = document.createElement("a");
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = file;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

export default function MarkerList({ rows, name, accountId, onError }) {
  const [kind, setKind] = useState("all");
  const [search, setSearch] = useState("");
  const [color, setColor] = useState("");
  const [palette, setPalette] = useState(false);
  const query = search.trim().toLowerCase();
  const matching = rows.filter(row => !query || [row.quote, row.note, row.section?.title]
    .some(value => value?.toLowerCase().includes(query)));
  const counts = { all: matching.length, note: matching.filter(row => row.note).length };
  counts.highlight = counts.all - counts.note;
  const visible = matching.filter(row => (!color || row.color === color) &&
    (kind === "all" || (kind === "note") === Boolean(row.note)));
  const groups = groupRows(visible);
  const exportTitle = "导出当前标记为 Markdown";

  return <>
    <div className="marker-tools">
      <div className="marker-kinds" role="group" aria-label="标记类型">
        {filters.map(([id, label]) => <button key={id} type="button" aria-label={label}
          aria-pressed={kind === id} onClick={() => { setKind(id); setColor(""); setPalette(false); }}>
          {label}<span id={id === "all" ? "anchor-count" : undefined}>{counts[id]}</span>
        </button>)}
      </div>
      <div className="marker-actions">
        <label><Search size={15} aria-hidden="true" />
          <input type="search" placeholder="搜索标记" aria-label="搜索标记" value={search}
            onChange={event => setSearch(event.target.value)} />
        </label>
        {kind !== "note" && <button className="quiet" title="按高光颜色筛选" aria-label="按高光颜色筛选"
          aria-expanded={palette} onClick={() => setPalette(!palette)} data-marker={color || undefined}>
          <Palette size={17} aria-hidden="true" />
        </button>}
        <button className="quiet" title={exportTitle} aria-label={exportTitle} disabled={!visible.length}
          onClick={() => exportMarkers(groups, name, accountId).catch(error => {
            if (error.name !== "AbortError") onError("标记导出失败，请检查下载权限。");
          })}><Download size={17} aria-hidden="true" /></button>
      </div>
      {palette && <div className="marker-filter" role="group" aria-label="筛选高光颜色">
        <button aria-pressed={!color} onClick={() => setColor("")}>不限</button>
        {Object.entries(markerColors).map(([id, label]) => <button key={id} data-marker={id} title={label}
          aria-label={label} aria-pressed={color === id} onClick={() => setColor(color === id ? "" : id)} />)}
      </div>}
    </div>
    {groups.map(([section, entries]) => <div className="marker-section" key={section?.index ?? "start"}>
      {section && <h3>{section.title}</h3>}
      {entries.map(entry => entry.content)}
    </div>)}
    <p className="record-empty" id="anchor-empty" hidden={Boolean(visible.length)}>
      {rows.length ? "没有匹配的标记" : "选中原文，添加高光或注释。"}
    </p>
  </>;
}
