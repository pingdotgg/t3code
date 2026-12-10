import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AssistantCitation, ScopedThreadRef } from "@t3tools/contracts";
import { withAssistantCitationComment } from "@t3tools/shared/assistantCitations";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  compactSnippetTitle,
  snippetTitleSuggestion,
  localSnippetHeadline,
} from "../lib/snippetTitle";
import { resolveStorage } from "../lib/storage";

export type SnippetSource = "chat" | "manual";

export interface SessionSnippet {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
  readonly source: SnippetSource;
  readonly title?: string;
  readonly messageId?: string;
  readonly citation?: AssistantCitation;
}

export interface AddSnippetInput {
  readonly heading?: string;
  readonly text: string;
  readonly source: SnippetSource;
  readonly title?: string;
  readonly messageId?: string;
  readonly citation?: AssistantCitation;
}

export interface UpdateSnippetInput {
  readonly title?: string;
  readonly text?: string;
  readonly comment?: string;
}

interface SnippetBoxStoreState {
  readonly naming: Readonly<Record<string, string | null>>;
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
    (set, get) => ({
      naming: {},
      byThreadKey: {},
      addSnippet: (threadRef, input) => {
        const trimmed = input.text.trim();
        if (trimmed.length === 0) return null;
        const key = scopedThreadKey(threadRef);
        if (
          input.messageId &&
          get().byThreadKey[key]?.some((item) => item.messageId === input.messageId)
        )
          return null;
        const custom = compactSnippetTitle(input.title ?? "");
        const naming = !custom && input.source === "chat" && "Summarizer" in globalThis;
        const snippet: SessionSnippet = {
          id: createSnippetId(),
          text: input.messageId ? input.text : trimmed,
          title: custom || snippetTitleSuggestion(trimmed, input.heading),
          ...(input.messageId ? { messageId: input.messageId } : {}),
          createdAt: Date.now(),
          source: input.source,
          ...(input.citation ? { citation: input.citation } : {}),
        };
        set((state) => ({
          ...(naming
            ? {
                naming: {
                  ...state.naming,
                  [snippet.id]: input.heading ? compactSnippetTitle(input.heading) : null,
                },
              }
            : {}),
          byThreadKey: {
            ...state.byThreadKey,
            [key]: [snippet, ...(state.byThreadKey[key] ?? [])],
          },
        }));
        if (naming)
          void localSnippetHeadline(trimmed, input.heading)
            .catch(() => null)
            .then((title) => {
              set((state) => {
                if (!(snippet.id in state.naming)) return state;
                const { [snippet.id]: _finished, ...rest } = state.naming;
                const items = state.byThreadKey[key];
                return {
                  naming: rest,
                  ...(title && items
                    ? {
                        byThreadKey: {
                          ...state.byThreadKey,
                          [key]: items.map((item) =>
                            item.id === snippet.id ? { ...item, title } : item,
                          ),
                        },
                      }
                    : {}),
                };
              });
            });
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
            if (input.title !== undefined && compactSnippetTitle(input.title)) {
              changed = true;
              return { ...item, title: compactSnippetTitle(input.title) };
            }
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
          const { [snippetId]: _pending, ...rest } = state.naming;
          return {
            ...(input.title !== undefined ? { naming: rest } : {}),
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
      partialize: (state) => ({ byThreadKey: state.byThreadKey }),
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
    },
  ),
);
