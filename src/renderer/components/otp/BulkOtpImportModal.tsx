import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import jsQR from 'jsqr';
import Modal from '../ui/Modal';
import { useTranslation } from '../../i18n/useTranslation';
import {
  isOtpauthMigrationUri,
  parseOtpauthMigrationUri,
  type ParsedMigrationAccount,
  type ParsedOtpauthMigration,
} from '../../../shared/parseOtpauthMigration';
import type { BulkOtpImportEntry, Folder, Item } from '../../../shared/types';

interface BulkOtpImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImported?: () => void;
}

/**
 * One row in the review step. `secret` lives only in this component state;
 * it is never rendered, logged, or persisted, and the whole state is wiped
 * on close / submit / unmount.
 */
interface ReviewRow {
  key: string;
  issuer: string;
  account: string;
  title: string;
  username: string;
  secret: string;
  period: number;
  digits: 6 | 8;
  algorithm: 'SHA1' | 'SHA256' | 'SHA512';
  supported: boolean;
  unsupportedReason?: ParsedMigrationAccount['unsupportedReason'];
  mode: 'create' | 'attach';
  targetItemId?: string;
  selected: boolean;
}

function flattenFolders(folders: Folder[], prefix = ''): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  for (const folder of folders) {
    out.push({ id: folder.id, label: `${prefix}${folder.name}` });
    if (folder.children && folder.children.length > 0) {
      out.push(...flattenFolders(folder.children, `${prefix}${folder.name} / `));
    }
  }
  return out;
}

function toReviewRow(account: ParsedMigrationAccount): ReviewRow {
  const title = account.issuer || account.account || account.name || '2FA';
  return {
    key: `${account.issuer}|${account.account}|${account.secret}`,
    issuer: account.issuer,
    account: account.account,
    title,
    username: account.account,
    secret: account.secret,
    period: 30,
    digits: account.digits,
    algorithm: account.algorithm,
    supported: account.supported,
    unsupportedReason: account.unsupportedReason,
    mode: 'create',
    selected: account.supported,
  };
}

/** Decode a QR image blob to its text payload (no OTP parsing here). */
async function decodeQrTextFromBlob(blob: Blob): Promise<string | null> {
  const dataUrl = await new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string) ?? null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
  if (!dataUrl) return null;

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          resolve(null);
          return;
        }
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        ctx.drawImage(img, 0, 0);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imageData.data, canvas.width, canvas.height);
        resolve(code?.data ?? null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export default function BulkOtpImportModal({
  isOpen,
  onClose,
  onImported,
}: BulkOtpImportModalProps): React.ReactElement {
  const { t } = useTranslation();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [uriInput, setUriInput] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);
  const [rows, setRows] = useState<ReviewRow[]>([]);
  const [batchInfo, setBatchInfo] = useState<{ index: number; size: number } | null>(null);
  const [folders, setFolders] = useState<Array<{ id: string; label: string }>>([]);
  const [targetFolderId, setTargetFolderId] = useState<string>('');
  const [attachCandidates, setAttachCandidates] = useState<Item[]>([]);
  const [importing, setImporting] = useState(false);
  const [resultSummary, setResultSummary] = useState<{
    created: number;
    attached: number;
    skipped: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const wipeAll = useCallback(() => {
    // SECURITY: drop every secret-bearing reference before leaving scope.
    setRows([]);
    setUriInput('');
    setParseError(null);
    setBatchInfo(null);
    setResultSummary(null);
    setImporting(false);
    setStep(1);
  }, []);

  const handleClose = useCallback(() => {
    wipeAll();
    onClose();
  }, [onClose, wipeAll]);

  // Wipe on unmount too (vault may lock while the modal is open).
  useEffect(() => {
    return () => {
      setRows([]);
      setUriInput('');
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;

    (async () => {
      try {
        const [folderResult, itemsResult] = await Promise.all([
          window.electron.folders.getTree(),
          window.electron.items.getAll(),
        ]);
        if (cancelled) return;
        if (folderResult?.success && Array.isArray(folderResult.data)) {
          const flat = flattenFolders(folderResult.data as Folder[]);
          setFolders(flat);
          setTargetFolderId((prev) => prev || flat[0]?.id || '');
        }
        if (itemsResult?.success && Array.isArray(itemsResult.data)) {
          setAttachCandidates(itemsResult.data as Item[]);
        }
      } catch {
        // Folder/item lists are only needed for smart matching; ignore failures.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  const attachableItems = useMemo(
    () => attachCandidates.filter((item) => !item.otpSecretEncrypted),
    [attachCandidates],
  );

  const suggestAttachTarget = useCallback(
    (row: ReviewRow): string | undefined => {
      const matches = (item: Item) => {
        const title = item.title.toLowerCase();
        const username = (item.username ?? '').toLowerCase();
        const issuer = row.issuer.toLowerCase();
        const account = row.account.toLowerCase();
        return (
          (issuer.length > 0 && title.includes(issuer)) ||
          (account.length > 0 && username === account) ||
          (account.length > 0 && title.includes(account))
        );
      };
      return attachableItems.find(matches)?.id;
    },
    [attachableItems],
  );

  const addParsedPayload = useCallback(
    (parsed: ParsedOtpauthMigration) => {
      setRows((prev) => {
        const seen = new Set(prev.map((r) => r.key));
        const next = [...prev];
        for (const account of parsed.entries) {
          const row = toReviewRow(account);
          if (!row.supported) {
            // Unsupported rows still show in preview (always disabled).
            next.push(row);
            continue;
          }
          if (seen.has(row.key)) continue; // dedupe identical re-scans
          seen.add(row.key);

          // Smart Matching: suggest attaching to an existing item without OTP.
          const suggestedId = suggestAttachTarget(row);
          if (suggestedId) {
            row.mode = 'attach';
            row.targetItemId = suggestedId;
          }
          next.push(row);
        }
        return next;
      });

      if (parsed.batchSize > 1) {
        setBatchInfo({ index: parsed.batchIndex, size: parsed.batchSize });
      } else {
        setBatchInfo(null);
      }
      setParseError(null);
      setStep(2);
    },
    [suggestAttachTarget],
  );

  const handleUriText = useCallback(
    (text: string) => {
      const candidate = text.trim();
      if (!isOtpauthMigrationUri(candidate)) {
        setParseError(t('otp.bulkImport.errorNotMigrationUri'));
        return;
      }
      const parsed = parseOtpauthMigrationUri(candidate);
      if (!parsed) {
        setParseError(t('otp.bulkImport.errorInvalidPayload'));
        return;
      }
      addParsedPayload(parsed);
    },
    [addParsedPayload, t],
  );

  const handleImageBlob = useCallback(
    async (blob: Blob) => {
      const text = await decodeQrTextFromBlob(blob);
      if (!text) {
        setParseError(t('otp.bulkImport.errorNoQrFound'));
        return;
      }
      handleUriText(text);
    },
    [handleUriText, t],
  );

  // Paste image or migration URI while the modal is open.
  useEffect(() => {
    if (!isOpen) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (items) {
        for (const item of Array.from(items)) {
          if (item.type.startsWith('image/')) {
            const blob = item.getAsFile();
            if (blob) {
              e.preventDefault();
              void handleImageBlob(blob);
            }
            return;
          }
        }
      }
      const text = e.clipboardData?.getData('text/plain');
      if (text && isOtpauthMigrationUri(text)) {
        e.preventDefault();
        handleUriText(text);
      }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [isOpen, handleImageBlob, handleUriText]);

  const selectedRows = useMemo(() => rows.filter((r) => r.selected && r.supported), [rows]);

  const updateRow = useCallback((key: string, patch: Partial<ReviewRow>) => {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }, []);

  const handleImport = useCallback(async () => {
    if (selectedRows.length === 0) return;
    setImporting(true);
    try {
      const entries: BulkOtpImportEntry[] = selectedRows.map((row) => ({
        mode: row.mode,
        targetItemId: row.mode === 'attach' ? row.targetItemId : undefined,
        title: row.title,
        username: row.username || undefined,
        secret: row.secret,
        period: row.period,
        digits: row.digits,
        algorithm: row.algorithm,
      }));

      const result = await window.electron.otp.bulkImport({
        targetFolderId: targetFolderId || null,
        entries,
      });

      if (!result?.success || !result.data) {
        setParseError(result?.error || t('otp.bulkImport.errorImportFailed'));
        return;
      }

      setResultSummary({
        created: result.data.createdCount,
        attached: result.data.attachedCount,
        skipped: result.data.skippedCount,
      });
      setStep(3);
      onImported?.();
    } catch {
      setParseError(t('otp.bulkImport.errorImportFailed'));
    } finally {
      // SECURITY: Wipe sensitive material before leaving scope (main also wipes).
      setRows([]);
      setUriInput('');
      setImporting(false);
    }
  }, [selectedRows, targetFolderId, onImported, t]);

  const unsupportedLabel = (reason?: ParsedMigrationAccount['unsupportedReason']): string => {
    if (reason === 'hotp') return t('otp.bulkImport.unsupportedHotp');
    if (reason === 'md5') return t('otp.bulkImport.unsupportedMd5');
    return t('otp.bulkImport.unsupportedEmptySecret');
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      className="max-w-2xl"
      ariaLabel={t('otp.bulkImport.title')}
      closeOnOverlayClick={!importing}
    >
      <div className="max-h-[85vh] overflow-y-auto p-6">
        <div className="mb-1 flex items-start justify-between">
          <h3 className="text-lg font-semibold text-surface-900 dark:text-surface-50">
            {t('otp.bulkImport.title')}
          </h3>
          <button
            type="button"
            onClick={handleClose}
            disabled={importing}
            aria-label={t('otp.bulkImport.cancel')}
            className="rounded-lg p-1.5 text-surface-500 transition-colors hover:bg-surface-100 disabled:opacity-50 dark:hover:bg-surface-700"
          >
            ×
          </button>
        </div>
        <p className="mb-4 text-sm text-surface-500 dark:text-surface-400">
          {t('otp.bulkImport.description')}
        </p>

        {parseError && (
          <div
            role="alert"
            className="border-danger-200 dark:border-danger-900/30 dark:bg-danger-900/10 mb-4 rounded-lg border bg-danger-50 p-3"
          >
            <p className="text-xs text-danger-600 dark:text-danger-400">{parseError}</p>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            <div
              className="flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-surface-300 bg-surface-50 p-8 transition-colors hover:border-accent-500 dark:border-surface-700 dark:bg-surface-800/50"
              role="button"
              tabIndex={0}
              aria-label={t('otp.bulkImport.dropZoneAria')}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const file = e.dataTransfer.files?.[0];
                if (file && file.type.startsWith('image/')) {
                  void handleImageBlob(file);
                }
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                aria-hidden="true"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImageBlob(file);
                  e.target.value = '';
                }}
              />
              <p className="text-sm font-medium text-surface-700 dark:text-surface-300">
                {t('otp.bulkImport.dropText')}
              </p>
              <p className="mt-1 text-xs text-surface-400">{t('otp.bulkImport.pasteHint')}</p>
            </div>

            <div className="space-y-2">
              <label
                htmlFor="bulk-otp-uri-input"
                className="block text-xs font-medium text-surface-600 dark:text-surface-400"
              >
                {t('otp.bulkImport.uriLabel')}
              </label>
              <textarea
                id="bulk-otp-uri-input"
                value={uriInput}
                onChange={(e) => setUriInput(e.target.value)}
                placeholder={t('otp.bulkImport.uriPlaceholder')}
                rows={3}
                autoComplete="off"
                spellCheck={false}
                className="w-full rounded-lg border border-surface-200 bg-white px-3 py-2 font-mono text-xs text-surface-800 outline-none focus:border-accent-500 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={!uriInput.trim()}
                  onClick={() => handleUriText(uriInput)}
                  className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t('otp.bulkImport.parseUri')}
                </button>
              </div>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            {batchInfo && (
              <div className="flex items-center justify-between rounded-lg bg-accent-50 px-3 py-2 dark:bg-accent-900/20">
                <p className="text-xs font-medium text-accent-700 dark:text-accent-300">
                  {t('otp.bulkImport.batchProgress', {
                    current: batchInfo.index + 1,
                    total: batchInfo.size,
                  })}
                </p>
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="rounded-md border border-accent-200 px-2.5 py-1 text-xs font-medium text-accent-700 transition-colors hover:bg-accent-100 dark:border-accent-800 dark:text-accent-300 dark:hover:bg-accent-900/40"
                >
                  {t('otp.bulkImport.scanNext')}
                </button>
              </div>
            )}

            <div className="space-y-2">
              <label
                htmlFor="bulk-otp-folder"
                className="block text-xs font-medium text-surface-600 dark:text-surface-400"
              >
                {t('otp.bulkImport.targetFolder')}
              </label>
              <select
                id="bulk-otp-folder"
                value={targetFolderId}
                onChange={(e) => setTargetFolderId(e.target.value)}
                className="w-full rounded-lg border border-surface-200 bg-white px-3 py-2 text-sm text-surface-800 outline-none focus:border-accent-500 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200"
              >
                {folders.map((folder) => (
                  <option key={folder.id} value={folder.id}>
                    {folder.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="max-h-80 space-y-2 overflow-y-auto">
              {rows.map((row) => (
                <div
                  key={row.key}
                  className="flex items-start gap-3 rounded-xl border border-surface-200 bg-surface-50 p-3 dark:border-surface-700 dark:bg-surface-800/50"
                >
                  <input
                    type="checkbox"
                    checked={row.selected}
                    disabled={!row.supported}
                    onChange={(e) => updateRow(row.key, { selected: e.target.checked })}
                    aria-label={row.title}
                    className="mt-1 h-4 w-4 shrink-0 accent-accent-600"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-surface-800 dark:text-surface-200">
                      {row.title}
                    </p>
                    {row.account && (
                      <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                        {row.account}
                      </p>
                    )}
                    {!row.supported ? (
                      <p className="mt-1 text-xs font-medium text-warning-600 dark:text-warning-400">
                        {unsupportedLabel(row.unsupportedReason)}
                      </p>
                    ) : (
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <select
                          value={row.mode}
                          onChange={(e) =>
                            updateRow(row.key, {
                              mode: e.target.value as 'create' | 'attach',
                              targetItemId:
                                e.target.value === 'attach' ? row.targetItemId : undefined,
                            })
                          }
                          aria-label={t('otp.bulkImport.modeLabel')}
                          className="rounded-md border border-surface-200 bg-white px-2 py-1 text-xs text-surface-700 outline-none focus:border-accent-500 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200"
                        >
                          <option value="create">{t('otp.bulkImport.modeCreate')}</option>
                          <option value="attach">{t('otp.bulkImport.modeAttach')}</option>
                        </select>
                        {row.mode === 'attach' && (
                          <select
                            value={row.targetItemId ?? ''}
                            onChange={(e) =>
                              updateRow(row.key, { targetItemId: e.target.value || undefined })
                            }
                            aria-label={t('otp.bulkImport.attachTargetLabel')}
                            className="min-w-0 flex-1 rounded-md border border-surface-200 bg-white px-2 py-1 text-xs text-surface-700 outline-none focus:border-accent-500 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200"
                          >
                            <option value="">{t('otp.bulkImport.attachTargetPlaceholder')}</option>
                            {attachableItems.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.title}
                                {item.username ? ` (${item.username})` : ''}
                              </option>
                            ))}
                          </select>
                        )}
                        <span className="text-[11px] text-surface-400">
                          {row.algorithm} · {row.digits} digits
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {rows.length === 0 && (
                <p className="py-6 text-center text-sm text-surface-400">
                  {t('otp.bulkImport.noAccounts')}
                </p>
              )}
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg border border-surface-200 px-4 py-2 text-sm font-medium text-surface-600 transition-colors hover:bg-surface-100 dark:border-surface-600 dark:text-surface-300 dark:hover:bg-surface-700"
              >
                {t('otp.bulkImport.cancel')}
              </button>
              <button
                type="button"
                disabled={
                  importing ||
                  selectedRows.length === 0 ||
                  selectedRows.some((r) => r.mode === 'attach' && !r.targetItemId)
                }
                onClick={() => void handleImport()}
                className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {importing
                  ? t('otp.bulkImport.importing')
                  : t('otp.bulkImport.importButton', { count: selectedRows.length })}
              </button>
            </div>
          </div>
        )}

        {step === 3 && resultSummary && (
          <div className="space-y-4">
            <div className="notion-empty-state">
              <div className="notion-empty-state-icon">✅</div>
              <p className="notion-empty-state-title">{t('otp.bulkImport.resultTitle')}</p>
              <p className="notion-empty-state-description">
                {t('otp.bulkImport.resultSummary', {
                  created: resultSummary.created,
                  attached: resultSummary.attached,
                  skipped: resultSummary.skipped,
                })}
              </p>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg bg-accent-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-accent-700"
              >
                {t('otp.bulkImport.done')}
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
