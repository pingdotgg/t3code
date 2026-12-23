import { EnvironmentId, GuestShareId, ThreadId, type ThreadGuestShare } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { Slot, created } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  created: {
    share: undefined as ThreadGuestShare | null | undefined,
    sequence: 0,
    updatedAt: "1970-01-01T00:00:00.000Z",
    command: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: Slot,
  View: Slot,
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
        ? {
            projection: {
              thread: {
                updatedAt: DateTime.makeUnsafe(created.updatedAt),
                guestShare: created.share,
              },
            },
          }
        : atom.value,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => ({ value: { guestShareLimits: true } }),
    createGuestShare: { permissionAtom: () => ({ value: true }) },
  },
  environmentServerConfigsAtom: {},
}));
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: {
    threadAtom: () => ({ value: "thread" }),
    sequenceAtom: () => ({
      get value() {
        return created.sequence;
      },
    }),
    statusAtom: () => ({ value: "ready" }),
    errorAtom: () => ({ value: null }),
  },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => created.command }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: Slot,
  AppTextInput: ({
    value,
    onChangeText,
  }: {
    value: string;
    onChangeText: (value: string) => void;
  }) => (
    <input
      aria-label="Guest limit"
      value={value}
      onInput={(event) => onChangeText(event.currentTarget.value)}
    />
  ),
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    onValueChange,
  }: {
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <input
      aria-label="No limit"
      type="checkbox"
      checked={value}
      onChange={(event) => onValueChange(event.currentTarget.checked)}
    />
  ),
}));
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
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";

it.each(["expired", "stopped", "redeemed", "filled", "replaced"] as const)(
  "hides a created link after it is %s, while keeping it through projection catch-up",
  async (change) => {
    created.share = undefined;
    created.sequence = 1;
    const share: ThreadGuestShare = {
      id: GuestShareId.make("created"),
      host: "env.t3.test",
      createdAt: "1970-01-01T00:00:00.100Z",
      expiresAt: "1970-01-01T00:00:01.000Z",
      guestName: null,
      messages: [],
      ...(change === "filled" ? { guestCount: { joined: 0, limit: 2 } } : {}),
      ...(change === "replaced" ? { guestCount: { joined: 0, limit: null } } : {}),
    };
    const url = "https://env.t3.test/guest#invite";
    const legacy = change === "redeemed";
    created.updatedAt = legacy ? "1970-01-01T00:00:00.000Z" : share.createdAt;
    created.command.mockResolvedValue({
      _tag: "Success",
      value: { url, share, ...(legacy ? {} : { sequence: 2 }) },
    });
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
      const limit = container.querySelector<HTMLInputElement>('input[aria-label="Guest limit"]')!;
      expect(limit.value).toBe("1");
      if (change === "filled") {
        await act(() => {
          limit.value = "2";
          limit.dispatchEvent(new Event("input", { bubbles: true }));
        });
      } else if (change === "replaced") {
        await act(() =>
          container.querySelector<HTMLInputElement>('input[aria-label="No limit"]')!.click(),
        );
      }
      await act(async () => container.querySelector("button")!.click());
      expect(created.command).toHaveBeenCalledWith({
        environmentId: "test",
        input: {
          threadId: "thread",
          ...(share.guestCount === undefined ? {} : { maxGuests: share.guestCount.limit }),
        },
      });
      expect(container.textContent).toContain(url);
      created.share = share;
      created.sequence = 2;
      created.updatedAt = share.createdAt;
      await act(renderSheet);
      expect(container.textContent).toContain(url);
      expect(container.textContent).toContain("Copy");
      if (change === "expired") {
        await act(() => vi.advanceTimersByTimeAsync(1000));
      } else {
        created.sequence = 3;
        if (change === "filled") {
          created.share = { ...share, guestCount: { joined: 1, limit: 2 } };
          await act(renderSheet);
          expect(container.textContent).toContain(url);
        }
        created.share =
          change === "redeemed"
            ? { ...share, guestName: "Sam" }
            : change === "filled"
              ? { ...share, guestCount: { joined: 2, limit: 2 } }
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
