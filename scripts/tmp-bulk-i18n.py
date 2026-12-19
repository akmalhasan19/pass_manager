import json, collections

en_path = 'src/renderer/i18n/locales/en.json'
id_path = 'src/renderer/i18n/locales/id.json'

en_new = {
  "otp.bulkImport.openButton": "Import 2FA",
  "otp.bulkImport.title": "Import from Google Authenticator",
  "otp.bulkImport.description": "Scan or paste a Google Authenticator batch-export QR code to import many TOTP accounts at once.",
  "otp.bulkImport.dropZoneAria": "Upload a Google Authenticator export QR image",
  "otp.bulkImport.dropText": "Drop a QR image here or click to browse",
  "otp.bulkImport.pasteHint": "You can also paste a QR screenshot (Ctrl+V) or a migration URI below.",
  "otp.bulkImport.uriLabel": "otpauth-migration:// URI",
  "otp.bulkImport.uriPlaceholder": "otpauth-migration://offline?data=...",
  "otp.bulkImport.parseUri": "Parse URI",
  "otp.bulkImport.errorNotMigrationUri": "This does not look like an otpauth-migration:// URI.",
  "otp.bulkImport.errorInvalidPayload": "Could not parse this migration payload. The QR code may be damaged or incomplete.",
  "otp.bulkImport.errorNoQrFound": "No QR code was detected in that image.",
  "otp.bulkImport.errorImportFailed": "Import failed. Please try again.",
  "otp.bulkImport.useHubInstead": "This is a Google Authenticator batch export QR. Use 'Import 2FA' in the Authenticator Hub instead.",
  "otp.bulkImport.batchProgress": "Batch {current} of {total}",
  "otp.bulkImport.scanNext": "Scan next QR",
  "otp.bulkImport.targetFolder": "Destination folder for new items",
  "otp.bulkImport.modeLabel": "Import mode",
  "otp.bulkImport.modeCreate": "Create new item",
  "otp.bulkImport.modeAttach": "Attach to existing item",
  "otp.bulkImport.attachTargetLabel": "Existing item to attach to",
  "otp.bulkImport.attachTargetPlaceholder": "Select an item...",
  "otp.bulkImport.unsupportedHotp": "Unsupported: HOTP accounts cannot be imported yet.",
  "otp.bulkImport.unsupportedMd5": "Unsupported: MD5 algorithm is not supported.",
  "otp.bulkImport.unsupportedEmptySecret": "Unsupported: missing secret.",
  "otp.bulkImport.noAccounts": "No accounts scanned yet.",
  "otp.bulkImport.importButton": "Import {count} account(s)",
  "otp.bulkImport.importing": "Importing...",
  "otp.bulkImport.cancel": "Cancel",
  "otp.bulkImport.done": "Done",
  "otp.bulkImport.resultTitle": "Import complete",
  "otp.bulkImport.resultSummary": "Created {created} new item(s), attached OTP to {attached} existing item(s), skipped {skipped}.",
}
id_new = {
  "otp.bulkImport.openButton": "Import 2FA",
  "otp.bulkImport.title": "Import dari Google Authenticator",
  "otp.bulkImport.description": "Pindai atau tempel QR code ekspor batch Google Authenticator untuk mengimpor banyak akun TOTP sekaligus.",
  "otp.bulkImport.dropZoneAria": "Unggah gambar QR ekspor Google Authenticator",
  "otp.bulkImport.dropText": "Jatuhkan gambar QR di sini atau klik untuk menelusuri",
  "otp.bulkImport.pasteHint": "Anda juga bisa menempel screenshot QR (Ctrl+V) atau URI migrasi di bawah ini.",
  "otp.bulkImport.uriLabel": "URI otpauth-migration://",
  "otp.bulkImport.uriPlaceholder": "otpauth-migration://offline?data=...",
  "otp.bulkImport.parseUri": "Parse URI",
  "otp.bulkImport.errorNotMigrationUri": "Ini bukan URI otpauth-migration:// yang valid.",
  "otp.bulkImport.errorInvalidPayload": "Payload migrasi tidak dapat di-parse. QR code mungkin rusak atau tidak lengkap.",
  "otp.bulkImport.errorNoQrFound": "Tidak ada QR code yang terdeteksi pada gambar tersebut.",
  "otp.bulkImport.errorImportFailed": "Import gagal. Silakan coba lagi.",
  "otp.bulkImport.useHubInstead": "Ini adalah QR ekspor batch Google Authenticator. Gunakan 'Import 2FA' di Authenticator Hub.",
  "otp.bulkImport.batchProgress": "Batch {current} dari {total}",
  "otp.bulkImport.scanNext": "Pindai QR Berikutnya",
  "otp.bulkImport.targetFolder": "Folder tujuan untuk item baru",
  "otp.bulkImport.modeLabel": "Mode impor",
  "otp.bulkImport.modeCreate": "Buat item baru",
  "otp.bulkImport.modeAttach": "Tempel ke item yang ada",
  "otp.bulkImport.attachTargetLabel": "Item existing tujuan tempel",
  "otp.bulkImport.attachTargetPlaceholder": "Pilih item...",
  "otp.bulkImport.unsupportedHotp": "Tidak didukung: akun HOTP belum dapat diimpor.",
  "otp.bulkImport.unsupportedMd5": "Tidak didukung: algoritma MD5 tidak didukung.",
  "otp.bulkImport.unsupportedEmptySecret": "Tidak didukung: secret kosong.",
  "otp.bulkImport.noAccounts": "Belum ada akun yang dipindai.",
  "otp.bulkImport.importButton": "Impor {count} akun",
  "otp.bulkImport.importing": "Mengimpor...",
  "otp.bulkImport.cancel": "Batal",
  "otp.bulkImport.done": "Selesai",
  "otp.bulkImport.resultTitle": "Import selesai",
  "otp.bulkImport.resultSummary": "Membuat {created} item baru, menempelkan OTP ke {attached} item existing, melewatkan {skipped}.",
}

for path, new in [(en_path, en_new), (id_path, id_new)]:
    with open(path, encoding='utf-8') as f:
        data = json.load(f, object_pairs_hook=collections.OrderedDict)
    for k, v in new.items():
        data[k] = v
    with open(path, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
        f.write('\n')

en = json.load(open(en_path, encoding='utf-8'))
idn = json.load(open(id_path, encoding='utf-8'))
print('en==id keys:', set(en) == set(idn), len(en), len(idn))
