// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { QUICK_FIND_CONFIG } from '../../../src/shared/constants';
import type { VaultRegistryEntry } from '../../../src/shared/types';
import {
  buildQuickFindCommands,
  filterQuickFindCommands,
  getPopularQuickCommands,
  isCommandOnlyQuery,
  stripCommandPrefix,
} from '../../../src/renderer/utils/quickFindCommands';

function makeVault(id: string, name: string): VaultRegistryEntry {
  return {
    id,
    name,
    storageMode: 'managed',
    createdAt: 1,
    lastOpenedAt: 1,
  } as VaultRegistryEntry;
}

describe('quickFindCommands (Fase 1)', () => {
  it('detects and strips the `>` command prefix', () => {
    expect(QUICK_FIND_CONFIG.COMMAND_PREFIX).toBe('>');
    expect(isCommandOnlyQuery('>lock')).toBe(true);
    expect(isCommandOnlyQuery('  >lock')).toBe(true);
    expect(isCommandOnlyQuery('lock')).toBe(false);
    expect(stripCommandPrefix('>lock vault')).toBe('lock vault');
    expect(stripCommandPrefix('  >  theme ')).toBe('theme');
    expect(stripCommandPrefix('plain query')).toBe('plain query');
  });

  it('builds all static navigation, action, and template commands', () => {
    const commands = buildQuickFindCommands();
    const ids = commands.map((command) => command.id);

    expect(ids).toEqual(
      expect.arrayContaining([
        'nav.home',
        'nav.favorites',
        'nav.authenticator',
        'nav.health',
        'nav.trash',
        'nav.settings',
        'action.lockVault',
        'action.generatePassword',
        'action.createBackup',
        'action.toggleTheme',
        'action.newItem.login',
        'action.newItem.api-key',
        'action.newItem.card',
        'action.newItem.recovery-codes',
        'action.newItem.server-db',
        'action.newItem.secure-note',
      ]),
    );
    // No dynamic switch-vault command when there is only one vault / none.
    expect(commands.some((command) => command.category === 'vault')).toBe(false);
  });

  it('adds dynamic switch-vault commands only for non-active vaults', () => {
    const vaults = [makeVault('vault-a', 'Personal'), makeVault('vault-b', 'Work')];

    const single = buildQuickFindCommands({ vaults: [vaults[0]], activeVaultId: 'vault-a' });
    expect(single.some((command) => command.category === 'vault')).toBe(false);

    const multi = buildQuickFindCommands({ vaults, activeVaultId: 'vault-a' });
    const vaultCommands = multi.filter((command) => command.category === 'vault');
    expect(vaultCommands).toHaveLength(1);
    expect(vaultCommands[0].id).toBe('action.switchVault.vault-b');
    expect(vaultCommands[0].action).toEqual({
      type: 'switch_vault',
      vaultId: 'vault-b',
      vaultName: 'Work',
    });
    expect(vaultCommands[0].titleParams).toEqual({ name: 'Work' });
  });

  it('filters commands by EN keywords', () => {
    const commands = buildQuickFindCommands();

    const lock = filterQuickFindCommands(commands, 'lock vault');
    expect(lock.some((command) => command.id === 'action.lockVault')).toBe(true);

    const generator = filterQuickFindCommands(commands, 'generate password');
    expect(generator[0]?.id).toBe('action.generatePassword');

    const backup = filterQuickFindCommands(commands, '>backup');
    expect(backup.some((command) => command.id === 'action.createBackup')).toBe(true);

    const newCard = filterQuickFindCommands(commands, '>new card');
    expect(newCard.some((command) => command.id === 'action.newItem.card')).toBe(true);
  });

  it('filters commands by Indonesian aliases and localized labels', () => {
    const commands = buildQuickFindCommands();

    expect(
      filterQuickFindCommands(commands, 'kunci vault').some(
        (command) => command.id === 'action.lockVault',
      ),
    ).toBe(true);
    expect(
      filterQuickFindCommands(commands, 'tema').some(
        (command) => command.id === 'action.toggleTheme',
      ),
    ).toBe(true);
    expect(
      filterQuickFindCommands(commands, 'kartu kredit').some(
        (command) => command.id === 'action.newItem.card',
      ),
    ).toBe(true);

    const multiVaultCommands = buildQuickFindCommands({
      vaults: [makeVault('vault-a', 'Personal'), makeVault('vault-b', 'Work')],
      activeVaultId: 'vault-a',
    });
    expect(
      filterQuickFindCommands(multiVaultCommands, 'pindah vault').some(
        (command) => command.id === 'action.switchVault.vault-b',
      ),
    ).toBe(true);
  });

  it('respects the limit and MAX_VISIBLE_COMMANDS cap', () => {
    const commands = buildQuickFindCommands();

    expect(filterQuickFindCommands(commands, '', 3)).toHaveLength(3);
    expect(filterQuickFindCommands(commands, '', 1000).length).toBeLessThanOrEqual(
      QUICK_FIND_CONFIG.MAX_VISIBLE_COMMANDS,
    );
    expect(QUICK_FIND_CONFIG.MAX_VISIBLE_COMMANDS).toBe(12);
  });

  it('returns at most six popular commands that exist in the registry', () => {
    const commands = buildQuickFindCommands();
    const popular = getPopularQuickCommands(commands);

    expect(popular.length).toBeGreaterThan(0);
    expect(popular.length).toBeLessThanOrEqual(6);
    for (const command of popular) {
      expect(commands).toContain(command);
    }
  });
});
