import React, { useState, useEffect, useRef } from 'react';
import { X, Key, Download, Upload, AlertTriangle, Cloud, LogIn, LogOut, RefreshCw } from 'lucide-react';
import { exportCardsToJson, importCardsFromJson } from '../services/db';
import { getErrorMessage } from '../types/card';
import { isSyncConfigured } from '../services/syncConfig';
import type { AuthUser, SyncStatus } from '../services/sync';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDataChanged: () => void;
  authUser?: AuthUser | null;
  syncInfo?: SyncStatus | null;
}

const BACKUP_DATE_SLICE_LENGTH = 10;

function getSyncBannerClass(syncState: SyncStatus['state']): string {
  if (syncState === 'error') {
    return 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800';
  }
  if (syncState === 'offline') {
    return 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800';
  }
  return 'bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700';
}

function renderSyncStatusContent(syncInfo: SyncStatus): React.ReactNode {
  const diagnosticMeta = `Project: ${syncInfo.projectId || 'chưa rõ'} • DB: ${syncInfo.databaseId}`;
  const pendingSuffix =
    syncInfo.pendingCount > 0 ? ` • Chờ đồng bộ: ${syncInfo.pendingCount} thay đổi` : '';
  const diagnosticLine = `${diagnosticMeta}${pendingSuffix}`;

  if (syncInfo.state === 'error') {
    return (
      <div className="space-y-1">
        <p>{`Lỗi đồng bộ: ${syncInfo.message}`}</p>
        <p className="opacity-80 text-[11px]">{diagnosticLine}</p>
      </div>
    );
  }

  if (syncInfo.state === 'offline') {
    return (
      <div className="space-y-1">
        <p>
          {syncInfo.message ||
            'Đang ngoại tuyến. Thay đổi trên máy đã được lưu và sẽ tự đồng bộ khi có mạng lại.'}
        </p>
        <p className="opacity-80 text-[11px]">
          {syncInfo.pendingCount > 0
            ? `Đang chờ đồng bộ ${syncInfo.pendingCount} thay đổi khi có mạng lại.`
            : 'Không có thay đổi nào đang chờ đồng bộ.'}
        </p>
        <p className="opacity-80 text-[11px]">{diagnosticMeta}</p>
      </div>
    );
  }

  if (syncInfo.state === 'syncing') {
    return (
      <div className="space-y-1">
        <p>
          {syncInfo.pendingCount > 0
            ? `Đang đồng bộ (${syncInfo.pendingCount} thay đổi)...`
            : 'Đang đồng bộ...'}
        </p>
        <p className="opacity-80 text-[11px]">{diagnosticLine}</p>
      </div>
    );
  }

  if (syncInfo.state === 'ok' && syncInfo.lastSync) {
    const verifiedSuffix =
      syncInfo.verifiedRemoteCount !== null
        ? ` • Kiểm tra lại từ máy chủ: ${syncInfo.verifiedRemoteCount} thẻ`
        : '';
    return (
      <div className="space-y-1">
        <p>
          {`Đã đồng bộ lúc ${new Date(syncInfo.lastSync).toLocaleTimeString('vi-VN')} • Trên máy: ${syncInfo.localCount} thẻ • Trên đám mây: ${syncInfo.remoteCount} thẻ${verifiedSuffix}.`}
        </p>
        <p className="opacity-80 text-[11px]">{diagnosticLine}</p>
      </div>
    );
  }

  return (
    <div className="space-y-1">
      <p>Chưa đồng bộ lần nào.</p>
      <p className="opacity-80 text-[11px]">{diagnosticLine}</p>
    </div>
  );
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  onDataChanged,
  authUser,
  syncInfo,
}) => {
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [localAuthUser, setLocalAuthUser] = useState<AuthUser | null>(null);
  const [localSyncInfo, setLocalSyncInfo] = useState<SyncStatus | null>(null);
  const [isAuthBusy, setIsAuthBusy] = useState(false);
  const [isResyncBusy, setIsResyncBusy] = useState(false);
  const isAuthInFlightRef = useRef(false);
  const isResyncInFlightRef = useRef(false);
  const isMountedRef = useRef(true);

  const hasManagedAuth = authUser !== undefined;
  const hasManagedSync = syncInfo !== undefined;
  const effectiveAuthUser = hasManagedAuth ? authUser : localAuthUser;
  const effectiveSyncInfo = hasManagedSync ? syncInfo : localSyncInfo;
  const accountLabel =
    effectiveAuthUser?.email ?? effectiveAuthUser?.displayName ?? effectiveAuthUser?.userId ?? null;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (isOpen) {
      setStatusMessage(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !isSyncConfigured || (hasManagedAuth && hasManagedSync)) return;
    let unsubscribe: (() => void) | undefined;
    let isEffectActive = true;
    import('../services/sync')
      .then((syncModule) => {
        if (!isEffectActive) return;
        const offAuth = hasManagedAuth
          ? undefined
          : syncModule.onAuthSnapshot((authState) => setLocalAuthUser(authState.user));
        const offStatus = hasManagedSync ? undefined : syncModule.onSyncStatus(setLocalSyncInfo);
        unsubscribe = () => {
          offAuth?.();
          offStatus?.();
        };
      })
      .catch((loadError: unknown) => {
        if (!isEffectActive) return;
        setStatusMessage({
          type: 'error',
          text: 'Không tải được đồng bộ: ' + getErrorMessage(loadError),
        });
      });
    return () => {
      isEffectActive = false;
      unsubscribe?.();
    };
  }, [isOpen, hasManagedAuth, hasManagedSync]);

  if (!isOpen) return null;

  const handleAuth = async () => {
    if (isAuthInFlightRef.current || isResyncInFlightRef.current) return;
    isAuthInFlightRef.current = true;
    setIsAuthBusy(true);
    const isSigningOut = Boolean(effectiveAuthUser);
    const actionErrorPrefix = isSigningOut ? 'Lỗi đăng xuất: ' : 'Lỗi đăng nhập: ';
    let loadedSyncModule: typeof import('../services/sync') | null = null;
    try {
      loadedSyncModule = await import('../services/sync');
      if (isSigningOut) {
        await loadedSyncModule.signOutUser();
        if (isMountedRef.current) {
          setStatusMessage({
            type: 'success',
            text: 'Đã đăng xuất và quay lại màn hình đăng nhập.',
          });
        }
      } else {
        await loadedSyncModule.signInWithGoogle();
        if (isMountedRef.current) {
          setStatusMessage({
            type: 'success',
            text: 'Đã đăng nhập. Từ vựng sẽ tự đồng bộ giữa các thiết bị.',
          });
        }
      }
    } catch (error: unknown) {
      if (isMountedRef.current) {
        const formattedError =
          !isSigningOut && loadedSyncModule
            ? loadedSyncModule.formatGoogleAuthError(error)
            : getErrorMessage(error);
        setStatusMessage({
          type: 'error',
          text: `${actionErrorPrefix}${formattedError}`,
        });
      }
    } finally {
      isAuthInFlightRef.current = false;
      if (isMountedRef.current) {
        setIsAuthBusy(false);
      }
    }
  };

  const handleResync = async () => {
    if (
      isResyncInFlightRef.current ||
      isAuthInFlightRef.current ||
      effectiveSyncInfo?.state === 'syncing'
    ) {
      return;
    }
    isResyncInFlightRef.current = true;
    setIsResyncBusy(true);
    try {
      const syncModule = await import('../services/sync');
      await syncModule.resyncNow();
    } catch (error: unknown) {
      if (isMountedRef.current) {
        setStatusMessage({ type: 'error', text: 'Lỗi đồng bộ: ' + getErrorMessage(error) });
      }
    } finally {
      isResyncInFlightRef.current = false;
      if (isMountedRef.current) {
        setIsResyncBusy(false);
      }
    }
  };

  const handleExport = async () => {
    try {
      const json = await exportCardsToJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `so-tu-vung-backup-${new Date().toISOString().slice(0, BACKUP_DATE_SLICE_LENGTH)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      setStatusMessage({ type: 'success', text: 'Đã xuất file sao lưu thành công!' });
    } catch (error: unknown) {
      setStatusMessage({ type: 'error', text: 'Lỗi xuất dữ liệu: ' + getErrorMessage(error) });
    }
  };

  const handleImport = (changeEvent: React.ChangeEvent<HTMLInputElement>) => {
    const file = changeEvent.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();

    reader.onload = async (loadEvent) => {
      try {
        const text = typeof loadEvent.target?.result === 'string' ? loadEvent.target.result : '';
        const count = await importCardsFromJson(text);
        setStatusMessage({ type: 'success', text: `Đã nhập thành công ${count} thẻ từ vựng vào sổ!` });
        onDataChanged();
      } catch (error: unknown) {
        setStatusMessage({ type: 'error', text: 'Lỗi nạp file: ' + getErrorMessage(error) });
      }
    };

    reader.onerror = () => {
      setStatusMessage({ type: 'error', text: 'Không thể đọc nội dung file sao lưu.' });
    };

    reader.readAsText(file);
    changeEvent.target.value = '';
  };

  const isAuthActionBusy = isAuthBusy || isResyncBusy;
  const isResyncActionBusy = isResyncBusy || isAuthBusy || effectiveSyncInfo?.state === 'syncing';
  const isSyncAnimating = isResyncBusy || effectiveSyncInfo?.state === 'syncing';
  const hasOfflinePendingOnSignOut =
    Boolean(effectiveAuthUser) &&
    effectiveSyncInfo?.state === 'offline' &&
    effectiveSyncInfo.pendingCount > 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-fadeIn">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden transition-colors">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Key className="w-5 h-5 text-indigo-500" />
            <h2 className="font-bold text-slate-900 dark:text-white text-base">Cài Đặt Ứng Dụng</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng cài đặt"
            className="p-1 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-6 max-h-[80vh] overflow-y-auto">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            AI (tự điền & chấm bài viết) chạy qua máy chủ bằng Gemini, bạn không cần nhập API key.
          </p>

          {/* Account & cloud sync */}
          <section className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Cloud className="w-4 h-4 text-indigo-500" /> Tài khoản & Đồng bộ
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                {!isSyncConfigured
                  ? 'Đồng bộ chưa được cấu hình trên máy chủ (thiếu biến môi trường Firebase).'
                  : accountLabel
                    ? `Đang đăng nhập: ${accountLabel}. Từ vựng và tiến độ tự đồng bộ giữa các thiết bị, kể cả khi học offline. Đăng xuất sẽ quay về màn hình đăng nhập.`
                    : 'Đăng nhập bằng Google để tự đồng bộ từ vựng giữa điện thoại và máy tính. Từ vựng hiện có trên máy sẽ được chuyển lên tài khoản.'}
              </p>
            </div>
            {hasOfflinePendingOnSignOut && effectiveSyncInfo && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs font-medium">
                {`Bạn có ${effectiveSyncInfo.pendingCount} thay đổi chưa đồng bộ khi ngoại tuyến. Nếu đăng xuất lúc này, các thay đổi vẫn được giữ an toàn khi đăng nhập lại đúng tài khoản này.`}
              </div>
            )}
            {isSyncConfigured && (
              <button
                type="button"
                onClick={handleAuth}
                disabled={isAuthActionBusy}
                className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium text-xs flex items-center gap-2 transition"
              >
                {effectiveAuthUser ? <LogOut className="w-4 h-4" /> : <LogIn className="w-4 h-4" />}
                {isAuthBusy
                  ? 'Đang xử lý...'
                  : effectiveAuthUser
                    ? 'Đăng xuất'
                    : 'Đăng nhập bằng Google'}
              </button>
            )}
            {isSyncConfigured && effectiveAuthUser && effectiveSyncInfo && (
              <div className="space-y-2">
                <div
                  className={`p-3 rounded-xl text-xs font-medium border ${getSyncBannerClass(
                    effectiveSyncInfo.state,
                  )}`}
                >
                  {renderSyncStatusContent(effectiveSyncInfo)}
                </div>
                {effectiveSyncInfo.dataUrl && (
                  <a
                    href={effectiveSyncInfo.dataUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="block text-xs text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    Mở dữ liệu của tài khoản này trong Firebase Console
                  </a>
                )}
                <button
                  type="button"
                  onClick={handleResync}
                  disabled={isResyncActionBusy}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 font-medium text-xs flex items-center gap-2 transition"
                >
                  <RefreshCw
                    className={`w-4 h-4 text-indigo-500 ${isSyncAnimating ? 'animate-spin' : ''}`}
                  />{' '}
                  {isSyncAnimating ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
                </button>
              </div>
            )}
          </section>

          <hr className="border-slate-200 dark:border-slate-800" />

          {/* Backup & Restore */}
          <section className="space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                Sao lưu & Phục hồi Sổ từ vựng
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Xuất toàn bộ thẻ từ và tiến độ học thành file JSON để lưu về máy tính hoặc chuyển sang thiết bị khác.
              </p>
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={handleExport}
                className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 font-medium text-xs flex items-center gap-2 transition"
              >
                <Download className="w-4 h-4 text-indigo-500" />
                Xuất file sao lưu (JSON)
              </button>

              <label className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 font-medium text-xs flex items-center gap-2 cursor-pointer transition">
                <Upload className="w-4 h-4 text-emerald-500" />
                Nhập file sao lưu
                <input type="file" accept=".json" onChange={handleImport} className="hidden" />
              </label>
            </div>

            {statusMessage && (
              <div
                className={`p-3 rounded-xl text-xs font-medium border ${statusMessage.type === 'success'
                    ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                    : 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                  }`}
              >
                {statusMessage.text}
              </div>
            )}
          </section>

          <hr className="border-slate-200 dark:border-slate-800" />

          {/* Privacy Note */}
          <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/40 flex items-start gap-3">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
            <p className="text-xs text-amber-800 dark:text-amber-300">
              Dữ liệu của bạn được lưu trong bộ nhớ máy (IndexedDB). Khi dùng trình duyệt ẩn danh hoặc xóa cookie, dữ liệu có thể bị xóa. Hãy định kỳ xuất file sao lưu để bảo vệ tiến độ học!
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
