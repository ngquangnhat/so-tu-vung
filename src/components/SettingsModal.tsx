import React, { useState, useEffect } from 'react';
import { X, Key, Download, Upload, AlertTriangle, Cloud, LogIn, LogOut, RefreshCw } from 'lucide-react';
import { exportCardsToJson, importCardsFromJson } from '../services/db';
import { getErrorMessage } from '../types/card';
import { isSyncConfigured } from '../services/syncConfig';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDataChanged: () => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({ isOpen, onClose, onDataChanged }) => {
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [syncInfo, setSyncInfo] = useState<{ state: string; message: string; lastSync: string | null; remoteCount: number; localCount: number; projectId: string; verifiedRemoteCount: number | null; dataUrl: string } | null>(null);

  useEffect(() => {
    if (isOpen) {
      setStatusMessage(null);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !isSyncConfigured) return;
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;
    import('../services/sync')
      .then((sync) => {
        if (cancelled) return;
        const offUser = sync.onUserChange((user) => setUserEmail(user ? user.email ?? user.uid : null));
        const offStatus = sync.onSyncStatus(setSyncInfo);
        unsubscribe = () => {
          offUser();
          offStatus();
        };
      })
      .catch((err: unknown) => setStatusMessage({ type: 'error', text: 'Không tải được đồng bộ: ' + getErrorMessage(err) }));
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleAuth = async () => {
    setAuthBusy(true);
    try {
      const sync = await import('../services/sync');
      if (userEmail) {
        await sync.signOutUser();
        setStatusMessage({ type: 'success', text: 'Đã đăng xuất. Từ vựng vẫn còn trên máy này.' });
      } else {
        await sync.signInWithGoogle();
        setStatusMessage({ type: 'success', text: 'Đã đăng nhập. Từ vựng sẽ tự đồng bộ giữa các thiết bị.' });
      }
    } catch (error: unknown) {
      setStatusMessage({ type: 'error', text: 'Lỗi đăng nhập: ' + getErrorMessage(error) });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleResync = async () => {
    setAuthBusy(true);
    try {
      const sync = await import('../services/sync');
      await sync.resyncNow();
    } finally {
      setAuthBusy(false);
    }
  };

  const handleExport = async () => {
    try {
      const json = await exportCardsToJson();
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `so-tu-vung-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      setStatusMessage({ type: 'success', text: 'Đã xuất file sao lưu thành công!' });
    } catch (error: unknown) {
      setStatusMessage({ type: 'error', text: 'Lỗi xuất dữ liệu: ' + getErrorMessage(error) });
    }
  };

  const handleImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();

    reader.onload = async (event) => {
      try {
        const text = typeof event.target?.result === 'string' ? event.target.result : '';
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
    e.target.value = '';
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-fadeIn">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden transition-colors">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <Key className="w-5 h-5 text-indigo-500" />
            <h2 className="font-bold text-slate-900 dark:text-white text-base">Cài Đặt Ứng Dụng</h2>
          </div>
          <button
            onClick={onClose}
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
                  : userEmail
                  ? `Đang đăng nhập: ${userEmail}. Từ vựng và tiến độ tự đồng bộ giữa các thiết bị, kể cả khi học offline.`
                  : 'Đăng nhập bằng Google để tự đồng bộ từ vựng giữa điện thoại và máy tính. Từ vựng hiện có trên máy sẽ được chuyển lên tài khoản.'}
              </p>
            </div>
            {isSyncConfigured && (
              <button
                onClick={handleAuth}
                disabled={authBusy}
                className="px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium text-xs flex items-center gap-2 transition"
              >
                {userEmail ? <LogOut className="w-4 h-4" /> : <LogIn className="w-4 h-4" />}
                {authBusy ? 'Đang xử lý...' : userEmail ? 'Đăng xuất' : 'Đăng nhập bằng Google'}
              </button>
            )}
            {isSyncConfigured && userEmail && syncInfo && (
              <div className="space-y-2">
                <div
                  className={`p-3 rounded-xl text-xs font-medium border ${
                    syncInfo.state === 'error'
                      ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                      : 'bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                  }`}
                >
                  {syncInfo.state === 'error'
                    ? `Lỗi đồng bộ: ${syncInfo.message}`
                    : syncInfo.state === 'syncing'
                    ? 'Đang đồng bộ...'
                    : syncInfo.lastSync
                    ? `Đã đồng bộ lúc ${new Date(syncInfo.lastSync).toLocaleTimeString('vi-VN')}. Trên máy: ${syncInfo.localCount} thẻ, trên đám mây lúc kết nối: ${syncInfo.remoteCount} thẻ.${
                        syncInfo.verifiedRemoteCount !== null ? ` Kiểm tra lại từ máy chủ: ${syncInfo.verifiedRemoteCount} thẻ.` : ''
                      } Project: ${syncInfo.projectId}.`
                    : 'Chưa đồng bộ lần nào.'}
                </div>
                {syncInfo.dataUrl && (
                  <a
                    href={syncInfo.dataUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="block text-xs text-indigo-600 dark:text-indigo-400 hover:underline"
                  >
                    Mở dữ liệu của tài khoản này trong Firebase Console
                  </a>
                )}
                <button
                  onClick={handleResync}
                  disabled={authBusy}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 text-slate-700 dark:text-slate-200 font-medium text-xs flex items-center gap-2 transition"
                >
                  <RefreshCw className="w-4 h-4 text-indigo-500" /> Đồng bộ ngay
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
                className={`p-3 rounded-xl text-xs font-medium border ${
                  statusMessage.type === 'success'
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
