// Directory handles belong to this browser and are never sent to the server.
export function downloadLocation(accountId, next) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("helpMeRead-downloads", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("locations");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const reading = next === undefined;
      const transaction = db.transaction("locations", reading ? "readonly" : "readwrite");
      db.close();
      const locations = transaction.objectStore("locations");
      transaction.onabort = () => reject(transaction.error);
      try {
        const request = reading ? locations.get(accountId) : locations.put(next, accountId);
        transaction.oncomplete = () => resolve(reading ? request.result : next);
      } catch (error) {
        reject(error);
      }
    };
  });
}

export async function pickDownloadFile(accountId, filename) {
  if (!accountId || !window.showSaveFilePicker) return null;
  const location = await downloadLocation(accountId).catch(() => null);
  if (!location) return null;
  return window.showSaveFilePicker({
    suggestedName: filename.replace(/[\\/]/g, "_"),
    startIn: location === "ask" ? undefined : location,
  });
}
