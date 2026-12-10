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
  type QuerySnapshot,
  type Unsubscribe,
} from 'firebase/firestore';
import type { Transaction } from 'dexie';
import { db, sanitizeCardRecord } from './db';
import { firebaseConfig } from './syncConfig';
import type { Card } from '../types/card';

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const fs = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  ignoreUndefinedProperties: true,
});

let currentUid: string | null = null;
let stopSnapshot: Unsubscribe | null = null;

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
    pushCard(id).catch((err: unknown) => console.error('Sync push failed', err));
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
    const localOnly = (await db.cards.toArray()).filter((card) => !remoteIds.has(card.id));
    for (let i = 0; i < localOnly.length; i += 400) {
      const batch = writeBatch(fs);
      for (const card of localOnly.slice(i, i + 400)) batch.set(cardRef(uid, card.id), card);
      await batch.commit();
    }
  }
}

function startSync(uid: string): void {
  let serverSeen = false;
  let chain = Promise.resolve();
  stopSnapshot = onSnapshot(collection(fs, 'users', uid, 'cards'), (snap) => {
    const isFirstServerSnapshot = !serverSeen && !snap.metadata.fromCache;
    if (isFirstServerSnapshot) serverSeen = true;
    // Process snapshots one at a time so local writes stay in order.
    chain = chain
      .then(() => handleSnapshot(uid, snap, isFirstServerSnapshot))
      .catch((err: unknown) => console.error('Sync apply failed', err));
  }, (err) => console.error('Sync listener failed', err));
}

onAuthStateChanged(auth, (user) => {
  stopSnapshot?.();
  stopSnapshot = null;
  currentUid = user?.uid ?? null;
  if (user) startSync(user.uid);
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
