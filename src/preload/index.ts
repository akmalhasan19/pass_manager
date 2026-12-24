import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import { IPC_CHANNELS } from '../shared/ipcChannels';
import type {
  AppNavigateEvent,
  ImportFormat,
  VaultConflictInfo,
  VaultConflictResolution,
  AppLifecyclePreferences,
  ConvertToPortableInput,
  VaultExternalChangeInfo,
  ItemDuplicateOptions,
  ExportScope,
  BulkOtpExportRequest,
  AutoLockStatus,
  KeyfileStatus,
  KeyfileSelectionResult,
  SetKeyfileRequest,
  RemoveKeyfileRequest,
  AuditLogQueryOptions,
  AuditLogQueryResult,
  VaultLockReason,
  BreachCheckReport,
  DuplicateMergePreview,
  DuplicateMergeRequest,
  DuplicateMergeResult,
  TrustedExtensionClient,
  PendingExtensionPairing,
  PairingApprovalPayload,
  PairingResolvedEvent,
  CrossVaultUnlockTargetRequest,
  CrossVaultTransferRequest,
  ItemRevisionFieldKey,
  WebDavSyncConfigInput,
  WebDavConflictResolution,
  WebDavStatusEvent,
  WebDavConnectionInput,
  WebDavConnectVaultInput,
} from '../shared/types';

const api = {
  import: {
    openFileDialog: (format: ImportFormat) =>
      ipcRenderer.invoke(IPC_CHANNELS.IMPORT_OPEN_FILE_DIALOG, { format }),
    parseFile: (params: {
      format: ImportFormat;
      filePath: string;
      content: string;
      passphrase?: string;
    }) => ipcRenderer.invoke(IPC_CHANNELS.IMPORT_PARSE_FILE, params),
    inspectEncrypted: (content: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.IMPORT_INSPECT_ENCRYPTED, { content }),
    getCsvHeaders: (content: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.IMPORT_GET_CSV_HEADERS, { content }),
    parseGenericCsv: (params: {
      content: string;
      columnMapping: import('../shared/types').CsvColumnMapping;
    }) => ipcRenderer.invoke(IPC_CHANNELS.IMPORT_PARSE_GENERIC_CSV, params),
    checkDuplicates: (payload: import('../shared/types').ImportPayload) =>
      ipcRenderer.invoke(IPC_CHANNELS.IMPORT_CHECK_DUPLICATES, { payload }),
    commitImport: (params: {
      payload: import('../shared/types').ImportPayload;
      resolutionMap: import('../shared/types').DuplicateResolutionMap;
    }) => ipcRenderer.invoke(IPC_CHANNELS.IMPORT_COMMIT, params),
  },

  export: {
    exportData: (
      format: 'encrypted-json' | 'json-plain' | 'csv',
      exportPassphrase?: string,
      scope?: ExportScope,
    ) => ipcRenderer.invoke(IPC_CHANNELS.EXPORT_DATA, { format, exportPassphrase, scope }),
    onProgress: (callback: (progress: { percent: number; phase: string }) => void) =>
      ipcRenderer.on(IPC_CHANNELS.EXPORT_PROGRESS, (_event, progress) => callback(progress)),
    removeProgressListener: () => ipcRenderer.removeAllListeners(IPC_CHANNELS.EXPORT_PROGRESS),
  },

  auth: {
    init: (masterPassword: string, vaultId?: string, keyfilePath?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_INIT, { masterPassword, vaultId, keyfilePath }),
    unlock: (masterPassword: string, vaultId?: string, keyfilePath?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_UNLOCK, { masterPassword, vaultId, keyfilePath }),
    lock: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_LOCK),
    changePassword: (oldPassword: string, newPassword: string, vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_CHANGE_PASSWORD, { oldPassword, newPassword, vaultId }),
    check: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CHECK),
    migrateKdf: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_MIGRATE_KDF),
    getKdfStatus: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_KDF_STATUS),
    getRecoveryStatus: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_RECOVERY_STATUS, { vaultId }),
    generateRecoveryKey: (masterPassword: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GENERATE_RECOVERY_KEY, { masterPassword }),
    recoverWithKey: (params: { vaultId: string; recoveryKey: string; newMasterPassword: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_RECOVER_WITH_KEY, params),
    getThrottleStatus: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_THROTTLE_STATUS, { vaultId }),
    sendActivityHeartbeat: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_ACTIVITY_HEARTBEAT),
    extendAutoLock: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_EXTEND_AUTO_LOCK),
    getAutoLockStatus: () =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_AUTO_LOCK_STATUS) as Promise<{
        success: boolean;
        data?: AutoLockStatus;
        error?: string;
      }>,
    onAutoLockStatus: (callback: (status: AutoLockStatus) => void) =>
      ipcRenderer.on(IPC_CHANNELS.AUTH_AUTO_LOCK_STATUS, (_event, status) => callback(status)),
    removeAutoLockStatusListener: () =>
      ipcRenderer.removeAllListeners(IPC_CHANNELS.AUTH_AUTO_LOCK_STATUS),
    onAuthLocked: (
      callback: (payload: { vaultId: string | null; reason: VaultLockReason }) => void,
    ) => ipcRenderer.on(IPC_CHANNELS.AUTH_LOCKED, (_event, payload) => callback(payload)),
    removeAuthLockedListener: () => ipcRenderer.removeAllListeners(IPC_CHANNELS.AUTH_LOCKED),
    getKeyfileStatus: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_KEYFILE_STATUS, { vaultId }) as Promise<{
        success: boolean;
        data?: KeyfileStatus;
        error?: string;
      }>,
    selectKeyfileDialog: () =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_SELECT_KEYFILE_DIALOG) as Promise<{
        success: boolean;
        data?: KeyfileSelectionResult | null;
        error?: string;
      }>,
    generateKeyfileDialog: () =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GENERATE_KEYFILE_DIALOG) as Promise<{
        success: boolean;
        data?: KeyfileSelectionResult | null;
        error?: string;
      }>,
    setKeyfile: (request: SetKeyfileRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_SET_KEYFILE, request),
    removeKeyfile: (request: RemoveKeyfileRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_REMOVE_KEYFILE, request),
    // SECURITY: Clean up all IPC listeners to prevent lingering references
    // after lock or when the renderer no longer needs them.
    cleanupListeners: () => removeAllSensitiveListeners(),
  },

  audit: {
    getEvents: (options?: AuditLogQueryOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUDIT_GET_EVENTS, options) as Promise<{
        success: boolean;
        data?: AuditLogQueryResult;
        error?: string;
      }>,
    clear: () => ipcRenderer.invoke(IPC_CHANNELS.AUDIT_CLEAR),
  },

  vaults: {
    list: () => ipcRenderer.invoke(IPC_CHANNELS.VAULT_LIST),
    create: (params: {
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
    }) => ipcRenderer.invoke(IPC_CHANNELS.VAULT_CREATE, params),
    select: (vaultId: string, masterPassword: string, keyfilePath?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_SELECT, { vaultId, masterPassword, keyfilePath }),
    rename: (vaultId: string, name: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_RENAME, { vaultId, name }),
    delete: (vaultId: string, deleteDatabaseFile?: boolean, deleteAttachments?: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_DELETE, {
        vaultId,
        deleteDatabaseFile,
        deleteAttachments,
      }),
    setDefault: (vaultId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_SET_DEFAULT, { vaultId }),
    revealLocation: (vaultId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_REVEAL_LOCATION, { vaultId }),
    getActive: () => ipcRenderer.invoke(IPC_CHANNELS.VAULT_GET_ACTIVE),
    openFileDialog: () => ipcRenderer.invoke(IPC_CHANNELS.VAULT_IMPORT_FILE_DIALOG),
    importExisting: (params: { filePath: string; name: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_IMPORT, params),
    backupFileDialog: (vaultId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_BACKUP_FILE_DIALOG, { vaultId }),
    backup: (params: { vaultId: string; filePath: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_BACKUP, params),
    restoreFileDialog: () => ipcRenderer.invoke(IPC_CHANNELS.VAULT_RESTORE_FILE_DIALOG),
    restore: (params: { filePath: string; name: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_RESTORE, params),
    onConflictDetected: (callback: (info: VaultConflictInfo) => void) =>
      ipcRenderer.on(IPC_CHANNELS.VAULT_CONFLICT_DETECTED, (_event, info) => callback(info)),
    removeConflictDetectedListener: () =>
      ipcRenderer.removeAllListeners(IPC_CHANNELS.VAULT_CONFLICT_DETECTED),
    resolveConflict: (params: {
      vaultId: string;
      resolution: VaultConflictResolution;
      mergeChoices?: import('../shared/types').SmartMergeCommitPayload;
    }) => ipcRenderer.invoke(IPC_CHANNELS.VAULT_RESOLVE_CONFLICT, params),
    inspectMerge: (vaultId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_INSPECT_MERGE, { vaultId }),
    selectPortableDirDialog: () =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_SELECT_PORTABLE_DIR_DIALOG),
    inspectPortableDir: (directoryPath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_INSPECT_PORTABLE_DIR, { directoryPath }),
    linkPortable: (params: { directoryPath: string; displayName?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_LINK_PORTABLE, params),
    convertToPortable: (params: ConvertToPortableInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_CONVERT_TO_PORTABLE, params),
    reloadFromDisk: () => ipcRenderer.invoke(IPC_CHANNELS.VAULT_RELOAD_FROM_DISK),
    onExternalChangeDetected: (callback: (info: VaultExternalChangeInfo) => void) =>
      ipcRenderer.on(IPC_CHANNELS.VAULT_EXTERNAL_CHANGE_DETECTED, (_event, info) => callback(info)),
    removeExternalChangeDetectedListener: () =>
      ipcRenderer.removeAllListeners(IPC_CHANNELS.VAULT_EXTERNAL_CHANGE_DETECTED),
    inspectTransferTarget: (req: CrossVaultUnlockTargetRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_INSPECT_TRANSFER_TARGET, req),
    transferItems: (req: CrossVaultTransferRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.VAULT_TRANSFER_ITEMS, req),
  },

  backup: {
    listSnapshots: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BACKUP_LIST_SNAPSHOTS, { vaultId }),
    createNow: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BACKUP_CREATE_NOW, { vaultId }),
    deleteSnapshot: (filePath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BACKUP_DELETE_SNAPSHOT, { filePath }),
    selectDirectory: () => ipcRenderer.invoke(IPC_CHANNELS.BACKUP_SELECT_DIRECTORY),
    verifySnapshot: (filePath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BACKUP_VERIFY_SNAPSHOT, { filePath }),
    revealSnapshot: (filePath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.BACKUP_REVEAL_SNAPSHOT, { filePath }),
    restoreSnapshot: (request: {
      filePath: string;
      mode: 'new_vault' | 'overwrite_active';
      newVaultName?: string;
      masterPassword?: string;
    }) => ipcRenderer.invoke(IPC_CHANNELS.BACKUP_RESTORE_SNAPSHOT, request),
  },

  folders: {
    getTree: () => ipcRenderer.invoke(IPC_CHANNELS.FOLDER_GET_TREE),
    create: (parentId: string | null, name: string, emoji?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FOLDER_CREATE, { parentId, name, emoji }),
    update: (id: string, fields: { name?: string; emoji?: string; coverImage?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.FOLDER_UPDATE, { id, ...fields }),
    move: (id: string, newParentId: string | null, sortOrder: number) =>
      ipcRenderer.invoke(IPC_CHANNELS.FOLDER_MOVE, { id, newParentId, sortOrder }),
    delete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.FOLDER_DELETE, { id }),
    restore: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.FOLDER_RESTORE, { id }),
  },

  items: {
    getAll: () => ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_ALL),
    getByFolder: (folderId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_BY_FOLDER, { folderId }),
    getById: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_BY_ID, { id }),
    create: (
      folderId: string,
      fields: {
        title: string;
        username?: string;
        passwordEncrypted?: ArrayBuffer | null;
        url?: string;
        urlMatchMode?: 'base_domain' | 'host' | 'host_port' | 'exact' | 'never';
        notesEncrypted?: ArrayBuffer | null;
        emoji?: string | null;
        coverImage?: string | null;
      },
    ) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_CREATE, { folderId, ...fields }),
    update: (
      id: string,
      fields: {
        title?: string;
        username?: string;
        passwordEncrypted?: ArrayBuffer | null;
        url?: string;
        urlMatchMode?: 'base_domain' | 'host' | 'host_port' | 'exact' | 'never';
        notesEncrypted?: ArrayBuffer | null;
        emoji?: string | null;
        coverImage?: string | null;
        isFavorite?: boolean;
        sortOrder?: number;
      },
    ) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_UPDATE, { id, ...fields }),
    delete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_DELETE, { id }),
    restore: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_RESTORE, { id }),
    toggleFavorite: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_TOGGLE_FAVORITE, { id }),
    search: (query: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_SEARCH, { query }),
    quickCopy: (itemId: string, field: 'username' | 'password' | 'otp') =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_QUICK_COPY, { itemId, field }),
    searchByTag: (tagId: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_SEARCH_BY_TAG, { tagId }),
    getPasswordHistory: (itemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_PASSWORD_HISTORY, { itemId }),
    restorePasswordHistory: (itemId: string, historyId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_RESTORE_PASSWORD_HISTORY, { itemId, historyId }),
    clearPasswordHistory: (itemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_CLEAR_PASSWORD_HISTORY, { itemId }),
    move: (itemId: string, targetFolderId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_MOVE, { itemId, targetFolderId }),
    getFavorites: () => ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_FAVORITES),
    bulkMove: (itemIds: string[], targetFolderId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_BULK_MOVE, { itemIds, targetFolderId }),
    bulkDelete: (itemIds: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_BULK_DELETE, { itemIds }),
    bulkAttachTag: (itemIds: string[], tagId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_BULK_ATTACH_TAG, { itemIds, tagId }),
    bulkDetachTag: (itemIds: string[], tagId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_BULK_DETACH_TAG, { itemIds, tagId }),
    bulkToggleFavorite: (itemIds: string[], isFavorite: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_BULK_TOGGLE_FAVORITE, { itemIds, isFavorite }),
    getAttachmentItemIds: () => ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_ATTACHMENT_ITEM_IDS),
    getRevisions: (itemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_REVISIONS, { itemId }),
    getRevisionDetail: (itemId: string, revisionId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_GET_REVISION_DETAIL, { itemId, revisionId }),
    restoreRevision: (itemId: string, revisionId: string, fields?: ItemRevisionFieldKey[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_RESTORE_REVISION, { itemId, revisionId, fields }),
    clearRevisions: (itemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_CLEAR_REVISIONS, { itemId }),
    duplicate: (itemId: string, options?: ItemDuplicateOptions) =>
      ipcRenderer.invoke(IPC_CHANNELS.ITEM_DUPLICATE, { itemId, options }),
    recordUsage: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_RECORD_USAGE, { itemId }),
    resetUsage: () => ipcRenderer.invoke(IPC_CHANNELS.ITEM_RESET_USAGE),
    onItemsChanged: (callback: (payload: { reason?: string; itemId?: string }) => void) =>
      ipcRenderer.on(IPC_CHANNELS.VAULT_ITEMS_CHANGED, (_event, payload) => callback(payload)),
    removeItemsChangedListener: () =>
      ipcRenderer.removeAllListeners(IPC_CHANNELS.VAULT_ITEMS_CHANGED),
  },

  webdav: {
    getConfig: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_GET_CONFIG, { vaultId }),
    saveConfig: (config: WebDavSyncConfigInput, vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_SAVE_CONFIG, { vaultId, config }),
    clearConfig: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_CLEAR_CONFIG, { vaultId }),
    testConnection: (config: WebDavSyncConfigInput, vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_TEST_CONNECTION, { vaultId, config }),
    syncNow: (vaultId?: string) => ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_SYNC_NOW, { vaultId }),
    resolveConflict: (resolution: WebDavConflictResolution) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_RESOLVE_CONFLICT, { resolution }),
    discoverVaults: (input: WebDavConnectionInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_DISCOVER_VAULTS, input),
    connectVault: (input: WebDavConnectVaultInput) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_CONNECT_VAULT, input),
    notifyOnline: (vaultId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.WEBDAV_NOTIFY_ONLINE, { vaultId }),
    onStatusChanged: (callback: (status: WebDavStatusEvent) => void) =>
      ipcRenderer.on(IPC_CHANNELS.WEBDAV_STATUS_CHANGED, (_event, status) => callback(status)),
    removeStatusChangedListener: () =>
      ipcRenderer.removeAllListeners(IPC_CHANNELS.WEBDAV_STATUS_CHANGED),
  },

  tags: {
    getAll: () => ipcRenderer.invoke(IPC_CHANNELS.TAG_GET_ALL),
    getAllWithCounts: () => ipcRenderer.invoke(IPC_CHANNELS.TAG_GET_ALL_WITH_COUNTS),
    create: (name: string, color?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TAG_CREATE, { name, color }),
    attach: (itemId: string, tagId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TAG_ATTACH, { itemId, tagId }),
    detach: (itemId: string, tagId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TAG_DETACH, { itemId, tagId }),
    delete: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TAG_DELETE, { id }),
    update: (id: string, fields: { name?: string; color?: string }) =>
      ipcRenderer.invoke(IPC_CHANNELS.TAG_UPDATE, { id, ...fields }),
  },

  files: {
    getByItem: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.FILE_GET_BY_ITEM, { itemId }),
    attach: (itemId: string, filePath: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_ATTACH, { itemId, filePath }),
    download: (attachmentId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_DOWNLOAD, { attachmentId }),
    preview: (attachmentId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_PREVIEW, { attachmentId }),
    saveAs: (attachmentId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_SAVE_AS, { attachmentId }),
    delete: (attachmentId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.FILE_DELETE, { attachmentId }),
  },

  covers: {
    upload: (filePath: string) => ipcRenderer.invoke(IPC_CHANNELS.COVER_UPLOAD, { filePath }),
    read: (coverName: string) => ipcRenderer.invoke(IPC_CHANNELS.COVER_READ, { coverName }),
    delete: (coverName: string) => ipcRenderer.invoke(IPC_CHANNELS.COVER_DELETE, { coverName }),
  },

  search: {
    items: (query: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_SEARCH, { query }),
    itemsByTag: (tagId: string) => ipcRenderer.invoke(IPC_CHANNELS.ITEM_SEARCH_BY_TAG, { tagId }),
  },

  settings: {
    get: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET, { key }),
    set: (key: string, value: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_SET, { key, value }),
    getAll: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET_ALL),
  },

  app: {
    getLifecyclePrefs: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_LIFECYCLE_PREFS),
    setLifecyclePrefs: (prefs: Partial<AppLifecyclePreferences>) =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_SET_LIFECYCLE_PREFS, { prefs }),
    onNavigate: (callback: (event: AppNavigateEvent) => void) =>
      ipcRenderer.on(IPC_CHANNELS.APP_NAVIGATE, (_event, payload) => callback(payload)),
    removeNavigateListener: () => ipcRenderer.removeAllListeners(IPC_CHANNELS.APP_NAVIGATE),
  },

  trash: {
    get: () => ipcRenderer.invoke(IPC_CHANNELS.TRASH_GET),
    restore: (originalId: string, originalType: 'folder' | 'item') =>
      ipcRenderer.invoke(IPC_CHANNELS.TRASH_RESTORE, { originalId, originalType }),
    permanentDelete: (id: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.TRASH_PERMANENT_DELETE, { id }),
    empty: () => ipcRenderer.invoke(IPC_CHANNELS.TRASH_EMPTY),
    purge: () => ipcRenderer.invoke(IPC_CHANNELS.TRASH_PURGE),
  },

  health: {
    analyze: (oldDays?: number) => ipcRenderer.invoke(IPC_CHANNELS.HEALTH_ANALYZE, { oldDays }),
    checkBreaches: () => ipcRenderer.invoke(IPC_CHANNELS.HEALTH_CHECK_BREACHES),
    getCachedBreaches: () =>
      ipcRenderer.invoke(IPC_CHANNELS.HEALTH_GET_CACHED_BREACHES) as Promise<{
        success: boolean;
        data?: BreachCheckReport | null;
        error?: string;
      }>,
    clearCachedBreaches: () =>
      ipcRenderer.invoke(IPC_CHANNELS.HEALTH_CLEAR_CACHED_BREACHES) as Promise<{
        success: boolean;
        error?: string;
      }>,
    previewDuplicateMerge: (itemIds: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.HEALTH_PREVIEW_DUPLICATE_MERGE, { itemIds }) as Promise<{
        success: boolean;
        data?: DuplicateMergePreview;
        error?: string;
      }>,
    mergeDuplicates: (request: DuplicateMergeRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.HEALTH_MERGE_DUPLICATES, request) as Promise<{
        success: boolean;
        data?: DuplicateMergeResult;
        error?: string;
      }>,
    onBreachProgress: (callback: (progress: { completed: number; total: number }) => void) =>
      ipcRenderer.on(IPC_CHANNELS.HEALTH_BREACH_PROGRESS, (_event, progress) => callback(progress)),
    removeBreachProgressListener: () =>
      ipcRenderer.removeAllListeners(IPC_CHANNELS.HEALTH_BREACH_PROGRESS),
  },

  otp: {
    /**
     * Generate a TOTP code for an item. The secret is decrypted and used
     * entirely within the main process — only the code string is returned.
     */
    generate: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.OTP_GENERATE, { itemId }),
    /**
     * Retrieve the OTP config (including secret) for an item.
     * Used by OtpSection in edit mode. The renderer MUST NOT persist
     * the secret in Zustand or any state management store.
     */
    getConfig: (itemId: string) => ipcRenderer.invoke(IPC_CHANNELS.OTP_GET_CONFIG, { itemId }),
    /**
     * Check for system clock drift that could affect TOTP code validity.
     * No network request is made — the check is purely heuristic.
     * Returns { driftDetected, driftMs, period } if drift is found.
     */
    checkTimeSync: () => ipcRenderer.invoke(IPC_CHANNELS.OTP_CHECK_TIME_SYNC),
    /**
     * List every item with an active TOTP secret. Returns display metadata
     * only — the secret itself never leaves the main process.
     */
    listConfigured: () => ipcRenderer.invoke(IPC_CHANNELS.OTP_LIST_CONFIGURED),
    /**
     * Generate TOTP codes for many items in one IPC call (max 100 IDs).
     */
    generateBatch: (itemIds: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.OTP_GENERATE_BATCH, { itemIds }),
    /**
     * Bulk-import decoded TOTP accounts in one transaction.
     * Secrets transit over IPC only; they are encrypted and wiped in main.
     */
    bulkImport: (request: unknown) => ipcRenderer.invoke(IPC_CHANNELS.OTP_BULK_IMPORT, request),
    /**
     * Bulk-export TOTP accounts as otpauth-migration:// QR batch URIs.
     * Requires Master Password re-authentication; secrets are wiped in main.
     */
    bulkExport: (request: BulkOtpExportRequest) =>
      ipcRenderer.invoke(IPC_CHANNELS.OTP_BULK_EXPORT, request),
  },

  window: {
    minimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
    maximize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE),
    close: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
    isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
  },

  shortcuts: {
    getBindings: () => ipcRenderer.invoke(IPC_CHANNELS.SHORTCUT_GET_BINDINGS),
    updateBinding: (action: string, accelerator: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.SHORTCUT_UPDATE_BINDING, { action, accelerator }),
    register: () => ipcRenderer.invoke(IPC_CHANNELS.SHORTCUT_REGISTER),
    unregister: () => ipcRenderer.invoke(IPC_CHANNELS.SHORTCUT_UNREGISTER),
    enabledState: (locked: boolean) =>
      ipcRenderer.invoke(IPC_CHANNELS.SHORTCUT_ENABLED_STATE, { locked }),
    onAction: (callback: (action: { action: string }) => void) =>
      ipcRenderer.on(IPC_CHANNELS.SHORTCUT_ACTION, (_event, data) => callback(data)),
    removeActionListener: () => ipcRenderer.removeAllListeners(IPC_CHANNELS.SHORTCUT_ACTION),
    resetDefaults: () => ipcRenderer.invoke(IPC_CHANNELS.SHORTCUT_RESET_DEFAULTS),
  },

  quickPicker: {
    search: (query: string) => ipcRenderer.invoke(IPC_CHANNELS.QUICK_PICKER_SEARCH, { query }),
    action: (itemId: string, action: string, fieldId?: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.QUICK_PICKER_ACTION, { itemId, action, fieldId }),
    getCustomFields: (itemId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.QUICK_PICKER_GET_CUSTOM_FIELDS, { itemId }),
    show: () => ipcRenderer.invoke(IPC_CHANNELS.QUICK_PICKER_SHOW),
    hide: () => ipcRenderer.invoke(IPC_CHANNELS.QUICK_PICKER_HIDE),
    getItems: () => ipcRenderer.invoke(IPC_CHANNELS.QUICK_PICKER_GET_ITEMS),
    onItems: (callback: (items: unknown) => void) =>
      ipcRenderer.on(IPC_CHANNELS.QUICK_PICKER_ITEMS, (_event, items) => callback(items)),
    onFocusSearch: (callback: () => void) =>
      ipcRenderer.on(IPC_CHANNELS.QUICK_PICKER_FOCUS_SEARCH, () => callback()),
    removeItemsListener: () => ipcRenderer.removeAllListeners(IPC_CHANNELS.QUICK_PICKER_ITEMS),
    removeFocusSearchListener: () =>
      ipcRenderer.removeAllListeners(IPC_CHANNELS.QUICK_PICKER_FOCUS_SEARCH),
  },

  clipboard: {
    copy: (text: string, options: unknown) =>
      ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_COPY, { text, options }),
    clear: () => ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_CLEAR),
    status: () => ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_STATUS),
    onStatusChange: (callback: (status: unknown) => void) => {
      ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_ON_STATUS_CHANGE);
      ipcRenderer.on(IPC_CHANNELS.CLIPBOARD_STATUS, (_event, status) => callback(status));
    },
    clearStatusListener: () => {
      ipcRenderer.invoke(IPC_CHANNELS.CLIPBOARD_CLEAR_STATUS_LISTENER);
      ipcRenderer.removeAllListeners(IPC_CHANNELS.CLIPBOARD_STATUS);
    },
  },

  updates: {
    check: () => ipcRenderer.invoke(IPC_CHANNELS.CHECK_FOR_UPDATES),
    download: () => ipcRenderer.invoke(IPC_CHANNELS.DOWNLOAD_UPDATE),
    quitAndInstall: () => ipcRenderer.invoke(IPC_CHANNELS.QUIT_AND_INSTALL),
    onAvailable: (callback: (info: { version: string }) => void) =>
      ipcRenderer.on(IPC_CHANNELS.UPDATE_AVAILABLE, (_event, info) => callback(info)),
    onNotAvailable: (callback: () => void) =>
      ipcRenderer.on(IPC_CHANNELS.UPDATE_NOT_AVAILABLE, () => callback()),
    onDownloadProgress: (callback: (progress: { percent: number }) => void) =>
      ipcRenderer.on(IPC_CHANNELS.UPDATE_DOWNLOAD_PROGRESS, (_event, progress) =>
        callback(progress),
      ),
    onDownloaded: (callback: () => void) =>
      ipcRenderer.on(IPC_CHANNELS.UPDATE_DOWNLOADED, () => callback()),
    onError: (callback: (error: { message: string }) => void) =>
      ipcRenderer.on(IPC_CHANNELS.UPDATE_ERROR, (_event, error) => callback(error)),
    // SECURITY: Remove all update-related IPC listeners to prevent
    // lingering references after operations complete or on lock.
    removeAllListeners: () => {
      ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_AVAILABLE);
      ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_NOT_AVAILABLE);
      ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_DOWNLOAD_PROGRESS);
      ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_DOWNLOADED);
      ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_ERROR);
    },
  },

  extension: {
    getStatus: () => ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_GET_STATUS),
    installHost: (allowedExtensionIds?: string[]) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_INSTALL_HOST, { allowedExtensionIds }),
    uninstallHost: () => ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_UNINSTALL_HOST),
    openStore: (browser: 'chrome' | 'firefox' | 'edge') =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_OPEN_STORE, { browser }),
    listTrusted: () =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_LIST_TRUSTED) as Promise<{
        success: boolean;
        data?: TrustedExtensionClient[];
        error?: string;
      }>,
    revokeTrusted: (clientId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_REVOKE_TRUSTED, { clientId }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    approvePairing: (payload: PairingApprovalPayload) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_APPROVE_PAIRING, payload) as Promise<{
        success: boolean;
        error?: string;
      }>,
    rejectPairing: (pairingId: string) =>
      ipcRenderer.invoke(IPC_CHANNELS.EXTENSION_REJECT_PAIRING, { pairingId }) as Promise<{
        success: boolean;
        error?: string;
      }>,
    // SECURITY: listener push pairing mengembalikan fungsi cleanup agar
    // renderer tidak meninggalkan referensi setelah modal unmount/lock.
    onPairingRequest: (callback: (request: PendingExtensionPairing) => void) => {
      const handler = (_event: IpcRendererEvent, request: PendingExtensionPairing) =>
        callback(request);
      ipcRenderer.on(IPC_CHANNELS.EXTENSION_PAIRING_REQUEST, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.EXTENSION_PAIRING_REQUEST, handler);
      };
    },
    onPairingResolved: (callback: (event: PairingResolvedEvent) => void) => {
      const handler = (_event: IpcRendererEvent, resolved: PairingResolvedEvent) =>
        callback(resolved);
      ipcRenderer.on(IPC_CHANNELS.EXTENSION_PAIRING_RESOLVED, handler);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.EXTENSION_PAIRING_RESOLVED, handler);
      };
    },
  },
};

// Forward power monitor events to renderer as DOM events.
// SECURITY: Store handler references so they can be removed on lock/cleanup.
const powerMonitorLockHandler = () => {
  window.dispatchEvent(new CustomEvent('power-monitor-lock-screen'));
};
const powerMonitorSuspendHandler = () => {
  window.dispatchEvent(new CustomEvent('power-monitor-suspend'));
};
ipcRenderer.on(IPC_CHANNELS.POWER_MONITOR_LOCK_SCREEN, powerMonitorLockHandler);
ipcRenderer.on(IPC_CHANNELS.POWER_MONITOR_SUSPEND, powerMonitorSuspendHandler);

// SECURITY: Expose cleanup for all IPC listeners to prevent lingering references.
function removeAllSensitiveListeners(): void {
  // Remove power monitor IPC listeners
  ipcRenderer.removeListener(IPC_CHANNELS.POWER_MONITOR_LOCK_SCREEN, powerMonitorLockHandler);
  ipcRenderer.removeListener(IPC_CHANNELS.POWER_MONITOR_SUSPEND, powerMonitorSuspendHandler);
  // Remove all update-related listeners
  ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_AVAILABLE);
  ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_NOT_AVAILABLE);
  ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_DOWNLOAD_PROGRESS);
  ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_DOWNLOADED);
  ipcRenderer.removeAllListeners(IPC_CHANNELS.UPDATE_ERROR);
  // Remove export progress listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.EXPORT_PROGRESS);
  // Remove shortcut action listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.SHORTCUT_ACTION);
  // Remove breach-check progress listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.HEALTH_BREACH_PROGRESS);
  // Remove vault conflict listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.VAULT_CONFLICT_DETECTED);
  // Remove vault items-changed listener (extension sync push events)
  ipcRenderer.removeAllListeners(IPC_CHANNELS.VAULT_ITEMS_CHANGED);
  // Remove external sync watcher listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.VAULT_EXTERNAL_CHANGE_DETECTED);
  // Remove app deep-link navigate listener (Fase 1 FOCUS_APP)
  ipcRenderer.removeAllListeners(IPC_CHANNELS.APP_NAVIGATE);
  // Remove auto-lock status push listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.AUTH_AUTO_LOCK_STATUS);
  // Remove Main-Process forced lock notification listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.AUTH_LOCKED);
  // Remove extension pairing push listeners
  ipcRenderer.removeAllListeners(IPC_CHANNELS.EXTENSION_PAIRING_REQUEST);
  ipcRenderer.removeAllListeners(IPC_CHANNELS.EXTENSION_PAIRING_RESOLVED);
  // Remove WebDAV sync status push listener
  ipcRenderer.removeAllListeners(IPC_CHANNELS.WEBDAV_STATUS_CHANGED);
}

contextBridge.exposeInMainWorld('electron', api);
