import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { createContext, type MouseEvent } from "react";

export interface ComposerContextActions {
  environmentId: EnvironmentId | null;
  cwd?: string | undefined;
  projectId?: ProjectId | undefined;
  expandImage: (imageId: string) => void;
  expandVideo: (fileId: string) => void;
  openFile: (fileId: string) => void;
  openMention: (path: string) => void;
  openPullRequest: (event: MouseEvent<HTMLElement>, url: string) => void;
  /** Set where the composer can change a review comment it holds, such as a Markdown quote's comment. */
  saveReviewComment?: ((comment: ReviewCommentContext) => void) | undefined;
}

export const ComposerContextActionsContext = createContext<ComposerContextActions>({
  environmentId: null,
  expandImage: () => {},
  expandVideo: () => {},
  openFile: () => {},
  openMention: () => {},
  openPullRequest: () => {},
});
