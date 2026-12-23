# Implementation Plan v0.14.0 — Command Palette (`Cmd+K`), In-App Auto-Backup Snapshot Restore & Integrity Verification, & Browser Extension Context Menu

> **Referensi Desain:** [`docs/DESIGN-COMMAND-PALETTE-SNAPSHOT-RESTORE-CONTEXT-MENU.md`](docs/DESIGN-COMMAND-PALETTE-SNAPSHOT-RESTORE-CONTEXT-MENU.md)
> **Target Versi:** `0.14.0`
> **Invarian Wajib:** Zero Schema Migration (`schema_version` tetap `7`), Zero New Dependencies, Zero Breaking Change pada Native Messaging Protocol v1 (`PROTOCOL_VERSION` tetap `1`), 100% EN/ID i18n Parity, Deterministic Memory Wipe (`secureClear()` / `secureClearString()` di `finally`), Zero Sensitive Logging.

---

## Ringkasan Progress

- [x] **Fase 1:** Upgrade `QuickFind` (`Cmd+K`) menjadi Full Command Palette + Inline Quick-Copy
- [x] **Fase 2:** One-Click Snapshot Restore & Integrity Verification di Settings Auto-Backup
- [x] **Fase 3:** Browser Extension Right-Click Context Menu (`contextMenus`) untuk Fallback Autofill & Generator
- [x] **Fase 4:** Integration & E2E Testing, Dokumentasi, dan Final Release Quality Gate

---

## Fase 1: Upgrade `QuickFind` (`Cmd+K`) menjadi Full Command Palette + Inline Quick-Copy

- [x] **Fase 1 — Selesai & Terverifikasi**

### Task 1.1: Shared Contracts, Constants & IPC Bridge (`item:quickCopy`)
- [x] **Task 1.1 — Selesai**
  - [x] **Sub-task 1.1.1:** Tambahkan `QUICK_FIND_CONFIG` (`COMMAND_PREFIX: '>'`, `MAX_VISIBLE_COMMANDS: 12`) pada `src/shared/constants.ts`.
  - [x] **Sub-task 1.1.2:** Perbarui `SearchResultItem` di `src/shared/types.ts` dengan field opsional aditif `hasPassword?: boolean` dan `hasOtp?: boolean` (metadata-only, zero secrets), serta tambahkan tipe `QuickCopyField` (`'username' | 'password' | 'otp'`), `ItemQuickCopyRequest`, dan `ItemQuickCopyResult`.
  - [x] **Sub-task 1.1.3:** Tambahkan channel `ITEM_QUICK_COPY: 'item:quickCopy'` di `src/shared/ipcChannels.ts`.
  - [x] **Sub-task 1.1.4:** Expose `items.quickCopy(itemId, field)` pada `src/preload/index.ts` dan perbarui deklarasi tipe pada `src/renderer/electron.d.ts`.

### Task 1.2: Main Process Presence Flags & Transient Decrypt Quick-Copy Handler
- [x] **Task 1.2 — Selesai**
  - [x] **Sub-task 1.2.1:** Perbarui `IndexedItemDoc` dan `buildSearchIndex()` / `upsertIndexedItem()` / `querySearchIndex()` di `src/main/services/searchIndexService.ts` untuk menyimpan boolean `hasPassword: Boolean(item.passwordEncrypted)` dan `hasOtp: Boolean(item.otpSecretEncrypted)` **tanpa pernah membaca atau mendekripsi nilai secret**.
  - [x] **Sub-task 1.2.2:** Perbarui fallback SQL pada `IPC_CHANNELS.ITEM_SEARCH` di `src/main/ipc/searchHandlers.ts` agar juga menyertakan `hasPassword` dan `hasOtp` pada setiap `SearchResultItem` bertipe `'item'`.
  - [x] **Sub-task 1.2.3:** Implementasikan handler `IPC_CHANNELS.ITEM_QUICK_COPY` di `src/main/ipc/searchHandlers.ts`:
    - Validasi `isDatabaseOpen()`, `getMasterKey()`, `assertValidId(itemId, 'itemId')`, dan whitelist `field` (`'username' | 'password' | 'otp'`).
    - Dekripsi transien di blok `try / finally` (untuk `'password'` via `decryptString()`, untuk `'otp'` via `decryptString()` + `generateTOTP()` dari `totpService.ts`).
    - Salin lewat `writeToClipboard()` dari `clipboardService.ts` dengan `getConfiguredClipboardAutoClearSeconds()`.
    - Panggil `secureClearString()` / `secureClear()` pada seluruh variabel plaintext & buffer di `finally`.
    - Panggil `recordVaultActivity('desktop')` dan kembalikan `{ success: true, data: { field, autoClearSeconds } }` tanpa pernah mengembalikan plaintext ke renderer.

### Task 1.3: Command Palette Registry & `QuickFind` UI Upgrade
- [x] **Task 1.3 — Selesai**
  - [x] **Sub-task 1.3.1:** Buat modul `src/renderer/utils/quickFindCommands.ts` berisi definisi `QuickFindCommand` (`id`, `category`, `titleKey`, `subtitleKey?`, `keywords[]` EN/ID, `icon`, `action`) untuk:
    - Navigasi: `Home`, `Favorites`, `Authenticator Hub`, `Password Health`, `Trash`, `Settings`.
    - Aksi cepat: `Lock Vault`, `Open Password Generator`, `Create Backup Now`, `Toggle Theme`, dan `Switch Vault` (dinamis bila `vaults.length > 1`).
    - Template item baru (`ITEM_TEMPLATES`): `New Login`, `New API Key`, `New Card`, `New Recovery Codes`, `New Server / DB`, `New Secure Note`.
    - Fungsi pure `filterQuickFindCommands(commands, query)` (fuzzy/substring match pada label terlokalisasi + alias keywords).
  - [x] **Sub-task 1.3.2:** Perbarui `src/renderer/components/layout/QuickFind.tsx`:
    - Tambahkan `type: 'command'` pada union `SearchResult`.
    - Implementasikan deteksi prefix `>` (Command-Only Mode — skip panggilan IPC `items.search`, langsung tampilkan daftar command terfilter) dan tampilan *Popular Commands* saat query kosong.
    - Pada query biasa (tanpa `>`), tampilkan maks. 3 command yang cocok di section *Commands* bersama hasil `folders`, `items`, dan `tags`.
    - Tambahkan tombol aksi inline & shortcut keyboard untuk hasil bertipe `item`: Copy Username (`Ctrl/Cmd+U` bila `username` ada), Copy Password (`Ctrl/Cmd+C` bila `hasPassword` dan tidak ada teks diseleksi di input), Copy 2FA/TOTP (`Ctrl/Cmd+T` bila `hasOtp`) yang memanggil `window.electron.items.quickCopy()`, menampilkan toast terlokalisasi, dan menutup modal.
    - Perbaiki `scrollIntoView` menggunakan `data-result-index="${selectedIndex}"` agar tidak bergeser oleh header section.
  - [x] **Sub-task 1.3.3:** Sambungkan aksi Command Palette di `src/renderer/pages/MainAppPage.tsx` (modal `PasswordGenerator` standalone dan pembuatan item dari template pada folder aktif / root default).
  - [x] **Sub-task 1.3.4:** Tambahkan key i18n simetris `quickFind.commands.*` dan `quickFind.quickCopy.*` di `src/renderer/i18n/locales/en.json` dan `src/renderer/i18n/locales/id.json`.

### Task 1.4: Unit Tests & Verifikasi Fase 1
- [x] **Task 1.4 — Selesai**
  - [x] **Sub-task 1.4.1:** Buat `tests/unit/ipc/itemQuickCopy.test.ts` (uji copy username/password/OTP, reject saat vault locked/item not found/invalid field, pastikan respons tidak membawa plaintext dan `search` hanya mengembalikan boolean `hasPassword`/`hasOtp`).
  - [x] **Sub-task 1.4.2:** Buat `tests/unit/utils/quickFindCommands.test.ts` (uji prefix `>`, keyword matching EN/ID, batas jumlah command, dan generator command dinamis).
  - [x] **Sub-task 1.4.3:** Jalankan `npm run typecheck`, `npm run lint`, serta `npx vitest run tests/unit/ipc/itemQuickCopy.test.ts tests/unit/utils/quickFindCommands.test.ts tests/unit/services/searchIndexService.test.ts tests/unit/i18n/localeParity.test.ts`.

---

## Fase 2: One-Click Snapshot Restore & Integrity Verification di Settings Auto-Backup

- [x] **Fase 2 — Selesai & Terverifikasi**

### Task 2.1: Shared Contracts, Audit Events & Preload Bridge
- [x] **Task 2.1 — Selesai**
  - [x] **Sub-task 2.1.1:** Tambahkan `SNAPSHOT_VERIFY_CONFIG` (`MAX_SNAPSHOT_FILE_BYTES: 100 * 1024 * 1024`) di `src/shared/constants.ts`.
  - [x] **Sub-task 2.1.2:** Tambahkan `SnapshotVerificationResult`, `SnapshotRestoreMode`, `SnapshotRestoreRequest`, dan `SnapshotRestoreResult` di `src/shared/types.ts`, serta perbarui `SecurityAuditEventType` (`'snapshot_restored'`, `'snapshot_verify_failed'`) dan `VaultLockReason` (`'snapshot_restored'`).
  - [x] **Sub-task 2.1.3:** Tambahkan `BACKUP_VERIFY_SNAPSHOT`, `BACKUP_REVEAL_SNAPSHOT`, dan `BACKUP_RESTORE_SNAPSHOT` di `src/shared/ipcChannels.ts`.
  - [x] **Sub-task 2.1.4:** Expose `backup.verifySnapshot(filePath)`, `backup.revealSnapshot(filePath)`, dan `backup.restoreSnapshot(request)` di `src/preload/index.ts` dan `src/renderer/electron.d.ts`.
  - [x] **Sub-task 2.1.5:** Daftarkan `snapshot_restored`, `snapshot_verify_failed`, dan metadata key `'restoreMode'` di `src/main/services/auditLogService.ts`.

### Task 2.2: Snapshot Verification Engine & `pre_restore` Trigger (`autoBackupService.ts`)
- [x] **Task 2.2 — Selesai**
  - [x] **Sub-task 2.2.1:** Tambahkan `'pre_restore'` ke `AutoBackupTrigger` dan perbarui `SNAPSHOT_FILENAME_PATTERN` di `src/main/services/autoBackupService.ts`.
  - [x] **Sub-task 2.2.2:** Implementasikan helper `isValidBackupSnapshotPath(filePath, customBackupDir?)` menggunakan `isPathWithinDirectory()` terhadap `getDefaultBackupRoot()` dan `customBackupDir`, menolak path traversal dan ekstensi non-`.spmv`.
  - [x] **Sub-task 2.2.3:** Implementasikan `verifyVaultSnapshot(filePath, customBackupDir?)` di `src/main/services/autoBackupService.ts` (read-only, zero decryption):
    - Cek keberadaan file, batas ukuran `MAX_SNAPSHOT_FILE_BYTES`, parse JSON, `magic === VAULT_BACKUP_MAGIC`, dan `formatVersion` (`1` atau `2`).
    - Validasi `authMetadata` lewat `validateAuthMetadata()` dari `vaultAuthStorage.ts`.
    - Decode `databaseBase64`, cek header `SPDB` atau legacy SQLite magic, dan verifikasi `databaseSha256` dengan `timingSafeEqual` (untuk v2).
    - Validasi tiap entri `attachments[]` (nama file bebas traversal + kecocokan `sha256`), kumpulkan daftar korup ke `corruptedAttachments[]`, dan kembalikan `SnapshotVerificationResult`.

### Task 2.3: Shared Restore Helper & Main Process Backup Restore Handlers
- [x] **Task 2.3 — Selesai**
  - [x] **Sub-task 2.3.1:** Ekstrak logika restore file `.spmv` menjadi vault baru dari `IPC_CHANNELS.VAULT_RESTORE` di `src/main/ipc/vaultHandlers.ts` ke helper exported `restoreBackupAsNewVault(filePath, name)` agar tidak ada duplikasi kode.
  - [x] **Sub-task 2.3.2:** Daftarkan `IPC_CHANNELS.BACKUP_VERIFY_SNAPSHOT` di `src/main/ipc/backupHandlers.ts` (memanggil `verifyVaultSnapshot()`, mencatat `snapshot_verify_failed` ke `auditLogService` bila `valid === false`).
  - [x] **Sub-task 2.3.3:** Daftarkan `IPC_CHANNELS.BACKUP_REVEAL_SNAPSHOT` di `src/main/ipc/backupHandlers.ts` (validasi `isValidBackupSnapshotPath()`, lalu panggil `shell.showItemInFolder(filePath)`).
  - [x] **Sub-task 2.3.4:** Daftarkan `IPC_CHANNELS.BACKUP_RESTORE_SNAPSHOT` di `src/main/ipc/backupHandlers.ts`:
    - Validasi path snapshot (`isValidBackupSnapshotPath()`) dan jalankan `verifyVaultSnapshot()` terlebih dahulu — tolak jika snapshot tidak valid.
    - **Mode `'new_vault'`:** Validasi `newVaultName`, panggil `restoreBackupAsNewVault(filePath, newVaultName)`, catat `snapshot_restored` (`restoreMode: 'new_vault'`), kembalikan `{ mode: 'new_vault', vaultId, vaultName, requiresUnlock: false }`.
    - **Mode `'overwrite_active'`:**
      1. Wajib verifikasi `masterPassword` aktif via `verifyActiveVaultMasterPassword()` (throttled + wipe di `finally`).
      2. Buat snapshot safety-net `createVaultSnapshot(activeVaultId, 'pre_restore', { backupDir })` — batalkan restore jika gagal.
      3. Hentikan `vaultSyncWatcher` dan tutup DB in-memory (`closeDatabaseWithoutSave()`).
      4. Simpan salinan rollback sementara untuk `vault.db` & `vault.auth.json`, tulis DB & auth baru secara atomik (`atomicWriteFile`), sinkronkan attachment `.enc` (hapus file lama yang tidak ada di snapshot via `secureOverwriteAndUnlink()`, tulis attachment snapshot secara atomik), dengan best-effort rollback jika gagal di tengah.
      5. Catat `snapshot_restored` (`restoreMode: 'overwrite_active'`) ke audit log sebelum/melalui pre-unlock buffer, lalu panggil `lockCurrentVault('snapshot_restored')` dan kembalikan `{ mode: 'overwrite_active', vaultId, vaultName, preRestoreSnapshotPath, requiresUnlock: true }`.

### Task 2.4: UI `SnapshotRestoreDialog` & Pembaruan `SettingsView`
- [x] **Task 2.4 — Selesai**
  - [x] **Sub-task 2.4.1:** Buat komponen `src/renderer/components/settings/SnapshotRestoreDialog.tsx`:
    - Otomatis memanggil `window.electron.backup.verifySnapshot(snapshot.filePath)` saat modal terbuka dan menampilkan status integritas (DB checksum, jumlah attachment, daftar error jika korup).
    - Pilihan mode radio: **Restore as New Vault** (default, input nama vault) dan **Overwrite Current Vault** (peringatan bahaya + info auto-backup `pre_restore` + input Master Password yang di-wipe pada submit/close/unmount).
    - Nonaktifkan tombol Restore saat verifikasi gagal atau sedang berlangsung.
  - [x] **Sub-task 2.4.2:** Perbarui kartu **Auto-Backup** di `src/renderer/components/views/SettingsView.tsx`:
    - Tambahkan tombol **Restore** (membuka `SnapshotRestoreDialog`) dan **Open Folder** (`window.electron.backup.revealSnapshot`) pada setiap baris snapshot.
    - Ganti `confirm(...)` pada `handleDeleteSnapshot` (baris ~758) dengan komponen `ConfirmDialog` agar konsisten dengan seluruh aplikasi.
    - Tangani hasil restore: tampilkan toast sukses untuk `new_vault` (dan refresh daftar vault), atau biarkan transition lock screen berjalan mulus untuk `overwrite_active`.
  - [x] **Sub-task 2.4.3:** Tambahkan key i18n simetris `settings.autoBackup.restore.*`, `settings.autoBackup.verify.*`, dan `settings.autoBackup.openFolder` di `en.json` & `id.json`.

### Task 2.5: Unit Tests & Verifikasi Fase 2
- [x] **Task 2.5 — Selesai**
  - [x] **Sub-task 2.5.1:** Buat `tests/unit/services/snapshotVerifyAndRestore.test.ts` (uji valid `.spmv` v2, corrupted DB SHA-256, corrupted attachment SHA-256, invalid JSON/magic, path traversal `../` ditolak, dan parsing nama file `pre_restore`).
  - [x] **Sub-task 2.5.2:** Jalankan `npm run typecheck`, `npm run lint`, serta `npx vitest run tests/unit/services/snapshotVerifyAndRestore.test.ts tests/unit/services/autoBackupService.test.ts tests/unit/i18n/localeParity.test.ts`.

---

## Fase 3: Browser Extension Right-Click Context Menu (`contextMenus`) untuk Fallback Autofill & Generator

- [x] **Fase 3 — Selesai & Terverifikasi**

### Task 3.1: Manifest Permissions & Extension Preferences
- [x] **Task 3.1 — Selesai**
  - [x] **Sub-task 3.1.1:** Tambahkan `"contextMenus"` ke array `permissions` di `browser-extension/manifest.json` (MV3) dan `browser-extension/manifest-v2.json` (MV2).
  - [x] **Sub-task 3.1.2:** Tambahkan `enableContextMenu: boolean` (default `true`) ke `ExtensionPreferences`, `DEFAULT_EXTENSION_PREFERENCES`, dan `normalizeExtensionPreferences()` di `browser-extension/src/shared/preferences.ts`.
  - [x] **Sub-task 3.1.3:** Tambahkan toggle **Show Right-Click Context Menu** di `browser-extension/src/popup/settings.html` dan sinkronkan ke `ExtensionSettings` + `updateExtensionPreferences()` di `browser-extension/src/popup/settings.ts`.

### Task 3.2: Deterministic Context Menu Builder (`browser-extension/src/shared/contextMenu.ts`)
- [x] **Task 3.2 — Selesai**
  - [x] **Sub-task 3.2.1:** Buat modul pure `browser-extension/src/shared/contextMenu.ts` berisi:
    - Konstanta prefix ID deterministik (`sp-root`, `sp-login-parent`, `sp-login:<itemId>`, `sp-otp-parent`, `sp-otp:<itemId>`, `sp-card-parent`, `sp-card:<itemId>`, `sp-gen-pw`, `sp-unlock`) serta parser `parseContextMenuId(menuItemId)`.
    - Builder `buildContextMenuSpecs(input)` yang:
      - Membatasi konteks ke `['editable']`.
      - Saat vault locked/disconnected → hanya membuat item `sp-unlock` (*"Unlock SecurePass Manager"*).
      - Membatasi maks. 8 item Login, 8 item TOTP (`hasOtp === true`), dan 8 Kartu.
      - Menyembunyikan submenu *Fill Credit Card* apabila URL bukan `https:` atau `offerCardAutofill === false`.
      - Memastikan seluruh label bebas secret (hanya judul, username, atau `brand •••• last4 (MM/YY)`).

### Task 3.3: Background Service Worker Context Menu Lifecycle & Click Routing
- [x] **Task 3.3 — Selesai**
  - [x] **Sub-task 3.3.1:** Di `browser-extension/src/background/index.ts`, implementasikan serialized rebuild queue (`rebuildContextMenusForTab(tabId, url)`) dengan debounce ~250 ms saat `tabs.onActivated`, `tabs.onUpdated` (`status === 'complete'` / URL berubah), status koneksi/vault berubah, dan perubahan `enableContextMenu` / `offerCardAutofill` di `chrome.storage.onChanged`.
  - [x] **Sub-task 3.3.2:** Saat `enableContextMenu === false`, panggil `chrome.contextMenus.removeAll()` dan hentikan pembuatan menu.
  - [x] **Sub-task 3.3.3:** Implementasikan listener `chrome.contextMenus.onClicked` (MV3 cold-start safe karena memakai `parseContextMenuId()`):
    - `sp-unlock`: kirim `FOCUS_APP { route: 'unlock' }` ke host.
    - `sp-gen-pw`: generate password CSPRNG via `generatePassword()` lokal, kirim `CONTEXT_FILL_VALUE` ke content script, lalu `secureClearString()` di `finally`.
    - `sp-login:<itemId>` & `sp-otp:<itemId>`: validasi URL `http:`/`https:`, jalankan `checkMultiDomainMatch()` (anti-phishing) + `checkRateLimit()`, panggil `GET_CREDENTIALS { itemId, url, includeOtp: true }`, kirim `CONTEXT_FILL_LOGIN` atau `CONTEXT_FILL_VALUE` ke tab aktif, dan `secureClearString()` seluruh secret di `finally`.
    - `sp-card:<itemId>`: validasi `tab.url` wajib `https:` + `checkRateLimit()`, panggil `GET_CARD_DETAILS { itemId, pageUrl }`, kirim `CONTEXT_FILL_CARD` ke tab aktif, dan `secureClearString()` seluruh nomor kartu & CVV di `finally`.

### Task 3.4: Content Script Target Tracking (`WeakRef`) & Safe Fallback Filler
- [x] **Task 3.4 — Selesai**
  - [x] **Sub-task 3.4.1:** Di `browser-extension/src/content/index.ts`, tambahkan capture-phase listener `document.addEventListener('contextmenu', ...)` yang membaca `event.composedPath()[0]` (dukungan open Shadow DOM), memvalidasi elemen editable & tidak `disabled`/`readOnly`, dan menyimpannya dalam `WeakRef` bersama timestamp TTL 30 detik (tidak pernah menyimpan value elemen).
  - [x] **Sub-task 3.4.2:** Implementasikan handler pesan runtime dari background:
    - `CONTEXT_FILL_VALUE`: isi langsung `WeakRef` target lewat native value setter + dispatch `input`/`change` events + `secureClearString()` di `finally`.
    - `CONTEXT_FILL_LOGIN`: jika elemen berada di dalam form yang dikenali `detectBestLoginForm()`, isi username + password (plus auto-copy TOTP sesuai preferensi); jika form tidak dikenali, isi sesuai tipe input (`password` → password, lainnya → username) + tampilkan toast bantuan non-sensitif.
    - `CONTEXT_FILL_CARD`: jika `detectPaymentForm()` menemukan form checkout pada halaman `https:`, isi seluruh field kartu (termasuk `<select>` bulan/tahun); jika tidak, isi nomor kartu ke `WeakRef` target (jika bukan `type="password"` / bukan field tidak relevan) + `secureClearString()` di `finally`.
  - [x] **Sub-task 3.4.3:** Reset `WeakRef` target segera setelah aksi fill selesai atau setelah TTL kedaluwarsa.

### Task 3.5: Browser Extension Tests & Multi-Browser Build
- [x] **Task 3.5 — Selesai**
  - [x] **Sub-task 3.5.1:** Buat `browser-extension/tests/contextMenu.test.ts` (uji builder menu locked/unlocked, label bebas secret, batas 8 item, HTTPS-only card guard, `parseContextMenuId`, anti-phishing rejection, dan `secureClearString` cleanup).
  - [x] **Sub-task 3.5.2:** Jalankan `npm test` dan build seluruh target (`chrome`, `firefox`, `edge`) di direktori `browser-extension/` serta verifikasi 0 error.

---

## Fase 4: Integration & E2E Testing, Dokumentasi, dan Final Release Quality Gate

- [x] **Fase 4 — Selesai & Terverifikasi**

### Task 4.1: Integration & Playwright E2E Tests
- [x] **Task 4.1 — Selesai**
  - [x] **Sub-task 4.1.1:** Buat `tests/integration/snapshotRestoreLifecycleFlow.test.ts` (uji end-to-end Main Process: create snapshot → verify SHA-256 → restore `new_vault` → restore `overwrite_active` gagal dengan password salah → sukses dengan password benar → verifikasi snapshot `pre_restore` terbuat dan vault terkunci).
  - [x] **Sub-task 4.1.2:** Buat `tests/e2e/v14-command-palette-snapshot-restore.spec.ts` (Playwright + Electron: buka `Cmd+K` → mode `>` navigasi & jalankan command → inline Quick-Copy username/password/OTP → Settings Auto-Backup verify, restore dialog, dan delete via `ConfirmDialog`).

### Task 4.2: Dokumentasi & Sinkronisasi Versi
- [x] **Task 4.2 — Selesai**
  - [x] **Sub-task 4.2.1:** Perbarui `docs/DESIGN-COMMAND-PALETTE-SNAPSHOT-RESTORE-CONTEXT-MENU.md` status menjadi `Implemented`.
  - [x] **Sub-task 4.2.2:** Perbarui `docs/ARCHITECTURE.md`, `docs/SECURITY.md` (termasuk sinkronisasi bagian KDF Argon2id/SPDB), `docs/CHANGELOG.md` (entri `v0.14.0`), dan `README.md` (sinkronisasi versi & fitur terkini).
  - [x] **Sub-task 4.2.3:** Naikkan `version` di `package.json` menjadi `"0.14.0"`.

### Task 4.3: Full Release Quality Gate
- [x] **Task 4.3 — Selesai**
  - [x] **Sub-task 4.3.1:** Jalankan `npm run typecheck` (0 error).
  - [x] **Sub-task 4.3.2:** Jalankan `npm run lint` dan `npm run format:check` (0 error).
  - [x] **Sub-task 4.3.3:** Jalankan full unit + integration suite `npm run test` (100% pass, termasuk `localeParity.test.ts` & seluruh security suite).
  - [x] **Sub-task 4.3.4:** Jalankan full Playwright E2E suite `npm run test:e2e` (termasuk `v14-command-palette-snapshot-restore.spec.ts`).
  - [x] **Sub-task 4.3.5:** Jalankan test & production build `browser-extension` (Chrome, Firefox, Edge) dan verifikasi `manifest.json` + `manifest-v2.json` menyertakan `"contextMenus"`.
