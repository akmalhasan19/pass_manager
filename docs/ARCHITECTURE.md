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
│  │  • PBKDF2 KDF     │     │  • TipTap Editor          │  │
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
  │              │    ├── <TreeNode>      (recursive, DnD)
  │              │    ├── "New Folder" btn
  │              │    ├── Favorites
  │              │    ├── Trash link
  │              │    └── Settings link
  │              ├── <MainPanel>
  │              │    ├── Breadcrumb
  │              │    ├── Toolbar (sort, new item)
  │              │    └── Active View:
  │              │         ├── <FolderView>     (grid/list)
  │              │         ├── <ItemDetailView>
  │              │         │    ├── CoverImage
  │              │         │    ├── EmojiPicker
  │              │         │    ├── RichTextEditor (TipTap)
  │              │         │    │    ├── SlashCommandMenu
  │              │         │    │    └── MarkdownToolbar
  │              │         │    ├── PasswordGenerator (modal)
  │              │         │    └── Attachments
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
│ checkAuth()  │  │              │  │            │  │              │  │ loadSettings()│
│ initApp()    │  │ loadTree()   │  │ loadItems()│  │ toggleX()    │  │ updateSetting()│
│ unlock()     │  │ createFolder │  │ createItem │  │ setActiveView│  │               │
│ lock()       │  │ moveFolder   │  │ updateItem │  │              │  │               │
│ changePw()   │  │ deleteFolder │  │ deleteItem │  │              │  │               │
└─────────────┘  └──────────────┘  └───────────┘  └──────────────┘  └───────────────┘
```

## IPC Communication Map

### Request-Response (`ipcMain.handle` / `ipcRenderer.invoke`)

| Category | Channels | Handler File |
|----------|----------|-------------|
| **Auth** | `auth:init`, `auth:unlock`, `auth:lock`, `auth:change-password`, `auth:check` | `authHandlers.ts` |
| **Folders** | `folder:getTree`, `folder:create`, `folder:update`, `folder:move`, `folder:delete`, `folder:restore` | `folderHandlers.ts` |
| **Items** | `item:getByFolder`, `item:getById`, `item:create`, `item:update`, `item:delete`, `item:restore`, `item:toggleFavorite`, `item:search`, `item:getAll`, `item:getPasswordHistory`, `item:restorePasswordHistory`, `item:clearPasswordHistory` | `itemHandlers.ts` |
| **Search** | `item:search`, `item:searchByTag` | `searchHandlers.ts` |
| **Tags** | `tag:getAll`, `tag:create`, `tag:attach`, `tag:detach`, `tag:delete` | (via itemHandlers) |
| **Files** | `file:getByItem`, `file:attach`, `file:download`, `file:delete` | `fileHandlers.ts` |
| **Settings** | `settings:get`, `settings:set`, `settings:getAll` | `settingsHandlers.ts` |
| **Trash** | `trash:get`, `trash:restore`, `trash:permanent-delete`, `trash:empty`, `trash:purge` | (via itemHandlers) |
| **Health** | `health:analyze`, `health:checkBreaches` | `healthHandlers.ts` |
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

## Database Schema

Current schema version: **v4** (tracked in `settings.schema_version`).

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
  notes_encrypted (BLOB)
  emoji, cover_image
  is_favorite, sort_order
  created_at, updated_at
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
  (v4 seeds `clipboardAutoClearSeconds=45` and `globalShortcuts=''`)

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
│   └── autoLock            # Timer lifecycle (jsdom)
├── e2e/                    # Full Electron app tests (Playwright)
│   ├── auth                # Setup, lock, unlock
│   ├── crud                # Folder/Item create, search, delete
│   ├── generator           # Password generator interaction
│   └── settings            # Theme, auto-lock, persistence
└── performance/            # Stress & benchmark tests
    ├── 10K items           # Bulk insert, search, delete
    ├── 100-level folders   # Deep tree navigation
    ├── 50MB encryption     # Large file streaming
    └── bundle size         # Build output analysis
```
