export const mb = value => (value / 1048576).toFixed(2);

export function Usage({data}) {
  return <div className="account-usage">
    <div>存储 {mb(data.bytes)} / {data.storage} MB · 剩余 {mb(Math.max(0,data.storage*1048576-data.bytes))} MB</div>
    <progress value={Math.min(data.bytes,data.storage*1048576)} max={data.storage*1048576} aria-label="存储占用" />
    <div>AI 今日剩余 {Math.max(0,data.daily-data.used)} / {data.daily} 次 · UTC 零点刷新</div>
    {data.untilAt && <small>临时额度截止 {new Date(data.untilAt).toLocaleString("zh-CN",{hour12:false})}</small>}
  </div>;
}
