declare module "virtual:document-editor" {
  export interface Suggestion {
    update(markdown: string, activity?: string): void;
    finish(markdown: string): void;
    cancel(): void;
  }

  export interface DocumentHandle {
    read(): string;
    selection(): string;
    rewrite(): Suggestion | null;
    insert(text: string): void;
    command(
      name: "undo" | "redo" | "heading" | "bold" | "italic" | "link" | "bulletedList" | "checklist",
    ): void;
    setVim(enabled: boolean): void;
    destroy(options?: { discard: boolean }): string | null;
  }

  export function mountEditor(
    container: HTMLElement,
    host: {
      markdown: string;
      onChange(markdown: string): void;
      onSelection(selected: boolean): void;
      vim: boolean;
    },
  ): DocumentHandle | null;
}
