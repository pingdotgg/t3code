import { SIDE_CHAT_LOST_REPLY_RESENDS } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";

const device = vi.hoisted(() => ({
  secureStore: new Map<string, string>(),
  shells: new Map<string, { latestRun: null; latestUserMessageAt: string | null }>(),
  forkCommands: new Map<string, string>(),
  turnTargets: [] as string[],
  turnResends: [] as unknown[],
  loseForkReply: true,
  ids: 0,
}));

vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0,
  getItem: (key: string) => device.secureStore.get(key) ?? null,
  setItem: (key: string, value: string) => void device.secureStore.set(key, value),
  deleteItemAsync: async (key: string) => void device.secureStore.delete(key),
}));
vi.mock("gt-react-native", () => ({
  msg: (text: string) => text,
  useGT: () => (strings: TemplateStringsArray) => strings.join(""),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => `id-${++device.ids}` }));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => vi.fn() }));
vi.mock("./threadForkNavigation", () => ({
  waitForThreadShell: async (ref: { threadId: string }) => device.shells.has(ref.threadId),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: (threadId: string) => device.shells.get(threadId) ?? null },
}));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: (ref: { threadId: string }) => ref.threadId },
  threadEnvironment: {
    forkSideChat: "fork",
    delete: "delete",
    setRuntimeMode: "setRuntimeMode",
    startTurn: "startTurn",
  },
}));
// The server dedupes forks by command id, so a resent command reuses the side chat it made.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (command: string) =>
    async (call: {
      input: {
        commandId: string;
        targetThreadId: string;
        threadId: string;
        lostReplyResends?: number;
      };
    }) => {
      if (command === "fork") {
        const { commandId, targetThreadId } = call.input;
        if (!device.forkCommands.has(commandId)) {
          device.forkCommands.set(commandId, targetThreadId);
          device.shells.set(targetThreadId, { latestRun: null, latestUserMessageAt: null });
        }
        if (device.loseForkReply) return { _tag: "Failure", cause: Cause.interrupt() };
      }
      if (command === "startTurn") {
        device.turnTargets.push(call.input.threadId);
        device.turnResends.push(call.input.lostReplyResends);
      }
      return { _tag: "Success", value: undefined };
    },
}));

describe("useStartSideChat", () => {
  it("resends the fork whose reply was lost after the app restarts", async () => {
    const source = {
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("parent"),
    };
    const message = { text: "What should we check?", attachments: [], titleSeed: "Check" };
    const settings = {
      runtimeMode: "full-access",
      modelSelection: { instanceId: "replay", model: "replay" },
    } as unknown as Parameters<ReturnType<typeof useStartSideChat>>[2];

    let { useStartSideChat } = await import("./useStartSideChat");
    expect(await useStartSideChat()(source, message, settings)).toBe(false);

    vi.resetModules();
    device.loseForkReply = false;
    ({ useStartSideChat } = await import("./useStartSideChat"));
    expect(await useStartSideChat()(source, message, settings)).toBe(true);

    expect(device.forkCommands.size).toBe(1);
    expect(device.turnTargets).toEqual([...device.forkCommands.values()]);
    // The message waits out reconnects until the server confirms it by its command id.
    expect(device.turnResends).toEqual([SIDE_CHAT_LOST_REPLY_RESENDS]);
  });
});
