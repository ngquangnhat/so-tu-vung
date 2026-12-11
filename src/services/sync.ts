// Google sign-in + Dexie <-> Firestore Lite (pure HTTPS REST) sync.
// Loaded lazily via dynamic import only when Firebase is configured.
// Dexie is the single offline local database; Firestore Lite syncs snapshots and outbox batches via HTTPS fetch().
// Data lives at users/{userId}/cards/{cardId}.
import { initializeApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDocs,
  initializeFirestore,
  writeBatch,
} from 'firebase/firestore/lite';
import type { Transaction } from 'dexie';
import { db } from './db';
import {
  DEFAULT_FIRESTORE_DATABASE_ID,
  firebaseConfig,
  firestoreDatabaseId,
} from './syncConfig';
import {
  FIRESTORE_BATCH_LIMIT,
  chunkItems,
  computeSyncPlan,
  createPendingChangeMap,
  createSingleFlightSyncCoordinator,
  extractRawErrorCode,
  formatAuthError,
  formatSyncError,
  hasOwnEntry,
  isBrowserOnline,
  pruneFlushedPendingChanges,
  sanitizeRemoteCardRecord,
  shouldClearLocalCardsOnSignIn,
  type PendingChangeAction,
  type PendingChangeMap,
  type SyncPassContext,
} from './syncReconcile';
import type { Card } from '../types/card';

export type Unsubscribe = () => void;

const USERS_COLLECTION_NAME = 'users';
const CARDS_COLLECTION_NAME = 'cards';
const PENDING_STORAGE_KEY_PREFIX = 'vocab_sync_pending_v1:';
const KNOWN_REMOTE_IDS_STORAGE_KEY_PREFIX = 'vocab_sync_known_ids_v1:';
const LAST_SIGNED_IN_USER_STORAGE_KEY = 'vocab_sync_last_user_v1';
const CONSOLE_DEFAULT_DATABASE_SEGMENT = '-default-';
const PUSH_DEBOUNCE_MS = 150;
const SYNC_TIMEOUT_MS = 15_000;
const VISIBILITY_SYNC_COOLDOWN_MS = 15_000;
const MILLISECONDS_PER_SECOND = 1000;
const MONOTONIC_TIMESTAMP_STEP_MS = 1;
const AUTH_ERROR_POPUP_BLOCKED = 'auth/popup-blocked';
const AUTH_ERROR_OPERATION_NOT_SUPPORTED = 'auth/operation-not-supported-in-this-environment';
const SYNC_TIMEOUT_ERROR_CODE = 'sync-timeout';
const OFFLINE_PROBE_REASON = 'offline';

const firebaseApp = initializeApp(firebaseConfig);
const firebaseAuth = getAuth(firebaseApp);
const firestore = initializeFirestore(
  firebaseApp,
  { ignoreUndefinedProperties: true },
  firestoreDatabaseId,
);

export interface AuthUser {
  userId: string;
  email: string | null;
  displayName: string | null;
  photoUrl: string | null;
}

export interface AuthSnapshot {
  status: 'checking' | 'authenticated' | 'unauthenticated';
  user: AuthUser | null;
  redirectErrorMessage: string | null;
}

export interface SyncStatus {
  state: 'idle' | 'syncing' | 'ok' | 'offline' | 'error';
  message: string;
  lastSync: string | null;
  remoteCount: number;
  localCount: number;
  pendingCount: number;
  projectId: string;
  databaseId: string;
  verifiedRemoteCount: number | null;
  dataUrl: string;
}

interface CodedError extends Error {
  code?: string;
}

let authSnapshot: AuthSnapshot = {
  status: 'checking',
  user: null,
  redirectErrorMessage: null,
};

let syncStatus: SyncStatus = {
  state: 'idle',
  message: '',
  lastSync: null,
  remoteCount: 0,
  localCount: 0,
  pendingCount: 0,
  projectId: firebaseConfig.projectId ?? '',
  databaseId: firestoreDatabaseId,
  verifiedRemoteCount: null,
  dataUrl: '',
};

const authListeners = new Set<(snapshot: AuthSnapshot) => void>();
const statusListeners = new Set<(status: SyncStatus) => void>();
const remoteTransactions = new WeakSet<Transaction>();
const pendingActionsByTransaction = new WeakMap<Transaction, Map<string, PendingChangeAction>>();
const pendingMemoryFallback = new Map<string, PendingChangeMap>();
const knownIdsMemoryFallback = new Map<string, string[]>();

let isLocalStorageAvailable = true;
let lastSignedInUserMemoryFallback: string | null = null;
let currentUserId: string | null = null;
let activeSessionGeneration = 0;
let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let teardownLifecycleListeners: (() => void) | null = null;
let lastSuccessfulSyncAtMs = 0;

function mapFirebaseUser(firebaseUser: User): AuthUser {
  return {
    userId: firebaseUser.uid,
    email: firebaseUser.email,
    displayName: firebaseUser.displayName,
    photoUrl: firebaseUser.photoURL,
  };
}

function notifyAuthListener(
  listener: (snapshot: AuthSnapshot) => void,
  snapshot: AuthSnapshot,
): void {
  try {
    listener(snapshot);
  } catch (listenerError: unknown) {
    console.error('Auth snapshot listener failed', listenerError);
  }
}

function setAuthSnapshot(patch: Partial<AuthSnapshot>): void {
  authSnapshot = { ...authSnapshot, ...patch };
  for (const listener of authListeners) {
    notifyAuthListener(listener, authSnapshot);
  }
}

export function onAuthSnapshot(listener: (snapshot: AuthSnapshot) => void): Unsubscribe {
  authListeners.add(listener);
  notifyAuthListener(listener, authSnapshot);
  return () => {
    authListeners.delete(listener);
  };
}

export function clearRedirectAuthError(): void {
  if (authSnapshot.redirectErrorMessage !== null) {
    setAuthSnapshot({ redirectErrorMessage: null });
  }
}

export function formatGoogleAuthError(error: unknown): string {
  return formatAuthError(error, isBrowserOnline());
}

function notifyStatusListener(
  listener: (status: SyncStatus) => void,
  statusSnapshot: SyncStatus,
): void {
  try {
    listener(statusSnapshot);
  } catch (listenerError: unknown) {
    console.error('Sync status listener failed', listenerError);
  }
}

function setSyncStatus(patch: Partial<SyncStatus>): void {
  syncStatus = { ...syncStatus, ...patch };
  for (const listener of statusListeners) {
    notifyStatusListener(listener, syncStatus);
  }
}

export function onSyncStatus(listener: (status: SyncStatus) => void): Unsubscribe {
  statusListeners.add(listener);
  notifyStatusListener(listener, syncStatus);
  return () => {
    statusListeners.delete(listener);
  };
}

function isSessionActive(userId: string, expectedGeneration: number): boolean {
  return activeSessionGeneration === expectedGeneration && currentUserId === userId;
}

function setOfflineSyncStatus(userId: string, localCountOverride?: number): void {
  const offlineDisplay = formatSyncError(new Error(OFFLINE_PROBE_REASON), false);
  setSyncStatus({
    state: offlineDisplay.state,
    message: offlineDisplay.message,
    pendingCount: Object.keys(readPendingChanges(userId)).length,
    ...(localCountOverride !== undefined ? { localCount: localCountOverride } : {}),
  });
}

function getPendingStorageKey(userId: string): string {
  return `${PENDING_STORAGE_KEY_PREFIX}${userId}`;
}

function getKnownIdsStorageKey(userId: string): string {
  return `${KNOWN_REMOTE_IDS_STORAGE_KEY_PREFIX}${userId}`;
}

function clonePendingMap(sourceMap: PendingChangeMap): PendingChangeMap {
  const clonedMap = createPendingChangeMap();
  for (const [cardId, entry] of Object.entries(sourceMap)) {
    clonedMap[cardId] = { action: entry.action, updatedAt: entry.updatedAt };
  }
  return clonedMap;
}

function parsePendingMap(rawText: string | null): PendingChangeMap {
  if (!rawText) return createPendingChangeMap();
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return createPendingChangeMap();
    }
    const validatedMap = createPendingChangeMap();
    for (const [cardId, rawEntry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!cardId || typeof rawEntry !== 'object' || rawEntry === null) continue;
      const entryRecord = rawEntry as { action?: unknown; updatedAt?: unknown };
      const isActionValid = entryRecord.action === 'upsert' || entryRecord.action === 'delete';
      const isTimestampValid =
        typeof entryRecord.updatedAt === 'number' && Number.isFinite(entryRecord.updatedAt);
      if (isActionValid && isTimestampValid) {
        validatedMap[cardId] = {
          action: entryRecord.action as PendingChangeAction,
          updatedAt: entryRecord.updatedAt as number,
        };
      }
    }
    return validatedMap;
  } catch {
    return createPendingChangeMap();
  }
}

function readPendingChanges(userId: string): PendingChangeMap {
  if (isLocalStorageAvailable) {
    try {
      const rawText = localStorage.getItem(getPendingStorageKey(userId));
      const parsedMap = parsePendingMap(rawText);
      pendingMemoryFallback.set(userId, clonePendingMap(parsedMap));
      return parsedMap;
    } catch (storageError: unknown) {
      isLocalStorageAvailable = false;
      console.warn('Unable to read pending sync changes from localStorage', storageError);
    }
  }
  const fallbackMap = pendingMemoryFallback.get(userId);
  return fallbackMap ? clonePendingMap(fallbackMap) : createPendingChangeMap();
}

function writePendingChanges(userId: string, pendingChanges: PendingChangeMap): void {
  const clonedMap = clonePendingMap(pendingChanges);
  pendingMemoryFallback.set(userId, clonedMap);
  if (!isLocalStorageAvailable) return;

  try {
    const storageKey = getPendingStorageKey(userId);
    if (Object.keys(clonedMap).length === 0) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(storageKey, JSON.stringify(clonedMap));
    }
  } catch (storageError: unknown) {
    isLocalStorageAvailable = false;
    console.warn('Unable to persist pending sync changes to localStorage', storageError);
  }
}

function parseKnownRemoteIds(rawText: string | null): string[] {
  if (!rawText) return [];
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!Array.isArray(parsed)) return [];
    const validIds: string[] = [];
    for (const candidateId of parsed) {
      if (typeof candidateId === 'string' && candidateId.length > 0) {
        validIds.push(candidateId);
      }
    }
    return validIds;
  } catch {
    return [];
  }
}

function readKnownRemoteIds(userId: string): string[] {
  if (isLocalStorageAvailable) {
    try {
      const rawText = localStorage.getItem(getKnownIdsStorageKey(userId));
      const parsedIds = parseKnownRemoteIds(rawText);
      knownIdsMemoryFallback.set(userId, [...parsedIds]);
      return parsedIds;
    } catch (storageError: unknown) {
      isLocalStorageAvailable = false;
      console.warn('Unable to read known remote IDs from localStorage', storageError);
    }
  }
  return [...(knownIdsMemoryFallback.get(userId) ?? [])];
}

function writeKnownRemoteIds(userId: string, knownIds: readonly string[]): void {
  const copiedIds = [...knownIds];
  knownIdsMemoryFallback.set(userId, copiedIds);
  if (!isLocalStorageAvailable) return;

  try {
    localStorage.setItem(getKnownIdsStorageKey(userId), JSON.stringify(copiedIds));
  } catch (storageError: unknown) {
    isLocalStorageAvailable = false;
    console.warn('Unable to persist known remote IDs to localStorage', storageError);
  }
}

function readLastSignedInUserId(): string | null {
  if (isLocalStorageAvailable) {
    try {
      const rawUserId = localStorage.getItem(LAST_SIGNED_IN_USER_STORAGE_KEY);
      const trimmedUserId = typeof rawUserId === 'string' ? rawUserId.trim() : '';
      const resolvedUserId = trimmedUserId.length > 0 ? trimmedUserId : null;
      lastSignedInUserMemoryFallback = resolvedUserId;
      return resolvedUserId;
    } catch (storageError: unknown) {
      isLocalStorageAvailable = false;
      console.warn('Unable to read last signed-in user from localStorage', storageError);
    }
  }
  return lastSignedInUserMemoryFallback;
}

function writeLastSignedInUserId(userId: string): void {
  const trimmedUserId = userId.trim();
  const normalizedUserId = trimmedUserId.length > 0 ? trimmedUserId : null;
  lastSignedInUserMemoryFallback = normalizedUserId;
  if (!isLocalStorageAvailable) return;

  try {
    if (normalizedUserId === null) {
      localStorage.removeItem(LAST_SIGNED_IN_USER_STORAGE_KEY);
    } else {
      localStorage.setItem(LAST_SIGNED_IN_USER_STORAGE_KEY, normalizedUserId);
    }
  } catch (storageError: unknown) {
    isLocalStorageAvailable = false;
    console.warn('Unable to persist last signed-in user to localStorage', storageError);
  }
}

async function isolateLocalCardsForUser(
  userId: string,
  expectedGeneration: number,
): Promise<boolean> {
  const previousUserId = readLastSignedInUserId();
  if (shouldClearLocalCardsOnSignIn(previousUserId, userId)) {
    await db.transaction('rw', db.cards, async (transaction) => {
      if (!isSessionActive(userId, expectedGeneration)) {
        transaction.abort();
        return;
      }
      remoteTransactions.add(transaction);
      await db.cards.clear();
      if (!isSessionActive(userId, expectedGeneration)) {
        transaction.abort();
        return;
      }
    });
    if (!isSessionActive(userId, expectedGeneration)) return false;
    writeLastSignedInUserId(userId);
    return true;
  }

  if (previousUserId !== userId) {
    writeLastSignedInUserId(userId);
  }
  return true;
}

function getCardsCollectionRef(userId: string) {
  return collection(firestore, USERS_COLLECTION_NAME, userId, CARDS_COLLECTION_NAME);
}

function getCardDocumentRef(userId: string, cardId: string) {
  return doc(firestore, USERS_COLLECTION_NAME, userId, CARDS_COLLECTION_NAME, cardId);
}

function buildConsoleDataUrl(userId: string): string {
  if (!firebaseConfig.projectId) return '';
  const consoleDatabaseSegment =
    firestoreDatabaseId === DEFAULT_FIRESTORE_DATABASE_ID
      ? CONSOLE_DEFAULT_DATABASE_SEGMENT
      : encodeURIComponent(firestoreDatabaseId);
  return `https://console.firebase.google.com/project/${encodeURIComponent(
    firebaseConfig.projectId,
  )}/firestore/databases/${consoleDatabaseSegment}/data/~2F${USERS_COLLECTION_NAME}~2F${encodeURIComponent(
    userId,
  )}~2F${CARDS_COLLECTION_NAME}`;
}

function createTimeoutError(timeoutMs: number): CodedError {
  const timeoutSeconds = Math.round(timeoutMs / MILLISECONDS_PER_SECOND);
  const timeoutError: CodedError = new Error(
    `Máy chủ Firestore không phản hồi sau ${timeoutSeconds} giây.`,
  );
  timeoutError.code = SYNC_TIMEOUT_ERROR_CODE;
  return timeoutError;
}

async function withTimeout<Result>(
  operationPromise: Promise<Result>,
  timeoutMs: number = SYNC_TIMEOUT_MS,
): Promise<Result> {
  operationPromise.catch(() => undefined);

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(createTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([operationPromise, timeoutPromise]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

function recordTransactionPendingChanges(
  userId: string,
  actionByCardId: Map<string, PendingChangeAction>,
): number {
  const pendingChanges = clonePendingMap(readPendingChanges(userId));
  const baseTimestamp = Date.now();

  for (const [cardId, action] of actionByCardId.entries()) {
    const previousEntry = hasOwnEntry(pendingChanges, cardId) ? pendingChanges[cardId] : undefined;
    const monotonicTimestamp =
      previousEntry !== undefined && baseTimestamp <= previousEntry.updatedAt
        ? previousEntry.updatedAt + MONOTONIC_TIMESTAMP_STEP_MS
        : baseTimestamp;
    pendingChanges[cardId] = { action, updatedAt: monotonicTimestamp };
  }

  writePendingChanges(userId, pendingChanges);
  return Object.keys(pendingChanges).length;
}

function clearPushDebounceTimer(): void {
  if (pushDebounceTimer !== null) {
    clearTimeout(pushDebounceTimer);
    pushDebounceTimer = null;
  }
}

function scheduleDebouncedSync(userId: string, expectedGeneration: number): void {
  clearPushDebounceTimer();
  pushDebounceTimer = setTimeout(() => {
    pushDebounceTimer = null;
    if (!isSessionActive(userId, expectedGeneration)) return;
    void syncCoordinator.trigger(userId, 'auto');
  }, PUSH_DEBOUNCE_MS);
}

function queueLocalChange(
  transaction: Transaction,
  cardId: string | undefined,
  action: PendingChangeAction,
): void {
  const userId = currentUserId;
  if (
    authSnapshot.status !== 'authenticated' ||
    !userId ||
    !cardId ||
    remoteTransactions.has(transaction)
  ) {
    return;
  }

  const expectedGeneration = activeSessionGeneration;
  let transactionActions = pendingActionsByTransaction.get(transaction);

  if (!transactionActions) {
    transactionActions = new Map<string, PendingChangeAction>();
    pendingActionsByTransaction.set(transaction, transactionActions);

    transaction.on('complete', () => {
      const committedActions = pendingActionsByTransaction.get(transaction);
      if (!committedActions || committedActions.size === 0) return;
      if (
        authSnapshot.status !== 'authenticated' ||
        !isSessionActive(userId, expectedGeneration)
      ) {
        return;
      }

      const updatedPendingCount = recordTransactionPendingChanges(userId, committedActions);
      setSyncStatus({ pendingCount: updatedPendingCount });
      scheduleDebouncedSync(userId, expectedGeneration);
    });
  }

  transactionActions.set(cardId, action);
}

db.cards.hook('creating', function (primaryKey, createdCard, transaction) {
  const cardId =
    typeof primaryKey === 'string' && primaryKey.length > 0 ? primaryKey : createdCard.id;
  queueLocalChange(transaction, cardId, 'upsert');
});

db.cards.hook('updating', function (_modifications, primaryKey, _existingCard, transaction) {
  queueLocalChange(transaction, primaryKey, 'upsert');
});

db.cards.hook('deleting', function (primaryKey, _existingCard, transaction) {
  queueLocalChange(transaction, primaryKey, 'delete');
});

async function flushPendingChanges(userId: string, expectedGeneration: number): Promise<boolean> {
  const initialPendingSnapshot = readPendingChanges(userId);
  const pendingCardIds = Object.keys(initialPendingSnapshot);
  if (pendingCardIds.length === 0) return true;

  const cardIdChunks = chunkItems(pendingCardIds, FIRESTORE_BATCH_LIMIT);
  for (const cardIdChunk of cardIdChunks) {
    if (!isSessionActive(userId, expectedGeneration)) return false;

    const writeOperationBatch = writeBatch(firestore);
    const flushedChunkSnapshot = createPendingChangeMap();
    const upsertCardIds: string[] = [];

    for (const cardId of cardIdChunk) {
      if (!hasOwnEntry(initialPendingSnapshot, cardId)) continue;
      const pendingEntry = initialPendingSnapshot[cardId];
      flushedChunkSnapshot[cardId] = pendingEntry;

      if (pendingEntry.action === 'delete') {
        writeOperationBatch.delete(getCardDocumentRef(userId, cardId));
      } else {
        upsertCardIds.push(cardId);
      }
    }

    if (upsertCardIds.length > 0) {
      const loadedLocalCards = await db.cards.bulkGet(upsertCardIds);
      if (!isSessionActive(userId, expectedGeneration)) return false;

      for (let cardIndex = 0; cardIndex < upsertCardIds.length; cardIndex += 1) {
        const cardId = upsertCardIds[cardIndex];
        const localCard = loadedLocalCards[cardIndex];
        const cardDocumentRef = getCardDocumentRef(userId, cardId);
        if (localCard) {
          writeOperationBatch.set(cardDocumentRef, localCard);
        } else {
          writeOperationBatch.delete(cardDocumentRef);
        }
      }
    }

    await withTimeout(writeOperationBatch.commit());
    if (!isSessionActive(userId, expectedGeneration)) return false;

    const latestPending = readPendingChanges(userId);
    const remainingPending = pruneFlushedPendingChanges(latestPending, flushedChunkSnapshot);
    writePendingChanges(userId, remainingPending);
    setSyncStatus({ pendingCount: Object.keys(remainingPending).length });
  }

  return true;
}

async function uploadRemoteUpserts(
  userId: string,
  remoteUpserts: readonly Card[],
  pendingSnapshot: PendingChangeMap,
  expectedGeneration: number,
): Promise<boolean> {
  if (remoteUpserts.length === 0) return true;

  const cardChunks = chunkItems(remoteUpserts, FIRESTORE_BATCH_LIMIT);
  for (const cardChunk of cardChunks) {
    if (!isSessionActive(userId, expectedGeneration)) return false;

    const uploadBatch = writeBatch(firestore);
    const flushedUpsertSnapshot = createPendingChangeMap();

    for (const localCard of cardChunk) {
      uploadBatch.set(getCardDocumentRef(userId, localCard.id), localCard);
      const pendingEntry = hasOwnEntry(pendingSnapshot, localCard.id)
        ? pendingSnapshot[localCard.id]
        : undefined;
      if (pendingEntry?.action === 'upsert') {
        flushedUpsertSnapshot[localCard.id] = pendingEntry;
      }
    }

    await withTimeout(uploadBatch.commit());
    if (!isSessionActive(userId, expectedGeneration)) return false;

    if (Object.keys(flushedUpsertSnapshot).length > 0) {
      const latestPending = readPendingChanges(userId);
      const remainingPending = pruneFlushedPendingChanges(latestPending, flushedUpsertSnapshot);
      writePendingChanges(userId, remainingPending);
    }
  }

  return true;
}

async function executeSingleSyncPass(context: SyncPassContext): Promise<boolean> {
  const { userId, syncMode, sessionGeneration: expectedGeneration } = context;

  try {
    // Step 0: Enforce strict cross-account IndexedDB isolation BEFORE offline check, flush, or pull.
    const didIsolate = await isolateLocalCardsForUser(userId, expectedGeneration);
    if (!didIsolate || !isSessionActive(userId, expectedGeneration)) return false;

    const initialPendingCount = Object.keys(readPendingChanges(userId)).length;

    if (!isBrowserOnline()) {
      const offlineLocalCount = await db.cards.count().catch(() => syncStatus.localCount);
      if (!isSessionActive(userId, expectedGeneration)) return false;
      setOfflineSyncStatus(userId, offlineLocalCount);
      return false;
    }

    setSyncStatus({
      state: 'syncing',
      message: '',
      pendingCount: initialPendingCount,
    });

    // Step 1: Flush locally queued upserts & deletes before pulling remote state.
    const didFlush = await flushPendingChanges(userId, expectedGeneration);
    if (!didFlush || !isSessionActive(userId, expectedGeneration)) return false;

    // Step 2: Pull all remote cards over standard HTTPS REST via Firestore Lite.
    const remoteQuerySnapshot = await withTimeout(getDocs(getCardsCollectionRef(userId)));
    if (!isSessionActive(userId, expectedGeneration)) return false;

    const remoteCards: Card[] = [];
    for (const remoteDocument of remoteQuerySnapshot.docs) {
      const sanitizedCard = sanitizeRemoteCardRecord(
        { ...remoteDocument.data(), id: remoteDocument.id },
        remoteDocument.id,
      );
      if (sanitizedCard !== null) {
        remoteCards.push(sanitizedCard);
      }
    }

    // Step 3: Compute deterministic reconciliation plan using fresh pending snapshot read after pull.
    const localCards = await db.cards.toArray();
    if (!isSessionActive(userId, expectedGeneration)) return false;

    const pendingAfterPull = readPendingChanges(userId);
    const knownRemoteIds = readKnownRemoteIds(userId);
    const syncPlan = computeSyncPlan({
      localCards,
      remoteCards,
      pendingChanges: pendingAfterPull,
      knownRemoteIds,
    });

    // Step 4: Apply remote puts & deletes inside a single tagged Dexie transaction so hooks do not echo.
    if (syncPlan.localPuts.length > 0 || syncPlan.localDeletes.length > 0) {
      await db.transaction('rw', db.cards, async (transaction) => {
        if (!isSessionActive(userId, expectedGeneration)) {
          transaction.abort();
          return;
        }
        remoteTransactions.add(transaction);
        const currentPending = readPendingChanges(userId);
        const safeLocalPuts = syncPlan.localPuts.filter(
          (remoteCard) => !hasOwnEntry(currentPending, remoteCard.id),
        );
        const safeLocalDeletes = syncPlan.localDeletes.filter(
          (deletedCardId) => !hasOwnEntry(currentPending, deletedCardId),
        );
        if (safeLocalPuts.length > 0) {
          await db.cards.bulkPut(safeLocalPuts);
        }
        if (!isSessionActive(userId, expectedGeneration)) {
          transaction.abort();
          return;
        }
        if (safeLocalDeletes.length > 0) {
          await db.cards.bulkDelete(safeLocalDeletes);
        }
        if (!isSessionActive(userId, expectedGeneration)) {
          transaction.abort();
          return;
        }
      });
      if (!isSessionActive(userId, expectedGeneration)) return false;
    }

    // Step 5: Upload local-only or pending-upsert cards in chunks of FIRESTORE_BATCH_LIMIT.
    const didUpload = await uploadRemoteUpserts(
      userId,
      syncPlan.remoteUpserts,
      pendingAfterPull,
      expectedGeneration,
    );
    if (!didUpload || !isSessionActive(userId, expectedGeneration)) return false;

    // Step 6: Persist reconciled knownRemoteIds for future remote-deletion detection.
    writeKnownRemoteIds(userId, syncPlan.nextKnownRemoteIds);

    // Step 7: On manual resync, perform a server read-back to confirm stored remote count.
    let verifiedRemoteCount: number | null = null;
    if (syncMode === 'manual') {
      const verificationSnapshot = await withTimeout(getDocs(getCardsCollectionRef(userId)));
      if (!isSessionActive(userId, expectedGeneration)) return false;
      verifiedRemoteCount = verificationSnapshot.size;
    }

    const finalLocalCount = await db.cards.count();
    if (!isSessionActive(userId, expectedGeneration)) return false;

    const finalPendingCount = Object.keys(readPendingChanges(userId)).length;
    const finalRemoteCount =
      verifiedRemoteCount !== null ? verifiedRemoteCount : syncPlan.nextKnownRemoteIds.length;
    lastSuccessfulSyncAtMs = Date.now();

    setSyncStatus({
      state: 'ok',
      message: '',
      lastSync: new Date().toISOString(),
      localCount: finalLocalCount,
      remoteCount: finalRemoteCount,
      pendingCount: finalPendingCount,
      verifiedRemoteCount,
    });
    return true;
  } catch (error: unknown) {
    if (!isSessionActive(userId, expectedGeneration)) return false;
    console.error('Sync failed', error);
    const errorDisplay = formatSyncError(error, isBrowserOnline());
    const fallbackLocalCount = await db.cards.count().catch(() => syncStatus.localCount);
    if (!isSessionActive(userId, expectedGeneration)) return false;

    setSyncStatus({
      state: errorDisplay.state,
      message: errorDisplay.message,
      localCount: fallbackLocalCount,
      pendingCount: Object.keys(readPendingChanges(userId)).length,
    });
    return false;
  }
}

const syncCoordinator = createSingleFlightSyncCoordinator({
  executePass: executeSingleSyncPass,
  isSessionActive,
  getCurrentSession: () => ({
    userId: currentUserId,
    sessionGeneration: activeSessionGeneration,
  }),
  onPassUnhandledError: (error, context) => {
    console.error('Unhandled sync coordinator pass error', context, error);
  },
});

function stopActiveSession(): void {
  activeSessionGeneration += 1;
  syncCoordinator.reset();
  clearPushDebounceTimer();
  teardownLifecycleListeners?.();
  teardownLifecycleListeners = null;
  lastSuccessfulSyncAtMs = 0;
}

function startUserSyncSession(userId: string): void {
  const sessionGeneration = activeSessionGeneration;
  const pendingCount = Object.keys(readPendingChanges(userId)).length;

  setSyncStatus({
    state: 'idle',
    message: '',
    lastSync: null,
    remoteCount: 0,
    pendingCount,
    verifiedRemoteCount: null,
    dataUrl: buildConsoleDataUrl(userId),
  });

  const handleBrowserOnline = () => {
    if (!isSessionActive(userId, sessionGeneration)) return;
    void syncCoordinator.trigger(userId, 'auto');
  };

  const handleBrowserOffline = () => {
    if (!isSessionActive(userId, sessionGeneration)) return;
    setOfflineSyncStatus(userId);
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState !== 'visible') return;
    if (!isSessionActive(userId, sessionGeneration)) return;

    const currentPendingCount = Object.keys(readPendingChanges(userId)).length;
    if (!isBrowserOnline()) {
      setOfflineSyncStatus(userId);
      return;
    }

    const elapsedSinceLastSyncMs = Date.now() - lastSuccessfulSyncAtMs;
    if (currentPendingCount > 0 || elapsedSinceLastSyncMs >= VISIBILITY_SYNC_COOLDOWN_MS) {
      void syncCoordinator.trigger(userId, 'auto');
    }
  };

  window.addEventListener('online', handleBrowserOnline);
  window.addEventListener('offline', handleBrowserOffline);
  document.addEventListener('visibilitychange', handleVisibilityChange);

  teardownLifecycleListeners = () => {
    window.removeEventListener('online', handleBrowserOnline);
    window.removeEventListener('offline', handleBrowserOffline);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  };

  void syncCoordinator.trigger(userId, 'auto');
}

/** Manual "sync now": flush pending changes, reconcile with server, and read back verified remote count. */
export async function resyncNow(): Promise<void> {
  const userId = currentUserId;
  if (authSnapshot.status !== 'authenticated' || !userId) return;
  clearPushDebounceTimer();
  await syncCoordinator.trigger(userId, 'manual');
}

getRedirectResult(firebaseAuth).catch((redirectError: unknown) => {
  if (currentUserId !== null) return;
  console.error('Google redirect sign-in failed', redirectError);
  setAuthSnapshot({
    redirectErrorMessage: formatAuthError(redirectError, isBrowserOnline()),
  });
});

onAuthStateChanged(firebaseAuth, (user) => {
  stopActiveSession();
  currentUserId = user?.uid ?? null;
  if (user) {
    const expectedGeneration = activeSessionGeneration;
    const mappedUser = mapFirebaseUser(user);
    const previousUserId = readLastSignedInUserId();
    const shouldIsolateLocalCards = shouldClearLocalCardsOnSignIn(previousUserId, user.uid);

    if (shouldIsolateLocalCards) {
      setAuthSnapshot({
        status: 'checking',
        user: null,
        redirectErrorMessage: null,
      });
      isolateLocalCardsForUser(user.uid, expectedGeneration)
        .then((didIsolate) => {
          if (!didIsolate || !isSessionActive(user.uid, expectedGeneration)) return;
          setAuthSnapshot({
            status: 'authenticated',
            user: mappedUser,
            redirectErrorMessage: null,
          });
          startUserSyncSession(user.uid);
        })
        .catch((isolationError: unknown) => {
          console.error('Cross-account local isolation failed; aborting session entry', isolationError);
          if (!isSessionActive(user.uid, expectedGeneration)) return;
          stopActiveSession();
          currentUserId = null;
          setAuthSnapshot({
            status: 'unauthenticated',
            user: null,
            redirectErrorMessage:
              'Không thể dọn dữ liệu cục bộ của tài khoản trước đó. Vui lòng thử đăng nhập lại.',
          });
          signOut(firebaseAuth).catch(() => undefined);
        });
      return;
    }

    if (previousUserId !== user.uid) {
      writeLastSignedInUserId(user.uid);
    }

    setAuthSnapshot({
      status: 'authenticated',
      user: mappedUser,
      redirectErrorMessage: null,
    });
    startUserSyncSession(user.uid);
  } else {
    setAuthSnapshot({
      status: 'unauthenticated',
      user: null,
    });
    setSyncStatus({
      state: 'idle',
      message: '',
      lastSync: null,
      remoteCount: 0,
      localCount: 0,
      pendingCount: 0,
      verifiedRemoteCount: null,
      dataUrl: '',
    });
  }
});

export async function signInWithGoogle(): Promise<void> {
  clearRedirectAuthError();
  const googleProvider = new GoogleAuthProvider();
  try {
    await signInWithPopup(firebaseAuth, googleProvider);
  } catch (error: unknown) {
    // Mobile browsers (iOS) often block or cannot use popups; fall back to a full-page redirect.
    const errorCode = extractRawErrorCode(error);
    if (
      errorCode === AUTH_ERROR_POPUP_BLOCKED ||
      errorCode === AUTH_ERROR_OPERATION_NOT_SUPPORTED
    ) {
      await signInWithRedirect(firebaseAuth, googleProvider);
      return;
    }
    throw error;
  }
}

export async function signOutUser(): Promise<void> {
  const userId = currentUserId;
  if (
    authSnapshot.status === 'authenticated' &&
    userId &&
    isBrowserOnline() &&
    Object.keys(readPendingChanges(userId)).length > 0
  ) {
    clearPushDebounceTimer();
    try {
      await syncCoordinator.trigger(userId, 'auto');
    } catch (flushError: unknown) {
      console.warn('Best-effort sync before sign-out failed', flushError);
    }
  }
  await signOut(firebaseAuth);
}
