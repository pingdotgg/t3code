import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ScopedThreadRef, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
export const useWorkstreamDrafts = create(
  persist<{
    text: Record<string, string>;
    targets: Record<string, string>;
    assignments: Record<string, { name: string; environmentId: EnvironmentId; threadId: ThreadId }>;
  }>(() => ({ text: {}, targets: {}, assignments: {} }), { name: "mtalk:workstream-drafts:v1" }),
);
export function fillReply(name: string, target: ScopedThreadRef, text?: string) {
  useWorkstreamDrafts.setState((s) => ({
    targets: {
      ...s.targets,
      [name]: threadKey({ environmentId: target.environmentId, threadId: target.threadId }),
    },
    ...(text !== undefined ? { text: { ...s.text, [name]: text } } : {}),
  }));
  document.getElementById(`workstream-reply-${name}`)?.focus();
}
