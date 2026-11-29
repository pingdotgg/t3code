import { renderToStaticMarkup } from "react-dom/server";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { EnvironmentId, ThreadId, type ModelSelection } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  commands: {} as Record<string, (input: unknown) => unknown>,
  shell: { runtimeMode: "full-access" } as { readonly runtimeMode: string } | null,
  shellArrives: true,
  openLinkedThread: (_target: unknown) => {},
  updateDraft: (_key: string, _settings: unknown) => {},
  alert: (_title: string, _detail?: string) => {},
}));

vi.mock("gt-react-native", () => ({
  msg: (text: string) => text,
  useGT: () => (text: string) => text,
}));
vi.mock("../../i18n/messages", () => ({ m: (text: string) => text }));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string, detail?: string) => harness.alert(title, detail),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "side-chat" }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => harness.shell } }));
vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: () => "shell" },
  threadEnvironment: {
    forkSideChat: "fork",
    delete: "delete",
    setRuntimeMode: "mode",
    startTurn: "turn",
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (input: unknown) => harness.commands[command]!(input),
}));
vi.mock("../../state/use-composer-drafts", () => ({
  updateComposerDraftSettings: (key: string, settings: unknown) =>
    harness.updateDraft(key, settings),
}));
vi.mock("./threadForkNavigation", () => ({
  waitForThreadShell: async () => harness.shellArrives,
}));
vi.mock("./useOpenLinkedThread", () => ({
  useOpenLinkedThread: () => (target: unknown) => harness.openLinkedThread(target),
}));

import { useStartSideChat } from "./useStartSideChat";

type CommandResult = AsyncResult.AsyncResult<void, unknown>;
const success = (): CommandResult => AsyncResult.success(undefined);
const command = () => vi.fn<(input: unknown) => Promise<CommandResult>>(async () => success());
const source = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("parent") };
const modelSelection = { instanceId: "codex", model: "gpt-5.4" } as unknown as ModelSelection;
const settings = { runtimeMode: "approval-required", modelSelection } as const;
const sideChat = { environmentId: "env", threadId: "side-chat" };

let commands: Record<"fork" | "delete" | "mode" | "turn", ReturnType<typeof command>>;
let openLinkedThread: ReturnType<typeof vi.fn<(target: unknown) => void>>;
let updateDraft: ReturnType<typeof vi.fn<(key: string, settings: unknown) => void>>;

beforeEach(() => {
  commands = { fork: command(), delete: command(), mode: command(), turn: command() };
  harness.commands = commands;
  harness.shell = { runtimeMode: "full-access" };
  harness.shellArrives = true;
  openLinkedThread = vi.fn<(target: unknown) => void>();
  harness.openLinkedThread = openLinkedThread;
  updateDraft = vi.fn<(key: string, settings: unknown) => void>();
  harness.updateDraft = updateDraft;
  harness.alert = vi.fn();
});

// One render keeps the hook's guard, which the returned callback closes over.
function renderStart() {
  let start: ReturnType<typeof useStartSideChat> | undefined;
  function Probe() {
    start = useStartSideChat();
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return { start: start! };
}

it("opens an empty side chat without sending a turn, seeded with the parent's settings", async () => {
  const hook = renderStart();
  expect(await hook.start(source, undefined, settings)).toBe(true);
  expect(commands.fork).toHaveBeenCalledExactlyOnceWith({
    environmentId: "env",
    input: {
      sourceThreadId: "parent",
      targetThreadId: "side-chat",
      title: "Side chat",
      creationSource: "mobile",
    },
  });
  expect(commands.mode).toHaveBeenCalledWith({
    environmentId: "env",
    input: expect.objectContaining({ threadId: "side-chat", runtimeMode: "approval-required" }),
  });
  expect(commands.turn).not.toHaveBeenCalled();
  expect(updateDraft).toHaveBeenCalledExactlyOnceWith("env:side-chat", { modelSelection });
  expect(openLinkedThread).toHaveBeenCalledExactlyOnceWith(sideChat);
  expect(commands.delete).not.toHaveBeenCalled();
});

it("sends the message before opening a side chat started with one", async () => {
  const hook = renderStart();
  const message = { text: "why?", attachments: [], titleSeed: "why?" };
  expect(await hook.start(source, message, settings)).toBe(true);
  expect(commands.turn).toHaveBeenCalledExactlyOnceWith({
    environmentId: "env",
    input: expect.objectContaining({
      threadId: "side-chat",
      message: expect.objectContaining({ role: "user", text: "why?" }),
      modelSelection,
      titleSeed: "why?",
    }),
  });
  expect(updateDraft).not.toHaveBeenCalled();
  expect(openLinkedThread).toHaveBeenCalledExactlyOnceWith(sideChat);
});

it("starts one side chat at a time and frees the guard once it settles", async () => {
  const hook = renderStart();
  let releaseFork: () => void = () => {};
  commands.fork.mockImplementationOnce(
    () => new Promise((resolve) => (releaseFork = () => resolve(success()))),
  );
  const first = hook.start(source, undefined, settings);
  expect(await hook.start(source, undefined, settings)).toBe(false);
  releaseFork();
  expect(await first).toBe(true);
  expect(commands.fork).toHaveBeenCalledOnce();
  expect(await hook.start(source, undefined, settings)).toBe(true);
  expect(commands.fork).toHaveBeenCalledTimes(2);
});

it.each([
  {
    name: "the shell never arrives",
    arrange: () => {
      harness.shellArrives = false;
    },
  },
  {
    name: "the permission mode fails",
    arrange: () => {
      commands.mode.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("denied"))));
    },
  },
])("drops the side chat a failed empty start leaves behind when $name", async ({ arrange }) => {
  const hook = renderStart();
  arrange();
  expect(await hook.start(source, undefined, settings)).toBe(false);
  expect(commands.delete).toHaveBeenCalledExactlyOnceWith({
    environmentId: "env",
    input: { threadId: "side-chat", onlyIfUnused: true },
  });
  expect(openLinkedThread).not.toHaveBeenCalled();
  expect(harness.alert).toHaveBeenCalledOnce();
  harness.shellArrives = true;
  expect(await hook.start(source, undefined, settings)).toBe(true);
});
