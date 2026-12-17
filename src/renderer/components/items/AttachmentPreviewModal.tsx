import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Attachment, AttachmentPreviewPayload } from '../../../shared/types';
import { ATTACHMENT_PREVIEW_LIMITS } from '../../../shared/constants';
import Modal from '../ui/Modal';
import { useSecureClipboard } from '../../hooks/useSecureClipboard';
import { useTranslation } from '../../i18n/useTranslation';
import { useAuthStore } from '../../stores/authStore';

export interface AttachmentPreviewModalProps {
  attachment: Attachment;
  onClose: () => void;
}

function decodeBase64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isTextPreviewMime(mimeType: string): boolean {
  return (ATTACHMENT_PREVIEW_LIMITS.PREVIEWABLE_TEXT_MIMES as readonly string[]).includes(mimeType);
}

function isImagePreviewMime(mimeType: string): boolean {
  return (ATTACHMENT_PREVIEW_LIMITS.PREVIEWABLE_IMAGE_MIMES as readonly string[]).includes(
    mimeType,
  );
}

/**
 * In-app preview for a decrypted attachment.
 *
 * SECURITY: The plaintext arrives once over IPC as base64, is wrapped
 * in a Blob ObjectURL (images/PDF) or decoded into React state (text),
 * and is destroyed on close, unmount, and vault lock: the ObjectURL is
 * revoked, the decoded byte copy is zeroed, and the text state dropped.
 * Text is rendered through React escaping only — never innerHTML.
 */
export default function AttachmentPreviewModal({
  attachment,
  onClose,
}: AttachmentPreviewModalProps): React.ReactElement {
  const { t } = useTranslation();
  const { copySecure } = useSecureClipboard();
  const authStatus = useAuthStore((state) => state.status);

  const [payload, setPayload] = useState<AttachmentPreviewPayload | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [textContent, setTextContent] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);

  const objectUrlRef = useRef<string | null>(null);
  const bytesRef = useRef<Uint8Array<ArrayBuffer> | null>(null);

  const cleanupPreview = useCallback(() => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    if (bytesRef.current) {
      bytesRef.current.fill(0);
      bytesRef.current = null;
    }
    setObjectUrl(null);
    setTextContent('');
    setPayload(null);
  }, []);

  const handleClose = useCallback(() => {
    cleanupPreview();
    onClose();
  }, [cleanupPreview, onClose]);

  useEffect(() => {
    let cancelled = false;

    async function loadPreview(): Promise<void> {
      try {
        const result = await window.electron.files.preview(attachment.id);
        if (cancelled) return;
        if (!result.success || !result.data) {
          setHasError(true);
          setIsLoading(false);
          return;
        }

        const data = result.data;
        const bytes = decodeBase64ToBytes(data.dataBase64);
        bytesRef.current = bytes;

        if (isTextPreviewMime(data.mimeType)) {
          setTextContent(new TextDecoder().decode(bytes));
        } else {
          const url = URL.createObjectURL(new Blob([bytes], { type: data.mimeType }));
          objectUrlRef.current = url;
          setObjectUrl(url);
        }

        setPayload(data);
        setIsLoading(false);
      } catch {
        if (!cancelled) {
          setHasError(true);
          setIsLoading(false);
        }
      }
    }

    void loadPreview();

    return () => {
      cancelled = true;
      cleanupPreview();
    };
  }, [attachment.id, cleanupPreview]);

  // SECURITY: Destroy the preview immediately when the vault locks or
  // switches, so decrypted content cannot outlive the unlocked session.
  useEffect(() => {
    if (authStatus !== 'unlocked') {
      cleanupPreview();
      onClose();
    }
  }, [authStatus, cleanupPreview, onClose]);

  const mimeType = payload?.mimeType ?? '';
  const showImage = payload !== null && isImagePreviewMime(mimeType) && objectUrl !== null;
  const showPdf =
    payload !== null &&
    mimeType === ATTACHMENT_PREVIEW_LIMITS.PREVIEWABLE_PDF_MIME &&
    objectUrl !== null;
  const showText = payload !== null && isTextPreviewMime(mimeType);

  return (
    <Modal
      isOpen
      onClose={handleClose}
      position="center"
      className="max-w-3xl"
      ariaLabel={t('attachmentPreview.title')}
    >
      <div className="space-y-4 p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="truncate text-base font-semibold text-surface-900 dark:text-surface-50">
              {attachment.fileName}
            </h3>
            <p className="mt-0.5 truncate text-xs text-surface-400">
              {t('attachmentPreview.title')}
            </p>
          </div>
          <button
            type="button"
            className="rounded-lg p-1.5 text-surface-400 transition-colors hover:bg-surface-100 hover:text-surface-600 dark:hover:bg-surface-700 dark:hover:text-surface-300"
            onClick={handleClose}
            aria-label={t('attachmentPreview.close')}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {isLoading ? (
          <p className="text-sm text-surface-400">{t('attachmentPreview.loading')}</p>
        ) : hasError || payload === null ? (
          <p className="text-sm text-danger-500">{t('attachmentPreview.error')}</p>
        ) : showImage ? (
          <img
            src={objectUrl ?? undefined}
            alt={attachment.fileName}
            className="mx-auto max-h-[65vh] w-auto object-contain"
          />
        ) : showPdf ? (
          <object
            data={objectUrl ?? undefined}
            type="application/pdf"
            className="h-[65vh] w-full"
            aria-label={attachment.fileName}
          >
            <p className="text-sm text-surface-400">{t('attachmentPreview.unsupported')}</p>
          </object>
        ) : showText ? (
          <div className="space-y-3">
            <pre className="notion-scrollbar max-h-[60vh] select-text overflow-auto whitespace-pre-wrap rounded-lg border border-surface-200 bg-surface-50 p-3 text-xs text-surface-700 dark:border-surface-700 dark:bg-surface-800 dark:text-surface-200">
              {textContent}
            </pre>
            <div className="flex justify-end">
              <button
                type="button"
                className="notion-button h-9 text-sm"
                onClick={() => {
                  void copySecure(textContent, 'other');
                }}
              >
                {t('attachmentPreview.copy')}
              </button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-surface-400">{t('attachmentPreview.unsupported')}</p>
        )}
      </div>
    </Modal>
  );
}
