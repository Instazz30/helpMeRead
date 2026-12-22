import { useEffect, useRef } from "react";
import { FolderTile } from "../library/FolderGallery.jsx";

export function HomeFolders({ folders, previews, openFolder }) {
  const opening = useRef(null);

  function cancel() {
    opening.current?.removeAttribute("data-open");
    opening.current = null;
  }

  useEffect(() => {
    function escape(event) {
      if (event.key === "Escape" && !event.defaultPrevented) cancel();
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, []);

  async function open(tile, id) {
    if (matchMedia("(max-width: 700px), (hover: none)").matches) return openFolder(id);
    if (opening.current === tile) return;
    cancel();
    opening.current = tile;
    tile.setAttribute("data-open", "");
    await Promise.allSettled(tile.getAnimations({ subtree: true }).map(animation => animation.finished));
    if (opening.current !== tile || !tile.isConnected) return;
    cancel();
    openFolder(id);
  }

  const starred = folders.filter(folder => folder.starred);
  if (!starred.length) return null;

  const byFolder = new Map(previews.map(preview => [preview.folderId, preview]));
  return <section className="home-folder-row" aria-label="置顶文件夹">
    {starred.map(folder => <FolderTile key={folder.id} folder={folder} preview={byFolder.get(folder.id)}
      showCount={false} idPrefix="home-folder" open={open} cancel={cancel} />)}
  </section>;
}
