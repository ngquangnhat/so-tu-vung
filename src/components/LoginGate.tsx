import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Cloud,
  Loader2,
  Moon,
  RefreshCw,
  Sparkles,
  Sun,
  WifiOff,
} from 'lucide-react';
import { formatAuthError, isBrowserOnline } from '../services/syncReconcile';

export type LoginGateMode = 'checking' | 'unauthenticated' | 'load-error';

interface LoginGateProps {
  mode: LoginGateMode;
  isDarkMode: boolean;
  onToggleDarkMode: () => void;
  errorMessage: string | null;
  onSignIn: () => Promise<void>;
  onRetryLoad: () => void;
}

interface FeatureHighlight {
  id: string;
  icon: React.ComponentType<{ className?: string }>;
  iconClassName: string;
  text: string;
}

const FEATURE_HIGHLIGHTS: readonly FeatureHighlight[] = [
  {
    id: 'multi-device-sync',
    icon: Cloud,
    iconClassName: 'text-indigo-600 dark:text-indigo-400',
    text: 'Tự động đồng bộ từ vựng giữa điện thoại và máy tính.',
  },
  {
    id: 'offline-study',
    icon: WifiOff,
    iconClassName: 'text-emerald-600 dark:text-emerald-400',
    text: 'Chỉ cần đăng nhập một lần, học thoải mái cả khi không có mạng.',
  },
  {
    id: 'ai-assistant',
    icon: Sparkles,
    iconClassName: 'text-violet-600 dark:text-violet-400',
    text: 'Trợ lý AI gợi ý nghĩa, phiên âm chuẩn và chấm câu luyện viết.',
  },
];

const LOAD_ERROR_FALLBACK_MESSAGE =
  'Ứng dụng chưa tải xong dịch vụ đăng nhập. Bạn kiểm tra kết nối mạng rồi thử lại nhé.';

const GoogleBrandMark: React.FC = () => (
  <svg
    className="w-5 h-5 shrink-0"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <path
      fill="#4285F4"
      d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.46a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.55-5.17 3.55-8.65z"
    />
    <path
      fill="#34A853"
      d="M12 24c3.24 0 5.96-1.07 7.94-2.9l-3.88-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.71-4.95H1.28v3.1A12 12 0 0 0 12 24z"
    />
    <path
      fill="#FBBC05"
      d="M5.29 14.3a7.2 7.2 0 0 1 0-4.6V6.6H1.28a12 12 0 0 0 0 10.8l4.01-3.1z"
    />
    <path
      fill="#EA4335"
      d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.6l4.01 3.1c.94-2.84 3.59-4.95 6.71-4.95z"
    />
  </svg>
);

export const LoginGate: React.FC<LoginGateProps> = ({
  mode,
  isDarkMode,
  onToggleDarkMode,
  errorMessage,
  onSignIn,
  onRetryLoad,
}) => {
  const [isOnline, setIsOnline] = useState<boolean>(isBrowserOnline);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [localErrorMessage, setLocalErrorMessage] = useState<string | null>(null);
  const isSignInInFlightRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setLocalErrorMessage(null);
    };
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  useEffect(() => {
    setLocalErrorMessage(null);
  }, [mode]);

  useEffect(() => {
    if (errorMessage !== null) {
      setLocalErrorMessage(null);
    }
  }, [errorMessage]);

  const handleSignInClick = async () => {
    if (isSignInInFlightRef.current) return;
    if (!isBrowserOnline()) {
      setIsOnline(false);
      setLocalErrorMessage(null);
      return;
    }

    isSignInInFlightRef.current = true;
    setIsSigningIn(true);
    setLocalErrorMessage(null);

    try {
      await onSignIn();
    } catch (signInError: unknown) {
      if (isMountedRef.current) {
        const isCurrentlyOnline = isBrowserOnline();
        if (!isCurrentlyOnline) {
          setIsOnline(false);
          setLocalErrorMessage(null);
        } else {
          setLocalErrorMessage(formatAuthError(signInError, true));
        }
      }
    } finally {
      isSignInInFlightRef.current = false;
      if (isMountedRef.current) {
        setIsSigningIn(false);
      }
    }
  };

  const displayedError = localErrorMessage ?? errorMessage;
  const themeToggleLabel = isDarkMode
    ? 'Chuyển sang giao diện Sáng'
    : 'Chuyển sang giao diện Tối';

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 transition-colors px-4 py-6 pt-[calc(1.5rem+env(safe-area-inset-top))] pb-[calc(1.5rem+env(safe-area-inset-bottom))]">
      {mode !== 'checking' && (
        <div className="w-full max-w-5xl mx-auto flex justify-end">
          <button
            type="button"
            onClick={onToggleDarkMode}
            aria-label={themeToggleLabel}
            title={themeToggleLabel}
            className="min-w-11 min-h-11 rounded-xl border border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-900/90 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center shadow-sm transition"
          >
            {isDarkMode ? (
              <Sun className="w-5 h-5 text-amber-400" />
            ) : (
              <Moon className="w-5 h-5" />
            )}
          </button>
        </div>
      )}

      <main className="flex-1 flex items-center justify-center py-6">
        {mode === 'checking' && (
          <div
            role="status"
            aria-live="polite"
            className="w-full max-w-sm bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-8 shadow-xl shadow-slate-200/60 dark:shadow-black/40 text-center space-y-5"
          >
            <div className="w-14 h-14 mx-auto rounded-2xl bg-gradient-to-tr from-indigo-600 to-violet-500 flex items-center justify-center text-white shadow-lg shadow-indigo-500/25">
              <BookOpen className="w-7 h-7" />
            </div>
            <div className="space-y-1">
              <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white">
                Sổ Từ Vựng
              </h1>
              <p className="text-xs text-slate-500 dark:text-slate-400 flex items-center justify-center gap-2 pt-2">
                <Loader2 className="w-4 h-4 text-indigo-500 animate-spin shrink-0" />
                <span>Đang chuẩn bị sổ từ vựng của bạn...</span>
              </p>
            </div>
          </div>
        )}

        {mode === 'load-error' && (
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-7 sm:p-8 shadow-xl shadow-slate-200/60 dark:shadow-black/40 space-y-5">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-gradient-to-tr from-indigo-600 to-violet-500 flex items-center justify-center text-white shadow-md shadow-indigo-500/25 shrink-0">
                <BookOpen className="w-6 h-6" />
              </div>
              <div>
                <h1 className="text-lg font-bold tracking-tight text-slate-900 dark:text-white">
                  Sổ Từ Vựng
                </h1>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Tạm thời chưa kết nối được
                </p>
              </div>
            </div>

            <div
              role="alert"
              className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-medium flex items-start gap-2.5"
            >
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{displayedError || LOAD_ERROR_FALLBACK_MESSAGE}</span>
            </div>

            <button
              type="button"
              onClick={onRetryLoad}
              className="w-full min-h-11 px-4 py-2.5 rounded-2xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-md shadow-indigo-500/20 transition"
            >
              <RefreshCw className="w-4 h-4" />
              <span>Thử lại</span>
            </button>
          </div>
        )}

        {mode === 'unauthenticated' && (
          <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 shadow-xl shadow-slate-200/60 dark:shadow-black/40 space-y-6">
            {/* Brand Header */}
            <div className="text-center space-y-3">
              <div className="w-14 h-14 mx-auto rounded-2xl bg-gradient-to-tr from-indigo-600 to-violet-500 flex items-center justify-center text-white shadow-lg shadow-indigo-500/25">
                <BookOpen className="w-7 h-7" />
              </div>
              <div className="space-y-1">
                <h1 className="text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
                  Sổ Từ Vựng
                </h1>
                <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400">
                  Ôn đúng lúc • Nhớ sâu 4 kỹ năng
                </p>
              </div>
            </div>

            {/* Feature Highlights */}
            <ul className="space-y-2.5 bg-slate-50 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-800 rounded-2xl p-4">
              {FEATURE_HIGHLIGHTS.map((highlight) => {
                const FeatureIcon = highlight.icon;
                return (
                  <li
                    key={highlight.id}
                    className="flex items-start gap-3 text-xs sm:text-[13px] text-slate-700 dark:text-slate-300"
                  >
                    <FeatureIcon className={`w-4 h-4 mt-0.5 shrink-0 ${highlight.iconClassName}`} />
                    <span>{highlight.text}</span>
                  </li>
                );
              })}
            </ul>

            {/* Live Offline Callout */}
            {!isOnline && (
              <div
                role="status"
                className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs font-medium flex items-start gap-2.5"
              >
                <WifiOff className="w-4 h-4 mt-0.5 shrink-0" />
                <span>
                  Thiết bị đang không có mạng. Bạn bật Wi-Fi hoặc 4G để đăng nhập nhé.
                </span>
              </div>
            )}

            {/* Auth Error Banner */}
            {displayedError && (
              <div
                role="alert"
                className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-xs font-medium flex items-start gap-2.5"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{displayedError}</span>
              </div>
            )}

            {/* Primary Google Sign-In CTA */}
            <button
              type="button"
              onClick={handleSignInClick}
              disabled={isSigningIn || !isOnline}
              className="w-full min-h-12 px-5 py-3 rounded-2xl bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700/80 disabled:opacity-60 disabled:cursor-not-allowed border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-white font-semibold text-sm flex items-center justify-center gap-3 shadow-sm transition"
            >
              {isSigningIn ? (
                <>
                  <Loader2 className="w-5 h-5 text-indigo-500 animate-spin shrink-0" />
                  <span>Đang kết nối với Google...</span>
                </>
              ) : (
                <>
                  <GoogleBrandMark />
                  <span>Tiếp tục với Google</span>
                </>
              )}
            </button>

            <p className="text-[11px] text-center text-slate-500 dark:text-slate-400 leading-relaxed">
              Kho từ vựng và tiến độ học được lưu riêng theo tài khoản Google của bạn.
            </p>
          </div>
        )}
      </main>
    </div>
  );
};
