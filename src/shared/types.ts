export interface Folder {
  id: string;
  parentId: string | null;
  name: string;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  sortOrder: number;
  children?: Folder[];
}

// --- Fase 1 (v0.10.0): Extension deep-link focus (FOCUS_APP) ---

export type AppDeepLinkRoute = 'unlock' | 'newItem' | 'settings' | 'home';

export interface AppNavigateEvent {
  route: AppDeepLinkRoute;
  /** Validated http/https URL from the active browser tab (prefill for New Item). */
  prefillUrl?: string;
  /** Sanitized suggested title (e.g. hostname) for New Item prefill. */
  prefillTitle?: string;
}

// --- Fase 2 (v0.10.0): In-app auto-update UI ---

/** Lifecycle status of the in-app auto-updater, mirrored in `updateStore`. */
export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

/** Metadata about an available update, pushed from the main process. */
export interface AppUpdateInfo {
  version: string;
  releaseDate?: string;
  releaseNotes?: string;
}

/** Download progress pushed from the main process while an update downloads. */
export interface AppUpdateProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface TotpConfig {
  secret: string;
  period: number;
  digits: number;
  algorithm: string;
}

/** Per-item URL match strategy (v0.15.0 Fase 2). */
export type UrlMatchMode = 'base_domain' | 'host' | 'host_port' | 'exact' | 'never';

export interface Item {
  id: string;
  folderId: string;
  title: string;
  username: string;
  passwordEncrypted: ArrayBuffer | null;
  url: string;
  urlMatchMode: UrlMatchMode;
  notesEncrypted: ArrayBuffer | null;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  /** Timestamp when the password last changed. Null if no password or never set. */
  passwordUpdatedAt: number | null;
  /** Local usage tracking (v0.16.0): last time this item was used, or null if never used. */
  lastUsedAt: number | null;
  /** Local usage tracking (v0.16.0): number of times this item was used. */
  useCount: number;
  isFavorite: boolean;
  sortOrder: number;
  otp: TotpConfig | null;
  otpSecretEncrypted: ArrayBuffer | null;
  otpPeriod: number;
  otpDigits: number;
  otpAlgorithm: string;
  tags?: Tag[];
}

export interface ItemDecrypted {
  id: string;
  folderId: string;
  title: string;
  username: string;
  password: string;
  url: string;
  urlMatchMode: UrlMatchMode;
  notes: string | null;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  /** Timestamp when the password last changed. Null if no password or never set. */
  passwordUpdatedAt: number | null;
  /** Local usage tracking (v0.16.0): last time this item was used, or null if never used. */
  lastUsedAt: number | null;
  /** Local usage tracking (v0.16.0): number of times this item was used. */
  useCount: number;
  isFavorite: boolean;
  sortOrder: number;
  otp: TotpConfig | null;
  tags?: Tag[];
  /**
   * Decrypted custom fields. Populated only by single-item payloads
   * (ITEM_GET_BY_ID / ITEM_CREATE / ITEM_UPDATE); list views omit it so
   * plaintext values stay out of bulk responses and memory.
   */
  customFields?: CustomFieldDecrypted[];
}

// --- Encrypted Password History (v0.2.0) ---

export interface PasswordHistoryEntry {
  id: string;
  itemId: string;
  passwordEncrypted: ArrayBuffer;
  changedAt: number;
}

export interface PasswordHistoryEntryDecrypted {
  id: string;
  itemId: string;
  password: string;
  changedAt: number;
}

// --- Encrypted Custom Fields (v0.2.0) ---

export type CustomFieldType = 'text' | 'hidden' | 'url' | 'date';

export interface CustomField {
  id: string;
  itemId: string;
  label: string;
  fieldType: CustomFieldType;
  valueEncrypted: ArrayBuffer;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface CustomFieldDecrypted {
  id: string;
  itemId: string;
  label: string;
  fieldType: CustomFieldType;
  value: string;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
}

export interface CustomFieldInput {
  id?: string; // present on update, absent for new fields
  label: string;
  fieldType: CustomFieldType;
  value: string;
  sortOrder?: number;
}

// --- Fase 3 (v0.10.0): Quick Picker custom field metadata ---
// Metadata-only view sent to the Quick Picker overlay. It deliberately
// carries NO `value` and NO `valueEncrypted`: decryption + copy happen
// exclusively in the main process (see `copy_custom_field` action).
export interface QuickPickerCustomFieldMeta {
  id: string;
  label: string;
  fieldType: CustomFieldType;
}

// --- Fase 4 (v0.10.0): Bulk 2FA Import (Google Authenticator otpauth-migration://) ---

export interface BulkOtpImportEntry {
  /** Mode penempatan: buat item baru di folder target atau tempel ke item existing. */
  mode: 'create' | 'attach';
  /** Wajib saat mode === 'attach'. */
  targetItemId?: string;
  /** Wajib saat mode === 'create'. */
  title: string;
  username?: string;
  url?: string;
  /** Base32 secret hasil dekode (hanya transit over IPC; di-wipe segera setelah enkripsi). */
  secret: string;
  period: number;
  digits: 6 | 8;
  algorithm: 'SHA1' | 'SHA256' | 'SHA512';
}

export interface BulkOtpImportRequest {
  /** Folder tujuan untuk entry dengan mode === 'create' (fallback ke root/folder default bila kosong). */
  targetFolderId?: string | null;
  entries: BulkOtpImportEntry[];
}

export interface BulkOtpImportResult {
  createdCount: number;
  attachedCount: number;
  skippedCount: number;
  errors: Array<{ index: number; title: string; reason: string }>;
}

// --- Fase 3 (v0.11.0): Bulk 2FA Export (otpauth-migration:// QR Batch) ---

export interface BulkOtpExportRequest {
  /** Re-authentication: the active vault's master password. */
  masterPassword: string;
  /** Item IDs to export. */
  itemIds: string[];
}

export interface BulkOtpExportBatch {
  batchIndex: number;
  batchSize: number;
  batchId: number;
  accountCount: number;
  /** `otpauth-migration://offline?data=...` URI. Never log or persist this. */
  uri: string;
}

export interface BulkOtpExportSkippedEntry {
  itemId: string;
  title: string;
  reason: 'item-not-found' | 'no-otp' | 'non-standard-period' | 'decrypt-failed';
}

export interface BulkOtpExportResult {
  exportedCount: number;
  skippedCount: number;
  batches: BulkOtpExportBatch[];
  skipped: BulkOtpExportSkippedEntry[];
}

// --- Opt-In Breached Password Audit (v0.2.0) ---

export interface BreachedPasswordEntry {
  itemId: string;
  title: string;
  breachCount: number;
}

export interface BreachCheckReport {
  checkedAt: number;
  totalChecked: number;
  breachedCount: number;
  breachedItems: BreachedPasswordEntry[];
  /** Number of prefixes whose fetch failed (network/timeout). */
  failedCount: number;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
}

// --- Fitur 3: Tag Summary & Sidebar Health (v0.4.0) ---

export interface TagWithCount extends Tag {
  itemCount: number;
}

export interface Attachment {
  id: string;
  itemId: string | null;
  folderId: string | null;
  fileName: string;
  mimeType: string;
  fileSize: number;
  storagePath: string;
  createdAt: number;
}

// --- Fitur 1: In-App Attachment Preview (v0.4.0) ---

export interface AttachmentPreviewPayload {
  attachmentId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  /** Raw decrypted bytes transferred once over IPC; renderer wraps in Blob and revokes on close */
  dataBase64: string;
}

export interface TrashEntry {
  id: string;
  originalType: 'folder' | 'item';
  originalId: string;
  originalParentId: string | null;
  dataEncrypted: ArrayBuffer;
  deletedAt: number;
}

// --- Fitur 1: Trash Recovery & Auto-Purge (v0.7.0) ---

/** Metadata aman hasil dekripsi parsial di Main Process untuk ditampilkan di TrashView. */
export interface TrashEntryView {
  id: string;
  originalType: 'folder' | 'item';
  originalId: string;
  originalParentId: string | null;
  deletedAt: number;
  /** Judul item atau nama folder (fallback ke label generik jika korup). */
  title: string;
  /** Subtitle opsional (mis. username untuk item). */
  subtitle: string | null;
  emoji: string | null;
  /** True jika payload terenkripsi gagal didekripsi (masih bisa dihapus permanen). */
  isCorrupted?: boolean;
}

export interface TrashPurgeResult {
  purgedCount: number;
  retentionDays: number;
}

export type KdfParams =
  | { algorithm: 'pbkdf2'; iterations: number }
  | { algorithm: 'argon2id'; memoryCost: number; timeCost: number; parallelism: number };

// --- Fitur 2: Envelope Encryption & Recovery Key ---

export interface WrappedKeySlot {
  /** Base64 AES-256-GCM serialized blob (ivLen + tagLen + iv + tag + ciphertext) */
  wrappedDek: string;
  /** Base64 32-byte salt used to derive the KEK for this slot */
  salt: string;
  kdfAlgorithm: 'pbkdf2' | 'argon2id';
  kdfParams: KdfParams;
  createdAt: number;
  /** v0.12.0: True jika KEK slot ini memerlukan Keyfile selain Master Password. */
  keyfileRequired?: boolean;
  /**
   * v0.12.0: Fingerprint non-sensitif 8 hex chars dari SHA-256(SHA-256(keyfileBytes))
   * untuk membantu pengguna mengenali keyfile yang benar tanpa membocorkan path atau isi file.
   */
  keyfileFingerprint?: string;
}

export interface RecoveryKeySlot extends WrappedKeySlot {
  /** Non-sensitive hint: first 4 + last 4 chars of formatted recovery key (e.g., "A7K9-...-3M2Q") */
  keyHint: string;
}

export interface RecoveryKitInfo {
  hasRecoveryKey: boolean;
  keyHint: string | null;
  createdAt: number | null;
}

export interface GeneratedRecoveryKit {
  /** Formatted Crockford Base32 recovery key — displayed ONCE, never persisted */
  recoveryKey: string;
  keyHint: string;
  createdAt: number;
  vaultName: string;
  vaultId: string;
}

export interface AuthMetadata {
  salt: Buffer;
  kdfAlgorithm: 'pbkdf2' | 'argon2id';
  kdfIterations: number;
  kdfMemory: number | null;
  kdfParallelism: number | null;
  verificationHash: string;
  createdAt: number;
  /** Structured KDF parameters (v1+). Persisted to avoid hard-coded defaults. */
  kdfParams?: KdfParams;
  /** KDF metadata format version. Absent = legacy flat format (pre-v1 layout). */
  kdfVersion?: number;
  /** Timestamp when the vault was migrated from PBKDF2 to Argon2id. Absent if no migration has occurred. */
  migratedAt?: number;
  /** v3: Envelope Encryption active when present. */
  masterKeySlot?: WrappedKeySlot;
  /** v3: Optional recovery slot. `null` means explicitly not set. */
  recoveryKeySlot?: RecoveryKeySlot | null;
  /** v3: 1 = legacy plaintext SQLite, 2 = SPDB encrypted. */
  vaultFormatVersion?: 1 | 2;
  /**
   * Set only on a vault produced by restoring a `.spmv` backup whose
   * SPDB payload and key slots were AAD-bound to a different (source)
   * vaultId. On first successful unlock the vault is re-bound to its
   * own vaultId (slots re-wrapped, DB re-encrypted) and this field is
   * cleared. Absent on normally-created vaults.
   */
  restoredFromVaultId?: string;
}

export interface AppSettings {
  autoLockTime: number;
  theme: 'light' | 'dark' | 'system';
  defaultPasswordLength: number;
  defaultPasswordUppercase: boolean;
  defaultPasswordLowercase: boolean;
  defaultPasswordNumbers: boolean;
  defaultPasswordSymbols: boolean;
  defaultPasswordExcludeAmbiguous: boolean;
  trashAutoPurgeDays: number;
  passwordHealthOldDays: number;
  otpPrivacyMode: boolean;
  otpOnboardingShown: boolean;
  /** Enable/disable browser extension integration globally. */
  extensionIntegrationEnabled: boolean;
  /** Whether the user has dismissed the extension setup reminder banner. */
  extensionSetupDismissed: boolean;
  /** Seconds before sensitive clipboard contents are auto-cleared. `0` = never. */
  clipboardAutoClearSeconds: number;
  /** JSON-serialized shortcut bindings. Empty string means defaults. */
  globalShortcuts: string;
  /** Scheduled auto-backup enabled flag (Schema v5). */
  autoBackupEnabled: boolean;
  /** Auto-backup frequency: 'on_lock' | 'daily' | 'weekly'. */
  autoBackupFrequency: string;
  /** Maximum number of retained auto-backup snapshots per vault. */
  autoBackupMaxSnapshots: number;
  /** Custom auto-backup directory. Empty string means default managed directory. */
  autoBackupDir: string;
  /** Include notes plaintext in in-memory search index. */
  searchIncludeNotes: boolean;
  /** Include non-hidden custom field values in in-memory search index. */
  searchIncludeCustomFields: boolean;
  /** Minimize to system tray when the window is closed (Schema v6). */
  closeToTray: boolean;
  /** Start minimized to the system tray (Schema v6). */
  startMinimized: boolean;
  /** Launch at system startup (Schema v6). */
  launchAtStartup: boolean;
  /** Default generator mode shown in the password generator (Schema v6). */
  defaultGeneratorMode: GeneratorMode;
  /** Default passphrase word count, 3–10 (Schema v6). */
  defaultPassphraseWords: number;
  /** Default passphrase word separator (Schema v6). */
  defaultPassphraseSeparator: PassphraseSeparator;
  /** Title-case each passphrase word by default (Schema v6). */
  defaultPassphraseCapitalize: boolean;
  /** Append a random number to one passphrase word by default (Schema v6). */
  defaultPassphraseIncludeNumber: boolean;
  /** Track local item usage (`last_used_at` / `use_count`) for Smart Recents & Quick Picker (v0.16.0, Schema v9). */
  trackItemUsage: boolean;
  /** Days of inactivity after which a login item is reported as dormant (v0.16.0, Schema v9). */
  dormantAccountDays: number;
  /** Enable encrypted item-level revision history (v0.17.0, Schema v10). */
  itemRevisionsEnabled: boolean;
}

// --- Fitur 2: App-level Background Preferences (v0.4.0) ---

/** Bahasa UI yang didukung (v0.6.0). */
export type AppLocale = 'en' | 'id';

export interface AppLifecyclePreferences {
  closeToTray: boolean;
  startMinimized: boolean;
  launchAtStartup: boolean;
  /** Bahasa UI aktif (default 'en'); non-sensitif agar aktif sejak Lock Screen. */
  locale: AppLocale;
  /** Lindungi Main Window & Quick Picker dari screen capture / screen sharing (default: true). */
  contentProtection: boolean;
  /** Kecualikan nilai sensitif yang disalin dari OS clipboard history & cloud sync (default: true). */
  concealClipboard: boolean;
}

// --- Fitur 5: Passphrase & Unified Generator (v0.4.0) ---

export type GeneratorMode = 'password' | 'passphrase';
export type PassphraseSeparator = '-' | ' ' | '.' | '_' | '';

export interface PassphraseOptions {
  wordCount: number; // 3..10 (default: 5)
  separator: PassphraseSeparator;
  capitalize: boolean; // Title-case every word
  includeNumber: boolean; // Append a random number to one word
}

export interface GeneratorResult {
  value: string;
  entropyBits: number;
  score: 0 | 1 | 2 | 3 | 4;
  label: 'Very Weak' | 'Weak' | 'Fair' | 'Strong' | 'Very Strong';
}

// --- Fitur 4: Enriched In-Memory Search ---

export type SearchMatchSource =
  | 'title'
  | 'username'
  | 'url'
  | 'tag'
  | 'customField'
  | 'notes'
  | 'folder';

export interface SearchResultItem {
  type: 'folder' | 'item' | 'tag';
  id: string;
  title: string;
  subtitle: string;
  emoji: string | null;
  breadcrumb: string;
  matchedIn?: SearchMatchSource;
  matchedFieldLabel?: string;
  matchSnippet?: string;
  /** Metadata-only presence flags (never contain secret values). */
  hasPassword?: boolean;
  hasOtp?: boolean;
  /** Non-secret username metadata for inline quick-copy affordances. */
  username?: string;
}

// --- Fitur 1 (v0.14.0): QuickFind Inline Quick-Copy ---

export type QuickCopyField = 'username' | 'password' | 'otp';

export interface ItemQuickCopyRequest {
  itemId: string;
  field: QuickCopyField;
}

export interface ItemQuickCopyResult {
  field: QuickCopyField;
  autoClearSeconds: number;
}

export class DatabaseError extends Error {
  public code: string;
  public context: Record<string, unknown>;

  constructor(message: string, code: string, context: Record<string, unknown> = {}) {
    super(message);
    this.name = 'DatabaseError';
    this.code = code;
    this.context = context;
  }
}

export class DatabaseNotOpenError extends DatabaseError {
  constructor(context: Record<string, unknown> = {}) {
    super('Database is not open. Call openDatabase() first.', 'DB_NOT_OPEN', context);
    this.name = 'DatabaseNotOpenError';
  }
}

export class DatabaseNoActiveVaultError extends DatabaseError {
  constructor(context: Record<string, unknown> = {}) {
    super(
      'No active vault is open. Open a vault before running database operations.',
      'DB_NO_ACTIVE_VAULT',
      context,
    );
    this.name = 'DatabaseNoActiveVaultError';
  }
}

export class DatabaseCorruptedError extends DatabaseError {
  constructor(path: string, cause?: unknown) {
    super(`Database file is corrupted or invalid: ${path}`, 'DB_CORRUPTED', {
      path,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
    this.name = 'DatabaseCorruptedError';
  }
}

export class DatabaseIOError extends DatabaseError {
  constructor(operation: string, path: string, cause: unknown) {
    super(
      `File I/O error during ${operation}: ${path} — ${cause instanceof Error ? cause.message : String(cause)}`,
      'DB_IO_ERROR',
      { operation, path, cause: cause instanceof Error ? cause.message : String(cause) },
    );
    this.name = 'DatabaseIOError';
  }
}

export class DatabaseNotInitializedError extends DatabaseError {
  constructor() {
    super('SQL.js not initialized. Call initializeSqlJs() first.', 'DB_NOT_INITIALIZED');
    this.name = 'DatabaseNotInitializedError';
  }
}

// --- Fitur 1: Unlock Brute-Force Throttling (v0.8.0) ---

export interface UnlockThrottleStatus {
  isThrottled: boolean;
  /** Sisa waktu tunggu dalam milidetik sebelum percobaan berikutnya diizinkan (0 jika tidak diblokir). */
  retryAfterMs: number;
  /** Jumlah kegagalan verifikasi berturut-turut untuk vault ini. */
  failedAttempts: number;
  /** Timestamp epoch (ms) berakhirnya cooldown, atau null jika tidak aktif. */
  lockedUntil: number | null;
}

// Perluasan pada response AUTH_UNLOCK / VAULT_SELECT / AUTH_RECOVER_WITH_KEY:
// {
//   success: false,
//   error: string,
//   throttled?: boolean,
//   retryAfterMs?: number,
//   failedAttempts?: number,
// }

// --- Fitur 2: Expanded Password Health Audit (v0.8.0) ---

export interface InsecureUrlEntry {
  itemId: string;
  title: string;
  url: string;
}

export interface DuplicateLoginGroup {
  /** Key normalisasi `${normalizedHost}::${normalizedUsername}` untuk pengelompokan stabil. */
  key: string;
  domain: string;
  username: string;
  count: number;
  items: Array<{ itemId: string; title: string }>;
}

export interface TwoFactorCoverageSummary {
  /** Total item login (memiliki password atau pasangan url+username). */
  totalLoginItems: number;
  withTwoFactor: number;
  withoutTwoFactor: number;
  /** Persentase bulat 0–100 (100 jika totalLoginItems === 0). */
  coveragePercent: number;
  /** Item Favorite yang belum memiliki TOTP — prioritas tinggi untuk diamankan. */
  favoritesWithoutTwoFactor: Array<{ itemId: string; title: string; url: string }>;
}

// --- Fitur 2: Kode alasan terstruktur password lemah (v0.13.0 Fase 0) ---

export type WeakPasswordReasonCode =
  | 'too_short_8'
  | 'too_short_12'
  | 'low_variety'
  | 'common_password'
  | 'l33t_common_pattern'
  | 'keyboard_walk'
  | 'sequence_or_repeat'
  | 'contains_username_or_domain'
  | 'low_entropy';

export interface WeakPasswordEntry {
  itemId: string;
  title: string;
  reason: string;
  /** Opsional (aditif, backward-compatible) untuk i18n alasan lemah di UI. */
  reasonCode?: WeakPasswordReasonCode;
}

// --- Fitur 1 (v0.16.0): Dormant / Unused Account Audit ---

export interface DormantAccountEntry {
  itemId: string;
  title: string;
  username: string;
  url: string;
  folderId: string;
  /** Timestamp pemakaian terakhir jika pernah dipakai, atau null jika belum pernah dipakai. */
  lastUsedAt: number | null;
  /** Timestamp acuan yang dipakai untuk menghitung umur dormant (lastUsedAt ?? createdAt). */
  referenceTimestamp: number;
  daysInactive: number;
}

export interface HealthReport {
  total: number;
  weak: number;
  reused: number;
  old: number;
  strong: number;
  score: 'A' | 'B' | 'C' | 'D' | 'F';
  weakPasswords: WeakPasswordEntry[];
  reusedPasswords: Array<{
    hash: string;
    count: number;
    items: Array<{ itemId: string; title: string }>;
  }>;
  oldPasswords: Array<{ itemId: string; title: string; daysSinceChange: number }>;
  // Tambahan v0.8.0 (aditif — skor A–F tidak berubah):
  insecureUrls: InsecureUrlEntry[];
  duplicateLogins: DuplicateLoginGroup[];
  twoFactorCoverage: TwoFactorCoverageSummary;
  // Tambahan v0.9.0 (aditif — skor A–F tidak berubah):
  expiringCredentials: ExpirySummary;
  // Tambahan v0.16.0 (aditif — skor A–F tidak berubah):
  dormantAccounts: DormantAccountEntry[];
}

// --- Fitur 3 (v0.15.0): Side-by-Side Duplicate Login Merge ---

export interface DuplicateMergeItemSummary {
  id: string;
  folderId: string;
  folderName: string;
  title: string;
  username: string;
  url: string;
  urlMatchMode: UrlMatchMode;
  emoji: string | null;
  isFavorite: boolean;
  createdAt: number;
  updatedAt: number;
  passwordUpdatedAt: number | null;
  hasPassword: boolean;
  /** Non-reversible 8-hex prefix of SHA-256(password) for equality comparison only. */
  passwordFingerprint: string | null;
  hasOtp: boolean;
  hasNotes: boolean;
  notesPreviewLength: number;
  tags: Tag[];
  customFieldLabels: string[];
  attachmentCount: number;
}

export interface DuplicateMergePreview {
  items: DuplicateMergeItemSummary[];
  /** True jika terdapat minimal dua item dengan password non-kosong yang berbeda. */
  hasDifferingPasswords: boolean;
  /** Rekomendasi ID item utama (paling lengkap: punya TOTP / paling baru diubah). */
  recommendedPrimaryId: string;
}

export type DuplicateNotesMergeStrategy = 'keep_primary' | 'append_others';

export interface DuplicateMergeOptions {
  /** ID item sumber password yang dipertahankan (default: primaryItemId). */
  keepPasswordFromItemId?: string;
  /** ID item sumber TOTP yang dipertahankan (default: primary bila ada, atau duplikat pertama yang punya OTP). */
  keepOtpFromItemId?: string;
  notesStrategy: DuplicateNotesMergeStrategy;
  mergeTags: boolean;
  mergeCustomFields: boolean;
  mergeAdditionalUrls: boolean;
  moveAttachments: boolean;
  preserveFavorite: boolean;
}

export interface DuplicateMergeRequest {
  primaryItemId: string;
  duplicateItemIds: string[];
  options: DuplicateMergeOptions;
}

export interface DuplicateMergeResult {
  primaryItemId: string;
  mergedCount: number;
  trashedItemIds: string[];
  archivedPasswordCount: number;
  movedAttachmentCount: number;
  addedTagCount: number;
  addedCustomFieldCount: number;
}

// --- Fitur 1: Credential & Secret Expiry Tracking (v0.9.0) ---

export type ExpiryStatus = 'expired' | 'expiring_soon';

export interface ExpiringCredentialEntry {
  itemId: string;
  title: string;
  /** Label custom field yang memicu deteksi, mis. "Expiry Date" atau "Token Expiration". */
  fieldLabel: string;
  /** Tanggal kedaluwarsa ternormalisasi dalam format ISO `YYYY-MM-DD`. */
  expiresOn: string;
  /**
   * Selisih hari relatif terhadap hari ini (midnight UTC yang konsisten):
   * `< 0` berarti sudah lewat (expired), `0` berarti hari ini, `1..30` berarti segera kedaluwarsa.
   */
  daysRemaining: number;
  status: ExpiryStatus;
}

export interface ExpirySummary {
  expiredCount: number;
  expiringSoonCount: number;
  /** Diurutkan: paling lama kedaluwarsa terlebih dulu, lalu yang paling dekat jatuh tempo. */
  entries: ExpiringCredentialEntry[];
}

// --- Fitur 3: Item Duplication (v0.8.0) ---

export interface ItemDuplicateOptions {
  /** Default: true — menyalin password dengan re-encryption IV baru. */
  includePassword?: boolean;
  /** Default: false — TOTP secret tidak disalin secara default agar 2FA Hub tidak duplikat. */
  includeOtp?: boolean;
  /** Default: true — menyalin notes dengan re-encryption IV baru. */
  includeNotes?: boolean;
  /** Default: true — menyalin custom fields dengan re-encryption IV baru. */
  includeCustomFields?: boolean;
  /** Default: true — menyalin relasi tags. */
  includeTags?: boolean;
}

export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_MAGIC = 'SPM';
export const EXPORT_FILE_EXTENSION = '.spm';

export interface ExportMetadata {
  appName: string;
  appVersion: string;
  exportedAt: number;
  formatVersion: number;
  schemaVersion: number;
  itemCount: number;
  folderCount: number;
  tagCount: number;
  attachmentCount: number;
  sourceVaultId?: string;
  sourceVaultName?: string;
}

export interface ExportFolder {
  id: string;
  parentId: string | null;
  name: string;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  sortOrder: number;
}

/** Password history entry as stored in an encrypted `.spm` export (base64 ciphertext). */
export interface ExportPasswordHistoryEntry {
  passwordEncrypted: string;
  changedAt: number;
}

/** Custom field as stored in an encrypted `.spm` export (base64 ciphertext). */
export interface ExportCustomField {
  label: string;
  fieldType: CustomFieldType;
  valueEncrypted: string;
  sortOrder: number;
}

export interface ExportItem {
  id: string;
  folderId: string;
  title: string;
  username: string;
  passwordEncrypted: string | null;
  url: string;
  notesEncrypted: string | null;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  /** Optional for backward compatibility with `.spm` v1 exports. */
  passwordUpdatedAt?: number | null;
  isFavorite: boolean;
  sortOrder: number;
  tagIds: string[];
  otpSecretEncrypted: string | null;
  otpPeriod: number;
  otpDigits: number;
  otpAlgorithm: string;
  /** Optional for backward compatibility with `.spm` v1 exports. */
  passwordHistory?: ExportPasswordHistoryEntry[];
  /** Optional for backward compatibility with `.spm` v1 exports. */
  customFields?: ExportCustomField[];
}

export interface ExportTag {
  id: string;
  name: string;
  color: string;
}

export interface ExportAttachment {
  id: string;
  itemId: string | null;
  folderId: string | null;
  fileName: string;
  mimeType: string;
  fileSize: number;
  dataEncrypted: string;
  createdAt: number;
}

export interface ExportPayload {
  formatVersion: number;
  metadata: ExportMetadata;
  folders: ExportFolder[];
  items: ExportItem[];
  tags: ExportTag[];
  attachments: ExportAttachment[];
}

// --- `.spm` v2 payload (plaintext fields inside a single passphrase-derived AES-GCM envelope) ---

export interface ExportOtpV2 {
  secret: string;
  period: number;
  digits: number;
  algorithm: string;
}

export interface ExportPasswordHistoryEntryV2 {
  password: string;
  changedAt: number;
}

export interface ExportCustomFieldV2 {
  label: string;
  fieldType: CustomFieldType;
  value: string;
  sortOrder: number;
}

/**
 * Item as stored inside the encrypted envelope of a `.spm` v2 export.
 * Secrets are plaintext here because the whole payload is encrypted with the
 * export-passphrase-derived key; they are NEVER bound to a vault DEK.
 */
export interface ExportItemV2 {
  id: string;
  folderId: string;
  title: string;
  username: string;
  password: string | null;
  url: string;
  urlMatchMode?: UrlMatchMode;
  notes: string | null;
  emoji?: string | null;
  coverImage?: string | null;
  createdAt: number;
  updatedAt: number;
  passwordUpdatedAt?: number | null;
  isFavorite: boolean;
  sortOrder: number;
  tagIds: string[];
  otp: ExportOtpV2 | null;
  passwordHistory?: ExportPasswordHistoryEntryV2[];
  customFields?: ExportCustomFieldV2[];
}

export interface ExportAttachmentV2 {
  id: string;
  itemId: string | null;
  folderId: string | null;
  fileName: string;
  mimeType: string;
  fileSize: number;
  /** Raw (decrypted) file bytes, base64-encoded. */
  dataBase64: string;
  createdAt: number;
}

export interface ExportPayloadV2 {
  formatVersion: 2;
  metadata: ExportMetadata;
  folders: ExportFolder[];
  items: ExportItemV2[];
  tags: ExportTag[];
  attachments: ExportAttachmentV2[];
}

export interface EncryptedExportFile {
  magic: string;
  formatVersion: number;
  encryptionAlgorithm: 'aes-256-gcm';
  iv: string;
  authTag: string;
  ciphertext: string;
}

/** Format file `.spm` v2: dienkripsi dengan kunci turunan dari export passphrase. */
export interface EncryptedExportFileV2 extends EncryptedExportFile {
  formatVersion: 2;
  kdfAlgorithm: 'argon2id' | 'pbkdf2';
  kdfParams: KdfParams;
  /** Base64 32-byte random salt untuk derivasi kunci ekspor. */
  salt: string;
  /** Base64 UTF-8 AAD identifier ("SPM:v2:export"). */
  aad: string;
}

// --- Fitur 2: Scoped / Selective .spm v2 Export (v0.9.0) ---

export type ExportScope =
  | { type: 'all' }
  | { type: 'items'; itemIds: string[] }
  | { type: 'folder'; folderId: string; includeSubfolders?: boolean };

export interface ExportDataRequest {
  format: 'encrypted-json' | 'json-plain' | 'csv';
  /** Wajib saat format === 'encrypted-json' untuk menghasilkan .spm v2 portabel. */
  exportPassphrase?: string;
  /** Opsional. Jika tidak diisi, default `{ type: 'all' }` (100% backward-compatible). */
  scope?: ExportScope;
}

export interface ExportInspectResult {
  formatVersion: 1 | 2;
  requiresPassphrase: boolean;
  kdfAlgorithm?: 'argon2id' | 'pbkdf2';
}

export interface PlainTextExportItem {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  tags: string[];
}

export interface PlainTextExportItemRich {
  title: string;
  username: string;
  password: string;
  url: string;
  notes: {
    html: string;
    text: string;
  } | null;
  tags: string[];
  folder?: string;
  isFavorite?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export const CSV_COLUMNS = ['title', 'username', 'password', 'url', 'notes', 'tags'] as const;
export type CsvColumn = (typeof CSV_COLUMNS)[number];

export type ImportFormat =
  | 'keepass-xml'
  | 'bitwarden-json'
  | '1password-csv'
  | 'chrome-csv'
  | 'firefox-csv'
  | 'generic-csv'
  | 'encrypted-json';

export const IMPORT_FORMATS: ImportFormat[] = [
  'keepass-xml',
  'bitwarden-json',
  '1password-csv',
  'chrome-csv',
  'firefox-csv',
  'generic-csv',
  'encrypted-json',
];

export const IMPORT_FORMAT_LABELS: Record<ImportFormat, string> = {
  'keepass-xml': 'KeePass XML',
  'bitwarden-json': 'Bitwarden JSON',
  '1password-csv': '1Password CSV',
  'chrome-csv': 'Chrome / Edge / Brave CSV',
  'firefox-csv': 'Firefox CSV',
  'generic-csv': 'Generic CSV',
  'encrypted-json': 'Encrypted JSON (.spm)',
};

export const IMPORT_FORMAT_EXTENSIONS: Record<ImportFormat, string[]> = {
  'keepass-xml': ['.xml'],
  'bitwarden-json': ['.json'],
  '1password-csv': ['.csv'],
  'chrome-csv': ['.csv'],
  'firefox-csv': ['.csv'],
  'generic-csv': ['.csv'],
  'encrypted-json': ['.spm', '.json.encr'],
};

export const IMPORT_FORMAT_MIME_TYPES: Record<ImportFormat, string[]> = {
  'keepass-xml': ['text/xml', 'application/xml'],
  'bitwarden-json': ['application/json'],
  '1password-csv': ['text/csv', 'text/comma-separated-values'],
  'chrome-csv': ['text/csv', 'text/comma-separated-values'],
  'firefox-csv': ['text/csv', 'text/comma-separated-values'],
  'generic-csv': ['text/csv', 'text/comma-separated-values'],
  'encrypted-json': ['application/octet-stream', 'application/json'],
};

export interface FilePickResult {
  filePath: string;
  fileName: string;
  content: string;
  detectedFormat: ImportFormat | null;
}

export interface ImportDialogResult {
  format: ImportFormat;
  filePath: string;
  content: string;
}

export type CsvColumnMapping = Partial<Record<CsvColumn, string>>;

export interface GenericCsvParseRequest {
  format: 'generic-csv';
  filePath: string;
  content: string;
  columnMapping: CsvColumnMapping;
}

export interface CsvHeaderResult {
  headers: string[];
  sampleRow: string[];
}

export type DuplicateResolution = 'skip' | 'replace' | 'rename';

export interface DuplicateInfo {
  importItemIndex: number;
  importItemTitle: string;
  importItemUrl: string;
  existingItemId: string;
  existingItemTitle: string;
  existingItemUrl: string;
}

export interface DuplicateReport {
  duplicates: DuplicateInfo[];
  totalImportItems: number;
  uniqueItems: number;
}

export interface DuplicateResolutionMap {
  items: DuplicateInfo[];
  globalResolution: DuplicateResolution;
  perItemResolutions: Record<number, DuplicateResolution>;
}

export interface ImportCommitRequest {
  payload: ImportPayload;
  resolutionMap: DuplicateResolutionMap;
}

export interface ImportFolder {
  id: string;
  parentId: string | null;
  name: string;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  sortOrder: number;
}

/** Password history entry in an import payload (plaintext, encrypted on commit). */
export interface ImportPasswordHistoryEntry {
  password: string;
  changedAt: number;
}

export interface ImportItem {
  id: string;
  folderId: string;
  title: string;
  username: string;
  password: string;
  url: string;
  /** Optional; older payloads default to 'base_domain'. */
  urlMatchMode?: UrlMatchMode;
  notes: string | null;
  emoji: string | null;
  coverImage: string | null;
  createdAt: number;
  updatedAt: number;
  /** Timestamp of the last password change, preserved across export/import. */
  passwordUpdatedAt?: number | null;
  isFavorite: boolean;
  sortOrder: number;
  tagIds: string[];
  /** Optional; absent in payloads that predate password history support. */
  passwordHistory?: ImportPasswordHistoryEntry[];
  /** Optional; plaintext values, encrypted on commit. Absent in older payloads. */
  customFields?: CustomFieldInput[];
  /** Optional; TOTP config in transient plaintext during import, encrypted on commit. */
  otp?: TotpConfig | null;
}

export interface ImportTag {
  id: string;
  name: string;
  color: string;
}

export interface ImportAttachment {
  id: string;
  itemId: string | null;
  folderId: string | null;
  fileName: string;
  mimeType: string;
  fileSize: number;
  rawData: Buffer;
  createdAt: number;
}

export interface ImportPayload {
  folders: ImportFolder[];
  items: ImportItem[];
  tags: ImportTag[];
  attachments: ImportAttachment[];
}

// --- Managed -> Portable Migration & Live Sync Watcher (v0.6.0) ---

export interface ConvertToPortableInput {
  vaultId: string;
  targetDirectory: string;
  /** Default: false (keep the old copy under userData as a backup until the user removes it). */
  removeOldManagedFiles?: boolean;
}

export interface ConvertToPortableResult {
  vault: VaultRegistryEntry;
  migratedFiles: {
    database: boolean;
    auth: boolean;
    attachmentsCount: number;
    coversCount: number;
  };
  backupSnapshotPath: string | null;
}

export interface VaultExternalChangeInfo {
  vaultId: string;
  vaultName: string;
  databasePath: string;
  detectedAt: number;
  diskModifiedAt: number;
}

/**
 * Vault registry entry stored in the app config directory.
 *
 * SECURITY: This type must NEVER contain master passwords, encryption keys,
 * derived keys, salts, or any other sensitive cryptographic material.
 * Only non-sensitive metadata belongs here.
 */
export interface VaultRegistryEntry {
  id: string;
  name: string;
  databasePath: string;
  createdAt: number;
  lastOpenedAt: number | null;
  lastOpenedVersion: string | null;
  description: string | null;
  color: string | null;
  icon: string | null;
  isDefault: boolean;
  sortOrder: number;
  /** Whether the database file is stored outside the managed app directory. */
  isCustomLocation: boolean;
  /** 'managed' (default, file terpisah di userData) atau 'portable' (co-located di satu folder) */
  storageMode?: VaultStorageMode;
  /** Direktori root portable vault (hanya terisi jika storageMode === 'portable') */
  vaultDirectory?: string | null;
}

// --- Fitur 3 (v0.16.0): Cross-Vault Item Copy / Move Langsung ---

export type CrossVaultTransferMode = 'copy' | 'move';

export interface CrossVaultTargetFolder {
  id: string;
  parentId: string | null;
  name: string;
  emoji: string | null;
}

export interface CrossVaultUnlockTargetRequest {
  targetVaultId: string;
  masterPassword: string;
  keyfilePath?: string;
}

export interface CrossVaultInspectTargetResult {
  targetVaultId: string;
  targetVaultName: string;
  folders: CrossVaultTargetFolder[];
}

export interface CrossVaultTransferRequest {
  itemIds: string[];
  targetVaultId: string;
  /** Folder tujuan di vault target; null = buat/pakai folder default "Transferred Items". */
  targetFolderId: string | null;
  mode: CrossVaultTransferMode;
  masterPassword: string;
  keyfilePath?: string;
  includeAttachments: boolean;
  includePasswordHistory: boolean;
}

export interface CrossVaultTransferResult {
  targetVaultId: string;
  mode: CrossVaultTransferMode;
  transferredCount: number;
  copiedAttachmentCount: number;
  trashedSourceIds: string[];
  targetFolderId: string;
}

// --- Fitur 1: Portable / Co-Located Vault (v0.5.0) ---
export type VaultStorageMode = 'managed' | 'portable';

export interface PortableVaultManifest {
  magic: 'SPMV_DIR';
  formatVersion: 1;
  vaultId: string;
  name: string;
  createdAt: number;
}

export interface LinkPortableVaultInput {
  directoryPath: string;
  /** Opsional: nama tampilan lokal jika bentrok dengan nama vault lain di registry PC ini */
  displayName?: string;
}

// --- Fitur 3: Bulk Item Operations (v0.5.0) ---
export interface BulkOperationResult {
  succeededIds: string[];
  failed: Array<{ itemId: string; reason: string }>;
}

export interface BulkMoveItemsInput {
  itemIds: string[];
  targetFolderId: string;
}

export interface BulkTagItemsInput {
  itemIds: string[];
  tagId: string;
}

export interface BulkFavoriteItemsInput {
  itemIds: string[];
  isFavorite: boolean;
}

export interface BulkDeleteItemsInput {
  itemIds: string[];
}

export interface VaultRegistryFile {
  version: number;
  vaults: VaultRegistryEntry[];
}

/**
 * Vault backup file format.
 *
 * A vault backup bundles the encrypted database file and the per-vault
 * auth metadata into a single portable file. The database is NOT decrypted
 * during backup — the raw encrypted bytes are preserved as-is.
 *
 * File extension: .spmv (SecurePass Manager Vault backup)
 */
export const VAULT_BACKUP_MAGIC = 'SPMV';
export const VAULT_BACKUP_FORMAT_VERSION = 1;
export const VAULT_BACKUP_FILE_EXTENSION = '.spmv';

export interface VaultBackupFile {
  magic: string;
  formatVersion: number;
  vaultName: string;
  databaseBase64: string;
  authMetadata: {
    salt: string;
    kdfAlgorithm: string;
    kdfIterations: number;
    kdfMemory: number | null;
    kdfParallelism: number | null;
    verificationHash: string;
    createdAt: number;
    /** Structured KDF parameters (v1+). */
    kdfParams?: KdfParams;
    /** KDF metadata format version. Absent = legacy flat format. */
    kdfVersion?: number;
    /** Timestamp when the vault was migrated from PBKDF2 to Argon2id. */
    migratedAt?: number;
    /** v3: Envelope Encryption master slot. Present in .spmv v2 backups of v3 vaults. */
    masterKeySlot?: WrappedKeySlot;
    /** v3: Optional recovery slot. `null` means explicitly not set. */
    recoveryKeySlot?: RecoveryKeySlot | null;
    /** v3: 1 = legacy plaintext SQLite, 2 = SPDB encrypted. */
    vaultFormatVersion?: 1 | 2;
    /** Source vaultId this metadata was restored from (cleared after re-bind on first unlock). */
    restoredFromVaultId?: string;
  };
  backupCreatedAt: number;
}

export interface VaultRestoreResult {
  vaultId: string;
  vaultName: string;
}

export type VaultFileStatus = 'ok' | 'missing' | 'corrupted' | 'auth_missing';

export interface VaultWithStatus extends VaultRegistryEntry {
  fileStatus: VaultFileStatus;
}

export interface VaultRecoveryResult {
  recovered: number;
  vaults: VaultRegistryEntry[];
}

export interface VaultBackupEntry {
  vaultId: string;
  name: string;
  databasePath: string;
  backedUpAt: number;
}

// --- Fitur 3: Auto-Backup v2 & Cloud-Drive Conflict ---

export const VAULT_BACKUP_FORMAT_VERSION_V2 = 2;

export interface VaultBackupAttachmentEntry {
  /** Relative filename inside attachments/{vaultId}/ */
  storageFileName: string;
  /** Raw encrypted .enc file encoded as base64 (never decrypted) */
  encryptedDataBase64: string;
  sha256: string;
}

export interface VaultBackupFileV2 extends VaultBackupFile {
  formatVersion: 2;
  /** SHA-256 hex of raw database bytes for integrity verification */
  databaseSha256: string;
  /**
   * VaultId whose AAD the SPDB payload and key slots are bound to.
   * Restore registers a new vaultId and records this in the restored
   * `auth.json` as `restoredFromVaultId`; the first successful unlock
   * re-binds the vault (re-wrap + re-encrypt) and clears the marker.
   */
  sourceVaultId?: string;
  /** Encrypted attachment files belonging to this vault */
  attachments: VaultBackupAttachmentEntry[];
  /** 'manual' | 'scheduled' | 'pre_import' | 'pre_conflict' | 'pre_restore' */
  trigger?: 'manual' | 'scheduled' | 'pre_import' | 'pre_conflict' | 'pre_restore';
}

export interface AutoBackupSnapshotInfo {
  filePath: string;
  fileName: string;
  vaultId: string;
  createdAt: number;
  sizeBytes: number;
  attachmentCount: number;
  trigger: 'manual' | 'scheduled' | 'pre_import' | 'pre_conflict' | 'pre_restore';
}

// --- Fitur 2 (v0.14.0): Snapshot Integrity Verification & One-Click Restore ---

export interface SnapshotVerificationResult {
  valid: boolean;
  filePath: string;
  fileName: string;
  formatVersion: number | null;
  vaultName: string | null;
  exportedAt: number | null;
  databaseBytes: number;
  databaseChecksumValid: boolean;
  attachmentCount: number;
  corruptedAttachments: string[];
  /** Ringkasan error non-sensitif jika valid === false. */
  errors: string[];
}

export type SnapshotRestoreMode = 'new_vault' | 'overwrite_active';

export interface SnapshotRestoreRequest {
  filePath: string;
  mode: SnapshotRestoreMode;
  /** Wajib saat mode === 'new_vault'. */
  newVaultName?: string;
  /** Wajib saat mode === 'overwrite_active' (re-authentication Master Password). */
  masterPassword?: string;
}

export interface SnapshotRestoreResult {
  mode: SnapshotRestoreMode;
  vaultId: string;
  vaultName: string;
  /** Path snapshot pre_restore yang otomatis dibuat sebelum overwrite_active. */
  preRestoreSnapshotPath?: string;
  /** True saat overwrite_active selesai dan vault dikunci agar user unlock ulang. */
  requiresUnlock: boolean;
}

// --- Fitur 2: Smart Item-Level Sync Merge (v0.7.0) ---

export type MergeEntityChoice = 'local' | 'disk' | 'both';

export interface MergeItemSummary {
  id: string;
  title: string;
  username: string;
  url: string;
  folderId: string;
  updatedAt: number;
  hasOtp: boolean;
  customFieldCount: number;
  passwordChanged: boolean;
}

export interface MergeConflictItem {
  itemId: string;
  local: MergeItemSummary;
  disk: MergeItemSummary;
  /** Daftar nama field yang berbeda (mis. ['password', 'notes', 'url']) tanpa plaintext rahasia. */
  differingFields: string[];
}

export interface VaultMergePreview {
  vaultId: string;
  autoMergeable: {
    foldersAddedFromDisk: number;
    foldersUpdatedFromDisk: number;
    itemsAddedFromDisk: number;
    itemsUpdatedFromDisk: number;
    itemsAddedLocally: number;
    itemsUpdatedLocally: number;
    tagsMerged: number;
  };
  /** Hanya item yang diubah di kedua sisi dengan isi berbeda. */
  conflicts: MergeConflictItem[];
  /** True jika konflik bisa diselesaikan 100% otomatis tanpa intervensi manual. */
  canAutoMergeCleanly: boolean;
}

export interface SmartMergeCommitPayload {
  /** Peta keputusan user untuk setiap itemId di `conflicts`. Default jika kosong: newer `updatedAt`. */
  itemChoices: Record<string, MergeEntityChoice>;
}

// --- Fitur 3: Dedicated 2FA Authenticator Hub (v0.7.0) ---

export interface AuthenticatorItemSummary {
  itemId: string;
  folderId: string;
  folderName: string;
  title: string;
  username: string;
  url: string;
  emoji: string | null;
  isFavorite: boolean;
  updatedAt: number;
  /** Konfigurasi TOTP non-sensitif (secret TIDAK pernah disertakan). */
  otpPeriod: number;
  otpDigits: number;
  otpAlgorithm: string;
}

export interface BatchOtpCodeEntry {
  itemId: string;
  code: string;
  remaining: number;
  period: number;
}

// --- Fitur 4: In-Folder Filtering & Tag Management (v0.7.0) ---

export interface FolderFilterState {
  query: string;
  onlyWithOtp: boolean;
  onlyFavorites: boolean;
  onlyWithAttachments: boolean;
  onlyWeakOrOld: boolean;
}

export interface TagUpdateInput {
  id: string;
  name?: string;
  color?: string;
}

export interface VaultConflictInfo {
  vaultId: string;
  vaultName: string;
  databasePath: string;
  localLastSavedAt: number;
  diskModifiedAt: number;
}

export type VaultConflictResolution =
  | 'reload_disk'
  | 'save_as_copy'
  | 'overwrite_disk'
  | 'smart_merge';

export class DatabaseConflictError extends DatabaseError {
  public conflictInfo: VaultConflictInfo;

  constructor(conflictInfo: VaultConflictInfo) {
    super('Database file changed on disk by another process.', 'DB_CONFLICT', { ...conflictInfo });
    this.name = 'DatabaseConflictError';
    this.conflictInfo = conflictInfo;
  }
}

export class VaultRegistryError extends Error {
  public code: string;
  public context: Record<string, unknown>;

  constructor(message: string, code: string, context: Record<string, unknown> = {}) {
    super(message);
    this.name = 'VaultRegistryError';
    this.code = code;
    this.context = context;
  }
}

// --- Fitur 1: Main-Process OS-Aware Auto-Lock Watchdog (v0.12.0) ---

export type VaultLockReason =
  | 'manual'
  | 'auto_lock_idle'
  | 'os_lock_screen'
  | 'os_suspend'
  | 'vault_switch'
  | 'snapshot_restored'
  | 'app_quit';

export interface AutoLockStatus {
  isEnabled: boolean;
  /** Sisa waktu (ms) sebelum lock otomatis; null saat nonaktif atau terkunci. */
  remainingMs: number | null;
  /** True saat sisa waktu <= warning threshold dan vault masih terbuka. */
  showWarning: boolean;
  /** Durasi konfigurasi auto_lock_time aktif (ms). */
  autoLockTimeMs: number;
}

// --- Fitur 3: Optional Keyfile 2FA (v0.12.0) ---

export interface KeyfileStatus {
  enabled: boolean;
  fingerprint: string | null;
}

export interface KeyfileSelectionResult {
  filePath: string;
  fileName: string;
  /** Double-hashed fingerprint 8 hex chars (non-sensitif). */
  fingerprint: string;
}

export interface SetKeyfileRequest {
  currentMasterPassword: string;
  /** Wajib jika vault saat ini sudah menggunakan keyfile (untuk verifikasi sebelum rotasi). */
  currentKeyfilePath?: string;
  /** Path keyfile baru yang dipilih melalui dialog native. */
  newKeyfilePath: string;
}

export interface RemoveKeyfileRequest {
  currentMasterPassword: string;
  /** Wajib untuk memverifikasi kepemilikan keyfile saat ini sebelum dilepas. */
  currentKeyfilePath: string;
}

// --- Fitur 4: Vault Security & Activity Audit Log (v0.12.0) ---

export type AuditEventSeverity = 'info' | 'warning' | 'critical';
export type AuditEventSource = 'desktop' | 'extension' | 'quick_picker' | 'system';

export type SecurityAuditEventType =
  | 'vault_unlocked'
  | 'vault_locked'
  | 'unlock_failed'
  | 'unlock_throttled'
  | 'master_password_changed'
  | 'recovery_key_generated'
  | 'recovery_key_used'
  | 'keyfile_enabled'
  | 'keyfile_rotated'
  | 'keyfile_removed'
  | 'vault_exported'
  | 'bulk_otp_exported'
  | 'bulk_otp_imported'
  | 'sync_conflict_resolved'
  | 'vault_restored'
  | 'snapshot_restored'
  | 'snapshot_verify_failed'
  | 'vault_converted_portable'
  | 'extension_credential_read'
  | 'extension_item_created'
  | 'extension_item_updated'
  | 'extension_paired'
  | 'extension_pairing_rejected'
  | 'extension_revoked'
  | 'extension_card_read'
  | 'hibp_breach_check_completed'
  | 'items_merged'
  | 'items_transferred_out'
  | 'items_transferred_in'
  | 'usage_stats_reset'
  | 'audit_log_cleared'
  | 'item_revision_restored'
  | 'item_revisions_cleared'
  | 'webdav_config_updated'
  | 'webdav_sync_completed'
  | 'webdav_sync_conflict'
  | 'webdav_sync_failed'
  | 'webdav_sync_retried'
  | 'webdav_vault_connected'
  | 'extension_custom_field_copied';

export interface SecurityAuditEvent {
  id: string;
  eventType: SecurityAuditEventType;
  severity: AuditEventSeverity;
  source: AuditEventSource;
  summary: string;
  metadata: Record<string, string | number | boolean> | null;
  createdAt: number;
}

export interface AuditLogQueryOptions {
  limit?: number;
  offset?: number;
  severity?: AuditEventSeverity;
  source?: AuditEventSource;
  eventType?: SecurityAuditEventType;
  search?: string;
}

export interface AuditLogQueryResult {
  events: SecurityAuditEvent[];
  total: number;
}

// --- Fitur 1: Interactive Extension Pairing & Trust Service (v0.13.0) ---

export type ExtensionBrowserId = 'chrome' | 'edge' | 'brave' | 'firefox' | 'other';

/**
 * Klien browser extension yang sudah dipercaya (recipient pairing).
 * SECURITY: Hanya menyimpan PUBLIC identity key — tidak pernah private key,
 * kredensial, atau material rahasia lain.
 */
export interface TrustedExtensionClient {
  /** ID unik lokal untuk entri trust ini (nanoid). */
  clientId: string;
  /** Extension ID yang dilaporkan browser (chrome-extension://... atau UUID Firefox). */
  extensionId: string;
  /** Origin penuh terverifikasi saat pairing (mis. "chrome-extension://abcd..."). */
  origin: string;
  /** Nama ramah pengguna yang dikonfirmasi di dialog pairing (mis. "Chrome - Laptop"). */
  label: string;
  /** Identitas browser (chrome | edge | brave | firefox | other). */
  browser: ExtensionBrowserId;
  /** Public key statis/identitas extension (ECDSA P-256 SPKI base64). */
  identityPublicKey: string;
  /** 8 hex chars SHA-256(identityPublicKey) untuk tampilan UI & audit log. */
  keyFingerprint: string;
  /** Waktu pairing pertama (epoch ms). */
  pairedAt: number;
  /** Terakhir kali koneksi terverifikasi (epoch ms). */
  lastSeenAt: number;
}

/** Permintaan pairing yang sedang menunggu keputusan user di desktop. */
export interface PendingExtensionPairing {
  pairingId: string;
  extensionId: string;
  origin: string;
  browser: ExtensionBrowserId;
  identityPublicKey: string;
  keyFingerprint: string;
  /** Kode SAS 6 karakter Crockford Base32 untuk dicocokkan user. */
  sasCode: string;
  /** Saran label default (mis. "Chrome Extension"). */
  suggestedLabel: string;
  /** Epoch ms saat permintaan kedaluwarsa. */
  expiresAt: number;
}

/** Input dari renderer saat user menyetujui permintaan pairing. */
export interface PairingApprovalPayload {
  pairingId: string;
  label: string;
}

/** Event push Main -> Renderer saat permintaan pairing selesai/dibatalkan. */
export interface PairingResolvedEvent {
  pairingId: string;
  approved: boolean;
  /** Alasan opsional non-sensitif (mis. "rejected", "expired", "timeout"). */
  reason?: string;
}

// --- Fitur 2: Persistent HIBP Breach Cache (v0.13.0) ---

export interface PersistedBreachEntry {
  breachCount: number;
  /** Snapshot `item.passwordUpdatedAt ?? item.updatedAt` saat cek dilakukan. */
  passwordUpdatedAt: number;
}

export interface PersistedBreachCache {
  version: 1;
  checkedAt: number;
  totalChecked: number;
  failedCount: number;
  /** Hanya menyimpan itemId yang terdeteksi bocor (breachCount > 0) untuk menjaga ukuran kecil. */
  breachedItems: Record<string, PersistedBreachEntry>;
}

// --- Fitur 1: Item-Level Encrypted Revision History (v0.17.0, Schema v10) ---

export type ItemRevisionReason = 'edit' | 'restore' | 'merge' | 'duplicate';

export type ItemRevisionFieldKey =
  | 'title'
  | 'username'
  | 'url'
  | 'urlMatchMode'
  | 'notes'
  | 'customFields'
  | 'otp';

/** Metadata-only entry untuk daftar revisi (zero plaintext secret). */
export interface ItemRevisionMeta {
  id: string;
  itemId: string;
  changedFields: ItemRevisionFieldKey[];
  reason: ItemRevisionReason;
  createdAt: number;
}

/** Payload JSON terenkripsi penuh yang didekripsi hanya saat user membuka 1 revisi. */
export interface ItemRevisionSnapshot {
  version: 1;
  title: string;
  username: string;
  url: string;
  urlMatchMode: UrlMatchMode;
  notes: string | null;
  otp: TotpConfig | null;
  customFields: Array<{
    label: string;
    fieldType: CustomFieldType;
    value: string;
    sortOrder: number;
  }>;
}

export interface ItemRevisionDetail extends ItemRevisionMeta {
  snapshot: ItemRevisionSnapshot;
}

// --- Fitur 2: Built-in Zero-Knowledge WebDAV Sync (v0.17.0) ---

export type WebDavSyncStatus =
  | 'idle'
  | 'syncing'
  | 'synced'
  | 'conflict'
  | 'pending_retry'
  | 'error';

export interface WebDavSyncConfigView {
  enabled: boolean;
  serverUrl: string;
  username: string;
  hasPassword: boolean;
  remotePath: string;
  autoSyncOnUnlock: boolean;
  autoSyncOnSave: boolean;
  allowInsecureLocalhost: boolean;
  lastSyncedAt: number | null;
  lastSyncedDbSha256: string | null;
  lastRemoteEtag: string | null;
  lastError: string | null;
  periodicSyncIntervalMinutes: number;
  pendingUpload: boolean;
  nextRetryAt: number | null;
}

export interface WebDavSyncConfigInput {
  enabled: boolean;
  serverUrl: string;
  username: string;
  /** Kosong/undefined = pertahankan password tersimpan yang sudah ada. */
  password?: string;
  remotePath: string;
  autoSyncOnUnlock: boolean;
  autoSyncOnSave: boolean;
  allowInsecureLocalhost?: boolean;
  periodicSyncIntervalMinutes?: number;
}

// --- Fitur 1: WebDAV New-Device Onboarding (v0.18.0) ---

export interface WebDavConnectionInput {
  serverUrl: string;
  username: string;
  password: string;
  remotePath: string;
  allowInsecureLocalhost?: boolean;
}

/** Ringkasan metadata vault remote hasil discovery (100% non-sensitif). */
export interface WebDavRemoteVaultSummary {
  vaultId: string;
  dbSha256: string;
  updatedAt: number;
  attachmentCount: number;
  appVersion: string;
  /** True jika vaultId sudah terdaftar di vault-registry.json perangkat ini. */
  alreadyExistsLocally: boolean;
  /** True jika vault.auth.json remote mensyaratkan Keyfile 2FA. */
  keyfileRequired: boolean;
}

export interface WebDavConnectVaultInput extends WebDavConnectionInput {
  remoteVaultId: string;
  /** Nama tampilan lokal untuk vault ini di vault-registry.json. */
  localVaultName: string;
  /** Opsional: aktifkan auto-sync langsung setelah terhubung (default: true). */
  autoSyncOnUnlock?: boolean;
  autoSyncOnSave?: boolean;
  periodicSyncIntervalMinutes?: number;
}

export interface WebDavConnectVaultResult {
  vault: VaultRegistryEntry;
  downloadedAttachments: number;
  /** False jika OS keyring (safeStorage) tidak tersedia sehingga user perlu simpan ulang password WebDAV setelah unlock. */
  credentialsSaved: boolean;
  keyfileRequired: boolean;
}

export interface WebDavSyncResult {
  outcome: 'pushed' | 'pulled' | 'up_to_date' | 'conflict';
  syncedAt: number;
  uploadedAttachments: number;
  downloadedAttachments: number;
  /** Diisi hanya saat outcome === 'conflict' agar UI langsung membuka SyncMergeConflictModal. */
  mergePreview?: VaultMergePreview;
}

export interface WebDavStatusEvent {
  vaultId: string;
  status: WebDavSyncStatus;
  lastSyncedAt: number | null;
  lastError: string | null;
  periodicSyncIntervalMinutes: number;
  pendingUpload: boolean;
  nextRetryAt: number | null;
  /** Diisi saat status === 'conflict' agar UI auto-sync dapat membuka modal merge. */
  mergePreview?: VaultMergePreview;
}

export type WebDavConflictResolution =
  | { strategy: 'smart_merge'; mergeChoices?: SmartMergeCommitPayload }
  | { strategy: 'keep_local' }
  | { strategy: 'keep_remote' };

// --- Fitur 3: Structured Search Operators (v0.17.0) ---

export type SearchHasFilter = '2fa' | 'notes' | 'attachments' | 'fields' | 'password';
export type SearchIsFilter = 'fav' | 'favorite' | 'dormant';

export interface ParsedSearchQuery {
  raw: string;
  freeTextTokens: string[];
  tags: string[];
  excludeTags: string[];
  folders: string[];
  excludeFolders: string[];
  urls: string[];
  excludeUrls: string[];
  has: SearchHasFilter[];
  excludeHas: SearchHasFilter[];
  is: SearchIsFilter[];
  excludeIs: SearchIsFilter[];
  hasOperators: boolean;
}
