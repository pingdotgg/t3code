import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { createContext, useContext } from "react";

export type ThreadInspectorPreviewTarget =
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

export type ThreadInspectorMode =
  | "files"
  | "git"
  | "review"
  | "terminal"
  | "agents"
  | "browser"
  | "device"
  | "preview";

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
