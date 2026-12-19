/**
 * IPC Handlers for Quick Picker
 *
 * Provides IPC channels for the quick picker overlay to:
 * - Search vault items with fuzzy matching
 * - Perform actions on items (copy username, password, OTP, open URL)
 * - Control overlay visibility
 *
 * @module ipc/quickPickerHandlers
 */

import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/ipcChannels';
import {
  handleQuickPickerSearch,
  handleQuickPickerAction,
  showQuickPicker,
  hideQuickPicker,
  type QuickPickerAction,
  getQuickPickerAllItems,
  getQuickPickerCustomFields,
} from '../quickPicker/quickPickerManager';
import { logger } from '../../shared/logger';

// ---------------------------------------------------------------------------
// IPC handler registration
// ---------------------------------------------------------------------------

/**
 * Register all IPC handlers for quick picker functionality.
 */
export function registerQuickPickerHandlers(): void {
  // Search vault items
  ipcMain.handle(IPC_CHANNELS.QUICK_PICKER_SEARCH, (_event, { query }: { query: string }) => {
    const results = handleQuickPickerSearch(query);
    return { success: true, data: results };
  });

  // Get all items (for initial load)
  ipcMain.handle(IPC_CHANNELS.QUICK_PICKER_GET_ITEMS, () => {
    const items = getQuickPickerAllItems();
    return { success: true, data: items };
  });

  // Metadata-only custom fields for one item (Fase 3, v0.10.0)
  ipcMain.handle(
    IPC_CHANNELS.QUICK_PICKER_GET_CUSTOM_FIELDS,
    (_event, { itemId }: { itemId: string }) => {
      const fields = getQuickPickerCustomFields(itemId);
      return { success: true, data: fields };
    },
  );

  // Perform action on an item (`fieldId` only used by `copy_custom_field`)
  ipcMain.handle(
    IPC_CHANNELS.QUICK_PICKER_ACTION,
    async (
      _event,
      { itemId, action, fieldId }: { itemId: string; action: QuickPickerAction; fieldId?: string },
    ) => {
      const result = await handleQuickPickerAction(itemId, action, fieldId);
      return { success: result !== null, data: result };
    },
  );

  // Show quick picker
  ipcMain.handle(IPC_CHANNELS.QUICK_PICKER_SHOW, () => {
    showQuickPicker();
    return { success: true };
  });

  // Hide quick picker
  ipcMain.handle(IPC_CHANNELS.QUICK_PICKER_HIDE, () => {
    hideQuickPicker();
    return { success: true };
  });

  logger.info('Quick picker IPC handlers registered');
}

/**
 * Cleanup quick picker IPC handlers.
 */
export function cleanupQuickPickerHandlers(): void {
  ipcMain.removeHandler(IPC_CHANNELS.QUICK_PICKER_SEARCH);
  ipcMain.removeHandler(IPC_CHANNELS.QUICK_PICKER_GET_ITEMS);
  ipcMain.removeHandler(IPC_CHANNELS.QUICK_PICKER_GET_CUSTOM_FIELDS);
  ipcMain.removeHandler(IPC_CHANNELS.QUICK_PICKER_ACTION);
  ipcMain.removeHandler(IPC_CHANNELS.QUICK_PICKER_SHOW);
  ipcMain.removeHandler(IPC_CHANNELS.QUICK_PICKER_HIDE);
}
