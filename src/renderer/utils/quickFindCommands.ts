import { QUICK_FIND_CONFIG } from '../../shared/constants';
import type { VaultRegistryEntry } from '../../shared/types';
import { ITEM_TEMPLATES, type ItemTemplateId } from './customFieldPresets';
import { t as translate } from '../i18n/useTranslation';

export type QuickFindCommandCategory = 'navigation' | 'actions' | 'create' | 'vault';

export type QuickFindCommandAction =
  | {
      type: 'navigate';
      view: 'home' | 'favorites' | 'authenticator' | 'health' | 'trash' | 'settings';
    }
  | { type: 'create_item'; templateId: ItemTemplateId }
  | { type: 'lock_vault' }
  | { type: 'open_password_generator' }
  | { type: 'create_backup' }
  | { type: 'toggle_theme' }
  | { type: 'switch_vault'; vaultId: string; vaultName: string };

export interface QuickFindCommand {
  id: string;
  category: QuickFindCommandCategory;
  titleKey: string;
  subtitleKey?: string;
  titleParams?: Record<string, string | number>;
  keywords: string[];
  icon: string;
  action: QuickFindCommandAction;
}

export interface BuildQuickFindCommandsOptions {
  vaults?: VaultRegistryEntry[];
  activeVaultId?: string | null;
}

const TEMPLATE_TITLE_KEYS: Record<ItemTemplateId, string> = {
  login: 'quickFind.commands.newLogin',
  'api-key': 'quickFind.commands.newApiKey',
  card: 'quickFind.commands.newCard',
  'recovery-codes': 'quickFind.commands.newRecoveryCodes',
  'server-db': 'quickFind.commands.newServerDb',
  'secure-note': 'quickFind.commands.newSecureNote',
};

const TEMPLATE_KEYWORDS: Record<ItemTemplateId, string[]> = {
  login: ['new login', 'login', 'password', 'credential', 'baru', 'kata sandi', 'kredensial'],
  'api-key': ['api', 'api key', 'key', 'developer', 'token', 'kunci api', 'kunci'],
  card: ['card', 'credit card', 'debit', 'payment', 'kartu', 'kartu kredit'],
  'recovery-codes': ['recovery', 'recovery codes', 'backup codes', 'pemulihan', 'kode pemulihan'],
  'server-db': ['server', 'database', 'db', 'ssh', 'host', 'server db'],
  'secure-note': ['note', 'secure note', 'notes', 'catatan', 'catatan aman'],
};

const POPULAR_COMMAND_IDS = [
  'action.newItem.login',
  'nav.authenticator',
  'nav.health',
  'action.generatePassword',
  'action.createBackup',
  'action.lockVault',
] as const;

/** Command statis (navigasi, aksi cepat, template item). */
function buildStaticCommands(): QuickFindCommand[] {
  const navigation: QuickFindCommand[] = [
    {
      id: 'nav.home',
      category: 'navigation',
      titleKey: 'quickFind.commands.nav.home',
      keywords: ['home', 'dashboard', 'beranda', 'utama', 'awal'],
      icon: '🏠',
      action: { type: 'navigate', view: 'home' },
    },
    {
      id: 'nav.favorites',
      category: 'navigation',
      titleKey: 'quickFind.commands.nav.favorites',
      keywords: ['favorites', 'favourite', 'starred', 'favorit', 'bintang'],
      icon: '⭐',
      action: { type: 'navigate', view: 'favorites' },
    },
    {
      id: 'nav.authenticator',
      category: 'navigation',
      titleKey: 'quickFind.commands.nav.authenticator',
      keywords: ['authenticator', '2fa', 'totp', 'otp', 'autentikator', 'kode'],
      icon: '🔐',
      action: { type: 'navigate', view: 'authenticator' },
    },
    {
      id: 'nav.health',
      category: 'navigation',
      titleKey: 'quickFind.commands.nav.health',
      keywords: [
        'health',
        'password health',
        'security',
        'kesehatan',
        'keamanan',
        'lemah',
        'audit',
      ],
      icon: '🩺',
      action: { type: 'navigate', view: 'health' },
    },
    {
      id: 'nav.trash',
      category: 'navigation',
      titleKey: 'quickFind.commands.nav.trash',
      keywords: ['trash', 'deleted', 'sampah', 'terhapus', 'tempat sampah'],
      icon: '🗑️',
      action: { type: 'navigate', view: 'trash' },
    },
    {
      id: 'nav.settings',
      category: 'navigation',
      titleKey: 'quickFind.commands.nav.settings',
      keywords: ['settings', 'preferences', 'pengaturan', 'setelan', 'opsi'],
      icon: '⚙️',
      action: { type: 'navigate', view: 'settings' },
    },
  ];

  const actions: QuickFindCommand[] = [
    {
      id: 'action.lockVault',
      category: 'actions',
      titleKey: 'quickFind.commands.lockVault',
      keywords: ['lock', 'lock vault', 'kunci', 'kunci vault', 'keluar'],
      icon: '🔒',
      action: { type: 'lock_vault' },
    },
    {
      id: 'action.generatePassword',
      category: 'actions',
      titleKey: 'quickFind.commands.generatePassword',
      keywords: [
        'generate',
        'password',
        'generator',
        'generate password',
        'kata sandi',
        'buat kata sandi',
      ],
      icon: '🎲',
      action: { type: 'open_password_generator' },
    },
    {
      id: 'action.createBackup',
      category: 'actions',
      titleKey: 'quickFind.commands.createBackup',
      keywords: ['backup', 'create backup', 'snapshot', 'cadangan', 'buat cadangan'],
      icon: '💾',
      action: { type: 'create_backup' },
    },
    {
      id: 'action.toggleTheme',
      category: 'actions',
      titleKey: 'quickFind.commands.toggleTheme',
      keywords: ['theme', 'dark', 'light', 'appearance', 'tema', 'gelap', 'terang', 'tampilan'],
      icon: '🌓',
      action: { type: 'toggle_theme' },
    },
  ];

  const templates: QuickFindCommand[] = ITEM_TEMPLATES.map((template) => ({
    id: `action.newItem.${template.id}`,
    category: 'create',
    titleKey: TEMPLATE_TITLE_KEYS[template.id],
    subtitleKey: template.nameKey,
    keywords: [template.id, template.emoji, ...TEMPLATE_KEYWORDS[template.id]],
    icon: template.emoji,
    action: { type: 'create_item', templateId: template.id },
  }));

  return [...navigation, ...actions, ...templates];
}

/**
 * Membangun daftar command lengkap (termasuk command dinamis switch vault
 * bila tersedia lebih dari satu vault).
 */
export function buildQuickFindCommands(
  options: BuildQuickFindCommandsOptions = {},
): QuickFindCommand[] {
  const { vaults = [], activeVaultId = null } = options;
  const commands = buildStaticCommands();

  if (vaults.length > 1) {
    for (const vault of vaults) {
      if (vault.id === activeVaultId) continue;
      commands.push({
        id: `action.switchVault.${vault.id}`,
        category: 'vault',
        titleKey: 'quickFind.commands.switchVaultTo',
        subtitleKey: 'quickFind.commands.switchVaultSubtitle',
        titleParams: { name: vault.name },
        keywords: ['switch', 'vault', 'pindah', 'ganti', 'vault', vault.name.toLowerCase()],
        icon: '🔁',
        action: { type: 'switch_vault', vaultId: vault.id, vaultName: vault.name },
      });
    }
  }

  return commands;
}

function fuzzySubsequence(haystack: string, needle: string): boolean {
  if (!needle) return true;
  let index = 0;
  for (let i = 0; i < haystack.length && index < needle.length; i++) {
    if (haystack[i] === needle[index]) index++;
  }
  return index === needle.length;
}

/** Menghapus prefix `>` dan whitespace di awal query. */
export function stripCommandPrefix(query: string): string {
  const trimmed = query.trimStart();
  if (trimmed.startsWith(QUICK_FIND_CONFIG.COMMAND_PREFIX)) {
    return trimmed.slice(QUICK_FIND_CONFIG.COMMAND_PREFIX.length).trim();
  }
  return trimmed.trim();
}

/** True bila query diawali prefix Command-Only (`>`). */
export function isCommandOnlyQuery(query: string): boolean {
  return query.trimStart().startsWith(QUICK_FIND_CONFIG.COMMAND_PREFIX);
}

/**
 * Memfilter command berdasarkan label terlokalisasi (title + subtitle),
 * alias keyword EN/ID, dan id. Matching per token bersifat substring atau
 * fuzzy subsequence; seluruh token harus cocok (AND semantics).
 */
export function filterQuickFindCommands(
  commands: readonly QuickFindCommand[],
  query: string,
  limit: number = QUICK_FIND_CONFIG.MAX_VISIBLE_COMMANDS,
): QuickFindCommand[] {
  const cappedLimit = Math.max(0, Math.min(limit, QUICK_FIND_CONFIG.MAX_VISIBLE_COMMANDS));
  const effectiveQuery = stripCommandPrefix(query).toLowerCase();
  if (!effectiveQuery) {
    return commands.slice(0, cappedLimit);
  }

  const tokens = effectiveQuery.split(/\s+/).filter((token) => token.length > 0);

  const matched = commands.filter((command) => {
    const title = translate(command.titleKey, command.titleParams).toLowerCase();
    const subtitle = command.subtitleKey ? translate(command.subtitleKey).toLowerCase() : '';
    const haystack = [title, subtitle, command.id.toLowerCase(), ...command.keywords]
      .join(' ')
      .toLowerCase();

    return tokens.every((token) => haystack.includes(token) || fuzzySubsequence(haystack, token));
  });

  return matched.slice(0, cappedLimit);
}

/** Ringkasan command populer untuk tampilan query kosong (maks. 6). */
export function getPopularQuickCommands(commands: readonly QuickFindCommand[]): QuickFindCommand[] {
  const byId = new Map(commands.map((command) => [command.id, command]));
  const popular: QuickFindCommand[] = [];
  for (const id of POPULAR_COMMAND_IDS) {
    const command = byId.get(id);
    if (command) popular.push(command);
  }
  return popular;
}
