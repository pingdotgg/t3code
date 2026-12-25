import type { RefObject } from "react";

/** How the edit session reads what an editor holds. */
export interface ArtifactEditorHandle {
  /** Takes the contents when called, not when it resolves: the editor may close right after. */
  readonly read: () => Promise<string | ArrayBuffer | Uint8Array>;
}

export interface ArtifactEditorProps {
  readonly handleRef: RefObject<ArtifactEditorHandle | null>;
  readonly onChange: () => void;
  /** The editor's own Save command. Changes save by themselves too. */
  readonly onSave: () => void;
  /** Sends the selected part to the chat. */
  readonly onAsk: (quote: string) => void;
}

export interface TextEditorProps extends ArtifactEditorProps {
  readonly fileName: string;
  readonly text: string;
}

export interface OfficeEditorProps extends ArtifactEditorProps {
  readonly fileName: string;
  readonly bytes: ArrayBuffer;
  readonly onError: (error: Error) => void;
}
