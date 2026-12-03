import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
  EnvironmentId,
  IsoDateTime,
  JarvisError,
  ThreadId,
  type JarvisProposalCard,
  type JarvisToday,
  type PluginThreadCards,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { useJarvisHomeEntry } from "./JarvisHomeEntry";

const actions = vi.hoisted(() => ({ start: vi.fn(), open: vi.fn(), retry: vi.fn() }));
const environmentId = EnvironmentId.make("primary");
const otherEnvironmentId = EnvironmentId.make("secondary");
const threadId = ThreadId.make("today-thread");
const day = "2026-11-30";
const command = { id: "confirm:hash", label: "Confirm", type: "command" } as const;
const cancel = { id: "cancel:hash", label: "Cancel", type: "command" } as const;
const proposedAt = IsoDateTime.make("2026-11-30T12:00:00.000Z");
const proposal: JarvisProposalCard = {
  id: "jarvis.proposal:proposal",
  threadId,
  kind: "jarvis.proposal",
  placement: { type: "time", at: proposedAt },
  updatedAt: proposedAt,
  actions: [command, cancel],
  data: {
    card: {
      id: "proposal",
      threadId,
      kind: "review-reply",
      title: "Reply to a review",
      source: "Review",
      ask: "Send this reply?",
      context: null,
      options: [],
      effectText: "Thanks for reviewing.",
      effectHash: "a".repeat(64),
      state: "proposed",
      reason: null,
      proposedAt,
      decidedAt: null,
      settledAt: null,
      expiresAt: null,
      outcome: null,
    },
  },
};

vi.mock("./jarvisState", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    jarvisPrimaryEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null),
    jarvisTodayAtomFamily: vi.fn(() => Atom.make(AsyncResult.initial())),
    jarvisThreadCardsAtomFamily: vi.fn(() => Atom.make(AsyncResult.initial())),
    startJarvisToday: { permissionAtom: vi.fn(() => Atom.make(false)) },
  };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => actions.start }));
vi.mock("../../state/query", async (importOriginal) => {
  const query = await importOriginal<typeof import("../../state/query")>();
  return {
    ...query,
    useEnvironmentQuery: (atom: Parameters<typeof query.useEnvironmentQuery>[0]) => ({
      ...query.useEnvironmentQuery(atom),
      refresh: actions.retry,
    }),
  };
});
vi.mock("../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => actions.open,
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("../../components/ui/ListRow", () => ({
  ListRow: (props: { label: string; detail?: string; onPress: () => void }) =>
    createElement("button", { onClick: props.onPress }, props.label, props.detail),
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: {
    label: string;
    description?: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) =>
    createElement(
      "button",
      {
        "aria-label": props.label,
        disabled: props.disabled || props.loading,
        onClick: props.onPress,
      },
      props.label,
      props.description,
    ),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => createElement("p", null, children),
}));

function today(overrides: Partial<JarvisToday> = {}): JarvisToday {
  return {
    environmentId,
    day,
    today: null,
    previous: [],
    morning: null,
    status: { availability: "ready", detail: null },
    ...overrides,
  };
}

const target = { name: "Thread", params: { environmentId, threadId } };

async function renderEntry({ permitted = true, primary = environmentId } = {}) {
  const atoms = await import("./jarvisState");
  const snapshot = Atom.make<AsyncResult.AsyncResult<JarvisToday>>(AsyncResult.initial());
  const cards = Atom.make<AsyncResult.AsyncResult<PluginThreadCards>>(AsyncResult.initial());
  const permission = Atom.make(permitted);
  vi.mocked(atoms.jarvisTodayAtomFamily).mockReturnValue(snapshot);
  vi.mocked(atoms.jarvisThreadCardsAtomFamily).mockReturnValue(cards);
  vi.mocked(atoms.startJarvisToday.permissionAtom).mockReturnValue(permission);
  const registry = AtomRegistry.make();
  const primaryAtom = atoms.jarvisPrimaryEnvironmentIdAtom as Atom.Writable<EnvironmentId | null>;
  registry.set(primaryAtom, primary);
  const container = document.createElement("div");
  const root = createRoot(container);
  function HomeEntry({ visible }: { readonly visible: boolean }) {
    return useJarvisHomeEntry(visible);
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const setVisible = (visible: boolean) =>
    act(() =>
      root.render(
        createElement(
          RegistryContext.Provider,
          { value: registry },
          createElement(HomeEntry, { visible }),
        ),
      ),
    );
  await setVisible(true);
  return {
    container,
    get button() {
      return container.querySelector("button");
    },
    setSnapshot: (value: AsyncResult.AsyncResult<JarvisToday>) =>
      act(() => registry.set(snapshot, value)),
    setCards: (value: PluginThreadCards) =>
      act(() => registry.set(cards, AsyncResult.success(value))),
    setPrimary: (value: EnvironmentId | null) => act(() => registry.set(primaryAtom, value)),
    setVisible,
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
    },
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("mobile Jarvis Home actions", () => {
  it("subscribes to the primary only, waits for the first snapshot and opens the counted thread on tap", async () => {
    using entry = await renderEntry();
    const atoms = await import("./jarvisState");
    expect(atoms.jarvisTodayAtomFamily).toHaveBeenCalledWith({ environmentId, input: {} });
    expect(entry.container.textContent).toBe("");
    expect(atoms.jarvisThreadCardsAtomFamily).not.toHaveBeenCalled();
    await entry.setSnapshot(AsyncResult.success(today({ today: threadId })));
    expect(entry.button?.textContent).toBe("Jarvis · Mon, Nov 30");
    expect(actions.open).not.toHaveBeenCalled();
    expect(atoms.jarvisThreadCardsAtomFamily).toHaveBeenLastCalledWith({
      environmentId,
      input: { threadId },
    });
    await entry.setCards({ threadId, cards: [proposal] });
    expect(entry.button?.textContent).toBe("Jarvis · Mon, Nov 301 waiting");
    await entry.setCards({ threadId, cards: [] });
    expect(entry.button?.textContent).toBe("Jarvis · Mon, Nov 30");
    await act(() => entry.button!.click());
    expect(actions.open).toHaveBeenCalledExactlyOnceWith(target);
    await entry.setPrimary(null);
    expect(entry.container.textContent).toBe("");
  });

  it("shows the initial failure with a working retry and shows the next settled snapshot", async () => {
    using entry = await renderEntry();
    await entry.setSnapshot(AsyncResult.failure(Cause.die("offline")));
    expect(entry.container.textContent).toContain("I can't reach this environment right now.");
    expect(entry.button?.getAttribute("aria-label")).toBe("Retry");
    await act(() => entry.button!.click());
    expect(actions.retry).toHaveBeenCalledTimes(1);
    await entry.setSnapshot(AsyncResult.success(today()));
    expect(entry.button?.textContent).toBe("Open today's thread");
  });

  it.each([
    ["disabled", "Turned off.", ""],
    ["not-installed", "Jarvis is missing.", "Jarvis is missing."],
    ["needs-update", "Update Jarvis first.", "Update Jarvis first."],
  ] as const)("has no action when availability is %s", async (availability, detail, text) => {
    using entry = await renderEntry();
    await entry.setSnapshot(AsyncResult.success(today({ status: { availability, detail } })));
    expect(entry.container.textContent).toBe(text);
    expect(entry.button).toBeNull();
  });

  it("blocks a start without permission", async () => {
    using entry = await renderEntry({ permitted: false });
    await entry.setSnapshot(AsyncResult.success(today()));
    expect(entry.button?.textContent).toBe("Open today's thread");
    expect(entry.button?.disabled).toBe(true);
    await act(() => entry.button!.click());
    expect(actions.start).not.toHaveBeenCalled();
  });

  it.each([
    ["not-installed", "Jarvis isn't installed where this environment expects it."],
    ["needs-update", "Jarvis needs updating before RuCode can use it."],
  ] as const)(
    "shows a reason without an action when the %s detail is null",
    async (availability, reason) => {
      using entry = await renderEntry();
      await entry.setSnapshot(
        AsyncResult.success(today({ status: { availability, detail: null } })),
      );
      expect(entry.container.textContent).toBe(reason);
      expect(entry.button).toBeNull();
    },
  );

  it.each([true, false])(
    "opens the returned thread when created is %s and suppresses duplicate pending taps",
    async (created) => {
      const response = Promise.withResolvers<unknown>();
      actions.start.mockReturnValueOnce(response.promise);
      using entry = await renderEntry();
      await entry.setSnapshot(AsyncResult.success(today()));
      await act(() => {
        entry.button!.click();
        entry.button!.click();
      });
      expect(actions.start).toHaveBeenCalledExactlyOnceWith({ environmentId, input: {} });
      expect(entry.button?.disabled).toBe(true);
      expect(actions.open).not.toHaveBeenCalled();
      await act(() => response.resolve(AsyncResult.success({ created, threadId })));
      expect(actions.open).toHaveBeenCalledExactlyOnceWith(target);
    },
  );

  it("shows the JarvisError message below the offer and allows another attempt", async () => {
    actions.start.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(new JarvisError({ reason: "launch-failed", detail: "Claude is signed out." })),
      ),
    );
    actions.start.mockResolvedValueOnce(AsyncResult.success({ created: true, threadId }));
    using entry = await renderEntry();
    await entry.setSnapshot(
      AsyncResult.success(today({ status: { availability: "watcher-down", detail: null } })),
    );
    await act(() => entry.button!.click());
    expect(entry.button?.textContent).toBe("Open today's thread");
    expect(entry.button?.nextElementSibling?.textContent).toBe(
      "Today's Jarvis thread couldn't be started. Claude is signed out.",
    );
    expect(actions.open).not.toHaveBeenCalled();
    await act(() => entry.button!.click());
    expect(actions.open).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("shows an authorization denial and does not navigate when today's thread arrives independently", async () => {
    actions.start.mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new EnvironmentAuthorizationError({
            message: "Permission was revoked.",
            requiredScope: AuthOrchestrationOperateScope,
          }),
        ),
      ),
    );
    using entry = await renderEntry();
    await entry.setSnapshot(AsyncResult.success(today()));
    await act(() => entry.button!.click());
    expect(entry.button?.nextElementSibling?.textContent).toBe("Permission was revoked.");
    await entry.setSnapshot(AsyncResult.success(today({ today: threadId })));
    expect(actions.open).not.toHaveBeenCalled();
  });

  it.each(["before", "after"])(
    "opens once when the thread arrives %s an unconfirmed response",
    async (arrival) => {
      const response = Promise.withResolvers<unknown>();
      actions.start.mockReturnValueOnce(response.promise);
      using entry = await renderEntry();
      await entry.setSnapshot(AsyncResult.success(today()));
      await act(() => entry.button!.click());
      if (arrival === "before") {
        await entry.setSnapshot(AsyncResult.success(today({ today: threadId })));
        expect(actions.open).not.toHaveBeenCalled();
      }
      await act(() => response.resolve(AsyncResult.failure(Cause.interrupt())));
      if (arrival === "after") {
        expect(actions.open).not.toHaveBeenCalled();
        expect(entry.button?.textContent).toBe("Open today's thread");
        await entry.setSnapshot(AsyncResult.success(today({ today: threadId })));
      }
      await entry.setSnapshot(
        AsyncResult.success(
          today({ today: threadId, status: { availability: "watcher-down", detail: null } }),
        ),
      );
      expect(actions.open).toHaveBeenCalledExactlyOnceWith(target);
    },
  );

  it("ignores a response from a primary environment that was switched away during the start", async () => {
    const response = Promise.withResolvers<unknown>();
    actions.start.mockReturnValueOnce(response.promise);
    using entry = await renderEntry();
    await entry.setSnapshot(AsyncResult.success(today()));
    await act(() => entry.button!.click());
    await entry.setPrimary(otherEnvironmentId);
    await act(() => response.resolve(AsyncResult.success({ created: true, threadId })));
    expect(actions.open).not.toHaveBeenCalled();
  });

  it("opens the recovered thread when Home is visible again", async () => {
    actions.start.mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
    using entry = await renderEntry();
    await entry.setSnapshot(AsyncResult.success(today()));
    await act(() => entry.button!.click());
    await entry.setVisible(false);
    await entry.setSnapshot(AsyncResult.success(today({ today: threadId })));
    expect(actions.open).not.toHaveBeenCalled();
    await entry.setVisible(true);
    expect(actions.open).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("does not navigate again when a user opened the arriving thread before the response", async () => {
    const response = Promise.withResolvers<unknown>();
    actions.start.mockReturnValueOnce(response.promise);
    using entry = await renderEntry();
    await entry.setSnapshot(AsyncResult.success(today()));
    await act(() => entry.button!.click());
    await entry.setSnapshot(AsyncResult.success(today({ today: threadId })));
    await act(() => entry.button!.click());
    await act(() => response.resolve(AsyncResult.success({ created: true, threadId })));
    expect(actions.open).toHaveBeenCalledExactlyOnceWith(target);
  });
});
