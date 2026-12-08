import type { IncomingSharePayload } from "app-t3platform";
import { describe, expect, it, vi } from "vite-plus/test";

const native = vi.hoisted(() => {
  const state = {
    queue: [] as IncomingSharePayload[],
    listener: undefined as (() => void) | undefined,
    clearFailures: 0,
    clearWaiters: [] as Array<() => void>,
  };
  return {
    state,
    queueComposerDraft: vi.fn(),
    nextClear: () => new Promise<void>((resolve) => state.clearWaiters.push(resolve)),
    platform: {
      getIncomingSharePayloads: () => state.queue,
      clearIncomingSharePayloads: () => {
        state.clearWaiters.shift()?.();
        if (state.clearFailures > 0) {
          state.clearFailures -= 1;
          throw new Error("clear failed");
        }
        state.queue = [];
      },
      setIncomingShareListener: (listener: (() => void) | undefined) => {
        state.listener = listener;
      },
      removeFileAtUri: async () => {},
    },
  };
});

const atoms = vi.hoisted(() => ({
  route: { atom: "route" },
  draft: { atom: "draft" },
  projects: { atom: "projects" },
  catalog: { atom: "catalog" },
}));

vi.mock("gt-i18n", () => ({ msg: (text: string) => text }));
vi.mock("../../i18n/messages.ts", () => ({ m: (text: string) => text }));
vi.mock("../../platform/native.ts", () => ({ t3Platform: () => native.platform }));
vi.mock("../../platform/deviceSignals.ts", () => ({ onAppStateChange: () => () => {} }));
vi.mock("../../navigation/rootNavigation.ts", () => ({
  activeNavigationRouteAtom: atoms.route,
  openNewChatWithDraft: () => {},
}));
vi.mock("../../state/registry.ts", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => {
      if (atom === atoms.route) return { name: "NewChat" };
      if (atom === atoms.draft) return { environmentId: "env-1", threadId: "thread-1" };
      return [];
    },
    subscribe: () => () => {},
  },
}));
vi.mock("../../state/newChat.ts", () => ({
  beginNewChat: () => {},
  newChatDraftAtom: atoms.draft,
}));
vi.mock("../../state/threads.ts", () => ({
  environmentProjects: { projectsAtom: atoms.projects },
}));
vi.mock("../../state/environments.ts", () => ({
  environmentCatalog: { catalogValueAtom: atoms.catalog },
}));
vi.mock("../../state/composerDrafts.ts", () => ({
  readComposerDraft: () => ({ text: "" }),
  waitForComposerDraftsLoaded: async () => {},
}));
vi.mock("../../state/composerAttachments.ts", () => ({
  addSharedAttachmentFiles: async () => ({ warnings: [] }),
}));
vi.mock("../../ui/uikit.ts", () => ({ chooseOption: async () => -1, showAlert: async () => {} }));
vi.mock("../thread/Composer.tsx", () => ({ queueComposerDraft: native.queueComposerDraft }));

import { installIncomingShareRuntime } from "./incomingShareRuntime.ts";

const textShare: IncomingSharePayload = {
  shareType: "text",
  value: "Check this out",
  mimeType: "text/plain",
  originalName: "",
  sizeBytes: -1,
};

async function share(): Promise<void> {
  native.state.queue = [textShare];
  const cleared = native.nextClear();
  native.state.listener?.();
  await cleared;
}

describe("installIncomingShareRuntime", () => {
  it("delivers identical text shared twice and skips only an uncleared replay", async () => {
    vi.useFakeTimers();
    const uninstall = installIncomingShareRuntime();

    await share();
    await share();
    expect(native.queueComposerDraft).toHaveBeenCalledTimes(2);

    native.state.clearFailures = 1;
    await share();
    const replayCleared = native.nextClear();
    native.state.listener?.();
    await replayCleared;
    expect(native.queueComposerDraft).toHaveBeenCalledTimes(3);

    uninstall();
    vi.useRealTimers();
  });
});
