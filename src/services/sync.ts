// Google sign-in + Dexie <-> Firestore sync. Loaded lazily (dynamic import) only when Firebase is configured.
// Dexie stays the local source for the UI; Firestore (with its own offline cache) carries changes between devices.
// Data lives at users/{uid}/cards/{cardId}.
import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  setDoc,
  deleteDoc,
  onSnapshot,
  writeBatch,
  getDocsFromServer,
  waitForPendingWrites,
  type QuerySnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import type { Transaction } from 'dexie';
import { db, sanitizeCardRecord } from './db';
import { firebaseConfig, firestoreDatabaseId } from './syncConfig';
import type { Card } from '../types/card';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const fs = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  ignoreUndefinedProperties: true,
  // Falls back to long polling when streaming (WebChannel) is blocked by a proxy, VPN, antivirus or browser extension.
  experimentalAutoDetectLongPolling: true,
}, firestoreDatabaseId);

let currentUid: string | null = null;
let stopSnapshot: Unsubscribe | null = null;

// Visible sync state so problems (wrong Firestore rules, offline, blocked storage) show up in Settings instead of the console.
export interface SyncStatus {
  state: 'idle' | 'syncing' | 'ok' | 'error';
  message: string;
  lastSync: string | null;
  remoteCount: number;
  localCount: number;
  projectId: string;
  verifiedRemoteCount: number | null; // cards read back from the server after the last manual sync
  dataUrl: string; // direct link to this account's cards in the Firebase console
}
let status: SyncStatus = {
  state: 'idle',
  message: '',
  lastSync: null,
  remoteCount: 0,
  localCount: 0,
  projectId: firebaseConfig.projectId ?? '',
  verifiedRemoteCount: null,
  dataUrl: '',
};
const statusListeners = new Set<(s: SyncStatus) => void>();
function setStatus(patch: Partial<SyncStatus>): void {
  status = { ...status, ...patch };
  statusListeners.forEach((fn) => fn(status));
}
export function onSyncStatus(fn: (s: SyncStatus) => void): Unsubscribe {
  statusListeners.add(fn);
  fn(status);
  return () => statusListeners.delete(fn);
}

function describeError(err: unknown): string {
  const code = (err as { code?: string }).code ?? '';
  if (code === 'permission-denied') return 'Firestore từ chối quyền (permission-denied). Kiểm tra lại Rules trong Firebase đã dán đúng chưa.';
  if (code === 'unavailable') return 'Không kết nối được máy chủ (đang offline?). Sẽ tự thử lại.';
  return `${code || 'lỗi'}: ${(err as Error).message ?? String(err)}`.slice(0, 200);
}

// Dexie transactions that apply server data are tagged so the hooks below don't echo them back.
const remoteTxs = new WeakSet<Transaction>();

const cardRef = (uid: string, id: string) => doc(fs, 'users', uid, 'cards', id);

async function pushCard(id: string): Promise<void> {
  const uid = currentUid;
  if (!uid) return;
  const card = await db.cards.get(id);
  // setDoc/deleteDoc are queued by Firestore while offline and sent when the connection returns.
  await (card ? setDoc(cardRef(uid, id), card) : deleteDoc(cardRef(uid, id)));
}

function queuePush(tx: Transaction, id: string): void {
  if (!currentUid || remoteTxs.has(tx)) return;
  // Push only after the local write commits, reading the final stored state.
  tx.on('complete', () => {
    pushCard(id).catch((err: unknown) => {
      console.error('Sync push failed', err);
      setStatus({ state: 'error', message: 'Không ghi được thẻ lên đám mây: ' + describeError(err) });
    });
  });
}

db.cards.hook('creating', function (primKey, obj, tx) {
  queuePush(tx, (primKey as string | undefined) ?? obj.id);
});
db.cards.hook('updating', function (_mods, primKey, _obj, tx) {
  queuePush(tx, primKey);
});
db.cards.hook('deleting', function (primKey, _obj, tx) {
  queuePush(tx, primKey);
});

async function handleSnapshot(uid: string, snap: QuerySnapshot, isFirstServerSnapshot: boolean): Promise<void> {
  const puts: Card[] = [];
  const deletes: string[] = [];
  for (const change of snap.docChanges()) {
    if (change.doc.metadata.hasPendingWrites) continue; // our own write echoing back
    if (change.type === 'removed') {
      deletes.push(change.doc.id);
    } else {
      const card = sanitizeCardRecord({ ...change.doc.data(), id: change.doc.id });
      if (card) puts.push(card);
    }
  }

  if (puts.length || deletes.length) {
    await db.transaction('rw', db.cards, async (tx) => {
      remoteTxs.add(tx);
      if (puts.length) await db.cards.bulkPut(puts);
      if (deletes.length) await db.cards.bulkDelete(deletes);
    });
  }

  // Once per sign-in session, upload cards that exist only on this device
  // (data from before the first sign-in, or added while signed out).
  // shortcut: a card deleted on another device can come back if this device lost its Firestore cache; add tombstones if that ever matters.
  if (isFirstServerSnapshot) {
    const remoteIds = new Set(snap.docs.map((d) => d.id));
    setStatus({ remoteCount: snap.size });
    const localOnly = (await db.cards.toArray()).filter((card) => !remoteIds.has(card.id));
    for (let i = 0; i < localOnly.length; i += 400) {
      const batch = writeBatch(fs);
      for (const card of localOnly.slice(i, i + 400)) batch.set(cardRef(uid, card.id), card);
      await batch.commit();
    }
  }
  // A snapshot served from the local cache says nothing about the server, so it must not look like a successful sync.
  if (snap.metadata.fromCache) {
    setStatus({ localCount: await db.cards.count() });
    return;
  }
  setStatus({ state: 'ok', message: '', lastSync: new Date().toISOString(), localCount: await db.cards.count() });
}

function startSync(uid: string, keepError = false): void {
  setStatus({
    ...(keepError ? {} : { state: 'syncing' as const, message: '' }),
    dataUrl: `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firestoreDatabaseId === '(default)' ? '-default-' : firestoreDatabaseId}/data/~2Fusers~2F${uid}~2Fcards`,
  });
  let serverSeen = false;
  let chain = Promise.resolve();
  const noServerTimer = setTimeout(() => {
    if (!serverSeen) {
      setStatus({
        state: 'error',
        message:
          'Chưa nhận được phản hồi từ máy chủ Firestore sau 10 giây. Mạng, VPN, tường lửa/antivirus hoặc tiện ích chặn quảng cáo có thể đang chặn firestore.googleapis.com. Thử tắt tiện ích hoặc đổi mạng.',
      });
    }
  }, 10000);
  const stopTimer = () => clearTimeout(noServerTimer);
  // includeMetadataChanges: without it, an empty cached result confirmed by the server fires no second snapshot,
  // so the "upload cards that exist only on this device" step would never run.
  const unsubscribe = onSnapshot(collection(fs, 'users', uid, 'cards'), { includeMetadataChanges: true }, (snap) => {
    const isFirstServerSnapshot = !serverSeen && !snap.metadata.fromCache;
    if (isFirstServerSnapshot) {
      serverSeen = true;
      stopTimer();
    }
    // Process snapshots one at a time so local writes stay in order.
    chain = chain
      .then(() => handleSnapshot(uid, snap, isFirstServerSnapshot))
      .catch((err: unknown) => {
        console.error('Sync apply failed', err);
        setStatus({ state: 'error', message: describeError(err) });
      });
  }, (err) => {
    console.error('Sync listener failed', err);
    stopTimer();
    setStatus({ state: 'error', message: describeError(err) });
  });
  stopSnapshot = () => {
    stopTimer();
    unsubscribe();
  };
}

/** Manual "sync now": restart the listener and force a read from the server (not the local cache). */
export async function resyncNow(): Promise<void> {
  const uid = currentUid;
  if (!uid) return;
  stopSnapshot?.();
  stopSnapshot = null;
  setStatus({ state: 'syncing', message: '' });
  try {
    const snap = await getDocsFromServer(collection(fs, 'users', uid, 'cards'));
    await handleSnapshot(uid, snap as unknown as QuerySnapshot, true);
    // Writes only count once the server confirms them; surface a stuck connection instead of reporting success.
    const confirmed = await Promise.race([
      waitForPendingWrites(fs).then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 8000)),
    ]);
    if (!confirmed) {
      throw new Error('Máy chủ chưa xác nhận ghi (mạng hoặc tiện ích trình duyệt có thể đang chặn firestore.googleapis.com).');
    }
    // Read back from the server so the status shows what is really stored, not just what was queued.
    const check = await getDocsFromServer(collection(fs, 'users', uid, 'cards'));
    setStatus({ verifiedRemoteCount: check.size });
  } catch (err: unknown) {
    console.error('Manual sync failed', err);
    setStatus({ state: 'error', message: describeError(err) });
    startSync(uid, true); // keep listening, but do not wipe the error the user needs to see
    return;
  }
  startSync(uid);
}

onAuthStateChanged(auth, (user) => {
  stopSnapshot?.();
  stopSnapshot = null;
  currentUid = user?.uid ?? null;
  if (user) startSync(user.uid);
  else setStatus({ state: 'idle', message: '' });
});

export function onUserChange(callback: (user: User | null) => void): Unsubscribe {
  return onAuthStateChanged(auth, callback);
}

export async function signInWithGoogle(): Promise<void> {
  const provider = new GoogleAuthProvider();
  try {
    await signInWithPopup(auth, provider);
  } catch (err: unknown) {
    // Mobile browsers (iOS) often block or cannot use popups; fall back to a full-page redirect.
    const code = (err as { code?: string }).code;
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
      await signInWithRedirect(auth, provider);
      return;
    }
    throw err;
  }
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}
