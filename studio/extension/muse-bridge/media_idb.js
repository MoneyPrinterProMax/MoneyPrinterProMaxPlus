/**
 * Shared IndexedDB store for generated media payloads so offscreen.js can serve
 * GET /v1/media/{name} directly without passing multi-MB files through chrome.runtime.sendMessage.
 */

const DB_NAME = "mppmp_muse_bridge_db";
const STORE_NAME = "media";
const MEDIA_TTL_MS = 20 * 60 * 1000;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "name" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

export async function pruneExpiredMedia() {
  const db = await openDb();
  const cutoff = Date.now() - MEDIA_TTL_MS;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      if ((cursor.value?.createdAt || 0) < cutoff) {
        cursor.delete();
      }
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Prune failed"));
  });
  db.close();
}

export async function saveMediaItem({ name, mime, b64 }) {
  await pruneExpiredMedia().catch(() => {});
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put({
      name,
      mime: mime || "application/octet-stream",
      b64,
      createdAt: Date.now(),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Save media failed"));
  });
  db.close();
}

export async function getMediaItem(name) {
  const db = await openDb();
  const item = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(name);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error || new Error("Read media failed"));
  });
  db.close();
  return item;
}
