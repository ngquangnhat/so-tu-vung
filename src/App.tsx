import React, { useState, useEffect } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { BookOpen, PlusCircle, Library } from 'lucide-react';
import { Header } from './components/Header';
import { LoginGate, type LoginGateMode } from './components/LoginGate';
import { SettingsModal } from './components/SettingsModal';
import { ReviewTab } from './components/ReviewTab';
import { AddCardTab } from './components/AddCardTab';
import { LibraryTab } from './components/LibraryTab';
import { ReviewSession } from './components/ReviewSession';
import { db, seedInitialCardsIfEmpty } from './services/db';
import { isSyncConfigured } from './services/syncConfig';
import { isDueToday } from './services/srs';
import { Card, ReviewMode, MASTERED_BOX_THRESHOLD, getErrorMessage } from './types/card';
import { getStreakInfo, StreakData } from './services/streak';
import { isSoundEnabled, setSoundEnabled } from './services/sound';
import type { AuthSnapshot, SyncStatus } from './services/sync';

type ActiveTab = 'review' | 'add' | 'library';

const THEME_STORAGE_KEY = 'vocab_theme';
const THEME_DARK_VALUE = 'dark';
const THEME_LIGHT_VALUE = 'light';
const INITIAL_AUTH_SNAPSHOT: AuthSnapshot = {
  status: 'checking',
  user: null,
  redirectErrorMessage: null,
};

function readInitialDarkMode(): boolean {
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    if (savedTheme === THEME_DARK_VALUE) return true;
    if (savedTheme === THEME_LIGHT_VALUE) return false;
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export const App: React.FC = () => {
  const [darkMode, setDarkMode] = useState<boolean>(readInitialDarkMode);
  const [activeTab, setActiveTab] = useState<ActiveTab>('review');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  // Sound effects state
  const [soundEnabled, setSoundEnabledState] = useState<boolean>(isSoundEnabled);

  // Streak state
  const [streak, setStreak] = useState<StreakData>(getStreakInfo);

  // Auth-first gate & cloud sync state (active when Firebase env vars are configured)
  const [authSnapshot, setAuthSnapshot] = useState<AuthSnapshot>(INITIAL_AUTH_SNAPSHOT);
  const [syncLoadError, setSyncLoadError] = useState<string | null>(null);
  const [syncInfo, setSyncInfo] = useState<SyncStatus | null>(null);
  const [syncLoadAttempt, setSyncLoadAttempt] = useState(0);

  // Active review session state
  const [activeReviewSession, setActiveReviewSession] = useState<{
    mode: ReviewMode;
    cards: Card[];
    isFreePractice?: boolean;
  } | null>(null);

  // Apply dark mode class to html document
  useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    try {
      localStorage.setItem(
        THEME_STORAGE_KEY,
        darkMode ? THEME_DARK_VALUE : THEME_LIGHT_VALUE,
      );
    } catch {
      // Ignore storage write errors in restricted browsing contexts.
    }
  }, [darkMode]);

  // Safely initialize database and ensure sample cards are removed
  useEffect(() => {
    seedInitialCardsIfEmpty().catch((initError: unknown) => {
      console.error('Failed to initialize database', initError);
    });
  }, []);

  // Load Google auth & cloud sync lazily when Firebase is configured
  useEffect(() => {
    if (!isSyncConfigured) return;
    let isEffectActive = true;
    let unsubscribeAuth: (() => void) | undefined;
    let unsubscribeStatus: (() => void) | undefined;

    setSyncLoadError(null);
    import('./services/sync')
      .then((syncModule) => {
        if (!isEffectActive) return;
        unsubscribeAuth = syncModule.onAuthSnapshot(setAuthSnapshot);
        unsubscribeStatus = syncModule.onSyncStatus(setSyncInfo);
      })
      .catch((loadError: unknown) => {
        if (!isEffectActive) return;
        console.error('Failed to load sync', loadError);
        setSyncLoadError(
          'Không thể tải dịch vụ đăng nhập & đồng bộ: ' + getErrorMessage(loadError),
        );
      });

    return () => {
      isEffectActive = false;
      unsubscribeAuth?.();
      unsubscribeStatus?.();
    };
  }, [syncLoadAttempt]);

  const authenticatedUserId =
    authSnapshot.status === 'authenticated' ? authSnapshot.user?.userId ?? null : null;

  // Clear open overlays/sessions whenever auth exits authenticated state or switches account
  useEffect(() => {
    if (!isSyncConfigured) return;
    setIsSettingsOpen(false);
    setActiveReviewSession(null);
  }, [authenticatedUserId]);

  // Refresh streak on mount and tab switch
  useEffect(() => {
    setStreak(getStreakInfo());
  }, [activeTab, activeReviewSession]);

  // Reactive live query from Dexie IndexedDB (called unconditionally per Rules of Hooks)
  const cards = useLiveQuery(() => db.cards.toArray(), []) || [];

  const handleToggleSound = () => {
    const nextSoundEnabled = !soundEnabled;
    setSoundEnabledState(nextSoundEnabled);
    setSoundEnabled(nextSoundEnabled);
  };

  const handleLoginGateSignIn = async () => {
    const syncModule = await import('./services/sync');
    await syncModule.signInWithGoogle();
  };

  const handleRetrySyncLoad = () => {
    setSyncLoadError(null);
    setSyncLoadAttempt((previousAttempt) => previousAttempt + 1);
  };

  if (isSyncConfigured && authSnapshot.status !== 'authenticated') {
    const gateMode: LoginGateMode = syncLoadError
      ? 'load-error'
      : authSnapshot.status === 'checking'
        ? 'checking'
        : 'unauthenticated';
    return (
      <LoginGate
        mode={gateMode}
        isDarkMode={darkMode}
        onToggleDarkMode={() => setDarkMode((previousDarkMode) => !previousDarkMode)}
        errorMessage={syncLoadError ?? authSnapshot.redirectErrorMessage}
        onSignIn={handleLoginGateSignIn}
        onRetryLoad={handleRetrySyncLoad}
      />
    );
  }

  // Metrics
  const dueTodayCount = cards.filter((card) => isDueToday(card.due)).length;
  const totalCount = cards.length;
  const masteredCount = cards.filter((card) => card.box >= MASTERED_BOX_THRESHOLD).length;

  const handleStartReview = (mode: ReviewMode, reviewCards: Card[], isFreePractice = false) => {
    setActiveReviewSession({ mode, cards: reviewCards, isFreePractice });
  };

  const handleFinishReview = () => {
    setActiveReviewSession(null);
    setStreak(getStreakInfo());
    setActiveTab('review');
  };

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors">
      <Header
        darkMode={darkMode}
        setDarkMode={setDarkMode}
        onOpenSettings={() => setIsSettingsOpen(true)}
        dueTodayCount={dueTodayCount}
        totalCount={totalCount}
        masteredCount={masteredCount}
        streak={streak}
        soundEnabled={soundEnabled}
        onToggleSound={handleToggleSound}
        authUser={isSyncConfigured ? authSnapshot.user : null}
        syncInfo={isSyncConfigured ? syncInfo : null}
      />

      {/* Main Content Area */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-3 sm:px-4 py-4 sm:py-6 pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
        {activeReviewSession ? (
          <ReviewSession
            initialCards={activeReviewSession.cards}
            selectedMode={activeReviewSession.mode}
            isFreePractice={activeReviewSession.isFreePractice}
            onFinishSession={handleFinishReview}
            onCancel={() => {
              setActiveReviewSession(null);
              setStreak(getStreakInfo());
            }}
          />
        ) : (
          <div className="space-y-4 sm:space-y-6">
            {/* Primary Tab Navigation */}
            <div className="flex justify-center">
              <nav className="w-full sm:w-auto grid grid-cols-3 sm:inline-flex p-1 sm:p-1.5 rounded-2xl bg-slate-200/80 dark:bg-slate-900 border border-slate-300/50 dark:border-slate-800 shadow-inner">
                <button
                  onClick={() => setActiveTab('review')}
                  className={`px-2 sm:px-5 py-2 sm:py-2.5 rounded-xl font-bold text-[11px] sm:text-xs flex items-center justify-center gap-1.5 sm:gap-2 transition-all ${activeTab === 'review'
                      ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 shadow-md'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                >
                  <BookOpen className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span className="truncate">Ôn Tập</span>
                  {dueTodayCount > 0 && (
                    <span className="w-4 h-4 sm:w-5 sm:h-5 rounded-full bg-amber-500 text-white font-bold text-[9px] sm:text-[10px] flex items-center justify-center shrink-0">
                      {dueTodayCount}
                    </span>
                  )}
                </button>

                <button
                  onClick={() => setActiveTab('add')}
                  className={`px-2 sm:px-5 py-2 sm:py-2.5 rounded-xl font-bold text-[11px] sm:text-xs flex items-center justify-center gap-1.5 sm:gap-2 transition-all ${activeTab === 'add'
                      ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 shadow-md'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                >
                  <PlusCircle className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span className="truncate">
                    Thêm <span className="hidden sm:inline">Từ </span>Mới
                  </span>
                </button>

                <button
                  onClick={() => setActiveTab('library')}
                  className={`px-2 sm:px-5 py-2 sm:py-2.5 rounded-xl font-bold text-[11px] sm:text-xs flex items-center justify-center gap-1.5 sm:gap-2 transition-all ${activeTab === 'library'
                      ? 'bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-400 shadow-md'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                    }`}
                >
                  <Library className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
                  <span className="truncate">
                    Thư Viện<span className="hidden sm:inline"> Từ</span>
                  </span>
                  <span className="text-[9px] sm:text-[10px] px-1 sm:px-1.5 py-0.2 rounded-md bg-slate-200 dark:bg-slate-700 font-semibold shrink-0">
                    {totalCount}
                  </span>
                </button>
              </nav>
            </div>

            {/* Tab Views */}
            {activeTab === 'review' && (
              <ReviewTab cards={cards} onStartSession={handleStartReview} />
            )}

            {activeTab === 'add' && (
              <AddCardTab
                onCardAdded={() => {
                  /* Stay on AddCardTab for continuous entry */
                }}
                onOpenSettings={() => setIsSettingsOpen(true)}
              />
            )}

            {activeTab === 'library' && (
              <LibraryTab cards={cards} onCardDeleted={() => { }} />
            )}
          </div>
        )}
      </main>

      {/* Global Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        onDataChanged={() => { }}
        authUser={isSyncConfigured ? authSnapshot.user : null}
        syncInfo={isSyncConfigured ? syncInfo : null}
      />
    </div>
  );
};
