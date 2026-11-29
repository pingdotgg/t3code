import * as React from "react";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import type { AppBarProps } from "../../components/ui/AppBar.types";
import type { ThreadInspectorTarget } from "./thread-inspector-navigation";

type SideChatFixture = ReturnType<typeof sideChat>;
type Draft = { readonly text: string; readonly attachments: ReadonlyArray<object> };

const harness = vi.hoisted(() => ({
  sideChats: [] as SideChatFixture[],
  drafts: new Map<string, Draft>(),
  deleteThread: vi.fn<(request: unknown) => void>(),
  confirmDeleteThread: vi.fn<(thread: SideChatFixture) => void>(),
}));

vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: () => {} }),
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    accessibilityLabel,
    accessibilityState,
    onPress,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    onPress?: () => void;
  }) => (
    <button
      aria-label={accessibilityLabel}
      aria-pressed={accessibilityState?.selected}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("../../components/ui/AppBar", () => ({
  AppBar: ({ title, actions, trailing }: AppBarProps) => (
    <header>
      {title}
      {actions?.map((action) => (
        <button
          key={action.accessibilityLabel}
          aria-label={action.accessibilityLabel}
          aria-pressed={action.selected}
          onClick={action.onPress}
        />
      ))}
      {trailing}
    </header>
  ),
}));
vi.mock("../../components/ui/ScreenHeaderButton", () => ({
  ScreenHeaderButton: ({
    accessibilityLabel,
    onPress,
  }: {
    accessibilityLabel: string;
    onPress: () => void;
  }) => <button aria-label={accessibilityLabel} onClick={onPress} />,
}));
vi.mock("../../components/ui/SheetHeader", () => ({}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../browser/LocalPreviewRouteScreen", () => ({}));
vi.mock("../devices/DevicePreviewRouteScreen", () => ({}));
vi.mock("./LinkedThreadSheet", () => ({}));
vi.mock("./thread-inspector-navigation", () => ({
  ThreadInspectorNavigationContext: React.createContext(null),
}));
vi.mock("./thread-preview-route", () => ({
  ThreadPreviewRoute: ({
    environmentId,
    threadId,
    children,
  }: {
    environmentId: string;
    threadId: string;
    children: (route: { params: { environmentId: string; threadId: string } }) => ReactNode;
  }) => children({ params: { environmentId, threadId } }),
}));
vi.mock("../../state/entities", () => ({
  useSideChats: () => harness.sideChats,
  useQuietThreadShell: ({ threadId }: { threadId: string }) =>
    harness.sideChats.find((thread) => thread.id === threadId) ?? null,
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (threadId: string) => harness.sideChats.find((thread) => thread.id === threadId) ?? null,
  },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: {
    threadShellAtom: ({ threadId }: { threadId: string }) => threadId,
  },
  threadEnvironment: { delete: "delete" },
}));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: (_registry: unknown, _command: unknown, request: unknown) =>
    harness.deleteThread(request),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  getComposerDraftSnapshot: (key: string) =>
    harness.drafts.get(key) ?? { text: "", attachments: [] },
}));
vi.mock("../home/useThreadListActions", () => ({
  useThreadListActions: () => ({ confirmDeleteThread: harness.confirmDeleteThread }),
}));

import { scopedThreadKey } from "../../lib/scopedEntities";
import { ThreadInspectorHeader } from "./thread-inspector-header";
import { ThreadInspectorPreview } from "./thread-inspector-preview";

const environmentId = EnvironmentId.make("env");
const parentThreadId = ThreadId.make("parent");

function sideChat(title: string, latestUserMessageAt: string | null = null) {
  return {
    id: ThreadId.make(title),
    environmentId,
    title,
    latestUserMessageAt,
    latestRun: null,
    runtime: null,
    updatedAt: "",
  };
}

function setup(sideChats: SideChatFixture[], active: SideChatFixture) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.sideChats = sideChats;
  harness.drafts.clear();
  harness.deleteThread.mockClear();
  harness.confirmDeleteThread.mockClear();
  let target: ThreadInspectorTarget | null = { type: "thread", environmentId, threadId: active.id };
  let parentId = parentThreadId;
  let creatingSideChat = false;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () => {
    root.render(
      target && (
        <ThreadInspectorPreview
          target={target}
          onClose={() => {}}
          onOpen={(next) => {
            target = next;
            render();
          }}
          sideChats={{
            parent: { environmentId, threadId: parentId },
            onNewSideChat: () => {
              creatingSideChat = true;
            },
            onLastSideChatRemoved: () => {
              target = null;
              render();
            },
          }}
          renderThread={({ route, inspectorPresentation, inspectorList }) => (
            <>
              <ThreadInspectorHeader title={route.params.threadId} {...inspectorPresentation} />
              <main>{inspectorList ?? <span>Conversation: {route.params.threadId}</span>}</main>
            </>
          )}
        />
      ),
    );
  };
  act(render);
  const button = (label: string) =>
    Array.from(container.querySelectorAll("button")).find(
      (element) => element.getAttribute("aria-label") === label,
    );
  return {
    button,
    press(label: string) {
      const element = button(label);
      if (!element) throw new Error(`Missing button ${label}`);
      act(() => element.click());
    },
    get body() {
      return container.querySelector("main")?.textContent;
    },
    finishNewSideChat() {
      if (!creatingSideChat) throw new Error("No side chat is being created");
      const created = sideChat("New chat");
      harness.sideChats = [...harness.sideChats, created];
      target = { type: "thread", environmentId, threadId: created.id };
      creatingSideChat = false;
      act(render);
    },
    deleteFromServer(...removed: SideChatFixture[]) {
      harness.sideChats = harness.sideChats.filter((chat) => !removed.includes(chat));
      act(render);
    },
    open(threadId: string, nextParent = parentThreadId) {
      parentId = nextParent;
      target = { type: "thread", environmentId, threadId };
      act(render);
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("toggles the list and returns to the conversation when selecting either row", () => {
  const first = sideChat("First");
  const second = sideChat("Second");
  using screen = setup([first, second], first);

  screen.press("Show side chats");
  expect(screen.button("Show conversation")?.getAttribute("aria-pressed")).toBe("true");
  expect(screen.button("Switch to side chat First")?.getAttribute("aria-pressed")).toBe("true");
  screen.press("Show conversation");
  expect(screen.body).toBe("Conversation: First");

  screen.press("Show side chats");
  screen.press("Switch to side chat First");
  expect(screen.body).toBe("Conversation: First");

  screen.press("Show side chats");
  screen.press("Switch to side chat Second");
  expect(screen.body).toBe("Conversation: Second");
});

it("starts a side chat from the list and opens its conversation", () => {
  const first = sideChat("First");
  using screen = setup([first], first);

  screen.press("Show side chats");
  screen.press("New side chat");
  expect(screen.button("Show conversation")?.getAttribute("aria-pressed")).toBe("true");
  screen.finishNewSideChat();
  expect(screen.body).toBe("Conversation: New chat");
});

it("resets the list for another parent or a preview outside the parent's side chats", () => {
  const first = sideChat("First");
  using screen = setup([first], first);

  screen.press("Show side chats");
  screen.open(first.id, ThreadId.make("other-parent"));
  expect(screen.body).toBe("Conversation: First");

  screen.press("Show side chats");
  screen.open("subagent", ThreadId.make("other-parent"));
  expect(screen.button("Show side chats")).toBeUndefined();
  screen.open(first.id, ThreadId.make("other-parent"));
  expect(screen.body).toBe("Conversation: First");
});

it("requests guarded deletion for an empty chat and confirms deletion of a used chat or a draft", () => {
  const empty = sideChat("Empty");
  const used = sideChat("Used", "2026-11-27T12:00:00.000Z");
  const withDraft = sideChat("Draft");
  const withAttachment = sideChat("Attached");
  using screen = setup([empty, used, withDraft, withAttachment], empty);
  harness.drafts.set(scopedThreadKey(environmentId, withDraft.id), {
    text: "Draft to keep",
    attachments: [],
  });
  harness.drafts.set(scopedThreadKey(environmentId, withAttachment.id), {
    text: "",
    attachments: [{}],
  });

  screen.press("Show side chats");
  screen.press("Delete side chat Empty");
  screen.press("Delete side chat Used");
  screen.press("Delete side chat Draft");
  screen.press("Delete side chat Attached");

  expect(harness.deleteThread).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { threadId: empty.id, onlyIfUnused: true },
  });
  expect(harness.confirmDeleteThread.mock.calls).toEqual([[used], [withDraft], [withAttachment]]);
  expect(screen.button("Switch to side chat Empty")?.getAttribute("aria-pressed")).toBe("true");
});

it("activates the surviving neighbour when the server removes the active side chat", () => {
  const first = sideChat("First");
  const active = sideChat("Active");
  const next = sideChat("Next");
  using screen = setup([first, active, next], active);

  screen.deleteFromServer(active);
  expect(screen.body).toBe("Conversation: Next");

  screen.deleteFromServer(next);
  expect(screen.body).toBe("Conversation: First");

  screen.deleteFromServer(first);
  expect(screen.body).toBeUndefined();
});
