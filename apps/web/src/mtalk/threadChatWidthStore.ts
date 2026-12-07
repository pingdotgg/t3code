import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  CHAT_CUSTOM_WIDTH_STEP_REM,
  DEFAULT_CHAT_CUSTOM_WIDTH_REM,
  MAX_CHAT_CUSTOM_WIDTH_REM,
  MIN_CHAT_CUSTOM_WIDTH_REM,
  type ChatWidth,
} from "@t3tools/contracts/settings";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "../lib/storage";

const COMFORTABLE_CHAT_WIDTH_REM = 46;
const WIDE_CHAT_WIDTH_REM = 72;
const FULL_TO_CUSTOM_INITIAL_REM = 96;

export interface AppChatWidthSetting {
  readonly chatWidth: ChatWidth;
  readonly chatCustomWidthRem: number;
}

export interface ThreadChatWidthOverride {
  readonly chatWidth: ChatWidth;
  readonly chatCustomWidthRem?: number;
}

export interface EffectiveThreadChatWidth {
  readonly chatWidth: ChatWidth;
  readonly chatCustomWidthRem: number;
  readonly isOverridden: boolean;
}

const THREAD_CHAT_WIDTH_STORAGE_KEY = "mtalk:thread-chat-width:v1";
const MAX_STORED_THREAD_WIDTH_OVERRIDES = 200;

export function clampChatCustomWidthRem(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CHAT_CUSTOM_WIDTH_REM;
  const clamped = Math.min(MAX_CHAT_CUSTOM_WIDTH_REM, Math.max(MIN_CHAT_CUSTOM_WIDTH_REM, value));
  const stepped =
    MIN_CHAT_CUSTOM_WIDTH_REM +
    Math.round((clamped - MIN_CHAT_CUSTOM_WIDTH_REM) / CHAT_CUSTOM_WIDTH_STEP_REM) *
      CHAT_CUSTOM_WIDTH_STEP_REM;
  return Math.min(MAX_CHAT_CUSTOM_WIDTH_REM, Math.max(MIN_CHAT_CUSTOM_WIDTH_REM, stepped));
}

export function initialCustomWidthRemForPreset(
  currentWidth: ChatWidth,
  fallbackRem: number,
): number {
  switch (currentWidth) {
    case "comfortable":
      return COMFORTABLE_CHAT_WIDTH_REM;
    case "wide":
      return WIDE_CHAT_WIDTH_REM;
    case "full":
      return FULL_TO_CUSTOM_INITIAL_REM;
    case "custom":
      return clampChatCustomWidthRem(fallbackRem);
  }
}

export function resolveChatWidthCssValue(chatWidth: ChatWidth, chatCustomWidthRem: number): string {
  switch (chatWidth) {
    case "comfortable":
      return `${COMFORTABLE_CHAT_WIDTH_REM}rem`;
    case "wide":
      return `${WIDE_CHAT_WIDTH_REM}rem`;
    case "full":
      return "100%";
    case "custom":
      return `${clampChatCustomWidthRem(chatCustomWidthRem)}rem`;
  }
}

function chatWidthMatchesAppDefault(
  candidate: AppChatWidthSetting,
  appDefault: AppChatWidthSetting,
): boolean {
  if (candidate.chatWidth !== appDefault.chatWidth) return false;
  if (candidate.chatWidth !== "custom") return true;
  return (
    clampChatCustomWidthRem(candidate.chatCustomWidthRem) ===
    clampChatCustomWidthRem(appDefault.chatCustomWidthRem)
  );
}

export function resolveEffectiveThreadChatWidth(
  appDefault: AppChatWidthSetting,
  override: ThreadChatWidthOverride | undefined,
): EffectiveThreadChatWidth {
  if (!override) {
    return {
      chatWidth: appDefault.chatWidth,
      chatCustomWidthRem: clampChatCustomWidthRem(appDefault.chatCustomWidthRem),
      isOverridden: false,
    };
  }
  const chatCustomWidthRem = clampChatCustomWidthRem(
    override.chatCustomWidthRem ?? appDefault.chatCustomWidthRem,
  );
  const effective = { chatWidth: override.chatWidth, chatCustomWidthRem };
  return {
    ...effective,
    isOverridden: !chatWidthMatchesAppDefault(effective, appDefault),
  };
}

function isValidChatWidth(value: unknown): value is ChatWidth {
  return value === "comfortable" || value === "wide" || value === "full" || value === "custom";
}

function sanitizeOverrides(raw: unknown): Record<string, ThreadChatWidthOverride> {
  if (!raw || typeof raw !== "object") return {};
  const next: Record<string, ThreadChatWidthOverride> = {};
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object") continue;
    const candidate = entry as Record<string, unknown>;
    if (!isValidChatWidth(candidate.chatWidth)) continue;
    const customRem =
      typeof candidate.chatCustomWidthRem === "number"
        ? clampChatCustomWidthRem(candidate.chatCustomWidthRem)
        : undefined;
    next[key] =
      customRem !== undefined
        ? { chatWidth: candidate.chatWidth, chatCustomWidthRem: customRem }
        : { chatWidth: candidate.chatWidth };
  }
  return next;
}

interface ThreadChatWidthStoreState {
  overridesByThreadKey: Record<string, ThreadChatWidthOverride>;
  setThreadChatWidth: (
    threadRef: ScopedThreadRef,
    next: ThreadChatWidthOverride,
    appDefault: AppChatWidthSetting,
  ) => void;
  clearThreadChatWidth: (threadRef: ScopedThreadRef) => void;
}

export const useThreadChatWidthStore = create<ThreadChatWidthStoreState>()(
  persist(
    (set) => ({
      overridesByThreadKey: {},
      setThreadChatWidth: (threadRef, next, appDefault) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          const customRem =
            next.chatCustomWidthRem !== undefined
              ? clampChatCustomWidthRem(next.chatCustomWidthRem)
              : state.overridesByThreadKey[key]?.chatCustomWidthRem;
          const effectiveCustomRem = customRem ?? appDefault.chatCustomWidthRem;
          if (
            chatWidthMatchesAppDefault(
              { chatWidth: next.chatWidth, chatCustomWidthRem: effectiveCustomRem },
              appDefault,
            )
          ) {
            if (!(key in state.overridesByThreadKey)) return state;
            const { [key]: _removed, ...rest } = state.overridesByThreadKey;
            return { overridesByThreadKey: rest };
          }
          const { [key]: _previous, ...withoutCurrent } = state.overridesByThreadKey;
          const entries = Object.entries(withoutCurrent);
          const trimmed =
            entries.length >= MAX_STORED_THREAD_WIDTH_OVERRIDES
              ? Object.fromEntries(
                  entries.slice(entries.length - MAX_STORED_THREAD_WIDTH_OVERRIDES + 1),
                )
              : withoutCurrent;
          return {
            overridesByThreadKey: {
              ...trimmed,
              [key]:
                customRem !== undefined
                  ? { chatWidth: next.chatWidth, chatCustomWidthRem: customRem }
                  : { chatWidth: next.chatWidth },
            },
          };
        }),
      clearThreadChatWidth: (threadRef) =>
        set((state) => {
          const key = scopedThreadKey(threadRef);
          if (!(key in state.overridesByThreadKey)) return state;
          const { [key]: _removed, ...rest } = state.overridesByThreadKey;
          return { overridesByThreadKey: rest };
        }),
    }),
    {
      name: THREAD_CHAT_WIDTH_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        overridesByThreadKey: state.overridesByThreadKey,
      }),
      merge: (persistedState, currentState) => {
        const persisted = persistedState as Partial<ThreadChatWidthStoreState> | undefined;
        return {
          ...currentState,
          overridesByThreadKey: sanitizeOverrides(persisted?.overridesByThreadKey),
        };
      },
    },
  ),
);

export function useThreadChatWidthOverride(
  threadRef: ScopedThreadRef | null,
): ThreadChatWidthOverride | undefined {
  const key = threadRef ? scopedThreadKey(threadRef) : null;
  return useThreadChatWidthStore((state) =>
    key !== null ? state.overridesByThreadKey[key] : undefined,
  );
}
