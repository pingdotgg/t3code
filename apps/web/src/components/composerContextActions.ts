import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { createContext, type MouseEvent } from "react";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

export interface ComposerContextActions {
  environmentId: EnvironmentId | null;
  threadId?: ThreadId | null | undefined;
  cwd?: string | undefined;
  projectId?: ProjectId | undefined;
  expandImage: (imageId: string) => void;
  expandVideo: (fileId: string) => void;
  openFile: (fileId: string) => void;
  retryFileUpload?: (fileId: string) => void;
  openMention: (path: string) => void;
  openPullRequest: (event: MouseEvent<HTMLElement>, url: string) => void;
}

export const ComposerContextActionsContext = createContext<ComposerContextActions>({
  environmentId: null,
  expandImage: () => {},
  expandVideo: () => {},
  openFile: () => {},
  openMention: () => {},
  openPullRequest: () => {},
});
