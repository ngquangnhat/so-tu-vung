import {
  CARD_CATEGORIES,
  MAX_BOX_LEVEL,
  type Card,
  type CardCategory,
} from '../types/card';

export type PendingChangeAction = 'upsert' | 'delete';
export type SyncMode = 'auto' | 'manual';

export interface PendingChange {
  action: PendingChangeAction;
  updatedAt: number;
}

export type PendingChangeMap = Record<string, PendingChange>;

export interface SyncPlan {
  localPuts: Card[];
  localDeletes: string[];
  remoteUpserts: Card[];
  nextKnownRemoteIds: string[];
}

export interface ComputeSyncPlanInput {
  localCards: readonly Card[];
  remoteCards: readonly Card[];
  pendingChanges: PendingChangeMap;
  knownRemoteIds: readonly string[];
}

export interface SyncErrorDisplay {
  state: 'offline' | 'error';
  message: string;
}

export interface SyncPassContext {
  userId: string;
  syncMode: SyncMode;
  sessionGeneration: number;
}

export interface SingleFlightSyncCoordinatorOptions {
  executePass: (context: SyncPassContext) => Promise<boolean>;
  isSessionActive: (userId: string, sessionGeneration: number) => boolean;
  getCurrentSession: () => { userId: string | null; sessionGeneration: number };
  onPassUnhandledError?: (error: unknown, context: SyncPassContext) => void;
}

export interface SingleFlightSyncCoordinator {
  trigger: (userId: string, syncMode: SyncMode) => Promise<void>;
  reset: () => void;
  isRunning: () => boolean;
}

export const FIRESTORE_BATCH_LIMIT = 400;
export const FALLBACK_REMOTE_TIMESTAMP = '1970-01-01T00:00:00.000Z';
export const MAX_ERROR_DETAIL_LENGTH = 260;

const DEFAULT_CARD_CATEGORY: CardCategory = 'Từ đơn';
const DEFAULT_CARD_TOPIC = 'Chung';
const MIN_BOX_LEVEL = 0;
const MIN_REVIEW_COUNT = 0;
const FIRESTORE_CODE_PREFIX = 'firestore/';
const FIREBASE_ERROR_PERMISSION_DENIED = 'permission-denied';
const FIREBASE_ERROR_NOT_FOUND = 'not-found';
const DEFAULT_ERROR_CODE_LABEL = 'error';
const UNKNOWN_ERROR_DETAIL = 'Không rõ chi tiết lỗi';
const AUTH_ERROR_NETWORK_FAILED = 'auth/network-request-failed';
const AUTH_ERROR_POPUP_CLOSED = 'auth/popup-closed-by-user';
const AUTH_ERROR_CANCELLED_POPUP = 'auth/cancelled-popup-request';
const AUTH_ERROR_UNAUTHORIZED_DOMAIN = 'auth/unauthorized-domain';
const AUTH_ERROR_ACCOUNT_EXISTS = 'auth/account-exists-with-different-credential';
const AUTH_OFFLINE_ERROR_MESSAGE =
  'Không có kết nối mạng. Vui lòng bật mạng để đăng nhập bằng Google.';
const AUTH_POPUP_CLOSED_MESSAGE =
  'Bạn đã đóng cửa sổ đăng nhập Google. Vui lòng bấm thử lại.';
const AUTH_UNAUTHORIZED_DOMAIN_MESSAGE =
  'Tên miền hiện tại chưa được cấp phép (Authorized Domains) trong Firebase Authentication.';
const AUTH_ACCOUNT_EXISTS_MESSAGE =
  'Email này đã được đăng ký bằng phương thức đăng nhập khác.';
const OFFLINE_ERROR_MESSAGE =
  'Đang ngoại tuyến hoặc mất kết nối mạng. Thay đổi trên máy đã được lưu và sẽ tự đồng bộ khi có mạng lại.';
const PERMISSION_DENIED_ERROR_MESSAGE =
  'Firestore từ chối quyền truy cập (permission-denied). Kiểm tra lại Firestore Rules cho đường dẫn users/{uid}/cards/{cardId} trong Firebase Console.';
const NOT_FOUND_ERROR_MESSAGE =
  'Không tìm thấy cơ sở dữ liệu Firestore (not-found). Kiểm tra database "(default)" đã được tạo trong Firebase Console hoặc kiểm tra lại biến VITE_FIREBASE_DATABASE_ID.';
const NETWORK_FAILURE_PATTERNS: readonly string[] = [
  'failed to fetch',
  'networkerror',
  'load failed',
  'network request failed',
  'err_internet_disconnected',
];

export function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

export function createPendingChangeMap(): PendingChangeMap {
  return Object.create(null) as PendingChangeMap;
}

export function hasOwnEntry(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function getPendingChange(map: PendingChangeMap, cardId: string): PendingChange | undefined {
  return hasOwnEntry(map, cardId) ? map[cardId] : undefined;
}

function readTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readNonNegativeInteger(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= MIN_REVIEW_COUNT) {
    return value === MIN_REVIEW_COUNT ? MIN_REVIEW_COUNT : value;
  }
  return null;
}

function sanitizeCardCategory(categoryValue: unknown): CardCategory {
  if (
    typeof categoryValue === 'string' &&
    (CARD_CATEGORIES as readonly string[]).includes(categoryValue)
  ) {
    return categoryValue as CardCategory;
  }
  return DEFAULT_CARD_CATEGORY;
}

export function sanitizeRemoteCardRecord(record: unknown, fallbackId: string): Card | null {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return null;
  }

  const rawRecord = record as Record<string, unknown>;
  const resolvedId = readTrimmedString(rawRecord.id) || readTrimmedString(fallbackId);
  const term = readTrimmedString(rawRecord.term);
  const vi = readTrimmedString(rawRecord.vi);
  if (!resolvedId || !term || !vi) {
    return null;
  }

  const rawBox = rawRecord.box;
  const box =
    typeof rawBox === 'number' &&
    Number.isInteger(rawBox) &&
    rawBox >= MIN_BOX_LEVEL &&
    rawBox <= MAX_BOX_LEVEL
      ? rawBox === MIN_BOX_LEVEL
        ? MIN_BOX_LEVEL
        : rawBox
      : MIN_BOX_LEVEL;

  const reviewCount =
    readNonNegativeInteger(rawRecord.reviewCount) ??
    readNonNegativeInteger(rawRecord.n) ??
    MIN_REVIEW_COUNT;

  const rawTopic = readTrimmedString(rawRecord.topic);
  const rawDue = readTrimmedString(rawRecord.due);
  const rawCreatedAt = readTrimmedString(rawRecord.createdAt);

  return {
    id: resolvedId,
    term,
    cat: sanitizeCardCategory(rawRecord.cat),
    pos: readTrimmedString(rawRecord.pos),
    vi,
    ipa: readTrimmedString(rawRecord.ipa),
    en: readTrimmedString(rawRecord.en),
    ex: readTrimmedString(rawRecord.ex),
    cloze: readTrimmedString(rawRecord.cloze),
    ans: readTrimmedString(rawRecord.ans),
    synonyms: readTrimmedString(rawRecord.synonyms),
    antonyms: readTrimmedString(rawRecord.antonyms),
    fam: readTrimmedString(rawRecord.fam),
    topic: rawTopic.length > 0 ? rawTopic : DEFAULT_CARD_TOPIC,
    box,
    due: rawDue.length > 0 ? rawDue : FALLBACK_REMOTE_TIMESTAMP,
    reviewCount,
    createdAt: rawCreatedAt.length > 0 ? rawCreatedAt : FALLBACK_REMOTE_TIMESTAMP,
  };
}

export function chunkItems<Item>(
  items: readonly Item[],
  chunkSize: number = FIRESTORE_BATCH_LIMIT,
): Item[][] {
  if (items.length === 0) return [];
  const flooredSize = Math.floor(chunkSize);
  const safeChunkSize =
    Number.isFinite(flooredSize) && flooredSize > 0 ? flooredSize : FIRESTORE_BATCH_LIMIT;

  const chunks: Item[][] = [];
  for (let batchStartIndex = 0; batchStartIndex < items.length; batchStartIndex += safeChunkSize) {
    chunks.push(items.slice(batchStartIndex, batchStartIndex + safeChunkSize));
  }
  return chunks;
}

export function areCardsEqual(firstCard: Card, secondCard: Card): boolean {
  return (
    firstCard.id === secondCard.id &&
    firstCard.term === secondCard.term &&
    firstCard.cat === secondCard.cat &&
    (firstCard.pos ?? '') === (secondCard.pos ?? '') &&
    firstCard.vi === secondCard.vi &&
    (firstCard.ipa ?? '') === (secondCard.ipa ?? '') &&
    (firstCard.en ?? '') === (secondCard.en ?? '') &&
    (firstCard.ex ?? '') === (secondCard.ex ?? '') &&
    (firstCard.cloze ?? '') === (secondCard.cloze ?? '') &&
    (firstCard.ans ?? '') === (secondCard.ans ?? '') &&
    (firstCard.synonyms ?? '') === (secondCard.synonyms ?? '') &&
    (firstCard.antonyms ?? '') === (secondCard.antonyms ?? '') &&
    (firstCard.fam ?? '') === (secondCard.fam ?? '') &&
    (firstCard.topic ?? '') === (secondCard.topic ?? '') &&
    firstCard.box === secondCard.box &&
    firstCard.due === secondCard.due &&
    firstCard.reviewCount === secondCard.reviewCount &&
    firstCard.createdAt === secondCard.createdAt
  );
}

export function computeSyncPlan({
  localCards,
  remoteCards,
  pendingChanges,
  knownRemoteIds,
}: ComputeSyncPlanInput): SyncPlan {
  const localCardMap = new Map<string, Card>();
  for (const localCard of localCards) {
    localCardMap.set(localCard.id, localCard);
  }

  const remoteCardMap = new Map<string, Card>();
  for (const remoteCard of remoteCards) {
    remoteCardMap.set(remoteCard.id, remoteCard);
  }

  const knownRemoteIdSet = new Set<string>(knownRemoteIds);
  const localPuts: Card[] = [];
  const localDeletes: string[] = [];
  const remoteUpserts: Card[] = [];

  for (const remoteCard of remoteCardMap.values()) {
    const pendingChange = getPendingChange(pendingChanges, remoteCard.id);
    if (pendingChange !== undefined) {
      continue;
    }
    const existingLocalCard = localCardMap.get(remoteCard.id);
    if (!existingLocalCard || !areCardsEqual(existingLocalCard, remoteCard)) {
      localPuts.push(remoteCard);
    }
  }

  for (const localCard of localCardMap.values()) {
    if (remoteCardMap.has(localCard.id)) {
      continue;
    }
    const pendingChange = getPendingChange(pendingChanges, localCard.id);
    if (pendingChange?.action === 'delete') {
      continue;
    }
    if (pendingChange?.action === 'upsert') {
      remoteUpserts.push(localCard);
    } else if (knownRemoteIdSet.has(localCard.id)) {
      localDeletes.push(localCard.id);
    } else {
      remoteUpserts.push(localCard);
    }
  }

  const nextKnownRemoteIdSet = new Set<string>();
  for (const remoteCardId of remoteCardMap.keys()) {
    const pendingChange = getPendingChange(pendingChanges, remoteCardId);
    if (pendingChange?.action !== 'delete') {
      nextKnownRemoteIdSet.add(remoteCardId);
    }
  }
  for (const uploadedCard of remoteUpserts) {
    nextKnownRemoteIdSet.add(uploadedCard.id);
  }

  const nextKnownRemoteIds = Array.from(nextKnownRemoteIdSet).sort();
  return { localPuts, localDeletes, remoteUpserts, nextKnownRemoteIds };
}

export function pruneFlushedPendingChanges(
  currentPending: PendingChangeMap,
  flushedSnapshot: PendingChangeMap,
): PendingChangeMap {
  const remainingPending = createPendingChangeMap();

  for (const [cardId, currentEntry] of Object.entries(currentPending)) {
    const flushedEntry = getPendingChange(flushedSnapshot, cardId);
    const isExactMatch =
      flushedEntry !== undefined &&
      flushedEntry.action === currentEntry.action &&
      flushedEntry.updatedAt === currentEntry.updatedAt;
    if (!isExactMatch) {
      remainingPending[cardId] = currentEntry;
    }
  }

  return remainingPending;
}

export function createSingleFlightSyncCoordinator(
  options: SingleFlightSyncCoordinatorOptions,
): SingleFlightSyncCoordinator {
  let activeRunId = 0;
  let isSyncInFlight = false;
  let isExecutingPass = false;
  let activeUserId: string | null = null;
  let activeSessionGeneration: number | null = null;
  let pendingInitialMode: SyncMode | null = null;
  let queuedSyncMode: SyncMode | null = null;
  let activeSyncPromise: Promise<void> | null = null;

  function mergeSyncMode(currentMode: SyncMode | null, incomingMode: SyncMode): SyncMode {
    if (currentMode === 'manual' || incomingMode === 'manual') {
      return 'manual';
    }
    return 'auto';
  }

  function reportUnhandledPassError(error: unknown, context: SyncPassContext): void {
    if (!options.onPassUnhandledError) return;
    try {
      options.onPassUnhandledError(error, context);
    } catch {
      // Prevent error-reporting callbacks from causing unhandled rejections.
    }
  }

  function reset(): void {
    activeRunId += 1;
    isSyncInFlight = false;
    isExecutingPass = false;
    activeUserId = null;
    activeSessionGeneration = null;
    pendingInitialMode = null;
    queuedSyncMode = null;
    activeSyncPromise = null;
  }

  function trigger(userId: string, syncMode: SyncMode): Promise<void> {
    const session = options.getCurrentSession();
    if (session.userId !== userId) {
      return Promise.resolve();
    }

    if (
      isSyncInFlight &&
      activeSyncPromise !== null &&
      activeUserId === userId &&
      activeSessionGeneration === session.sessionGeneration
    ) {
      if (isExecutingPass) {
        queuedSyncMode = mergeSyncMode(queuedSyncMode, syncMode);
      } else {
        pendingInitialMode = mergeSyncMode(pendingInitialMode, syncMode);
      }
      return activeSyncPromise;
    }

    const expectedGeneration = session.sessionGeneration;
    activeRunId += 1;
    const currentRunId = activeRunId;
    isSyncInFlight = true;
    isExecutingPass = false;
    activeUserId = userId;
    activeSessionGeneration = expectedGeneration;
    pendingInitialMode = syncMode;
    queuedSyncMode = null;

    // Schedule loop execution on the microtask queue so activeSyncPromise is registered
    // synchronously before executePass can ever run or re-enter trigger().
    const runPromise = Promise.resolve().then(async () => {
      try {
        while (activeRunId === currentRunId) {
          const modeForCurrentPass = pendingInitialMode;
          pendingInitialMode = null;
          if (modeForCurrentPass === null) {
            return;
          }

          if (!options.isSessionActive(userId, expectedGeneration)) {
            return;
          }

          isExecutingPass = true;
          const passContext: SyncPassContext = {
            userId,
            syncMode: modeForCurrentPass,
            sessionGeneration: expectedGeneration,
          };

          let didPassSucceed = false;
          try {
            didPassSucceed = await options.executePass(passContext);
          } catch (passError: unknown) {
            didPassSucceed = false;
            reportUnhandledPassError(passError, passContext);
          } finally {
            if (activeRunId === currentRunId) {
              isExecutingPass = false;
            }
          }

          if (activeRunId !== currentRunId || !options.isSessionActive(userId, expectedGeneration)) {
            return;
          }

          const followUpMode = queuedSyncMode;
          queuedSyncMode = null;
          if (followUpMode !== null && (didPassSucceed || followUpMode === 'manual')) {
            pendingInitialMode = followUpMode;
          }
        }
      } finally {
        if (activeRunId === currentRunId) {
          isSyncInFlight = false;
          isExecutingPass = false;
          activeUserId = null;
          activeSessionGeneration = null;
          pendingInitialMode = null;
          queuedSyncMode = null;
          activeSyncPromise = null;
        }
      }
    });

    activeSyncPromise = runPromise;
    return runPromise;
  }

  function isRunning(): boolean {
    return isSyncInFlight;
  }

  return { trigger, reset, isRunning };
}

export function extractRawErrorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const candidateCode = (error as { code?: unknown }).code;
    if (typeof candidateCode === 'string') {
      return candidateCode.trim();
    }
  }
  return '';
}

function extractErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim();
  }
  if (typeof error === 'string') {
    return error.trim();
  }
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const candidateMessage = (error as { message?: unknown }).message;
    if (typeof candidateMessage === 'string') {
      return candidateMessage.trim();
    }
  }
  return String(error).trim();
}

function isNetworkFetchError(errorDetail: string): boolean {
  const normalizedDetail = errorDetail.toLowerCase();
  return NETWORK_FAILURE_PATTERNS.some((pattern) => normalizedDetail.includes(pattern));
}

export function formatSyncError(error: unknown, isOnline: boolean): SyncErrorDisplay {
  const rawErrorCode = extractRawErrorCode(error);
  const errorDetail = extractErrorDetail(error);

  if (!isOnline || isNetworkFetchError(errorDetail)) {
    return {
      state: 'offline',
      message: OFFLINE_ERROR_MESSAGE,
    };
  }

  const normalizedCode = rawErrorCode.startsWith(FIRESTORE_CODE_PREFIX)
    ? rawErrorCode.slice(FIRESTORE_CODE_PREFIX.length)
    : rawErrorCode;

  if (normalizedCode === FIREBASE_ERROR_PERMISSION_DENIED) {
    return {
      state: 'error',
      message: PERMISSION_DENIED_ERROR_MESSAGE,
    };
  }

  if (normalizedCode === FIREBASE_ERROR_NOT_FOUND) {
    return {
      state: 'error',
      message: NOT_FOUND_ERROR_MESSAGE,
    };
  }

  const displayCode = rawErrorCode || DEFAULT_ERROR_CODE_LABEL;
  const safeDetail = (errorDetail || UNKNOWN_ERROR_DETAIL).slice(0, MAX_ERROR_DETAIL_LENGTH);
  return {
    state: 'error',
    message: `[${displayCode}] ${safeDetail}`,
  };
}

export function shouldClearLocalCardsOnSignIn(
  previousUserId: string | null,
  nextUserId: string,
): boolean {
  const trimmedPreviousId = typeof previousUserId === 'string' ? previousUserId.trim() : '';
  const trimmedNextId = nextUserId.trim();
  return (
    trimmedPreviousId.length > 0 &&
    trimmedNextId.length > 0 &&
    trimmedPreviousId !== trimmedNextId
  );
}

export function formatAuthError(error: unknown, isOnline: boolean): string {
  const rawErrorCode = extractRawErrorCode(error);
  const errorDetail = extractErrorDetail(error);

  if (
    !isOnline ||
    rawErrorCode === AUTH_ERROR_NETWORK_FAILED ||
    isNetworkFetchError(errorDetail)
  ) {
    return AUTH_OFFLINE_ERROR_MESSAGE;
  }

  if (
    rawErrorCode === AUTH_ERROR_POPUP_CLOSED ||
    rawErrorCode === AUTH_ERROR_CANCELLED_POPUP
  ) {
    return AUTH_POPUP_CLOSED_MESSAGE;
  }

  if (rawErrorCode === AUTH_ERROR_UNAUTHORIZED_DOMAIN) {
    return AUTH_UNAUTHORIZED_DOMAIN_MESSAGE;
  }

  if (rawErrorCode === AUTH_ERROR_ACCOUNT_EXISTS) {
    return AUTH_ACCOUNT_EXISTS_MESSAGE;
  }

  const safeDetail = (errorDetail || UNKNOWN_ERROR_DETAIL).slice(0, MAX_ERROR_DETAIL_LENGTH);
  return rawErrorCode ? `[${rawErrorCode}] ${safeDetail}` : safeDetail;
}
