import React, { useState, useEffect, useRef } from 'react';
import {
  AlertTriangle,
  Cloud,
  Download,
  LogIn,
  LogOut,
  RefreshCw,
  Settings,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import { exportCardsToJson, importCardsFromJson } from '../services/db';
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
const BACKUP_FILE_MIME_TYPE = 'application/json';
const BACKUP_FILENAME_PREFIX = 'so-tu-vung-backup-';
const BACKUP_FILENAME_EXTENSION = '.json';
const VIETNAMESE_LOCALE = 'vi-VN';

const LOAD_SYNC_ERROR_MESSAGE =
  'Chưa thể kết nối dịch vụ đồng bộ. Bạn thử tải lại trang nhé.';
const SIGN_OUT_SUCCESS_MESSAGE = 'Đã đăng xuất thành công.';
const SIGN_IN_SUCCESS_MESSAGE =
  'Đã đăng nhập! Sổ từ vựng của bạn sẽ tự động đồng bộ.';
const SIGN_OUT_ERROR_MESSAGE = 'Chưa thể đăng xuất lúc này. Bạn thử lại nhé.';
const SIGN_IN_FALLBACK_ERROR_MESSAGE =
  'Chưa thể đăng nhập lúc này. Bạn vui lòng thử lại sau ít giây nhé.';
const RESYNC_ERROR_MESSAGE =
  'Tạm thời chưa đồng bộ được. Bạn thử lại sau ít giây nhé.';
const EXPORT_SUCCESS_MESSAGE = 'Đã tải xuống bản sao lưu sổ từ vựng!';
const EXPORT_ERROR_MESSAGE = 'Chưa thể xuất file sao lưu lúc này. Bạn thử lại nhé.';
const IMPORT_ERROR_MESSAGE =
  'File sao lưu chưa đúng định dạng hoặc không có thẻ hợp lệ. Bạn kiểm tra lại nhé.';
const FILE_READ_ERROR_MESSAGE =
  'Không thể đọc file này. Bạn thử chọn lại file sao lưu nhé.';
const OFFLINE_FALLBACK_MESSAGE =
  'Bạn đang ngoại tuyến. Mọi thay đổi vẫn được lưu trên máy và sẽ tự đồng bộ khi có mạng.';
const IDLE_SYNC_MESSAGE = 'Sẵn sàng đồng bộ tự động.';
const LOCAL_ONLY_SUBTITLE =
  'Dữ liệu từ vựng hiện được lưu trực tiếp trên thiết bị này.';
const SIGNED_OUT_SYNC_SUBTITLE =
  'Đăng nhập bằng Google để lưu giữ và đồng bộ sổ từ vựng giữa điện thoại và máy tính.';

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
  if (syncInfo.state === 'error') {
    return (
      <div className="space-y-1">
        <p>{syncInfo.message || RESYNC_ERROR_MESSAGE}</p>
        {syncInfo.pendingCount > 0 && (
          <p className="opacity-80 text-[11px]">
            {`Còn ${syncInfo.pendingCount} thay đổi đang chờ đồng bộ.`}
          </p>
        )}
      </div>
    );
  }

  if (syncInfo.state === 'offline') {
    return (
      <div className="space-y-1">
        <p>{syncInfo.message || OFFLINE_FALLBACK_MESSAGE}</p>
        {syncInfo.pendingCount > 0 && (
          <p className="opacity-80 text-[11px]">
            {`Còn ${syncInfo.pendingCount} thay đổi đang chờ đồng bộ.`}
          </p>
        )}
      </div>
    );
  }

  if (syncInfo.state === 'syncing') {
    return (
      <p>
        {syncInfo.pendingCount > 0
          ? `Đang đồng bộ ${syncInfo.pendingCount} thay đổi...`
          : 'Đang đồng bộ sổ từ vựng...'}
      </p>
    );
  }

  if (syncInfo.state === 'ok' && syncInfo.lastSync) {
    return (
      <div className="space-y-1">
        <p>
          {`Đã đồng bộ lúc ${new Date(syncInfo.lastSync).toLocaleTimeString(VIETNAMESE_LOCALE)} • ${syncInfo.localCount} thẻ từ vựng.`}
        </p>
        {syncInfo.pendingCount > 0 && (
          <p className="opacity-80 text-[11px]">
            {`Còn ${syncInfo.pendingCount} thay đổi đang chờ cập nhật.`}
          </p>
        )}
      </div>
    );
  }

  return <p>{IDLE_SYNC_MESSAGE}</p>;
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
      .catch(() => {
        if (!isEffectActive) return;
        setStatusMessage({
          type: 'error',
          text: LOAD_SYNC_ERROR_MESSAGE,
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
    setStatusMessage(null);
    const isSigningOut = Boolean(effectiveAuthUser);
    let loadedSyncModule: typeof import('../services/sync') | null = null;
    try {
      loadedSyncModule = await import('../services/sync');
      if (isSigningOut) {
        await loadedSyncModule.signOutUser();
        if (isMountedRef.current) {
          setStatusMessage({
            type: 'success',
            text: SIGN_OUT_SUCCESS_MESSAGE,
          });
        }
      } else {
        await loadedSyncModule.signInWithGoogle();
        if (isMountedRef.current) {
          setStatusMessage({
            type: 'success',
            text: SIGN_IN_SUCCESS_MESSAGE,
          });
        }
      }
    } catch (error: unknown) {
      if (isMountedRef.current) {
        const errorText = isSigningOut
          ? SIGN_OUT_ERROR_MESSAGE
          : loadedSyncModule
            ? loadedSyncModule.formatGoogleAuthError(error)
            : SIGN_IN_FALLBACK_ERROR_MESSAGE;
        setStatusMessage({
          type: 'error',
          text: errorText,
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
    setStatusMessage(null);
    try {
      const syncModule = await import('../services/sync');
      await syncModule.resyncNow();
    } catch {
      if (isMountedRef.current) {
        setStatusMessage({ type: 'error', text: RESYNC_ERROR_MESSAGE });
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
      const jsonContent = await exportCardsToJson();
      const backupBlob = new Blob([jsonContent], { type: BACKUP_FILE_MIME_TYPE });
      const downloadUrl = URL.createObjectURL(backupBlob);
      try {
        const anchor = document.createElement('a');
        anchor.href = downloadUrl;
        const backupDate = new Date().toISOString().slice(0, BACKUP_DATE_SLICE_LENGTH);
        anchor.download = `${BACKUP_FILENAME_PREFIX}${backupDate}${BACKUP_FILENAME_EXTENSION}`;
        anchor.click();
      } finally {
        URL.revokeObjectURL(downloadUrl);
      }
      if (isMountedRef.current) {
        setStatusMessage({ type: 'success', text: EXPORT_SUCCESS_MESSAGE });
      }
    } catch {
      if (isMountedRef.current) {
        setStatusMessage({ type: 'error', text: EXPORT_ERROR_MESSAGE });
      }
    }
  };

  const handleImport = (changeEvent: React.ChangeEvent<HTMLInputElement>) => {
    const file = changeEvent.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();

    reader.onload = async (loadEvent) => {
      let importedCount: number;
      try {
        const text = typeof loadEvent.target?.result === 'string' ? loadEvent.target.result : '';
        importedCount = await importCardsFromJson(text);
      } catch {
        if (isMountedRef.current) {
          setStatusMessage({ type: 'error', text: IMPORT_ERROR_MESSAGE });
        }
        return;
      }

      if (!isMountedRef.current) return;
      setStatusMessage({
        type: 'success',
        text: `Đã khôi phục ${importedCount} thẻ từ vựng vào sổ!`,
      });

      try {
        onDataChanged();
      } catch {
        // Isolate parent callback failures so the completed import status stays intact.
      }
    };

    reader.onerror = () => {
      if (isMountedRef.current) {
        setStatusMessage({ type: 'error', text: FILE_READ_ERROR_MESSAGE });
      }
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
            <Settings className="w-5 h-5 text-indigo-500" />
            <h2 className="font-bold text-slate-900 dark:text-white text-base">Cài đặt</h2>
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
          {/* Account & cloud sync */}
          <section className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <Cloud className="w-4 h-4 text-indigo-500" /> Tài khoản & Đồng bộ
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                {!isSyncConfigured
                  ? LOCAL_ONLY_SUBTITLE
                  : accountLabel
                    ? `Đang đăng nhập với ${accountLabel}. Từ vựng và tiến độ học của bạn luôn được đồng bộ tự động giữa các thiết bị.`
                    : SIGNED_OUT_SYNC_SUBTITLE}
              </p>
            </div>
            {hasOfflinePendingOnSignOut && effectiveSyncInfo && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-xs font-medium">
                {`Bạn còn ${effectiveSyncInfo.pendingCount} thay đổi chưa kịp đồng bộ. Khi đăng nhập lại đúng tài khoản này lúc có mạng, dữ liệu vẫn sẽ được cập nhật đầy đủ.`}
              </div>
            )}
            {isSyncConfigured && effectiveAuthUser && effectiveSyncInfo && (
              <div
                role={effectiveSyncInfo.state === 'error' ? 'alert' : 'status'}
                className={`p-3 rounded-xl text-xs font-medium border ${getSyncBannerClass(
                  effectiveSyncInfo.state,
                )}`}
              >
                {renderSyncStatusContent(effectiveSyncInfo)}
              </div>
            )}
            {isSyncConfigured && (
              <div className="flex flex-wrap items-center gap-2.5">
                {effectiveAuthUser ? (
                  <>
                    <button
                      type="button"
                      onClick={handleResync}
                      disabled={isResyncActionBusy}
                      className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium text-xs flex items-center gap-2 transition"
                    >
                      <RefreshCw
                        className={`w-4 h-4 ${isSyncAnimating ? 'animate-spin' : ''}`}
                      />
                      {isSyncAnimating ? 'Đang đồng bộ...' : 'Đồng bộ ngay'}
                    </button>
                    <button
                      type="button"
                      onClick={handleAuth}
                      disabled={isAuthActionBusy}
                      className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 font-medium text-xs flex items-center gap-2 transition"
                    >
                      <LogOut className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                      {isAuthBusy ? 'Đang xử lý...' : 'Đăng xuất'}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={handleAuth}
                    disabled={isAuthActionBusy}
                    className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium text-xs flex items-center gap-2 transition"
                  >
                    <LogIn className="w-4 h-4" />
                    {isAuthBusy ? 'Đang xử lý...' : 'Đăng nhập bằng Google'}
                  </button>
                )}
              </div>
            )}
          </section>

          <hr className="border-slate-200 dark:border-slate-800" />

          {/* Backup & Restore */}
          <section className="space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                Sao lưu & Khôi phục
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Tải về một bản sao lưu để cất giữ riêng hoặc khôi phục lại sổ từ vựng bất cứ lúc nào.
              </p>
            </div>

            <div className="flex flex-wrap gap-3">
              <button
                type="button"
                onClick={handleExport}
                className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 font-medium text-xs flex items-center gap-2 transition"
              >
                <Download className="w-4 h-4 text-indigo-500" />
                Tải bản sao lưu
              </button>

              <label className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 font-medium text-xs flex items-center gap-2 cursor-pointer transition">
                <Upload className="w-4 h-4 text-emerald-500" />
                Khôi phục từ file
                <input type="file" accept=".json" onChange={handleImport} className="hidden" />
              </label>
            </div>

            {statusMessage && (
              <div
                role={statusMessage.type === 'error' ? 'alert' : 'status'}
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

          {/* Storage Reassurance Note */}
          {effectiveAuthUser ? (
            <div className="p-3.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/80 dark:border-indigo-900/50 text-indigo-800 dark:text-indigo-200 flex items-start gap-3">
              <ShieldCheck className="w-4 h-4 text-indigo-600 dark:text-indigo-400 mt-0.5 shrink-0" />
              <p className="text-xs">
                Sổ từ vựng của bạn luôn được lưu an toàn trên đám mây và sẵn sàng học cả khi không có mạng.
              </p>
            </div>
          ) : (
            <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/40 flex items-start gap-3">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 mt-0.5 shrink-0" />
              <p className="text-xs text-amber-800 dark:text-amber-300">
                Dữ liệu hiện đang lưu trên trình duyệt này. Bạn nên định kỳ tải bản sao lưu để tránh thất lạc tiến độ học.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
