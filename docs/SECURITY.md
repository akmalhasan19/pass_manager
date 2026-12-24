# Security Architecture & Threat Model

## Zero-Knowledge Architecture

SecurePass Manager implements a zero-knowledge architecture: the master password is the **only** way to decrypt user data. It is never transmitted, stored, or accessible to any third party.

### Key Derivation

```
User Input (Master Password)
    ↓
Argon2id KEK (default m=65536 KiB = 64 MiB, t=3, p=4; 32-byte random salt)
  (PBKDF2-SHA512 600,000 iterations fallback when native Argon2id is unavailable)
    ↓
Wraps / unwraps a random 256-bit Data Encryption Key (DEK) — masterKeySlot
    ↓
    ├── Database Key → HKDF-SHA256 DB subkey of DEK encrypts SPDB database at rest
    ├── Item Encryption Key → DEK used with AES-256-GCM for individual fields
    └── File Encryption Key → DEK used with AES-256-GCM for file attachments (streaming)
```

### Authentication

1. **Setup (first launch)**: A random 256-bit **Data Encryption Key (DEK)** is generated and wrapped (AES-256-GCM, vault-bound AAD) by a KEK derived from the master password via Argon2id (`deriveMasterKeyWithFallback`; PBKDF2-SHA512 600,000 iterations fallback). The wrapped DEK (`masterKeySlot`), KDF params/salt, and verification metadata are written to `auth.json`. The raw key and password are **never persisted**.

2. **Unlock (subsequent launches)**: Master password + stored salt/params → Argon2id (or PBKDF2 fallback) → KEK → unwrap the DEK slot → derive the DB subkey and open the SPDB database. Verification failures are compared in constant time where applicable (`timingSafeEqual`). Legacy flat-KDF vaults are promoted transparently on first unlock (the derived key becomes the initial DEK and a master slot is written atomically).

3. **Lock**: All keys (`masterKey`/DEK, subkeys, `currentSalt`) are nullified and wiped in memory (`secureClear()`). The database handle is closed. All BrowserWindows receive a lock notification.

4. **Password Change**: Old password verified → DEK unwrapped → new KEK derived from the new password wraps the same DEK in a new master slot (new salt) → old key material wiped. No vault contents are re-encrypted.

### Data at Rest

| Layer | Encryption | Scope |
|-------|-----------|-------|
| **Database** | sql.js in-memory DB; exported to encrypted blob on save | Entire DB |
| **Application** | AES-256-GCM per sensitive field | `items.password_encrypted`, `items.notes_encrypted` |
| **Files** | AES-256-GCM streaming encryption per attachment | `attachments/` directory |
| **Auth Metadata** | `auth.json` contains: salt (base64), SHA-256 verification hash, KDF params | No raw secrets |

---

### Secure Memory Management

Once encrypted data is loaded into memory, any cryptographic keys or plaintext must remain in memory only as long as necessary. The codebase uses a central `secureMemory.ts` utility that enforces deterministic memory wiping:

- **`secureClear(buffer)`**: Triple-pass overwrite (zeros → random → zeros) to prevent simple forensic recovery. Uses a data-dependency read to prevent JIT elision.
- **`secureClearString(str)`**: Copies the string into a temporary `Buffer`, wipes the temporary buffer, and returns an empty string so the caller can drop the reference.
- **`secureWipeObject(obj)`**: Iterates an object’s enumerable properties and wipes any `Buffer`, `ArrayBuffer`, or `string` values.

All sensitive code paths are annotated with the standard inline comment:

```typescript
// SECURITY: Wipe sensitive material before leaving scope
secureClear(sensitiveBuffer);
```

Key integration points:
- **Lock screen**: wipes `masterKey` and `currentSalt`, closes the database, and clears all IPC listeners.
- **Password change**: securely overwrites the old key (`oldKey.fill(0)`) after re-encryption.
- **Crypto operations**: `encryption.ts` and `keyDerivation.ts` wipe all temporary buffers after use.
- **Renderer stores**: `authStore.ts` and `itemStore.ts` overwrite cached decrypted values before lock.

This ensures that even if an attacker obtains a memory dump, the key material has been explicitly zeroed rather than relying on the garbage collector.

## Threat Model

### Assets

| Asset | Sensitivity | Location |
|-------|------------|----------|
| Master Password | **Critical** | User's memory only |
| Master Key (256-bit) | **Critical** | Memory only, cleared on lock |
| Auth Metadata (salt + hash) | **Medium** | `auth.json` on disk |
| Encrypted Passwords | **High** | SQLite DB on disk |
| Encrypted Notes | **High** | SQLite DB on disk |
| Encrypted Files | **High** | `attachments/` directory |
| Password Health Hashes | **Low** | Memory only (SHA-256 for reuse detection) |

### Attack Vectors & Mitigations

| Vector | Mitigation |
|--------|-----------|
| **Physical disk access** | All data AES-256-GCM encrypted (SPDB envelope + field-level). `auth.json` contains only wrapped key slots, KDF parameters/salts, and verification metadata — never raw keys. Brute-force requires a memory-hard Argon2id derivation (64 MiB, t=3, p=4) per attempt, or 600K PBKDF2-SHA512 iterations on fallback. |
| **Memory dump / cold boot** | Keys held in memory only while unlocked. Auto-lock clears keys. `oldKey.fill(0)` on password change. |
| **Malware on host** | No defense against OS-level keyloggers or memory scrapers (inherent to all password managers). Recommend OS-level security. |
| **Supply chain (dependencies)** | Dependencies pinned with `^` ranges. `npm audit` run routinely. Critical deps: `sql.js`, `electron`, `react`. |
| **IPC tampering** | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Preload exposes only whitelisted `ipcRenderer.invoke` channels. No `ipcRenderer.send`. |
| **XSS in rich text editor** | Content stored as ProseMirror JSON (not HTML). Rendered via `<EditorContent>` (React DOM, not `innerHTML`). No `dangerouslySetInnerHTML` in entire codebase. |
| **SQL injection** | All queries use parameterized `?` placeholders. Zero string concatenation with user input in SQL. Column names in dynamic queries are hardcoded. |
| **CSP bypass** | `script-src 'self'` only. No `unsafe-inline` or `unsafe-eval`. `frame-ancestors 'none'`. `form-action 'none'`. `base-uri 'self'`. |
| **Electron vulnerability exploitation** | Electron 33+, `webSecurity: true`, `sandbox: true`, auto-updater for prompt patching. |
| **Brute-force unlock** | Argon2id KEK derivation (64 MiB memory, 3 iterations, 4 lanes; PBKDF2-SHA512 600K fallback) per attempt. Strong master password policy enforced (score ≥ 2). Since v0.8.0, the IPC unlock layer applies **per-vault exponential-backoff throttling** (RAM-only state in the main process, `unlockThrottleService`): after 4 consecutive failures, attempts are rejected *before* KDF with increasing cooldowns (1s → 2s → 4s → … capped at 60s) while a throttle is active; state resets on success. The lock screen shows a live countdown (`auth.throttle.*`). Throttle state is per-vault and does not persist across app restarts, so it complements — not replaces — the high KDF cost and password-strength policy. |

### What We Cannot Protect Against

- **OS-level keyloggers**: Once the user types their master password, it exists in the input field. No in-app mitigation.
- **Compromised OS kernel**: Ring-0 malware can read process memory regardless of in-app protections.
- **Physical coercion**: The app has no duress mode or hidden volumes.
- **Side-channel from password strength feedback**: The strength meter reveals character composition but not actual characters.

---

## Security Design Decisions

### Why sql.js instead of better-sqlite3?

- **Portability**: sql.js is pure WASM — no native compilation required. Works identically on all platforms.
- **No native node-gyp issues**: Simplifies CI, packaging, and cross-platform builds.
- **In-memory + encrypted export**: The database lives in memory and is exported as an encrypted blob on save, rather than using SQLCipher's transparent encryption.

### Why AES-256-GCM (not CBC)?

- **Authenticated encryption**: GCM provides both confidentiality and integrity. Tampered ciphertext is detected (decryption fails with authentication error).
- **No padding oracle attacks**: Unlike CBC, GCM doesn't require padding.

### Why Argon2id with a PBKDF2 Fallback?

- **Memory-hard default**: Argon2id (default `m=65536 KiB` / 64 MiB, `t=3`, `p=4`) raises the cost of GPU/ASIC offline guessing compared with PBKDF2 alone.
- **Resilience**: `deriveMasterKeyWithFallback()` falls back to PBKDF2-SHA512 (600,000 iterations) when the native Argon2id binding cannot be loaded (with checksum verification of the binary/WASM in `argon2-checksums.json`), and the slot records which algorithm/params were actually used so unlock always matches.
- **Transparent upgrade**: Existing vaults keep working; new and changed master/recovery slots use the current default Argon2id parameters.

---

## Vault Hardening (Envelope Encryption, SPDB, Auto-Backup, Deep Search)

The following hardening landed on top of the architecture above. Full design rationale: [DESIGN-VAULT-HARDENING-AND-SEARCH.md](DESIGN-VAULT-HARDENING-AND-SEARCH.md).

### Envelope Encryption (DEK/KEK)

- Each vault owns a random **Data Encryption Key (DEK)** generated at vault creation. The DEK encrypts the database and all item fields; it is **never derived directly from the master password**.
- The DEK is wrapped (AES-256-GCM) by a **Key Encryption Key (KEK)** derived from the master password with Argon2id (`m=65536 KiB` / 64 MiB, `t=3`, `p=4`; PBKDF2-SHA512 600,000-iteration fallback). The wrapped DEK is stored as `masterKeySlot` in the per-vault `auth.json`. Changing the master password only re-wraps the DEK (new slot, new salt) — **zero re-encryption** of vault contents.
- AAD binds each slot to its vault: `dek:v1:{vaultId}:master` / `dek:v1:{vaultId}:recovery`.
- Legacy vaults (flat KDF, key = derived key) are promoted transparently on first unlock: the derived key becomes the initial DEK and a master slot is written atomically.
- Key material handling is unchanged and strict: DEK/KEK buffers are wiped with `secureClear()` on lock, on slot creation, and on every verification path. Nothing sensitive is ever logged (enforced by `tests/unit/security/vaultHardeningSecurity.test.ts`).

### Recovery Key

- An optional **Recovery Key** (32 random bytes, displayed once as a formatted grouped string, e.g. `S3CP-…`, with a non-secret `keyHint` for identification) wraps the same DEK in a `recoveryKeySlot` under its own Argon2id KEK.
- With a valid Recovery Key, a locked-out user can set a **new master password** without data loss: the DEK is unwrapped with the recovery KEK, a fresh master slot is created, and a rotated Recovery Key is issued (the old one stops working).
- The raw Recovery Key exists only in memory at generation/reset time and is wiped immediately after use.

### SPDB Full-Database Encryption

- The entire SQLite file is encrypted at rest in the **SPDB v1** envelope: `[4B "SPDB"][1B version=1][1B flags=0][12B IV][16B AuthTag][ciphertext]`, AES-256-GCM with AAD `SPDB:v1:{vaultId}`.
- The SPDB key is an HKDF-SHA256 subkey of the DEK (`info = "db-subkey-v1"`, salt = SHA-256 of vaultId), so it changes with the vault while field-level encryption keeps using the DEK directly (no double encryption cost beyond the envelope pass).
- Writes are atomic (temp file → fsync → rename). Legacy plaintext SQLite vaults upgrade to SPDB automatically on first unlock after envelope migration; the final dialog of the legacy plaintext deprecation flow warns the user before the irreversible Spdb conversion.
- Verified at rest by tests: the raw `.db` bytes contain no plaintext titles, usernames, or passwords (`tests/integration/envelopeAndFullDb.test.ts`, `tests/unit/security/vaultHardeningSecurity.test.ts`).

### `.spmv` v2 Auto-Backup

- Scheduled local snapshots bundle the **raw encrypted bytes** — the SPDB `.db`, the complete v3 `auth.json`, and every raw `attachments/{vaultId}/*.enc` file — into one `.spmv` v2 JSON with SHA-256 checksums (`databaseSha256`, per-attachment `sha256`) verified on restore. Nothing is decrypted to build a snapshot.
- Triggers: `manual`, `scheduled` (on-lock / daily / weekly), `pre_import`, `pre_conflict`. Retention prunes the oldest non-manual snapshots past `autoBackupMaxSnapshots`; manual snapshots are never auto-deleted. Default location `{userData}/backups/{vaultId}/`; a custom folder can be configured in Settings → Data.
- Restore extracts attachments into `attachments/{newVaultId}/` (basename-sanitized) and verifies every checksum before writing anything.

### Sync Conflict Guard (cloud-drive safety)

- `saveDatabase()` tracks the SHA-256 + mtime of the database file as last seen by this process. Before writing, if the on-disk file changed externally (e.g. a cloud sync client replaced it) and its hash no longer matches, the write is **refused**: a `VAULT_CONFLICT_DETECTED` event is pushed to the renderer and `DatabaseConflictError` is thrown — silent overwrites are impossible.
- Resolution is explicit user choice (`VaultConflictDialog`): reload disk version (local state first snapshotted as `pre_conflict`), save local state as a `.conflict-{timestamp}.db` copy then reload, or overwrite disk (external file first snapshotted as `pre_conflict`).

### In-Memory Deep Search

- While unlocked, a plaintext search index lives **only in main-process RAM** (`searchIndexService`): item metadata, decrypted notes text (ProseMirror JSON/HTML extracted, capped at 50,000 chars/item), non-hidden custom field labels+values, and tag names. It is built on unlock, kept current on every item/tag mutation and import, and **wiped deterministically on lock** (`clearSearchIndex()` before the DB closes).
- **Strict secret exclusion**: passwords, OTP secrets, password-history entries, and hidden custom-field values are never read into the index (hidden fields contribute only their label; their values are not even decrypted). Searching for any secret value returns no results — covered by mandatory security tests in `tests/unit/services/searchIndexService.test.ts`.
- Toggling "Include notes / custom fields in search" (Settings → General) scopes matching at query time without rebuilding the index. Index contents are never written to disk, SQLite, or localStorage, and notes/snippets are never logged.

### Restored Vault Re-Binding

A restored `.spmv` vault initially carries SPDB payload and key slots AAD-bound to the *source* vaultId (recorded in the backup as `sourceVaultId` and in the restored `auth.json` as `restoredFromVaultId`). The first successful unlock (or Recovery Key reset) unwraps the DEK once with the source AAD, then **re-binds** the vault to its own vaultId: the SPDB file is re-encrypted under the new DB subkey and a fresh master slot is wrapped with the new AAD, clearing `restoredFromVaultId`. Subsequent unlocks use the new binding directly, and an interrupted re-bind is safely retryable (idempotent). The source-bound recovery slot cannot be re-wrapped without the Recovery Key, so it is dropped during re-bind; regenerate a Recovery Key from Settings after the first unlock of a restored vault. Covered end-to-end by `tests/integration/recoveryAndBackup.test.ts`.

---

## Core UX, Attachment & Extension Security (v0.4.0)

Detailed design and invariants: [DESIGN-CORE-UX-SECURITY-LIFECYCLE.md](DESIGN-CORE-UX-SECURITY-LIFECYCLE.md).

### Secure Attachment Preview & `temp/` Auto-Wipe

- `file:preview` decrypts the attachment **in RAM only** (no disk write), enforces `ATTACHMENT_PREVIEW_LIMITS.MAX_PREVIEW_BYTES = 10 MB`, and only accepts allowlisted image/text/PDF MIME types. `image/svg+xml` is rejected as an active document/image; unsupported or oversized files return an error. Encrypted and decrypted buffers are wiped with `secureClear()` in `finally`.
- `AttachmentPreviewModal` renders images/PDFs via `ObjectURL`s, which are revoked on modal close, component unmount, and whenever `authStatus !== 'unlocked'`; decrypted `Uint8Array` bytes are zeroed at the same time. Text/JSON/PEM previews use React text nodes only (no `dangerouslySetInnerHTML`), and copying uses `useSecureClipboard`. CSP adds `frame-src 'self' blob:` and `object-src 'self' blob:` strictly for in-memory PDF previews, with **no `unsafe-eval`** introduced.
- `file:saveAs` shows a native save dialog with a sanitized default file name, writes decrypted bytes atomically to the user-chosen path, and wipes buffers in `finally`.
- `secureOverwriteAndUnlink()` overwrites then unlinks deleted encrypted attachment blobs and temp leftovers (random pass + `fsync` + `unlink`). `purgeTempDirectorySecurely()` wipes `{userData}/temp/` on `lockCurrentVault()`, `app.on('before-quit')`, and `app.whenReady()` (crash recovery), so **zero plaintext attachment leftovers** survive a lock, quit, or crash. Covered by `tests/unit/security/fileHandlers.security.test.ts`, `tests/integration/fileAttachment.test.ts`, and the E2E preview/lock-purge scenario.

### Background Lifecycle Preferences

- `{userData}/app-preferences.json` contains only the three non-sensitive booleans `closeToTray`, `startMinimized`, and `launchAtStartup` (atomic write, strict boolean validation on read/write via `app:setLifecyclePrefs`). It never stores a vaultId, path, credential, or key.
- Close-to-tray hides the window instead of quitting while keeping the vault state; tray **Quit** sets `isQuitting` and exits after the normal purge/key-wipe path in `before-quit`.

### Unbiased Randomness & Unified Generator

- Every password/passphrase generator (desktop main, renderer, and extension popup) uses the single shared `src/shared/passwordGenerator.ts`. Randomness comes exclusively from `randomIntUnbiased()`: 32-bit `crypto.getRandomValues` values are rejection-sampled against `2^32 - (2^32 % max)` so **no modulo bias** is possible. `Math.random()` is never used for secrets (UI IDs/backoff jitter only).
- Password generation guarantees at least one character from every active class when length permits and shuffles with a Fisher-Yates pass over the unbiased RNG. Passphrase mode draws 3-10 words from the bundled 1,296-word EFF short wordlist with true entropy calculation; the extension popup reuses the same module.

### Browser Extension Credential Update & Metadata-Only Search

- The native messaging protocol remains `PROTOCOL_VERSION = 1` and adds `UPDATE_ITEM` / `SEARCH_ITEMS` plus their responses additively; both requests are validated by the JSON schema and runtime validators before dispatch.
- `UPDATE_ITEM` validates session and input, archives the previous password into encrypted `item_password_history` (max 20 entries), encrypts the new password under the active DEK, updates `password_updated_at`, calls `saveDatabase()`, updates the in-memory search index, wipes all password buffers/strings in `finally`, and pushes `vault:itemsChanged` to the desktop renderer. Passwords are never logged.
- `SEARCH_ITEMS` queries the RAM search index (`includeNotes: false, includeCustomFields: true`, limit default 20 / max 30) and returns **metadata only** (title, username, URL, folder, tags); passwords, OTP secrets, notes, password history, and hidden custom-field values are never included.
- The content script prompts to update only when the submitted username matches and the password differs from the stored item for the active domain; dismissal stays silent.

### v0.4.0 Invariant Verification

Final audit (Fase 6) confirmed: zero sensitive logging (central `logger` redacts sensitive fields and call sites log only IDs/titles/error messages), zero `dangerouslySetInnerHTML` in `src/`, zero plaintext `temp/` leftovers (purge tested at unit, integration, and E2E levels), zero modulo bias (rejection-sampling tests), and every `ObjectURL` is revoked (`AttachmentPreviewModal` cleanup + `OtpSection` SVG download). Full pipeline at audit time: typecheck/lint/format clean, 102 unit/integration files (2,110 tests), 55 Playwright E2E tests, and 8 extension test files (201 tests) passing.

---

## Extension Deep-Link, Auto-Update UI, Quick Picker Custom Fields & Bulk 2FA Security (v0.10.0)

Detailed design and invariants: [DESIGN-EXTENSION-DEEPLINK-UPDATER-QUICKPICKER-2FA-IMPORT.md](DESIGN-EXTENSION-DEEPLINK-UPDATER-QUICKPICKER-2FA-IMPORT.md).

### Extension Deep-Link Focus (`FOCUS_APP`)

- Native Messaging Protocol v1 is extended **additively only** (`PROTOCOL_VERSION` stays `1`): `FOCUS_APP` / `FOCUS_APP_RESPONSE` are validated by the JSON schema and the runtime validators in `src/shared/protocols/validation.ts` before dispatch. Unknown or malformed requests are rejected with a structured error.
- Validation is strict: `route` must be one of `unlock | newItem | settings | home`; `prefillUrl` is capped at 2048 chars and must use `http:` or `https:` (`javascript:`, `data:`, `file:` and scheme-less values are rejected); `prefillTitle` is capped at 200 chars. The extension background service worker additionally rate-limits `FOCUS_APP` to 10 requests/minute.
- `FOCUS_APP` is deliberately exempt from the `VAULT_LOCKED` rejection so "Open App" can raise the Lock Screen, but **no vault data ever travels through it**: when locked, only window focus occurs; when unlocked, a sanitized `app:navigate` event carries only the whitelisted route and validated prefill fields to the renderer. The renderer stores it as transient `pendingDeepLink` state (never persisted) and clears it immediately after consumption.

### In-App Auto-Update UI

- `electron-updater` remains `autoDownload = false`; update checks and downloads happen **only on explicit user action** from Settings → About or the update banner, so no background network traffic or silent installs occur.
- All `webContents.send` update events are guarded with `isDestroyed()` checks, and an `onBeforeQuitAndInstall` hook sets `isQuitting = true` before `quitAndInstall()` so close-to-tray cannot intercept the install quit. Update state lives in a RAM-only `updateStore` and is never persisted to disk/localStorage.

### Quick Picker Custom Fields (Metadata-Only Overlay)

- `quickPicker:getCustomFields` returns **only** `{ id, label, fieldType }` per field (capped by `QUICK_PICKER_CUSTOM_FIELD_CONFIG.MAX_FIELDS_PER_ITEM`). Encrypted values are never decrypted in that path and never sent to the overlay window — verified in code (`getQuickPickerCustomFields` maps only the three metadata fields) and by the v0.10.0 E2E suite, which asserts the plaintext never appears in the overlay DOM.
- `copy_custom_field` decrypts transiently **inside the main process**, enforces anti-IDOR ownership (`field.itemId === itemId`, ID format validated with `assertValidId`), copies via `clipboardService` with the configured auto-clear, and wipes the plaintext string and buffer with `secureClearString()` / `secureClear()` inside a `finally` block (`// SECURITY: Wipe sensitive material before leaving scope`).
- The overlay keeps its existing guarantees: only shown when the vault is unlocked (renderer unlock/lock transitions sync `setQuickPickerVaultState()` via `SHORTCUT_ENABLED_STATE`), destroyed/cleared on lock, and no credentials are persisted in the overlay window.

### Bulk 2FA Import (`otpauth-migration://`)

- `src/shared/parseOtpauthMigration.ts` is a zero-dependency, bounds-checked Protobuf decoder (varint + length-delimited reads, unknown fields skipped safely, malformed lengths rejected). Raw secret bytes are wiped with `fill(0)` immediately after RFC 4648 Base32 encoding; HOTP/MD5 accounts are flagged unsupported rather than silently imported, and multi-QR batch metadata (`batchSize` / `batchIndex` / `batchId`) is preserved for deduplication.
- `otp:bulkImport` validates entries (max 200, `BULK_OTP_IMPORT_CONFIG`), then writes create-new and attach-to-existing entries inside **one SQLite transaction** — a failure anywhere rolls back the whole batch (no partial imports). Secrets are encrypted under the active DEK, persisted atomically (`saveDatabase()`), the search index is refreshed, and every secret string/buffer is wiped in `finally`. Only counts leave the handler; secrets are never logged.
- `BulkOtpImportModal` keeps secrets only in component state (never logged, never rendered in the review table — labels/issuers/algorithm only) and wipes them on close, submit, unmount, and vault lock. jsQR image decoding runs locally; no image or URI leaves the device.

### v0.10.0 Invariant Verification

Final audit (Fase 5) confirmed: zero sensitive logging in `src/main` (call sites log only IDs, titles, and error messages; `src/renderer/components/otp/` has no `console.*` calls), zero plaintext secret sent to the Quick Picker overlay (metadata-only IPC + E2E DOM assertion), all critical `secureClear()` / `secureClearString()` calls located in `finally` blocks with the `// SECURITY:` wipe comment, and `localeParity.test.ts` passing (100% EN/ID parity). Zero schema migration (`schema_version` stays 6), zero new dependencies, Native Messaging Protocol v1 additive only.

## Anti-Screen-Capture, Extension Privacy & Bulk 2FA Export Security (v0.11.0)

### Content Protection (`setContentProtection`)

- Main window and Quick Picker overlay call Electron's
  `setContentProtection(true)` by default (preference stored app-level in
  `{userData}/app-preferences.json`, readable before unlock so the Lock
  Screen is covered too). Application is guarded (`isDestroyed()`,
  best-effort `try/catch`) and live-updated from Settings without restart.
  The `SECURE_PASS_DISABLE_CONTENT_PROTECTION=1` override is honored only in
  dev/test builds, never in production.

### Browser Extension Privacy & Never-Save Manager

- Domains in `neverSaveDomains` are normalized before storage, rendered in
  Settings exclusively via DOM APIs (`textContent` / `escapeHtml()`, zero
  raw `innerHTML` against domain data), and removals propagate live to open
  tabs via `chrome.storage.onChanged`.
- Favicon loading is opt-in (`enableExternalFavicons`, default `false`):
  the popup shows a local monogram fallback instead of leaking visited
  domains to Google's Favicon API. Keyboard autofill validates the active
  tab (`http:`/`https:`), rate-limits, applies anti-phishing
  `checkMultiDomainMatch()`, and wipes `password`/`otpCode` via
  `secureClearString()` in `finally`; generator copies auto-clear the
  clipboard (background-alarm delegation when the popup closes early).

### Bulk 2FA Export (`otpauth-migration://`)

- `otp:bulkExport` re-authenticates the Master Password through
  `verifyActiveVaultMasterPassword()` (throttled, envelope + legacy KDF)
  **before** any OTP secret is decrypted; wrong passwords, throttling, and
  locked-vault states are rejected without touching secrets. Items without
  a TOTP secret or with a non-standard period are skipped with explicit
  reasons; decrypted secrets, buffers, and the Master Password are wiped in
  `finally`. The handler logs only counts — never secrets, URIs, or the
  Master Password.
- `BulkOtpExportModal` renders QR batches blurred by default, keeps
  `masterPassword`/`batches`/`qrDataUrls` only in local component state,
  and wipes everything on close, unmount, or vault lock (auto-close on
  auth-status change). The Protobuf encoder shares one `batchId` per export
  and zero-fills secret/payload bytes immediately after encoding.

### v0.11.0 Invariant Verification

Final audit (Fase 4) confirmed via grep: zero sensitive `console.*` calls in
`src/` outside the central `logger` (`src/shared/logger.ts`), zero
`dangerouslySetInnerHTML` in code (mentions are documentation comments
only), zero raw `innerHTML` against `neverSaveDomains` data (content-script
`innerHTML` sinks use `escapeHtml()` for every dynamic value or static
markup), and every `secureClear()` / `secureClearString()` in the v0.11.0
paths sits in a `finally` block carrying the `// SECURITY:` wipe comment.
Full quality gates green: desktop `typecheck`/`lint`/`format:check` (0
errors), unit/integration/security suites (2389 tests, incl. `localeParity`
100% EN/ID), Playwright E2E (75 passed incl. the new
`v11-content-protection-and-bulk-2fa-export.spec.ts`), and the extension
`typecheck`/`test`/`build:all` pipeline (240 tests, Chrome/Firefox/Edge).
Zero schema migration (`schema_version` stays 6), zero new dependencies,
Native Messaging Protocol v1 unchanged.

---

## Auto-Lock Watchdog, Keyfile 2FA & Audit Log Security (v0.12.0)

Detailed design and invariants: [DESIGN-AUTOLOCK-WATCHDOG-INLINE-GEN-KEYFILE-AUDIT-LOG.md](DESIGN-AUTOLOCK-WATCHDOG-INLINE-GEN-KEYFILE-AUDIT-LOG.md).

### Main-Process Auto-Lock (Defense Against Background Throttling)

- Idle locking is enforced in the Main Process by `autoLockService`
  (`powerMonitor.getSystemIdleTime()` combined with explicit activity
  timestamps), so a vault closes on schedule even when the main window is
  hidden in the tray, minified, or Chromium throttles renderer timers.
- OS `lock-screen` and `suspend` events invoke `lockCurrentVault()` directly
  in Main (`os_lock_screen` / `os_suspend`) **before** notifying the
  renderer: active DEK, open DB, clipboard, and `temp/` are wiped
  deterministically. Authenticated Quick Picker and Browser Extension
  requests plus throttled renderer heartbeats refresh the idle clock so
  active external use does not trigger false locks.

### Threat Model: Optional Keyfile 2FA at Rest

- **Threat addressed:** cloud-account compromise of a Portable Vault folder
  yields `vault.db` + `vault.auth.json` and enables offline brute-force of
  the master password. A keyfile stored outside the synced folder adds a
  second factor (*something you have*) without server trust.
- **Cryptography:** `keyfileDigest = SHA-256(keyfileBytes)`; the slot KEK is
  `HKDF-SHA256(ikm = passwordKek, salt = keyfileDigest, info =
  'securepass-keyfile-kek-v1')`. Only `keyfileRequired` and the
  double-hashed 8-hex `keyfileFingerprint = SHA-256(keyfileDigest).slice(0, 8)`
  are stored in `auth.json` — never the keyfile path, contents, or raw
  digest. Keyfile bytes are read exclusively in Main (1 B – 10 MB regular
  file), never cross IPC, and are wiped with `secureClear()` in `finally`
  along with digest/KEK/combined-KEK buffers.
- **Envelope synergy:** enabling, rotating, or removing a keyfile only
  re-wraps the existing DEK in `masterKeySlot`; the database is not
  re-encrypted. Unlock failures — including wrong/missing keyfiles — remain
  subject to the per-vault exponential backoff throttle.
- **Anti-lockout:** `recoveryKeySlot` is independent of the keyfile. Losing
  the keyfile is recoverable with the Emergency Recovery Kit
  (`auth:recoverWithKey`), which creates a fresh password-only master slot
  that a new keyfile can be attached to later. The Settings UI warns users
  to store the keyfile outside the cloud vault folder and to keep a Recovery
  Kit.

### Metadata-Only Encrypted Audit Log

- `security_audit_log` lives solely inside the SPDB-encrypted vault DB
  (schema v7, 500-entry ring buffer pruned on insert). It records login/lock
  lifecycle, throttle events, recovery-key/keyfile changes, exports, sync
  conflict resolutions, backup restores, portable conversion, extension
  reads/creates/updates, and log clears.
- **Zero secret persistence:** `sanitizeAuditMetadata()` enforces an explicit
  whitelist (`domain`, `format`, `scope`, `itemCount`, `trigger`,
  `failedAttempts`, `reason`, `strategy`, `keyHint`, `keyfileFingerprint`,
  `retryAfterMs`, `skippedCount`); any other key (password, secret, DEK,
  keyfilePath, notes, OTP secret) is structurally dropped. Strings are
  stripped of control characters and truncated to 128 chars, metadata JSON
  is capped at 1 KB, and summaries at 200 chars. Extension hooks log only
  normalized domain metadata.
- **Pre-unlock RAM buffer:** `unlock_failed` and `unlock_throttled` events
  cannot be written to the closed DB and are never spilled to disk in
  plaintext; they are held in a RAM-only per-vault buffer (max 50 entries)
  and flushed transactionally with `vault_unlocked` on the next successful
  unlock. The buffer is cleared on `before-quit`. All audit writes are
  best-effort and never block primary operations; failures log only
  non-sensitive context.

### Browser Extension Inline Generator (Zero Host-Page Leakage)

- `offerInlinePasswordGenerator` (default `true`) gates a Shadow DOM
  overlay rendered through `dom-isolation.ts` (`#securepass-generator-overlay`)
  only when a new-password field in a `signup` or `password-change` form is
  empty and focused. Isolated Shadow CSS/DOM prevents host-page scripts from
  reading or altering candidates before the user explicitly clicks **Use
  Password**.
- Candidates are generated in content-script memory via the shared unbiased
  `@app-shared/passwordGenerator`, wiped with `secureClearString()` on
  close/blur/use, and only written to the page via the native input value
  setter plus `input`/`change` events (React/Vue/Angular compatible).
  Normal login forms stay classified as `'login'` to preserve existing
  autofill behavior.

### v0.12.0 Invariant Verification

Security invariants verified by
`tests/unit/security/vaultHardeningSecurity.test.ts` (zero secrets in
`security_audit_log` including rejected metadata keys, zero `keyfilePath` in
`vault.auth.json`, `secureClear()` coverage on keyfile create/unlock),
`tests/unit/i18n/localeParity.test.ts` (100% EN/ID key + placeholder
parity), and `tests/e2e/v12-autolock-keyfile-audit-log.spec.ts`.
Full quality gates green: desktop `typecheck`/`lint`/`format:check` (0
errors), unit/integration/security/performance suites (148 files, 2459
tests), Playwright E2E (76 passed, 1 skipped), and the browser-extension
`test`/Chrome-Firefox-Edge build pipeline (12 files, 251 tests). Zero new
dependencies; Native Messaging Protocol v1 unchanged; schema migrates
idempotently `v6 -> v7`.

---

## Extension Pairing, Health Engine & Card Autofill Security (v0.13.0)

Detailed design and invariants: [DESIGN-EXTENSION-PAIRING-HEALTH-ENGINE-CARD-AUTOFILL.md](DESIGN-EXTENSION-PAIRING-HEALTH-ENGINE-CARD-AUTOFILL.md).

### Threat Model: Extension Origin Spoofing & Plaintext WebSocket

- **Threat addressed:** a malicious local process or arbitrary extension
  connecting to the legacy WebSocket server, spoofing `extensionId`, or
  reading plaintext messages on the loopback socket.
- **Discovery hardening:** the HTTP discovery endpoint validates `Origin`
  against strict `chrome-extension://` / `moz-extension://` forms and
  rejects non-matching requests with `403` **before** emitting any CORS
  header; only the validated origin is echoed. Wildcard
  `Access-Control-Allow-Origin: *` is never emitted.
- **Handshake hardening:** WebSocket upgrades require a valid origin-bound
  `challengeNonce` issued by discovery, a signed challenge, and an ECDH
  P-256 key exchange. Missing/invalid state, origin mismatch, bad challenge
  or signature, expired sessions, and rejected pairings close the socket
  with code `4003` and a generic reason. Session shared keys and token
  signing keys live in a `SessionContext` and are wiped with
  `secureClear()` on close; no zero/static session key is ever allocated.
- **Interactive pairing (SAS):** first-time clients enter a pending state
  and display a deterministic 6-character Crockford Base32 SAS
  (`computeSasCode`, derived from the ECDH transcript) in
  `ExtensionPairingModal`. The user must explicitly approve before the
  client is trusted; approval/rejection is enforced on the main process.
- **Trusted Browsers store:** `{userData}/trusted-extensions.json` stores
  only public metadata (`clientId`, normalized `origin`/`extensionId`,
  label, browser, `identityPublicKey`, `keyFingerprint`, timestamps) and is
  written atomically with `0o600` on POSIX. Private keys never leave the
  extension. `extension:listTrusted` returns metadata only;
  `extension:revokeTrusted` removes the entry, invokes revoke hooks to close
  active sockets (`4003`), and records an `extension_revoked` audit event.
  Settings -> Security renders the Trusted Browsers card with a
  `ConfirmDialog`-guarded revoke action.

### Privacy-Preserving Breach Check (HIBP k-Anonymity)

- The breach audit is strictly **opt-in** (guarded by `ConfirmDialog` in
  `PasswordHealthView`) and runs only on explicit user action; no automatic
  network calls occur on unlock or item changes.
- `hibpService.ts` decrypts each password transiently in Main, computes
  SHA-1, and sends only the first 5 hex characters (`/range/<prefix>`) with
  `Add-Padding: true`; full hashes and plaintext passwords never leave the
  device. Plaintext strings are wiped with `secureClearString()` in
  `finally` before any network request is issued. All other 2.5K+ possible
  range suffixes remain indistinguishable due to padding.
- Persisted results are metadata-only, stored inside the SPDB-encrypted
  settings table under `HIBP_CACHE_KEY` (`hibp_breach_cache_v1`):
  `breachCount` and `passwordUpdatedAt` per breached item, never passwords,
  hashes, or titles (titles are looked up from the live vault when showing
  results). The cache is pruned automatically when an item's password
  changes (`passwordUpdatedAt` mismatch) or the item is deleted, survives
  lock/unlock only while the vault DB is open, and is removed by
  `health:clearCachedBreaches`. Audit `hibp_breach_check_completed` stores
  only counts (`itemCount`, `breachedCount`, `failedCount`).
- Breached indicators are persistent in `HomeView` (banner + **Review
  Breached Passwords**), `PasswordHealthView` (saved results with a
  cached-note), and `ItemDetailView` (warning + **Open Generator**).

### Browser Extension Card Autofill (Metadata-Only & Explicit On-Click)

- `LIST_CARDS` returns only metadata (label, brand, `last4`, expiry
  metadata) - full card numbers and CVV are never decrypted or transmitted
  in listings.
- `GET_CARD_DETAILS` decrypts card fields only for the explicit request
  after validating the destination URL: only `https:` URLs are accepted and
  public `http:` URLs are rejected with `INVALID_URL`. Every plaintext
  string and buffer is wiped with `secureClearString()` / `secureClear()`
  in `finally`. `extension_card_read` audit events record only normalized
  `domain` metadata, never card data.
- The extension fills card inputs and month/year `<select>` elements only
  after an explicit user click; there is **no** auto-fill on page load.
  `offerCardAutofill` (default `true`) can be disabled in popup settings,
  and form detection includes guards so login forms are never misclassified
  as payment forms.
- `LIST_CARDS` / `GET_CARD_DETAILS` are additive Native Messaging
  Protocol v1 request types (validated by the shared runtime validators and
  JSON schema; `PROTOCOL_VERSION` stays `1`). Trusted-browsers and pairing
  IPC channels are typed in `src/renderer/electron.d.ts`; no schema
  migration was required (`schema_version` stays 7) and no new dependencies
  were added.

### v0.13.0 Invariant Verification

Audit confirmed: zero `Access-Control-Allow-Origin: *`; no
`Buffer.alloc(32, 0)` used as a WebSocket session key; no sensitive
`console.log`/`console.info` in main-process extension/health services;
all plaintext decrypt paths in `extensionService.ts`, `hibpService.ts`,
`healthHandlers.ts`, and pairing sessions wipe material via
`secureClear()`/`secureClearString()` in `finally`;
`tests/unit/i18n/localeParity.test.ts` passes (100% EN/ID parity).
Verified by integration suites
`tests/integration/extensionPairingAndCardsFlow.test.ts` and
`tests/integration/hibpBreachCacheLifecycle.test.ts`, Playwright
`tests/e2e/v13-pairing-health-cards.spec.ts`, full desktop quality gates
(`typecheck`/`lint`/`format:check` 0 errors; 155 files / 2515 tests; E2E 79
passed / 1 skipped), and browser-extension tests/builds for Chrome, Firefox,
and Edge (15 files / 266 tests). Zero schema migration
(`schema_version` stays 7); zero new dependencies; Native Messaging Protocol
v1 remains additive-only (`PROTOCOL_VERSION = 1`).

---

## Command Palette, Snapshot Restore & Extension Context Menu Security (v0.14.0)

Detailed design and invariants: [DESIGN-COMMAND-PALETTE-SNAPSHOT-RESTORE-CONTEXT-MENU.md](DESIGN-COMMAND-PALETTE-SNAPSHOT-RESTORE-CONTEXT-MENU.md).

### Inline Quick-Copy (`ITEM_QUICK_COPY`)

- `ITEM_SEARCH` never returns secrets; it exposes only `hasPassword` / `hasOtp` presence flags for the quick-copy buttons.
- `ITEM_QUICK_COPY` (IPC) requires an open database and active master key, validates `itemId` (`assertValidId`) and `field` against an allow-list (`username` | `password` | `otp`), and decrypts **only the requested field** transiently.
- Copying goes through `clipboardService` (`writeToClipboard`) with the user's configured auto-clear (`getConfiguredClipboardAutoClearSeconds()`); the IPC response contains only `{ field, autoClearSeconds }` metadata — never the secret.
- Every transient buffer/string (`passwordEncrypted` copy buffer, decrypted password, OTP secret, generated code) is wiped with `secureClear()` / `secureClearString()` in `finally`, and nothing sensitive is logged.

### Read-Only Snapshot Verification & One-Click Restore

- `verifyVaultSnapshot()` is **read-only and key-free**: it validates path containment within the backup directory (`isValidBackupSnapshotPath`), file size limits, `.spmv` v1/v2 format magic/version, auth metadata shape, SQLite/SPDB header, and SHA-256 checksums for the database and every attachment. No master key is requested and nothing is decrypted. Failures record `snapshot_verify_failed`.
- `backup:restoreSnapshot` validates the snapshot path and runs `verifyVaultSnapshot()` before any mutation:
  - `new_vault` imports via `restoreBackupAsNewVault()` and records `snapshot_restored` (source `desktop`, metadata `restoreMode: 'new_vault'`) via the pre-unlock audit buffer.
  - `overwrite_active` requires an unlocked active vault and **re-authenticates the Master Password** (`verifyActiveVaultMasterPassword`), wiping the submitted password string in `finally`. A `snapshot_restored` audit event with `restoreMode: 'overwrite_active'` is recorded; then the vault is locked (`lockCurrentVault('snapshot_restored')`) and the renderer is notified.
  - Overwrite flow safety: a `pre_restore` safety snapshot is created first (restore aborts if it fails), the active DB is closed without saving, DB/auth writes use atomic temp+rename with a temporary rollback copy of the old DB/auth, and attachments are basename-sanitized with best-effort rollback of newly created files on failure.
- Renderer `SnapshotRestoreDialog` verifies on open, displays checksum/format/size/timestamp metadata, and wipes password state on close/submit/unmount. Settings snapshot deletion uses the shared `ConfirmDialog` (no native `confirm()`).

### Browser Extension Context Menu Fallback

- Both `manifest.json` (MV3) and `manifest-v2.json` (MV2) declare the `contextMenus` permission. Menus are built from metadata only (`shared/contextMenu.ts`): sensitive values (passwords, TOTP secrets, card numbers/CVV) are never placed in menu labels, item entries are capped, and IDs are parsed by `parseContextMenuId()` (cold-start safe).
- `sp-login:<itemId>` / `sp-otp:<itemId>` require an `http:`/`https:` page URL, run `checkMultiDomainMatch()` (anti-phishing) and `checkRateLimit()`, request credentials with `GET_CREDENTIALS { itemId, url, includeOtp: true }`, and send fill messages to the active tab.
- `sp-card:<itemId>` enforces an **HTTPS-only** destination URL and rate limit, requests `GET_CARD_DETAILS { itemId, pageUrl }`, and fills only after parsing valid card details.
- Every secret/plaintext sent to the content script is wiped with `secureClearString()` in `finally` in the background service; no new Native Messaging Protocol request types are introduced (`PROTOCOL_VERSION` stays `1`).
- The content script tracks the right-clicked editable target via `WeakRef` (`composedPath()[0]`, editable/disabled/readOnly checks, 30 s TTL, target values are never stored) and fills via native value setters + `input`/`change` events for `CONTEXT_FILL_VALUE`, `CONTEXT_FILL_LOGIN`, and `CONTEXT_FILL_CARD`.

### v0.14.0 Invariant Verification

Audit confirmed: zero schema migration (`schema_version` stays 7); zero new dependencies; Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION = 1`); `tests/unit/i18n/localeParity.test.ts` passes (100% EN/ID parity); all quick-copy/context-menu/restore secret paths wipe material via `secureClear()`/`secureClearString()` in `finally`; snapshot verification performs no decryption; no sensitive logging added. Verified by integration suite `tests/integration/snapshotRestoreLifecycleFlow.test.ts`, Playwright `tests/e2e/v14-command-palette-snapshot-restore.spec.ts`, unit suites (`quickFindCommands`, `itemQuickCopy`, `snapshotVerifyAndRestore`, `localeParity`), full desktop quality gates (`typecheck`/`lint`/`format:check` 0 errors; 159 files / 2539 tests; E2E 81 passed / 1 skipped), and browser-extension tests/builds for Chrome, Firefox, and Edge (17 files / 299 tests).

---

## Concealed Clipboard, Precision URL Matching & Duplicate Merge Security (v0.15.0)

Detailed design and invariants: [DESIGN-CONCEALED-CLIPBOARD-URL-MATCHING-DUPLICATE-MERGE.md](DESIGN-CONCEALED-CLIPBOARD-URL-MATCHING-DUPLICATE-MERGE.md).

### Concealed Clipboard (OS History & Cloud Sync Protection)

- **Threat addressed:** Windows Clipboard History (`Win+V`) and Cloud Clipboard Sync, macOS clipboard managers, and Linux/KDE Klipper capture clipboard content immediately on `WM_CLIPBOARDUPDATE` — before SecurePass's auto-clear timer (default 45 s) could erase it — persisting passwords, OTP codes, and recovery keys in OS history and potentially syncing them to a cloud account.
- **Mitigation:** when the app-level `concealClipboard` preference is on (default `true`, Settings → Security toggle, persisted in `{userData}/app-preferences.json` and applied live), copies of type `password` / `otp` / `other` are marked with platform concealment formats — Windows `ExcludeClipboardContentFromMonitorProcessing` / `CanIncludeInClipboardHistory` / `CanUploadClipboardDataToCloud` (DWORD `0`), macOS `org.nspasteboard.ConcealedType` / `TransientType` / `AutoGeneratedType`, Linux `x-kde-passwordManagerHint` — written best-effort via `clipboard.writeBuffer`. `url` copies are never concealed unless explicitly requested.
- **Integrity guard:** after writing markers, `writeConcealedText()` re-reads the clipboard and compares SHA-256 hashes; if the platform's `writeBuffer` sequence cleared the text format, the text is immediately rewritten (one non-sensitive warning per session). Concealment can therefore never corrupt a copy, marker errors never fail the copy, and **clipboard content is never logged** (log lines carry only the copy type enum, durations, marker format names, and error messages).

### Precision URL Matching (Multi-Part TLD / Multi-Tenant Guard, Per-Item Rules)

- **Threat addressed:** naive registrable-domain extraction treated `.co.id` itself as the registrable domain, so unrelated Indonesian sites (and unrelated tenants on multi-tenant hosts such as `*.vercel.app` / `*.github.io`) could false-match and receive autofill credentials (phishing-adjacent credential disclosure), and port/path-blind matching collided local services (`localhost:3000` vs `localhost:8080`).
- **Mitigation:** the shared zero-dependency `src/shared/urlMatching.ts` carries curated `MULTI_PART_PUBLIC_SUFFIXES` (full Indonesian ccSLD set plus regional/global suffixes) and `MULTI_TENANT_SUFFIXES`; under a multi-tenant suffix the tenant host itself is the registrable domain, so different tenants never match under `base_domain`. `localhost` and IP hosts always compare by exact host. Per-item `urlMatchMode` (`base_domain` default, `host`, `host_port`, `exact`, `never`) is stored additively in schema v8 (`items.url_match_mode`, idempotent migration) and honored identically by the desktop `extensionService` and the browser extension's anti-phishing (which now delegates eTLD+1 extraction to the shared module — no duplicated TLD lists). `never` unconditionally refuses autofill matching while keeping manual copy available.
- **Zero protocol break:** matching consumes the existing full-URL native-messaging requests; `PROTOCOL_VERSION` stays `1`, no new host requests are required, and malformed/unknown modes fall back to `base_domain` validation (`isValidUrlMatchMode`) at every write boundary (create/update/duplicate/import/sync/trash-restore).

### Side-by-Side Duplicate Login Merge (Zero-Secret Preview, Atomic Merge)

- **Zero-secret preview:** `health:previewDuplicateMerge` returns only metadata plus an 8-hex non-reversible SHA-256 `passwordFingerprint` per item (equality comparison only), never plaintext passwords, OTP secrets, notes, or hidden custom-field values; transient decryptions exist only to compute fingerprints/lengths/labels and are wiped before returning.
- **Atomicity & zero data loss:** `health:mergeDuplicates` performs every mutation in one SQLite transaction (full `ROLLBACK` on any error): differing passwords and duplicate histories are archived to `item_password_history` (hash-deduped, capped at 20) rather than discarded; TOTP secrets are re-encrypted with a fresh IV (raw ciphertext is never copied between items); tags/custom fields are unioned with hash-based dedup; differing URLs survive as `Alternate URL` custom fields so multi-URL autofill keeps working.
- **Attachment & Trash safety:** attachments are re-parented to the primary (`UPDATE attachments SET item_id`) *before* duplicates are soft-deleted into the DEK-encrypted `trash` table, so permanently emptying Trash afterwards provably cannot delete the primary's blobs (verified end-to-end by `tests/integration/duplicateMergeLifecycleFlow.test.ts`, including a FILE_PREVIEW round-trip after `TRASH_EMPTY`). Restoring a merged duplicate from Trash recreates the item (including `urlMatchMode`) without reclaiming attachments that now belong to the primary.
- **Hygiene & audit:** every transient plaintext string/buffer in `duplicateMergeService.ts` is wiped with `secureClear()` / `secureClearString()` in `finally` (cipher buffers via `decryptBlob` tracking, trash payloads included); the handler persists, refreshes the search index, prunes stale HIBP cache entries, and records only `items_merged` with metadata `{ itemId, mergedCount }`. No sensitive logging was added in `clipboardService.ts`, `urlMatching.ts`, `duplicateMergeService.ts`, or `healthHandlers.ts` (verified by audit grep: the first logs only type/duration/marker/error-message context, the other three log nothing).

### v0.15.0 Invariant Verification

Audit confirmed: schema migrates idempotently `v7 -> v8` (single additive `url_match_mode` column); zero new dependencies; Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION = 1`); `tests/unit/i18n/localeParity.test.ts` passes (100% EN/ID parity) and `tests/unit/security/vaultHardeningSecurity.test.ts` stays green; all merge-path decryptions wipe material via `secureClear()` / `secureClearString()` in `finally`; zero sensitive logging in the new/changed files above. Verified by unit suites (`clipboardService`, `appLifecycleService`, `urlMatching`, `extensionService.urlMatchMode`, `duplicateMergeService`), integration suite `tests/integration/duplicateMergeLifecycleFlow.test.ts` (atomic 3-item merge with TOTP/notes/tags/attachments, Trash-empty attachment survival, Trash restore), Playwright `tests/e2e/v15-concealed-clipboard-url-match-duplicate-merge.spec.ts`, full desktop quality gates (`typecheck`/`lint`/`format:check` 0 errors; 163 files / 2584 tests; E2E 84 passed / 1 skipped), and browser-extension tests/builds for Chrome, Firefox, and Edge (17 files / 304 tests).

---

## Local Usage Tracking, Masked Secret Notes & Cross-Vault Transfer Security (v0.16.0)

Detailed design and invariants: [DESIGN-USAGE-TRACKING-MASKED-NOTES-CROSS-VAULT-TRANSFER.md](DESIGN-USAGE-TRACKING-MASKED-NOTES-CROSS-VAULT-TRANSFER.md).

### Local Usage Tracking (Metadata Confidentiality, Privacy Gate)

- **Data minimization:** only `last_used_at` (timestamp) and `use_count` (counter) are added to `items`, inside the SPDB-encrypted vault database; no copy content, clipboard payload, field type, or application context is stored. The metadata stays protected at rest by the active vault DEK, survives lock/unlock, and is never sent over Native Messaging.
- **Privacy gate:** `trackItemUsage` (Settings -> General, default `true`) is checked synchronously in `usageTrackingService.ts`; when disabled, `recordItemUsage` buffers nothing and `flushUsage` writes nothing. The buffered flush is debounced 2s and also flushes before lock/quit, deduplicates repeats inside a 10s per-item window, and runs in one transaction with one `saveDatabase()`.
- **Reset & audit:** `item:resetUsage` clears `last_used_at`/`use_count` for all items and records the metadata-only `usage_stats_reset` event. Renderer call sites use optional chaining so older/partial preload bridges cannot crash a copy flow.
- **Dormant audit:** `detectDormantAccounts()` computes inactivity from `lastUsedAt ?? createdAt` for password/OTP items only; it adds no new secret exposure and leaves the A-F score unchanged.

### Masked Secret Block (Shoulder-Surfing, Clipboard & Search-Index Leakage)

- **Threat addressed:** Rich Text Notes may hold recovery codes, seeds, or backup phrases; plaintext notes were rendered readable at a glance, copyable by accidental selection, and indexed into search snippets.
- **XSS-safe allow-list:** `sanitizeRichText.ts` explicitly allow-lists `data-secret="true"` only on `<span>` and removes the attribute from any other element or from any other value; existing tag/attribute/URL sanitization and XSS rejection remain intact.
- **Blur-by-default & local reveal:** in read-only view mode (`secret-view-mode` + `editable={false}`) secret spans are blurred and unselectable. Clicking sets local React state only (never persisted to stored HTML, never written to the DB), shows a 1-click **Copy Secret** button, and auto re-masks after `SECRET_NOTE_CONFIG.AUTO_HIDE_MS` (15s) or on the next click. CSS edit-mode styling is scoped to `.rich-text-editor-wrapper:not(.secret-view-mode)` so read-only rendering cannot accidentally clear the blur.
- **Secure copy:** copying a secret routes through `useSecureClipboard` -> `clipboardService` (OS concealment markers + auto-clear countdown) and never uses `navigator.clipboard`; the copied text excludes the button label and records item usage.
- **Search exclusion:** `extractPlaintextFromNotes()` in `searchIndexService.ts` skips `data-secret="true"` nodes (including nested spans) before plaintext extraction, so secret text never enters the search index, snippets, or matched-field labels.

### Cross-Vault Copy / Move (Re-Encryption, Ephemeral Target Access & Atomicity)

- **Threat addressed:** the previous export-import workaround left temporary `.spm` files on disk and required manual multi-step handling; cross-vault transfer must not copy ciphertext across keys, leak target credentials, or partially apply on error.
- **Fresh re-encryption:** target data is never byte-copied from the source. `executeCrossVaultTransfer` decrypts item fields transiently under the source DEK and re-encrypts passwords, notes (including `data-secret="true"` markup), TOTP secrets, custom fields, tags and password history with fresh IVs under the target DEK; attachments are re-encrypted under the target DEK when included. Source usage metadata is not carried to the target (`lastUsedAt = null`, `useCount = 0`).
- **Ephemeral target access:** `inspectTransferTarget` validates target != active vault, applies target unlock throttling, verifies the target Master Password (and optional keyfile), unwraps the target DEK, and opens the target database in RAM via `openEphemeralDiskDatabase()`; the ephemeral DB handle is always closed and all DEK/plaintext buffers are wiped with `secureClear()` / `secureClearString()` in `finally`. Target Master Password/keyfile material is held only for the request (and React refs are wiped on close/submit/unmount) and is never logged or persisted.
- **Atomicity & source safety:** the target database is written atomically; any failure rolls back the target changes and leaves the source untouched. Mode `copy` preserves source items; mode `move` moves source originals into the DEK-encrypted Trash (recoverable until Trash purge) only after the target write succeeds. `vault:inspectTransferTarget` / `vault:transferItems` enforce `targetVaultId !== activeVaultId`, item count 1-50, unique item IDs, and id boundaries. Audit events `items_transferred_out` / `items_transferred_in` contain only `transferredCount` and `transferMode`.
- **UI:** `CrossVaultTransferModal` is a two-step flow (unlock target -> choose folder/mode/options) guarded by `ConfirmDialog`-style modal handling; secrets are not rendered in the DOM after unlock apart from the target folder metadata list.

### v0.16.0 Invariant Verification

Audit confirmed: schema migrates idempotently `v8 -> v9` (two additive `items` columns, one index, two setting defaults); zero new dependencies; Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION = 1`); `tests/unit/i18n/localeParity.test.ts` passes (100% EN/ID parity) and `tests/unit/security/vaultHardeningSecurity.test.ts` stays green; all transfer/secret/usage paths wipe transient plaintext with `secureClear()` / `secureClearString()` in `finally`; zero sensitive logging was added; secret note content is excluded from `searchIndexService` and never persisted in reveal state. Verified by unit suites (`usageTrackingService`, `passwordHealth` dormant accounts, `sanitizeRichText`, `searchIndexService`, `RichTextEditor.secret`, `crossVaultTransferService`, `localeParity`), integration suites `tests/integration/usageTrackingLifecycleFlow.test.ts` and `tests/integration/crossVaultTransferFlow.test.ts`, Playwright `tests/e2e/v16-usage-tracking-masked-notes-cross-vault.spec.ts`, full desktop quality gates (`typecheck`/`lint`/`format:check` 0 errors; 168 files / 2624 tests; E2E 87 passed / 1 skipped), and browser-extension tests/builds for Chrome, Firefox, and Edge (17 files / 304 tests).

---

## Structured Search, Revision History & WebDAV Sync Security (v0.17.0)

Detailed design and invariants: [DESIGN-REVISION-HISTORY-WEBDAV-SYNC-SEARCH-OPERATORS.md](DESIGN-REVISION-HISTORY-WEBDAV-SYNC-SEARCH-OPERATORS.md).

### Encrypted Item Revisions and Safe Restore

- `item_revisions.snapshot_encrypted` is encrypted with the active DEK using AES-256-GCM and a fresh IV for every snapshot and restore. The revision list IPC returns metadata only; detail and restore validate `revision.itemId === itemId` to prevent IDOR.
- Capture is limited to non-password tracked fields, respects `itemRevisionsEnabled`, enforces the 256 KB snapshot limit and 15-entry FIFO ring buffer, and coalesces edit bursts for 60 seconds. Password history remains in its existing dedicated store.
- Restore runs in one SQLite transaction: the current state is archived as a `restore` revision first, selected fields are re-encrypted with fresh IVs, and only then are the database, search index, and metadata-only audit event updated. Errors roll back; transient plaintext and buffers are wiped with `secureClear()` / `secureClearString()` in `finally`.
- Revision previews use the existing read-only `RichTextEditor` and strict `sanitizeRichText` allow-list. Valid secret spans retain only the fixed `notion-secret-span` class so `/secret` remains blurred by default; hidden custom fields and OTP secrets are not exposed by the preview. No `dangerouslySetInnerHTML` or `navigator.clipboard` is used in the changed revision path.

### Structured Search Operators

The parser is deterministic and quote-aware, with linear tokenization and free-text fallback for malformed/unknown operators and complete URLs. Search pre-filters use metadata only: tags, folder names/paths, attachment presence, favorite/dormant state, URL metadata, and non-secret field presence. Passwords, OTP secrets, hidden custom-field values, `/secret` notes, and revision snapshots are never indexed or targetable. Search results and snippets do not expose revision plaintext.

### Zero-Knowledge WebDAV Threat Model

- **Credential protection:** WebDAV passwords are stored per device in `{userData}/webdav-sync.json` using Electron `safeStorage`, or DEK-wrapped fallback when the OS keyring is unavailable. Plaintext credentials are never written to the vault, manifest, logs, or remote server. Temporary password strings are cleared in `finally`.
- **Transport and SSRF controls:** public hosts require HTTPS; loopback HTTP requires explicit opt-in. Embedded URL credentials, query/fragment URLs, path traversal, and cross-origin redirects are rejected. `redirect: 'manual'`, request timeouts, response-size caps, and safe host/status-only errors prevent credential or path leakage.
- **Remote integrity:** the remote layout contains only SPDB `vault.db`, `vault.auth.json`, metadata-only `sync-manifest.json`, and `.enc` attachments. Downloaded DB bytes must pass size, SPDB magic, manifest SHA-256, and active-DEK decryption checks before atomic replacement; corrupt or wrong-vault data cannot overwrite the local vault.
- **Conflict safety:** one sync mutex per vault, ETag/`If-Match` race handling, differential attachment hashes, and path-traversal guards prevent concurrent or unsafe writes. True conflicts create a `pre_conflict` snapshot and use the existing smart-merge pipeline and modal; no silent remote overwrite occurs.
- **Audit and memory hygiene:** audit events contain only safe metadata such as revision ID, sync outcome, remote host, and attachment count. Sensitive response chunks, plaintext, keys, and temporary buffers are wiped with `secureClear()` / `secureClearString()` in `finally`; no sensitive logging or direct clipboard API is introduced.

### v0.17.0 Invariant Verification

Schema migration is additive and idempotent (`v9 -> v10`), zero new dependencies were added, Native Messaging `PROTOCOL_VERSION` remains `1`, and EN/ID locale parity passes. Verification includes the v17 unit/integration suites, `tests/e2e/v17-revisions-webdav-search-operators.spec.ts`, full desktop quality gates, and browser-extension tests plus Chrome/Firefox/Edge builds.

## WebDAV Onboarding, Background Sync & Extension Custom Fields Security (v0.18.0)

Detailed design and invariants: [DESIGN-WEBDAV-ONBOARDING-BACKGROUND-SYNC-EXTENSION-CUSTOM-FIELDS.md](DESIGN-WEBDAV-ONBOARDING-BACKGROUND-SYNC-EXTENSION-CUSTOM-FIELDS.md).

### New-Device WebDAV Onboarding (`Connect from WebDAV`)

- Discovery and pull reuse the existing HTTPS-only `webdavClient` (public hosts require HTTPS; loopback HTTP requires explicit opt-in; no embedded credentials, query/fragment URLs, or cross-origin redirects; manual redirects, timeouts, and size caps).
- Pulled vault data is staged and verified (SPDB header, manifest SHA-256, `vault.auth.json` consistency, decryption check) before a local vault is registered; any failure rolls back staging so corrupt or wrong-vault data never becomes a selectable vault. Vault IDs are validated as UUID v4 and an already-linked `remoteVaultId` is rejected (`VAULT_ALREADY_LINKED`) to avoid duplicate local registration.
- The WebDAV password is held only in renderer refs while the dialog is open and is wiped on close, unmount, success, or error; it is never stored in React state. On the main side credentials use Electron `safeStorage` or the existing DEK-wrapped fallback, never plaintext on disk, and temporary password strings are cleared in `finally`.
- Pulled vaults preserve the original `remoteVaultId` and encrypted `recoveryKeySlot`; recovery material is copied opaquely and never decrypted during onboarding. No schema migration is needed (`schema_version` stays `10`).

### Periodic Background Sync & Offline Retry Queue

- Periodic ticks run only while the vault is unlocked, skip when a sync is already in flight, and are cancelled on lock or suspend; timers are never persisted as secrets. Per-vault serialization mutex, ETag/`If-Match` race handling, and conflict snapshots remain unchanged.
- Retries apply only to transient network/5xx failures with exponential backoff (15 s → 300 s, cap 5 attempts). Authentication/authorization errors (401/403), conflicts, and integrity failures are never auto-retried, preventing credential hammering and silent overwrites.
- `online` recovery hints (`webdav:notifyOnline`) only trigger a fresh attempt under the same guards; they do not bypass verification or conflict handling. Audit events record metadata only (`remoteHost`, retry attempt, outcome), never credentials, paths with secrets, or vault content.

### Extension Custom Fields Parity (Additive Protocol v1)

- Native Messaging Protocol stays `PROTOCOL_VERSION = 1`; `GET_ITEM_CUSTOM_FIELDS` and `COPY_TO_CLIPBOARD` (`field: 'custom_field'` + `customFieldId`) are additive. The JSON schema validates the new messages and field constraints.
- `GET_ITEM_CUSTOM_FIELDS` returns metadata only (`id`, `label`, `type`, `isHidden`) — no `value`/`valueEncrypted` — and enforces item ownership (anti-IDOR) on both the list and copy paths. `CUSTOM_FIELD_NOT_FOUND` avoids leaking whether another item's field exists.
- Copying decrypts only the requested field transiently in the main process, routes through the concealed clipboard service, records metadata-only usage/audit (label/value never logged), and wipes plaintext/decrypted buffers with `secureClear()` / `secureClearString()` in `finally`.
- The extension popup sanitizes all dynamic labels/types via `escapeHtml`, lazy-loads custom field metadata on demand, and sends only the item/field identifiers for copy; hidden fields respect the existing concealed-value UX.

### v0.18.0 Invariant Verification

Zero database schema migration (`schema_version` remains `10`), zero new npm dependencies in root or `browser-extension`, Native Messaging `PROTOCOL_VERSION` remains `1`, zero sensitive logging in new/changed paths, and `secureClear()` / `secureClearString()` are present in `finally` paths for WebDAV, onboarding, conflict/merge, and extension secret handling. EN/ID i18n parity passes (`localeParity.test.ts`). Verification includes the new v18 unit suites (`extensionService.customFields`, `webdavOnboarding`, `webdavPeriodicAndRetry`), `browser-extension/tests/custom-fields-popup.test.ts`, integration suites (`webdavOnboardingFlow`, `webdavOfflineRetryFlow`), Playwright `v18-webdav-onboarding-retry-extension-fields.spec.ts`, the full desktop quality gates, and browser-extension tests/builds for Chrome, Firefox, and Edge.

---

## Responsible Disclosure

If you discover a security vulnerability in SecurePass Manager, please report it privately. **Do not open a public GitHub issue.**

**Contact**: Send an encrypted email to `security@securepass.example.com` with:

1. A detailed description of the vulnerability
2. Steps to reproduce
3. Affected version(s)
4. Any suggested fixes

**PGP Key**: Not yet published. Will be available before v1.0.

### Response Timeline

- **Acknowledgment**: Within 48 hours
- **Initial assessment**: Within 5 business days
- **Fix timeline**: Depends on severity; critical fixes prioritized within 7 days
- **Public disclosure**: Coordinated with reporter after fix is released

### Scope

| In Scope | Out of Scope |
|----------|-------------|
| Encryption implementation | OS-level vulnerabilities |
| IPC security boundary | Social engineering |
| CSP configuration | Physical attacks |
| Dependency vulnerabilities (known CVEs) | DoS via 100K items |
| Key management lifecycle | Issues in upstream Electron |

---

## Audit History

| Date | Version | Auditor | Findings |
|------|---------|---------|----------|
| 2026-06-14 | 0.1.0 | Automated + manual review | No critical/high findings. 4 medium recommendations addressed: sandbox enabled, base-uri CSP added, old key zeroing, connect-src note. |
| 2026-12-17 | 0.4.0 | Automated + manual review | Final v0.4.0 security-invariant audit passed: zero sensitive logging, zero `dangerouslySetInnerHTML`, zero `temp/` leftovers (purge on startup/lock/quit), zero modulo bias, all `ObjectURL`s revoked. |
| 2026-12-24 | 0.18.0 | Automated + manual review | Final v0.18.0 security-invariant audit passed: zero new dependencies, `schema_version` remains 10, `PROTOCOL_VERSION` remains 1, zero added sensitive logging, `secureClear`/`secureClearString` verified in `finally` paths for WebDAV onboarding/background retry and extension custom-field copy. |

---

## Security Checklist

- [x] No sensitive data logged to console or files
- [x] Keys cleared from memory on lock (`masterKey = null`, `salt = null`)
- [x] All sensitive buffers wiped via `secureClear` (triple-pass: zeros → random → zeros)
- [x] Standard `// SECURITY: Wipe sensitive material before leaving scope` comments used on every code path
- [x] Old key zeroed on password change (`oldKey.fill(0)
- [x] All SQL queries parameterized (no string concatenation)
- [x] XSS: no `dangerouslySetInnerHTML`, ProseMirror JSON storage
- [x] Preload: only `contextBridge` + `ipcRenderer.invoke`
- [x] CSP: `script-src 'self'`, no `unsafe-inline`, no `unsafe-eval`
- [x] `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- [x] Auth metadata: salt + SHA-256 hash only (no raw key)
- [x] Constant-time hash comparison via `timingSafeEqual`
- [x] Source maps excluded from production builds (Vite conditional + electron-builder negation + postbuild strip script)
- [x] Attachment preview decrypts in RAM only; `temp/` purged (overwrite + unlink) on startup, lock, and quit
- [x] All `ObjectURL`s revoked on modal close, unmount, and vault lock
- [x] `app-preferences.json` stores only three non-sensitive booleans
- [x] Extension `SEARCH_ITEMS` is metadata-only; `UPDATE_ITEM` archives password history and wipes buffers
- [x] Passwords/passphrases generated with unbiased CSPRNG rejection sampling (desktop + extension)
