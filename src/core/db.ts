import { EMPTY_STATS, type AssetCategory, type CaptureSession, type CaptureStats, type CapturedResource } from "../shared/types";

const DB_NAME = "localcopy_db";
const DB_VERSION = 1;
const SESSIONS_STORE = "sessions";
const RESOURCES_STORE = "resources";
const SESSION_INDEX = "by_session";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SESSIONS_STORE)) {
        db.createObjectStore(SESSIONS_STORE, { keyPath: "sessionId" });
      }
      if (!db.objectStoreNames.contains(RESOURCES_STORE)) {
        const store = db.createObjectStore(RESOURCES_STORE, {
          keyPath: ["sessionId", "normalizedUrl"]
        });
        store.createIndex(SESSION_INDEX, "sessionId", { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error("Failed to open IndexedDB"));
    };
  });
  return dbPromise;
}

function waitForTx(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
  });
}

function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function accumulateCategory(stats: CaptureStats, category: AssetCategory, size: number): void {
  stats.totalCount += 1;
  stats.totalBytes += size;
  switch (category) {
    case "html":
    case "css":
      stats.htmlCssCount += 1;
      break;
    case "js":
      stats.jsCount += 1;
      break;
    case "tile":
      stats.tileCount += 1;
      break;
    case "image":
      stats.imageCount += 1;
      break;
    case "data":
      stats.dataCount += 1;
      break;
    case "font":
      stats.fontCount += 1;
      break;
    case "media":
      stats.mediaCount += 1;
      break;
    default:
      stats.otherCount += 1;
      break;
  }
}

export async function saveSession(session: CaptureSession): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(SESSIONS_STORE, "readwrite");
  tx.objectStore(SESSIONS_STORE).put(session);
  await waitForTx(tx);
}

export async function getSession(sessionId: string): Promise<CaptureSession | undefined> {
  const db = await openDb();
  const tx = db.transaction(SESSIONS_STORE, "readonly");
  return reqToPromise<CaptureSession | undefined>(tx.objectStore(SESSIONS_STORE).get(sessionId));
}

export async function putResource(resource: CapturedResource): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(RESOURCES_STORE, "readwrite");
  // Ensure body is a detached Uint8Array so IndexedDB structured clone stays clean.
  const copy: CapturedResource = {
    ...resource,
    body: new Uint8Array(resource.body),
    size: resource.body.byteLength
  };
  tx.objectStore(RESOURCES_STORE).put(copy);
  await waitForTx(tx);
}

export async function hasResource(sessionId: string, normalizedUrl: string): Promise<boolean> {
  const db = await openDb();
  const tx = db.transaction(RESOURCES_STORE, "readonly");
  const count = await reqToPromise(tx.objectStore(RESOURCES_STORE).count([sessionId, normalizedUrl]));
  return count > 0;
}

export async function getResourcesBySession(sessionId: string): Promise<CapturedResource[]> {
  const db = await openDb();
  const tx = db.transaction(RESOURCES_STORE, "readonly");
  const index = tx.objectStore(RESOURCES_STORE).index(SESSION_INDEX);
  const items = await reqToPromise<CapturedResource[]>(index.getAll(IDBKeyRange.only(sessionId)));
  return items.map((item) => ({
    ...item,
    body: item.body instanceof Uint8Array ? item.body : new Uint8Array(item.body as ArrayBuffer)
  }));
}

export async function getSessionStats(sessionId: string): Promise<CaptureStats> {
  const db = await openDb();
  const stats: CaptureStats = { ...EMPTY_STATS };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(RESOURCES_STORE, "readonly");
    const index = tx.objectStore(RESOURCES_STORE).index(SESSION_INDEX);
    const cursorReq = index.openCursor(IDBKeyRange.only(sessionId));

    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) {
        resolve();
        return;
      }
      const val = cursor.value as CapturedResource;
      accumulateCategory(stats, val.category, val.size ?? val.body?.byteLength ?? 0);
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error ?? new Error("Failed reading stats cursor"));
  });
  return stats;
}

export async function clearSession(sessionId: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([SESSIONS_STORE, RESOURCES_STORE], "readwrite");
    tx.objectStore(SESSIONS_STORE).delete(sessionId);
    const index = tx.objectStore(RESOURCES_STORE).index(SESSION_INDEX);
    const keyCursorReq = index.openKeyCursor(IDBKeyRange.only(sessionId));

    keyCursorReq.onsuccess = () => {
      const cursor = keyCursorReq.result;
      if (!cursor) return;
      tx.objectStore(RESOURCES_STORE).delete(cursor.primaryKey);
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Failed clearing session"));
  });
}

export async function clearAllSessions(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([SESSIONS_STORE, RESOURCES_STORE], "readwrite");
  tx.objectStore(SESSIONS_STORE).clear();
  tx.objectStore(RESOURCES_STORE).clear();
  await waitForTx(tx);
}
