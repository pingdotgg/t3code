import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";

export type CodeshapeScope = "chat" | "markdown";

interface CodeshapeStoreState {
  readonly chatEnabled: boolean;
  readonly markdownEnabled: boolean;
  toggle: (scope: CodeshapeScope) => void;
  setEnabled: (scope: CodeshapeScope, enabled: boolean) => void;
}

export function selectCodeshapeEnabled(
  state: Pick<CodeshapeStoreState, "chatEnabled" | "markdownEnabled">,
  scope: CodeshapeScope,
): boolean {
  return scope === "markdown" ? state.markdownEnabled : state.chatEnabled;
}

export const useCodeshapeStore = create<CodeshapeStoreState>()(
  persist(
    (set) => ({
      chatEnabled: false,
      markdownEnabled: false,
      toggle: (scope) =>
        set((state) =>
          scope === "markdown"
            ? { markdownEnabled: !state.markdownEnabled }
            : { chatEnabled: !state.chatEnabled },
        ),
      setEnabled: (scope, enabled) =>
        set(scope === "markdown" ? { markdownEnabled: enabled } : { chatEnabled: enabled }),
    }),
    {
      name: "t3code:codeshape:v2",
      version: 2,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);
