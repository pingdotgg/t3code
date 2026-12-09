import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AssistantCitation, ScopedThreadRef } from "@t3tools/contracts";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";

export type SnippetSource = "chat" | "manual";

export interface SessionSnippet {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
  readonly source: SnippetSource;
  readonly citation?: AssistantCitation;
}

export interface AddSnippetInput {
  readonly text: string;
  readonly source: SnippetSource;
  readonly citation?: AssistantCitation;
}

export interface UpdateSnippetInput {
  readonly text?: string;
  readonly comment?: string;
}

interface SnippetBoxStoreState {
  readonly byThreadKey: Readonly<Record<string, ReadonlyArray<SessionSnippet>>>;
  addSnippet: (threadRef: ScopedThreadRef, input: AddSnippetInput) => SessionSnippet | null;
  updateSnippet: (threadRef: ScopedThreadRef, snippetId: string, input: UpdateSnippetInput) => void;
  removeSnippet: (threadRef: ScopedThreadRef, snippetId: string) => void;
  clearSnippets: (threadRef: ScopedThreadRef) => void;
}

const EMPTY_SNIPPETS: ReadonlyArray<SessionSnippet> = [];

let snippetCounter = 0;

function createSnippetId(): string {
  snippetCounter += 1;
  return `snip_${Date.now().toString(36)}_${snippetCounter.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function selectThreadSnippets(
  byThreadKey: Readonly<Record<string, ReadonlyArray<SessionSnippet>>>,
  threadRef: ScopedThreadRef | null | undefined,
): ReadonlyArray<SessionSnippet> {
  if (!threadRef) return EMPTY_SNIPPETS;
  return byThreadKey[scopedThreadKey(threadRef)] ?? EMPTY_SNIPPETS;
}

export const useSnippetBoxStore = create<SnippetBoxStoreState>()(
  persist(
    (set) => ({
      byThreadKey: {},
      addSnippet: (threadRef, input) => {
        const trimmed = input.text.trim();
        if (trimmed.length === 0) return null;
        const snippet: SessionSnippet = {
          id: createSnippetId(),
          text: trimmed,
          createdAt: Date.now(),
          source: input.source,
          ...(input.citation ? { citation: input.citation } : {}),
        };
        const key = scopedThreadKey(threadRef);
        set((state) => ({
          byThreadKey: {
            ...state.byThreadKey,
            [key]: [snippet, ...(state.byThreadKey[key] ?? [])],
          },
        }));
        return snippet;
      },
      updateSnippet: (threadRef, snippetId, input) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          const existing = state.byThreadKey[key];
          if (!existing) return state;
          let changed = false;
          const next = existing.map((item) => {
            if (item.id !== snippetId) return item;
            if (item.citation && input.comment !== undefined) {
              changed = true;
              return {
                ...item,
                citation: withAssistantCitationComment(item.citation, input.comment),
              };
            }
            if (!item.citation && input.text !== undefined) {
              const trimmed = input.text.trim();
              if (trimmed.length === 0 || trimmed === item.text) return item;
              changed = true;
              return { ...item, text: trimmed };
            }
            return item;
          });
          if (!changed) return state;
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [key]: next,
            },
          };
        });
      },
      removeSnippet: (threadRef, snippetId) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          const existing = state.byThreadKey[key];
          if (!existing) return state;
          const next = existing.filter((item) => item.id !== snippetId);
          if (next.length === 0) {
            const { [key]: _removed, ...rest } = state.byThreadKey;
            return { byThreadKey: rest };
          }
          return {
            byThreadKey: {
              ...state.byThreadKey,
              [key]: next,
            },
          };
        });
      },
      clearSnippets: (threadRef) => {
        const key = scopedThreadKey(threadRef);
        set((state) => {
          if (!(key in state.byThreadKey)) return state;
          const { [key]: _removed, ...rest } = state.byThreadKey;
          return { byThreadKey: rest };
        });
      },
    }),
    {
      name: "t3code:session-snippets:v1",
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);
