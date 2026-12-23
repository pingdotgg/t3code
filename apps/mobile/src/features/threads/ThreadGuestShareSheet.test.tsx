import { EnvironmentId, GuestShareId, ThreadId, type ThreadGuestShare } from "@t3tools/contracts";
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
  sharing: {
    supportsOptions: false,
    full: false,
    canGrantFull: false,
    messages: [] as Array<{ status: "pending" | "dismissed" }>,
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
                runtimeMode: sharing.full ? "full-access" : "approval-required",
              },
            },
          }
        : atom.value,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    createGuestShare: {
      permissionAtom: (_id: string, input?: { mode: string }) => ({
        get value() {
          return input?.mode !== "full-access" || sharing.canGrantFull;
        },
      }),
    },
  },
  environmentServerConfigsAtom: {
    get value() {
      return new Map([
        [
          "test",
          { supportsGuestShareModes: true, supportsGuestShareOptions: sharing.supportsOptions },
        ],
      ]);
    },
  },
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
vi.mock("../../components/ui/AppText", () => ({
  AppText: Slot,
  AppTextInput: ({
    value,
    onChangeText,
  }: {
    value: string;
    onChangeText: (text: string) => void;
  }) => (
    <input value={value} onInput={(event) => onChangeText(event.currentTarget.value)} readOnly />
  ),
}));
vi.mock("../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
    selected,
  }: {
    options: ReadonlyArray<{ value: string; label: string }>;
    onSelect: (unit: string) => void;
    selected: string;
  }) => (
    <select value={selected} onChange={(event) => onSelect(event.currentTarget.value)}>
      {options.map(({ value, label }) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
    </select>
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
vi.mock("../../components/ui/ListSection", () => ({ ListSection: Slot }));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    selected: boolean;
    disabled: boolean;
    onPress: () => void;
  }) => (
    <button role="radio" aria-checked={selected} disabled={disabled} onClick={onPress}>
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

it.each([
  "expired",
  "stopped",
  "redeemed",
  "access mismatch",
  "duration mismatch",
  "full access",
] as const)(
  "shows only current guest links matching the selected access and duration (%s)",
  async (change) => {
    created.share = undefined;
    created.updatedAt = "1970-01-01T00:00:00.000Z";
    sharing.messages = [];
    sharing.supportsOptions = change === "duration mismatch" || change === "full access";
    sharing.full = change === "full access";
    sharing.canGrantFull = false;
    const share: ThreadGuestShare = {
      id: GuestShareId.make("created"),
      ...(change === "redeemed" ? { mode: "direct" as const } : {}),
      ...(change === "full access" ? { mode: "full-access" as const } : {}),
      host: "env.t3.test",
      createdAt: "1970-01-01T00:00:00.100Z",
      expiresAt: change === "full access" ? "1970-01-31T00:00:00.100Z" : "1970-01-02T00:00:00.100Z",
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
      const createButton = () =>
        container.querySelector<HTMLButtonElement>("button:not([role=radio])")!;
      const selected = () =>
        container.querySelector('[role=radio][aria-checked="true"]')?.textContent;
      expect(selected()).toBe("Review each message");
      const options = Array.from(
        container.querySelectorAll<HTMLButtonElement>("button[role=radio]"),
      );
      const full = options.find((button) => button.textContent === "Full access");
      if (sharing.supportsOptions) {
        expect(full?.disabled).toBe(true);
        sharing.canGrantFull = true;
        await act(renderSheet);
        expect(full?.disabled).toBe(!sharing.full);
        const duration = container.querySelector("input")!;
        const unit = container.querySelector("select")!;
        expect(duration.value).toBe("24");
        expect(unit.value).toBe("hours");
        await act(() => {
          unit.value = "days";
          unit.dispatchEvent(new Event("change", { bubbles: true }));
          duration.value = "31";
          duration.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(createButton().disabled).toBe(true);
        await act(() => {
          duration.value = "30";
          duration.dispatchEvent(new Event("input", { bubbles: true }));
        });
        expect(createButton().disabled).toBe(false);
        if (sharing.full) {
          await act(() => full!.click());
          expect(createButton().textContent).toBe("Create full access link");
        }
      } else {
        expect(full).toBeUndefined();
        expect(container.querySelector("input")).toBeNull();
      }
      if (change === "access mismatch" || change === "redeemed") {
        const mode = change === "access mismatch" ? "View only" : "Direct chat";
        await act(async () => options.find((button) => button.textContent === mode)!.click());
      }
      await act(async () => createButton().click());
      if (sharing.supportsOptions) {
        expect(created.command).toHaveBeenCalledWith({
          environmentId: "test",
          input: {
            threadId: "thread",
            mode: sharing.full ? "full-access" : "review",
            durationMinutes: 43200,
          },
        });
      }
      if (change === "access mismatch" || change === "duration mismatch") {
        // A stale host may silently ignore the new mode. Never offer its writable link for sharing.
        expect(container.textContent).not.toContain(url);
        expect(container.textContent).toContain("Update the host");
        return;
      }
      expect(container.textContent).toContain(url);
      created.share = share;
      created.updatedAt = share.createdAt;
      await act(renderSheet);
      expect(container.textContent).toContain(url);
      expect(container.textContent).toContain("Copy");
      if (change === "expired") {
        await act(() => vi.advanceTimersByTimeAsync(86_400_101));
      } else if (change === "full access") {
        await act(() => vi.advanceTimersByTimeAsync(2 ** 31));
        expect(container.textContent).toContain(url);
        await act(() => vi.advanceTimersByTimeAsync(30 * 86_400_000 - 2 ** 31 + 101));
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
      expect(selected()).toBe("Review each message");
    } finally {
      act(() => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
      created.command.mockReset();
      created.share = undefined;
    }
  },
);
