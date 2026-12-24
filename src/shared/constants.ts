import type { UrlMatchMode } from './types';

export const APP_NAME = 'SecurePass Manager';
export const APP_VERSION = '0.1.0';

export const DEFAULT_AUTO_LOCK_TIME = 5 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 4;
export const MAX_PASSWORD_LENGTH = 128;
export const DEFAULT_PASSWORD_LENGTH = 20;

export const PASSWORD_HEALTH_WEAK_THRESHOLD = 12;
export const PASSWORD_HEALTH_OLD_DAYS = 90;

export const TRASH_AUTO_PURGE_DAYS = 30;
export const TRASH_RESTORE_FALLBACK_FOLDER_NAME = 'Restored Items';

export const SIDEBAR_WIDTH = 260;
export const SIDEBAR_COLLAPSED_WIDTH = 56;
export const QUICK_FIND_MAX_RESULTS = 20;

/** Konfigurasi Command Palette QuickFind (`Cmd+K`, v0.14.0 Fase 1). */
export const QUICK_FIND_CONFIG = {
  /** Prefix eksplisit untuk masuk ke mode Command-only di QuickFind. */
  COMMAND_PREFIX: '>',
  /** Batas maksimum item hasil pencarian + command yang ditampilkan bersamaan. */
  MAX_VISIBLE_COMMANDS: 12,
} as const;

/** Valid per-item URL match strategies (v0.15.0 Fase 2). */
export const URL_MATCH_MODES: readonly UrlMatchMode[] = [
  'base_domain',
  'host',
  'host_port',
  'exact',
  'never',
] as const;

export const DEFAULT_URL_MATCH_MODE: UrlMatchMode = 'base_domain';

/** Konfigurasi side-by-side duplicate login merge (v0.15.0 Fase 3). */
export const DUPLICATE_MERGE_CONFIG = {
  MIN_ITEMS: 2,
  MAX_ITEMS: 10,
} as const;

export const MAX_FIELD_LENGTHS = {
  FOLDER_NAME: 100,
  ITEM_TITLE: 255,
  USERNAME: 500,
  PASSWORD: 4096,
  URL: 2048,
  NOTES: 100000,
  TAG_NAME: 50,
  MAX_TAGS_PER_ITEM: 10,
  VAULT_NAME: 100,
  VAULT_DESCRIPTION: 500,
} as const;

export const VAULT_REGISTRY_VERSION = 1;

/** Current version of the KDF metadata format.
 *  v1: Flat-format KDF params (kdfIterations, kdfMemory, kdfParallelism).
 *      Absence of this field implies legacy pre-v1 format (same layout).
 *  v2: Adds migratedAt timestamp for Argon2id migration audit trail.
 *  v3: Envelope Encryption (wrappedDek + optional recoveryKeySlot + vaultFormatVersion).
 */
export const KDF_VERSION = 3;

/** Full-DB Encryption binary envelope constants (Fitur 1) */
export const DB_ENVELOPE = {
  MAGIC: 'SPDB',
  VERSION: 1,
  HEADER_BYTES: 34, // 4B magic + 1B version + 1B flags + 12B iv + 16B authTag
  SQLITE_MAGIC: 'SQLite format 3\0',
} as const;

/** Recovery Key format (Fitur 2) */
export const RECOVERY_KEY_CONFIG = {
  KEY_BYTES: 32, // 256-bit entropy
  GROUP_SIZE: 4, // Formatted as XXXX-XXXX-... (Crockford Base32)
} as const;

/** Scheduled Auto-Backup defaults (Fitur 3) */
export const AUTO_BACKUP_DEFAULTS = {
  ENABLED: true,
  FREQUENCY: 'daily' as const, // 'on_lock' | 'daily' | 'weekly'
  MAX_SNAPSHOTS: 7,
  MIN_SNAPSHOTS: 1,
  MAX_SNAPSHOTS_LIMIT: 50,
  VALID_FREQUENCIES: ['on_lock', 'daily', 'weekly'] as const,
} as const;

/** Batas verifikasi snapshot .spmv (v0.14.0 Fase 2). */
export const SNAPSHOT_VERIFY_CONFIG = {
  /** Batas ukuran maksimum file .spmv yang dibaca untuk verifikasi (100 MB). */
  MAX_SNAPSHOT_FILE_BYTES: 100 * 1024 * 1024,
} as const;

/** In-Memory Search Index limits (Fitur 4) */
export const SEARCH_INDEX_LIMITS = {
  MAX_NOTE_INDEX_CHARS: 50_000,
  MAX_SNIPPET_LENGTH: 120,
  MAX_RESULTS: 30,
} as const;

/** RFC 6238 OTP default values */
export const OTP_DEFAULTS = {
  PERIOD: 30,
  DIGITS: 6,
  ALGORITHM: 'SHA1',
} as const;

/** Valid TOTP period values in seconds */
export const OTP_VALID_PERIODS = [30, 60] as const;

/** Valid TOTP digit lengths */
export const OTP_VALID_DIGITS = [6, 8] as const;

/** Maximum number of item IDs accepted in one otp:generateBatch request (v0.7.0). */
export const OTP_BATCH_MAX_ITEMS = 100;

/** Whitelist regex for tag color (#RRGGBB) to prevent CSS/style injection (v0.7.0). */
export const TAG_HEX_COLOR_REGEX = /^#[0-9a-fA-F]{6}$/;

/** Valid HMAC algorithms per RFC 6238 */
export const OTP_VALID_ALGORITHMS = ['SHA1', 'SHA256', 'SHA512'] as const;

/** Union type of valid TOTP algorithms */
export type TotpAlgorithm = (typeof OTP_VALID_ALGORITHMS)[number];

// ---------------------------------------------------------------------------
// Browser Extension Security
// ---------------------------------------------------------------------------

/** Browser extension origin prefixes by browser. */
export const EXTENSION_ORIGIN_PREFIXES = {
  chrome: 'chrome-extension://',
  firefox: 'moz-extension://',
  edge: 'chrome-extension://',
} as const;

/**
 * Whitelisted browser extension IDs.
 *
 * Only extensions with these IDs are authorized to communicate with the host.
 * In production, these are the published Chrome Web Store / Firefox Add-on IDs.
 * For development, add the unpacked extension ID here.
 *
 * Format: bare ID (e.g. "abcdefghijklmnopabcdefghijklmnop") or
 *         full origin (e.g. "chrome-extension://abcdefghijklmnop/").
 */
export const ALLOWED_EXTENSION_IDS: readonly string[] = [
  // Production Chrome Web Store ID (replace with actual published ID)
  'securepass-chrome-extension-placeholder',
  // Production Firefox Add-on ID
  'securepass-firefox-extension-placeholder',
];

/** Maximum age of a handshake initiation message in milliseconds (30 seconds). */
export const HANDSHAKE_INIT_MAX_AGE_MS = 30_000;

/** Extension validation error messages. */
export const EXTENSION_ERRORS = {
  UNAUTHORIZED: 'Extension ID is not authorized. Check the whitelist configuration.',
  MISSING_EXTENSION_ID: 'Extension must provide its ID during handshake.',
  INVALID_EXTENSION_ID: 'Invalid extension ID format.',
} as const;

// ---------------------------------------------------------------------------
// Core Security & UX Enhancements (v0.2.0)
// ---------------------------------------------------------------------------

/** Secure clipboard auto-clear defaults. `0` in VALID_OPTIONS means disabled. */
export const CLIPBOARD_DEFAULTS = {
  AUTO_CLEAR_SECONDS: 45,
  VALID_OPTIONS: [0, 15, 30, 45, 60, 120] as const,
} as const;

/** Maximum number of archived password history entries retained per item. */
export const PASSWORD_HISTORY_MAX_ENTRIES = 20;

/** Limits for encrypted custom fields (Notion-like properties). */
export const CUSTOM_FIELD_LIMITS = {
  MAX_FIELDS_PER_ITEM: 30,
  MAX_LABEL_LENGTH: 100,
  MAX_VALUE_LENGTH: 10000,
} as const;

/** Have I Been Pwned range API configuration (k-anonymity, opt-in only). */
export const HIBP_CONFIG = {
  API_BASE_URL: 'https://api.pwnedpasswords.com/range/',
  REQUEST_TIMEOUT_MS: 10_000,
  MAX_CONCURRENCY: 5,
  USER_AGENT: 'SecurePassManager/0.2.0',
} as const;

// ---------------------------------------------------------------------------
// Core UX, Attachment Security, Background Lifecycle & Passphrase (v0.4.0)
// ---------------------------------------------------------------------------

/** Attachment in-memory preview limits (Fitur 1). SVG is deliberately excluded. */
export const ATTACHMENT_PREVIEW_LIMITS = {
  /** Maximum file size for in-memory preview (10 MB). */
  MAX_PREVIEW_BYTES: 10 * 1024 * 1024,
  PREVIEWABLE_IMAGE_MIMES: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const,
  PREVIEWABLE_TEXT_MIMES: [
    'text/plain',
    'text/markdown',
    'text/csv',
    'application/json',
    'application/xml',
  ] as const,
  PREVIEWABLE_PDF_MIME: 'application/pdf' as const,
} as const;

// ---------------------------------------------------------------------------
// Portable Vault, Bulk Operations & Home Overview (v0.5.0)
// ---------------------------------------------------------------------------

/** Konstanta layout Portable Vault Folder (Fitur 1) */
export const PORTABLE_VAULT = {
  META_MAGIC: 'SPMV_DIR',
  META_FORMAT_VERSION: 1,
  META_FILENAME: 'vault.meta.json',
  AUTH_FILENAME: 'vault.auth.json',
  DB_FILENAME: 'vault.db',
  ATTACHMENTS_DIRNAME: 'attachments',
  COVERS_DIRNAME: 'covers',
} as const;

// ---------------------------------------------------------------------------
// Portable Export v2, Live Sync Watcher (v0.6.0)
// ---------------------------------------------------------------------------

/** Konstanta Export .spm v2 yang dilindungi passphrase (Fitur 1) */
export const EXPORT_V2 = {
  FORMAT_VERSION: 2,
  AAD_PREFIX: 'SPM:v2:export',
  MIN_PASSPHRASE_LENGTH: 8,
  SALT_BYTES: 32,
} as const;

/** Konstanta Live External Sync Watcher (Fitur 2) */
export const SYNC_WATCHER = {
  DEBOUNCE_MS: 600,
  SELF_WRITE_GRACE_MS: 1500,
} as const;

/** Batas keamanan operasi massal (Fitur 3) */
export const BULK_OPERATION_LIMITS = {
  MAX_ITEMS_PER_BATCH: 500,
} as const;

// ---------------------------------------------------------------------------
// Unlock Throttling & Item Duplication (v0.8.0)
// ---------------------------------------------------------------------------

/**
 * Progressive exponential-backoff schedule (ms) after consecutive failed
 * unlock / recovery-key verification attempts per vault.
 * Index = consecutive failure count (1-based via Math.min).
 * Attempts 1–3: 0 ms (no delay, forgiving typos).
 * Attempt 4: 2 s, 5: 5 s, 6: 15 s, 7: 30 s, 8+: 60 s (cap).
 */
export const UNLOCK_THROTTLE_CONFIG = {
  FREE_ATTEMPTS: 3,
  BACKOFF_SCHEDULE_MS: [0, 0, 0, 2_000, 5_000, 15_000, 30_000, 60_000] as readonly number[],
  MAX_DELAY_MS: 60_000,
} as const;

/** Item duplication defaults (v0.8.0). */
export const ITEM_DUPLICATE_CONFIG = {
  COPY_SUFFIX: 'Copy',
  MAX_COPY_COUNTER: 100,
} as const;

/** Passphrase (Diceware / EFF wordlist) defaults (Fitur 5). */
export const PASSPHRASE_DEFAULTS = {
  MIN_WORDS: 3,
  MAX_WORDS: 10,
  DEFAULT_WORDS: 5,
  VALID_SEPARATORS: ['-', ' ', '.', '_', ''] as const,
  DEFAULT_SEPARATOR: '-' as const,
  DEFAULT_CAPITALIZE: true,
  DEFAULT_INCLUDE_NUMBER: true,
} as const;

// ---------------------------------------------------------------------------
// Credential & Secret Expiry Tracking + Scoped .spm v2 Export (v0.9.0)
// ---------------------------------------------------------------------------

/** Konfigurasi pelacakan kedaluwarsa kredensial & secret (v0.9.0). */
export const EXPIRY_TRACKING_CONFIG = {
  /** Jumlah hari menjelang tanggal kedaluwarsa untuk ditandai sebagai "expiring_soon". */
  SOON_THRESHOLD_DAYS: 30,
  /** Tahun terendah yang diterima parser tanggal kedaluwarsa (mencegah anomali parsing). */
  MIN_VALID_YEAR: 1970,
  /** Tahun tertinggi yang diterima parser tanggal kedaluwarsa. */
  MAX_VALID_YEAR: 2100,
} as const;

/** Konfigurasi Quick Picker untuk item non-login (v0.10.0 Fase 3). */
export const QUICK_PICKER_CUSTOM_FIELD_CONFIG = {
  /** Batas maksimum custom field yang ditampilkan per item di Quick Picker. */
  MAX_FIELDS_PER_ITEM: 30,
} as const;

/** Konfigurasi bulk 2FA import dari Google Authenticator (v0.10.0 Fase 4). */
export const BULK_OTP_IMPORT_CONFIG = {
  /** Batas maksimum akun TOTP dalam satu kali commit batch untuk mencegah payload abnormal. */
  MAX_ENTRIES_PER_IMPORT: 200,
  /** Batas panjang payload base64 URI otpauth-migration:// (64 KB). */
  MAX_MIGRATION_URI_LENGTH: 65_536,
} as const;

/** Konfigurasi bulk 2FA export ke format `otpauth-migration://` (v0.11.0 Fase 3). */
export const BULK_OTP_EXPORT_CONFIG = {
  /** Batas maksimum akun yang dapat diekspor dalam satu permintaan. */
  MAX_ENTRIES_PER_EXPORT: 200,
  /** Jumlah akun per QR batch (kompatibel Google Authenticator). */
  ACCOUNTS_PER_QR_BATCH: 10,
} as const;

/** Konfigurasi scoped / selective `.spm` v2 export (v0.9.0). */
export const SCOPED_EXPORT_CONFIG = {
  /** Batas wajar item terpilih pada mode scope 'items' untuk mencegah payload IPC abnormal. */
  MAX_SELECTED_ITEMS: 5_000,
} as const;

// ---------------------------------------------------------------------------
// Auto-Lock Watchdog, Optional Keyfile & Security Audit Log (v0.12.0)
// ---------------------------------------------------------------------------

/** Konfigurasi Main-Process Auto-Lock Watchdog (Fitur 1, v0.12.0) */
export const AUTO_LOCK_WATCHDOG_CONFIG = {
  /** Interval polling powerMonitor.getSystemIdleTime() di Main Process (ms). */
  POLL_INTERVAL_MS: 5_000,
  /** Interval lebih rapat saat sudah masuk fase warning (ms). */
  WARNING_POLL_INTERVAL_MS: 1_000,
  /** Ambang peringatan sebelum lock otomatis (ms). */
  WARNING_BEFORE_LOCK_MS: 30_000,
  /** Throttle minimum untuk heartbeat aktivitas dari Renderer (ms). */
  RENDERER_HEARTBEAT_THROTTLE_MS: 10_000,
} as const;

/** Konfigurasi Optional Keyfile 2FA (Fitur 3, v0.12.0) */
export const KEYFILE_CONFIG = {
  /** Ukuran minimum file keyfile (byte). File kosong ditolak. */
  MIN_FILE_BYTES: 1,
  /** Batas maksimum ukuran file keyfile untuk mencegah DoS memori (10 MB). */
  MAX_FILE_BYTES: 10 * 1024 * 1024,
  /** Ukuran entropi CSPRNG saat menghasilkan file .spkey baru (64 byte = 512 bit). */
  GENERATED_ENTROPY_BYTES: 64,
  /** Ekstensi default untuk keyfile buatan SecurePass Manager. */
  GENERATED_FILE_EXTENSION: '.spkey',
  /** HKDF info context untuk derivasi combined KEK. */
  HKDF_INFO: 'securepass-keyfile-kek-v1',
  /** Panjang fingerprint tampilan non-sensitif (hex chars). */
  FINGERPRINT_HEX_LENGTH: 8,
} as const;

/** Konfigurasi Vault Security Audit Log (Fitur 4, v0.12.0) */
export const SECURITY_AUDIT_LOG_CONFIG = {
  /** Kapasitas maksimum ring-buffer per vault. */
  MAX_ENTRIES: 500,
  /** Kapasitas maksimum buffer RAM untuk event pre-unlock per vault. */
  MAX_PRE_UNLOCK_BUFFER: 50,
  /** Batas default jumlah event yang dikembalikan ke UI. */
  DEFAULT_QUERY_LIMIT: 100,
  /** Batas maksimum panjang summary text. */
  MAX_SUMMARY_LENGTH: 200,
  /** Batas maksimum ukuran JSON metadata per event (bytes). */
  MAX_METADATA_BYTES: 1024,
} as const;

// ---------------------------------------------------------------------------
// Extension Pairing, Card Autofill & Persistent HIBP Cache (v0.13.0)
// ---------------------------------------------------------------------------

/** Konfigurasi interactive browser extension pairing (v0.13.0 Fase 0). */
export const EXTENSION_PAIRING_CONFIG = {
  /** Panjang kode verifikasi SAS (Short Authentication String) berbasis Crockford Base32. */
  SAS_CODE_LENGTH: 6,
  /** Timeout menunggu konfirmasi user di dialog pairing desktop (ms). */
  PAIRING_TIMEOUT_MS: 60_000,
  /** Maksimum klien extension trusted yang diizinkan per mesin. */
  MAX_TRUSTED_CLIENTS: 20,
  /** Maksimum permintaan pairing bersamaan yang mengantre. */
  MAX_PENDING_PAIRINGS: 3,
  /** Batas panjang label nama browser. */
  MAX_LABEL_LENGTH: 64,
} as const;

/** Konfigurasi credit card autofill pada browser extension (v0.13.0). */
export const CARD_AUTOFILL_CONFIG = {
  /** Batas maksimum kartu yang dikembalikan LIST_CARDS. */
  MAX_CARDS_LIST: 50,
  /** Panjang digit terakhir yang aman ditampilkan pada metadata-only list. */
  LAST4_LENGTH: 4,
} as const;

/** Key `settings` untuk cache status HIBP breach yang tersimpan terenkripsi di SPDB. */
export const HIBP_CACHE_KEY = 'hibp_breach_cache_v1';

// ---------------------------------------------------------------------------
// Local Usage Tracking, Masked Secret Notes & Cross-Vault Transfer (v0.16.0)
// ---------------------------------------------------------------------------

/** Konfigurasi pelacakan pemakaian lokal item (v0.16.0 Fase 1). */
export const USAGE_TRACKING_CONFIG = {
  DEFAULT_ENABLED: true,
  DEFAULT_DORMANT_DAYS: 365,
  MIN_DORMANT_DAYS: 90,
  MAX_DORMANT_DAYS: 1825,
  /** Debounce flush penulisan DB (ms) agar autofill/copy beruntun tidak menulis disk berulang. */
  FLUSH_DEBOUNCE_MS: 2000,
  /** Jendela dedup per item (ms) agar copy username + copy password dalam 1 login hanya dihitung 1 pemakaian. */
  DEDUP_WINDOW_MS: 10_000,
} as const;

/** Konfigurasi masked secret block pada Rich Text Notes (v0.16.0 Fase 2). */
export const SECRET_NOTE_CONFIG = {
  /** Atribut HTML yang diizinkan secara ketat untuk teks ter-mask di TipTap Notes. */
  DATA_ATTR: 'data-secret',
  DATA_VALUE: 'true',
  /** Durasi auto-re-mask (ms) setelah pengguna mengklik reveal pada span secret. */
  AUTO_HIDE_MS: 15_000,
} as const;

/** Konfigurasi copy/move item antar vault secara langsung (v0.16.0 Fase 3). */
export const CROSS_VAULT_TRANSFER_CONFIG = {
  MIN_ITEMS: 1,
  MAX_ITEMS: 50,
  DEFAULT_TARGET_FOLDER_NAME: 'Transferred Items',
} as const;

// ---------------------------------------------------------------------------
// Item Revision History, Zero-Knowledge WebDAV Sync & Search Operators (v0.17.0)
// ---------------------------------------------------------------------------

/** Konfigurasi item-level encrypted revision history (v0.17.0 Fase 2). */
export const ITEM_REVISION_CONFIG = {
  /** Maksimal revisi tersimpan per item (ring-buffer FIFO). */
  MAX_REVISIONS_PER_ITEM: 15,
  /** Jendela coalescing (ms): edit beruntun pada item yang sama dalam 60 detik digabung ke revisi terbaru. */
  COALESCE_WINDOW_MS: 60_000,
  /** Batas ukuran JSON snapshot per revisi sebelum enkripsi (256 KB). */
  MAX_SNAPSHOT_BYTES: 256 * 1024,
} as const;

/** Konfigurasi Built-in Zero-Knowledge WebDAV Sync (v0.17.0 Fase 3). */
export const WEBDAV_SYNC_CONFIG = {
  /** Timeout per request HTTP WebDAV (ms). */
  REQUEST_TIMEOUT_MS: 20_000,
  /** Debounce auto-sync setelah saveDatabase() agar edit beruntun tidak spam upload (ms). */
  AUTO_SYNC_DEBOUNCE_MS: 5_000,
  /** Batas ukuran file DB/attachment yang diizinkan diunduh dari remote (100 MB). */
  MAX_REMOTE_FILE_BYTES: 100 * 1024 * 1024,
  MANIFEST_FILENAME: 'sync-manifest.json',
  DB_FILENAME: 'vault.db',
  AUTH_FILENAME: 'vault.auth.json',
  ATTACHMENTS_DIR: 'attachments',
  /** Batas maksimum subdirektori yang dipindai saat discovery vault remote (mencegah DoS). */
  MAX_DISCOVERY_ENTRIES: 50,
  /** Pilihan interval periodic background sync dalam menit (0 = nonaktif). */
  VALID_PERIODIC_INTERVALS_MINUTES: [0, 5, 15, 30, 60] as const,
  DEFAULT_PERIODIC_INTERVAL_MINUTES: 15,
  /** Jadwal exponential backoff (ms) untuk offline retry queue setelah auto-sync gagal. */
  RETRY_BACKOFF_SCHEDULE_MS: [15_000, 30_000, 60_000, 120_000, 300_000] as readonly number[],
  MAX_AUTO_RETRIES: 5,
} as const;

/** Key operator pencarian terstruktur yang didukung (v0.17.0 Fase 1). */
export const SEARCH_OPERATOR_KEYS = ['tag', 'in', 'has', 'is', 'url'] as const;

/** Konfigurasi custom fields pada browser extension (v0.18.0 Fitur 3). */
export const EXTENSION_CUSTOM_FIELD_CONFIG = {
  /** Selaras dengan QUICK_PICKER_CUSTOM_FIELD_CONFIG.MAX_FIELDS_PER_ITEM. */
  MAX_FIELDS_PER_ITEM: 30,
} as const;
