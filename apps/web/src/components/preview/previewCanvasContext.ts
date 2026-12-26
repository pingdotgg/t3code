import { createContext } from "react";

interface PreviewCanvasHost {
  readonly workspaceRoot: string | null;
  readonly filesHead: string | null;
  readonly activeRunId: string | null;
  readonly draft: boolean;
  readonly bottomInset: number;
  readonly dock: ((node: HTMLDivElement | null) => void) | undefined;
}

export const PreviewCanvasContext = createContext<PreviewCanvasHost>({
  workspaceRoot: null,
  filesHead: null,
  activeRunId: null,
  draft: true,
  bottomInset: 0,
  dock: undefined,
});
