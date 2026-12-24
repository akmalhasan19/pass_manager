import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useUIStore } from '../../stores/uiStore';
import { useFolderStore } from '../../stores/folderStore';
import { useItemStore } from '../../stores/itemStore';
import { useAuthStore } from '../../stores/authStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useToast } from '../../hooks/useToast';
import { useTranslation } from '../../i18n/useTranslation';
import Modal from '../ui/Modal';
import { QUICK_FIND_CONFIG } from '../../../shared/constants';
import type { Folder, Item, Tag, SearchMatchSource, QuickCopyField } from '../../../shared/types';
import {
  parseSearchQuery,
  removeOperatorFromQuery,
  tokenizeSearchQuery,
} from '../../../shared/searchQueryParser';
import type { ItemTemplateId } from '../../utils/customFieldPresets';
import {
  buildQuickFindCommands,
  filterQuickFindCommands,
  getPopularQuickCommands,
  isCommandOnlyQuery,
  stripCommandPrefix,
  type QuickFindCommand,
} from '../../utils/quickFindCommands';

interface SearchResult {
  type: 'folder' | 'item' | 'tag' | 'command';
  id: string;
  title: string;
  subtitle: string;
  emoji: string | null;
  data: Folder | Item | Tag | QuickFindCommand;
  matchedIn?: SearchMatchSource;
  matchedFieldLabel?: string;
  matchSnippet?: string;
  username?: string;
  hasPassword?: boolean;
  hasOtp?: boolean;
  command?: QuickFindCommand;
}

interface QuickFindProps {
  onOpenPasswordGenerator?: () => void;
  onCreateItemFromTemplate?: (templateId: ItemTemplateId) => void | Promise<void>;
  onSwitchVault?: (vaultId: string) => void | Promise<void>;
}

function fuzzyMatch(text: string, query: string): boolean {
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  let queryIndex = 0;
  for (let i = 0; i < lowerText.length && queryIndex < lowerQuery.length; i++) {
    if (lowerText[i] === lowerQuery[queryIndex]) {
      queryIndex++;
    }
  }
  return queryIndex === lowerQuery.length;
}

function highlightFuzzy(text: string, query: string): React.ReactNode {
  if (!query) return text;
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let queryIndex = 0;
  let lastIndex = 0;

  for (let i = 0; i < lowerText.length && queryIndex < lowerQuery.length; i++) {
    if (lowerText[i] === lowerQuery[queryIndex]) {
      if (i > lastIndex) {
        parts.push(text.slice(lastIndex, i));
      }
      parts.push(
        <span
          key={i}
          className="rounded bg-yellow-200 px-0.5 text-surface-900 dark:bg-yellow-800 dark:text-surface-100"
        >
          {text[i]}
        </span>,
      );
      lastIndex = i + 1;
      queryIndex++;
    }
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Highlights every query token occurrence (substring, case-insensitive). */
function highlightTokens(text: string, query: string): React.ReactNode {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return text;
  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(pattern);
  return parts.map((part, index) =>
    tokens.includes(part.toLowerCase()) ? (
      <span
        key={index}
        className="rounded bg-yellow-200 px-0.5 text-surface-900 dark:bg-yellow-800 dark:text-surface-100"
      >
        {part}
      </span>
    ) : (
      <React.Fragment key={index}>{part}</React.Fragment>
    ),
  );
}

/** Badge label for deep-search match sources (notes / tag / custom field). */
function matchBadge(result: SearchResult): string | null {
  if (result.matchedIn === 'notes') return '📝 Notes';
  if (result.matchedIn === 'tag') return result.matchSnippet || '🏷️ Tag';
  if (result.matchedIn === 'customField') return `🧩 ${result.matchedFieldLabel ?? 'Custom Field'}`;
  return null;
}

function flattenFolders(folders: Folder[]): Folder[] {
  const result: Folder[] = [];
  for (const folder of folders) {
    result.push(folder);
    if (folder.children) {
      result.push(...flattenFolders(folder.children));
    }
  }
  return result;
}

function toCommandResult(command: QuickFindCommand): SearchResult {
  return {
    type: 'command',
    id: command.id,
    title: command.titleKey,
    subtitle: command.subtitleKey ?? '',
    emoji: command.icon,
    data: command,
    command,
  };
}

interface ActiveOperatorPill {
  token: string;
  key: 'tag' | 'in' | 'has' | 'is' | 'url';
  value: string;
  negated: boolean;
}

interface OperatorSuggestion {
  token: string;
  label: string;
}

const HAS_OPERATOR_VALUES = ['2fa', 'notes', 'attachments', 'fields', 'password'];
const IS_OPERATOR_VALUES = ['fav', 'favorite', 'dormant'];
const OPERATOR_KEYS = ['tag', 'in', 'has', 'is', 'url'];

function describeOperatorToken(token: string): ActiveOperatorPill | null {
  const parsed = parseSearchQuery(token);
  if (!parsed.hasOperators) return null;
  const negated =
    parsed.excludeTags.length > 0 ||
    parsed.excludeFolders.length > 0 ||
    parsed.excludeUrls.length > 0 ||
    parsed.excludeHas.length > 0 ||
    parsed.excludeIs.length > 0;

  const tagValue = parsed.tags[0] ?? parsed.excludeTags[0];
  if (tagValue !== undefined) return { token, key: 'tag', value: tagValue, negated };
  const folderValue = parsed.folders[0] ?? parsed.excludeFolders[0];
  if (folderValue !== undefined) return { token, key: 'in', value: folderValue, negated };
  const urlValue = parsed.urls[0] ?? parsed.excludeUrls[0];
  if (urlValue !== undefined) return { token, key: 'url', value: urlValue, negated };
  const hasValue = parsed.has[0] ?? parsed.excludeHas[0];
  if (hasValue !== undefined) return { token, key: 'has', value: hasValue, negated };
  const isValue = parsed.is[0] ?? parsed.excludeIs[0];
  if (isValue !== undefined) return { token, key: 'is', value: isValue, negated };
  return null;
}

function quoteOperatorValue(value: string): string {
  let needsQuote = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === ' ' || ch === '\t' || ch === '"' || ch === "'") {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return value;
  return `"${value.replace(/"/g, '')}"`;
}

export default function QuickFind({
  onOpenPasswordGenerator,
  onCreateItemFromTemplate,
  onSwitchVault,
}: QuickFindProps = {}): React.ReactElement {
  const { quickFindOpen, setQuickFindOpen, setActiveView, setSelectedTagId } = useUIStore();
  const { folders, setSelectedFolder } = useFolderStore();
  const { setSelectedItem, loadItems, loadItemsByTag } = useItemStore();
  const { t } = useTranslation();
  const { showSuccess, showError } = useToast();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResult[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [tags, setTags] = useState<Tag[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const vaults = useAuthStore((state) => state.vaults);
  const activeVaultId = useAuthStore((state) => state.activeVaultId);

  const commandOnly = isCommandOnlyQuery(query);
  const isEmptyQuery = !query.trim();
  const parsedQuery = useMemo(
    () => (commandOnly ? null : parseSearchQuery(query)),
    [query, commandOnly],
  );

  const commands = useMemo(
    () => buildQuickFindCommands({ vaults, activeVaultId }),
    [vaults, activeVaultId],
  );

  useEffect(() => {
    if (quickFindOpen) {
      setQuery('');
      setResults(getPopularQuickCommands(commands).map(toCommandResult));
      setSelectedIndex(0);
      setTimeout(() => inputRef.current?.focus(), 50);
      void (async () => {
        try {
          if (window.electron?.tags?.getAll) {
            const allTags = await window.electron.tags.getAll();
            setTags(allTags);
          }
        } catch {
          // Tags might not be available
        }
      })();
    }
  }, [quickFindOpen, commands]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setQuickFindOpen(!quickFindOpen);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [quickFindOpen, setQuickFindOpen]);

  const search = useCallback(
    async (searchQuery: string) => {
      if (!searchQuery.trim()) {
        setResults(getPopularQuickCommands(commands).map(toCommandResult));
        setSelectedIndex(0);
        return;
      }

      // Command-Only Mode: prefix `>` skips all IPC calls.
      if (isCommandOnlyQuery(searchQuery)) {
        const matchedCommands = filterQuickFindCommands(
          commands,
          searchQuery,
          QUICK_FIND_CONFIG.MAX_VISIBLE_COMMANDS,
        );
        setResults(matchedCommands.map(toCommandResult));
        setSelectedIndex(0);
        return;
      }

      setIsLoading(true);
      try {
        const parsedSearch = parseSearchQuery(searchQuery);
        const hasOperators = parsedSearch.hasOperators;
        const searchResults: SearchResult[] = [];

        // Search folders (operators only filter items via the main process)
        if (!hasOperators) {
          const allFolders = flattenFolders(folders);
          for (const folder of allFolders) {
            if (fuzzyMatch(folder.name, searchQuery)) {
              searchResults.push({
                type: 'folder',
                id: folder.id,
                title: folder.name,
                subtitle: 'Folder',
                emoji: folder.emoji,
                data: folder,
              });
            }
          }
        }

        // Search items via IPC (deep search: notes/custom fields/tags
        // included, with match source + snippet from the main process)
        try {
          const itemsResult = await window.electron.items.search(searchQuery);
          const ipcItems = (itemsResult.data ?? []) as Array<{
            id: string;
            title: string;
            subtitle?: string;
            username?: string;
            url?: string;
            emoji: string | null;
            matchedIn?: SearchMatchSource;
            matchedFieldLabel?: string;
            matchSnippet?: string;
            hasPassword?: boolean;
            hasOtp?: boolean;
          }>;
          for (const item of ipcItems) {
            searchResults.push({
              type: 'item',
              id: item.id,
              title: item.title,
              subtitle: item.subtitle || item.username || item.url || 'Password',
              emoji: item.emoji,
              data: item as unknown as Item,
              matchedIn: item.matchedIn,
              matchedFieldLabel: item.matchedFieldLabel,
              matchSnippet: item.matchSnippet,
              username: item.username,
              hasPassword: item.hasPassword,
              hasOtp: item.hasOtp,
            });
          }
        } catch {
          // Search items might fail if DB is not ready
        }

        // Search tags
        if (!hasOperators) {
          if (tags.length === 0) {
            try {
              const allTags = await window.electron.tags.getAll();
              setTags(allTags);
            } catch {
              // Tags might not be available
            }
          }
          for (const tag of tags) {
            if (fuzzyMatch(tag.name, searchQuery)) {
              searchResults.push({
                type: 'tag',
                id: tag.id,
                title: tag.name,
                subtitle: 'Tag',
                emoji: null,
                data: tag,
              });
            }
          }
        }

        // Matching commands (max 3) appended at the bottom.
        if (!hasOperators) {
          const matchedCommands = filterQuickFindCommands(commands, searchQuery, 3);
          for (const command of matchedCommands) {
            searchResults.push(toCommandResult(command));
          }
        }

        setResults(searchResults);
        setSelectedIndex(0);
      } finally {
        setIsLoading(false);
      }
    },
    [folders, tags, commands],
  );

  useEffect(() => {
    const timer = setTimeout(() => search(query), 150);
    return () => clearTimeout(timer);
  }, [query, search]);

  const activeOperatorPills = useMemo(() => {
    if (!parsedQuery?.hasOperators) return [];
    const pills: ActiveOperatorPill[] = [];
    for (const token of tokenizeSearchQuery(query)) {
      const pill = describeOperatorToken(token);
      if (pill) pills.push(pill);
    }
    return pills;
  }, [query, parsedQuery]);

  const operatorSuggestions = useMemo((): OperatorSuggestion[] => {
    if (commandOnly) return [];
    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0) {
      return [
        { token: 'tag:', label: t('quickFind.operators.chipTag') },
        { token: 'in:', label: t('quickFind.operators.chipIn') },
        { token: 'has:2fa', label: t('quickFind.operators.chipHas2fa') },
        { token: 'has:notes', label: t('quickFind.operators.chipHasNotes') },
        { token: 'has:attachments', label: t('quickFind.operators.chipHasAttachments') },
        { token: 'is:fav', label: t('quickFind.operators.chipIsFav') },
        { token: 'is:dormant', label: t('quickFind.operators.chipIsDormant') },
      ];
    }
    if (/\s$/.test(query)) return [];

    const tokens = tokenizeSearchQuery(trimmedQuery);
    const lastToken = tokens[tokens.length - 1] ?? '';
    let negatedPrefix = '';
    let body = lastToken;
    if (body.startsWith('-')) {
      negatedPrefix = '-';
      body = body.slice(1);
    }
    const lowerBody = body.toLowerCase();
    const colonIndex = lowerBody.indexOf(':');
    if (colonIndex === -1) {
      if (lowerBody.length === 0) return [];
      return OPERATOR_KEYS.filter((key) => key.startsWith(lowerBody)).map((key) => ({
        token: `${negatedPrefix}${key}:`,
        label: `${negatedPrefix}${key}:`,
      }));
    }

    const key = lowerBody.slice(0, colonIndex);
    const rawPartial = body.slice(colonIndex + 1);
    const partial = rawPartial.replace(/^["']/, '').toLowerCase();

    if (key === 'has') {
      return HAS_OPERATOR_VALUES.filter((value) => value.startsWith(partial)).map((value) => ({
        token: `${negatedPrefix}has:${value}`,
        label: `${negatedPrefix}has:${value}`,
      }));
    }
    if (key === 'is') {
      return IS_OPERATOR_VALUES.filter((value) => value.startsWith(partial)).map((value) => ({
        token: `${negatedPrefix}is:${value}`,
        label: `${negatedPrefix}is:${value}`,
      }));
    }
    if (key === 'tag') {
      return tags
        .filter((tag) => tag.name.toLowerCase().includes(partial))
        .slice(0, 6)
        .map((tag) => ({
          token: `${negatedPrefix}tag:${quoteOperatorValue(tag.name)}`,
          label: `${negatedPrefix}tag:${tag.name}`,
        }));
    }
    if (key === 'in') {
      return flattenFolders(folders)
        .filter((folder) => folder.name.toLowerCase().includes(partial))
        .slice(0, 6)
        .map((folder) => ({
          token: `${negatedPrefix}in:${quoteOperatorValue(folder.name)}`,
          label: `${negatedPrefix}in:${folder.name}`,
        }));
    }
    if (key === 'url') {
      return partial.length === 0
        ? [{ token: `${negatedPrefix}url:`, label: `${negatedPrefix}url:` }]
        : [];
    }
    return [];
  }, [commandOnly, folders, query, t, tags]);

  const applyOperatorSuggestion = useCallback(
    (token: string) => {
      const trimmed = query.trim();
      if (trimmed.length === 0) {
        setQuery(`${token} `);
        inputRef.current?.focus();
        return;
      }
      const tokens = tokenizeSearchQuery(trimmed);
      const endsWithSpace = query.length > query.trimEnd().length;
      if (endsWithSpace || tokens.length === 0) {
        setQuery(`${trimmed} ${token} `);
      } else {
        setQuery(`${[...tokens.slice(0, -1), token].join(' ')} `);
      }
      inputRef.current?.focus();
    },
    [query],
  );

  const quickCopy = useCallback(
    async (result: SearchResult, field: QuickCopyField) => {
      if (!result || result.type !== 'item') return;
      try {
        if (!window.electron?.items?.quickCopy) {
          showError(t('quickFind.quickCopy.failed'));
          return;
        }
        const response = await window.electron.items.quickCopy(result.id, field);
        if (!response.success || !response.data) {
          showError(t('quickFind.quickCopy.failed'));
          return;
        }
        const seconds = response.data.autoClearSeconds;
        const label = t(`quickFind.quickCopy.${field}`);
        const message =
          seconds > 0
            ? t('quickFind.quickCopy.copiedWithClear', { label, seconds })
            : t('quickFind.quickCopy.copied', { label });
        showSuccess(message, seconds > 0 ? seconds * 1000 : 4000);
        setQuickFindOpen(false);
      } catch {
        showError(t('quickFind.quickCopy.failed'));
      }
    },
    [setQuickFindOpen, showError, showSuccess, t],
  );

  const executeCommand = useCallback(
    async (command: QuickFindCommand) => {
      const action = command.action;
      switch (action.type) {
        case 'navigate':
          if (action.view === 'favorites') {
            await useItemStore.getState().loadFavorites();
          }
          setActiveView(action.view);
          break;
        case 'create_item':
          await onCreateItemFromTemplate?.(action.templateId);
          break;
        case 'lock_vault':
          await useAuthStore.getState().lock();
          break;
        case 'open_password_generator':
          onOpenPasswordGenerator?.();
          break;
        case 'create_backup': {
          try {
            const response = await window.electron.backup.createNow();
            if (response?.success) {
              showSuccess(t('quickFind.commands.backupSuccess'));
            } else {
              showError(t('quickFind.commands.backupFailed'));
            }
          } catch {
            showError(t('quickFind.commands.backupFailed'));
          }
          break;
        }
        case 'toggle_theme': {
          const currentTheme = useSettingsStore.getState().settings.theme;
          await useSettingsStore
            .getState()
            .updateSetting('theme', currentTheme === 'dark' ? 'light' : 'dark');
          break;
        }
        case 'switch_vault':
          if (onSwitchVault) {
            await onSwitchVault(action.vaultId);
          } else {
            useAuthStore.getState().setSelectedVaultId(action.vaultId);
            await useAuthStore.getState().lock();
          }
          break;
      }
    },
    [
      onCreateItemFromTemplate,
      onOpenPasswordGenerator,
      onSwitchVault,
      setActiveView,
      showError,
      showSuccess,
      t,
    ],
  );

  const handleSelect = useCallback(
    (result: SearchResult) => {
      setQuickFindOpen(false);
      if (result.type === 'command' && result.command) {
        void executeCommand(result.command);
      } else if (result.type === 'folder') {
        setSelectedFolder(result.id);
        loadItems(result.id);
        setActiveView('folder');
      } else if (result.type === 'item') {
        setSelectedItem(result.id);
        setActiveView('item');
      } else if (result.type === 'tag') {
        setSelectedTagId(result.id);
        void loadItemsByTag(result.id);
        setActiveView('tag');
      }
    },
    [
      setQuickFindOpen,
      executeCommand,
      setSelectedFolder,
      loadItems,
      setActiveView,
      setSelectedItem,
      setSelectedTagId,
      loadItemsByTag,
    ],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setQuickFindOpen(false);
        return;
      }
      if (e.key === 'Tab' && operatorSuggestions.length > 0) {
        e.preventDefault();
        applyOperatorSuggestion(operatorSuggestions[0].token);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((prev) => Math.min(prev + 1, results.length - 1));
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (e.key === 'Enter' && results[selectedIndex]) {
        e.preventDefault();
        handleSelect(results[selectedIndex]);
        return;
      }

      // Inline quick-copy shortcuts for the selected item result.
      if ((e.metaKey || e.ctrlKey) && results[selectedIndex]?.type === 'item') {
        const selected = results[selectedIndex];
        const key = e.key.toLowerCase();
        if (key === 'u' && selected.username) {
          e.preventDefault();
          void quickCopy(selected, 'username');
        } else if (key === 't' && selected.hasOtp) {
          e.preventDefault();
          void quickCopy(selected, 'otp');
        } else if (key === 'c' && selected.hasPassword) {
          const input = inputRef.current;
          const hasSelection =
            !!input &&
            input.selectionStart !== null &&
            input.selectionEnd !== null &&
            input.selectionStart !== input.selectionEnd;
          if (!hasSelection) {
            e.preventDefault();
            void quickCopy(selected, 'password');
          }
        }
      }
    },
    [
      results,
      selectedIndex,
      setQuickFindOpen,
      handleSelect,
      quickCopy,
      operatorSuggestions,
      applyOperatorSuggestion,
    ],
  );

  useEffect(() => {
    if (listRef.current) {
      const selectedEl = listRef.current.querySelector<HTMLElement>(
        `[data-result-index="${selectedIndex}"]`,
      );
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  const sections = useMemo(() => {
    const foldersResult = results.filter((r) => r.type === 'folder');
    const itemsResult = results.filter((r) => r.type === 'item');
    const tagsResult = results.filter((r) => r.type === 'tag');
    const commandsResult = results.filter((r) => r.type === 'command');
    return {
      folders: foldersResult,
      items: itemsResult,
      tags: tagsResult,
      commands: commandsResult,
    };
  }, [results]);

  const displayCommandQuery = commandOnly ? stripCommandPrefix(query) : query.trim();

  const resolveCommandTitle = (result: SearchResult): string => {
    if (!result.command) return result.title;
    return t(result.command.titleKey, result.command.titleParams);
  };

  const resolveCommandSubtitle = (result: SearchResult): string => {
    if (!result.command) return result.subtitle;
    const subtitle = result.command.subtitleKey ? t(result.command.subtitleKey) : '';
    return `${t(`quickFind.commands.categories.${result.command.category}`)}${
      subtitle ? ` · ${subtitle}` : ''
    }`;
  };

  return (
    <Modal
      isOpen={quickFindOpen}
      onClose={() => setQuickFindOpen(false)}
      position="top"
      className="max-w-xl"
      ariaLabel="Quick Find"
    >
      <div onKeyDown={handleKeyDown}>
        {/* Search input */}
        <div className="flex items-center border-b border-surface-200 dark:border-surface-700">
          {commandOnly ? (
            <span className="ml-5 flex h-5 w-5 shrink-0 items-center justify-center font-mono text-sm font-semibold text-accent-500">
              &gt;
            </span>
          ) : (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="ml-5 h-5 w-5 shrink-0 text-surface-400 dark:text-surface-500"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth={2}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
          )}
          <input
            ref={inputRef}
            className="notion-quick-find-input"
            placeholder="Search folders, items, tags..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {isLoading && (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="mr-5 h-5 w-5 shrink-0 animate-spin text-surface-400 dark:text-surface-500"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                className="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                strokeWidth="4"
              />
              <path
                className="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
              />
            </svg>
          )}
        </div>

        {/* Active operator filter pills */}
        {!commandOnly && activeOperatorPills.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-surface-200 px-5 py-2 dark:border-surface-700">
            {activeOperatorPills.map((pill, index) => (
              <span
                key={`${pill.token}-${index}`}
                className="inline-flex items-center gap-1 rounded-full bg-accent-50 px-2 py-0.5 text-xs text-accent-700 dark:bg-accent-900/30 dark:text-accent-300"
              >
                <span className="font-mono">
                  {`${pill.negated ? '-' : ''}${t(`quickFind.operators.key.${pill.key}`)}: ${pill.value}`}
                </span>
                <button
                  type="button"
                  aria-label={t('quickFind.operators.remove')}
                  title={t('quickFind.operators.remove')}
                  className="rounded-full px-0.5 leading-none hover:bg-accent-100 dark:hover:bg-accent-800/50"
                  onClick={() => setQuery(removeOperatorFromQuery(query, pill.token))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Operator hint / autocomplete */}
        {!commandOnly && operatorSuggestions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-b border-surface-200 px-5 py-2 dark:border-surface-700">
            <span className="mr-1 text-xs text-surface-400 dark:text-surface-500">
              {isEmptyQuery ? t('quickFind.operators.hint') : t('quickFind.operators.suggestions')}
            </span>
            {operatorSuggestions.map((suggestion) => (
              <button
                key={suggestion.token}
                type="button"
                className="rounded-full bg-surface-100 px-2 py-0.5 font-mono text-[11px] text-surface-600 transition-colors hover:bg-accent-100 hover:text-accent-700 dark:bg-surface-800 dark:text-surface-300 dark:hover:bg-accent-900/40 dark:hover:text-accent-300"
                onClick={() => applyOperatorSuggestion(suggestion.token)}
              >
                {suggestion.label}
              </button>
            ))}
          </div>
        )}

        {/* Results */}
        <div ref={listRef} className="notion-scrollbar max-h-[400px] overflow-y-auto">
          {results.length === 0 && query.trim() && !isLoading && (
            <div className="px-5 py-8 text-center">
              <p className="text-sm text-surface-500 dark:text-surface-400">
                No results found for "{query}"
              </p>
            </div>
          )}

          {results.length === 0 && !query.trim() && (
            <div className="px-5 py-8 text-center">
              <p className="text-sm text-surface-500 dark:text-surface-400">
                Type to search across folders, items, and tags...
              </p>
              <div className="mt-4 flex items-center justify-center gap-4 text-xs text-surface-400 dark:text-surface-500">
                <span className="flex items-center gap-1">
                  <kbd className="rounded bg-surface-100 px-1.5 py-0.5 font-mono dark:bg-surface-800">
                    ↑↓
                  </kbd>
                  Navigate
                </span>
                <span className="flex items-center gap-1">
                  <kbd className="rounded bg-surface-100 px-1.5 py-0.5 font-mono dark:bg-surface-800">
                    ↵
                  </kbd>
                  Select
                </span>
                <span className="flex items-center gap-1">
                  <kbd className="rounded bg-surface-100 px-1.5 py-0.5 font-mono dark:bg-surface-800">
                    Esc
                  </kbd>
                  Close
                </span>
              </div>
            </div>
          )}

          {/* Folders section */}
          {sections.folders.length > 0 && (
            <div>
              <div className="px-5 py-2 text-xs font-medium uppercase tracking-wider text-surface-400 dark:text-surface-500">
                Folders
              </div>
              {sections.folders.map((result) => {
                const globalIndex = results.indexOf(result);
                return (
                  <button
                    key={`folder-${result.id}`}
                    data-result-index={globalIndex}
                    className={`flex w-full items-center gap-3 px-5 py-2.5 text-left transition-colors ${
                      globalIndex === selectedIndex
                        ? 'bg-accent-50 dark:bg-accent-900/20'
                        : 'hover:bg-surface-50 dark:hover:bg-surface-800/50'
                    }`}
                    onClick={() => handleSelect(result)}
                    onMouseEnter={() => setSelectedIndex(globalIndex)}
                  >
                    <span className="shrink-0 text-lg">{result.emoji || '📁'}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-surface-800 dark:text-surface-200">
                        {highlightFuzzy(result.title, query)}
                      </p>
                      <p className="text-xs text-surface-500 dark:text-surface-400">
                        {result.subtitle}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Items section */}
          {sections.items.length > 0 && (
            <div>
              <div className="px-5 py-2 text-xs font-medium uppercase tracking-wider text-surface-400 dark:text-surface-500">
                Items
              </div>
              {sections.items.map((result) => {
                const globalIndex = results.indexOf(result);
                const isSelected = globalIndex === selectedIndex;
                return (
                  <div
                    key={`item-${result.id}`}
                    role="button"
                    tabIndex={-1}
                    data-result-index={globalIndex}
                    className={`group flex w-full cursor-pointer items-center gap-3 px-5 py-2.5 text-left transition-colors ${
                      isSelected
                        ? 'bg-accent-50 dark:bg-accent-900/20'
                        : 'hover:bg-surface-50 dark:hover:bg-surface-800/50'
                    }`}
                    onClick={() => handleSelect(result)}
                    onMouseEnter={() => setSelectedIndex(globalIndex)}
                  >
                    <span className="shrink-0 text-lg">{result.emoji || '🔑'}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-surface-800 dark:text-surface-200">
                        {highlightFuzzy(result.title, query)}
                      </p>
                      <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                        {highlightFuzzy(result.subtitle, query)}
                      </p>
                      {(result.matchedIn === 'notes' || result.matchedIn === 'customField') &&
                        result.matchSnippet && (
                          <p className="truncate text-xs text-surface-400 dark:text-surface-500">
                            {highlightTokens(result.matchSnippet, query)}
                          </p>
                        )}
                    </div>
                    <div
                      className={`flex shrink-0 items-center gap-1 transition-opacity ${
                        isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                      }`}
                    >
                      {result.username && (
                        <button
                          type="button"
                          title={t('quickFind.quickCopy.copyUsername')}
                          aria-label={t('quickFind.quickCopy.copyUsername')}
                          className="rounded px-1.5 py-1 text-xs hover:bg-surface-200 dark:hover:bg-surface-700"
                          onClick={(e) => {
                            e.stopPropagation();
                            void quickCopy(result, 'username');
                          }}
                        >
                          👤
                        </button>
                      )}
                      {result.hasPassword && (
                        <button
                          type="button"
                          title={t('quickFind.quickCopy.copyPassword')}
                          aria-label={t('quickFind.quickCopy.copyPassword')}
                          className="rounded px-1.5 py-1 text-xs hover:bg-surface-200 dark:hover:bg-surface-700"
                          onClick={(e) => {
                            e.stopPropagation();
                            void quickCopy(result, 'password');
                          }}
                        >
                          🔑
                        </button>
                      )}
                      {result.hasOtp && (
                        <button
                          type="button"
                          title={t('quickFind.quickCopy.copyOtp')}
                          aria-label={t('quickFind.quickCopy.copyOtp')}
                          className="rounded px-1.5 py-1 text-xs hover:bg-surface-200 dark:hover:bg-surface-700"
                          onClick={(e) => {
                            e.stopPropagation();
                            void quickCopy(result, 'otp');
                          }}
                        >
                          🔢
                        </button>
                      )}
                    </div>
                    {matchBadge(result) && (
                      <span className="shrink-0 rounded-full bg-surface-100 px-2 py-0.5 text-[10px] font-medium text-surface-600 dark:bg-surface-700 dark:text-surface-300">
                        {matchBadge(result)}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Tags section */}
          {sections.tags.length > 0 && (
            <div>
              <div className="px-5 py-2 text-xs font-medium uppercase tracking-wider text-surface-400 dark:text-surface-500">
                Tags
              </div>
              {sections.tags.map((result) => {
                const globalIndex = results.indexOf(result);
                const tag = result.data as Tag;
                return (
                  <button
                    key={`tag-${result.id}`}
                    data-result-index={globalIndex}
                    className={`flex w-full items-center gap-3 px-5 py-2.5 text-left transition-colors ${
                      globalIndex === selectedIndex
                        ? 'bg-accent-50 dark:bg-accent-900/20'
                        : 'hover:bg-surface-50 dark:hover:bg-surface-800/50'
                    }`}
                    onClick={() => handleSelect(result)}
                    onMouseEnter={() => setSelectedIndex(globalIndex)}
                  >
                    <span
                      className="h-3 w-3 shrink-0 rounded-full"
                      style={{ backgroundColor: tag.color || '#6366f1' }}
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-surface-800 dark:text-surface-200">
                        {highlightFuzzy(result.title, query)}
                      </p>
                      <p className="text-xs text-surface-500 dark:text-surface-400">
                        {result.subtitle}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          {/* Commands section */}
          {sections.commands.length > 0 && (
            <div>
              <div className="flex items-center justify-between px-5 py-2 text-xs font-medium uppercase tracking-wider text-surface-400 dark:text-surface-500">
                <span>
                  {isEmptyQuery ? t('quickFind.commands.popular') : t('quickFind.commands.section')}
                </span>
                {isEmptyQuery && (
                  <span className="normal-case tracking-normal text-surface-400 dark:text-surface-500">
                    {t('quickFind.commands.hint')}
                  </span>
                )}
              </div>
              {sections.commands.map((result) => {
                const globalIndex = results.indexOf(result);
                const title = resolveCommandTitle(result);
                const subtitle = resolveCommandSubtitle(result);
                return (
                  <button
                    key={`command-${result.id}`}
                    data-result-index={globalIndex}
                    className={`flex w-full items-center gap-3 px-5 py-2.5 text-left transition-colors ${
                      globalIndex === selectedIndex
                        ? 'bg-accent-50 dark:bg-accent-900/20'
                        : 'hover:bg-surface-50 dark:hover:bg-surface-800/50'
                    }`}
                    onClick={() => handleSelect(result)}
                    onMouseEnter={() => setSelectedIndex(globalIndex)}
                  >
                    <span className="shrink-0 text-lg">{result.emoji || '⚡'}</span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-surface-800 dark:text-surface-200">
                        {highlightTokens(title, displayCommandQuery)}
                      </p>
                      <p className="truncate text-xs text-surface-500 dark:text-surface-400">
                        {subtitle}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer hint */}
        <div className="flex items-center justify-between border-t border-surface-200 px-5 py-2.5 text-xs text-surface-400 dark:border-surface-700 dark:text-surface-500">
          <span>
            {results.length} result{results.length !== 1 ? 's' : ''}
          </span>
          <span className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <kbd className="rounded bg-surface-100 px-1 py-0.5 font-mono dark:bg-surface-800">
                {QUICK_FIND_CONFIG.COMMAND_PREFIX}
              </kbd>
              {t('quickFind.commands.section')}
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded bg-surface-100 px-1 py-0.5 font-mono dark:bg-surface-800">
                ↑↓
              </kbd>
              Navigate
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded bg-surface-100 px-1 py-0.5 font-mono dark:bg-surface-800">
                ↵
              </kbd>
              Open
            </span>
          </span>
        </div>
      </div>
    </Modal>
  );
}
