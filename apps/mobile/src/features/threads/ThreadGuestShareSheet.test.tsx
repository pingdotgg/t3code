import {
  AuthFilesystemReadScope,
  EnvironmentId,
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
  sharing: { canReadFiles: true, messages: [] as Array<{ status: "pending" | "dismissed" }> },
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
        ? { projection: { thread: { updatedAt: DateTime.makeUnsafe(created.updatedAt) } } }
        : atom.value,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { createGuestShare: { permissionAtom: () => ({ value: true }) } },
  environmentServerConfigsAtom: {
    value: new Map([
      [
        "test",
        {
          environment: {
            capabilities: { guestSharePermissions: true, guestShareFullAccess: true },
          },
        },
      ],
    ]),
  },
}));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: (_id: string, scope: string) =>
    scope !== AuthFilesystemReadScope || sharing.canReadFiles,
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
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/SheetHeader", () => ({ SheetHeader: () => null }));
vi.mock("../../components/ui/ScreenContent", () => ({ ScreenContent: Slot }));
vi.mock("../../components/ui/Dialog", () => ({}));
vi.mock("../../native/StackHeader", () => ({ NativeStackScreenOptions: () => null }));
vi.mock("../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: () => true }));

import { ThreadGuestShareSheet } from "./ThreadGuestShareSheet";

it.each(["expired", "stopped", "redeemed"] as const)(
  "hides a created link after it is %s, while keeping it through projection catch-up",
  async (change) => {
    created.share = undefined;
    created.updatedAt = "1970-01-01T00:00:00.000Z";
    sharing.messages = [];
    sharing.canReadFiles = change !== "expired";
    const permission = change === "expired" ? "trusted" : "full";
    const share: ThreadGuestShare = {
      id: GuestShareId.make("created"),
      permission,
      host: "env.t3.test",
      createdAt: "1970-01-01T00:00:00.100Z",
      expiresAt: change === "expired" ? "1970-01-01T00:00:01.000Z" : null,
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
      const button = (label: string) =>
        [...container.querySelectorAll("button")].find((button) => button.textContent === label)!;
      const click = (label: string) => act(async () => button(label).click());
      expect(button("Full access").disabled).toBe(!sharing.canReadFiles);
      await click(permission === "full" ? "Full access" : "Trusted guest");
      await click("Create new link");
      expect(created.command).toHaveBeenCalledWith({
        environmentId: "test",
        input: { threadId: "thread", permission },
      });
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
