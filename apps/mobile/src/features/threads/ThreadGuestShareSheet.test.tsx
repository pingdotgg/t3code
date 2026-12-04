import {
  EnvironmentId,
  GuestId,
  GuestShareId,
  ThreadId,
  type ThreadGuestShare,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, sharing, created } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  created: {
    share: undefined as ThreadGuestShare | null | undefined,
    updatedAt: "1970-01-01T00:00:00.000Z",
    command: vi.fn(),
  },
  sharing: { messages: [] as Array<{ status: "pending" | "dismissed" }> },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
  TextInput: ({
    value,
    onChangeText,
    accessibilityLabel,
  }: {
    value: string;
    onChangeText: (text: string) => void;
    accessibilityLabel: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      value={value}
      onChange={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
  Share: {},
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: () => {} }),
  usePreventRemove: () => {},
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { value: unknown }, select?: (value: unknown) => unknown) =>
    select
      ? select(atom.value)
      : atom.value === "thread"
        ? { projection: { thread: { updatedAt: DateTime.makeUnsafe(created.updatedAt) } } }
        : atom.value,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { createGuestShare: { permissionAtom: () => ({ value: true }) } },
  environmentServerConfigsAtom: {},
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    threadAtom: () => ({ value: "thread" }),
    statusAtom: () => ({ value: "ready" }),
    errorAtom: () => ({ value: null }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => created.command }));
vi.mock("./ThreadGuestShareBar", () => ({
  useThreadGuestShare: () =>
    created.share !== undefined
      ? created.share
      : {
          guestName: null,
          expiresAt: "1970-01-01T00:00:01.000Z",
          messages: sharing.messages,
        },
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Slot }));
vi.mock("../../components/ui/ListToggleRow", () => ({
  ListToggleRow: ({
    description,
    disabled,
    onValueChange,
  }: {
    description: string;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <span data-auto-send={disabled ? "disabled" : "enabled"} onClick={() => onValueChange(true)}>
      {description}
    </span>
  ),
}));
vi.mock("../../components/ui/NumberField", () => ({ NumberField: () => null }));
vi.mock("../../components/ui/SegmentedControl", () => ({ SegmentedControl: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";

it("stops treating a retained guest link as active when it expires", async () => {
  sharing.messages = [];
  created.share = undefined;
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const renderSheet = () =>
    root.render(
      <ThreadGuestShareSheet
        route={{
          params: {
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make("thread"),
          },
        }}
      />,
    );
  try {
    await act(renderSheet);
    expect(container.textContent).toContain("A guest link is active.");
    expect(container.querySelector("button")?.textContent).toBe("Create new link");

    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(container.textContent).not.toContain("A guest link is active.");
    expect(container.querySelector("button")?.textContent).toBe("Create link");
    sharing.messages = [{ status: "pending" }];
    await act(renderSheet);
    expect(container.querySelector("button")?.disabled).toBe(true);
    expect(container.textContent).toContain("Send or dismiss pending guest messages");

    sharing.messages = [{ status: "dismissed" }];
    await act(renderSheet);
    expect(container.querySelector("button")?.disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each(["expired", "stopped", "replaced", "redeemed"] as const)(
  "hides a created link after it is %s, while keeping it through projection catch-up",
  async (change) => {
    created.share = undefined;
    created.updatedAt = "1970-01-01T00:00:00.000Z";
    sharing.messages = [];
    const share: ThreadGuestShare = {
      id: GuestShareId.make("created"),
      host: "env.t3.test",
      createdAt: "1970-01-01T00:00:00.100Z",
      expiresAt: "1970-01-01T00:00:01.000Z",
      guestName: null,
      messages: [],
    };
    const url = "https://env.t3.test/guest#invite";
    created.command.mockResolvedValue({ _tag: "Success", value: { url, share } });
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const renderSheet = () =>
      root.render(
        <ThreadGuestShareSheet
          route={{
            params: {
              environmentId: EnvironmentId.make("test"),
              threadId: ThreadId.make("thread"),
            },
          }}
        />,
      );
    try {
      await act(renderSheet);
      await act(async () => container.querySelector("button")!.click());
      expect(container.textContent).toContain(url);
      created.share = share;
      created.updatedAt = share.createdAt;
      await act(renderSheet);
      expect(container.textContent).toContain(url);
      expect(container.textContent).toContain("Copy");
      if (change === "expired") {
        await act(() => vi.advanceTimersByTimeAsync(1000));
      } else {
        created.updatedAt = "1970-01-01T00:00:00.200Z";
        created.share =
          change === "redeemed"
            ? { ...share, guestName: "Sam" }
            : { ...share, id: GuestShareId.make("other") };
        if (change === "stopped") created.share = null;
        await act(renderSheet);
      }
      expect(container.textContent).not.toContain(url);
      expect(container.textContent).not.toContain("Copy");
      expect(container.textContent).not.toContain("Share");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
      created.command.mockReset();
      created.share = undefined;
    }
  },
);

it("creates a link with the chosen options and keeps it shown until every guest joined", async () => {
  created.share = undefined;
  created.updatedAt = "1970-01-01T00:00:00.000Z";
  sharing.messages = [];
  const share: ThreadGuestShare = {
    id: GuestShareId.make("pair"),
    host: "env.t3.test",
    createdAt: "1970-01-01T00:00:00.100Z",
    expiresAt: "1970-01-02T00:00:00.000Z",
    guestName: null,
    messages: [],
    maxGuests: 2,
  };
  const url = "https://env.t3.test/guest#pair";
  created.command.mockResolvedValue({ _tag: "Success", value: { url, share } });
  vi.useFakeTimers();
  vi.setSystemTime(0);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const renderSheet = () =>
    root.render(
      <ThreadGuestShareSheet
        route={{
          params: { environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("thread") },
        }}
      />,
    );
  try {
    await act(renderSheet);
    await act(async () => container.querySelector("button")!.click());
    expect(created.command).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("test"),
      input: {
        threadId: ThreadId.make("thread"),
        ttlMs: 86_400_000,
        maxGuests: 1,
        autoSend: false,
      },
    });
    const joined = (names: ReadonlyArray<string>): ThreadGuestShare => ({
      ...share,
      guestName: names[0] ?? null,
      guests: names.map((name) => ({
        id: GuestId.make(name),
        name,
        joinedAt: "1970-01-01T00:00:00.200Z",
      })),
    });
    created.updatedAt = "1970-01-01T00:00:00.200Z";
    created.share = joined(["Ann"]);
    await act(renderSheet);
    expect(container.textContent).toContain(url);
    created.share = joined(["Ann", "Bea"]);
    await act(renderSheet);
    expect(container.textContent).not.toContain(url);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    created.command.mockReset();
    created.share = undefined;
  }
});

it("blocks an invalid token budget and allows auto-send only with a budget", async () => {
  created.share = null;
  sharing.messages = [];
  created.command.mockResolvedValue({
    _tag: "Success",
    value: {
      url: "https://env.t3.test/guest#auto",
      share: {
        id: GuestShareId.make("auto"),
        host: "env.t3.test",
        createdAt: "1970-01-01T00:00:00.100Z",
        expiresAt: "2999-01-01T00:00:00.000Z",
        guestName: null,
        messages: [],
      },
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const type = async (text: string) => {
    const input = container.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const autoSend = () => container.querySelector<HTMLElement>("[data-auto-send]")!;
  const create = () => container.querySelector("button")!;
  try {
    await act(() =>
      root.render(
        <ThreadGuestShareSheet
          route={{
            params: {
              environmentId: EnvironmentId.make("test"),
              threadId: ThreadId.make("thread"),
            },
          }}
        />,
      ),
    );
    expect(autoSend().dataset.autoSend).toBe("disabled");
    expect(autoSend().textContent).toContain("Set a token budget");

    for (const invalid of ["0", "-5", "1.5", "9007199254740992"]) {
      await type(invalid);
      expect(create().disabled).toBe(true);
      expect(container.textContent).toContain("Enter a whole number of tokens");
    }

    await type("5000");
    expect(create().disabled).toBe(false);
    expect(autoSend().dataset.autoSend).toBe("enabled");
    await act(async () => autoSend().click());
    await act(async () => create().click());
    expect(created.command).toHaveBeenCalledWith({
      environmentId: EnvironmentId.make("test"),
      input: {
        threadId: ThreadId.make("thread"),
        ttlMs: 86_400_000,
        maxGuests: 1,
        autoSend: true,
        tokenBudget: 5000,
      },
    });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    created.command.mockReset();
    created.share = undefined;
  }
});
