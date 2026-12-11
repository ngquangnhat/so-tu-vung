import assert from 'node:assert/strict';
import {
  FALLBACK_REMOTE_TIMESTAMP,
  FIRESTORE_BATCH_LIMIT,
  SYNC_TIMEOUT_ERROR_CODE,
  areCardsEqual,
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
} from './syncReconcile.ts';

console.log('--- RUNNING SYNC RECONCILE UNIT TESTS ---');

const DEFAULT_CREATED_AT = '2026-12-01T08:00:00.000Z';
const DEFAULT_DUE_AT = '2026-12-10T08:00:00.000Z';
const LARGE_DATASET_COUNT = 850;
const EXPECTED_FIRST_CHUNK_SIZE = 400;
const EXPECTED_SECOND_CHUNK_SIZE = 400;
const EXPECTED_THIRD_CHUNK_SIZE = 50;
const PROTO_CARD_ID = '__proto__';
const USER_PRIMARY_ID = 'user-primary';
const USER_SECONDARY_ID = 'user-secondary';
const MACROTASK_FLUSH_DELAY_MS = 0;
const OVERSIZED_JARGON_REPEAT_COUNT = 20;
const NUMERIC_ERROR_CODE = 500;
const HTTP_BAD_GATEWAY_CODE = 502;

const EXPECTED_SYNC_OFFLINE_MESSAGE =
  'Bạn đang ngoại tuyến. Mọi thay đổi vẫn được lưu trên máy và sẽ tự đồng bộ khi có mạng.';
const EXPECTED_SYNC_TIMEOUT_MESSAGE =
  'Kết nối hơi chậm nên chưa đồng bộ được. Bạn thử lại sau ít giây nhé.';
const EXPECTED_SYNC_PERMISSION_MESSAGE =
  'Phiên đăng nhập có thể đã hết hạn. Bạn thử đăng xuất rồi đăng nhập lại nhé.';
const EXPECTED_SYNC_GENERIC_MESSAGE =
  'Tạm thời chưa đồng bộ được. Dữ liệu trên máy vẫn an toàn, bạn thử lại sau ít giây nhé.';
const EXPECTED_AUTH_OFFLINE_MESSAGE =
  'Chưa có kết nối mạng. Bạn hãy bật Wi-Fi hoặc 4G để đăng nhập nhé.';
const EXPECTED_AUTH_POPUP_CLOSED_MESSAGE =
  'Bạn vừa đóng cửa sổ đăng nhập Google. Bấm lại khi sẵn sàng nhé.';
const EXPECTED_AUTH_ACCOUNT_EXISTS_MESSAGE =
  'Email này đã được dùng với cách đăng nhập khác. Bạn thử chọn tài khoản Google khác nhé.';
const EXPECTED_AUTH_GENERIC_MESSAGE =
  'Chưa thể đăng nhập lúc này. Bạn vui lòng thử lại sau ít giây nhé.';

const FORBIDDEN_TECHNICAL_PATTERNS = [
  /firebase/i,
  /firestore/i,
  /console/i,
  /rules/i,
  /indexeddb/i,
  /gemini/i,
  /api\s*key/i,
  /cookie/i,
  /VITE_/,
  /ERR_/i,
  /authorized/i,
  /permission-denied/i,
  /not-found/i,
  /sync-timeout/i,
  /unavailable/i,
  /auth\//i,
  /\[/,
  /\]/,
  /502/,
  /503/,
];

function createHostileErrorFixtures() {
  const corruptedMessageError = new Error('original error message');
  Object.defineProperty(corruptedMessageError, 'message', {
    value: null,
    configurable: true,
  });

  const throwingCodeGetterObject = Object.create(null);
  Object.defineProperty(throwingCodeGetterObject, 'code', {
    get() {
      throw new Error('hostile code getter explosion');
    },
    enumerable: true,
  });

  const throwingMessageGetterObject = Object.create(null);
  Object.defineProperty(throwingMessageGetterObject, 'message', {
    get() {
      throw new Error('hostile message getter explosion');
    },
    enumerable: true,
  });

  const hostileProxy = new Proxy(
    {},
    {
      has() {
        throw new Error('hostile proxy has trap explosion');
      },
      get() {
        throw new Error('hostile proxy get trap explosion');
      },
      getPrototypeOf() {
        throw new Error('hostile proxy getPrototypeOf trap explosion');
      },
    },
  );

  const numericCodeObject = { code: NUMERIC_ERROR_CODE, message: 'numeric code payload' };
  const objectCodeObject = { code: { nested: 'permission-denied' }, message: 'object code payload' };
  const nullPrototypeNetworkError = Object.assign(Object.create(null), {
    message: 'Failed to fetch',
  });
  const throwingCodeWithNetworkMessage = Object.create(null);
  Object.defineProperty(throwingCodeWithNetworkMessage, 'code', {
    get() {
      throw new Error('hostile code getter with network message');
    },
    enumerable: true,
  });
  throwingCodeWithNetworkMessage.message = 'Failed to fetch';

  return {
    hostileGenericThrows: [
      corruptedMessageError,
      throwingCodeGetterObject,
      throwingMessageGetterObject,
      hostileProxy,
      numericCodeObject,
      objectCodeObject,
    ],
    nullPrototypeNetworkError,
    throwingCodeWithNetworkMessage,
  };
}

function assertNoTechnicalJargonLeaked(message) {
  assert.equal(typeof message, 'string');
  assert.equal(message.length > 0, true);
  for (const forbiddenPattern of FORBIDDEN_TECHNICAL_PATTERNS) {
    assert.doesNotMatch(message, forbiddenPattern);
  }
}

function createCard(overrides = {}) {
  return {
    id: 'card-default',
    term: 'resilient',
    cat: 'Từ đơn',
    pos: 'adj',
    vi: 'kiên cường',
    ipa: '/rɪˈzɪliənt/',
    en: 'able to recover quickly',
    ex: 'She is remarkably resilient.',
    cloze: 'She is remarkably ___.',
    ans: 'resilient',
    synonyms: 'tough',
    antonyms: 'fragile',
    fam: 'resilience',
    topic: 'Chung',
    box: 2,
    due: DEFAULT_DUE_AT,
    reviewCount: 3,
    createdAt: DEFAULT_CREATED_AT,
    ...overrides,
  };
}

function createDeferred() {
  let resolvePromise = () => undefined;
  let rejectPromise = () => undefined;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

// Dimension 1: Empty local & empty remote -> no-op plan
{
  const plan = computeSyncPlan({
    localCards: [],
    remoteCards: [],
    pendingChanges: createPendingChangeMap(),
    knownRemoteIds: [],
  });

  assert.deepEqual(plan.localPuts, []);
  assert.deepEqual(plan.localDeletes, []);
  assert.deepEqual(plan.remoteUpserts, []);
  assert.deepEqual(plan.nextKnownRemoteIds, []);
  console.log('✓ Test 1: Empty local & empty remote produces no-op plan');
}

// Dimension 2: First sign-in with local-only cards, existing remote cards & same-ID overlap
{
  const localOnlyFirst = createCard({ id: 'local-1', term: 'anchor' });
  const localOnlySecond = createCard({ id: 'local-2', term: 'bridge' });
  const localOverlapCard = createCard({ id: 'card-overlap', vi: 'bản trên máy', box: 1 });
  const remoteOverlapCard = createCard({ id: 'card-overlap', vi: 'bản trên đám mây', box: 4 });
  const remoteExistingFirst = createCard({ id: 'remote-1', term: 'compass' });
  const remoteExistingSecond = createCard({ id: 'remote-2', term: 'harbor' });

  const plan = computeSyncPlan({
    localCards: [localOnlyFirst, localOnlySecond, localOverlapCard],
    remoteCards: [remoteExistingFirst, remoteExistingSecond, remoteOverlapCard],
    pendingChanges: createPendingChangeMap(),
    knownRemoteIds: [],
  });

  assert.deepEqual(
    plan.localPuts.map((card) => card.id),
    ['remote-1', 'remote-2', 'card-overlap'],
  );
  assert.equal(
    plan.localPuts.find((card) => card.id === 'card-overlap')?.vi,
    'bản trên đám mây',
  );
  assert.deepEqual(plan.localDeletes, []);
  assert.deepEqual(
    plan.remoteUpserts.map((card) => card.id),
    ['local-1', 'local-2'],
  );
  assert.deepEqual(plan.nextKnownRemoteIds, [
    'card-overlap',
    'local-1',
    'local-2',
    'remote-1',
    'remote-2',
  ]);
  console.log('✓ Test 2: First sign-in merges remote, resolves same-ID overlap & uploads local-only');
}

// Dimension 3: Remote deletion propagation via knownRemoteIds vs brand-new local card
{
  const stillSyncedCard = createCard({ id: 'card-still-synced', term: 'steady' });
  const remotelyDeletedCard = createCard({ id: 'card-deleted-remotely', term: 'obsolete' });
  const brandNewLocalCard = createCard({ id: 'card-brand-new', term: 'fresh' });

  const plan = computeSyncPlan({
    localCards: [stillSyncedCard, remotelyDeletedCard, brandNewLocalCard],
    remoteCards: [stillSyncedCard],
    pendingChanges: createPendingChangeMap(),
    knownRemoteIds: ['card-still-synced', 'card-deleted-remotely'],
  });

  assert.deepEqual(plan.localPuts, []);
  assert.deepEqual(plan.localDeletes, ['card-deleted-remotely']);
  assert.deepEqual(
    plan.remoteUpserts.map((card) => card.id),
    ['card-brand-new'],
  );
  assert.deepEqual(plan.nextKnownRemoteIds, ['card-brand-new', 'card-still-synced']);
  console.log('✓ Test 3: Remote deletion propagates via knownRemoteIds while brand-new local card uploads');
}

// Dimension 4: Pending offline edits, pending deletes, JSON re-import, mid-flight prune & __proto__ safety
{
  const localEditedVersion = createCard({ id: 'card-edited', vi: 'bản sửa offline mới hơn', box: 4 });
  const remoteOlderVersion = createCard({ id: 'card-edited', vi: 'bản cũ trên cloud', box: 1 });
  const remotePendingDeleteCard = createCard({ id: 'card-delete-me', term: 'remove' });
  const reimportedKnownCard = createCard({ id: 'card-reimported', term: 'restored' });
  const alreadyDeletedLocalCard = createCard({ id: 'card-local-pending-del', term: 'ghost' });
  const remoteProtoCard = createCard({ id: PROTO_CARD_ID, vi: 'remote proto version' });
  const localProtoCard = createCard({ id: PROTO_CARD_ID, vi: 'local pending proto version' });

  const pendingChanges = createPendingChangeMap();
  pendingChanges['card-edited'] = { action: 'upsert', updatedAt: 1000 };
  pendingChanges['card-delete-me'] = { action: 'delete', updatedAt: 1005 };
  pendingChanges['card-reimported'] = { action: 'upsert', updatedAt: 1010 };
  pendingChanges['card-local-pending-del'] = { action: 'delete', updatedAt: 1015 };
  pendingChanges[PROTO_CARD_ID] = { action: 'upsert', updatedAt: 1020 };

  assert.equal(Object.getPrototypeOf(pendingChanges), null);
  assert.equal(hasOwnEntry(pendingChanges, PROTO_CARD_ID), true);
  assert.equal(hasOwnEntry(Object.prototype, 'action'), false);

  const plan = computeSyncPlan({
    localCards: [localEditedVersion, reimportedKnownCard, alreadyDeletedLocalCard, localProtoCard],
    remoteCards: [remoteOlderVersion, remotePendingDeleteCard, remoteProtoCard],
    pendingChanges,
    knownRemoteIds: ['card-edited', 'card-delete-me', 'card-reimported', PROTO_CARD_ID],
  });

  // Pending edit (including __proto__) is NOT overwritten, pending delete is NOT resurrected
  assert.deepEqual(plan.localPuts, []);
  assert.deepEqual(plan.localDeletes, []);
  assert.deepEqual(
    plan.remoteUpserts.map((card) => card.id),
    ['card-reimported'],
  );
  assert.deepEqual(plan.nextKnownRemoteIds, [PROTO_CARD_ID, 'card-edited', 'card-reimported']);

  // Verify pruneFlushedPendingChanges handles mid-flight edits & __proto__ own-key safely
  const flushedSnapshot = createPendingChangeMap();
  flushedSnapshot['card-exact-match'] = { action: 'upsert', updatedAt: 2000 };
  flushedSnapshot['card-edited-midflight'] = { action: 'upsert', updatedAt: 2000 };
  flushedSnapshot['card-action-changed'] = { action: 'upsert', updatedAt: 2000 };
  flushedSnapshot[PROTO_CARD_ID] = { action: 'upsert', updatedAt: 2000 };

  const currentPendingAfterFlush = createPendingChangeMap();
  currentPendingAfterFlush['card-exact-match'] = { action: 'upsert', updatedAt: 2000 };
  currentPendingAfterFlush['card-edited-midflight'] = { action: 'upsert', updatedAt: 2050 };
  currentPendingAfterFlush['card-action-changed'] = { action: 'delete', updatedAt: 2000 };
  currentPendingAfterFlush['card-added-midflight'] = { action: 'upsert', updatedAt: 2100 };
  currentPendingAfterFlush[PROTO_CARD_ID] = { action: 'upsert', updatedAt: 2075 };

  const remainingPending = pruneFlushedPendingChanges(currentPendingAfterFlush, flushedSnapshot);

  assert.equal(Object.getPrototypeOf(remainingPending), null);
  assert.equal(hasOwnEntry(remainingPending, 'card-exact-match'), false);
  assert.deepEqual(remainingPending['card-edited-midflight'], { action: 'upsert', updatedAt: 2050 });
  assert.deepEqual(remainingPending['card-action-changed'], { action: 'delete', updatedAt: 2000 });
  assert.deepEqual(remainingPending['card-added-midflight'], { action: 'upsert', updatedAt: 2100 });
  assert.deepEqual(remainingPending[PROTO_CARD_ID], { action: 'upsert', updatedAt: 2075 });
  assert.equal(hasOwnEntry(Object.prototype, 'updatedAt'), false);

  // Exact match on __proto__ is cleanly pruned without mutating prototype
  const exactProtoSnapshot = createPendingChangeMap();
  exactProtoSnapshot[PROTO_CARD_ID] = { action: 'upsert', updatedAt: 2075 };
  const afterExactProtoPrune = pruneFlushedPendingChanges(remainingPending, exactProtoSnapshot);
  assert.equal(hasOwnEntry(afterExactProtoPrune, PROTO_CARD_ID), false);
  assert.equal(hasOwnEntry(currentPendingAfterFlush, 'card-exact-match'), true);
  console.log('✓ Test 4: Pending offline mutations, mid-flight prune & __proto__ safety verified');
}

// Dimension 5: Card equality, zero redundant writes, prototype keys & sanitizeRemoteCardRecord
{
  const localWithUndefinedOptional = createCard({
    id: 'card-equal',
    pos: undefined,
    ipa: undefined,
    synonyms: undefined,
  });
  const remoteWithEmptyOptional = createCard({
    id: 'card-equal',
    pos: '',
    ipa: '',
    synonyms: '',
  });
  const remoteModified = createCard({
    id: 'card-modified',
    box: 5,
    reviewCount: 9,
  });
  const localBeforeRemoteUpdate = createCard({
    id: 'card-modified',
    box: 2,
    reviewCount: 3,
  });
  const prototypeKeyCard = createCard({ id: 'constructor', term: 'constructor' });

  assert.equal(areCardsEqual(localWithUndefinedOptional, remoteWithEmptyOptional), true);
  assert.equal(areCardsEqual(localBeforeRemoteUpdate, remoteModified), false);

  const plan = computeSyncPlan({
    localCards: [localWithUndefinedOptional, localBeforeRemoteUpdate],
    remoteCards: [remoteWithEmptyOptional, remoteModified, prototypeKeyCard],
    pendingChanges: createPendingChangeMap(),
    knownRemoteIds: ['card-equal', 'card-modified'],
  });

  assert.deepEqual(
    plan.localPuts.map((card) => card.id),
    ['card-modified', 'constructor'],
  );

  // sanitizeRemoteCardRecord malformed inputs
  assert.equal(sanitizeRemoteCardRecord(null, 'doc-1'), null);
  assert.equal(sanitizeRemoteCardRecord(undefined, 'doc-1'), null);
  assert.equal(sanitizeRemoteCardRecord('not-an-object', 'doc-1'), null);
  assert.equal(sanitizeRemoteCardRecord([], 'doc-1'), null);
  assert.equal(sanitizeRemoteCardRecord({ term: 'apple', vi: 'táo' }, ''), null);
  assert.equal(sanitizeRemoteCardRecord({ id: '   ', term: 'apple', vi: 'táo' }, '   '), null);
  assert.equal(sanitizeRemoteCardRecord({ id: 'doc-1', term: '   ', vi: 'táo' }, 'doc-1'), null);
  assert.equal(sanitizeRemoteCardRecord({ id: 'doc-1', term: 'apple', vi: '' }, 'doc-1'), null);

  // sanitizeRemoteCardRecord malformed numeric/category/date fields & legacy 'n'
  const sanitizedMalformedNumbers = sanitizeRemoteCardRecord(
    {
      term: '  resilient  ',
      vi: '  kiên cường  ',
      cat: 'Invalid Category',
      box: Number.NaN,
      reviewCount: Number.POSITIVE_INFINITY,
      n: 7,
      due: 12345,
      createdAt: null,
    },
    'doc-legacy',
  );
  assert.notEqual(sanitizedMalformedNumbers, null);
  assert.equal(sanitizedMalformedNumbers?.id, 'doc-legacy');
  assert.equal(sanitizedMalformedNumbers?.term, 'resilient');
  assert.equal(sanitizedMalformedNumbers?.vi, 'kiên cường');
  assert.equal(sanitizedMalformedNumbers?.cat, 'Từ đơn');
  assert.equal(sanitizedMalformedNumbers?.box, 0);
  assert.equal(sanitizedMalformedNumbers?.reviewCount, 7);
  assert.equal(sanitizedMalformedNumbers?.topic, 'Chung');
  assert.equal(sanitizedMalformedNumbers?.due, FALLBACK_REMOTE_TIMESTAMP);
  assert.equal(sanitizedMalformedNumbers?.createdAt, FALLBACK_REMOTE_TIMESTAMP);

  // Out-of-range, negative, fractional box & negative reviewCount / legacy n -> default 0
  const sanitizedOutOfBounds = sanitizeRemoteCardRecord(
    {
      id: 'doc-bounds',
      term: 'grit',
      vi: 'bản lĩnh',
      cat: 'Thành ngữ',
      box: 6,
      reviewCount: -4,
      n: -2,
    },
    'doc-bounds',
  );
  assert.equal(sanitizedOutOfBounds?.cat, 'Thành ngữ');
  assert.equal(sanitizedOutOfBounds?.box, 0);
  assert.equal(sanitizedOutOfBounds?.reviewCount, 0);

  const sanitizedFractionalBox = sanitizeRemoteCardRecord(
    {
      id: 'doc-frac',
      term: 'clarity',
      vi: 'rõ ràng',
      box: 2.5,
      reviewCount: 1.5,
    },
    'doc-frac',
  );
  assert.equal(sanitizedFractionalBox?.box, 0);
  assert.equal(sanitizedFractionalBox?.reviewCount, 0);

  const sanitizedNegativeBox = sanitizeRemoteCardRecord(
    {
      id: 'doc-neg',
      term: 'focus',
      vi: 'tập trung',
      box: -1,
      reviewCount: 4,
    },
    'doc-neg',
  );
  assert.equal(sanitizedNegativeBox?.box, 0);
  assert.equal(sanitizedNegativeBox?.reviewCount, 4);

  // Deterministic fallback timestamps produce zero redundant localPuts across repeated pulls
  const firstPullSanitized = sanitizeRemoteCardRecord(
    { id: 'doc-no-dates', term: 'steady', vi: 'ổn định', box: 3, reviewCount: 5 },
    'doc-no-dates',
  );
  const secondPullSanitized = sanitizeRemoteCardRecord(
    { id: 'doc-no-dates', term: 'steady', vi: 'ổn định', box: 3, reviewCount: 5 },
    'doc-no-dates',
  );
  assert.notEqual(firstPullSanitized, null);
  assert.notEqual(secondPullSanitized, null);
  assert.equal(areCardsEqual(firstPullSanitized, secondPullSanitized), true);

  console.log('✓ Test 5: Card equality, prototype keys & deterministic sanitizeRemoteCardRecord verified');
}

// Dimension 6: Large dataset chunking (> 400), invalid chunkSize guards & friendly formatSyncError
{
  assert.equal(FIRESTORE_BATCH_LIMIT, 400);

  const largeCardList = Array.from({ length: LARGE_DATASET_COUNT }, (_unused, itemIndex) =>
    createCard({ id: `card-${itemIndex}`, term: `word-${itemIndex}` }),
  );
  const chunks = chunkItems(largeCardList);

  assert.deepEqual(
    chunks.map((chunk) => chunk.length),
    [EXPECTED_FIRST_CHUNK_SIZE, EXPECTED_SECOND_CHUNK_SIZE, EXPECTED_THIRD_CHUNK_SIZE],
  );
  assert.equal(chunks[0][0].id, 'card-0');
  assert.equal(
    chunks[chunks.length - 1][EXPECTED_THIRD_CHUNK_SIZE - 1].id,
    `card-${LARGE_DATASET_COUNT - 1}`,
  );

  // Empty & boundary chunkSize <= 0 / NaN guards (must never loop infinitely or throw)
  assert.deepEqual(chunkItems([]), []);
  assert.deepEqual(chunkItems(['alpha', 'beta', 'gamma'], 0), [['alpha', 'beta', 'gamma']]);
  assert.deepEqual(chunkItems(['alpha', 'beta', 'gamma'], -5), [['alpha', 'beta', 'gamma']]);
  assert.deepEqual(chunkItems(['alpha', 'beta', 'gamma'], Number.NaN), [['alpha', 'beta', 'gamma']]);
  assert.deepEqual(chunkItems(['alpha', 'beta', 'gamma'], 0.4), [['alpha', 'beta', 'gamma']]);
  assert.deepEqual(chunkItems(['alpha', 'beta', 'gamma'], 2), [['alpha', 'beta'], ['gamma']]);

  // extractRawErrorCode (including hostile getters, throwing Proxy & non-string codes)
  const {
    hostileGenericThrows,
    nullPrototypeNetworkError,
    throwingCodeWithNetworkMessage,
  } = createHostileErrorFixtures();
  assert.equal(extractRawErrorCode({ code: '  auth/popup-blocked  ' }), 'auth/popup-blocked');
  assert.equal(extractRawErrorCode(null), '');
  assert.equal(extractRawErrorCode('plain-string'), '');
  assert.equal(extractRawErrorCode(nullPrototypeNetworkError), '');
  assert.equal(extractRawErrorCode(throwingCodeWithNetworkMessage), '');
  for (const hostileError of hostileGenericThrows) {
    assert.equal(extractRawErrorCode(hostileError), '');
  }

  // formatSyncError: offline
  const offlineResult = formatSyncError(new Error('Firestore offline stack trace'), false);
  assert.equal(offlineResult.state, 'offline');
  assert.equal(offlineResult.message, EXPECTED_SYNC_OFFLINE_MESSAGE);
  assertNoTechnicalJargonLeaked(offlineResult.message);

  // formatSyncError: fetch network errors while navigator.onLine is still true
  const failedFetchResult = formatSyncError(new TypeError('Failed to fetch'), true);
  assert.equal(failedFetchResult.state, 'offline');
  assert.equal(failedFetchResult.message, EXPECTED_SYNC_OFFLINE_MESSAGE);
  assertNoTechnicalJargonLeaked(failedFetchResult.message);

  const firefoxNetworkResult = formatSyncError(
    new TypeError('NetworkError when attempting to fetch resource.'),
    true,
  );
  assert.equal(firefoxNetworkResult.state, 'offline');
  assert.equal(firefoxNetworkResult.message, EXPECTED_SYNC_OFFLINE_MESSAGE);
  assertNoTechnicalJargonLeaked(firefoxNetworkResult.message);

  const safariLoadFailedResult = formatSyncError(new TypeError('Load failed'), true);
  assert.equal(safariLoadFailedResult.state, 'offline');
  assert.equal(safariLoadFailedResult.message, EXPECTED_SYNC_OFFLINE_MESSAGE);
  assertNoTechnicalJargonLeaked(safariLoadFailedResult.message);

  const chromiumDisconnectedResult = formatSyncError(
    new TypeError('net::ERR_INTERNET_DISCONNECTED'),
    true,
  );
  assert.equal(chromiumDisconnectedResult.state, 'offline');
  assert.equal(chromiumDisconnectedResult.message, EXPECTED_SYNC_OFFLINE_MESSAGE);
  assertNoTechnicalJargonLeaked(chromiumDisconnectedResult.message);

  // formatSyncError: null-prototype object carrying real network message still detects offline
  const nullPrototypeOfflineResult = formatSyncError(nullPrototypeNetworkError, true);
  assert.equal(nullPrototypeOfflineResult.state, 'offline');
  assert.equal(nullPrototypeOfflineResult.message, EXPECTED_SYNC_OFFLINE_MESSAGE);
  assertNoTechnicalJargonLeaked(nullPrototypeOfflineResult.message);

  // formatSyncError: throwing .code getter does not block extracting network message
  const throwingCodeNetworkResult = formatSyncError(throwingCodeWithNetworkMessage, true);
  assert.equal(throwingCodeNetworkResult.state, 'offline');
  assert.equal(throwingCodeNetworkResult.message, EXPECTED_SYNC_OFFLINE_MESSAGE);
  assertNoTechnicalJargonLeaked(throwingCodeNetworkResult.message);

  // formatSyncError: timeout (both bare and firestore-prefixed)
  const timeoutResult = formatSyncError(
    Object.assign(new Error('Request timed out contacting Firestore'), {
      code: SYNC_TIMEOUT_ERROR_CODE,
    }),
    true,
  );
  assert.equal(timeoutResult.state, 'error');
  assert.equal(timeoutResult.message, EXPECTED_SYNC_TIMEOUT_MESSAGE);
  assertNoTechnicalJargonLeaked(timeoutResult.message);

  const prefixedTimeoutResult = formatSyncError(
    { code: `firestore/${SYNC_TIMEOUT_ERROR_CODE}`, message: 'Timed out' },
    true,
  );
  assert.equal(prefixedTimeoutResult.state, 'error');
  assert.equal(prefixedTimeoutResult.message, EXPECTED_SYNC_TIMEOUT_MESSAGE);
  assertNoTechnicalJargonLeaked(prefixedTimeoutResult.message);

  // formatSyncError: permission-denied (both bare and prefixed)
  const permissionResult = formatSyncError(
    Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' }),
    true,
  );
  assert.equal(permissionResult.state, 'error');
  assert.equal(permissionResult.message, EXPECTED_SYNC_PERMISSION_MESSAGE);
  assertNoTechnicalJargonLeaked(permissionResult.message);

  const prefixedPermissionResult = formatSyncError(
    { code: 'firestore/permission-denied', message: 'Denied' },
    true,
  );
  assert.equal(prefixedPermissionResult.state, 'error');
  assert.equal(prefixedPermissionResult.message, EXPECTED_SYNC_PERMISSION_MESSAGE);
  assertNoTechnicalJargonLeaked(prefixedPermissionResult.message);

  // formatSyncError: not-found, unavailable, unknown & hostile non-Error throws -> friendly generic copy
  const genericSyncErrorCases = [
    { code: 'not-found', message: 'Database "(default)" not found. Check VITE_FIREBASE_DATABASE_ID.' },
    { code: 'unavailable', message: 'Backend temporarily unreachable via corporate proxy' },
    new Error('Firebase Console [permission-denied] IndexedDB Gemini API key cookie'),
    'Unexpected HTTP 502 from edge',
    HTTP_BAD_GATEWAY_CODE,
    null,
    undefined,
    {},
    Object.create(null),
    ...hostileGenericThrows,
  ];

  for (const errorCase of genericSyncErrorCases) {
    const syncErrorResult = formatSyncError(errorCase, true);
    assert.equal(syncErrorResult.state, 'error');
    assert.equal(syncErrorResult.message, EXPECTED_SYNC_GENERIC_MESSAGE);
    assertNoTechnicalJargonLeaked(syncErrorResult.message);
  }

  console.log('✓ Test 6: Large dataset chunking, chunkSize guards & friendly formatSyncError verified');
}

// Dimension 7: Single-flight sync coordinator concurrency, re-entrancy, mode upgrades & failure isolation
async function runCoordinatorTests() {
  // 7a: Rapid duplicate 'auto' coalescing (pre-start AND in-flight)
  {
    const executedModes = [];
    const firstPassGate = createDeferred();
    let activeUserId = USER_PRIMARY_ID;
    let activeGeneration = 1;

    const coordinator = createSingleFlightSyncCoordinator({
      getCurrentSession: () => ({ userId: activeUserId, sessionGeneration: activeGeneration }),
      isSessionActive: (userId, generation) =>
        activeUserId === userId && activeGeneration === generation,
      executePass: async ({ syncMode }) => {
        executedModes.push(syncMode);
        if (executedModes.length === 1) {
          await firstPassGate.promise;
        }
        return true;
      },
    });

    const firstTriggerPromise = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    const preStartDuplicatePromise = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    assert.equal(firstTriggerPromise, preStartDuplicatePromise);
    assert.equal(coordinator.isRunning(), true);

    // Wait a microtask so Pass 1 enters executePass
    await Promise.resolve();
    assert.deepEqual(executedModes, ['auto']);

    // Multiple in-flight 'auto' triggers coalesce into ONE follow-up pass
    const inFlightTriggerOne = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    const inFlightTriggerTwo = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    assert.equal(inFlightTriggerOne, firstTriggerPromise);
    assert.equal(inFlightTriggerTwo, firstTriggerPromise);

    firstPassGate.resolve();
    await firstTriggerPromise;

    assert.deepEqual(executedModes, ['auto', 'auto']);
    assert.equal(coordinator.isRunning(), false);
  }

  // 7b: Synchronous re-entrant trigger inside active pass startup (before first await)
  {
    const executedModes = [];
    let activeOverlapCount = 0;
    let maxObservedOverlap = 0;
    let reentrantPromise = null;

    const coordinator = createSingleFlightSyncCoordinator({
      getCurrentSession: () => ({ userId: USER_PRIMARY_ID, sessionGeneration: 1 }),
      isSessionActive: (userId, generation) => userId === USER_PRIMARY_ID && generation === 1,
      executePass: async ({ syncMode }) => {
        activeOverlapCount += 1;
        maxObservedOverlap = Math.max(maxObservedOverlap, activeOverlapCount);
        executedModes.push(syncMode);
        if (executedModes.length === 1) {
          // Synchronous re-entrant call before any await
          reentrantPromise = coordinator.trigger(USER_PRIMARY_ID, 'manual');
        }
        await Promise.resolve();
        activeOverlapCount -= 1;
        return true;
      },
    });

    const initialPromise = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    await initialPromise;

    assert.equal(reentrantPromise, initialPromise);
    assert.equal(maxObservedOverlap, 1);
    assert.deepEqual(executedModes, ['auto', 'manual']);
    assert.equal(coordinator.isRunning(), false);
  }

  // 7c: 'auto' + 'manual' upgrades queued pass to 'manual', and 'manual' + 'auto' preserves 'manual'
  {
    const executedModes = [];
    const passOneGate = createDeferred();
    const passTwoGate = createDeferred();

    const coordinator = createSingleFlightSyncCoordinator({
      getCurrentSession: () => ({ userId: USER_PRIMARY_ID, sessionGeneration: 1 }),
      isSessionActive: (userId, generation) => userId === USER_PRIMARY_ID && generation === 1,
      executePass: async ({ syncMode }) => {
        executedModes.push(syncMode);
        if (executedModes.length === 1) await passOneGate.promise;
        if (executedModes.length === 2) await passTwoGate.promise;
        return true;
      },
    });

    const runPromise = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    await Promise.resolve();

    // Queue 'auto' then upgrade to 'manual'
    coordinator.trigger(USER_PRIMARY_ID, 'auto');
    coordinator.trigger(USER_PRIMARY_ID, 'manual');
    passOneGate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // During Pass 2 ('manual'), queue 'manual' then 'auto' -> must preserve 'manual'
    coordinator.trigger(USER_PRIMARY_ID, 'manual');
    coordinator.trigger(USER_PRIMARY_ID, 'auto');
    passTwoGate.resolve();
    await runPromise;

    assert.deepEqual(executedModes, ['auto', 'manual', 'manual']);
  }

  // 7d: Failure stops queued 'auto' retry loop while honoring explicit queued 'manual'
  {
    const autoFailureModes = [];
    const autoFailGate = createDeferred();
    const autoFailCoordinator = createSingleFlightSyncCoordinator({
      getCurrentSession: () => ({ userId: USER_PRIMARY_ID, sessionGeneration: 1 }),
      isSessionActive: (userId, generation) => userId === USER_PRIMARY_ID && generation === 1,
      executePass: async ({ syncMode }) => {
        autoFailureModes.push(syncMode);
        await autoFailGate.promise;
        return false;
      },
    });

    const autoFailRun = autoFailCoordinator.trigger(USER_PRIMARY_ID, 'auto');
    await Promise.resolve();
    autoFailCoordinator.trigger(USER_PRIMARY_ID, 'auto');
    autoFailGate.resolve();
    await autoFailRun;
    assert.deepEqual(autoFailureModes, ['auto']);

    const manualAfterFailModes = [];
    const manualAfterFailGate = createDeferred();
    const manualHonorCoordinator = createSingleFlightSyncCoordinator({
      getCurrentSession: () => ({ userId: USER_PRIMARY_ID, sessionGeneration: 1 }),
      isSessionActive: (userId, generation) => userId === USER_PRIMARY_ID && generation === 1,
      executePass: async ({ syncMode }) => {
        manualAfterFailModes.push(syncMode);
        if (manualAfterFailModes.length === 1) {
          await manualAfterFailGate.promise;
          return false;
        }
        return true;
      },
    });

    const manualHonorRun = manualHonorCoordinator.trigger(USER_PRIMARY_ID, 'auto');
    await Promise.resolve();
    manualHonorCoordinator.trigger(USER_PRIMARY_ID, 'manual');
    manualAfterFailGate.resolve();
    await manualHonorRun;
    assert.deepEqual(manualAfterFailModes, ['auto', 'manual']);
  }

  // 7e: Unhandled sync/async exceptions inside executePass & error callback never leak unhandled rejections
  {
    let unhandledRejectionCount = 0;
    const handleUnhandledRejection = () => {
      unhandledRejectionCount += 1;
    };
    process.on('unhandledRejection', handleUnhandledRejection);

    try {
      const reportedErrors = [];
      let shouldThrowSynchronously = true;

      const coordinator = createSingleFlightSyncCoordinator({
        getCurrentSession: () => ({ userId: USER_PRIMARY_ID, sessionGeneration: 1 }),
        isSessionActive: (userId, generation) => userId === USER_PRIMARY_ID && generation === 1,
        executePass: () => {
          if (shouldThrowSynchronously) {
            throw new Error('sync setup explosion');
          }
          return Promise.reject(new Error('async pass explosion'));
        },
        onPassUnhandledError: (error) => {
          reportedErrors.push(error instanceof Error ? error.message : String(error));
          throw new Error('listener explosion must be isolated');
        },
      });

      await coordinator.trigger(USER_PRIMARY_ID, 'auto');
      assert.equal(coordinator.isRunning(), false);

      shouldThrowSynchronously = false;
      await coordinator.trigger(USER_PRIMARY_ID, 'manual');
      assert.equal(coordinator.isRunning(), false);

      await new Promise((resolve) => setTimeout(resolve, MACROTASK_FLUSH_DELAY_MS));
      assert.deepEqual(reportedErrors, ['sync setup explosion', 'async pass explosion']);
      assert.equal(unhandledRejectionCount, 0);
    } finally {
      process.off('unhandledRejection', handleUnhandledRejection);
    }
  }

  // 7f: Stale generation cancellation & account switch isolation
  {
    const executedPasses = [];
    const userPrimaryGate = createDeferred();
    let activeUserId = USER_PRIMARY_ID;
    let activeGeneration = 1;

    const coordinator = createSingleFlightSyncCoordinator({
      getCurrentSession: () => ({ userId: activeUserId, sessionGeneration: activeGeneration }),
      isSessionActive: (userId, generation) =>
        activeUserId === userId && activeGeneration === generation,
      executePass: async ({ userId, syncMode, sessionGeneration }) => {
        executedPasses.push(`${userId}:${syncMode}:gen${sessionGeneration}`);
        if (userId === USER_PRIMARY_ID) {
          await userPrimaryGate.promise;
        }
        return true;
      },
    });

    const staleUserPromise = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    await Promise.resolve();
    coordinator.trigger(USER_PRIMARY_ID, 'manual');

    // Switch account mid-flight
    activeGeneration += 1;
    activeUserId = USER_SECONDARY_ID;
    coordinator.reset();

    const freshUserPromise = coordinator.trigger(USER_SECONDARY_ID, 'auto');
    await freshUserPromise;

    // Resolve stale user's delayed pass -> must not run queued manual pass or break state
    userPrimaryGate.resolve();
    await staleUserPromise;

    assert.deepEqual(executedPasses, ['user-primary:auto:gen1', 'user-secondary:auto:gen2']);
    assert.equal(coordinator.isRunning(), false);
  }

  // 7g: Superseding stale user/generation run WITHOUT calling reset()
  {
    const executedPasses = [];
    const staleUserGate = createDeferred();
    const freshUserGate = createDeferred();
    const nextGenerationGate = createDeferred();
    let activeUserId = USER_PRIMARY_ID;
    let activeGeneration = 1;

    const coordinator = createSingleFlightSyncCoordinator({
      getCurrentSession: () => ({ userId: activeUserId, sessionGeneration: activeGeneration }),
      isSessionActive: (userId, generation) =>
        activeUserId === userId && activeGeneration === generation,
      executePass: async ({ userId, syncMode, sessionGeneration }) => {
        const label = `${userId}:${syncMode}:gen${sessionGeneration}`;
        executedPasses.push(label);
        if (label === 'user-primary:auto:gen1') {
          await staleUserGate.promise;
        } else if (label === 'user-secondary:auto:gen2') {
          await freshUserGate.promise;
        } else if (label === 'user-secondary:auto:gen3') {
          await nextGenerationGate.promise;
        }
        return true;
      },
    });

    const staleUserPromise = coordinator.trigger(USER_PRIMARY_ID, 'auto');
    await Promise.resolve();
    assert.deepEqual(executedPasses, ['user-primary:auto:gen1']);

    // Advance to a new user & generation mid-flight WITHOUT calling coordinator.reset()
    activeUserId = USER_SECONDARY_ID;
    activeGeneration = 2;

    const freshUserPromise = coordinator.trigger(USER_SECONDARY_ID, 'auto');
    assert.notEqual(freshUserPromise, staleUserPromise);
    await Promise.resolve();
    assert.deepEqual(executedPasses, ['user-primary:auto:gen1', 'user-secondary:auto:gen2']);

    // Stale run resolves while new user's run is still in flight -> must NOT clear active run state
    staleUserGate.resolve();
    await staleUserPromise;
    assert.equal(coordinator.isRunning(), true);

    // Coalescing on the active new run must still work after stale finally ran
    const coalescedManualPromise = coordinator.trigger(USER_SECONDARY_ID, 'manual');
    assert.equal(coalescedManualPromise, freshUserPromise);

    freshUserGate.resolve();
    await freshUserPromise;
    assert.deepEqual(executedPasses, [
      'user-primary:auto:gen1',
      'user-secondary:auto:gen2',
      'user-secondary:manual:gen2',
    ]);
    assert.equal(coordinator.isRunning(), false);

    // Same user advancing generation mid-flight WITHOUT reset() must also supersede
    activeGeneration = 3;
    const generationThreePromise = coordinator.trigger(USER_SECONDARY_ID, 'auto');
    await Promise.resolve();
    activeGeneration = 4;
    const generationFourPromise = coordinator.trigger(USER_SECONDARY_ID, 'auto');
    assert.notEqual(generationFourPromise, generationThreePromise);
    await generationFourPromise;
    nextGenerationGate.resolve();
    await generationThreePromise;

    assert.deepEqual(executedPasses, [
      'user-primary:auto:gen1',
      'user-secondary:auto:gen2',
      'user-secondary:manual:gen2',
      'user-secondary:auto:gen3',
      'user-secondary:auto:gen4',
    ]);
    assert.equal(coordinator.isRunning(), false);
  }

  console.log('✓ Test 7: Single-flight sync coordinator concurrency, re-entrancy & isolation verified');
}

await runCoordinatorTests();

// Dimension 8: Cross-account local-card isolation & consumer-friendly Auth error formatting
{
  // isBrowserOnline sanity check in Node runtime
  assert.equal(isBrowserOnline(), true);

  // shouldClearLocalCardsOnSignIn (including surrounding whitespace on previousUserId & nextUserId)
  assert.equal(shouldClearLocalCardsOnSignIn(null, USER_PRIMARY_ID), false);
  assert.equal(shouldClearLocalCardsOnSignIn('', USER_PRIMARY_ID), false);
  assert.equal(shouldClearLocalCardsOnSignIn('   ', USER_PRIMARY_ID), false);
  assert.equal(shouldClearLocalCardsOnSignIn(USER_PRIMARY_ID, USER_PRIMARY_ID), false);
  assert.equal(shouldClearLocalCardsOnSignIn(`  ${USER_PRIMARY_ID}  `, USER_PRIMARY_ID), false);
  assert.equal(shouldClearLocalCardsOnSignIn(USER_PRIMARY_ID, `  ${USER_PRIMARY_ID}  `), false);
  assert.equal(
    shouldClearLocalCardsOnSignIn(`  ${USER_PRIMARY_ID}  `, `  ${USER_SECONDARY_ID}  `),
    true,
  );
  assert.equal(shouldClearLocalCardsOnSignIn(USER_PRIMARY_ID, USER_SECONDARY_ID), true);
  assert.equal(shouldClearLocalCardsOnSignIn(USER_PRIMARY_ID, ''), false);
  assert.equal(shouldClearLocalCardsOnSignIn(USER_PRIMARY_ID, '   '), false);

  // formatAuthError: offline, offline precedence over known auth codes & network-request-failed
  const {
    hostileGenericThrows,
    nullPrototypeNetworkError,
    throwingCodeWithNetworkMessage,
  } = createHostileErrorFixtures();
  const authOfflineCases = [
    formatAuthError(new Error('Firebase auth error'), false),
    formatAuthError({ code: 'auth/popup-closed-by-user', message: 'Popup closed' }, false),
    formatAuthError({ code: 'auth/network-request-failed', message: 'Network error' }, true),
    formatAuthError(new TypeError('Failed to fetch'), true),
    formatAuthError(new TypeError('Load failed'), true),
    formatAuthError(new TypeError('NetworkError when attempting to fetch resource.'), true),
    formatAuthError(new TypeError('net::ERR_INTERNET_DISCONNECTED'), true),
    formatAuthError(nullPrototypeNetworkError, true),
    formatAuthError(throwingCodeWithNetworkMessage, true),
  ];

  for (const authOfflineMessage of authOfflineCases) {
    assert.equal(authOfflineMessage, EXPECTED_AUTH_OFFLINE_MESSAGE);
    assertNoTechnicalJargonLeaked(authOfflineMessage);
  }

  // formatAuthError: popup closed / cancelled
  const popupClosedMessage = formatAuthError(
    { code: 'auth/popup-closed-by-user', message: 'Popup closed' },
    true,
  );
  assert.equal(popupClosedMessage, EXPECTED_AUTH_POPUP_CLOSED_MESSAGE);
  assertNoTechnicalJargonLeaked(popupClosedMessage);

  const cancelledPopupMessage = formatAuthError(
    { code: 'auth/cancelled-popup-request', message: 'Cancelled' },
    true,
  );
  assert.equal(cancelledPopupMessage, EXPECTED_AUTH_POPUP_CLOSED_MESSAGE);
  assertNoTechnicalJargonLeaked(cancelledPopupMessage);

  // formatAuthError: account exists with different credential
  const accountExistsMessage = formatAuthError(
    { code: 'auth/account-exists-with-different-credential', message: 'Exists' },
    true,
  );
  assert.equal(accountExistsMessage, EXPECTED_AUTH_ACCOUNT_EXISTS_MESSAGE);
  assertNoTechnicalJargonLeaked(accountExistsMessage);

  // formatAuthError: unauthorized-domain, internal errors, oversized jargon & hostile non-Error throws
  const oversizedJargonMessage = 'Firebase Authentication Authorized Domains [auth/internal-error] '.repeat(
    OVERSIZED_JARGON_REPEAT_COUNT,
  );
  const genericAuthErrorCases = [
    { code: 'auth/unauthorized-domain', message: 'Domain not in Authorized Domains' },
    { code: 'auth/internal-error', message: '   ' },
    { code: 'auth/internal-error', message: 'OAuth provider returned 503' },
    { code: 'auth/custom-failure', message: oversizedJargonMessage },
    new Error(oversizedJargonMessage),
    new Error('Unexpected token exchange error IndexedDB Gemini API key cookie'),
    'Raw auth failure text',
    null,
    undefined,
    {},
    Object.create(null),
    ...hostileGenericThrows,
  ];

  for (const authErrorCase of genericAuthErrorCases) {
    const authGenericMessage = formatAuthError(authErrorCase, true);
    assert.equal(authGenericMessage, EXPECTED_AUTH_GENERIC_MESSAGE);
    assertNoTechnicalJargonLeaked(authGenericMessage);
  }

  console.log('✓ Test 8: Cross-account local isolation & friendly formatAuthError verified');
}

console.log('--- ALL 8 SYNC, AUTH & COORDINATOR UNIT TEST DIMENSIONS PASSED SUCCESSFULLY! ---');
