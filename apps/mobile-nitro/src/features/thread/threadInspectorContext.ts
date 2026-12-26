import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createContext, useContext } from "react";
import type { DetailRoutes } from "../../routes.ts";

export type ThreadInspectorPreviewTarget =
  | {
      readonly type: "markdown";
      readonly document: DetailRoutes["ThreadMarkdown"];
      readonly title: string;
    }
  | {
      readonly type: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
      readonly fromAgents?: boolean;
    }
  | {
      readonly type: "linkedThread";
      readonly viaEnvironmentId: EnvironmentId;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly label: string;
      readonly title?: string | undefined;
      readonly fromAgents?: boolean;
    }
  | {
      readonly type: "localPreview";
      readonly environmentId: EnvironmentId;
      readonly url: string;
    };

/**
 * Provided by ThreadScreen on expanded split views so subagents, side chats, linked threads, and
 * localhost links open directly in the native 3rd Inspector column instead of pushing full screen.
 */
export const ThreadInspectorPreviewContext = createContext<
  ((target: ThreadInspectorPreviewTarget) => void) | null
>(null);

export function useThreadInspectorPreviewOpener():
  | ((target: ThreadInspectorPreviewTarget) => void)
  | null {
  return useContext(ThreadInspectorPreviewContext);
}
