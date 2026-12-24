# Architecture

## High-Level Overview

```
┌─────────────────────────────────────────────────────────┐
│                    ELECTRON SHELL                        │
│                                                         │
│  ┌──────────────────┐     ┌──────────────────────────┐  │
│  │   MAIN PROCESS    │     │     RENDERER PROCESS      │  │
│  │   (Node.js)       │ IPC │     (Chromium)            │  │
│  │                   │◄───►│                           │  │
│  │  • IPC Handlers   │     │  • React 18 + TypeScript  │  │
│  │  • sql.js DB      │     │  • Zustand Stores         │  │
│  │  • AES-256-GCM    │     │  • Tailwind CSS           │  │
│  │  • Argon2id/PBKDF2│     │  • TipTap Editor          │  │
│  │  • File System    │     │  • Framer Motion          │  │
│  │  • Auto-Updater   │     │                           │  │
│  └──────────────────┘     └──────────────────────────┘  │
│           │                                               │
│     ┌─────┴─────┐                                        │
│     │  PRELOAD   │  contextBridge + ipcRenderer          │
│     │  (Secure)  │  Whitelisted API surface              │
│     └───────────┘                                        │
└─────────────────────────────────────────────────────────┘
```

## Data Flow

### Authentication Flow

```
Renderer (React)                    Main Process                   Disk
─────────────────                   ────────────                   ────
                                     auth:init
LockScreenPage ──► window.electron ──► generateSalt()
                    .auth.init()     │ deriveKeyPBKDF2()
                                     │ hashKeyForVerification()
                                     │ writeAuthMetadata() ──────► auth.json
                                     │                                   (salt + hash)
                                     │
                                     auth:unlock
LockScreenPage ──► window.electron ──► readAuthMetadata() ◄──────── auth.json
                    .auth.unlock()   │ deriveKeyPBKDF2()
                                     │ verifyKeyAgainstHash()
                                     │ openDatabase()
                                     ◄── success/failure
```

### Item CRUD Flow

```
Renderer                    Main Process                   Database
────────                    ────────────                   ────────
                             item:create
ItemDetailView ──► IPC ──► registerItemHandlers() ──► itemRepo.create()
                            │ encryptString(fields, key)    │ INSERT INTO items
                            │                              │
                             item:getByFolder
FolderView ──► IPC ──► registerItemHandlers() ──► itemRepo.getByFolder()
                            │ decryptItem(item, key)        │ SELECT FROM items
                            ◄── { success, data }           │
```

### File Attachment Flow

```
Renderer          Main Process              File System
────────          ────────────              ───────────
                   file:attach
ItemDetail ──► IPC ──► readFileSync() ──► source file
                       │ encryptAES256GCM()
                       │ writeFileSync() ──► attachments/*.enc
                       │ fileRepo.create() ──► DB (metadata)
                       ◄── attachment

                   file:download
ItemDetail ──► IPC ──► readFileSync() ◄── attachments/*.enc
                       │ decryptAES256GCM()
                       │ writeFileSync() ──► temp/decrypted-file
                       ◄── { filePath }
```

## Component Hierarchy

```
<App>
  ├── isAuthenticated?
  │   ├── NO  → <LockScreenPage>
  │   │          ├── Password Input
  │   │          ├── Strength Indicator
  │   │          └── Unlock / Setup Button
  │   │
  │   └── YES → <MainAppPage>
  │              ├── <TitleBar>           (frameless drag region)
  │              ├── <Sidebar>
  │              │    ├── <TreeNode>      (recursive, DnD folders/items)
  │              │    ├── "New Folder" btn
  │              │    ├── Favorites       (counter)
  │              │    ├── Tags            (collapsible, colors + item counts)
  │              │    ├── Password Health (live A-F grade)
  │              │    ├── Trash link
  │              │    └── Settings link
  │              ├── <MainPanel>
  │              │    ├── Breadcrumb
  │              │    ├── Toolbar (sort, new item)
  │              │    └── Active View:
  │              │         ├── <FolderView>     (grid/list, filters)
  │              │         │    └── <MoveItemModal> (menu + DnD payload)
  │              │         ├── <ItemDetailView>
  │              │         │    ├── CoverImage
  │              │         │    ├── EmojiPicker
  │              │         │    ├── RichTextEditor (TipTap)
  │              │         │    │    ├── SlashCommandMenu
  │              │         │    │    └── MarkdownToolbar
  │              │         │    ├── PasswordGenerator (modal: Password | Passphrase)
  │              │         │    ├── Attachments
  │              │         │    │    └── <AttachmentPreviewModal> (in-memory)
  │              │         │    └── OtpSection / OtpWidget / QrScannerModal
  │              │         ├── <PasswordHealthView>
  │              │         ├── <TrashView>
  │              │         └── <SettingsView>
  │              └── <QuickFind>           (Cmd+K modal)
  └── <ToastContainer>                     (global notifications)
```

## State Management (Zustand)

```
┌─────────────┐  ┌──────────────┐  ┌───────────┐  ┌──────────────┐  ┌───────────────┐
│  authStore   │  │ folderStore   │  │ itemStore  │  │   uiStore    │  │ settingsStore │
├─────────────┤  ├──────────────┤  ├───────────┤  ├──────────────┤  ├───────────────┤
│ status       │  │ folders[]    │  │ items{}    │  │ sidebarOpen  │  │ settings{}    │
│ isAuth'd     │  │ selectedId   │  │ itemIds[]  │  │ darkMode     │  │ isLoaded      │
│ error        │  │ expandedSet  │  │ selectedId │  │ quickFind    │  │ error         │
│              │  │ isLoading    │  │ isLoading  │  │ activeView   │  │               │
│ checkAuth()  │  │              │  │            │  │ ('folder' |  │  │ loadSettings()│
│ initApp()    │  │ loadTree()   │  │ loadItems()│  │ 'favorites'  │  │ updateSetting()│
│ unlock()     │  │ createFolder │  │ createItem │  │ 'tag' | ...) │  │               │
│ lock()       │  │ moveFolder   │  │ updateItem │  │ selectedTagId│  │               │
│ changePw()   │  │ deleteFolder │  │ deleteItem │  │ toggleX()    │  │               │
│              │  │              │  │ moveItem,  │  │ setActiveView│  │               │
│              │  │              │  │ loadFavs,  │  │              │  │               │
│              │  │              │  │ loadByTag  │  │              │  │               │
└─────────────┘  └──────────────┘  └───────────┘  └──────────────┘  └───────────────┘
```

## IPC Communication Map

### Request-Response (`ipcMain.handle` / `ipcRenderer.invoke`)

| Category | Channels | Handler File |
|----------|----------|-------------|
| **Auth** | `auth:init`, `auth:unlock`, `auth:lock`, `auth:change-password`, `auth:check` | `authHandlers.ts` |
| **Folders** | `folder:getTree`, `folder:create`, `folder:update`, `folder:move`, `folder:delete`, `folder:restore` | `folderHandlers.ts` |
| **Items** | `item:getByFolder`, `item:getById`, `item:create`, `item:update`, `item:delete`, `item:restore`, `item:toggleFavorite`, `item:search`, `item:getAll`, `item:getPasswordHistory`, `item:restorePasswordHistory`, `item:clearPasswordHistory`, `item:move` (v6), `item:getFavorites` (v6), `item:recordUsage` / `item:resetUsage` (v0.16.0), `item:getRevisions`, `item:getRevisionDetail`, `item:restoreRevision`, `item:clearRevisions` (v0.17.0) | `itemHandlers.ts` |
| **Vault Transfer** | `vault:inspectTransferTarget`, `vault:transferItems` (v0.16.0) | `vaultHandlers.ts` |
| **WebDAV Sync** | `webdav:getConfig`, `webdav:saveConfig`, `webdav:clearConfig`, `webdav:testConnection`, `webdav:syncNow`, `webdav:resolveConflict` (v0.17.0) | `webdavHandlers.ts` |
| **Search** | `item:search`, `item:searchByTag` | `searchHandlers.ts` |
| **Tags** | `tag:getAll`, `tag:create`, `tag:attach`, `tag:detach`, `tag:delete`, `tag:getAllWithCounts` (v6) | (via itemHandlers) |
| **Files** | `file:getByItem`, `file:attach`, `file:download`, `file:delete`, `file:preview` (v6, RAM-only), `file:saveAs` (v6) | `fileHandlers.ts` |
| **Settings** | `settings:get`, `settings:set`, `settings:getAll` | `settingsHandlers.ts` |
| **App Lifecycle** | `app:getLifecyclePrefs`, `app:setLifecyclePrefs` (v6) | `settingsHandlers.ts` + `appLifecycleService.ts` |
| **Trash** | `trash:get`, `trash:restore`, `trash:permanent-delete`, `trash:empty`, `trash:purge` | (via itemHandlers) |
| **Health** | `health:analyze`, `health:checkBreaches`, `health:previewDuplicateMerge`, `health:mergeDuplicates` (v0.15.0) | `healthHandlers.ts` |
| **Clipboard** | `clipboard:copy`, `clipboard:clear`, `clipboard:status`, `clipboard:clearStatusListener` | `clipboardHandlers.ts` |
| **Shortcuts** | `shortcut:getBindings`, `shortcut:updateBinding`, `shortcut:register`, `shortcut:unregister`, `shortcut:enabledState`, `shortcut:resetDefaults` | `shortcutHandlers.ts` |
| **Window** | `window:minimize`, `window:maximize`, `window:close`, `window:isMaximized` | `index.ts` |
| **Updates** | `update:check`, `update:download`, `update:quit-and-install` | `updateHandlers.ts` |

Custom fields have no dedicated channels: they are carried in the
`item:create` / `item:update` payloads and returned decrypted by
`item:getById` / `item:getAll`.

### Push Events (`ipcRenderer.on` / `webContents.send`)

| Event | Direction | Purpose |
|-------|-----------|---------|
| `auth:locked` | Main → Renderer | Lock screen trigger |
| `power-monitor:lock-screen` | Main → Renderer | OS lock screen detected |
| `power-monitor:suspend` | Main → Renderer | OS sleep detected |
| `update:available` | Main → Renderer | Update notification |
| `update:download-progress` | Main → Renderer | Download progress % |
| `update:downloaded` | Main → Renderer | Ready to install |
| `update:error` | Main → Renderer | Update failure |
| `health:breachProgress` | Main → Renderer | HIBP breach-check progress (`{ completed, total }` unique prefixes) |
| `clipboard:onStatusChange` | Main → Renderer | Secure-clipboard auto-clear countdown status |
| `shortcut:action` | Main → Renderer | Global shortcut triggered (action name) |
| `vault:itemsChanged` | Main → Renderer | Extension `CREATE_ITEM`/`UPDATE_ITEM` succeeded; renderer refreshes item lists (v6) |
| `vault:conflict-detected` | Main → Renderer | Sync conflict guard detected external DB modification |
| `webdav:statusChanged` | Main → Renderer | WebDAV sync status, error metadata, and merge preview (v0.17.0) |

## Database Schema

Current schema version: **v10** (tracked in `settings.schema_version`).
v5 added auto-backup/deep-search setting defaults; v6 adds eight setting
defaults for background lifecycle and the generator (no table structure
changes); v7 adds the encrypted metadata-only `security_audit_log` table
and its two indexes; v8 adds the single additive column
`items.url_match_mode TEXT NOT NULL DEFAULT 'base_domain'` (CHECK over
`'base_domain' | 'host' | 'host_port' | 'exact' | 'never'`, idempotent
`ALTER TABLE` guarded by `PRAGMA table_info`) for per-item URL match rules;
v9 adds the local usage-tracking columns `items.last_used_at INTEGER` and
`items.use_count INTEGER NOT NULL DEFAULT 0`, the index
`idx_items_last_used(last_used_at DESC)`, and the setting defaults
`trackItemUsage = 'true'` and `dormantAccountDays = '365'` (all idempotent,
guarded by `PRAGMA table_info` / `IF NOT EXISTS` / `INSERT OR IGNORE`):

```
closeToTray=true, startMinimized=false, launchAtStartup=false,
defaultGeneratorMode='password', defaultPassphraseWords=5,
defaultPassphraseSeparator='-', defaultPassphraseCapitalize=true,
defaultPassphraseIncludeNumber=true
```

```sql
security_audit_log (v7) ── bounded ring buffer (500 rows, pruned on insert)
  id (PK), event_type, severity ('info' | 'warning' | 'critical'),
  source ('desktop' | 'extension' | 'quick_picker' | 'system'),
  summary, metadata_json, created_at
  + idx_security_audit_log_created(created_at DESC)
  + idx_security_audit_log_type(event_type)
```

```
folders ───────────┐
  id (PK)          │
  parent_id (FK) ──┘ (self-referencing)
  name
  emoji, cover_image
  created_at, updated_at, sort_order

items ─────────────┐
  id (PK)          │
  folder_id (FK) ──┘
  title, username
  password_encrypted (BLOB)
  password_updated_at (v4: last password change; backfilled from
    updated_at during the v3 → v4 migration; drives password-age audit)
  url
  url_match_mode (v8: per-item URL match rule, default 'base_domain')
  notes_encrypted (BLOB)
  emoji, cover_image
  is_favorite, sort_order
  last_used_at (v9: last local usage timestamp, NULL if never used)
  use_count (v9: local usage counter, NOT NULL DEFAULT 0)
  created_at, updated_at
  + idx_items_last_used (v9: last_used_at DESC)
  (OTP columns from v2/v3: otp_secret encrypted, otp_period,
   otp_digits, otp_algorithm)

item_password_history (v4) ──┐
  id (PK)                   │
  item_id (FK CASCADE) ─────┘── items
  password_encrypted (BLOB, AES-256-GCM; max 20 entries per item)
  changed_at

item_custom_fields (v4) ─────┐
  id (PK)                    │
  item_id (FK CASCADE) ──────┘── items
  label
  field_type ('text' | 'hidden' | 'url' | 'date')
  value_encrypted (BLOB, AES-256-GCM)
  sort_order, created_at, updated_at

tags
  id (PK), name (UNIQUE), color

item_tags ─────────┐
  item_id (FK) ────┤── items
  tag_id (FK) ─────┘── tags
  (composite PK)

attachments ───────┐
  id (PK)          │
  item_id (FK) ────┤── items
  folder_id (FK) ──┘── folders
  file_name, mime_type, file_size, storage_path
  created_at

trash
  id (PK)
  original_type ('folder' | 'item')
  original_id, original_parent_id
  data_encrypted (BLOB)
  deleted_at

settings
  key (PK), value
  (v4 seeds `clipboardAutoClearSeconds=45` and `globalShortcuts=''`;
   v5 seeds auto-backup + deep-search toggles; v6 seeds the eight
   lifecycle/generator defaults listed above)

auth_metadata (stored as auth.json, not in DB)
  salt, kdf_algorithm, kdf_iterations, verificationHash, createdAt
  v3 adds: kdfVersion, kdfParams, migratedAt, masterKeySlot (wrapped DEK),
  recoveryKeySlot (optional), vaultFormatVersion (1 = legacy plaintext, 2 = SPDB)
```

## Vault Hardening Components

### Envelope Crypto (`src/main/crypto/envelopeCrypto.ts`)

DEK wrap/unwrap (AES-256-GCM, vault-bound AAD), HKDF-SHA256 DB subkey
derivation (`db-subkey-v1`), and KEK derivation helpers shared by the
master and recovery slots. Session key state lives in
`src/main/ipc/authHandlers.ts` (`activeDek`, wiped on lock).

### SPDB Envelope (`src/main/database/connection.ts`)

Whole-file AES-256-GCM envelope around the exported SQLite blob
(`SPDB` magic, version byte, IV, tag). Open/save paths branch on the
magic header: SPDB → decrypt with the derived DB subkey; legacy SQLite
→ plaintext import with transparent upgrade on next save. Writes are
atomic (temp + fsync + rename). A pre-write **conflict guard**
(SHA-256 + mtime tracking) refuses to overwrite externally modified
files and pushes `VAULT_CONFLICT_DETECTED` to the renderer.

### Auto-Backup (`src/main/services/autoBackupService.ts`, `src/main/ipc/backupHandlers.ts`)

Bundles raw encrypted `.db` + `auth.json` + `attachments/*.enc` into
`.spmv` v2 snapshots (JSON + SHA-256 checksums) under
`{backupDir}/{vaultId}/backup-{timestamp}-{trigger}.spmv`. Hooks:
scheduled policy at lock (`lockCurrentVault`), `pre_import` before
`IMPORT_COMMIT`, `pre_conflict` from conflict resolution, and manual
via `BACKUP_CREATE_NOW`. Restore lives in `VAULT_RESTORE`
(`src/main/ipc/vaultHandlers.ts`); `src/main/ipc/fileHandlers.ts`
resolves attachment paths against the current vault directory with a
basename fallback for restored vaults.

### In-Memory Search Index (`src/main/services/searchIndexService.ts`)

Main-process `Map<itemId, IndexedItemDoc>` built on unlock (chunked
via `setImmediate` beyond 2,000 items), maintained incrementally on
item/tag CRUD and import, wiped on lock. `ITEM_SEARCH`
(`src/main/ipc/searchHandlers.ts`) and Quick Picker `fuzzySearch`
(`src/main/quickPicker/quickPickerManager.ts`) consume
`querySearchIndex()` (multi-token, field-weighted scoring, snippets)
respecting the `searchIncludeNotes` / `searchIncludeCustomFields`
settings, with repository search as fallback for pre-index states.

### New IPC Surface

| Channel | Purpose |
|---|---|
| `backup:list-snapshots` / `backup:create-now` / `backup:delete-snapshot` / `backup:select-directory` | Snapshot management |
| `vault:restore-file-dialog`, `vault:resolve-conflict` | Restore picker; sync-conflict resolution (`reload_disk` / `save_as_copy` / `overwrite_disk`) |
| Push: `vault:conflict-detected` | DB changed on disk externally; carries `VaultConflictInfo` |

## Core UX, Security Lifecycle & Extension Parity (v0.4.0)

### Secure Attachment Lifecycle (`fileHandlers.ts`, `AttachmentPreviewModal.tsx`)

- `file:preview` decrypts an attachment entirely in RAM, enforces the
  10 MB `ATTACHMENT_PREVIEW_LIMITS.MAX_PREVIEW_BYTES` cap, and rejects
  active `image/svg+xml` (as well as other non-allowlisted MIME types). It
  returns a base64 `AttachmentPreviewPayload` without writing to `temp/`.
- `AttachmentPreviewModal` renders images/PDFs through `ObjectURL`s that
  are revoked on close, unmount, and vault lock; text/JSON/PEM previews
  use React text nodes and `useSecureClipboard`.
- `file:saveAs` opens `dialog.showSaveDialog` with a sanitized default file
  name and writes the decrypted bytes atomically to the user-picked path.
- `secureOverwriteAndUnlink()` overwrites then unlinks deleted encrypted
  attachment blobs; `purgeTempDirectorySecurely()` wipes `{userData}/temp/`
  on `lockCurrentVault()`, `before-quit`, and `whenReady` (crash cleanup).

## Portable Export (.spm v2), Live Sync Watcher, i18n & Browser Importer (v0.6.0)

### Passphrase-Protected `.spm` v2 Export & Full-Fidelity Import (`exportHandlers.ts`, `encryptedJsonParser.ts`, `importCommit.ts`)

- `.spm` v2 derives a standalone `exportKey` via Argon2id (`SALT_BYTES = 32`) from a user-chosen export passphrase and encrypts a transient portable payload (items, passwords, notes, OTP configs, password history, custom fields, folders, tags, and attachments resolved via `resolveAttachmentFilePath()`) using AES-256-GCM with AAD `SPM:v2:export`.
- `import:inspectEncrypted` inspects `.spm` files to detect `formatVersion` (1 vs 2) and prompt for a passphrase when required. `.spm` v1 files remain backward-compatible on their originating vault.
- `IMPORT_COMMIT` executes transactionally with hierarchical folder UUID remapping, case-insensitive tag reuse, `item_tags`, `isFavorite`, re-encrypted OTP secrets, sanitized attachment writes under `resolveVaultAttachmentsDir()`, and `'replace'` duplicate resolution.

### Managed → Portable Migration & Live External Sync Watcher (`vaultHandlers.ts`, `vaultSyncWatcher.ts`, `vaultPathResolver.ts`)

- `resolveVaultCoversDir(vaultId)` co-locates cover images inside `{vaultDirectory}/covers` for portable vaults while preserving `containsPathTraversal()` and `isPathWithinDirectory()` checks in `coverImageStorage.ts`.
- `vault:convertToPortable` takes a `pre_migration` `.spmv` snapshot, copies `vault.db`, `vault.auth.json`, attachments, and covers to the target directory, verifies `SPDB` headers and SHA-256 checksums, writes `vault.meta.json` atomically, updates `vault-registry.json`, and re-points the active DB connection.
- `vaultSyncWatcher.ts` watches the parent directory of portable `vault.db` with `600ms` debounce, self-write grace (`1500ms` + SHA-256 hash tracking in `connection.ts`), and `SPDB` header validation before emitting `vault:externalChangeDetected`. `vault:reloadFromDisk` closes without saving, reopens with the active DEK, and rebuilds the search index. Watcher handles are always closed on lock, DB close, and `before-quit`.

### Language Switcher (EN / ID) & Browser CSV Importer (`appLifecycleService.ts`, `browserCsvParser.ts`, `ColumnMapper.tsx`)

- `AppLifecyclePreferences` persists `locale: 'en' | 'id'` in `{userData}/app-preferences.json`, bootstrapped in `App.tsx` on cold start and toggleable from both `SettingsView` and `LockScreenPage`.
- `browserCsvParser.ts` adds `chrome-csv` (Chrome/Edge/Brave/Opera/Vivaldi with `android://` package title extraction) and `firefox-csv` (URL-derived titles, epoch timestamps, `chrome://FirefoxAccounts` skip), paired with CSV header auto-detection in `ImportDialog` and alias auto-mapping in `ColumnMapper.tsx`.
- New IPC channels: `import:inspectEncrypted`, `vault:convertToPortable`, `vault:reloadFromDisk`, and push event `vault:externalChangeDetected`.

### Background Lifecycle (`appLifecycleService.ts`, `index.ts`, `quickPickerManager.ts`)

- `{userData}/app-preferences.json` stores only `closeToTray`,
  `startMinimized`, and `launchAtStartup` (atomic write, no secrets) so
  startup code can read them synchronously before any vault unlock.
- `app:getLifecyclePrefs` / `app:setLifecyclePrefs` expose prefs to
  Settings; `syncLoginItemSettings()` maps them to
  `app.setLoginItemSettings()` (Windows/macOS) with a `.desktop` autostart
  fallback on Linux. `startMinimized` passes `--hidden`.
- Closing the window with `closeToTray` enabled prevents default and hides
  to tray (once-per-session notification); `before-quit` sets `isQuitting`
  so tray Quit genuinely exits. `second-instance` restores/focuses the
  window; tray menu toggles Open/Hide and Quit.

### Item Organization (`itemHandlers.ts`, `Sidebar.tsx`, `MoveItemModal.tsx`)

- `item:move` validates the target folder and duplicate titles, preserves
  `password_updated_at`, computes a new `sort_order`, saves the DB, and
  refreshes the in-memory search index.
- `FolderView` and `Sidebar` share the `application/x-securepass-drag`
  payload (`{ type: 'folder' | 'item', id }`) so items can be moved by
  drag-and-drop or the `MoveItemModal` context action.
- `item:getFavorites`, `tag:getAllWithCounts`, and the live
  `health:analyze()` sidebar grade replace the earlier placeholder
  sections (`uiStore.activeView` gains `favorites` and `tag` +
  `selectedTagId`).

### Unified Generator (`src/shared/passwordGenerator.ts`)

- Pure shared module used by main, renderer, and the extension popup:
  `randomIntUnbiased(maxExclusive)` performs rejection sampling over
  32-bit `crypto.getRandomValues`, eliminating modulo bias and
  `Math.random()`.
- `generatePassword()` guarantees at least one character from every active
  class (when length permits) and shuffles with Fisher-Yates;
  `generatePassphrase()` draws 3-10 words from the 1,296-word
  `EFF_SHORT_WORDLIST` with separator/capitalize/include-number options and
  true entropy calculation. `src/main/crypto/passwordGenerator.ts` is a
  re-export wrapper.

### Browser Extension Lifecycle (`extensionService.ts`, `browser-extension/`)

- Native messaging protocol v1 adds `UPDATE_ITEM` / `SEARCH_ITEMS`
  requests and their responses (additive, validated by JSON schema and
  protocol validators).
- `UPDATE_ITEM` verifies the session, archives the old password into
  encrypted `item_password_history` (cap 20), re-encrypts the new password,
  updates `password_updated_at`, saves the DB, refreshes the search index,
  wipes buffers/strings in `finally`, and broadcasts `vault:itemsChanged`.
- `SEARCH_ITEMS` queries the RAM search index metadata-only
  (`includeNotes: false, includeCustomFields: true`) and never returns
  passwords, OTP secrets, notes, or hidden custom-field values.
- Content script shows an "Update password?" prompt when a submitted
  credential differs from the stored item for the active domain. Popup
  keeps the search box on no-match and lists debounced "Other Vault Items"
  results, and exposes a Generator tab (Password | Passphrase) with
  Regenerate, Copy, and Fill Active Password Field.
- `MainAppPage` listens for `vault:itemsChanged` and refreshes stores.

## Expiry Tracking & Scoped .spm v2 Export (v0.9.0)

### Credential & Secret Expiry Tracking

- `src/main/crypto/passwordHealth.ts` exposes `isExpiryFieldCandidate()`,
  `parseExpiryDate()`, and `detectExpiringCredentials()`; `analyzeHealth()`
  accepts optional decrypted date fields and returns the additive
  `HealthReport.expiringCredentials` summary without altering the A-F score.
- `src/main/ipc/healthHandlers.ts` fetches candidates with
  `customFieldRepo.getAllByFieldTypes(['date', 'text'])`, so `hidden` rows are
  never selected or decrypted. Candidate filtering runs before decryption and
  all transient plaintext is wiped with `secureClear` / `secureClearString`
  inside `finally` blocks.
- Parsing supports ISO `YYYY-MM-DD` and card formats (`MM/YY`, `MM-YY`,
  `MM/YYYY`, `MM-YYYY`), normalised to UTC midnight; the 30-day threshold lives
  in `EXPIRY_TRACKING_CONFIG`.
- Presets `api-key` and `card` carry `Expiry Date` as a `date` custom field.
  `HomeView` surfaces an expiry banner and `PasswordHealthView` lists expiring
  and expired credentials with navigation to the item.

### Scoped / Selective `.spm` v2 Export

- `src/main/ipc/exportHandlers.ts` interprets optional `ExportScope`
  (`all`, `items`, `folder`) through `validateExportScope()`,
  `resolveExportScope()`, and `sanitizeExportSlug()`. `items` is capped by
  `SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS`, `folder` walks the subtree
  cycle-safely, and containing folders are re-rooted with `parentId: null`.
- Only tags referenced by exported items are emitted, and
  `readAllAttachmentsV2()` skips attachments outside scope so no out-of-scope
  file is read or decrypted. The payload remains `export-v2.schema.json`
  compatible; empty scopes fail before the save dialog opens.
- Renderer: `BulkActionBar` exports selected items, `TreeNode`/`Sidebar` export
  a folder, and `ExportDialog` supports `scope`, `scopeLabel`, and
  `lockedFormat="encrypted-json"` (starts at the passphrase step with a scope
  badge and forwards `scope` to `exportData`).
- No schema migration (schema stays v6), no new IPC channels, no new
  dependencies.

## Extension Deep-Link, Auto-Update UI, Quick Picker Custom Fields & Bulk 2FA Import (v0.10.0)

Detailed design: [DESIGN-EXTENSION-DEEPLINK-UPDATER-QUICKPICKER-2FA-IMPORT.md](DESIGN-EXTENSION-DEEPLINK-UPDATER-QUICKPICKER-2FA-IMPORT.md).

### Extension ↔ Desktop Bi-Directional Focus (`FOCUS_APP`)

- Native Messaging Protocol v1 grows additively: `FOCUS_APP` /
  `FOCUS_APP_RESPONSE` in `src/shared/protocols/nativeMessaging.ts`, the JSON
  schema (`native-messaging-v1.schema.json`), runtime validation in
  `src/shared/protocols/validation.ts`, and the mirrored extension protocol.
  `PROTOCOL_VERSION` stays `1`.
- `extensionService.handleFocusApp` deliberately bypasses the vault-locked
  rejection (so "Open App" raises the Lock Screen), focuses the main window
  via the shared `focusMainWindow()` helper, and — only when unlocked —
  pushes a sanitized `app:navigate` event (`AppNavigateEvent`) to the
  renderer. `MainAppPage` stores it as transient `pendingDeepLink` in
  `uiStore`; `MainPanel` consumes it (Settings/Home routing or a prefilled
  New Item) and clears it immediately. The extension popup sends
  `route: 'unlock' | 'newItem' | 'home'` with validated prefill data; the
  background service worker rate-limits `FOCUS_APP` to 10/min.

### In-App Auto-Update UI

- Existing `update:*` IPC (`updateHandlers.ts` + preload) is unchanged
  except for `isDestroyed()` send guards and an `onBeforeQuitAndInstall`
  hook that sets `isQuitting` so close-to-tray cannot intercept
  `quitAndInstall()`.
- Renderer: RAM-only `updateStore` (never persisted) subscribes to the
  `window.electron.updates` events once from `MainAppPage`; `UpdateBanner`
  shows only on `available` (undismissed) or `downloaded`, and Settings →
  About renders the full Software Updates card. `autoDownload` remains
  `false`; failures in dev/offline mode surface as a friendly unavailable
  state with no background network traffic.

### Quick Picker for Non-Login Items

- `CustomFieldRepository.getCountsByItem()` provides per-item custom-field
  counts in one `GROUP BY` aggregation (no N+1). `quickPickerManager`
  includes all items (no username/password filter), sorted favorites-first
  then newest, exposing `hasPassword` / `hasOtp` / `customFieldCount`.
- `quickPicker:getCustomFields` returns metadata only (`id`, `label`,
  `fieldType`, capped by `QUICK_PICKER_CUSTOM_FIELD_CONFIG`). The new
  `copy_custom_field` action validates the field ID, enforces
  `field.itemId === itemId` (anti-IDOR), decrypts transiently in the main
  process, copies through `clipboardService` with auto-clear, and wipes in
  `finally`. `QuickPickerPage` renders the 🧩 badge, conditional actions,
  and a keyboard-navigable field submenu.

### Bulk 2FA Import (`otpauth-migration://`)

- `src/shared/parseOtpauthMigration.ts` is a zero-dependency, bounds-checked
  Protobuf wire-format decoder (varint + length-delimited, unknown fields
  skipped safely) plus an RFC 4648 Base32 encoder. Binary secrets are wiped
  (`fill(0)`) right after encoding; HOTP/MD5 accounts are flagged
  unsupported; multi-QR batch metadata is preserved for the import UI.
- `otp:bulkImport` (`otpHandlers.ts`) validates entries
  (`BULK_OTP_IMPORT_CONFIG`, max 200), then writes create/attach entries in
  **one SQLite transaction** — attach updates the existing item's OTP
  columns, create inserts a new item in the target/default folder — followed
  by atomic `saveDatabase()` and search-index refresh. All secrets and
  encryption buffers are wiped in `finally`; only counts leave the handler.
- `BulkOtpImportModal` (3 steps: input via image/paste/URI with jsQR,
  review with batch progress + smart matching, commit/result) is opened
  from the Authenticator Hub header; secrets live only in component state
  and are wiped on close/submit/unmount/lock. No schema migration (v6), no
  new dependencies, 100% EN/ID parity.

## Anti-Screen-Capture, Extension UX/Privacy & Bulk 2FA Export (v0.11.0)

### Content Protection (`setContentProtection`)

- `contentProtection: boolean` (default `true`) lives in the app-level
  lifecycle preferences (`src/shared/types.ts`,
  `src/main/services/appLifecycleService.ts`) persisted to
  `{userData}/app-preferences.json` next to `closeToTray`/`locale`, so it is
  readable before the vault opens. `parseLifecyclePreferences()` validates
  it with `isBoolean()` and falls back to `true` for legacy files;
  `sanitizeLifecyclePreferencePatch()` accepts it safely.
- `applyContentProtection(win, enabled)` wraps Electron's
  `win.setContentProtection()` with `isDestroyed()` guard and best-effort
  `try/catch`; it is applied to the main window before `show()` and to the
  Quick Picker overlay right after construction, and
  `applyContentProtectionToAllWindows()` re-applies live when the Settings
  toggle (`settings.security.contentProtection.*`, EN/ID) changes.
- `shouldDisableContentProtectionForDevOrTest()` only honors
  `SECURE_PASS_DISABLE_CONTENT_PROTECTION=1` in dev/test builds — never in
  production.

### Browser Extension UX & Privacy

- Shared `browser-extension/src/shared/neverSaveDomains.ts`
  (`NEVER_SAVE_DOMAINS_KEY`, normalize/get/add/remove/clear) is used by the
  content script and the popup Settings "Ignored Sites (Never Save)"
  manager; a `chrome.storage.onChanged` listener makes removals live in
  already-open tabs without reload. Native Messaging Protocol v1 is
  untouched.
- Keyboard autofill: `autofill-active-tab` command (`Alt+Shift+L`,
  macOS `Command+Shift+Y`) in `manifest.json` drives a background flow that
  validates the active tab URL (`http:`/`https:`), rate-limits, and cycles
  through multiple matching accounts (exact domain → favorite → newest)
  when the shortcut is pressed again within 2000 ms on the same tab/domain,
  with anti-phishing `checkMultiDomainMatch()` before
  `GET_CREDENTIALS { includeOtp: true }` and `secureClearString()` wipes in
  `finally`.
- Favicon privacy is opt-in: `enableExternalFavicons` (default `false`)
  gates `getFaviconUrl()` in the popup, falling back to a local monogram so
  no domain leaks to Google's Favicon API by default. Generator copies
  schedule clipboard auto-clear per `clearClipboardAfterCopy`, delegating to
  background alarms when the popup closes early.

### Bulk 2FA Export (`otpauth-migration://`)

- `src/shared/parseOtpauthMigration.ts` gains a zero-dependency Protobuf
  encoder (`ProtobufWriter`, RFC 4648 `decodeBase32`):
  `encodeOtpauthMigrationBatches()` shares one 31-bit `batchId` across
  batches of `ACCOUNTS_PER_QR_BATCH` (10) within `MAX_ENTRIES_PER_EXPORT`
  (200), wiping secret bytes and payload buffers with `fill(0)` as it goes.
- `otp:bulkExport` (`otpHandlers.ts`) requires Master Password
  re-authentication via the extracted `verifyActiveVaultMasterPassword()`
  (shared with `AUTH_GENERATE_RECOVERY_KEY`, throttled through
  `unlockThrottleService`, envelope + legacy KDF), skips items without a
  TOTP secret or with `otpPeriod !== 30` with explicit `skipped[]` reasons,
  decrypts transiently under the active DEK, and wipes every secret string,
  buffer, and the Master Password in `finally`. Only counts are logged.
- `BulkOtpExportModal` (Select accounts → Re-auth → Scan QR batches) renders
  QR codes locally via `qrcode` **blurred by default** with a Reveal button,
  batch navigation, account labels, and Copy URI through the secure
  clipboard; all state (`masterPassword`, `batches`, `qrDataUrls`) is wiped
  on close, unmount, or vault lock. Opened from the **Export 2FA** button in
  the Authenticator Hub header. Zero schema migration (v6), zero new
  dependencies, 100% EN/ID parity.

## OS-Aware Auto-Lock Watchdog, Optional Keyfile, Audit Log & Inline Generator (v0.12.0)

Detailed design and rationale: [DESIGN-AUTOLOCK-WATCHDOG-INLINE-GEN-KEYFILE-AUDIT-LOG.md](DESIGN-AUTOLOCK-WATCHDOG-INLINE-GEN-KEYFILE-AUDIT-LOG.md).

### Main-Process Auto-Lock Watchdog (`src/main/services/autoLockService.ts`)

- The Main Process is the single source of truth for idle auto-lock:
  `computeEffectiveIdleMs()` combines `powerMonitor.getSystemIdleTime()`
  with the timestamp of the last explicit activity
  (`Math.min(osIdleMs, sinceExplicitActivityMs)`, guarded non-negative).
  An empty `try/catch` fallback falls back to `sinceExplicitActivityMs` on
  environments where `getSystemIdleTime()` is unavailable.
- Adaptive polling runs every 5 s (`AUTO_LOCK_WATCHDOG_CONFIG.POLL_INTERVAL_MS`)
  and switches to 1 s once the remaining time enters the 30 s warning window;
  status is pushed to the main window via `auth:autoLockStatus` with an
  `isDestroyed()` guard. When `effectiveIdleMs >= autoLockTimeMs` the
  watchdog calls `lockCurrentVault('auto_lock_idle')` directly in Main.
- `powerMonitor.on('lock-screen' | 'suspend')` in `src/main/index.ts` call
  `lockCurrentVault('os_lock_screen' | 'os_suspend')` directly before
  notifying renderer listeners. Heartbeats from the Quick Picker
  (`recordVaultActivity('quick_picker')`), the Browser Extension
  (`recordVaultActivity('extension')`), and the renderer
  (`auth:activityHeartbeat`, throttled to 10 s) keep the vault unlocked
  while the user is interacting outside the main window.
- `settingsHandlers.ts` calls `updateAutoLockDuration()` when
  `auto_lock_time` changes. `useAutoLock.ts` in the renderer is a thin
  subscriber: it listens to `auth:autoLockStatus`, sends throttled
  heartbeats, and forwards "Stay Unlocked" to `auth:extendAutoLock` —
  no local `setTimeout` lock authority remains.

### Keyfile 2FA (`src/main/crypto/keyfile.ts`, `envelopeCrypto.ts`)

- Optional second factor for portable vaults: `readAndDigestKeyfile()` reads
  a regular file (1 B – 10 MB) only in Main, computes
  `keyfileDigest = SHA-256(bytes)` and an 8-hex `keyfileFingerprint =
  SHA-256(digest).slice(0, 8)`, and wipes raw bytes with `secureClear()`
  in `finally`. `generateKeyfile()` writes a 64-byte CSPRNG `.spkey` file
  atomically (mode `0o600` on POSIX).
- `combineKekWithKeyfile(passwordKek, keyfileDigest)` derives the slot KEK
  with HKDF-SHA256 (`info = 'securepass-keyfile-kek-v1'`). The optional
  additive fields `keyfileRequired` and `keyfileFingerprint` live in
  `WrappedKeySlot` (`auth.json`); the keyfile path is **never** persisted.
  Enabling, rotating, or removing a keyfile only re-wraps the existing DEK
  in `masterKeySlot` (<50 ms, no DB re-encryption). `recoveryKeySlot`
  remains independent so an Emergency Recovery Kit can recover a vault even
  when the keyfile is lost.
- Auth IPC: `auth:getKeyfileStatus`, `auth:selectKeyfileDialog`,
  `auth:generateKeyfileDialog`, `auth:setKeyfile`, `auth:removeKeyfile`;
  `auth:init`, `auth:unlock`, `vault:create`, and `vault:select` accept an
  optional `keyfilePath`.

### Vault Security & Activity Audit Log (`auditLogService.ts`, `AuditLogRepository.ts`)

- Every vault keeps a metadata-only `security_audit_log` inside the
  SPDB-encrypted database (schema v7, ring buffer of 500 entries, pruned on
  every insert with parameterized SQL). `audit:getEvents` supports
  severity/source/event-type filters, substring search, and limit/offset
  pagination; `audit:clear` wipes the table and records one
  `audit_log_cleared` event.
- `sanitizeAuditMetadata()` whitelists only `domain`, `format`, `scope`,
  `itemCount`, `trigger`, `failedAttempts`, `reason`, `strategy`, `keyHint`,
  `keyfileFingerprint`, `retryAfterMs`, and `skippedCount`; all other keys
  are dropped silently. Unlock failures that occur before the DB opens stay
  in a RAM-only buffer (max 50 per vault) and are flushed inside a single
  transaction with `vault_unlocked` on the next successful unlock; the
  buffer is cleared on `before-quit`. All audit writes are best-effort.
- `SettingsView.tsx` renders the **Security Activity Log** card with
  severity/source badges, All/Critical/Warning/Extension filter chips,
  local search, Load More pagination, and Clear Log behind a
  `ConfirmDialog`, using symmetric EN/ID keys
  `settings.security.auditLog.*`.

### Inline Password Generator in Browser Extension

- `browser-extension/src/content/form-detector.ts` extends `LoginFormMode`
  to `'login' | 'otp-only' | 'username-only' | 'signup' | 'password-change'`
  and exposes `currentPasswordField` / `confirmPasswordField` using
  conservative heuristics (multi-password forms, `autocomplete="new-password"`,
  signup/reset submit labels) with guards against false positives on normal
  login forms.
- `content/index.ts` renders an isolated Shadow DOM overlay
  (`#securepass-generator-overlay`) on focus of an empty `new-password`
  field when the new `offerInlinePasswordGenerator` preference (default
  `true`, toggle in `popup/settings.*`) is enabled. Candidates come from the
  shared `@app-shared/passwordGenerator` (`generatePassword()` /
  `generatePassphrase()`); "Use Password" fills the new and confirm fields
  with the native `HTMLInputElement.prototype` value setter + `input`/`change`
  events, then wipes the candidate with `secureClearString()`. Existing
  Save/Update credential prompt bars activate normally on submit.

## Extension Pairing, Health Engine & Card Autofill (v0.13.0)

Detailed design and rationale: [DESIGN-EXTENSION-PAIRING-HEALTH-ENGINE-CARD-AUTOFILL.md](DESIGN-EXTENSION-PAIRING-HEALTH-ENGINE-CARD-AUTOFILL.md).

### WebSocket Pairing & Trusted Browsers (`websocketServer.ts`, `extensionTrustService.ts`)

- The discovery HTTP endpoint (`startDiscoveryServer`) validates the
  requesting `Origin` against strict `chrome-extension://` /
  `moz-extension://` patterns **before** writing any CORS header and echoes
  only the validated origin. No wildcard origin is ever emitted. It returns
  the WS port, protocol version, and a short-lived, origin-bound
  `challengeNonce`.
- The WebSocket upgrade validates handshake state, origin, challenge,
  signature, and the client's ECDH P-256 public key, closing with code
  `4003` on any failure. Each session stores its ECDH-derived shared key and
  token-signing key in a `SessionContext` that is wiped with `secureClear()`
  when the socket closes. Encrypted envelopes use the existing v1
  `PROTOCOL_VERSION` (additive-only; Native Messaging Protocol v1 schema
  remains compatible).
- `extensionTrustService.ts` handles discovery/pairing state and persists
  approved clients in `{userData}/trusted-extensions.json` (`version: 1`,
  `clientId`, normalized `extensionId`/`origin`, `label`, `browser`,
  `identityPublicKey`, `keyFingerprint`, `pairedAt`, `lastSeenAt`) via atomic
  write; private keys are never persisted. Pairing approvals are surfaced by
  `pairingId` and a deterministic 6-character Crockford Base32 SAS
  (`computeSasCode`) shown in `ExtensionPairingModal`; `approvePendingPairing`
  / `rejectPendingPairing` resolve pending connections, and
  `revokeTrustedClient` removes the entry and runs registered revoke hooks to
  close active sockets.
- IPC: `extension:listTrusted`, `extension:revokeTrusted`,
  `extension:approvePairing`, `extension:rejectPairing`, plus push events for
  pending pairing requests. `SettingsView` renders the **Trusted Browsers**
  card (Settings -> Security) with `ConfirmDialog`-guarded revocation;
  approval/rejection/revocation append metadata-only audit events
  (`extension_paired`, `extension_rejected`, `extension_revoked`).

### Offline Strength Engine & Persistent HIBP Breach Status

- `src/main/crypto/passwordHealth.ts` evaluates passwords locally with a
  pattern/entropy analyzer (common words, l33t substitutions, keyboard walks,
  sequences/repeats, username/domain inclusion, character variety, effective
  entropy) producing reason codes `too_short_8`, `too_short_12`,
  `low_variety`, `common_password`, `l33t_common_pattern`, `keyboard_walk`,
  `sequence_or_repeat`, `contains_username_or_domain`, and `low_entropy`;
  `PasswordHealthView` maps each to EN/ID i18n text.
- `hibpService.ts` (`checkBreaches`) decrypts passwords transiently in Main,
  computes SHA-1, groups by 5-character hex prefix, queries
  `https://api.pwnedpasswords.com/range/<prefix>` with `Add-Padding: true`,
  and wipes plaintext with `secureClearString()` in `finally`. Only prefixes
  leave the device; failures/aborts never send full hashes.
- `healthHandlers.ts` exposes `health:checkBreaches` (serialized by
  `breachCheckInProgress`, progress via `health:breachProgress`),
  `health:getCachedBreaches`, and `health:clearCachedBreaches`. Results are
  stored metadata-only in the encrypted settings table under
  `HIBP_CACHE_KEY` (`hibp_breach_cache_v1`: `version`, `checkedAt`,
  `totalChecked`, `failedCount`, `breachedItems[itemId] = { breachCount,
  passwordUpdatedAt }`). `getCachedBreaches` prunes entries whose item
  password changed (timestamp mismatch or removed item); the cache survives
  lock/unlock and is cleared explicitly by the user. Audit event
  `hibp_breach_check_completed` records counts only.
- `HomeView` renders a persistent breached-password banner (count + **Review
  Breached Passwords**), `PasswordHealthView` shows saved breach results
  (`health.breach.cachedNote`, **Clear Results**), and `ItemDetailView`
  shows `item.breachWarning.message` with **Open Generator**.

### Credit Card Autofill (`extensionService.ts`, `browser-extension/`)

- `LIST_CARDS` returns metadata only (`id`, `label`, brand, `last4`, expiry
  metadata, `isDefault`) and never decrypts full numbers or CVV.
  `GET_CARD_DETAILS` validates the target URL (https only; public `http:` is
  rejected with `INVALID_URL`), decrypts card fields only for the explicit
  request, and wipes plaintext strings and buffers with
  `secureClearString()` / `secureClear()` in `finally`. Each card read
  records `extension_card_read` with normalized `domain` metadata, never card
  data.
- The browser extension detects payment forms (`card-detector.ts`) and fills
  card inputs plus month/year `<select>` elements only after an explicit
  user click (`card-autofill.ts`); there is no auto-fill on page load.
  `offerCardAutofill` (default `true`) is configurable in popup settings.
  Form detection keeps login forms classified as login, preventing card
  prompts on credential forms.
- Protocol surface: `LIST_CARDS` and `GET_CARD_DETAILS` are additive
  Native Messaging v1 request types (mirrored in
  `src/shared/protocols/nativeMessaging.ts`, runtime validators in
  `src/shared/protocols/validation.ts`, and the v1 JSON schema), with
  `PROTOCOL_VERSION` remaining `1`.

## Command Palette, Snapshot Restore & Extension Context Menu (v0.14.0)

Detailed design and rationale: [DESIGN-COMMAND-PALETTE-SNAPSHOT-RESTORE-CONTEXT-MENU.md](DESIGN-COMMAND-PALETTE-SNAPSHOT-RESTORE-CONTEXT-MENU.md).

### QuickFind Command Palette & Inline Quick-Copy (`QuickFind.tsx`, `quickFindCommands.ts`)

- `QuickFind` keeps normal fuzzy item search and adds a `>` command mode. `quickFindCommands.ts` builds localized commands (title + EN/ID aliases) for navigation (`nav.*`), actions (lock vault, open password generator, create backup, toggle theme), item templates, and dynamic vault switching; popular commands are shown for an empty query. Selecting a command closes QuickFind and invokes the matching renderer action via callbacks from `MainAppPage`. Enter calls `preventDefault()` so a newly opened modal does not receive the default click on its focused close button.
- `ITEM_SEARCH` results include `hasPassword` / `hasOtp` flags (no secret data). Inline quick-copy buttons and Ctrl+U / Ctrl+T / Ctrl+C shortcuts call the new `ITEM_QUICK_COPY` IPC channel (`searchHandlers.ts`). Main validates `itemId` and `field`, decrypts only the requested field under the active master key, generates TOTP in Main when needed, copies through `clipboardService` with configured auto-clear, returns metadata only (`{ field, autoClearSeconds }`), and wipes transient buffers in `finally`.
- `useTranslation().t` is memoized with `useCallback` per translation map so effects listing `t` in dependencies (e.g. dialog verification) do not loop.

### Snapshot Verification & One-Click Restore (`backupHandlers.ts`, `autoBackupService.ts`, `SnapshotRestoreDialog.tsx`)

- `verifyVaultSnapshot()` performs read-only, key-free `.spmv` validation: path containment in the backup directory, size cap, format/version magic, auth metadata, SQLite/SPDB header, and SHA-256 checksums of database + attachments. IPC: `backup:verifySnapshot` (records `snapshot_verify_failed` on failure), `backup:revealSnapshot` (opens snapshot location), and `backup:restoreSnapshot`.
- `restoreSnapshot` supports `new_vault` (`restoreBackupAsNewVault` + pre-unlock `snapshot_restored` audit) and `overwrite_active` (Master Password re-auth via `verifyActiveVaultMasterPassword`, mandatory `pre_restore` snapshot, close DB without save, atomic DB/auth/attachment replacement with rollback copies, `snapshot_restored` audit, `lockCurrentVault('snapshot_restored')` + renderer lock notification; returns `{ requiresUnlock: true }`).
- `SnapshotRestoreDialog` verifies on open, shows metadata/checksum results, offers restore-as-new-vault or overwrite-with-password, and wipes password input state on close/submit/unmount. `SettingsView` snapshot rows expose Restore, Open Folder, and `ConfirmDialog`-guarded Delete.

### Extension Right-Click Context Menu (`browser-extension/`)

- `manifest.json` and `manifest-v2.json` declare `contextMenus`. `shared/contextMenu.ts` builds metadata-only menu structures and `parseContextMenuId()` (cold-start safe for MV3) parses menu IDs; `background/index.ts` registers menus and handles `sp-unlock` (`FOCUS_APP { route: 'unlock' }`), `sp-gen-pw`, `sp-login:<itemId>`, `sp-otp:<itemId>`, and `sp-card:<itemId>` with URL validation (card requires HTTPS), `checkMultiDomainMatch()` anti-phishing, `checkRateLimit()`, existing v1 protocol requests, and `secureClearString()` wipes in `finally`.
- `content/index.ts` tracks the right-clicked editable target with a `WeakRef` (editable/disabled/readOnly guards, 30 s TTL, values never stored) and handles internal runtime messages `CONTEXT_FILL_VALUE`, `CONTEXT_FILL_LOGIN`, and `CONTEXT_FILL_CARD` using native value setters and `input`/`change` events. No Native Messaging Protocol changes (`PROTOCOL_VERSION` stays `1`).

## Concealed Clipboard, Precision URL Matching & Duplicate Merge (v0.15.0)

Detailed design and rationale: [DESIGN-CONCEALED-CLIPBOARD-URL-MATCHING-DUPLICATE-MERGE.md](DESIGN-CONCEALED-CLIPBOARD-URL-MATCHING-DUPLICATE-MERGE.md).

### Concealed Clipboard (`clipboardService.ts`, `appLifecycleService.ts`)

- `concealClipboard: boolean` (default `true`) lives in the app-level lifecycle preferences (`src/shared/types.ts`, persisted to `{userData}/app-preferences.json` with backward-compatible parsing/sanitization for legacy files) and is toggled live from Settings → Security (**Exclude Copied Secrets from OS Clipboard History**, `settings.security.concealClipboard.*`, EN/ID) without restart.
- `writeToClipboard()` reads the preference and delegates to `writeConcealedText(text, options, deps)`, which writes the text, then best-effort OS concealment markers per platform — Windows `ExcludeClipboardContentFromMonitorProcessing` / `CanIncludeInClipboardHistory` / `CanUploadClipboardDataToCloud` (DWORD `0`), macOS `org.nspasteboard.ConcealedType` / `TransientType` / `AutoGeneratedType` (empty buffer), Linux `x-kde-passwordManagerHint` (`secret`) — via a testable `ClipboardWriterAdapter` wrapping Electron `clipboard`. Concealment applies to `password` / `otp` / `other` (with explicit per-call override); `url` is never concealed by default.
- A read-back SHA-256 hash verification guard rewrites the plain text if a platform `writeBuffer` sequence cleared it (one non-sensitive warning per session), so concealment can never corrupt a copy. Marker/write errors never fail the copy and no clipboard content is ever logged.

### Precision URL Matching (`src/shared/urlMatching.ts`, schema v8)

- One zero-dependency shared module is the single source of truth for desktop main and the browser extension (imported via the `@app-shared/urlMatching` alias): `MULTI_PART_PUBLIC_SUFFIXES` (including the full Indonesian ccSLD set `co.id`, `ac.id`, `go.id`, `or.id`, `web.id`, `my.id`, `sch.id`, `net.id`, `biz.id`, `mil.id`, `desa.id`, `ponpes.id` plus regional/global multi-part suffixes) and `MULTI_TENANT_SUFFIXES` (`github.io`, `vercel.app`, `netlify.app`, `pages.dev`, `web.app`, `firebaseapp.com`, `herokuapp.com`, `azurewebsites.net`, etc.), from which `extractRegistrableDomain()` derives eTLD+1 (a tenant under a multi-tenant suffix is its own registrable domain).
- `matchesUrlWithMode(storedUrl, targetUrl, mode)` implements the five per-item rules (`base_domain` default, `host`, `host_port`, `exact`, `never`): `localhost` and IP hosts always compare by exact host under `base_domain`, effective ports default to 80/443 by scheme, and `exact` compares scheme + host + effective port + normalized path (query/hash ignored). The mode (`UrlMatchMode`, `URL_MATCH_MODES`, `DEFAULT_URL_MATCH_MODE`) is stored in the additive schema v8 column `items.url_match_mode` and propagated through `ItemRepository`, `item:create/update/duplicate`, Trash restore, `.spm` v2 export/import (`urlMatchMode` optional on `ExportItemV2` for backward compatibility), and `vaultSyncMergeService`; `ItemDetailView` exposes a compact dropdown next to the URL field (`item.urlMatchMode.*`, EN/ID).
- `extensionService.ts` (`GET_MATCHING_ITEMS` / `GET_CREDENTIALS`, also covering custom fields of type `url`) and the extension's `anti-phishing.ts` both evaluate through `urlMatching.ts` with the full request URL, so multi-part TLDs (`.co.id`, `.go.id`, …) and multi-tenant hosts can no longer false-match. Native Messaging Protocol v1 is unchanged (`PROTOCOL_VERSION` stays `1`).

### Side-by-Side Duplicate Login Merge (`duplicateMergeService.ts`, `healthHandlers.ts`)

- Shared contracts: `DUPLICATE_MERGE_CONFIG` (2–10 items), `DuplicateMergePreview` / `DuplicateMergeRequest` / `DuplicateMergeResult` in `src/shared/types.ts`, IPC `health:previewDuplicateMerge` + `health:mergeDuplicates` in `src/shared/ipcChannels.ts`, exposed as `window.electron.health.previewDuplicateMerge` / `mergeDuplicates` (preload + `electron.d.ts`), and the metadata-only audit event `items_merged` (`mergedCount` + existing `itemId` whitelist keys).
- `buildDuplicateMergePreview()` decrypts transiently only to compute an 8-hex SHA-256 `passwordFingerprint`, `hasNotes`/`notesPreviewLength`, custom-field labels, and completeness metadata (recommended primary prefers TOTP-carrying, then most complete/newest) — **zero plaintext secrets** leave the function; all transient strings/buffers are wiped with `secureClear()` / `secureClearString()` in `finally`.
- `executeDuplicateMerge()` runs in **one SQLite transaction**: the chosen password wins and differing passwords plus the duplicates' history are archived into `item_password_history` (dedup by plaintext hash, capped at 20); TOTP is carried over with a fresh IV via `encryptString`; notes follow `keep_primary` / `append_others`; tags are unioned; custom fields are unioned deduped by `lowercase(label) + fieldType + SHA-256(value)` with differing duplicate URLs added as `Alternate URL` fields; attachments are re-parented (`FileAttachmentRepository.reparentItemAttachments`, a plain `UPDATE attachments SET item_id`) **before** duplicates are soft-deleted (DEK-encrypted) into `trash`; favorite status is preserved on request. Any error rolls the whole merge back.
- `healthHandlers.ts` persists (`saveDatabase()`), refreshes the in-memory search index (upsert primary, remove duplicates), records vault activity, lazily prunes stale HIBP cache entries, and writes the `items_merged` audit event. `PasswordHealthView` shows a **Merge** button per duplicate-login group opening `DuplicateMergeModal` (side-by-side cards, keep-primary radios, differing-password selector, merge options), then reloads the health report and item/folder state.

## Local Usage Tracking, Masked Secret Notes & Cross-Vault Transfer (v0.16.0)

Detailed design and rationale: [DESIGN-USAGE-TRACKING-MASKED-NOTES-CROSS-VAULT-TRANSFER.md](DESIGN-USAGE-TRACKING-MASKED-NOTES-CROSS-VAULT-TRANSFER.md).

### Local Usage Tracking (`usageTrackingService.ts`, schema v9)

- `USAGE_TRACKING_CONFIG` defines `DEFAULT_ENABLED = true`, `DEFAULT_DORMANT_DAYS = 365` (range 90-1825), `FLUSH_DEBOUNCE_MS = 2000`, and `DEDUP_WINDOW_MS = 10000`. `recordItemUsage(itemId, source)` buffers per-item increments in RAM, deduplicates repeats inside the 10s window (updating only `last_used_at`), and `flushUsage()` writes pending rows in one SQLite transaction with a single `saveDatabase()` (also invoked before lock/quit). `trackItemUsage` off is a hard privacy gate: no buffered rows are recorded or flushed. `resetItemUsage()` clears `last_used_at = NULL, use_count = 0` and records the `usage_stats_reset` audit event. New IPC: `item:recordUsage`, `item:resetUsage` (`window.electron.items.recordUsage` / `resetUsage`).
- Renderer copy paths (`ItemDetailView`, `HomeView`, `OtpWidget`, `CustomFieldsSection`, secret note copy) call `recordUsage` (guarded optional chaining), and Main records internally on extension credential/card reads and Quick Copy. Home "Recently Updated", Quick Picker and Quick Find order by `lastUsedAt`/`useCount`. `detectDormantAccounts(items, { dormantDays, nowMs })` in `src/main/crypto/passwordHealth.ts` evaluates only items with a password or OTP secret (plain secure notes excluded), uses `lastUsedAt ?? createdAt` as reference, sorts oldest-inactive first, and does not alter the A-F score formula. `HealthReport.dormantAccounts` feeds the Dormant Accounts section of `PasswordHealthView`; `SettingsView` General exposes the tracking toggle, dormant threshold selector and `ConfirmDialog`-guarded usage reset.

### Masked Secret Block (`SecretMark.ts`, `sanitizeRichText.ts`, `searchIndexService.ts`)

- TipTap mark `secret` (`parseHTML: span[data-secret="true"]`, `renderHTML: <span data-secret="true" class="notion-secret-span">`) is toggled by toolbar/bubble buttons, `/secret` in `SlashCommandMenu`, or `Mod-Shift-S` inside the editor. `sanitizeRichText.ts` keeps `data-secret` strictly allow-listed to `<span data-secret="true">` only (removed from any other element/value) while preserving XSS rejection.
- View-mode rendering passes `editable={false}` with the `secret-view-mode` wrapper; `notion-theme.css` blurs `.notion-secret-span` by default, clears blur only for `.is-revealed`, and scopes edit-mode outline styling to `.rich-text-editor-wrapper:not(.secret-view-mode)`. Clicking reveals locally, shows a 1-click **Copy Secret** button routed through `useSecureClipboard` -> `clipboardService` (concealment + auto-clear, no `navigator.clipboard`), records usage via `onSecretCopied`/`recordUsage`, and re-masks after `SECRET_NOTE_CONFIG.AUTO_HIDE_MS` (15s) or the next click; reveal state is local React state only. `extractPlaintextFromNotes()` in `searchIndexService.ts` skips secret nodes (including nested spans), so secret text never enters the search index or snippets.

### Cross-Vault Copy / Move (`crossVaultTransferService.ts`, `CrossVaultTransferModal.tsx`)

- IPC `vault:inspectTransferTarget` / `vault:transferItems` (`window.electron.vaults.inspectTransferTarget` / `transferItems`). `inspectTransferTarget` validates target != active vault, enforces target unlock throttling, unwraps the target DEK (optional target keyfile), opens the target database ephemerally with `openEphemeralDiskDatabase()`, and returns the folder list; the ephemeral DB and DEK are closed/wiped in `finally`.
- `executeCrossVaultTransfer` validates 1-50 unique items, re-encrypts passwords, notes (including `data-secret="true"` markup), TOTP secrets, custom fields, tags and password history with fresh IVs under the target DEK, optionally copies attachments, writes the target DB atomically with rollback on failure, resets `lastUsedAt = null` / `useCount = 0` in the target, and on `move` soft-deletes source originals into the DEK-encrypted Trash. Target folder defaults to `Transferred Items` when none is selected. Metadata-only audit events `items_transferred_out` / `items_transferred_in` carry `transferredCount` and `transferMode`. All transient plaintext/buffers are wiped with `secureClear()` / `secureClearString()` in `finally`.
- UI: `CrossVaultTransferModal` (step 1 target vault + master password/keyfile + throttle retry; step 2 mode copy/move, target folder, include attachments/password history, result notice) opened from `ItemDetailView` (**Copy / Move to Vault...**) and `BulkActionBar`; `vault.transfer.*` keys exist symmetrically in EN/ID.

## Structured Search, Item Revisions & WebDAV Sync (v0.17.0)

Detailed design and rationale: [DESIGN-REVISION-HISTORY-WEBDAV-SYNC-SEARCH-OPERATORS.md](DESIGN-REVISION-HISTORY-WEBDAV-SYNC-SEARCH-OPERATORS.md).

### Schema v10 and revision repository

The additive, idempotent `v9 -> v10` migration adds `item_revisions` and `idx_item_revisions_item`, plus the default setting `itemRevisionsEnabled = 'true'`. Each revision stores an AES-256-GCM `snapshot_encrypted` blob, item ID, changed-field list, reason, and timestamp. `ItemRevisionRepository` provides parameterized CRUD, coalescing updates, FIFO pruning (15 per item), and cascade cleanup. Revision lists are metadata-only; snapshots are decrypted only for a single detail/restore request with anti-IDOR validation.

```sql
item_revisions (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  snapshot_encrypted BLOB NOT NULL,
  changed_fields TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('edit', 'restore', 'merge', 'duplicate')),
  created_at INTEGER NOT NULL
)
```

`itemRevisionService.ts` captures pre-update state for title, username, URL/match mode, notes, custom fields, and OTP, coalesces edits for 60 seconds, and performs restore in one SQLite transaction. The current state is archived as a `restore` revision first, so every restore is undoable; search-index refresh and metadata-only audit events follow the commit.

### Structured search operators

`src/shared/searchQueryParser.ts` is a pure, quote-aware parser for `tag:`, `in:`, `has:`, `is:`, and `url:`, including `-` negation and quoted values. Unknown tokens and complete URLs fall back to free text. `searchIndexService.ts` pre-filters indexed metadata only, then ranks free-text or operator-only results; passwords, OTP secrets, hidden field values, `/secret` notes, and `item_revisions` are never targetable. Quick Find retains command-only `>` mode and adds operator hints and removable filter pills.

### Zero-knowledge WebDAV sync

`webdavClient.ts` uses Node 20 `fetch` and the existing XML parser. `webdavSyncService.ts` stores per-device credentials in `{userData}/webdav-sync.json` using `safeStorage` or DEK-wrapped fallback, serializes sync per vault, and uploads only encrypted SPDB/auth/manifest/`.enc` content:

```text
Settings / Sidebar / MainAppPage
  -> webdavHandlers.ts -> webdavSyncService.ts -> webdavClient.ts
                                      |
                                      v
{remotePath}/{vaultId}/vault.db
{remotePath}/{vaultId}/vault.auth.json
{remotePath}/{vaultId}/sync-manifest.json
{remotePath}/{vaultId}/attachments/*.enc
```

The state machine covers first push, up-to-date, fast-forward push/pull, HTTP 412 races, and true conflicts. Remote DB bytes are size-capped, SPDB/SHA-256 checked, and decryption-tested before atomic replacement. Conflicts create a `pre_conflict` snapshot and reuse `inspectVaultMerge` / `executeSmartMerge` plus `SyncMergeConflictModal`; differential attachment sync rejects traversal names. HTTPS is required for public hosts, loopback HTTP requires explicit opt-in, redirects are manual, and logs contain only safe host/status metadata.

## WebDAV Onboarding, Background Sync & Extension Custom Fields (v0.18.0)

Detailed design and rationale: [DESIGN-WEBDAV-ONBOARDING-BACKGROUND-SYNC-EXTENSION-CUSTOM-FIELDS.md](DESIGN-WEBDAV-ONBOARDING-BACKGROUND-SYNC-EXTENSION-CUSTOM-FIELDS.md).

### New-device onboarding (`Connect from WebDAV`)

`LinkWebDavVaultDialog` is available from the lock screen before any local vault exists. It discovers candidate vaults via `webdav:discoverVaults` (UUID v4 IDs, metadata-only summary), pulls the selected encrypted vault into a temporary staging area, and verifies SPDB magic/format, manifest SHA-256, and decryption/`vault.auth.json` consistency before registering a local vault that preserves the original `remoteVaultId` and `recoveryKeySlot`. Failures roll back staging; the WebDAV password lives only in renderer refs and is wiped on close/unmount/success. Credentials are stored through `safeStorage` when available or a DEK-wrapped fallback, never as plaintext on disk.

### Periodic background sync & offline retry

The persisted profile adds `periodicSyncIntervalMinutes` (0 disables, options 5/15/30/60) plus dirty-state fields `pendingUpload`, `consecutiveRetryFailures`, and `nextRetryAt`. While the vault is unlocked, `webdavSyncService.ts` schedules periodic ticks (skipped when a sync is in flight), starts them when settings are saved/unlocked, and cancels them on lock or suspend. Save-triggered auto-sync (5 s debounce) marks `pendingUpload`; transient network/5xx failures transition the status to `pending_retry` with exponential backoff 15 s → 300 s (capped at 5 attempts) while auth/integrity/conflict errors are not retried. A renderer `online` listener calls `webdav:notifyOnline` to reset the waiting period and attempt an immediate push. Status surfaces in Settings/Data and the Sidebar quick-sync badge; retry/resume/completion events are audited with metadata only (`remoteHost`, attempt count).

### Browser extension custom fields parity

Native Messaging Protocol v1 stays additive-only (`PROTOCOL_VERSION = 1`): `GET_ITEM_CUSTOM_FIELDS` returns metadata only (`id`, `label`, `type`, `isHidden`) and `COPY_TO_CLIPBOARD` accepts `field: 'custom_field'` with `customFieldId`. `extensionService.ts` validates item ownership (anti-IDOR), decrypts only the requested value transiently, copies via concealed clipboard, wipes plaintext/buffers in `finally`, and records metadata-only usage/audit. `SearchItemMetadata`/`EncryptedCredentialItem` gain optional `customFieldCount`, rendered as a badge in the extension popup; the schema (`native-messaging-v1.schema.json`) adds the additive messages, and popup sanitization uses `escapeHtml`.

### v0.18.0 tests

New suites: `tests/unit/services/extensionService.customFields.test.ts`, `browser-extension/tests/custom-fields-popup.test.ts`, `tests/unit/services/webdavOnboarding.test.ts`, `tests/unit/services/webdavPeriodicAndRetry.test.ts`, integration `webdavOnboardingFlow.test.ts` and `webdavOfflineRetryFlow.test.ts`, and Playwright `v18-webdav-onboarding-retry-extension-fields.spec.ts`.

## Build Pipeline

```
Source (.ts/.tsx)                Output
─────────────────                ──────
                                  ┌─► dist-electron/main/index.js
src/main/ ───► vite (main) ──────┤
                                  │   ┌─► dist-electron/preload/index.js
src/preload/ ───► vite (preload) ─┘   │
                                       │
src/renderer/ ───► vite (react) ──────┼─► dist/index.html
                  + tailwind           │   dist/assets/*.js
                  + postcss            │   dist/assets/*.css
                                       │
public/ ──────────────────────────────┘   dist/sql-wasm.wasm
```

## Test Architecture

```
tests/
├── unit/                    # Isolated unit tests (node env)
│   ├── crypto/             # keyDerivation, encryption, passwordGen, passwordHealth
│   ├── database/           # All 5 repositories
│   ├── stores/             # All 5 Zustand stores
│   ├── components/         # React components (jsdom env)
│   └── security/           # Security audit checks
├── integration/            # Multi-layer integration tests
│   ├── ipc-roundtrip       # Folder → Item → Search → Settings
│   ├── authFlow            # Init → Unlock → Lock → Change password
│   ├── fileAttachment      # Encrypt/decrypt round-trip
│   ├── snapshotRestoreLifecycleFlow # Snapshot create → verify → restore new/overwrite → pre_restore + lock
│   └── autoLock            # Timer lifecycle (jsdom)
├── e2e/                    # Full Electron app tests (Playwright, shared isolated helper launcher)
│   ├── auth                # Setup, lock, unlock
│   ├── crud                # Folder/Item create, search, delete
│   ├── generator           # Password generator interaction
│   ├── settings            # Theme, auto-lock, persistence
│   ├── core-ux-lifecycle   # Tray close/quit, attachment preview + lock purge, DnD move, filters, passphrase
│   ├── totp-integration    # OTP config, generation, privacy, QR modal/import, stability
│   ├── v05-portable-bulk-home # Bulk move, HomeView shortcuts, QuickFind tag routing
│   ├── v06-export-migration-i18n-import # EN/ID persistence, Chrome/Firefox CSV import, .spm v2 cross-vault TOTP round-trip
│   ├── v09-expiry-tracking-and-scoped-export # Expiry banner/health, scoped .spm v2 export + cross-vault import, folder context menu
│   ├── v13-pairing-health-cards # Extension pairing, HIBP cache, credit-card autofill
│   ├── v14-command-palette-snapshot-restore # Command palette, inline quick-copy, Settings snapshot verify/restore/delete
│   └── v15-concealed-clipboard-url-match-duplicate-merge # Concealed clipboard toggle, URL match mode, duplicate merge flow
│   └── v16-usage-tracking-masked-notes-cross-vault # Usage tracking settings/reset, masked secret notes reveal/copy/search exclusion, cross-vault copy/move + vault switch
│   └── v17-revisions-webdav-search-operators # Structured operators/pills, revision preview/restore, WebDAV conflict + smart merge
│   └── v18-webdav-onboarding-retry-extension-fields # Lock Screen Connect from WebDAV, periodic interval, pending_retry + recovery
└── performance/            # Stress & benchmark tests
    ├── 10K items           # Bulk insert, search, delete
    ├── 100-level folders   # Deep tree navigation
    ├── 50MB encryption     # Large file streaming
    └── bundle size         # Build output analysis
```

`browser-extension/tests/` (Vitest, 18 files / 309 tests) covers extension
crypto, native messaging, anti-phishing, sanitization, suspicious-activity
detection, content-script update prompts, the popup generator, context menus,
content-script context fill, keyboard autofill, rate limiting, card autofill,
and custom-fields popup rendering/copy; the extension builds to
`browser-extension/dist/{chrome,firefox,edge}/` via
`npm run build:chrome|firefox|edge` (or `npm run build:all`).
