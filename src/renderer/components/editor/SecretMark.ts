import { Mark, mergeAttributes } from '@tiptap/core';

/**
 * TipTap `secret` mark (v0.16.0 Fase 2): wraps selected text in
 * `<span data-secret="true" class="notion-secret-span">…</span>`.
 *
 * The mark is the single source of truth for masked text inside Rich Text
 * Notes. Content inside it is excluded from the search index
 * (`searchIndexService`) and is blurred by default in view mode
 * (see `RichTextEditor.tsx` interaction handling + `notion-theme.css`).
 *
 * Toggle with the toolbar/bubble button, the `/secret` slash command, or
 * the `Mod-Shift-S` keyboard shortcut (active only inside the editor).
 */
export const SecretMark = Mark.create({
  name: 'secret',

  parseHTML() {
    return [{ tag: 'span[data-secret="true"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-secret': 'true',
        class: 'notion-secret-span',
      }),
      0,
    ];
  },

  addCommands() {
    return {
      toggleSecret:
        () =>
        ({ commands }) =>
          commands.toggleMark(this.name),
    };
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-S': () => this.editor.commands.toggleSecret(),
    };
  },
});

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    secret: {
      /** Toggle the masked-secret mark on the current selection. */
      toggleSecret: () => ReturnType;
    };
  }
}

export default SecretMark;
