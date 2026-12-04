import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createRef, type Ref, useImperativeHandle } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { useMultipleModelSend } from "~/components/chat/useMultipleModelSend";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import {
  classicDraftStorageKey,
  hydrateClassicDraftsFromStorage,
  isClassicDraft,
  setClassicDraft,
  useClassicThreadToggle,
  useIsChatDraft,
} from "./classicDraft";

class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, LaunchRefused>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

type Toggle = ReturnType<typeof useClassicThreadToggle>;

function Picker({ draftId, ref }: { draftId: string | null; ref: Ref<Toggle> }) {
  const toggle = useClassicThreadToggle(draftId);
  const isChat = useIsChatDraft(draftId);
  useImperativeHandle(ref, () => toggle);
  return (
    <div data-is-chat-draft={String(isChat)}>
      <ul>
        {toggle.items.map((item) => (
          <li key={item.value} data-value={item.value}>
            {item.label}
            {toggle.indicator(item.value) === null ? null : <span>checked</span>}
          </li>
        ))}
      </ul>
      {toggle.hint}
    </div>
  );
}

describe("Classic thread toggle", () => {
  it("hides the toggle when there is no draft", async () => {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Picker draftId={null} ref={createRef()} />
      </AppAtomRegistryProvider>,
    );
    expect(screen.container.querySelectorAll("li")).toHaveLength(0);
    expect(screen.container.textContent).toBe("");
    expect(isClassicDraft(null)).toBe(false);
    expect(
      screen.container.querySelector("[data-is-chat-draft]")?.getAttribute("data-is-chat-draft"),
    ).toBe("false");
  });

  it("defaults drafts to Chat and toggles to Classic and back per draft", async () => {
    const toggle = createRef<Toggle>();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Picker draftId="draft-toggle" ref={toggle} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByText("Classic thread")).toBeVisible();
    expect(screen.container.textContent).toBe("Classic thread");
    expect(isClassicDraft("draft-toggle")).toBe(false);
    expect(
      screen.container.querySelector("[data-is-chat-draft]")?.getAttribute("data-is-chat-draft"),
    ).toBe("true");

    const value = screen.container.querySelector("li")!.dataset.value!;
    expect(toggle.current?.select("some-project")).toBe(false);
    await act(() => toggle.current?.select(value));
    await expect.element(screen.getByText("checked")).toBeVisible();
    await expect.element(screen.getByText("Classic", { exact: true })).toBeVisible();
    expect(isClassicDraft("draft-toggle")).toBe(true);
    expect(isClassicDraft("draft-other")).toBe(false);
    expect(
      screen.container.querySelector("[data-is-chat-draft]")?.getAttribute("data-is-chat-draft"),
    ).toBe("false");

    await act(() => toggle.current?.select(value));
    expect(screen.container.textContent).toBe("Classic thread");
    expect(isClassicDraft("draft-toggle")).toBe(false);
    expect(
      screen.container.querySelector("[data-is-chat-draft]")?.getAttribute("data-is-chat-draft"),
    ).toBe("true");
  });

  it("sends chat: true by default and chat: false when toggled to Classic in DraftHeroHeadline", async () => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const launchForDraft = async (draftSlug: string, toggleClassic: boolean) => {
      const draftId = DraftId.make(draftSlug);
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: ThreadId.make(`thread-${draftSlug}`),
        });
      using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
      const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });
      await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
      expect(page.getByRole("button", { name: /^Permissions: / }).query()).toBeNull();
      expect(document.querySelector('[data-thread-details-panel="inline"]')).toBeNull();

      if (toggleClassic) {
        const trigger = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
        if (!trigger) throw new Error("Missing draft project picker trigger.");
        await userEvent.click(page.elementLocator(trigger));
        await userEvent.click(page.getByRole("option", { name: "Classic thread" }));
        await expect.element(page.getByText("Classic", { exact: true })).toBeVisible();
        await expect.element(page.getByRole("button", { name: /^Permissions: / })).toBeVisible();
      }

      const editor = page.getByTestId("composer-editor");
      await userEvent.click(editor);
      await userEvent.type(editor, "Hello chat mode");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
      const call = launch.calls[0] as { readonly chat?: boolean };
      launch.release();
      return call;
    };

    const defaultCall = await launchForDraft("draft-send-chat-default", false);
    expect(defaultCall.chat).toBe(true);

    const classicCall = await launchForDraft("draft-send-classic-toggle", true);
    expect(classicCall.chat).toBe(false);
  });

  it("passes chat: true/false through useMultipleModelSend", async () => {
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const draftId = DraftId.make("draft-multi-model-chat");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
    const toggleRef = createRef<Toggle>();
    type MultiSend = ReturnType<typeof useMultipleModelSend>;
    const sendRef = createRef<MultiSend>();

    function MultiModelHarness() {
      const toggle = useClassicThreadToggle(draftId);
      useImperativeHandle(toggleRef, () => toggle);
      const send = useMultipleModelSend({
        environmentId: EnvironmentId.make(ENVIRONMENT_ID),
        routeThreadKey: `draft:${draftId}`,
        currentRouteThreadKeyRef: { current: `draft:${draftId}` },
        draftId,
        composerDraftTarget: draftId,
        composerRef: { current: null },
        promptRef: { current: "Compare models" },
        runtimeMode: "full-access",
        startFromOrigin: false,
        worktreeRepositories: undefined,
        resetLocalDispatch: () => {},
        setThreadError: () => {},
      });
      useImperativeHandle(sendRef, () => send);
      return null;
    }

    const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
    await router.load();
    await using _app = await render(<AppRoot router={router} />, { router: false });
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
    await using _harness = await render(
      <AppAtomRegistryProvider>
        <MultiModelHarness />
      </AppAtomRegistryProvider>,
    );

    const runMultiSend = async (slug: string) => {
      using launch = holdRpc(
        ORCHESTRATION_V2_WS_METHODS.launchThread,
        Effect.fail(new LaunchRefused()),
      );
      const selection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      };
      const promise = sendRef.current!({
        threadId: ThreadId.make(`thread-${slug}`),
        project: {
          environmentId: EnvironmentId.make(ENVIRONMENT_ID),
          id: PROJECT_ID,
          title: "render",
          workspaceRoot: "/workspace/render",
          defaultModelSelection: selection,
          scripts: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        branch: "main",
        selections: [selection],
        targets: [{ selection, text: `Compare models ${slug}` }],
        sendSnapshot: {
          images: [],
          files: [],
          attachments: [],
          terminalContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          threadContexts: [],
          environmentContexts: [],
          replyTo: null,
          draftText: `Compare models ${slug}`,
          messageText: `Compare models ${slug}`,
        },
        createdAt: "2026-01-01T00:00:00.000Z",
        attachmentsPromise: Promise.resolve([]),
        usesAttachmentUploads: false,
        readFileBlockReason: () => null,
        buildOutgoingMessageContext: () => undefined,
        isCurrentSend: () => true,
        draftChangedDuringPreparation: () => false,
      });
      await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
      const call = launch.calls[0] as { readonly chat?: boolean };
      launch.release();
      await promise;
      return call;
    };

    expect((await runMultiSend("multi-chat")).chat).toBe(true);

    const classicValue = toggleRef.current!.items[0]!.value;
    await act(() => toggleRef.current!.select(classicValue));
    expect((await runMultiSend("multi-classic")).chat).toBe(false);
  });

  it("persists one localStorage key per Classic draft without startup pruning, supports concurrent tabs, storage clear, rapid double-toggles, and QuotaExceededError (#569, #571)", async () => {
    const persistedDraftId = DraftId.make("draft-persisted-classic");
    const promotedDraftId = DraftId.make("draft-promoted-classic");
    const otherTabDraftId = DraftId.make("draft-other-tab-unflushed");
    localStorage.removeItem(classicDraftStorageKey(persistedDraftId));
    localStorage.removeItem(classicDraftStorageKey(promotedDraftId));
    localStorage.removeItem(classicDraftStorageKey(otherTabDraftId));
    hydrateClassicDraftsFromStorage();

    const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, persistedDraftId, {
      threadId: ThreadId.make("thread-persisted-classic"),
    });
    useComposerDraftStore.getState().setPrompt(persistedDraftId, "Unsent classic prompt");
    useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, promotedDraftId, {
      threadId: ThreadId.make("thread-promoted-classic"),
    });

    const toggleA = createRef<Toggle>();
    const toggleB = createRef<Toggle>();
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Picker draftId={persistedDraftId} ref={toggleA} />
        <Picker draftId={promotedDraftId} ref={toggleB} />
      </AppAtomRegistryProvider>,
    );

    const classicValue = toggleA.current!.items[0]!.value;
    await act(() => toggleA.current!.select(classicValue));
    await act(() => toggleB.current!.select(classicValue));

    expect(localStorage.getItem(classicDraftStorageKey(persistedDraftId))).toBe("1");
    expect(localStorage.getItem(classicDraftStorageKey(promotedDraftId))).toBe("1");

    // Reload/hydrate in another tab before composerDraftStore's 300ms flush does NOT prune unknown keys.
    localStorage.setItem(classicDraftStorageKey(otherTabDraftId), "1");
    await act(() => {
      hydrateClassicDraftsFromStorage();
    });
    expect(isClassicDraft(persistedDraftId)).toBe(true);
    expect(isClassicDraft(promotedDraftId)).toBe(true);
    expect(isClassicDraft(otherTabDraftId)).toBe(true);
    expect(localStorage.getItem(classicDraftStorageKey(otherTabDraftId))).toBe("1");

    // Toggling draft A leaves draft B and another tab's key untouched; storage events sync per key.
    localStorage.removeItem(classicDraftStorageKey(otherTabDraftId));
    await act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: classicDraftStorageKey(otherTabDraftId),
          oldValue: "1",
          newValue: null,
          storageArea: window.localStorage,
        }),
      );
    });
    expect(isClassicDraft(otherTabDraftId)).toBe(false);
    expect(isClassicDraft(persistedDraftId)).toBe(true);

    // A stale cross-tab removal event cannot overwrite a newer local Classic write.
    await act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: classicDraftStorageKey(persistedDraftId),
          oldValue: "1",
          newValue: null,
          storageArea: window.localStorage,
        }),
      );
    });
    expect(isClassicDraft(persistedDraftId)).toBe(true);

    // sessionStorage.clear() emits key === null with storageArea === sessionStorage and must not clear Classic flags.
    await act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: null,
          storageArea: window.sessionStorage,
        }),
      );
    });
    expect(isClassicDraft(persistedDraftId)).toBe(true);
    expect(isClassicDraft(promotedDraftId)).toBe(true);

    // Rapid double-toggle before re-render uses in-memory atom rather than stale closure.
    await act(() => {
      toggleA.current!.select(classicValue);
      toggleA.current!.select(classicValue);
    });
    expect(isClassicDraft(persistedDraftId)).toBe(true);
    expect(localStorage.getItem(classicDraftStorageKey(persistedDraftId))).toBe("1");

    // QuotaExceededError on setItem still toggles cleanly via in-memory atom.
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });
    try {
      await act(() => toggleA.current!.select(classicValue));
      expect(isClassicDraft(persistedDraftId)).toBe(false);
      await act(() => toggleA.current!.select(classicValue));
      expect(isClassicDraft(persistedDraftId)).toBe(true);
    } finally {
      setItemSpy.mockRestore();
    }

    // localStorage.clear() emits StorageEvent with key === null and clears in-memory state.
    localStorage.removeItem(classicDraftStorageKey(persistedDraftId));
    localStorage.removeItem(classicDraftStorageKey(promotedDraftId));
    await act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: null, storageArea: window.localStorage }),
      );
    });
    expect(isClassicDraft(persistedDraftId)).toBe(false);
    expect(isClassicDraft(promotedDraftId)).toBe(false);

    // Restore flags before testing discard & promote cleanup.
    await act(() => {
      setClassicDraft(persistedDraftId, true);
      setClassicDraft(promotedDraftId, true);
    });

    // Discarding a draft removes only its key from memory and localStorage.
    await act(() => {
      useComposerDraftStore.getState().clearDraftThread(persistedDraftId);
    });
    expect(isClassicDraft(persistedDraftId)).toBe(false);
    expect(isClassicDraft(promotedDraftId)).toBe(true);
    expect(localStorage.getItem(classicDraftStorageKey(persistedDraftId))).toBeNull();
    expect(localStorage.getItem(classicDraftStorageKey(promotedDraftId))).toBe("1");

    // Promoting (sending) a draft removes its Classic key too.
    await act(() => {
      useComposerDraftStore.getState().markDraftThreadPromoting(promotedDraftId);
      useComposerDraftStore.getState().finalizePromotedDraftThread(promotedDraftId);
    });
    expect(isClassicDraft(promotedDraftId)).toBe(false);
    expect(localStorage.getItem(classicDraftStorageKey(promotedDraftId))).toBeNull();
  });
});
