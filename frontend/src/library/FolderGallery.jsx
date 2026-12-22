import { Pin } from "lucide-react";
import { usePhone } from "../shared/NavigationDrawer.jsx";

function PreviewPaper({ item, index, count }) {
  const style = {
    "--fan-position": index - (count - 1) / 2,
    "--fan-delay": `${index * 20}ms`,
    "--paper-lift": index === 1 && count === 3 ? "7px" : "0px",
  };
  return (
    <a className="gallery-paper" href={`/read/${item.id}`} title={item.title} aria-label={`打开「${item.title}」`} style={style}>
      <span className="gallery-paper-format">{item.format.toUpperCase()}</span>
      <span className="gallery-paper-title">{item.title}</span>
    </a>
  );
}

export function FolderTile({ folder, preview, loaded, open, cancel, showCount = true, idPrefix = "folder" }) {
  const name = `${idPrefix}-name-${folder.id}`;
  const count = `${idPrefix}-count-${folder.id}`;
  const pin = `${idPrefix}-pin-${folder.id}`;
  const description = [showCount && count, folder.starred && pin].filter(Boolean).join(" ");
  const phone = usePhone();
  const items = preview?.recent || [];
  return (
    <article className="gallery-folder" data-folder={folder.id} onClick={event => {
      if (event.target.closest(".gallery-paper")) cancel?.();
      else open(event.currentTarget, folder.id);
    }}>
      <div className="gallery-folder-scene"><div className="gallery-folder-volume">
        <svg className="gallery-folder-back" viewBox="0 0 224 144" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          <path d="M0 33Q0 21 12 21H108C120 21 121 0 134 0H196C209 0 209 21 215 21Q224 21 224 33V132Q224 144 212 144H12Q0 144 0 132Z" />
        </svg>
        <button type="button" className="gallery-folder-toggle gallery-folder-cover" aria-labelledby={name} aria-describedby={description || undefined} />
        <div className="gallery-papers" inert={phone}>
          {items.map((item, index) => <PreviewPaper key={item.id} item={item} index={index} count={items.length} />)}
        </div>
        {folder.starred && <span className="gallery-folder-pin" id={pin} role="img" aria-label="已置顶">
          <Pin size={14} aria-hidden="true" />
        </span>}
      </div></div>
      <div className="gallery-folder-caption">
        <h3 id={name}>{folder.name}</h3>{showCount && <p id={count}>{loaded ? `${preview?.total ?? 0} 份文档` : "暂未加载预览"}</p>}
      </div>
    </article>
  );
}
