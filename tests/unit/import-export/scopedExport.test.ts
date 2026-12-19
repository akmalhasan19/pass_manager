import { describe, it, expect, vi } from 'vitest';
import type { ExportPayloadV2, ExportScope, ExportTag, Folder, Item } from '@shared/types';
import { SCOPED_EXPORT_CONFIG } from '@shared/constants';

vi.mock('@main/database/connection', () => ({
  getDatabase: () => null,
  isDatabaseOpen: () => false,
  getActiveVaultId: () => 'vault-a',
  atomicWriteFile: vi.fn(),
  saveDatabase: vi.fn(),
}));

vi.mock('@main/ipc/authHandlers', () => ({
  getMasterKey: () => null,
}));

const { sanitizeExportSlug, validateExportScope, resolveExportScope } =
  await import('@main/ipc/exportHandlers');
const { validateExportPayloadSchemaV2, ExportSchemaError } =
  await import('@main/import-export/schemaValidator');

const NOW = 1_780_000_000_000;

function makeFolder(id: string, name: string, parentId: string | null = null): Folder {
  return {
    id,
    parentId,
    name,
    emoji: null,
    coverImage: null,
    createdAt: NOW,
    updatedAt: NOW,
    sortOrder: 0,
  };
}

function makeItem(id: string, title: string, folderId: string, tags: ExportTag[] = []): Item {
  return {
    id,
    folderId,
    title,
    username: `${id}@example.test`,
    passwordEncrypted: null,
    url: 'https://example.test',
    notesEncrypted: null,
    emoji: null,
    coverImage: null,
    createdAt: NOW,
    updatedAt: NOW,
    passwordUpdatedAt: null,
    isFavorite: false,
    sortOrder: 0,
    otp: null,
    otpSecretEncrypted: null,
    otpPeriod: 30,
    otpDigits: 6,
    otpAlgorithm: 'SHA1',
    tags,
  };
}

const tagA: ExportTag = { id: 'tag-a', name: 'Alpha', color: '#ef4444' };
const tagB: ExportTag = { id: 'tag-b', name: 'Beta', color: '#22c55e' };
const tagC: ExportTag = { id: 'tag-c', name: 'Gamma', color: '#3b82f6' };

// Folder tree:
//   f-root (Work)
//     ├── f-sub (Clients)
//     │     └── f-subsub (Banks)
//     └── f-empty (Empty)
//   f-other (Personal)
const allFolders: Folder[] = [
  makeFolder('f-root', 'Work'),
  makeFolder('f-sub', 'Clients', 'f-root'),
  makeFolder('f-subsub', 'Banks', 'f-sub'),
  makeFolder('f-empty', 'Empty', 'f-root'),
  makeFolder('f-other', 'Personal'),
];

const allItems: Item[] = [
  makeItem('i-1', 'Root Item', 'f-root', [tagA]),
  makeItem('i-2', 'Client Item', 'f-sub', [tagA, tagB]),
  makeItem('i-3', 'Bank Item!', 'f-subsub', [tagC]),
  makeItem('i-4', 'Personal Item', 'f-other', [tagB, tagC]),
];

const allTags: ExportTag[] = [tagA, tagB, tagC];

describe('sanitizeExportSlug (v0.9.0)', () => {
  it('lowercases and converts unsafe filename characters into single dashes', () => {
    expect(sanitizeExportSlug('My API Keys')).toBe('my-api-keys');
    expect(sanitizeExportSlug('Folder Kerja — 2026!')).toBe('folder-kerja-2026');
    expect(sanitizeExportSlug('  --Trim--Me--  ')).toBe('trim-me');
    expect(sanitizeExportSlug('keep-dash')).toBe('keep-dash');
  });

  it('returns an empty string when nothing safe remains', () => {
    expect(sanitizeExportSlug('')).toBe('');
    expect(sanitizeExportSlug('!!!')).toBe('');
    expect(sanitizeExportSlug('🔐🗝️')).toBe('');
  });
});

describe('validateExportScope (v0.9.0)', () => {
  it('defaults to full-vault export when scope is undefined', () => {
    expect(validateExportScope(undefined)).toEqual({ valid: true, scope: { type: 'all' } });
    expect(validateExportScope({ type: 'all' })).toEqual({
      valid: true,
      scope: { type: 'all' },
    });
  });

  it('rejects non-object scopes and unknown scope types', () => {
    expect(validateExportScope(null as unknown as ExportScope)).toEqual({
      valid: false,
      error: 'Invalid export scope.',
    });
    expect(validateExportScope({ type: 'vault' } as unknown as ExportScope)).toEqual({
      valid: false,
      error: 'Invalid export scope.',
    });
  });

  it('validates items scope: non-empty array, valid IDs, deduplication', () => {
    expect(validateExportScope({ type: 'items', itemIds: [] })).toEqual({
      valid: false,
      error: 'No items selected for export.',
    });
    expect(validateExportScope({ type: 'items', itemIds: 'i-1' as unknown as string[] })).toEqual({
      valid: false,
      error: 'No items selected for export.',
    });
    expect(validateExportScope({ type: 'items', itemIds: ['bad id!'] })).toMatchObject({
      valid: false,
    });

    const result = validateExportScope({
      type: 'items',
      itemIds: ['i-2', 'i-1', 'i-2', 'i-3'],
    });
    expect(result).toEqual({
      valid: true,
      scope: { type: 'items', itemIds: ['i-2', 'i-1', 'i-3'] },
    });
  });

  it('rejects items selections above SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS', () => {
    const tooMany = Array.from(
      { length: SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS + 1 },
      (_, index) => `item-${index}`,
    );
    const result = validateExportScope({ type: 'items', itemIds: tooMany });
    expect(result).toEqual({
      valid: false,
      error: `Cannot export more than ${SCOPED_EXPORT_CONFIG.MAX_SELECTED_ITEMS} items at once.`,
    });
  });

  it('validates folder scope and defaults includeSubfolders to true', () => {
    expect(validateExportScope({ type: 'folder', folderId: 'f-root' })).toEqual({
      valid: true,
      scope: { type: 'folder', folderId: 'f-root', includeSubfolders: true },
    });
    expect(
      validateExportScope({ type: 'folder', folderId: 'f-root', includeSubfolders: false }),
    ).toEqual({
      valid: true,
      scope: { type: 'folder', folderId: 'f-root', includeSubfolders: false },
    });
    expect(validateExportScope({ type: 'folder' } as unknown as ExportScope)).toEqual({
      valid: false,
      error: 'Invalid folder ID.',
    });
    expect(validateExportScope({ type: 'folder', folderId: 'bad id!' })).toMatchObject({
      valid: false,
    });
    expect(
      validateExportScope({
        type: 'folder',
        folderId: 'f-root',
        includeSubfolders: 'yes' as unknown as boolean,
      }),
    ).toEqual({ valid: false, error: 'Invalid export scope.' });
  });
});

describe('resolveExportScope (v0.9.0)', () => {
  it('returns the complete vault for scope "all" with an empty filename slug', () => {
    const resolved = resolveExportScope({ type: 'all' }, allFolders, allItems, allTags);

    expect(resolved.folders.map((f) => f.id)).toEqual([
      'f-root',
      'f-sub',
      'f-subsub',
      'f-empty',
      'f-other',
    ]);
    expect(resolved.items.map((i) => i.id)).toEqual(['i-1', 'i-2', 'i-3', 'i-4']);
    expect(resolved.tags.map((t) => t.id)).toEqual(['tag-a', 'tag-b', 'tag-c']);
    expect(resolved.itemIdSet).toEqual(new Set(['i-1', 'i-2', 'i-3', 'i-4']));
    expect(resolved.folderIdSet).toEqual(
      new Set(['f-root', 'f-sub', 'f-subsub', 'f-empty', 'f-other']),
    );
    expect(resolved.fileNameSlug).toBe('');
  });

  it('resolves selected items with minimal folder closure, re-rooted parents and referenced tags only', () => {
    const resolved = resolveExportScope(
      { type: 'items', itemIds: ['i-2', 'i-3'] },
      allFolders,
      allItems,
      allTags,
    );

    expect(resolved.items.map((i) => i.id)).toEqual(['i-2', 'i-3']);
    expect(resolved.folders.map((f) => ({ id: f.id, parentId: f.parentId }))).toEqual([
      { id: 'f-sub', parentId: null },
      { id: 'f-subsub', parentId: 'f-sub' },
    ]);
    expect(resolved.tags.map((t) => t.id)).toEqual(['tag-a', 'tag-b', 'tag-c']);
    expect(resolved.itemIdSet).toEqual(new Set(['i-2', 'i-3']));
    expect(resolved.folderIdSet).toEqual(new Set(['f-sub', 'f-subsub']));
    expect(resolved.fileNameSlug).toBe('selected-2-items');
  });

  it('uses the item title slug for a single selected item and deduplicates repeated IDs', () => {
    const resolved = resolveExportScope(
      { type: 'items', itemIds: ['i-3', 'i-3'] },
      allFolders,
      allItems,
      allTags,
    );

    expect(resolved.items.map((i) => i.id)).toEqual(['i-3']);
    expect(resolved.folders.map((f) => ({ id: f.id, parentId: f.parentId }))).toEqual([
      { id: 'f-subsub', parentId: null },
    ]);
    expect(resolved.tags.map((t) => t.id)).toEqual(['tag-c']);
    expect(resolved.fileNameSlug).toBe('bank-item');
  });

  it('excludes tags that are not referenced by any selected item', () => {
    const resolved = resolveExportScope(
      { type: 'items', itemIds: ['i-1'] },
      allFolders,
      allItems,
      allTags,
    );

    expect(resolved.tags.map((t) => t.id)).toEqual(['tag-a']);
  });

  it('throws when selected item IDs match nothing', () => {
    expect(() =>
      resolveExportScope({ type: 'items', itemIds: ['missing'] }, allFolders, allItems, allTags),
    ).toThrow('No matching items found to export.');
  });

  it('resolves a folder recursively, re-roots the target, and keeps internal parent links', () => {
    const resolved = resolveExportScope(
      { type: 'folder', folderId: 'f-root', includeSubfolders: true },
      allFolders,
      allItems,
      allTags,
    );

    expect(resolved.items.map((i) => i.id)).toEqual(['i-1', 'i-2', 'i-3']);
    expect(resolved.folders.map((f) => ({ id: f.id, parentId: f.parentId }))).toEqual([
      { id: 'f-root', parentId: null },
      { id: 'f-sub', parentId: 'f-root' },
      { id: 'f-subsub', parentId: 'f-sub' },
      { id: 'f-empty', parentId: 'f-root' },
    ]);
    expect(resolved.tags.map((t) => t.id)).toEqual(['tag-a', 'tag-b', 'tag-c']);
    expect(resolved.itemIdSet).toEqual(new Set(['i-1', 'i-2', 'i-3']));
    expect(resolved.folderIdSet).toEqual(new Set(['f-root', 'f-sub', 'f-subsub', 'f-empty']));
    expect(resolved.fileNameSlug).toBe('folder-work');
  });

  it('includes only the target folder when includeSubfolders is false', () => {
    const resolved = resolveExportScope(
      { type: 'folder', folderId: 'f-root', includeSubfolders: false },
      allFolders,
      allItems,
      allTags,
    );

    expect(resolved.items.map((i) => i.id)).toEqual(['i-1']);
    expect(resolved.folders.map((f) => ({ id: f.id, parentId: f.parentId }))).toEqual([
      { id: 'f-root', parentId: null },
    ]);
    expect(resolved.tags.map((t) => t.id)).toEqual(['tag-a']);
    expect(resolved.fileNameSlug).toBe('folder-work');
  });

  it('falls back to "folder" when the folder name has no safe slug characters', () => {
    const folders = [...allFolders, makeFolder('f-emoji', '🔐', null)];
    const items = [...allItems, makeItem('i-emoji', 'Emoji Folder Item', 'f-emoji')];
    const resolved = resolveExportScope(
      { type: 'folder', folderId: 'f-emoji' },
      folders,
      items,
      allTags,
    );

    expect(resolved.fileNameSlug).toBe('folder');
  });

  it('throws for a missing folder or a folder without items', () => {
    expect(() =>
      resolveExportScope({ type: 'folder', folderId: 'missing' }, allFolders, allItems, allTags),
    ).toThrow('Folder not found.');
    expect(() =>
      resolveExportScope({ type: 'folder', folderId: 'f-empty' }, allFolders, allItems, allTags),
    ).toThrow('Selected folder has no items to export.');
  });

  it('traverses cyclic folder parent links once (cycle-safe BFS)', () => {
    const cyclicFolders = [
      makeFolder('cyc-a', 'Cycle A', 'cyc-b'),
      makeFolder('cyc-b', 'Cycle B', 'cyc-a'),
    ];
    const cycItems = [
      makeItem('cyc-item-1', 'Cycle Item 1', 'cyc-a', [tagA]),
      makeItem('cyc-item-2', 'Cycle Item 2', 'cyc-b', [tagB]),
    ];
    const resolved = resolveExportScope(
      { type: 'folder', folderId: 'cyc-a', includeSubfolders: true },
      cyclicFolders,
      cycItems,
      allTags,
    );

    expect(resolved.folders.map((f) => f.id).sort()).toEqual(['cyc-a', 'cyc-b']);
    expect(resolved.items.map((i) => i.id)).toEqual(['cyc-item-1', 'cyc-item-2']);
    expect(resolved.folders.find((f) => f.id === 'cyc-a')!.parentId).toBeNull();
  });
});

describe('scoped payloads validate against export-v2.schema.json (Ajv)', () => {
  function makeScopedPayload(): ExportPayloadV2 {
    return {
      formatVersion: 2,
      metadata: {
        appName: 'SecurePass Manager',
        appVersion: '0.9.0',
        exportedAt: NOW,
        formatVersion: 2,
        schemaVersion: 6,
        itemCount: 1,
        folderCount: 1,
        tagCount: 1,
        attachmentCount: 1,
        sourceVaultId: 'vault-a',
        sourceVaultName: 'Vault A',
      },
      folders: [
        {
          id: 'f-sub',
          parentId: null,
          name: 'Clients',
          emoji: null,
          coverImage: null,
          createdAt: NOW,
          updatedAt: NOW,
          sortOrder: 0,
        },
      ],
      items: [
        {
          id: 'i-2',
          folderId: 'f-sub',
          title: 'Client Item',
          username: 'i-2@example.test',
          password: 'scoped-secret-password-1!',
          url: 'https://example.test',
          notes: null,
          emoji: null,
          coverImage: null,
          createdAt: NOW,
          updatedAt: NOW,
          passwordUpdatedAt: null,
          isFavorite: false,
          sortOrder: 0,
          tagIds: ['tag-a'],
          otp: null,
          customFields: [
            {
              label: 'Expiry Date',
              fieldType: 'date',
              value: '2027-01-15',
              sortOrder: 0,
            },
          ],
        },
      ],
      tags: [{ id: 'tag-a', name: 'Alpha', color: '#ef4444' }],
      attachments: [
        {
          id: 'att-1',
          itemId: 'i-2',
          folderId: null,
          fileName: 'key.txt',
          mimeType: 'text/plain',
          fileSize: 5,
          dataBase64: Buffer.from('hello', 'utf-8').toString('base64'),
          createdAt: NOW,
        },
      ],
    };
  }

  it('accepts a scoped v2 payload with date custom fields and attachments', () => {
    const payload = makeScopedPayload();
    expect(validateExportPayloadSchemaV2(payload)).toEqual(payload);
  });

  it('rejects unknown properties, invalid custom field types and missing required sections', () => {
    const withExtra = { ...makeScopedPayload(), unexpected: true };
    expect(() => validateExportPayloadSchemaV2(withExtra)).toThrow(ExportSchemaError);

    const badFieldType = makeScopedPayload();
    (badFieldType.items[0].customFields![0] as { fieldType: string }).fieldType = 'number';
    expect(() => validateExportPayloadSchemaV2(badFieldType)).toThrow(ExportSchemaError);

    const missingAttachments: Record<string, unknown> = { ...makeScopedPayload() };
    delete missingAttachments.attachments;
    expect(() => validateExportPayloadSchemaV2(missingAttachments)).toThrow(ExportSchemaError);

    const wrongCountType = makeScopedPayload();
    (wrongCountType.metadata as { itemCount: unknown }).itemCount = '1';
    expect(() => validateExportPayloadSchemaV2(wrongCountType)).toThrow(ExportSchemaError);
  });
});
