import { accountFetch } from "../shared/account-session.js";
import { useEffect, useState } from "react";
import { Check, LockKeyhole } from "lucide-react";

const finishes = {
  silver: "拉丝银", gold: "香槟金", ice: "冰川蓝", aurora: "极光钛", onyx: "黑曜金",
};
const hour = 3600000;
const tiers = Object.keys(finishes);

export async function readCardSettings(signal) {
  const response = await accountFetch("/api/v1/me/reader-card", { cache: "no-store", signal });
  if (!response.ok) throw new Error("暂时无法加载款式");
  return response.json();
}

function unlocked(data, key) {
  return data && data.totalMs >= data.hours[key] * hour;
}

export function selectedFinish(data) {
  if (data?.finish === "auto") return tiers.findLast(key => unlocked(data, key));
  return tiers.includes(data?.finish) ? data.finish : null;
}

function elapsed(ms) {
  const minutes = Math.floor(ms / 60000);
  if (!minutes) return ms ? "不足 1 分钟" : "0 分钟";
  return [minutes >= 60 && Math.floor(minutes / 60) + " 小时", minutes % 60 && minutes % 60 + " 分钟"]
    .filter(Boolean).join(" ");
}

export function useCardFinishes(accountId) {
  const [data, setData] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    readCardSettings(controller.signal).then(setData).catch(() => {
      if (!controller.signal.aborted) setError("暂时无法加载款式");
    });
    return () => controller.abort();
  }, [accountId]);

  async function choose(finish) {
    setError("");
    setBusy(true);
    try {
      const csrf = await (await accountFetch("/api/v1/auth/csrf", { cache: "no-store" })).json();
      const response = await accountFetch("/api/v1/me/reader-card", {
        method: "PATCH", headers: { [csrf.headerName]: csrf.token, "Content-Type": "application/json" },
        body: JSON.stringify({ accountId, finish }),
      });
      if (!response.ok) throw new Error();
      setData({ ...data, finish });
    } catch {
      setError("未能保存款式，请重试");
    } finally {
      setBusy(false);
    }
  }

  const next = tiers.find(key => !unlocked(data, key));
  const selected = selectedFinish(data);
  const target = next && data?.hours[next];
  const text = data && ("已读 " + elapsed(data.totalMs) + " · " + (next ?
    target + " 小时解锁" + finishes[next] : "全部款式已解锁"));

  const picker = <div className="pass-finishes">
    {data && <div role="group" aria-label="身份牌款式">
      {tiers.map(key => {
        const locked = !unlocked(data, key);
        const label = locked ? "预览" + finishes[key] + "，未解锁" : finishes[key];
        return <button key={key} type="button" data-finish={key} title={label} aria-label={label}
          aria-pressed={locked ? undefined : selected === key} aria-haspopup={locked ? "dialog" : undefined}
          disabled={busy} onClick={() => {
            if (locked) {
              setPreview({ key, name: finishes[key], hours: data.hours[key],
                progress: data.totalMs / (hour * data.hours[key]), elapsed: elapsed(data.totalMs) });
            } else if (selected !== key) choose(key);
          }}>
          {locked ? <LockKeyhole size={13} strokeWidth={2.2} /> : selected === key && <Check size={15} strokeWidth={2.6} />}
        </button>;
      })}
    </div>}
    <span aria-live="polite">{error || text}</span>
  </div>;
  return { finish: selected || "silver", picker, preview, closePreview: () => setPreview(null) };
}
