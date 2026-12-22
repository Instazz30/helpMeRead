import { useLayoutEffect, useRef, useState } from "react";

export function FolderDialog({ folder, doc, folders, picking, request, close, changed }) {
  const dialog = useRef(null);
  const choices = folders.filter(item => !doc?.folderIds?.includes(item.id));
  const [destination, select] = useState(choices[0]?.id || "new");
  const [name, setName] = useState(folder?.name || "");
  const [rows, setRows] = useState([]);
  const [more, setMore] = useState(true);
  const [selected, setSelected] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = picking ? "添加文档" : doc ? "加入文件夹" : folder ? "管理文件夹" : "新建文件夹";

  async function load() {
    setLoading(true);
    setError("");
    try {
      const page = await request("GET", "/documents?offset=" + rows.length);
      setRows([...rows, ...page]);
      setMore(page.length === 100);
    } catch (error) {
      setError(error.message);
    } finally {
      setLoading(false);
    }
  }

  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    if (picking) load();
    return () => node.close();
  }, []);

  async function save(remove = false) {
    if (busy) return;
    if (remove && !window.confirm(`删除「${folder.name}」？文档仍保留在资料库，收藏和其他文件夹不受影响。`)) return;
    setBusy(true);
    setError("");
    let result;
    try {
      if (remove) {
        await request("DELETE", `/folders/${folder.id}?keepDocuments=true`);
      } else if (picking || (doc && destination !== "new")) {
        await request("PUT", `/folders/${folder?.id || destination}/documents`, { documentIds: picking ? selected : [doc.id] });
      } else {
        result = await request(folder ? "PATCH" : "POST", folder ? "/folders/" + folder.id : "/folders",
          { name: name.trim(), documentId: doc?.id });
      }
    } catch (error) {
      setBusy(false);
      setError(error.message);
      return;
    }
    close();
    changed({ removed: remove, created: !folder && !doc ? result : null, added: picking || !!doc });
  }

  const showName = !picking && (!doc || destination === "new");
  return <dialog ref={dialog} className="favorite-dialog" aria-labelledby="folder-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <form className="favorite-dialog-form" onSubmit={event => { event.preventDefault(); save(); }}>
      <div className="favorite-dialog-head"><h2 id="folder-dialog-title">{title}</h2>
        <button type="button" className="favorite-close" disabled={busy} onClick={close} aria-label="关闭">×</button>
      </div>
      {doc && <>
        <p className="favorite-document-name">{doc.name}</p>
        <label>目标文件夹<select value={destination} disabled={busy} onChange={event => select(event.target.value)}>
          {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          <option value="new">＋ 新建文件夹</option>
        </select></label>
      </>}
      {showName && <label>文件夹名称<input required maxLength={100} autoComplete="off" value={name}
        disabled={busy} onChange={event => setName(event.target.value)} /></label>}
      {picking && <>
        <p className="favorite-document-name">添加到「{folder.name}」 · 已选 {selected.length} / 100 份</p>
        <div className="folder-picker">
          {rows.map(item => {
            const included = item.folderIds.includes(folder.id);
            const checked = selected.includes(item.id);
            return <label key={item.id}>
              <input type="checkbox" checked={included || checked} disabled={included || busy || (!checked && selected.length >= 100)}
                onChange={() => setSelected(checked ? selected.filter(id => id !== item.id) : [...selected, item.id])} />
              <span>{item.name}</span>{included && <small>已加入</small>}
            </label>;
          })}
          {!rows.length && !more && <p>资料库还没有文档，请先上传。</p>}
          {more && <button type="button" disabled={busy || loading} onClick={load}>{loading ? "正在加载…" : "加载更多"}</button>}
        </div>
      </>}
      {error && <p className="favorite-dialog-message" role="alert" data-error="">{error}</p>}
      <div className="favorite-dialog-actions">
        {folder && !picking && <button type="button" className="favorite-remove" disabled={busy} onClick={() => save(true)}>删除文件夹</button>}
        <button type="button" disabled={busy} onClick={close}>取消</button>
        <button type="submit" className="favorite-confirm" disabled={busy || (showName && !name.trim()) || (picking && !selected.length)}>
          {picking ? "添加" : doc ? "加入" : folder ? "保存名称" : "创建文件夹"}
        </button>
      </div>
    </form>
  </dialog>;
}
