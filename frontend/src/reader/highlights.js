import { rangesForText } from "/text-ranges.js";

export const markerColors = {
  yellow: "荧光黄", green: "薄荷绿", blue: "天蓝", purple: "薰衣草紫", pink: "樱花粉", orange: "蜜橙",
};

function runKey(part) {
  return part.page_no + ":" + part.item_no;
}

// A DOM selection touches each text run at most once. Keep both unselected edges
// when recoloring or erasing the middle of an existing stroke.
export function editMarks(marks, parts, color, stroke = crypto.randomUUID()) {
  const selected = new Map(parts.map(part => [runKey(part), part]));
  const next = [];
  for (const mark of marks) {
    const cut = selected.get(runKey(mark));
    if (!cut || cut.end16 <= mark.start16 || cut.start16 >= mark.end16) {
      next.push(mark);
      continue;
    }
    if (mark.start16 < cut.start16) next.push({ ...mark, end16: cut.start16 });
    if (mark.end16 > cut.end16) next.push({ ...mark, start16: cut.end16 });
  }
  if (color) for (const part of parts) next.push({ ...part, color, stroke });
  next.sort((a, b) => a.page_no - b.page_no || a.item_no - b.item_no || a.start16 - b.start16);
  const merged = [];
  for (const mark of next) {
    const last = merged.at(-1);
    if (last && last.stroke === mark.stroke && last.color === mark.color && last.end16 === mark.start16 && runKey(last) === runKey(mark)) {
      merged[merged.length - 1] = { ...last, end16: mark.end16 };
    } else merged.push(mark);
  }
  return merged;
}

// Old snapshots only have paint, without a notes array. Import saved excerpts
// once, preserving any explicit color. Erased excerpts must stay erased.
export function restoreMarkers(data, legacy) {
  if (data.notes) return data;
  let imported = [];
  for (const ref of legacy) {
    imported = editMarks(imported, ref.parts, "yellow", "legacy-" + ref.answer_id);
  }
  if (imported.length) {
    const keys = new Set(imported.map(runKey));
    for (const mark of data.marks) {
      if (keys.has(runKey(mark))) imported = editMarks(imported, [mark], null);
    }
  }
  const marks = [...data.marks, ...imported].sort(compareParts);
  return { ...data, marks, notes: [] };
}

export function compareParts(a, b) {
  return a.page_no - b.page_no || a.item_no - b.item_no || a.start16 - b.start16;
}

export function markerEntries({ marks, notes }) {
  const rows = [];
  for (const mark of marks) {
    const last = rows.at(-1);
    const end = last?.parts.at(-1);
    if (mark.stroke && end?.stroke === mark.stroke && end.color === mark.color &&
        (runKey(mark) !== runKey(end) || mark.start16 === end.end16)) last.parts.push(mark);
    else rows.push({ color: mark.color, parts: [mark] });
  }
  return rows.concat(notes).sort((a, b) => compareParts(a.parts[0], b.parts[0]));
}

export function markerRange(pages, part) {
  const node = pages[part.page_no - 1]?.runs[part.item_no]?.node;
  if (!node || part.start16 < 0 || part.start16 >= part.end16 || part.end16 > node.length) return null;
  return rangesForText([node]).range(part.start16, part.end16);
}

export function paintMarks(pages, marks) {
  const layers = new Map();
  for (const mark of marks) {
    const range = markerRange(pages, mark);
    if (!range || !Object.hasOwn(markerColors, mark.color)) continue;
    if (!layers.has(mark.color)) layers.set(mark.color, new Highlight());
    layers.get(mark.color).add(range);
  }
  for (const color of Object.keys(markerColors)) {
    const key = "marker-" + color;
    if (layers.has(color)) CSS.highlights.set(key, layers.get(color));
    else CSS.highlights.delete(key);
  }
}
