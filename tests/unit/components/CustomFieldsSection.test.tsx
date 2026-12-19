// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import CustomFieldsSection from '../../../src/renderer/components/items/CustomFieldsSection';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useToastStore } from '../../../src/renderer/stores/toastStore';
import type { CustomFieldDecrypted, CustomFieldInput } from '../../../src/shared/types';

const mockCopy = vi.fn();

const HIDDEN_FIELD: CustomFieldDecrypted = {
  id: 'field-1',
  itemId: 'item-1',
  label: 'API Secret',
  fieldType: 'hidden',
  value: 's3cret-value',
  sortOrder: 0,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

const URL_FIELD: CustomFieldDecrypted = {
  id: 'field-2',
  itemId: 'item-1',
  label: 'Endpoint',
  fieldType: 'url',
  value: 'https://api.example.com',
  sortOrder: 1,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

function installElectronMock(): void {
  mockCopy.mockResolvedValue({ success: true, clearAfterSeconds: 45, message: 'Copied' });
  Object.defineProperty(window, 'electron', {
    configurable: true,
    value: { clipboard: { copy: mockCopy } },
  });
  useSettingsStore.setState((state) => ({
    settings: { ...state.settings, clipboardAutoClearSeconds: 45 },
    isLoaded: true,
  }));
}

describe('CustomFieldsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useToastStore.getState().clearToasts();
    installElectronMock();
  });

  it('masks hidden values by default and reveals on Show', async () => {
    render(
      <CustomFieldsSection
        itemId="item-1"
        fields={[HIDDEN_FIELD]}
        isEditMode={false}
        onChange={vi.fn()}
      />,
    );

    expect(screen.queryByText('s3cret-value')).toBeNull();
    fireEvent.click(await screen.findByText('Show'));
    expect(screen.getByText('s3cret-value')).toBeTruthy();
  });

  it('copies hidden values through the secure clipboard as password type', async () => {
    render(
      <CustomFieldsSection
        itemId="item-1"
        fields={[HIDDEN_FIELD]}
        isEditMode={false}
        onChange={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    await waitFor(() => {
      expect(mockCopy).toHaveBeenCalledWith(
        's3cret-value',
        expect.objectContaining({ type: 'password' }),
      );
    });
  });

  it('renders url values as clickable links', async () => {
    render(
      <CustomFieldsSection
        itemId="item-1"
        fields={[URL_FIELD]}
        isEditMode={false}
        onChange={vi.fn()}
      />,
    );

    const link = await screen.findByRole('link', { name: 'https://api.example.com' });
    expect(link.getAttribute('href')).toBe('https://api.example.com');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('renders nothing in view mode when there are no fields', () => {
    const { container } = render(
      <CustomFieldsSection itemId="item-1" fields={[]} isEditMode={false} onChange={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('emits a new row when Add field is clicked in edit mode', async () => {
    const onChange = vi.fn();
    render(
      <CustomFieldsSection itemId="item-1" fields={[]} isEditMode={true} onChange={onChange} />,
    );

    fireEvent.click(await screen.findByText('Add field'));
    expect(onChange).toHaveBeenCalledWith([
      { label: '', fieldType: 'text', value: '', sortOrder: 0 },
    ]);
    expect(screen.getByPlaceholderText('Field name')).toBeTruthy();
  });

  it('inserts preset fields from the template dropdown', async () => {
    const onChange = vi.fn();
    render(
      <CustomFieldsSection itemId="item-1" fields={[]} isEditMode={true} onChange={onChange} />,
    );

    const select = await screen.findByLabelText('Insert Template');
    fireEvent.change(select, { target: { value: 'api-key' } });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalled();
    });
    const emitted = onChange.mock.calls.at(-1)[0] as CustomFieldInput[];
    expect(emitted.map((f) => f.label)).toEqual([
      'Environment',
      'Client ID',
      'API Secret',
      'Endpoint URL',
      'Expiry Date',
    ]);
    expect(emitted.map((f) => f.fieldType)).toEqual(['text', 'text', 'hidden', 'url', 'date']);
  });

  it('emits edits when a label is typed', async () => {
    const onChange = vi.fn();
    render(
      <CustomFieldsSection
        itemId="item-1"
        fields={[HIDDEN_FIELD]}
        isEditMode={true}
        onChange={onChange}
      />,
    );

    const labelInput = await screen.findByDisplayValue('API Secret');
    fireEvent.change(labelInput, { target: { value: 'Rotated Secret' } });

    expect(onChange).toHaveBeenCalled();
    const emitted = onChange.mock.calls.at(-1)[0] as CustomFieldInput[];
    expect(emitted[0].label).toBe('Rotated Secret');
    expect(emitted[0].id).toBe('field-1');
  });
});
