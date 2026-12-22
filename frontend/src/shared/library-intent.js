const key = "helpmeread.library-intent";

export function openLibrary(accountId, action, folderId) {
  if (accountId) {
    try { sessionStorage.setItem(key, JSON.stringify({ accountId, action, folderId })); }
    catch { /* Browsers can disable storage. The library still opens normally. */ }
  }
  location.assign("/library.html");
}

export function takeLibraryIntent(accountId) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    sessionStorage.removeItem(key);
    const intent = JSON.parse(raw);
    return intent?.accountId === accountId ? intent : null;
  } catch {
    return null;
  }
}
