import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, X } from "lucide-react";

const dayMs = 86400000;
const localDay = ms => Math.floor((ms + 8 * 3600000) / dayMs);
const iso = day => new Date(day * dayMs).toISOString().slice(0, 10);
const duration = ms => {
  if (ms > 0 && ms < 60000) return "不足 1 分钟";
  const min = Math.floor(ms / 60000);
  if (min < 60) return min + " 分钟";
  return Math.floor(min / 60) + " 小时" + (min % 60 ? " " + min % 60 + " 分钟" : "");
};
const metrics = {
  elapsedMs: { name: "阅读时长", verb: "阅读", steps: [1, 900000, 1800000, 3600000], format: duration },
  characters: { name: "阅读字数（估算）", verb: "阅读", steps: [1, 1000, 5000, 10000], format: n => "约 " + n.toLocaleString() + " 字" },
  questions: { name: "AI 问答", verb: "问答", steps: [1, 3, 6, 10], format: n => n + " 次" },
  edits: { name: "文档编辑", verb: "编辑", steps: [1, 3, 6, 10], format: n => n + " 次保存" },
};
const dateLabel = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "UTC", year: "numeric", month: "long", day: "numeric", weekday: "short",
});

function calendar(start, end, rows, metric) {
  const lookup = new Map(rows.map(row => [row.date, row]));
  const first = new Date(start * dayMs).getUTCDay();
  const columns = Math.max(53, Math.ceil((end - start + 1 + first) / 7));
  const days = [];
  const months = [];
  let total = 0, count = 0;
  for (let day = start; day <= end; day++) {
    const date = iso(day);
    const row = lookup.get(date);
    const value = row?.[metric] ?? 0;
    const column = Math.floor((day - start + first) / 7) + 1;
    if ((day === start || date.endsWith("-01")) && (column < columns || !months.length)) {
      if (months.length && column - months.at(-1).column < 3) months.pop();
      months.push({ column, label: Number(date.slice(5, 7)) + "月" });
    }
    total += value;
    if (value > 0) count++;
    days.push({ date, label: dateLabel.format(day * dayMs), row, value, column,
      weekday: (day - start + first) % 7, level: metrics[metric].steps.filter(n => value >= n).length });
  }
  return { days, months, count, total, columns };
}

function summary(row) {
  if (!row) return "暂无记录";
  return [row.elapsedMs && duration(row.elapsedMs), row.documents && row.documents + " 篇文档",
    row.characters && "约 " + row.characters.toLocaleString() + " 字", row.questions && row.questions + " 次问答",
    row.edits && row.edits + " 次保存"].filter(Boolean).join(" · ");
}

function DayDetails({ day, request, close }) {
  const detail = useRef(null);
  const [documents, setDocuments] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    detail.current.scrollIntoView({ block: "nearest" });
  }, [day.date, documents]);
  useEffect(() => {
    if (!day.row?.documents) return;
    const controller = new AbortController();
    request("/me/activity/" + day.date, { signal: controller.signal }).then(setDocuments)
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [day.date, day.row, request]);
  return <div ref={detail} className="calendar-detail" aria-live="polite">
    <button type="button" onClick={close} aria-label="收起当日记录"><X size={17} /></button>
    <strong>{day.label}</strong><p>{summary(day.row)}</p>
    {failed && <span>无法加载当天的文档</span>}
    {documents?.map(doc => <a key={doc.id} href={"/read/" + doc.id}>{doc.name}<span>{duration(doc.elapsedMs)}</span></a>)}
    {documents?.length === 0 && <span>当天阅读的文档已删除</span>}
  </div>;
}

export function ReadingCalendar({ account, request }) {
  const [today, setToday] = useState(() => localDay(Date.now()));
  const [period, setPeriod] = useState("");
  const [metric, setMetric] = useState("elapsedMs");
  const [result, setResult] = useState(null);
  const [retry, setRetry] = useState(0);
  const [selection, setSelection] = useState(null);
  const [hint, setHint] = useState(null);
  const [focused, setFocused] = useState(null);
  const scroll = useRef(null);
  const section = useRef(null);
  const year = new Date(today * dayMs).getUTCFullYear();
  const joined = new Date(localDay(Date.parse(account.createdAt)) * dayMs).getUTCFullYear();
  const start = period ? Date.UTC(+period, 0, 1) / dayMs : today - 364;
  const end = period ? Math.min(today, Date.UTC(+period, 11, 31) / dayMs) : today;
  const path = "/me/activity?from=" + iso(start) + "&to=" + iso(end);
  const chart = useMemo(() => calendar(start, end, result?.path === path ? result.rows : [], metric),
    [start, end, path, result, metric]);
  const current = metrics[metric];
  const active = chart.days[selection];
  const loading = result?.path !== path;

  useEffect(() => {
    const id = setTimeout(() => setToday(localDay(Date.now())), (today + 1) * dayMs - 8 * 3600000 - Date.now() + 100);
    return () => clearTimeout(id);
  }, [today]);
  useEffect(() => {
    const controller = new AbortController();
    setToday(localDay(Date.now()));
    request(path, { signal: controller.signal }).then(rows => {
      if (!controller.signal.aborted) setResult({ path, rows });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ path, rows: [], failed: true });
    });
    return () => controller.abort();
  }, [account, path, request, retry]);
  useLayoutEffect(() => {
    setHint(null);
    setSelection(null);
    setFocused(null);
    const rail = scroll.current;
    const last = rail?.querySelector("button:last-child");
    if (last) rail.scrollLeft = Math.max(0, last.offsetLeft + last.offsetWidth + 5 - rail.clientWidth);
  }, [path, result?.failed]);

  function show(cell, index) {
    const bounds = section.current.getBoundingClientRect();
    const rect = cell.getBoundingClientRect();
    setHint({ index, top: rect.top - bounds.top - 7,
      left: Math.max(119, Math.min(bounds.width - 119, rect.left + rect.width / 2 - bounds.left)) });
  }
  function move(event, index) {
    const target = { ArrowUp: index - 1, ArrowDown: index + 1, ArrowRight: index + 7,
      ArrowLeft: index - 7, Home: 0, End: chart.days.length - 1 }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = scroll.current.querySelectorAll("button")[target];
    next?.focus();
  }
  const highlighted = chart.days[hint?.index];
  return <section ref={section} id="reading-calendar" className="reading-calendar" aria-label="阅读足迹"
    onKeyDown={e => { if (e.key === "Escape") { setSelection(null); setHint(null); } }}>
    <header>
      <h2>阅读足迹</h2>
      <div className="calendar-pickers">
        <label><select aria-label="统计指标" value={metric} onChange={e => setMetric(e.target.value)}>
          {Object.entries(metrics).map(([key, item]) => <option key={key} value={key}>{item.name}</option>)}
        </select><ChevronDown /></label>
        <label><select aria-label="统计周期" value={period} onChange={e => setPeriod(e.target.value)}>
          <option value="">过去一年</option>
          {Array.from({ length: Math.max(1, year - joined + 1) }, (_, i) =>
            <option key={i} value={year - i}>{year - i} 年</option>)}
        </select><ChevronDown /></label>
      </div>
    </header>
    {result?.failed && !loading ? <p>阅读记录暂时无法加载 <button onClick={() => setRetry(n => n + 1)}>重试</button></p> : <>
      <p aria-live="polite">{loading ? "正在读取…" :
        (current.verb + " " + chart.count + " 天，累计" + current.format(chart.total))}</p>
      <div className="calendar-body">
        <div className="calendar-labels" aria-hidden="true"><span>周一</span><span>周三</span><span>周五</span></div>
        <div className="calendar-scroll" ref={scroll} onScroll={() => setHint(null)}>
          <div className="calendar-grid" style={{ "--weeks": chart.columns }}>
            {chart.months.map(month => <span key={month.column} style={{ gridColumn: month.column, gridRow: 1 }}>{month.label}</span>)}
            {chart.days.map((day, i) => <button key={day.date} type="button"
              style={{ gridColumn: day.column, gridRow: day.weekday + 2 }} data-level={day.level} data-date={day.date}
              aria-label={day.label + "，" + summary(day.row)} aria-pressed={selection === i}
              tabIndex={(focused ?? chart.days.length - 1) === i ? 0 : -1}
              onMouseEnter={e => show(e.currentTarget, i)} onMouseLeave={() => setHint(null)}
              onFocus={e => { setFocused(i); show(e.currentTarget, i); }} onBlur={() => setHint(null)}
              onKeyDown={e => move(e, i)}
              onClick={() => { setHint(null); setSelection(i === selection ? null : i); }} />)}
          </div>
        </div>
      </div>
      {highlighted && <div className="calendar-hint" role="tooltip" style={{ left: hint.left, top: hint.top }}>
        <strong>{highlighted.label}</strong><div>{summary(highlighted.row)}</div>
      </div>}
      <div className="calendar-legend">少{[0, ...current.steps].map((n, i) =>
        <i key={i} data-level={i} title={i === 1 && metric === "elapsedMs" ? "不足 15 分钟" :
          i ? current.format(n) + "起" : "无记录"} />)}多</div>
      {active && <DayDetails key={active.date} day={active} request={request} close={() => setSelection(null)} />}
    </>}
  </section>;
}
