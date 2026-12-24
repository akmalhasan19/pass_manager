# Changelog

All notable changes to SecurePass Manager will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added

#### WebDAV Onboarding, Background Sync & Extension Custom Fields (v0.18.0)

- **New-Device Onboarding — "Connect / Pull Vault from WebDAV" (Lock Screen)**:
  - New `LinkWebDavVaultDialog` on `LockScreenPage` lets a fresh device discover remote vaults (UUID v4 validation, metadata-only summaries), pull the selected vault into staging, verify SPDB magic/format, manifest SHA-256, `vault.auth.json` consistency and decryption, then register a local vault without creating a dummy vault. The original `remoteVaultId` and encrypted `recoveryKeySlot` are preserved, already-linked vaults are rejected (`VAULT_ALREADY_LINKED`), and staging is rolled back on any verification failure.
  - New WebDAV discovery/connect IPC handlers and preload bindings (`window.electron.webdav.*`). The WebDAV password lives only in renderer refs and is wiped on close/unmount/success; main-process credentials use Electron `safeStorage` or the existing DEK-wrapped fallback (never plaintext on disk), with `secureClear()` / `secureClearString()` in `finally` paths.
- **Periodic Background WebDAV Sync & Offline Retry Queue**:
  - Persisted WebDAV profile gains optional `periodicSyncIntervalMinutes` (0 disables; options 5/15/30/60) and dirty-state fields `pendingUpload`, `consecutiveRetryFailures`, and `nextRetryAt`. The scheduler starts when settings are saved/unlocked, skips ticks while a sync is in flight, and stops on lock or suspend.
  - Save-triggered sync debounce marks `pendingUpload`; transient network/5xx failures transition to `pending_retry` with exponential backoff 15 s → 300 s (capped at 5 attempts), while 401/403, conflicts, and integrity failures are not retried. `webdav:notifyOnline` plus the renderer `online` listener attempt immediate recovery. Settings → Data and the Sidebar surface `Pending sync` status/retry details; retry/resume/completion events are audited with metadata only (`remoteHost`, retry attempt, outcome).
- **Browser Extension Custom Fields Parity (Additive Protocol v1)**:
  - Native Messaging Protocol v1 (`PROTOCOL_VERSION = 1`) adds `GET_ITEM_CUSTOM_FIELDS` (metadata only: `id`, `label`, `type`, `isHidden`), `ITEM_CUSTOM_FIELDS_RESPONSE`, `CUSTOM_FIELD_NOT_FOUND`, optional `customFieldCount` on search/credential metadata, and `COPY_TO_CLIPBOARD` support for `field: 'custom_field'` with `customFieldId`; `native-messaging-v1.schema.json` is updated additively.
  - `extensionService.ts` enforces item ownership (anti-IDOR), returns no `value`/`valueEncrypted` in list responses, decrypts only the requested value transiently, copies via the concealed clipboard service, records metadata-only usage/audit (no label/value), and wipes plaintext/buffers in `finally`. The extension popup shows a custom-fields badge, sanitizes dynamic text with `escapeHtml`, lazy-loads field metadata, and sends copy requests for chosen fields.
- **Tests, Security Audit & Release Quality Gate**:
  - Added unit suites `tests/unit/services/extensionService.customFields.test.ts` (10 tests), `webdavOnboarding.test.ts` (16), `webdavPeriodicAndRetry.test.ts` (14), and `browser-extension/tests/custom-fields-popup.test.ts` (5); integration suites `webdavOnboardingFlow.test.ts` (real loopback WebDAV server: Device A push → wipe → Device B discover/connect with `recoveryKeySlot` intact → unlock and push → Device C reads both items) and `webdavOfflineRetryFlow.test.ts` (503 outage → `pending_retry` → recovery/auto-push); Playwright `v18-webdav-onboarding-retry-extension-fields.spec.ts` (Settings periodic interval + `pending_retry`/recovery, and Device B lock-screen Connect from WebDAV unlock).
  - Final audit verified zero new npm dependencies (root and extension), `schema_version` remains `10`, `PROTOCOL_VERSION` remains `1`, zero added sensitive logging, `secureClear`/`secureClearString` in `finally` paths, and 100% EN/ID i18n parity (`localeParity.test.ts`). Full desktop quality gate passed (typecheck/lint/format:check 0 errors, 182 files / 2760 unit+integration tests, production build, full Playwright E2E suite 91 passed / 1 skipped) and browser-extension tests/builds passed for Chrome, Firefox, and Edge (18 files / 309 tests). Design document marked `Implemented`.

#### Structured Search Operators, Item Revision History & Zero-Knowledge WebDAV Sync (v0.17.0)

- **Structured Search Operators in Global Quick Find & Quick Picker**:
  - New pure TypeScript `searchQueryParser.ts` supports `tag:`, `in:`, `has:`, `is:`, and `url:` with negation, quoted values, safe free-text fallback, and linear quote-aware tokenization.
  - `searchIndexService.ts` adds folder path/name and attachment metadata, pre-filters operator queries, supports operator-only ranking, and keeps passwords, OTP secrets, hidden fields, `/secret` notes, and revision snapshots out of the index. Quick Find adds operator hints/autocomplete and removable filter pills while preserving command-only `>` mode.
- **Item-Level Encrypted Revision History (schema v10)**:
  - Additive idempotent `v9 -> v10` migration adds `item_revisions`, its item index, and `itemRevisionsEnabled`; `ItemRevisionRepository` provides parameterized CRUD, coalescing, FIFO pruning, and cascade cleanup.
  - `itemRevisionService.ts` captures pre-edit Notes (`/secret`), custom fields, OTP, and metadata with fresh-IV AES-256-GCM, 60-second coalescing, a 256 KB limit, and a 15-revision ring buffer. Metadata-only lists, anti-IDOR detail access, atomic undoable restore, search-index refresh, and audit events are included.
  - New `ItemRevisionHistoryDrawer` and Item Detail integration provide safe previews, partial/full restore, clear-history confirmation, and a Settings toggle. Revision previews reuse read-only `RichTextEditor`; secret spans retain their fixed blur class without `dangerouslySetInnerHTML`.
- **Built-in Zero-Knowledge WebDAV Sync**:
  - New zero-dependency `webdavClient.ts` and `webdavSyncService.ts` sync encrypted SPDB, auth metadata, manifest, and differential `.enc` attachments to a user-configured server. Profiles use `safeStorage` or DEK-wrapped fallback in an atomic `0o600` per-device file.
  - HTTPS enforcement with explicit loopback HTTP opt-in, manual redirects, timeout/size guards, safe logging, per-vault mutex, ETag/`If-Match`, SPDB/SHA-256/decryption verification, and path-traversal protection are implemented.
  - First push, fast-forward push/pull, conflict snapshots, smart merge through the existing `SyncMergeConflictModal`, and conflict resolution are wired through new `webdav:*` IPC, Settings/Data controls, Sidebar status, and lifecycle hooks.
- **Invariants & verification**: zero new dependencies; Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION = 1`); deterministic `secureClear()` / `secureClearString()` in sensitive `finally` paths; 100% EN/ID i18n parity. Verified by v17 unit/integration suites, Playwright `v17-revisions-webdav-search-operators.spec.ts`, full desktop quality gates, and browser-extension tests/builds for Chrome, Firefox, and Edge. Design document marked `Implemented`.

#### Local Usage Tracking, Masked Secret Notes & Cross-Vault Transfer (v0.16.0)

- **Local Usage Tracking (`last_used_at`, `use_count`) for Smart Recents, Quick Picker Ranking & Dormant Account Audit**:
  - Additive idempotent schema migration `v8 -> v9`: `items.last_used_at INTEGER`, `items.use_count INTEGER NOT NULL DEFAULT 0`, index `idx_items_last_used(last_used_at DESC)`, and setting defaults `trackItemUsage` (`true`) and `dormantAccountDays` (`365`, range 90-1825). Usage metadata lives only inside the encrypted vault database and survives lock/unlock.
  - New `usageTrackingService.ts` buffers usage events in RAM and flushes them in one SQLite transaction with a single `saveDatabase()` after a 2s debounce (also flushed before lock/quit), deduplicates repeats per item within a 10s window so one login counts once, honors the `trackItemUsage` privacy toggle, and supports a full reset. New IPC channels `item:recordUsage` and `item:resetUsage` (preload `window.electron.items.recordUsage` / `resetUsage`).
  - Usage is recorded from `ItemDetailView` copies (username/password/OTP/custom field/secret note), `HomeView` quick copy, `OtpWidget`, `CustomFieldsSection`, extension credential/card reads and Quick Copy; Home "Recently Updated", Quick Picker and Quick Find rank by actual use. `detectDormantAccounts()` in `passwordHealth.ts` flags login items inactive for at least `dormantAccountDays` (using `lastUsedAt ?? createdAt`), excludes password-less secure notes, and leaves the A-F score formula unchanged; `PasswordHealthView` renders the Dormant Accounts section.
  - `SettingsView` General gains a **Local usage tracking** panel with the tracking toggle, dormant threshold selector (`dormant-account-days`), and **Reset Usage History** guarded by `ConfirmDialog`; reset clears `last_used_at`/`use_count` and records the metadata-only `usage_stats_reset` audit event. All new labels ship with EN/ID parity.
- **Masked Secret Block (`/secret`) in Rich Text Notes + Search-Index Exclusion**:
  - New TipTap `SecretMark` (`SecretMark.ts`) rendering `<span data-secret="true" class="notion-secret-span">`, toggleable via toolbar, bubble menu, `/secret` slash command, and `Mod-Shift-S` inside the editor. `sanitizeRichText.ts` strictly allow-lists `data-secret="true"` on `<span>` only and strips it from any other element/attribute combination while still rejecting XSS.
  - In read-only view mode (`secret-view-mode`) secret spans are blurred and unselectable; clicking reveals the text locally and shows a 1-click **Copy Secret** button routed through `useSecureClipboard` -> `clipboardService` (concealment markers + auto-clear, never `navigator.clipboard`), which records item usage. Secrets auto re-mask after 15s or on the next click, and reveal state is never persisted. Edit mode shows a dashed amber outline so authors can see what they are masking. `searchIndexService.ts` deterministically skips all secret nodes (including nested spans) when extracting plaintext from notes, so secret text never enters the search index or match snippets.
- **Cross-Vault Item Copy / Move (Direct, No Temporary Export File)**:
  - New IPC channels `vault:inspectTransferTarget` and `vault:transferItems` backed by `crossVaultTransferService.ts` (`inspectTransferTarget`, `executeCrossVaultTransfer`). The target vault is opened ephemerally in RAM via `openEphemeralDiskDatabase()` with the target DEK unwrapped from the target Master Password (with target keyfile support and unlock throttling); items are re-encrypted with fresh IVs under the target DEK including TOTP secrets, custom fields, tags, password history, and optionally attachments, and written atomically with rollback on error. Usage metadata (`lastUsedAt`/`useCount`) is reset in the target vault and preserved in the source on copy.
  - Mode `copy` keeps source items; mode `move` moves source originals to the DEK-encrypted Trash. The target folder can be chosen from the inspected folder list or defaults to `Transferred Items` (created/reused). Audit events `items_transferred_out` (source) and `items_transferred_in` (target) store metadata only (`transferredCount`, `transferMode`).
  - New `CrossVaultTransferModal` (two-step: choose target vault + unlock -> folder/mode/options) opens from the **Copy / Move to Vault...** action in `ItemDetailView` and the bulk action bar. All transient plaintext/buffers are wiped with `secureClear()` / `secureClearString()` in `finally`, and no secrets are logged. EN/ID keys (`vault.transfer.*`) added symmetrically.
- **Invariants & verification**: schema migrates idempotently `v8 -> v9` (two additive columns + one index + two setting defaults); zero new dependencies; Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION = 1`); 100% EN/ID i18n parity (`localeParity.test.ts` green); deterministic `secureClear()` / `secureClearString()` in `finally`; zero sensitive logging in new/changed paths. Verified by unit suites (`usageTrackingService`, `passwordHealth` dormant accounts, `sanitizeRichText`, `searchIndexService`, `RichTextEditor.secret`, `crossVaultTransferService`, `localeParity`), integration suites `usageTrackingLifecycleFlow.test.ts` and `crossVaultTransferFlow.test.ts`, Playwright `tests/e2e/v16-usage-tracking-masked-notes-cross-vault.spec.ts`, full desktop quality gate (`typecheck`/`lint`/`format:check` 0 errors; 168 files / 2624 tests; E2E 87 passed / 1 skipped), and browser-extension tests/builds for Chrome, Firefox, and Edge (17 files / 304 tests). Design document marked `Implemented`.

#### Concealed Clipboard, Precision URL Matching & Side-by-Side Duplicate Login Merge (v0.15.0)

- **Concealed Clipboard — OS Clipboard History & Cloud Sync Protection**:
  - New app-level `concealClipboard` preference (default `true`, backward-compatible parsing for legacy `app-preferences.json`) with a live Settings → Security toggle (**Exclude Copied Secrets from OS Clipboard History**, `settings.security.concealClipboard.*`, EN/ID); toggling applies to the next copy without restart.
  - `clipboardService.writeConcealedText()` writes platform concealment markers best-effort (Windows `ExcludeClipboardContentFromMonitorProcessing` / `CanIncludeInClipboardHistory` / `CanUploadClipboardDataToCloud`, macOS `org.nspasteboard.ConcealedType` / `TransientType` / `AutoGeneratedType`, Linux `x-kde-passwordManagerHint`) for `password` / `otp` / `other` copies, behind a testable `ClipboardWriterAdapter`. A read-back SHA-256 hash guard rewrites the text if a platform `writeBuffer` sequence cleared it, so copies are never corrupted; errors never fail a copy and clipboard content is never logged.
- **Precision URL Matching — Multi-Part TLD / PSL Subset + Per-Item Match Mode**:
  - New shared `src/shared/urlMatching.ts` (single source of truth for desktop + browser extension via `@app-shared/urlMatching`): curated `MULTI_PART_PUBLIC_SUFFIXES` (full Indonesian ccSLD set — `co.id`, `ac.id`, `go.id`, `or.id`, `web.id`, `my.id`, `sch.id`, `net.id`, `biz.id`, `mil.id`, `desa.id`, `ponpes.id` — plus regional/global) and `MULTI_TENANT_SUFFIXES` (`github.io`, `vercel.app`, `netlify.app`, `pages.dev`, `web.app`, `firebaseapp.com`, `herokuapp.com`, `azurewebsites.net`, …) with eTLD+1 extraction (`a.co.id` vs `b.co.id` and different cloud tenants can no longer false-match).
  - `matchesUrlWithMode()` implements five per-item rules — `base_domain` (default), `host`, `host_port`, `exact`, `never` — persisted in the additive, idempotent schema migration `v7 -> v8` (`items.url_match_mode`) and propagated through `ItemRepository`, item create/update/duplicate, Trash restore, `.spm` v2 export/import, and vault sync merge. `extensionService` matching (including `url` custom fields) and extension anti-phishing now share this module; `ItemDetailView` gains a compact URL Match Mode dropdown (`item.urlMatchMode.*`, EN/ID). Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION` stays `1`).
- **Side-by-Side Duplicate Login Merge (Password Health Dashboard)**:
  - New `health:previewDuplicateMerge` / `health:mergeDuplicates` IPC (`window.electron.health.previewDuplicateMerge` / `mergeDuplicates`) backed by `duplicateMergeService.ts`: the preview is zero-secret (metadata + 8-hex SHA-256 password fingerprints, notes lengths, field labels only); the merge runs in one SQLite transaction with full rollback on error.
  - Zero data loss by construction: differing passwords and duplicate histories are archived to `item_password_history` (hash-deduped, capped at 20), TOTP is re-encrypted with a fresh IV, notes merge per `keep_primary` / `append_others`, tags and custom fields are unioned (dedup by label + type + value hash, differing URLs kept as `Alternate URL` fields), attachments are re-parented to the primary before duplicates are soft-deleted (DEK-encrypted) into Trash — so emptying Trash can never delete the primary's files — and favorite status is preserved on request. All transient plaintext is wiped with `secureClear()` / `secureClearString()` in `finally`; success records a metadata-only `items_merged` audit event (`itemId`, `mergedCount`), refreshes the search index, and prunes stale HIBP cache entries.
  - `PasswordHealthView` duplicate groups gain a **Merge** button opening the new `DuplicateMergeModal` (side-by-side comparison cards, keep-as-primary radios, differing-password selector, merge options, Trash notice, EN/ID `health.duplicateMerge.*` keys); after merging, the health report and item/folder/trash state reload.
- **Invariants & verification**: schema migrates `v7 -> v8` (single additive column), zero new dependencies, Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION = 1`), 100% EN/ID i18n parity, deterministic `secureClear()` / `secureClearString()` in `finally`, zero sensitive logging in the new/changed files. Verified by unit suites (`clipboardService`, `appLifecycleService`, `urlMatching`, `extensionService.urlMatchMode`, `duplicateMergeService`, `localeParity`, `vaultHardeningSecurity`), integration suite `duplicateMergeLifecycleFlow` (atomic 3-item merge with TOTP/notes/tags/attachments → Trash-empty attachment survival & preview → Trash restore), Playwright `v15-concealed-clipboard-url-match-duplicate-merge.spec.ts`, full desktop quality gate (`typecheck`/`lint`/`format:check` 0 errors; 163 files / 2584 tests; E2E 84 passed / 1 skipped), and browser-extension tests/builds for Chrome, Firefox, and Edge (17 files / 304 tests). Design document marked `Implemented`.

#### Command Palette, Inline Quick-Copy, One-Click Snapshot Restore & Extension Context Menu (v0.14.0)

- **Full Command Palette & Inline Quick-Copy (`Cmd/Ctrl+K`)**:
  - `QuickFind.tsx` and `quickFindCommands.ts` add a command-only `>` mode that filters localized command titles and EN/ID aliases across navigation (`nav.*`), actions (lock vault, password generator, create backup, toggle theme), item templates, and dynamic vault switching. Empty queries show popular commands; Enter selection calls `preventDefault()` so newly mounted modals never receive an accidental click.
  - `ITEM_SEARCH` now returns `hasPassword` / `hasOtp` flags (no secrets). The new `ITEM_QUICK_COPY` IPC handler decrypts only the requested field (username, password, or generated TOTP) transiently in Main under the active DEK, copies it through `clipboardService` with the configured auto-clear, returns metadata only (`{ field, autoClearSeconds }`), and wipes plaintext/buffers with `secureClearString()` / `secureClear()` in `finally`. Quick Find exposes inline quick-copy buttons plus Ctrl+U / Ctrl+T / Ctrl+C shortcuts and closes after copying.
  - `useTranslation` now memoizes `t` per locale translation map, preventing effect-callback loops in consumers that list `t` in dependency arrays (including `SnapshotRestoreDialog` verification).
- **One-Click Auto-Backup Snapshot Restore & Integrity Verification**:
  - New `verifyVaultSnapshot()` performs read-only `.spmv` v1/v2 validation (path containment, size cap, magic/format version, auth metadata, SQLite/SPDB header, SHA-256 database and attachment checksums) without requesting keys or decrypting data. New IPC channels `backup:verifySnapshot`, `backup:revealSnapshot`, and `backup:restoreSnapshot` back the Settings UI.
  - `restoreSnapshot` supports `new_vault` (via `restoreBackupAsNewVault` with pre-unlock audit) and `overwrite_active` (re-authenticates the Master Password through `verifyActiveVaultMasterPassword`, creates a `pre_restore` safety snapshot, closes the DB without saving, atomically writes DB/auth/attachments with temp rollback, records `snapshot_restored`, and locks the vault). Failed verification records `snapshot_verify_failed`.
  - New `SnapshotRestoreDialog` verifies on open and shows checksum/format/size/attachments/exported timestamp, offers restore-as-new-vault or overwrite-with-password, and wipes password state on close/submit/unmount. Settings → Data lists snapshots with Open Folder, Restore, and Delete; deletion uses the shared `ConfirmDialog` instead of native `confirm()`.
- **Browser Extension Right-Click Context Menu Fallback**:
  - `browser-extension/manifest.json` and `manifest-v2.json` include the `"contextMenus"` permission. `shared/contextMenu.ts` builds metadata-only menus (sensitive labels never included, max 8 item entries, HTTPS-only credit-card guard, `parseContextMenuId`), and `background/index.ts` handles `sp-unlock`, `sp-gen-pw`, `sp-login:<itemId>`, `sp-otp:<itemId>`, and `sp-card:<itemId>` with rate limits, anti-phishing multi-domain checks, ECDH transport, and `secureClearString()` wipes in `finally`.
  - `content/index.ts` tracks the right-clicked editable target via `WeakRef` (`composedPath()[0]`, editable/disabled/readOnly checks, 30 s TTL, values never stored) and handles internal runtime messages `CONTEXT_FILL_VALUE`, `CONTEXT_FILL_LOGIN`, and `CONTEXT_FILL_CARD` with native value setters plus `input`/`change` events. No new Native Messaging Protocol message types are introduced (`PROTOCOL_VERSION` stays `1`).
- **Invariants & verification**: zero schema migration (`schema_version` stays `7`), zero new dependencies, Native Messaging Protocol v1 unchanged (`PROTOCOL_VERSION = 1`), 100% EN/ID i18n parity (`localeParity.test.ts` green), deterministic `secureClear()` / `secureClearString()` in `finally`, zero sensitive logging. Verified by `tests/integration/snapshotRestoreLifecycleFlow.test.ts`, `tests/e2e/v14-command-palette-snapshot-restore.spec.ts`, unit suites (`quickFindCommands`, `itemQuickCopy`, `snapshotVerifyAndRestore`, `localeParity`), the full desktop quality gate (`typecheck`/`lint`/`format:check` 0 errors; 159 files / 2539 tests; E2E 81 passed / 1 skipped), and browser-extension tests/builds for Chrome, Firefox, and Edge (17 files / 299 tests). Design document marked `Implemented`.

#### Interactive Extension Pairing, Hardened WebSocket Transport, Offline Strength Engine, Persistent HIBP Status & Credit Card Autofill (v0.13.0)

- **Interactive Browser Extension Pairing & WebSocket Security Hardening**:
  - Discovery HTTP endpoint now enforces a strict `chrome-extension://` / `moz-extension://` `Origin` allow-list before emitting any CORS header (no wildcard `Access-Control-Allow-Origin: *` is ever emitted) and issues short-lived challenge nonces bound to that origin. The WebSocket upgrade requires a valid handshake, matching Origin, signed challenge, and ECDH P-256 key exchange; every failure closes with WebSocket close code `4003` and a non-sensitive reason.
  - New `extensionTrustService.ts` manages `{userData}/trusted-extensions.json` (metadata + public key only, never private keys; atomic write, POSIX `0o600`). Pending pairings display a deterministic 6-character Crockford Base32 SAS (`computeSasCode`) that the user approves or rejects in `ExtensionPairingModal`; approval persists the trusted client, touches `lastSeenAt`, rejects further unapproved connections, and records metadata-only `extension_paired` / `extension_rejected` / `extension_revoked` audit events.
  - `SettingsView` gains the **Trusted Browsers** card in Settings -> Security (label, browser badge, key fingerprint, last-seen time, Refresh) with revoke guarded by `ConfirmDialog`; revoking removes the client from `trusted-extensions.json`, closes active sockets (code `4003`) and logs `extension_revoked`. The stable `t` import avoids effect-callback loops while loading the list.
  - Native Messaging Protocol v1 remains additive-only (`PROTOCOL_VERSION = 1`); existing credential/search/update/focus flows are unchanged.
- **Upgraded Offline Password Strength Engine**:
  - `src/main/crypto/passwordHealth.ts` replaces the static 10-word blacklist with a local pattern/entropy analyzer (zero new dependencies): new human-readable weak-password reason codes `too_short_8`, `too_short_12`, `low_variety`, `common_password`, `l33t_common_pattern`, `keyboard_walk`, `sequence_or_repeat`, `contains_username_or_domain`, and `low_entropy`.
  - `PasswordHealthView` renders the new reason messages (EN/ID parity) per weak item.
- **Opt-in HIBP Breach Check with Persistent Metadata-Only Status**:
  - `hibpService.ts` performs a k-anonymity SHA-1 prefix check against `api.pwnedpasswords.com/range/<5-hex>` with `Add-Padding: true`, never sends full hashes or passwords, and aborts cleanly on network failure. Plaintext passwords are decrypted transiently in Main and wiped with `secureClearString()` in `finally`.
  - `healthHandlers.ts` (`health:checkBreaches`, `health:getCachedBreaches`, `health:clearCachedBreaches`) persists a metadata-only cache in the SPDB-encrypted settings table under `hibp_breach_cache_v1` (`breachCount`, `passwordUpdatedAt` only), prunes entries automatically when an item's password changes, and records `hibp_breach_check_completed` with counts only. The cache survives lock/unlock; progress is pushed via `health:breachProgress`.
  - `HomeView` shows a persistent breached-password banner with **Review Breached Passwords**; `ItemDetailView` shows a breach warning with **Open Generator**; `PasswordHealthView` shows saved results with **Clear Results** and a cached-note.
- **Credit Card Autofill in Browser Extension**:
  - `extensionService.ts` exposes metadata-only `LIST_CARDS` (brand, `last4`, label, expiry metadata - never full number/CVV) and `GET_CARD_DETAILS` gated to `https:` URLs (public `http:` rejected with `INVALID_URL`), decrypting card fields only for the explicit request and wiping every plaintext/buffer with `secureClear()` / `secureClearString()` in `finally`. Each read records `extension_card_read` with normalized `domain` metadata only.
  - `browser-extension` adds payment-form detection (`card-detector.ts`), explicit on-click card filling for inputs and month/year `<select>`s (`card-autofill.ts`), the `offerCardAutofill` preference (default `true`) with Settings toggle, and anti-regression guards so login forms are never treated as card forms. Cards are never auto-filled on page load.
- **Invariants & verification**: zero schema migration (`schema_version` stays 7), zero new dependencies, Native Messaging Protocol v1 additive-only (`PROTOCOL_VERSION = 1`), 100% EN/ID i18n parity (`localeParity.test.ts` green), deterministic `secureClear()` / `secureClearString()` in `finally`, zero sensitive logging. Verified by new integration suites `extensionPairingAndCardsFlow.test.ts` and `hibpBreachCacheLifecycle.test.ts`, the new Playwright suite `v13-pairing-health-cards.spec.ts`, full desktop quality gate (`typecheck`/`lint`/`format:check` 0 errors; 155 test files / 2515 tests; E2E 79 passed / 1 skipped), and browser-extension `test` + Chrome/Firefox/Edge builds (15 files / 266 tests). Design document marked `Implemented`.

#### OS-Aware Auto-Lock Watchdog, Optional Keyfile 2FA, Encrypted Audit Log & Inline Generator (v0.12.0)

- **Main-Process OS-Aware Auto-Lock Watchdog (`autoLockService.ts`)**:
  - `powerMonitor.getSystemIdleTime()` combined with explicit activity timestamps (`Math.min(osIdleMs, sinceExplicitActivityMs)`) moves idle-lock authority to the Main Process, eliminating renderer background-throttling gaps when the window is minimized to tray. Adaptive polling (5 s normal, 1 s during the 30 s warning window) pushes `auth:autoLockStatus` to the renderer and calls `lockCurrentVault('auto_lock_idle')` directly.
  - OS `lock-screen` and `suspend` events now call `lockCurrentVault('os_lock_screen' | 'os_suspend')` directly in Main before notifying the renderer. Quick Picker and Browser Extension requests (`recordVaultActivity`) plus a 10 s-throttled renderer heartbeat keep the vault open during active external use.
  - `useAutoLock.ts` is now a thin subscriber (status push + throttled heartbeat + `auth:extendAutoLock`); local `setTimeout` lock authority and `visibilitychange` lock triggers were removed. `settingsHandlers.ts` reconfigures the watchdog live when `auto_lock_time` changes.
- **Optional Keyfile Support (2-Factor Encryption at Rest for Portable Vaults)**:
  - New `src/main/crypto/keyfile.ts` (`readAndDigestKeyfile`, `generateKeyfile` 64-byte CSPRNG `.spkey`, strict 1 B – 10 MB regular-file validation, double-hashed 8-hex fingerprint) and `combineKekWithKeyfile()` HKDF-SHA256 in `envelopeCrypto.ts`. Keyfile bytes are read only in Main and wiped with `secureClear()` in `finally`.
  - Additive optional fields `keyfileRequired` + `keyfileFingerprint` on `WrappedKeySlot`; the keyfile path is never written to `auth.json`. Enable/rotate/remove re-wraps the DEK via `masterKeySlot` without re-encrypting the database; `recoveryKeySlot` stays independent of the keyfile.
  - New IPC channels `auth:getKeyfileStatus`, `auth:selectKeyfileDialog`, `auth:generateKeyfileDialog`, `auth:setKeyfile`, `auth:removeKeyfile`; optional `keyfilePath` added to `auth:init`, `auth:unlock`, `vault:create`, and `vault:select`. UI in `LockScreenPage`, `CreateVaultDialog`, `SettingsView` (Keyfile Protection card), and `authStore`, with symmetric `keyfile.*` EN/ID keys.
- **Vault Security & Activity Audit Log (Encrypted, Metadata-Only, Schema v7)**:
  - Idempotent schema migration `v6 -> v7` adds `security_audit_log` + `idx_security_audit_log_created` / `idx_security_audit_log_type` inside the SPDB-encrypted database. New `AuditLogRepository` (parameterized SQL, 500-entry ring-buffer pruning) and `auditLogService` (strict metadata key whitelist, string/length limits, RAM-only pre-unlock buffer max 50 per vault flushed transactionally with `vault_unlocked`, best-effort writes).
  - New IPC `audit:getEvents` / `audit:clear` (`auditHandlers.ts`) and audit hooks across auth, export, OTP bulk, vault lifecycle, sync conflict, and extension credential handlers. Settings → Security gains the **Security Activity Log** card (severity/source badges, All/Critical/Warning/Extension filters, search, Load More, Clear Log behind `ConfirmDialog`) with symmetric `settings.security.auditLog.*` EN/ID keys.
- **Inline Password Generator in Browser Extension**:
  - `form-detector.ts` adds `signup` and `password-change` modes plus `currentPasswordField` / `confirmPasswordField` with anti-false-positive guards. New `offerInlinePasswordGenerator` preference (default `true`) and Settings toggle.
  - Isolated Shadow DOM overlay (`#securepass-generator-overlay`) appears on focus of empty new-password fields, offers Password/Passphrase toggle, Regenerate, Use Password, and Copy, fills new + confirm fields via the native value setter with `input`/`change` events, and wipes candidates with `secureClearString()`. Existing Save/Update prompt bars work unchanged.
- **Invariants & verification**: schema migrates `v6 -> v7`, zero new dependencies, Native Messaging Protocol v1 unchanged, 100% EN/ID i18n parity, zero sensitive logging, deterministic `secureClear()` on keyfile buffers. Verified by unit/integration/security suites (`autoLockService`, `auditLogRepository`, `auditLogService`, `keyfile`, `keyfileAuthFlow`, `auditLogLifecycleFlow`, `vaultHardeningSecurity`, `localeParity`), the new Playwright suite `v12-autolock-keyfile-audit-log.spec.ts`, full desktop quality gate (`typecheck`/`lint`/`format:check` 0 errors; 2459 tests; E2E 76 passed / 1 skipped), and browser-extension tests/build for Chrome/Firefox/Edge (251 tests). Design document marked `Implemented`.

#### Anti-Screen-Capture Protection, Extension UX & Privacy Parity, and Bulk 2FA Export (v0.11.0)

- **Anti-Screen-Capture & Shoulder-Surfing Protection (`setContentProtection`)**:
  - New app-level `contentProtection` preference (default `true`, stored in `{userData}/app-preferences.json`, backward-compatible parsing for legacy files) drives Electron's `setContentProtection()` on the main window (before `show()`, covering the Lock Screen) and the Quick Picker overlay, with `isDestroyed()` guards and best-effort `try/catch` for Linux compositors. Toggling **Block Screen Capture & Screenshots** in Settings → Security applies live to all windows without restart; the `SECURE_PASS_DISABLE_CONTENT_PROTECTION=1` override is dev/test only.
- **Browser Extension UX & Privacy**:
  - New shared `neverSaveDomains` module powers the content script and a Settings "Ignored Sites (Never Save)" manager (counter, per-domain Remove, Clear All, empty state); `chrome.storage.onChanged` syncs removals live to open tabs. Native Messaging Protocol v1 unchanged.
  - Keyboard shortcut autofill (`autofill-active-tab`, `Alt+Shift+L` / macOS `Command+Shift+Y`): URL + rate-limit validation, multi-account cycling on repeat presses within 2000 ms, anti-phishing `checkMultiDomainMatch()`, `GET_CREDENTIALS { includeOtp: true }`, toast feedback for locked/no-match states, and `secureClearString()` wipes in `finally`.
  - Favicon privacy is opt-in (`enableExternalFavicons`, default `false`): no domain leaks to Google's Favicon API unless enabled; local monogram fallback otherwise. Generator copies now auto-clear the clipboard per preference (background-alarm delegation when the popup closes early) and show the clear duration in the toast.
- **Bulk 2FA Export (`otpauth-migration://` QR Batch)**:
  - Zero-dependency Protobuf encoder (`ProtobufWriter` + RFC 4648 Base32 decoder) in `src/shared/parseOtpauthMigration.ts`: one shared 31-bit `batchId` per export, batches of 10 accounts (max 200), secret/payload bytes zero-filled immediately after encoding.
  - New `otp:bulkExport` handler: Master Password re-authentication via the extracted (throttled, envelope + legacy KDF) `verifyActiveVaultMasterPassword()`, explicit `skipped[]` reasons for missing/non-standard-period TOTP, transient decryption under the active DEK, and deterministic `secureClear()`/`secureClearString()` wipes in `finally`; only counts are ever logged.
  - New `BulkOtpExportModal` (Select accounts → Re-auth → Scan QR batches) opened from the Authenticator Hub **Export 2FA** button: QR codes rendered locally **blurred by default** with Reveal, batch navigation, account labels, and secure-clipboard Copy URI; all secret-bearing state wiped on close/unmount/vault lock.
- **Invariants & verification**: zero schema migration (`schema_version` stays 6), zero new dependencies, Native Messaging Protocol v1 untouched, 100% EN/ID i18n parity, zero sensitive logging. Verified by unit/integration suites (incl. `appLifecycleService`, `parseOtpauthMigration` round-trips, bulk-export handler tests, cross-vault export→import round-trip, `localeParity`), the new Playwright suite `v11-content-protection-and-bulk-2fa-export.spec.ts` (toggle default-on + persistence across restart; wrong-password rejection → blurred QR → reveal → DOM wipe), full desktop quality gate (typecheck/lint/format/unit/E2E), and the browser-extension test/build pipeline (Chrome/Firefox/Edge). Design document marked `Implemented`.

#### Extension Deep-Link Focus, In-App Auto-Update UI, Quick Picker Custom Fields & Bulk 2FA Import (v0.10.0)

- **Extension ↔ Desktop App Bi-Directional Focus & Deep-Link (`FOCUS_APP`)**:
  - Native Messaging Protocol v1 extended **additively** (`PROTOCOL_VERSION` stays `1`): `FOCUS_APP` / `FOCUS_APP_RESPONSE` requests and responses in `src/shared/protocols/nativeMessaging.ts`, mirrored in the browser extension and `native-messaging-v1.schema.json`. Runtime validation requires a whitelisted `route` (`unlock` | `newItem` | `settings` | `home`), `prefillUrl` ≤ 2048 chars with `http:`/`https:` only (rejects `javascript:`, `data:`, `file:`), and `prefillTitle` ≤ 200 chars.
  - `FOCUS_APP` is intentionally exempt from `VAULT_LOCKED` rejection so "Open App" can raise the Lock Screen; when unlocked, `app:navigate` pushes a sanitized deep link (`AppNavigateEvent`) to the renderer, which opens Settings/Home or a prefilled New Item form via transient `pendingDeepLink` state in `uiStore`. No secret data ever travels through `FOCUS_APP`.
- **In-App Auto-Update UI & Release Notification Flow**:
  - New RAM-only `updateStore` (Zustand, never persisted) drives a non-intrusive `UpdateBanner` on `MainAppPage` and a **Software Updates** card in Settings → About (status, last-checked time, progress bar, contextual Check / Download / Restart & Install actions). `electron-updater` stays `autoDownload = false`; checks happen only on explicit user action, and dev/offline failures degrade to a friendly unavailable state.
  - Hardening: `isDestroyed()` guards on all `webContents.send` calls and an `onBeforeQuitAndInstall` hook that sets `isQuitting = true` so `quitAndInstall()` is never swallowed by close-to-tray.
- **Quick Picker for Non-Login Items (Custom Fields & Secret Templates)**:
  - `getQuickPickerAllItems()` / empty-query `fuzzySearch` no longer discard items without username/password: API Key, Card, Server/DB, and Recovery Code template items now appear (favorites first, then newest), with `hasPassword` / `hasOtp` / `customFieldCount` (one aggregation query, no N+1) on `QuickPickerItem`.
  - New metadata-only `quickPicker:getCustomFields` returns only `{ id, label, fieldType }` — encrypted values are never decrypted or sent to the overlay. `copy_custom_field` decrypts in the main process with anti-IDOR ownership checks (`field.itemId === itemId`), copies via `clipboardService` with auto-clear, and wipes plaintext/buffer in `finally`.
  - Overlay shows a 🧩 count badge, hides irrelevant standard actions, and offers a keyboard-navigable custom-field submenu (`↑`/`↓`, `Enter`, `Escape`, `Tab`).
- **Bulk 2FA Import from Google Authenticator (`otpauth-migration://`)**:
  - New zero-dependency Protobuf decoder (`src/shared/parseOtpauthMigration.ts`): bounds-checked varint/length-delimited reads, RFC 4648 Base32 encoding for secrets with immediate binary wipe, SHA1/SHA256/SHA512 + 6/8-digit mapping, HOTP/MD5 marked unsupported, and multi-QR batch metadata (`version`, `batchSize`, `batchIndex`, `batchId`).
  - New transactional `otp:bulkImport` handler encrypts each secret under the active DEK inside **one SQLite transaction** (create-new or attach-to-existing), persists atomically, refreshes the search index, and wipes every secret/buffer in `finally`.
  - New `BulkOtpImportModal` (image upload/drag/drop/paste or URI paste, jsQR decoding, batch progress with deduplication, smart attach suggestions, secret-free review table) opened from the new **Import 2FA** button in the Authenticator Hub; `QrScannerModal` now points migration QRs to that flow.
- **Bugfixes found by the v0.10.0 E2E suite**:
  - Quick Picker overlay failed to load its preload (`'../../preload/index.js'` resolved outside `dist-electron/`, leaving `window.electron` undefined); corrected to `'../preload/index.js'`, matching the main window.
  - Renderer unlock/lock transitions now sync `setQuickPickerVaultState()` (via `SHORTCUT_ENABLED_STATE`), so the overlay's vault-locked gate works after a normal unlock instead of staying permanently "locked".
- **Invariants & verification**: zero schema migration (`schema_version` stays 6), zero new dependencies, protocol v1 additive only, 100% EN/ID i18n parity, zero sensitive logging, deterministic `secureClear()`/`secureClearString()` in `finally`. Verified by unit/integration suites (`extensionService.focusApp`, `updateStore`, `quickPickerCustomFields`, `parseOtpauthMigration`, `bulkOtpImportFlow`, `quickPickerCustomFieldFlow`, `localeParity`), the new Playwright suite `v10-deeplink-updater-quickpicker-2fa-import.spec.ts`, and the browser-extension test/build pipeline. Design document marked `Implemented`.

#### Credential & Secret Expiry Tracking + Scoped .spm v2 Export (v0.9.0)

- **Credential & secret expiry tracking (zero migration, schema stays v6)**:
  - `passwordHealth.ts` gains `isExpiryFieldCandidate(fieldType, label)`, `parseExpiryDate(rawValue)`, and `detectExpiringCredentials(items, decryptedDateFields, options?)`. Dates accept ISO `YYYY-MM-DD` (real calendar dates only, years 1970-2100) and card formats `MM/YY`, `MM-YY`, `MM/YYYY`, `MM-YYYY` (normalised to the last day of the month). Classification uses UTC-midnight normalisation: `expired` when days remaining < 0, `expiring_soon` within `soonDays` (default 30), deterministic sort by days remaining then title.
  - Candidate filtering never selects `hidden` or `url` fields and only accepts `text` fields whose label carries an explicit expiry keyword; non-expiry labels (`birth`, `created`, `issued`, `start`, etc.) are excluded.
  - `health:analyze` (`healthHandlers.ts`) reads only `date`/`text` rows via `customFieldRepo.getAllByFieldTypes(['date', 'text'])`, filters candidates before decryption, and wipes decrypted buffers/strings with `secureClear`/`secureClearString` in `finally` blocks. `HealthReport` gains the additive field `expiringCredentials: ExpirySummary`; the existing A-F score formula is unchanged.
  - Preset custom fields: `api-key` now includes `{ label: 'Expiry Date', fieldType: 'date' }` after `Endpoint URL`, and `card`'s `Expiry Date` changes from `text` to `date`.
  - UI: `HomeView` shows an expiry alert banner with a "Review Health" action; `PasswordHealthView` adds a Vault Hygiene *Expiring Credentials* card and an *Expiring & Expired Credentials* section with per-item status badges and "Go to Item" navigation.
- **Scoped / selective `.spm` v2 export (zero new IPC channels)**:
  - `exportHandlers.ts` adds `ExportScope` handling via `validateExportScope()`, `resolveExportScope()`, and `sanitizeExportSlug()`. Scopes: `all` (unchanged full-vault behaviour), `items` (selected item IDs, deduplicated, capped at `SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS`), and `folder` (cycle-safe subtree with optional subfolders).
  - Referential closure only: containing folders are re-rooted with `parentId: null`, only tags referenced by exported items are included, and `readAllAttachmentsV2()` skips `.enc` files outside the scope without reading or decrypting them. Empty scopes are rejected before the save dialog; default filenames include a sanitised scope slug (e.g. `...-selected-3-items-...` or `...-folder-devops-...`).
  - Payload stays compatible with `export-v2.schema.json` (formatVersion 2, `EXPORT_V2`); zero metadata leakage verified by round-trip tests.
  - UI: `BulkActionBar` adds an **Export (.spm)** action; `TreeNode`/`Sidebar` add an **Export Folder (.spm)** context-menu action. `ExportDialog` accepts `scope`, `scopeLabel`, and `lockedFormat`, opens directly on the passphrase step when locked to `encrypted-json`, shows a scope badge, and forwards `scope` to `exportData(format, passphrase, scope)`. All new i18n keys have 100% EN/ID parity.
- **Tests & verification**:
  - Unit: `tests/unit/crypto/passwordHealth.test.ts` (expiry parsing, boundaries, exclusions, hidden-field ignore, score stability), `tests/unit/utils/itemTemplates.test.ts`, `tests/unit/import-export/scopedExport.test.ts` (items/folder scopes, subfolders, cycle guard, re-rooting, zero leakage, Ajv validation), and `localeParity.test.ts`.
  - Integration: `tests/integration/expiryTrackingFlow.test.ts` and `tests/integration/scopedExportCrossVaultRoundTrip.test.ts` (selective export from Vault A and import into Vault B preserving TOTP, custom fields, tags, and attachments).
  - E2E: `tests/e2e/v09-expiry-tracking-and-scoped-export.spec.ts` (API Key expiry banner/health navigation, multi-select export dialog and cross-vault import, folder context-menu export dialog).
  - Quality gate: `typecheck`, `lint`, `format:check`, full unit/integration suite, and full E2E suite pass. No new dependencies, no new IPC channels, schema remains v6.

#### Unlock Brute-Force Throttling, Expanded Password Health Audit, Item Duplication & Quick-Create Templates (v0.8.0)

- **Unlock brute-force throttling (exponential backoff, main process)**:
  - Added RAM-only per-vault throttle state (`unlockThrottleService`) enforced at the IPC layer for `auth:unlock`, vault select, and recovery-key unlock: after 4 consecutive failures, further attempts are rejected *before* KDF with 1s → 2s → 4s → … cooldowns capped at 60s; state resets on success and is wiped on lock.
  - Lock screen shows a live countdown and `failedAttempts` (`auth.throttle.*`, 100% EN/ID parity verified by `localeParity.test.ts`).
- **Expanded Password Health audit** (`passwordHealth.ts` / `healthHandlers.ts`):
  - New additive report fields: insecure `http://` URLs (with item references), duplicate logins (same username + host), and 2FA coverage (login items with/without OTP secret, favorites without 2FA). Existing A–F score calculation unchanged.
  - `PasswordHealthView` renders *Vault Hygiene* sections (Insecure URLs, Duplicate Logins, 2FA Coverage) with "Go to Item" navigation.
- **Item duplication** (`item:duplicate`):
  - Transactional, fresh-IV re-encryption (transient decrypt → re-encrypt; raw ciphertext never copied) with unique `"{title} (Copy) (n)"` titles, defaults `includePassword/Notes/CustomFields/Tags: true`, `includeOtp: false`; password history and attachments are intentionally not copied. Wired in `ItemDetailView` header and list context menus (MainPanel/FolderView).
- **Quick-create from templates**:
  - `ITEM_TEMPLATES` (`login`, `api-key`, `card`, `recovery-codes`, `server-db`, `secure-note`) reuse the existing `CUSTOM_FIELD_PRESETS`; the "+ New Item" split button chevron (MainPanel bottom bar + FolderView empty state) creates a pre-filled item in one IPC call — the main button still creates the standard item (100% backward-compatible). No schema migration (stays at schema v6); zero new dependencies.
- **Bugfix (found by v0.8.0 E2E)**:
  - `ItemDetailView` now shows the Custom Fields section for brand-new template/duplicate items that already carry fields, instead of hiding them until save.
- **Tests & verification**:
  - Added `localeParity` coverage for the `auth.throttle.retryIn` key, `unlockThrottleFlow` integration tests, `itemDuplicateHandlers` / `itemTemplates` unit tests, `itemDuplicateAndTemplateFlow` integration tests, and E2E suite `tests/e2e/v08-throttle-health-templates-duplicate.spec.ts` (throttle countdown & recovery, API Key template + duplicate with fields/tags, health flags incl. Go to Item).
  - Verified `typecheck`, `lint`, `format:check` (0 errors), 131 unit/integration test files (2,279 tests), and 67 active E2E tests (3/3 v0.8.0 scenarios) passing; design document marked `Implemented`.

#### Trash Recovery & Auto-Purge, In-Folder Filtering & Tag Management, 2FA Authenticator Hub & Portable Smart Sync Merge (v0.7.0)

- **Trash / Recycle Bin recovery & automatic purge**:
  - Registered all five `trash:*` IPC handlers in `src/main/ipc/trashHandlers.ts` (`trash:get`, `trash:restore`, `trash:permanentDelete`, `trash:empty`, `trash:purge`) and wired `registerTrashHandlers()` in `src/main/index.ts`.
  - `trash:get` decrypts display metadata (`title`/`name`, `subtitle` username, `emoji`) transiently in the main process without exposing passwords, notes, or OTP secrets, wiping all buffers/strings in `finally` blocks and marking undecryptable entries as `isCorrupted`.
  - `trash:restore` restores folders (including descendants, falling back to root if the parent is missing) and items (falling back to `"Restored Items"` if the original folder was deleted) and refreshes `searchIndexService`.
  - Permanent delete, empty, and auto-purge clean up encrypted attachment blobs via `secureOverwriteAndUnlink()`. Automatic non-blocking `purgeExpiredTrash()` runs on vault unlock according to `trash_auto_purge_days`.
  - Mounted `TrashView` in `MainPanel.tsx` with full EN/ID i18n, toast feedback, auto-purge countdown, a Trash count badge in `Sidebar.tsx`, and a stable `tRef` guard preventing reload loops.
- **In-Folder Filtering & Full Tag Management (+ dead header cleanup)**:
  - Added `TagRepository.update()` and `tag:update` IPC with case-insensitive duplicate checking, hex color validation (`#RRGGBB`), and search index refresh for all affected items; added `item:getAttachmentItemIds` for O(1) attachment filtering.
  - Removed the non-functional `Share` placeholder button in `MainPanel.tsx` and wired the `Filter` button to a popover supporting local text search plus `Has 2FA`, `Favorites`, `Has Attachments`, and `Old Password` chips with active badge and `Clear Filters`.
  - Added tag context menu & hover action menu (`Rename & Color`, `Delete Tag` with confirmation) in `Sidebar.tsx`.
- **Dedicated 2FA Authenticator Hub**:
  - Added `otp:listConfigured` (zero-secret metadata query) and `otp:generateBatch` (capped at 100 IDs with per-iteration `secureClear` / `secureClearString` in `finally`) in `src/main/ipc/otpHandlers.ts`.
  - Built `AuthenticatorView.tsx` integrated with `otpTimerService`, instant search, `Privacy Mode` blur toggle, `Favorites Only` filter, circular countdown rings, 1-click copy via `useSecureClipboard`, `Open Item` navigation, and clock-drift warning banner; wired `'authenticator'` into `uiStore.ts`, `Sidebar.tsx`, and `MainPanel.tsx`.
- **Smart Item-Level Sync Merge for Portable Vaults**:
  - Added RAM-only `openEphemeralDiskDatabase()` in `src/main/database/connection.ts` and `src/main/services/vaultSyncMergeService.ts` (`inspectVaultMerge` & `executeSmartMerge`) to diff and transactionally merge `folders`, `tags` (with case-insensitive name dedup & re-mapping), `items`, `item_tags`, `item_custom_fields`, `item_password_history` (union capped at 20), and `trash` (with trash-vs-edit precedence).
  - Conflicting items never leak plaintext in previews and archive the unselected side's password to `item_password_history` when passwords differ, or keep both as `"{title} (Conflict Copy)"`.
  - Wired `vault:inspectMerge` and `vault:resolveConflict('smart_merge')` (creating a `pre_conflict` `.spmv` v2 snapshot first) into `VaultConflictDialog.tsx`, `SyncMergeConflictModal.tsx`, and `MainAppPage.tsx`.
- **Tests & verification**:
  - Added unit, integration, and E2E suites (`trashHandlers.test.ts`, `trashLifecycleFlow.test.ts`, `tagManagement.test.ts`, `otpBatchHandlers.test.ts`, `AuthenticatorView.test.tsx`, `vaultSyncMergeService.test.ts`, `portableSmartMergeFlow.test.ts`, and `tests/e2e/v07-trash-merge-authenticator-filter-tags.spec.ts`).
  - Verified `typecheck`, `lint`, `format:check` (0 errors), 126 unit/integration test files (2,220 tests), and 64 active E2E tests (including 4/4 v0.7.0 E2E flows) passing; design document marked `Implemented`.

#### Portable Export (`.spm` v2), Managed→Portable Migration & Live Sync Watcher, Language Switcher (EN/ID) & Browser CSV Importer (v0.6.0)

- **Passphrase-protected portable encrypted export (`.spm` v2) & full-fidelity import round-trip**:
  - `export:data` (`encrypted-json`) now derives a dedicated `exportKey` from a user-supplied export passphrase (min. 8 characters) using Argon2id + random 32-byte salt and encrypts the portable payload with AES-256-GCM + AAD `SPM:v2:export`.
  - All transient plaintext and key buffers are wiped via `secureClear()` in `finally` blocks; files are written atomically.
  - `import:inspectEncrypted` detects `.spm` v1 vs v2; `EncryptedJsonImporter` decrypts v2 via passphrase while retaining backward compatibility for `.spm` v1 on the originating vault.
  - `IMPORT_COMMIT` now persists hierarchical folders (`uuidMapping`), tags & `item_tags`, `isFavorite`, re-encrypted OTP configs, password history, custom fields, sanitized attachments, and functional `'replace'` duplicate resolution (`replacedCount`).
  - `ExportDialog` and `ImportDialog` add passphrase creation/strength/generator and passphrase decryption prompts with immediate state clearing on submit, close, and unmount.
- **Managed → Portable in-app migration & live external sync watcher**:
  - Co-located cover images via `resolveVaultCoversDir()` (`{vaultDirectory}/covers` for portable vaults) while keeping path-traversal and size guards in `coverImageStorage.ts`.
  - Atomic `vault:convertToPortable` handler with pre-migration `.spmv` snapshot, SHA-256 & `SPDB` header verification for `vault.db`, `vault.auth.json`, attachments, and covers, best-effort rollback on failure, optional local backup retention, and UI flow in `VaultManagementDialog`.
  - `vaultSyncWatcher.ts` monitors portable `vault.db` with `600ms` debounce, self-write guard (`1500ms` grace + SHA-256 comparison), and `SPDB` magic check; pushes `vault:externalChangeDetected` to `MainAppPage` with a non-intrusive banner and one-click `vault:reloadFromDisk` (reloads & reindexes using active DEK without re-prompting for Master Password). Always stops watcher on lock, close, and `before-quit`.
- **Multi-language switcher (English / Bahasa Indonesia)**:
  - Persists non-sensitive `locale: 'en' | 'id'` in `{userData}/app-preferences.json` via `appLifecycleService.ts` and bootstraps locale in `App.tsx` on cold start.
  - Added Language selector in `SettingsView` (General) and compact `EN | ID` toggle on `LockScreenPage`.
  - Achieved 100% key and `{placeholder}` parity between `en.json` and `id.json`, enforced by `tests/unit/i18n/localeParity.test.ts`.
- **Dedicated Browser CSV Importer & smart header auto-detection**:
  - Added `ChromeCsvImporter` (`chrome-csv` for Chrome/Edge/Brave/Opera/Vivaldi, including `android://` package title extraction and multiline notes) and `FirefoxCsvImporter` (`firefox-csv` with URL-derived titles, epoch timestamp preservation, and `chrome://FirefoxAccounts` filtering) in `src/main/import-export/parsers/browserCsvParser.ts`.
  - Added CSV header auto-detection in `ImportDialog` / `DropZone` and alias-based auto-mapping in `ColumnMapper.tsx`.
- **Tests, bugfixes & verification**:
  - Added unit, integration, and E2E suites (`exportV2.test.ts`, `importCommitRoundTrip.test.ts`, `crossVaultSpmV2RoundTrip.test.ts`, `localeParity.test.ts`, `convertToPortable.test.ts`, `vaultSyncWatcher.test.ts`, `managedToPortableFlow.test.ts`, `browserCsvParser.test.ts`, `columnMapperAutoMap.test.ts`, and `tests/e2e/v06-export-migration-i18n-import.spec.ts`).
  - Fixed `EXPORT_DATA` IPC response shape (`data.filePath`) and added resilient `BrowserWindow` fallback in `exportHandlers.ts` / `importHandlers.ts`.
  - Verified `typecheck`, `lint`, `format:check` (0 errors), 118 unit/integration test files (2,176 tests), and 60 E2E tests passing; design document marked `Implemented`.

#### Portable Vault Sync, Extension Multi-URL/2FA, Bulk Operations & Actionable Home Dashboard (v0.5.0)

- **Portable / co-located vault folder**: vault files can live in a
  user-chosen cloud-synced folder (OneDrive, Dropbox, Google Drive,
  Syncthing) with safe vault open/switch flows and backward-compatible
  migration from the legacy app-data location.
- **Browser extension multi-URL matching + standalone/auto-copy TOTP**:
  items can store multiple URLs for autofill matching, and TOTP codes work
  in both extension-driven and standalone picker flows with auto-copy.
- **Bulk item operations in `FolderView`**: multi-select via checkbox,
  `Shift+Click` range and `Ctrl/Cmd+Click` toggle, plus a bulk action bar
  for batch actions. New IPC channels (`item:bulkMove`, `item:bulkDelete`,
  `item:bulkAttachTag`, `item:bulkDetachTag`, `item:bulkToggleFavorite`) execute
  in a single transaction and refresh the search index.
- **Actionable vault overview in `HomeView`**: non-blocking parallel loading
  of favorites, recent items, password health, recovery status and backup
  snapshots; dismissable security/resilience banner with direct actions;
  Favorites and Recently Updated sections with secure copy actions; Folders
  grid and Quick Find shortcut retained.
- **`QuickFind` tag routing fix**: selecting a tag result now sets the
  selected tag, loads its items and switches to the tag view. `MainPanel`
  now mounts `HomeView`, `FolderView`, `SettingsView` and
  `PasswordHealthView`, and refreshes tag metadata when the tag view opens.
- **Tests & docs**: added E2E suite
  `tests/e2e/v05-portable-bulk-home.spec.ts` covering bulk move,
  HomeView shortcuts and QuickFind tag navigation; design document marked
  Implemented.

#### Core UX, Attachment Security, Background Lifecycle, Extension Parity & Passphrase Generator (v0.4.0)

- **Database schema v6** (`CURRENT_VERSION = 6`): idempotent `v5 -> v6`
  migration and `schema.sql` defaults for the eight new settings
  (`closeToTray`, `startMinimized`, `launchAtStartup`,
  `defaultGeneratorMode`, `defaultPassphraseWords`,
  `defaultPassphraseSeparator`, `defaultPassphraseCapitalize`,
  `defaultPassphraseIncludeNumber`). No table structure changes.
- **Secure attachment lifecycle**: `file:preview` decrypts in RAM only
  (10 MB cap, allowlisted image/text/PDF MIME types, active SVG rejected,
  zero `temp/` writes, buffers wiped in `finally`);
  `AttachmentPreviewModal` for images/PDFs (with `ObjectURL` revoked on
  close, unmount, and vault lock) and text/JSON/PEM (React text nodes +
  secure clipboard); `file:saveAs` with native save dialog and atomic
  write; `secureOverwriteAndUnlink()` for deleted encrypted blobs; and
  `purgeTempDirectorySecurely()` on startup, lock, and before-quit. CSP
  gains `frame-src`/`object-src` `blob:` for in-memory PDF previews
  without `unsafe-eval`. New channels: `file:preview`, `file:saveAs`.
- **Background lifecycle**: `appLifecycleService` persists only three
  non-sensitive booleans in `{userData}/app-preferences.json`; closing the
  window with `closeToTray` hides to tray (one-time notification) while
  tray Quit exits cleanly via `isQuitting`; `second-instance` restores the
  window; `startMinimized` launches with `--hidden`; launch-at-startup is
  synced through `app.setLoginItemSettings()` (Windows/macOS) with a Linux
  `.desktop` fallback. New channels: `app:getLifecyclePrefs`,
  `app:setLifecyclePrefs`; new Settings "Desktop & Background" section.
- **Item organization & sidebar navigation**: `item:move` (target folder
  validation, duplicate-title check, `password_updated_at` preserved,
  search index refreshed), `item:getFavorites`, and
  `tag:getAllWithCounts`; item drag-and-drop payload
  (`application/x-securepass-drag`) plus `MoveItemModal` context action;
  Favorites counter and collapsible Tags section in Sidebar; live
  Password Health A-F grade replacing the hardcoded "Good" label; dummy
  "Marketing Team" / "Help Center" placeholders removed; MainPanel renders
  favorites and tag-filtered lists. New channels: `item:move`,
  `item:getFavorites`, `tag:getAllWithCounts`.
- **Unified password & passphrase generator**: shared
  `src/shared/passwordGenerator.ts` with rejection-sampling
  `randomIntUnbiased()` over `crypto.getRandomValues` (zero modulo bias),
  guaranteed active character classes, Fisher-Yates shuffle, and
  passphrase mode (3-10 words from the bundled 1,296-word EFF short
  wordlist with separator/capitalize/include-number options and true
  entropy). `PasswordGenerator` modal gains Password | Passphrase tabs;
  Settings gains passphrase defaults; setup and change-master-password
  flows offer an optional "Generate Passphrase" button; the legacy main
  generator module is now a re-export wrapper.
- **Browser extension full lifecycle**: additive protocol v1
  `UPDATE_ITEM` / `SEARCH_ITEMS` requests and responses with JSON schema
  and runtime validation; content script shows an "Update password?"
  prompt when a submitted credential differs, archives the old password to
  encrypted history (cap 20), re-encrypts the new one, saves and reindexes,
  wipes buffers in `finally`, and broadcasts `vault:itemsChanged` so the
  desktop UI refreshes live; popup keeps the search box on no-match and
  lists debounced metadata-only "Other Vault Items"; popup gains a
  Generator tab (Password & Passphrase) with Regenerate, Copy, and Fill
  Active Password Field.
- **Tests**: new `tests/e2e/core-ux-lifecycle.spec.ts` covering close-to-tray
  + tray quit, in-memory attachment preview + lock purge, drag-and-drop
  move + Favorites/Tags filters, and passphrase generation; E2E specs
  migrated to a shared isolated launcher and the new item-detail/edit-mode
  flows; TOTP E2E suite rewritten for the current UI; extension tests for
  the update prompt and popup generator. Final verification: typecheck,
  lint, format clean; 102 unit/integration files (2,110 tests), 55 E2E
  tests, and 8 extension files (201 tests) passing.
- **Security invariant audit**: confirmed zero sensitive logging, zero
  `dangerouslySetInnerHTML`, zero plaintext `temp/` leftovers, zero modulo
  bias, and complete `ObjectURL` revocation; updated
  [docs/ARCHITECTURE.md](ARCHITECTURE.md) and
  [docs/SECURITY.md](SECURITY.md) for schema v6 and all v0.4.0 features.

#### Vault Hardening: Envelope Encryption, SPDB, Auto-Backup & Deep Search

- **Envelope Encryption (DEK/KEK)**: per-vault random Data Encryption
  Key wrapped by an Argon2id-derived KEK (`masterKeySlot` in `auth.json`,
  AES-256-GCM with vault-bound AAD). Master-password changes re-wrap
  only — no vault re-encryption. Legacy vaults promote their derived
  key to DEK atomically on first unlock.
- **Recovery Key**: optional 32-byte recovery secret (shown once as a
  grouped string with a non-secret hint) wrapping the DEK in a
  `recoveryKeySlot`, enabling master-password reset without data loss
  and issuing a rotated key on each recovery.
- **SPDB Full-DB Encryption**: the whole SQLite file is sealed in an
  AES-256-GCM envelope (`SPDB` v1) under an HKDF-derived DB subkey of
  the DEK, with atomic writes. Legacy plaintext vaults upgrade in
  place on unlock.
- **`.spmv` v2 Auto-Backup**: scheduled local snapshots (on-lock /
  daily / weekly, `pre_import`, `pre_conflict`, manual) bundling the
  encrypted DB, v3 auth metadata, and raw encrypted attachments with
  SHA-256 verification on restore; retention pruning that never
  deletes manual snapshots. Settings → Data panel manages schedule,
  retention, folder, and snapshot list / restore.
- **Sync Conflict Guard**: `saveDatabase()` detects external
  (cloud-drive) modifications via file hash + mtime, refuses silent
  overwrites, pushes `VAULT_CONFLICT_DETECTED`, and offers explicit
  resolution (reload disk / save local copy / overwrite disk) with
  `pre_conflict` safety snapshots on both sides.
- **In-Memory Deep Search**: RAM-only index (built on unlock, wiped
  on lock) covering notes plaintext, non-hidden custom fields, tags,
  and metadata for Cmd+K and the Quick Picker, with field-weighted
  ranking, match snippets, source badges, and Settings toggles.
  Passwords, OTP secrets, password history, and hidden field values
  are never indexed (mandatory security tests enforce this).
- Integration, security-invariant, and performance benchmark suites
  (`tests/performance/`: SPDB < 150ms @ 10k items, search < 20ms
  @ 5k items). Restored SPDB vaults re-bind to their new vaultId on
  first unlock (source-AAD unwrap → slot re-wrap + DB re-encryption).

#### Argon2id KDF Migration (PLANNING-ARGON2ID-MIGRATION)
- Argon2id native module via `argon2@0.44.0` with prebuild binaries
  for Windows x64, macOS (Intel + Apple Silicon), and Linux (glibc
  + musl).
- WASM fallback via `hash-wasm` for environments without a usable
  native binary, and a final PBKDF2-SHA512 fallback when neither
  is available.
- SHA-256 checksum verification of the native binary against
  `src/main/crypto/argon2-checksums.json` before load to detect
  tampering or corruption.
- New `kdfAlgorithm`, `kdfParams`, `kdfVersion`, and `migratedAt`
  fields in the per-vault auth metadata. See
  [docs/DEV-KDF-METADATA-FORMAT.md](DEV-KDF-METADATA-FORMAT.md).
- Automatic, atomic PBKDF2 → Argon2id migration in the background
  after the first unlock of a legacy vault. Backup file
  (`.pre-argon2id-backup`) is created before re-encryption and
  removed only on verified success. On failure the vault is rolled
  back to PBKDF2 and the user receives manual recovery
  instructions.
- 90+ new tests covering unit, integration, security, performance
  and failure recovery of the migration path.

#### Core UX & Security Enhancements (v0.2.0)

- **Database schema v4** (`CURRENT_VERSION = 4`): accurate password
  age via `items.password_updated_at` (backfilled from `updated_at`
  for items with a password), encrypted password history
  (`item_password_history`, max 20 entries per item), and encrypted
  custom fields (`item_custom_fields`). The v4 migration seeds the
  `clipboardAutoClearSeconds=45` and `globalShortcuts=''` settings.
- **Secure clipboard service** (main process): clipboard writes go
  through `clipboardService` with auto-clear (default 45s; options
  0/15/30/45/60/120, `0` disables), a sensitive-data guard, and
  clear-on-lock/suspend/quit. The renderer only gets a
  `copySecure`-style API (no raw clipboard write) plus a global
  countdown pill (`ClipboardStatusPill`) driven by
  `clipboard:onStatusChange`. New channels: `clipboard:copy`,
  `clipboard:clear`, `clipboard:status`,
  `clipboard:onStatusChange`, `clipboard:clearStatusListener`.
- **Editable global shortcuts**: bindings stored in the
  `globalShortcuts` setting (JSON), edited via a shortcut recorder
  in Settings, validated (reserved Electron accelerators rejected),
  persisted across restarts, with reset-to-defaults and an
  enable/disable toggle. New channels: `shortcut:getBindings`,
  `shortcut:updateBinding`, `shortcut:register`,
  `shortcut:unregister`, `shortcut:enabledState`,
  `shortcut:resetDefaults`, and the `shortcut:action` push event.
- **Password history**: previous passwords are archived
  (AES-256-GCM encrypted at rest) whenever an item's password
  changes, capped at 20 entries per item, viewable/restorable from
  the item detail drawer, and included in encrypted export
  (schema v1.1). New channels: `item:getPasswordHistory`,
  `item:restorePasswordHistory`, `item:clearPasswordHistory`.
- **Custom fields**: Notion-style typed properties on items
  (`text`, `hidden`, `url`, `date`) with AES-256-GCM encrypted
  values, per-item limits (30 fields, label ≤ 100 chars, value ≤
  10,000 chars), built-in presets, and round-trip through
  trash/restore and encrypted export. Custom fields ride the
  existing `item:create` / `item:update` payloads (no dedicated
  channels).
- **Opt-in breached-password audit (HIBP k-anonymity)**: Password
  Health can optionally check passwords against Have I Been Pwned
  using the range API. Only the first 5 hex characters of each
  SHA-1 hash ever leave the device; requests run in the main
  process (`Add-Padding: true`, 10s timeout, one retry on
  429/503, max concurrency 5), so the renderer CSP is unchanged.
  The check never runs automatically — it requires explicit
  confirmation — and reports compromised items with breach counts,
  partial-failure/offline (`NETWORK_UNAVAILABLE`) warnings, and a
  downgraded effective health grade. New channel:
  `health:checkBreaches`, with progress pushed on
  `health:breachProgress`.

### Documentation

- [docs/DEV-ARGON2ID-NATIVE-MODULE.md](DEV-ARGON2ID-NATIVE-MODULE.md) —
  developer notes for the Argon2id native module: library choice,
  build pipeline, checksum verification, fallback behavior, and
  troubleshooting recipes per platform.
- [docs/DEV-KDF-METADATA-FORMAT.md](DEV-KDF-METADATA-FORMAT.md) —
  specification of the new KDF metadata format, including
  versioning rules, read/write paths, and end-to-end examples.
- [docs/QA-ARGON2ID-CHECKLIST.md](QA-ARGON2ID-CHECKLIST.md) — QA
  runbook with platform-specific test cases for Windows, macOS,
  and Linux, covering pre-flight checks, unlock, migration,
  failure recovery, and performance benchmarks.
- [docs/PLANNING-ARGON2ID-MIGRATION.md](PLANNING-ARGON2ID-MIGRATION.md) —
  implementation plan that drove the work (Sub-Tasks 1.1–6.3).

---

## [0.1.0] — 2026-06-14

### Added

#### Core Infrastructure
- Electron 33 + Vite 6 + React 18 + TypeScript project scaffolding
- Tailwind CSS with custom `notion-theme.css` design system and dark mode support
- Zustand state management with 5 stores: `auth`, `folder`, `item`, `ui`, `settings`
- ESLint + Prettier configuration with TypeScript strict rules
- Vite multi-entry build: main process, preload, and renderer

#### Security Foundation
- AES-256-GCM encryption/decryption with authenticated data (GCM auth tag)
- PBKDF2-SHA512 key derivation (600,000 iterations, 32-byte salt)
- Constant-time hash comparison via `timingSafeEqual`
- Argon2id stub ready for future native integration
- Password strength evaluation (0–4 score, entropy calculation)
- Password health analyzer: weak detection, reuse detection, age audit
- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- CSP headers: `script-src 'self'`, `frame-ancestors 'none'`, `form-action 'none'`
- Old key zeroing on password change (`oldKey.fill(0)`)

#### Database
- sql.js (WASM-based SQLite) with in-memory database
- Schema: folders (self-referencing), items, tags, item_tags, attachments, trash, settings
- Migration system with version tracking
- Repository layer: Folder, Item, Tag, Trash, FileAttachment

#### IPC Layer
- 14 IPC channels for auth, folders, items, tags, files, settings, trash, health
- `contextBridge.exposeInMainWorld` with 49 whitelisted API methods
- All communication via `ipcRenderer.invoke` (no `send`)
- Auto-updater IPC handlers with electron-updater integration

#### Frontend UI
- Lock Screen with master password input and setup flow
- Sidebar with recursive `TreeNode` component (drag-and-drop, context menu)
- Quick Find modal (Cmd+K) with real-time search
- Folder View with grid/list layouts for items
- Item Detail View with cover image, emoji, inline editing
- TipTap rich text editor: slash commands, markdown toolbar, bubble menu
- Password Generator modal: length slider, character toggles, strength meter
- Password Health Dashboard: score cards, weak/reused/old lists
- Trash View: restore, permanent delete, empty trash
- Settings View: theme, auto-lock, password defaults, about section
- Custom Title Bar with window controls (frameless)
- Toast notification system (success, error, info)

#### Auto-Lock
- Idle detection via mouse/keyboard/scroll events
- Configurable timeout (via settings)
- 30-second warning before lock
- Extend timer on any activity
- Lock triggers on OS screen lock / system sleep

#### File Attachments
- Buffer-based AES-256-GCM encryption
- Streaming file encryption/decryption for large files
- Secure delete: overwrite with random bytes + unlink
- MIME type detection for 40+ file types

#### Testing
- **Unit tests** (277 tests): crypto, repositories, stores, components, security audit
- **Integration tests** (30 tests): auth flow, IPC round-trip, file attachment, auto-lock
- **E2E tests** (18 tests): Playwright + Electron for full app flow
- **Performance tests** (17 tests): 10K items, 100-level folders, 50MB encryption, bundle analysis
- Security audit: 27 automated checks (logging, key clearing, SQL injection, XSS, CSP, preload)

#### Build & Packaging
- electron-builder config: Windows (NSIS + portable), macOS (DMG), Linux (AppImage + DEB + RPM)
- electron-updater with GitHub Releases provider
- Build pipeline: `tsc && vite build`
- Platform-specific dist scripts: `dist:win`, `dist:mac`, `dist:linux`, `dist:all`

#### Documentation
- README with setup, build, test, and contribution instructions
- SECURITY.md: zero-knowledge architecture, threat model, responsible disclosure
- ARCHITECTURE.md: data flow diagrams, component hierarchy, IPC map, DB schema

---

[0.1.0]: https://github.com/securepass-manager/securepass-manager/releases/tag/v0.1.0
