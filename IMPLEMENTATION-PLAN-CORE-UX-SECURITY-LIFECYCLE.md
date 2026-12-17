# Implementation Plan: Core UX, Attachment Security, Background Lifecycle, Extension Parity & Passphrase Generator

- **Referensi Desain:** [docs/DESIGN-CORE-UX-SECURITY-LIFECYCLE.md](docs/DESIGN-CORE-UX-SECURITY-LIFECYCLE.md)
- **Target Versi:** `0.4.0`
- **Status:** In Progress / Ready to Execute

> **Cara Menggunakan File Ini:**
> Centang (`[x]`) setiap **Sub-Task**, lalu **Task**, lalu **Fase** setelah selesai diimplementasikan dan lolos verifikasi (`npm run typecheck`, `npm run lint`, `npm run test`).

---

## Ringkasan Progres

| Fase | Ruang Lingkup | Status |
| :--- | :--- | :---: |
| **Fase 0** | Fondasi Shared Contract, Constants, Types, IPC Channels & Migrasi DB (`v5 -> v6`) | :white_check_mark: Done |
| **Fase 1** | Secure Attachment Lifecycle (*In-App Preview*, *Save As*, & *Auto-Wipe `temp/`*) | :white_check_mark: Done |
| **Fase 2** | Background Lifecycle (*Minimize-to-Tray on Close*, *Start Minimized*, & *Launch at Startup*) | :white_check_mark: Done |
| **Fase 3** | Organisasi Item & Navigasi Sidebar (*Move Item*, *Favorites*, *Tags*, & *Live Health Badge*) | :white_check_mark: Done |
| **Fase 4** | Passphrase Generator (EFF Diceware) & Eliminasi Modulo Bias (Unified Generator) | :white_check_mark: Done |
| **Fase 5** | Browser Extension Full Lifecycle (*Update Credential*, *Vault Search*, & *Popup Generator*) | :white_check_mark: Done |
| **Fase 6** | Verifikasi E2E, Security Invariants Audit & Pembaruan Dokumentasi | :white_check_mark: Done |

---

## Actionable Implementation Plan

- [x] **Fase 0: Fondasi Shared Contract, Types, IPC Channels & Migrasi Skema (`v5 -> v6`)**
  - [x] **Task 0.1: Perluas Constants & Shared Types**
    - [x] **Sub-Task 0.1.1:** Tambahkan `ATTACHMENT_PREVIEW_LIMITS` (`MAX_PREVIEW_BYTES = 10MB`, daftar MIME image/text/PDF aman — tanpa SVG aktif) dan `PASSPHRASE_DEFAULTS` di `src/shared/constants.ts`.
    - [x] **Sub-Task 0.1.2:** Tambahkan interface `AttachmentPreviewPayload`, `AppLifecyclePreferences`, `TagWithCount`, `GeneratorMode`, `PassphraseSeparator`, `PassphraseOptions`, dan `GeneratorResult` di `src/shared/types.ts`.
    - [x] **Sub-Task 0.1.3:** Perluas interface `AppSettings` di `src/shared/types.ts` dengan field `closeToTray`, `startMinimized`, `launchAtStartup`, `defaultGeneratorMode`, `defaultPassphraseWords`, `defaultPassphraseSeparator`, `defaultPassphraseCapitalize`, dan `defaultPassphraseIncludeNumber`.
  - [x] **Task 0.2: Daftarkan IPC Channels, Preload Bridge & Renderer Type Declarations**
    - [x] **Sub-Task 0.2.1:** Tambahkan channel `FILE_PREVIEW`, `FILE_SAVE_AS`, `APP_GET_LIFECYCLE_PREFS`, `APP_SET_LIFECYCLE_PREFS`, `ITEM_MOVE`, `ITEM_GET_FAVORITES`, `TAG_GET_ALL_WITH_COUNTS`, dan `VAULT_ITEMS_CHANGED` di `src/shared/ipcChannels.ts`.
    - [x] **Sub-Task 0.2.2:** Ekspos seluruh method IPC baru (termasuk listener/cleanup `onItemsChanged` di `removeAllSensitiveListeners()`) melalui `contextBridge` di `src/preload/index.ts`.
    - [x] **Sub-Task 0.2.3:** Perbarui definisi tipe `window.electron` di `src/renderer/electron.d.ts` agar sinkron 100% dengan `src/preload/index.ts`.
  - [x] **Task 0.3: Migrasi Database Schema (`v5 -> v6`) & Settings Store**
    - [x] **Sub-Task 0.3.1:** Tambahkan 8 default key `settings` baru dan ubah `schema_version` menjadi `'6'` di `src/main/database/schema.sql`.
    - [x] **Sub-Task 0.3.2:** Naikkan `CURRENT_VERSION` dari `5` ke `6` dan tambahkan blok migrasi `v5 -> v6` yang idempoten di `src/main/database/migrations.ts`.
    - [x] **Sub-Task 0.3.3:** Perbarui parsing & default settings di `src/main/ipc/settingsHandlers.ts` dan `src/renderer/stores/settingsStore.ts`.
    - [x] **Sub-Task 0.3.4:** Tambahkan seluruh key translasi i18n baru untuk Fase 1–5 di `src/renderer/i18n/locales/en.json` dan `src/renderer/i18n/locales/id.json`.
    - [x] **Sub-Task 0.3.5:** Jalankan `npm run typecheck` dan pastikan seluruh unit test migrasi yang ada tetap lulus.

---

- [x] **Fase 1: Secure Attachment Lifecycle (*In-App Encrypted Preview*, *Save As*, & *Auto-Wipe `temp/`*)**
  - [x] **Task 1.1: Implementasi Secure Temp Wipe & Secure Delete di Main Process**
    - [x] **Sub-Task 1.1.1:** Buat helper `secureOverwriteAndUnlink(filePath: string)` (overwrite 1-pass random bytes + `fsyncSync` + `unlinkSync`) dan `purgeTempDirectorySecurely()` di `src/main/ipc/fileHandlers.ts`.
    - [x] **Sub-Task 1.1.2:** Panggil `purgeTempDirectorySecurely()` di `lockCurrentVault()` (`src/main/ipc/authHandlers.ts`), di `app.on('before-quit')` (`src/main/index.ts`), dan saat `app.whenReady()` (`src/main/index.ts`) untuk membersihkan sisa crash sebelumnya.
    - [x] **Sub-Task 1.1.3:** Perbarui handler `FILE_DELETE` di `src/main/ipc/fileHandlers.ts` agar menggunakan `secureOverwriteAndUnlink()` pada file `.enc` di disk.
  - [x] **Task 1.2: Implementasi IPC `file:preview` & `file:saveAs`**
    - [x] **Sub-Task 1.2.1:** Implementasikan handler `FILE_PREVIEW` di `src/main/ipc/fileHandlers.ts`: validasi ukuran `<= 10 MB` & MIME previewable (tolak `image/svg+xml` sebagai active image), dekripsi di RAM, encode base64, lalu `secureClear()` buffer terenkripsi & terdekripsi di blok `finally` (zero disk write).
    - [x] **Sub-Task 1.2.2:** Implementasikan handler `FILE_SAVE_AS` di `src/main/ipc/fileHandlers.ts`: tampilkan `dialog.showSaveDialog` dengan `defaultPath: safeFileName`, dekripsi di RAM, tulis atomik ke path pilihan user, dan `secureClear()` buffer di `finally`.
    - [x] **Sub-Task 1.2.3:** Perbarui CSP di `src/main/index.ts` (jika diperlukan untuk PDF blob preview via `frame-src 'self' blob:` / `object-src 'self' blob:`, tetap tanpa `unsafe-eval`).
  - [x] **Task 1.3: Bangun UI `AttachmentPreviewModal` & Integrasi `ItemDetailView`**
    - [x] **Sub-Task 1.3.1:** Buat komponen baru `src/renderer/components/items/AttachmentPreviewModal.tsx` yang merender Image (`<img>` via `ObjectURL`), PDF (`<iframe>` / `<object>` via `ObjectURL`), dan Text/JSON/PEM (`<pre>` React-escaped + tombol Copy lewat `useSecureClipboard`).
    - [x] **Sub-Task 1.3.2:** Pastikan `URL.revokeObjectURL()` dan pembersihan state teks dipanggil pada unmount modal, tombol tutup, dan saat event vault lock.
    - [x] **Sub-Task 1.3.3:** Perbarui `src/renderer/components/views/ItemDetailView.tsx` dan `src/renderer/components/layout/MainPanel.tsx` untuk menambahkan tombol **"Preview"** (untuk MIME yang didukung & `<= 10 MB`) dan mengganti aksi Download agar memanggil `file:saveAs` + menampilkan toast konfirmasi.
  - [x] **Task 1.4: Pengujian Fase 1**
    - [x] **Sub-Task 1.4.1:** Buat `tests/unit/security/fileHandlers.security.test.ts`: uji `file:preview` tidak menyentuh `temp/`, penolakan file `> 10 MB`, penolakan active SVG, dan uji `purgeTempDirectorySecurely()`.
    - [x] **Sub-Task 1.4.2:** Perbarui `tests/integration/fileAttachment.test.ts` untuk round-trip preview + lock-purge + secure delete.

---

- [x] **Fase 2: Background Lifecycle (*Minimize-to-Tray on Close*, *Start Minimized*, & *Launch at Startup*)**
  - [x] **Task 2.1: Buat `appLifecycleService.ts` untuk Preferensi Tingkat Aplikasi**
    - [x] **Sub-Task 2.1.1:** Buat `src/main/services/appLifecycleService.ts` dengan baca/tulis atomik `{userData}/app-preferences.json` (hanya 3 boolean non-sensitif: `closeToTray`, `startMinimized`, `launchAtStartup`).
    - [x] **Sub-Task 2.1.2:** Implementasikan `syncLoginItemSettings(prefs)` menggunakan `app.setLoginItemSettings()` untuk Windows/macOS (dengan argumen `--hidden` saat `startMinimized` aktif) dan dukungan `.desktop` autostart / graceful fallback untuk Linux.
    - [x] **Sub-Task 2.1.3:** Daftarkan handler IPC `APP_GET_LIFECYCLE_PREFS` dan `APP_SET_LIFECYCLE_PREFS` di `src/main/ipc/settingsHandlers.ts` (atau modul handler khusus yang diregistrasi di `src/main/index.ts`).
  - [x] **Task 2.2: Perbarui Window & Tray Lifecycle di Main Process**
    - [x] **Sub-Task 2.2.1:** Tambahkan flag `isQuitting` di `src/main/index.ts` yang diset `true` pada `app.on('before-quit')`.
    - [x] **Sub-Task 2.2.2:** Intercept event `win.on('close', ...)` di `src/main/index.ts`: jika `!isQuitting && prefs.closeToTray`, panggil `event.preventDefault()` dan `win.hide()`, lalu tampilkan notifikasi tray ringan sekali per sesi.
    - [x] **Sub-Task 2.2.3:** Perbarui `win.once('ready-to-show')` di `src/main/index.ts` agar tidak menampilkan jendela jika diluncurkan dengan `--hidden`, dan pastikan `app.on('second-instance')` memanggil `mainWindow.show()` + `mainWindow.focus()`.
    - [x] **Sub-Task 2.2.4:** Perbarui menu konteks tray di `src/main/quickPicker/quickPickerManager.ts` (toggle `Open SecurePass` / `Hide Window` + pastikan tombol `Quit` memanggil `app.quit()`).
  - [x] **Task 2.3: UI Pengaturan Desktop & Background di `SettingsView`**
    - [x] **Sub-Task 2.3.1:** Tambahkan seksi **"Desktop & Background"** di tab General `src/renderer/components/views/SettingsView.tsx` dengan 3 toggle (`closeToTray`, `launchAtStartup`, `startMinimized`) yang terhubung ke `window.electron.app.getLifecyclePrefs()` / `setLifecyclePrefs()`.
  - [x] **Task 2.4: Pengujian Fase 2**
    - [x] **Sub-Task 2.4.1:** Buat `tests/unit/services/appLifecycleService.test.ts` (default prefs, atomic persistence, pemanggilan `setLoginItemSettings`, tidak menyimpan data sensitif).

---

- [x] **Fase 3: Organisasi Item & Navigasi Sidebar (*Move Item*, *Favorites*, *Tags*, & *Live Health Badge*)**
  - [x] **Task 3.1: Backend Move Item, Favorites & Tags with Counts**
    - [x] **Sub-Task 3.1.1:** Tambahkan method `move(id: string, targetFolderId: string): Item | null` (mempertahankan `password_updated_at`, menghitung `sort_order` baru) dan `getFavorites(): Item[]` di `src/main/database/repositories/ItemRepository.ts`.
    - [x] **Sub-Task 3.1.2:** Tambahkan method `getAllWithCounts(): TagWithCount[]` di `src/main/database/repositories/TagRepository.ts`.
    - [x] **Sub-Task 3.1.3:** Daftarkan handler IPC `ITEM_MOVE` (validasi folder target, cek duplikat judul, `saveDatabase()`, `safeUpsertIndexedItem()`), `ITEM_GET_FAVORITES`, dan `TAG_GET_ALL_WITH_COUNTS` di `src/main/ipc/itemHandlers.ts`.
  - [x] **Task 3.2: State Management (`uiStore` & `itemStore`)**
    - [x] **Sub-Task 3.2.1:** Perluas `activeView` di `src/renderer/stores/uiStore.ts` untuk mendukung `'favorites'` dan `'tag'` beserta `selectedTagId: string | null`.
    - [x] **Sub-Task 3.2.2:** Tambahkan action `moveItem(itemId, targetFolderId)`, `loadFavorites()`, dan `loadItemsByTag(tagId)` di `src/renderer/stores/itemStore.ts`.
  - [x] **Task 3.3: UI Move Item (Modal + Drag-and-Drop)**
    - [x] **Sub-Task 3.3.1:** Buat komponen baru `src/renderer/components/items/MoveItemModal.tsx` (daftar folder hierarkis dengan filter pencarian cepat & navigasi keyboard).
    - [x] **Sub-Task 3.3.2:** Tambahkan opsi **"Move to Folder..."** pada context menu dan atribut `draggable={true}` dengan payload `application/x-securepass-drag` (`{ type: 'item', id }`) di `src/renderer/components/views/FolderView.tsx`.
    - [x] **Sub-Task 3.3.3:** Perbarui `handleDragStart` dan `handleDrop` di `src/renderer/components/layout/Sidebar.tsx` agar membedakan drop `{ type: 'folder' }` vs `{ type: 'item' }` dan menampilkan toast sukses/error saat memindahkan item.
  - [x] **Task 3.4: Navigasi Favorites, Tags & Pembersihan Placeholder di `Sidebar.tsx`**
    - [x] **Sub-Task 3.4.1:** Hapus section dummy `"SHARED -> Marketing Team"` dan tombol mati `"Help Center"` (atau hubungkan ke modal shortcut) di `src/renderer/components/layout/Sidebar.tsx`.
    - [x] **Sub-Task 3.4.2:** Tambahkan menu **Favorites** (dengan counter) dan section **Tags** (collapsible, warna tag + `itemCount`, klik untuk filter) di `src/renderer/components/layout/Sidebar.tsx`.
    - [x] **Sub-Task 3.4.3:** Ganti badge Password Health hardcoded `"Good"` di `Sidebar.tsx` dengan skor aktual (`A`–`F` dengan warna dinamis) dari `window.electron.health.analyze()` yang di-refresh saat item berubah.
    - [x] **Sub-Task 3.4.4:** Perbarui `src/renderer/components/layout/MainPanel.tsx` agar merender header & daftar item saat `activeView === 'favorites'` atau `activeView === 'tag'`.
  - [x] **Task 3.5: Pengujian Fase 3**
    - [x] **Sub-Task 3.5.1:** Buat `tests/unit/database/itemMoveAndFavorites.test.ts` (uji `move()`, pelestarian `passwordUpdatedAt`, deteksi duplikat judul, `getFavorites()`, dan `getAllWithCounts()`).
    - [x] **Sub-Task 3.5.2:** Tambah unit/component test untuk `MoveItemModal` dan rendering Favorites/Tags di `Sidebar`.

---

- [x] **Fase 4: Passphrase Generator (Diceware / EFF Wordlist) & Eliminasi Modulo Bias**
  - [x] **Task 4.1: Bundel Wordlist & Bangun Modul Generator Terpadu (`src/shared/`)**
    - [x] **Sub-Task 4.1.1:** Buat `src/shared/wordlists/effShortWordlist.ts` berisi 1.296 kata EFF Short Wordlist #1 sebagai `readonly string[]`.
    - [x] **Sub-Task 4.1.2:** Buat `src/shared/passwordGenerator.ts` dengan `randomIntUnbiased(maxExclusive)` berbasis *rejection sampling* (`globalThis.crypto.getRandomValues`).
    - [x] **Sub-Task 4.1.3:** Implementasikan `generatePassword()` dengan *guaranteed character classes* (minimal 1 char dari tiap kelas aktif jika panjang mencukupi) + Fisher-Yates shuffle.
    - [x] **Sub-Task 4.1.4:** Implementasikan `generatePassphrase(options)` (3–10 kata, separator, capitalize, includeNumber) beserta perhitungan entropi sejati (`calculatePassphraseEntropy`) dan `evaluateStrength()`.
    - [x] **Sub-Task 4.1.5:** Ubah `src/main/crypto/passwordGenerator.ts` menjadi *re-export wrapper* dari `src/shared/passwordGenerator.ts` agar semua pemanggil & test lama tetap kompatibel.
  - [x] **Task 4.2: Perbarui UI `PasswordGenerator`, `SettingsView`, & `LockScreenPage`**
    - [x] **Sub-Task 4.2.1:** Refactor `src/renderer/components/widgets/PasswordGenerator.tsx` agar memakai `src/shared/passwordGenerator.ts` (hapus fungsi generator lokal) dan tambahkan segmented tab **Password | Passphrase** beserta kontrol Word Count, Separator, Capitalize, dan Include Number.
    - [x] **Sub-Task 4.2.2:** Muat default generator dari `settingsStore` dan tambahkan kontrol **Passphrase Defaults** di `src/renderer/components/views/SettingsView.tsx`.
    - [x] **Sub-Task 4.2.3:** Tambahkan tombol opsional **"Generate Passphrase"** pada flow Setup Vault di `src/renderer/pages/LockScreenPage.tsx` dan modal Ganti Master Password di `SettingsView.tsx`.
  - [x] **Task 4.3: Pengujian Fase 4**
    - [x] **Sub-Task 4.3.1:** Perbarui/perluas `tests/unit/crypto/passwordGenerator.test.ts`: uji batas range & distribusi `randomIntUnbiased`, uji jaminan setiap kelas karakter aktif pada panjang 4–16, dan uji lengkap `generatePassphrase()` + perhitungan entropi.

---

- [x] **Fase 5: Browser Extension Full Lifecycle (*Update Credential*, *Vault Search*, & *Popup Generator*)**
  - [x] **Task 5.1: Perluas Protokol & Validasi Native Messaging**
    - [x] **Sub-Task 5.1.1:** Tambahkan `UPDATE_ITEM`, `SEARCH_ITEMS` (`HostRequestType`) dan `UPDATE_ITEM_RESPONSE`, `SEARCH_ITEMS_RESPONSE` (`ExtensionResponseType`) beserta interface payload di `src/shared/protocols/nativeMessaging.ts` dan salinannya di `browser-extension/src/shared/protocol.ts`.
    - [x] **Sub-Task 5.1.2:** Perbarui schema validasi di `src/shared/schemas/native-messaging-v1.schema.json` dan `src/shared/protocols/validation.ts` untuk memvalidasi `UPDATE_ITEM` dan `SEARCH_ITEMS`.
  - [x] **Task 5.2: Implementasi Backend di `extensionService.ts` & Sinkronisasi Desktop**
    - [x] **Sub-Task 5.2.1:** Implementasikan `handleUpdateItem()` di `src/main/services/extensionService.ts`: validasi session & input, arsipkan password lama ke `PasswordHistoryRepository` (cap 20), enkripsi password baru dengan `activeDek`, perbarui `passwordUpdatedAt`, panggil `saveDatabase()`, `upsertIndexedItem()`, dan `secureClear()` semua buffer/string di `finally`.
    - [x] **Sub-Task 5.2.2:** Perbaiki `handleCreateItem()` di `src/main/services/extensionService.ts` agar ikut memanggil `saveDatabase()` dan `upsertIndexedItem()`.
    - [x] **Sub-Task 5.2.3:** Broadcast push event `IPC_CHANNELS.VAULT_ITEMS_CHANGED` ke `mainWindow` setelah `CREATE_ITEM` / `UPDATE_ITEM` sukses, dan tangani refresh otomatis di `MainAppPage.tsx` / `itemStore.ts`.
    - [x] **Sub-Task 5.2.4:** Implementasikan `handleSearchItems()` di `src/main/services/extensionService.ts` menggunakan `querySearchIndex(query, { includeNotes: false, includeCustomFields: true, limit })` yang hanya mengembalikan metadata login (tanpa password/OTP/notes/hidden values).
  - [x] **Task 5.3: Pembaruan Content Script & Popup Browser Extension**
    - [x] **Sub-Task 5.3.1:** Perbarui `browser-extension/src/content/index.ts` agar membandingkan kredensial yang disubmit dengan item eksisting pada domain aktif; jika username sama dan password berbeda, tampilkan prompt **"Update password untuk `<title>`?"** yang mengirim `UPDATE_ITEM`.
    - [x] **Sub-Task 5.3.2:** Perbarui `browser-extension/src/popup/index.ts` agar kotak pencarian tetap tampil saat `NO_MATCH_FOUND` dan memanggil `SEARCH_ITEMS` (debounce 180ms) untuk menampilkan hasil **"Other Vault Items"**.
    - [x] **Sub-Task 5.3.3:** Tambahkan tab **Generator** (`Password` & `Passphrase`) di `browser-extension/src/popup/index.html` & `browser-extension/src/popup/index.ts` menggunakan `src/shared/passwordGenerator.ts`, lengkap dengan tombol **Regenerate**, **Copy**, dan **Fill Active Password Field**.
  - [x] **Task 5.4: Pengujian Fase 5**
    - [x] **Sub-Task 5.4.1:** Buat `tests/unit/services/extensionService.updateAndSearch.test.ts`: uji `UPDATE_ITEM` (arsip history, update search index, memory wipe) dan `SEARCH_ITEMS` (metadata-only, zero password/notes/hidden leakage).
    - [x] **Sub-Task 5.4.2:** Tambahkan/perbarui test di `browser-extension/tests/` untuk deteksi prompt Update dan popup generator.

---

- [x] **Fase 6: Verifikasi End-to-End, Security Audit & Dokumentasi**
  - [x] **Task 6.1: End-to-End & Integration Verification**
    - [x] **Sub-Task 6.1.1:** Tambahkan skenario E2E di `tests/e2e/` untuk: close-to-tray + tray quit, preview attachment + lock purge, drag-and-drop move item + filter Favorites/Tags, dan generate passphrase.
    - [x] **Sub-Task 6.1.2:** Jalankan seluruh pipeline kualitas: `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run test`, dan `npm run test:e2e`.
    - [x] **Sub-Task 6.1.3:** Bangun dan uji `browser-extension` (`cd browser-extension; npm run test; npm run build`).
  - [x] **Task 6.2: Security Invariants & Dokumentasi**
    - [x] **Sub-Task 6.2.1:** Audit akhir seluruh invarian keamanan (zero sensitive logging, zero `dangerouslySetInnerHTML`, zero leftover files di `temp/`, zero modulo bias, `ObjectURL` selalu di-revoke).
    - [x] **Sub-Task 6.2.2:** Perbarui `docs/ARCHITECTURE.md`, `docs/SECURITY.md`, dan `docs/CHANGELOG.md` untuk mencerminkan skema `v6` dan seluruh fitur baru `v0.4.0`.
