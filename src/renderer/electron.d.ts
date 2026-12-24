import {
  AppNavigateEvent,
  Folder,
  Item,
  ItemDecrypted,
  ItemQuickCopyResult,
  QuickCopyField,
  CustomFieldInput,
  TotpConfig,
  Tag,
  Attachment,
  TrashEntryView,
  TrashPurgeResult,
  VaultMergePreview,
  SmartMergeCommitPayload,
  AuthenticatorItemSummary,
  BatchOtpCodeEntry,
  BulkOtpImportRequest,
  BulkOtpImportResult,
  BulkOtpExportRequest,
  BulkOtpExportResult,
  AppSettings,
  SearchResultItem,
  HealthReport,
  DuplicateMergePreview,
  DuplicateMergeRequest,
  DuplicateMergeResult,
  PasswordHistoryEntryDecrypted,
  BreachCheckReport,
  ImportFormat,
  ImportDialogResult,
  ImportPayload,
  CsvColumnMapping,
  CsvHeaderResult,
  DuplicateReport,
  DuplicateResolutionMap,
  GeneratedRecoveryKit,
  RecoveryKitInfo,
  AutoBackupSnapshotInfo,
  SnapshotVerificationResult,
  SnapshotRestoreRequest,
  SnapshotRestoreResult,
  VaultConflictInfo,
  VaultConflictResolution,
  VaultRegistryEntry,
  AttachmentPreviewPayload,
  AppLifecyclePreferences,
  TagWithCount,
  BulkOperationResult,
  PortableVaultManifest,
  ExportInspectResult,
  ConvertToPortableInput,
  ConvertToPortableResult,
  VaultExternalChangeInfo,
  UnlockThrottleStatus,
  ItemDuplicateOptions,
  ExportScope,
  AppUpdateInfo,
  AppUpdateProgress,
  QuickPickerCustomFieldMeta,
  AutoLockStatus,
  KeyfileStatus,
  KeyfileSelectionResult,
  SetKeyfileRequest,
  RemoveKeyfileRequest,
  AuditLogQueryOptions,
  AuditLogQueryResult,
  VaultLockReason,
  TrustedExtensionClient,
  PendingExtensionPairing,
  PairingApprovalPayload,
  PairingResolvedEvent,
  CrossVaultUnlockTargetRequest,
  CrossVaultInspectTargetResult,
  CrossVaultTransferRequest,
  CrossVaultTransferResult,
  ItemRevisionMeta,
  ItemRevisionDetail,
  ItemRevisionFieldKey,
  WebDavSyncConfigView,
  WebDavSyncConfigInput,
  WebDavSyncResult,
  WebDavStatusEvent,
  WebDavConflictResolution,
  WebDavConnectionInput,
  WebDavRemoteVaultSummary,
  WebDavConnectVaultInput,
  WebDavConnectVaultResult,
} from '../shared/types';

export type IpcResult<T> = { success: boolean; data: T; error?: string };

export interface ElectronAuthAPI {
  init(
    masterPassword: string,
    vaultId?: string,
    keyfilePath?: string,
  ): Promise<IpcResult<void> & { vaultId?: string }>;
  unlock(
    masterPassword: string,
    vaultId?: string,
    keyfilePath?: string,
  ): Promise<
    IpcResult<void> & {
      vaultId?: string;
      needsMigration?: boolean;
      argon2idUnavailable?: boolean;
      throttled?: boolean;
      retryAfterMs?: number;
      failedAttempts?: number;
    }
  >;
  lock(): Promise<IpcResult<void>>;
  changePassword(
    oldPassword: string,
    newPassword: string,
    vaultId?: string,
  ): Promise<IpcResult<void>>;
  check(): Promise<{ initialized: boolean; vaultId?: string | null; vaultName?: string | null }>;
  migrateKdf(): Promise<
    IpcResult<void> & {
      fallbackOccurred?: boolean;
      fallbackReason?: string;
      fallbackToPbkdf2?: boolean;
      /** True if the pre-migration backup file is still on disk after a failure. */
      backupAvailable?: boolean;
      /** Absolute path of the pre-migration backup file (if available). */
      backupPath?: string;
      /** Absolute path of the live vault file (if available). */
      vaultPath?: string;
      /** Human-readable manual-recovery instructions for the user. */
      manualRecoveryInstructions?: string;
      /** Stage of the migration pipeline that failed (for diagnostics). */
      failureStage?: string;
    }
  >;
  getKdfStatus(): Promise<
    IpcResult<{
      vaultId: string | null;
      kdfAlgorithm: 'pbkdf2' | 'argon2id' | null;
      argon2idAvailable: boolean;
      needsMigration: boolean;
    }>
  >;
  getRecoveryStatus(vaultId?: string): Promise<IpcResult<RecoveryKitInfo>>;
  generateRecoveryKey(masterPassword: string): Promise<IpcResult<GeneratedRecoveryKit>>;
  recoverWithKey(params: {
    vaultId: string;
    recoveryKey: string;
    newMasterPassword: string;
  }): Promise<
    IpcResult<GeneratedRecoveryKit> & {
      vaultId?: string;
      throttled?: boolean;
      retryAfterMs?: number;
      failedAttempts?: number;
    }
  >;
  getThrottleStatus(vaultId?: string): Promise<IpcResult<UnlockThrottleStatus>>;
  sendActivityHeartbeat(): Promise<IpcResult<void>>;
  extendAutoLock(): Promise<IpcResult<AutoLockStatus>>;
  getAutoLockStatus(): Promise<IpcResult<AutoLockStatus>>;
  onAutoLockStatus(callback: (status: AutoLockStatus) => void): void;
  removeAutoLockStatusListener(): void;
  onAuthLocked(
    callback: (payload: { vaultId: string | null; reason: VaultLockReason }) => void,
  ): void;
  removeAuthLockedListener(): void;
  getKeyfileStatus(vaultId?: string): Promise<IpcResult<KeyfileStatus>>;
  selectKeyfileDialog(): Promise<IpcResult<KeyfileSelectionResult | null>>;
  generateKeyfileDialog(): Promise<IpcResult<KeyfileSelectionResult | null>>;
  setKeyfile(request: SetKeyfileRequest): Promise<IpcResult<KeyfileStatus>>;
  removeKeyfile(request: RemoveKeyfileRequest): Promise<IpcResult<KeyfileStatus>>;
  // SECURITY: Remove all IPC listeners to prevent lingering references on lock
  cleanupListeners(): void;
}

export interface ElectronAuditAPI {
  getEvents(options?: AuditLogQueryOptions): Promise<IpcResult<AuditLogQueryResult>>;
  clear(): Promise<IpcResult<void>>;
}

export interface ElectronFoldersAPI {
  getTree(): Promise<IpcResult<Folder[]>>;
  create(parentId: string | null, name: string, emoji?: string): Promise<IpcResult<Folder>>;
  update(
    id: string,
    fields: { name?: string; emoji?: string; coverImage?: string },
  ): Promise<IpcResult<Folder | null>>;
  move(id: string, newParentId: string | null, sortOrder: number): Promise<IpcResult<Folder[]>>;
  delete(id: string): Promise<IpcResult<void>>;
  restore(id: string): Promise<IpcResult<Folder[]>>;
}

export interface ElectronItemsAPI {
  getAll(): Promise<IpcResult<Item[]>>;
  getByFolder(folderId: string): Promise<IpcResult<Item[]>>;
  getById(id: string): Promise<IpcResult<ItemDecrypted | null>>;
  create(
    folderId: string,
    fields: {
      title: string;
      username?: string;
      password?: string | null;
      url?: string;
      urlMatchMode?: 'base_domain' | 'host' | 'host_port' | 'exact' | 'never';
      notes?: string | null;
      emoji?: string | null;
      coverImage?: string | null;
      otpConfig?: TotpConfig | null;
      customFields?: CustomFieldInput[];
    },
  ): Promise<IpcResult<ItemDecrypted>>;
  update(
    id: string,
    fields: {
      title?: string;
      username?: string;
      password?: string | null;
      url?: string;
      urlMatchMode?: 'base_domain' | 'host' | 'host_port' | 'exact' | 'never';
      notes?: string | null;
      emoji?: string | null;
      coverImage?: string | null;
      isFavorite?: boolean;
      sortOrder?: number;
      otpConfig?: TotpConfig | null;
      customFields?: CustomFieldInput[];
    },
  ): Promise<IpcResult<ItemDecrypted | null>>;
  delete(id: string): Promise<IpcResult<void>>;
  restore(id: string): Promise<IpcResult<ItemDecrypted>>;
  toggleFavorite(id: string): Promise<IpcResult<ItemDecrypted | null>>;
  search(query: string): Promise<IpcResult<Item[]>>;
  quickCopy(itemId: string, field: QuickCopyField): Promise<IpcResult<ItemQuickCopyResult>>;
  searchByTag(tagId: string): Promise<IpcResult<Item[]>>;
  getPasswordHistory(itemId: string): Promise<IpcResult<PasswordHistoryEntryDecrypted[]>>;
  restorePasswordHistory(itemId: string, historyId: string): Promise<IpcResult<ItemDecrypted>>;
  clearPasswordHistory(itemId: string): Promise<IpcResult<void>>;
  move(itemId: string, targetFolderId: string): Promise<IpcResult<Item | null>>;
  getFavorites(): Promise<IpcResult<Item[]>>;
  bulkMove(itemIds: string[], targetFolderId: string): Promise<IpcResult<BulkOperationResult>>;
  bulkDelete(itemIds: string[]): Promise<IpcResult<BulkOperationResult>>;
  bulkAttachTag(itemIds: string[], tagId: string): Promise<IpcResult<BulkOperationResult>>;
  bulkDetachTag(itemIds: string[], tagId: string): Promise<IpcResult<BulkOperationResult>>;
  bulkToggleFavorite(
    itemIds: string[],
    isFavorite: boolean,
  ): Promise<IpcResult<BulkOperationResult>>;
  getAttachmentItemIds(): Promise<IpcResult<string[]>>;
  getRevisions(itemId: string): Promise<IpcResult<ItemRevisionMeta[]>>;
  getRevisionDetail(itemId: string, revisionId: string): Promise<IpcResult<ItemRevisionDetail>>;
  restoreRevision(
    itemId: string,
    revisionId: string,
    fields?: ItemRevisionFieldKey[],
  ): Promise<IpcResult<ItemDecrypted>>;
  clearRevisions(itemId: string): Promise<IpcResult<void>>;
  duplicate(itemId: string, options?: ItemDuplicateOptions): Promise<IpcResult<ItemDecrypted>>;
  recordUsage(itemId: string): Promise<IpcResult<void>>;
  resetUsage(): Promise<IpcResult<void>>;
  onItemsChanged(callback: (payload: { reason?: string; itemId?: string }) => void): void;
  removeItemsChangedListener(): void;
}

export interface ElectronWebDavAPI {
  getConfig(vaultId?: string): Promise<IpcResult<WebDavSyncConfigView | null>>;
  saveConfig(
    config: WebDavSyncConfigInput,
    vaultId?: string,
  ): Promise<IpcResult<WebDavSyncConfigView>>;
  clearConfig(vaultId?: string): Promise<IpcResult<void>>;
  testConnection(
    config: WebDavSyncConfigInput,
    vaultId?: string,
  ): Promise<IpcResult<{ ok: boolean; status?: number; message?: string }>>;
  syncNow(vaultId?: string): Promise<IpcResult<WebDavSyncResult>>;
  resolveConflict(resolution: WebDavConflictResolution): Promise<IpcResult<WebDavSyncResult>>;
  discoverVaults(input: WebDavConnectionInput): Promise<IpcResult<WebDavRemoteVaultSummary[]>>;
  connectVault(input: WebDavConnectVaultInput): Promise<IpcResult<WebDavConnectVaultResult>>;
  notifyOnline(vaultId?: string): Promise<IpcResult<{ triggered: boolean }>>;
  onStatusChanged(callback: (status: WebDavStatusEvent) => void): void;
  removeStatusChangedListener(): void;
}

export interface ElectronTagsAPI {
  getAll(): Promise<Tag[]>;
  getAllWithCounts(): Promise<TagWithCount[]>;
  create(name: string, color?: string): Promise<Tag>;
  attach(itemId: string, tagId: string): Promise<void>;
  detach(itemId: string, tagId: string): Promise<void>;
  delete(id: string): Promise<void>;
  update(id: string, fields: { name?: string; color?: string }): Promise<IpcResult<Tag>>;
}

export interface ElectronFilesAPI {
  getByItem(itemId: string): Promise<IpcResult<Attachment[]>>;
  attach(itemId: string, filePath: string): Promise<IpcResult<Attachment>>;
  download(
    attachmentId: string,
  ): Promise<IpcResult<{ filePath: string; fileName: string; mimeType: string }>>;
  preview(attachmentId: string): Promise<IpcResult<AttachmentPreviewPayload>>;
  saveAs(attachmentId: string): Promise<IpcResult<{ filePath: string; fileName: string } | null>>;
  delete(attachmentId: string): Promise<IpcResult<Attachment | null>>;
}

export interface ElectronCoversAPI {
  upload(filePath: string): Promise<string>;
  read(coverName: string): Promise<string>;
  delete(coverName: string): Promise<void>;
}

export interface ElectronSearchAPI {
  items(query: string): Promise<SearchResultItem[]>;
  itemsByTag(tagId: string): Promise<SearchResultItem[]>;
}

export interface ElectronSettingsAPI {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  getAll(): Promise<AppSettings>;
}

export interface ElectronAppAPI {
  getLifecyclePrefs(): Promise<IpcResult<AppLifecyclePreferences>>;
  setLifecyclePrefs(
    prefs: Partial<AppLifecyclePreferences>,
  ): Promise<IpcResult<AppLifecyclePreferences>>;
  onNavigate(callback: (event: AppNavigateEvent) => void): void;
  removeNavigateListener(): void;
}

export interface ElectronTrashAPI {
  get(): Promise<IpcResult<TrashEntryView[]>>;
  restore(originalId: string, originalType: 'folder' | 'item'): Promise<IpcResult<void>>;
  permanentDelete(id: string): Promise<IpcResult<void>>;
  empty(): Promise<IpcResult<void>>;
  purge(): Promise<IpcResult<TrashPurgeResult>>;
}

export interface ElectronShortcutsAPI {
  getBindings(): Promise<{
    COPY_PASSWORD: string;
    COPY_USERNAME: string;
    LOCK_VAULT: string;
    QUICK_PICKER: string;
  }>;
  updateBinding(action: string, accelerator: string): Promise<{ valid: boolean; error?: string }>;
  register(): Promise<{ success: boolean }>;
  unregister(): Promise<void>;
  enabledState(locked: boolean): Promise<{ success: boolean }>;
  onAction(callback: (action: { action: string }) => void): void;
  removeActionListener(): void;
  resetDefaults(): Promise<{ success: boolean }>;
}

export interface ElectronWindowAPI {
  minimize(): Promise<void>;
  maximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
}

export interface ElectronImportAPI {
  openFileDialog(format: ImportFormat): Promise<IpcResult<ImportDialogResult>>;
  parseFile(
    params: ImportDialogResult & { passphrase?: string },
  ): Promise<IpcResult<ImportPayload>>;
  inspectEncrypted(content: string): Promise<IpcResult<ExportInspectResult>>;
  getCsvHeaders(content: string): Promise<IpcResult<CsvHeaderResult>>;
  parseGenericCsv(params: {
    content: string;
    columnMapping: CsvColumnMapping;
  }): Promise<IpcResult<ImportPayload>>;
  checkDuplicates(payload: ImportPayload): Promise<IpcResult<DuplicateReport>>;
  commitImport(params: {
    payload: ImportPayload;
    resolutionMap: DuplicateResolutionMap;
  }): Promise<IpcResult<{ importedCount: number; replacedCount: number }>>;
}

export interface ElectronExportAPI {
  exportData(
    format: 'encrypted-json' | 'json-plain' | 'csv',
    exportPassphrase?: string,
    scope?: ExportScope,
  ): Promise<IpcResult<{ filePath: string }>>;
  onProgress(callback: (progress: { percent: number; phase: string }) => void): void;
  removeProgressListener(): void;
}

export interface ElectronHealthAPI {
  analyze(oldDays?: number): Promise<IpcResult<HealthReport>>;
  checkBreaches(): Promise<IpcResult<BreachCheckReport>>;
  getCachedBreaches(): Promise<IpcResult<BreachCheckReport | null>>;
  clearCachedBreaches(): Promise<{ success: boolean; error?: string }>;
  previewDuplicateMerge(itemIds: string[]): Promise<IpcResult<DuplicateMergePreview>>;
  mergeDuplicates(request: DuplicateMergeRequest): Promise<IpcResult<DuplicateMergeResult>>;
  onBreachProgress(callback: (progress: { completed: number; total: number }) => void): void;
  removeBreachProgressListener(): void;
}

export interface ElectronOtpAPI {
  /**
   * Generate a TOTP code for an item. The secret is decrypted and used
   * entirely within the main process — only the code string is returned.
   * SECURITY: The plaintext secret never reaches the renderer.
   */
  generate(itemId: string): Promise<IpcResult<{ code: string; remaining: number }>>;
  /**
   * Retrieve the OTP config (including secret) for an item.
   * Used by OtpSection in edit mode. The renderer MUST NOT persist
   * the secret in Zustand or any state management store.
   */
  getConfig(itemId: string): Promise<IpcResult<TotpConfig | null>>;
  /**
   * Check for system clock drift that could affect TOTP code validity.
   * No network request is made — the check is purely heuristic.
   * Returns an object indicating whether concerning drift was detected.
   */
  checkTimeSync(): Promise<
    IpcResult<{
      driftDetected: boolean;
      driftMs: number;
      period: number;
    }>
  >;
  listConfigured(): Promise<IpcResult<AuthenticatorItemSummary[]>>;
  generateBatch(itemIds: string[]): Promise<IpcResult<BatchOtpCodeEntry[]>>;
  bulkImport(request: BulkOtpImportRequest): Promise<IpcResult<BulkOtpImportResult>>;
  bulkExport(request: BulkOtpExportRequest): Promise<
    IpcResult<BulkOtpExportResult> & {
      throttled?: boolean;
      retryAfterMs?: number;
    }
  >;
}

export interface ElectronQuickPickerAPI {
  search(query: string): Promise<{ success: boolean; data: unknown[] }>;
  getCustomFields(
    itemId: string,
  ): Promise<{ success: boolean; data: QuickPickerCustomFieldMeta[] }>;
  action(
    itemId: string,
    action: string,
    fieldId?: string,
  ): Promise<{
    success: boolean;
    data?: {
      action: string;
      clipboard?: {
        clearAfterSeconds: number;
        message: string;
      };
    } | null;
  }>;
  show(): Promise<void>;
  hide(): Promise<void>;
  getItems(): Promise<{ success: boolean; data: unknown[] }>;
  onItems(callback: (items: unknown[]) => void): void;
  onFocusSearch(callback: () => void): void;
  removeItemsListener(): void;
  removeFocusSearchListener(): void;
}

export interface ElectronUpdatesAPI {
  check(): Promise<boolean>;
  download(): Promise<void>;
  quitAndInstall(): void;
  onAvailable(callback: (info: AppUpdateInfo) => void): void;
  onNotAvailable(callback: () => void): void;
  onDownloadProgress(callback: (progress: AppUpdateProgress) => void): void;
  onDownloaded(callback: () => void): void;
  onError(callback: (error: { message: string }) => void): void;
  // SECURITY: Remove all update-related IPC listeners to prevent lingering references
  removeAllListeners(): void;
}

export interface ElectronVaultsAPI {
  list(): Promise<IpcResult<VaultRegistryEntry[]>>;
  create(params: {
    name: string;
    masterPassword: string;
    description?: string | null;
    color?: string | null;
    icon?: string | null;
    isDefault?: boolean;
    customDatabasePath?: string;
    storageMode?: 'managed' | 'portable';
    portableDirectory?: string;
    keyfilePath?: string;
  }): Promise<IpcResult<VaultRegistryEntry>>;
  select(
    vaultId: string,
    masterPassword: string,
    keyfilePath?: string,
  ): Promise<
    IpcResult<{ vaultId: string }> & {
      throttled?: boolean;
      retryAfterMs?: number;
      failedAttempts?: number;
    }
  >;
  rename(vaultId: string, name: string): Promise<IpcResult<VaultRegistryEntry>>;
  delete(
    vaultId: string,
    deleteDatabaseFile?: boolean,
    deleteAttachments?: boolean,
  ): Promise<IpcResult<VaultRegistryEntry>>;
  setDefault(vaultId: string): Promise<IpcResult<VaultRegistryEntry>>;
  revealLocation(vaultId: string): Promise<IpcResult<void>>;
  getActive(): Promise<IpcResult<{ vaultId: string | null; vault: VaultRegistryEntry | null }>>;
  openFileDialog(): Promise<IpcResult<{ filePath: string; fileName: string }>>;
  importExisting(params: {
    filePath: string;
    name: string;
  }): Promise<IpcResult<VaultRegistryEntry>>;
  backupFileDialog(vaultId: string): Promise<IpcResult<{ filePath: string }>>;
  backup(params: { vaultId: string; filePath: string }): Promise<IpcResult<void>>;
  restoreFileDialog(): Promise<IpcResult<{ filePath: string; vaultName: string }>>;
  restore(params: {
    filePath: string;
    name: string;
  }): Promise<IpcResult<{ vaultId: string; vaultName: string }>>;
  onConflictDetected(callback: (info: VaultConflictInfo) => void): void;
  removeConflictDetectedListener(): void;
  resolveConflict(params: {
    vaultId: string;
    resolution: VaultConflictResolution;
    mergeChoices?: SmartMergeCommitPayload;
  }): Promise<IpcResult<void>>;
  inspectMerge(vaultId: string): Promise<IpcResult<VaultMergePreview>>;
  selectPortableDirDialog(): Promise<IpcResult<{ directoryPath: string } | null>>;
  inspectPortableDir(directoryPath: string): Promise<IpcResult<PortableVaultInspectResult>>;
  linkPortable(params: {
    directoryPath: string;
    displayName?: string;
  }): Promise<IpcResult<VaultRegistryEntry>>;
  convertToPortable(params: ConvertToPortableInput): Promise<IpcResult<ConvertToPortableResult>>;
  reloadFromDisk(): Promise<IpcResult<void>>;
  onExternalChangeDetected(callback: (info: VaultExternalChangeInfo) => void): void;
  removeExternalChangeDetectedListener(): void;
  inspectTransferTarget(
    req: CrossVaultUnlockTargetRequest,
  ): Promise<
    IpcResult<CrossVaultInspectTargetResult> & { throttled?: boolean; retryAfterMs?: number }
  >;
  transferItems(
    req: CrossVaultTransferRequest,
  ): Promise<IpcResult<CrossVaultTransferResult> & { throttled?: boolean; retryAfterMs?: number }>;
}

export interface PortableVaultInspectResult {
  valid: boolean;
  reason?: string;
  manifest?: PortableVaultManifest;
  directoryPath?: string;
  alreadyLinked?: boolean;
}

export interface ElectronBackupAPI {
  listSnapshots(vaultId?: string): Promise<IpcResult<AutoBackupSnapshotInfo[]>>;
  createNow(vaultId?: string): Promise<IpcResult<AutoBackupSnapshotInfo>>;
  deleteSnapshot(filePath: string): Promise<IpcResult<void>>;
  selectDirectory(): Promise<IpcResult<{ directoryPath: string } | null>>;
  verifySnapshot(filePath: string): Promise<IpcResult<SnapshotVerificationResult>>;
  revealSnapshot(filePath: string): Promise<IpcResult<void>>;
  restoreSnapshot(request: SnapshotRestoreRequest): Promise<IpcResult<SnapshotRestoreResult>>;
}

export interface ElectronClipboardAPI {
  copy(
    text: string,
    options: unknown,
  ): Promise<{ success: boolean; clearAfterSeconds?: number; message?: string; error?: string }>;
  clear(): Promise<{ success: boolean }>;
  status(): Promise<{
    success: boolean;
    data: {
      hasAutoClear: boolean;
      clearInSeconds: number | null;
      message: string | null;
      type: string | null;
    };
  }>;
  onStatusChange(
    callback: (status: {
      hasAutoClear: boolean;
      clearInSeconds: number | null;
      message: string | null;
      type: string | null;
    }) => void,
  ): void;
  clearStatusListener(): void;
}

export interface ElectronExtensionAPI {
  getStatus(): Promise<{ success: boolean; data: unknown; error?: string }>;
  installHost(
    allowedExtensionIds?: string[],
  ): Promise<{ success: boolean; data: unknown; error?: string }>;
  uninstallHost(): Promise<{ success: boolean; data: unknown; error?: string }>;
  openStore(browser: 'chrome' | 'firefox' | 'edge'): Promise<{ success: boolean; error?: string }>;
  listTrusted(): Promise<{ success: boolean; data?: TrustedExtensionClient[]; error?: string }>;
  revokeTrusted(clientId: string): Promise<{ success: boolean; error?: string }>;
  approvePairing(payload: PairingApprovalPayload): Promise<{ success: boolean; error?: string }>;
  rejectPairing(pairingId: string): Promise<{ success: boolean; error?: string }>;
  /** Mengembalikan fungsi cleanup untuk melepas listener push pairing. */
  onPairingRequest(callback: (request: PendingExtensionPairing) => void): () => void;
  onPairingResolved(callback: (event: PairingResolvedEvent) => void): () => void;
}

export interface ElectronAPI {
  auth: ElectronAuthAPI;
  audit: ElectronAuditAPI;
  backup: ElectronBackupAPI;
  import: ElectronImportAPI;
  export: ElectronExportAPI;
  vaults: ElectronVaultsAPI;
  folders: ElectronFoldersAPI;
  items: ElectronItemsAPI;
  webdav: ElectronWebDavAPI;
  tags: ElectronTagsAPI;
  files: ElectronFilesAPI;
  covers: ElectronCoversAPI;
  search: ElectronSearchAPI;
  settings: ElectronSettingsAPI;
  app: ElectronAppAPI;
  trash: ElectronTrashAPI;
  health: ElectronHealthAPI;
  otp: ElectronOtpAPI;
  window: ElectronWindowAPI;
  shortcuts: ElectronShortcutsAPI;
  updates: ElectronUpdatesAPI;
  quickPicker: ElectronQuickPickerAPI;
  clipboard: ElectronClipboardAPI;
  extension: ElectronExtensionAPI;
}

declare global {
  interface Window {
    electron: ElectronAPI;
  }
}
