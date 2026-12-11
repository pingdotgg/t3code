import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const platform = vi.hoisted(() => ({
  writeCacheFile: async (_name: string, _contents: string): Promise<void> => undefined,
}));
vi.mock("../platform/native.ts", () => ({
  t3Platform: () => ({
    readCacheFile: async () => undefined,
    writeCacheFile: (name: string, contents: string) => platform.writeCacheFile(name, contents),
    randomBytes: (length: number) => new Uint8Array(length).buffer,
  }),
}));
vi.mock("../i18n/messages.ts", () => ({ m: (text: string) => text }));
vi.mock("./composerAttachments.ts", () => ({
  discardAttachmentFiles: () => undefined,
  uploadAttachmentsForSend: async () => ({ _tag: "Uploaded", references: [] }),
}));
vi.mock("./environments.ts", () => ({
  environmentShell: { statusAtom: () => Atom.make("cached") },
}));
vi.mock("./server.ts", () => ({
  environmentSession: { sessionStateAtom: () => Atom.make(null) },
  sessionHasScope: () => false,
}));
vi.mock("./threadList.ts", () => ({
  workspaceConnections: { environmentsAtom: Atom.make([]) },
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: { threadShellsAtom: Atom.make([]) },
  threadEnvironment: { startTurn: null },
  undeliveredThreadKeysAtom: Atom.make(new Set<string>()).pipe(Atom.keepAlive),
}));
vi.mock("../ui/uikit.ts", () => ({ alert: () => undefined }));
vi.mock("./vcs.ts", () => ({ gitEnvironment: { preparePullRequestThread: null } }));

import { appAtomRegistry } from "./registry.ts";
import { enqueueNewChat, threadOutboxAtom } from "./threadOutbox.ts";

it("does not keep a new chat whose save to disk failed", async () => {
  platform.writeCacheFile = async () => {
    throw new Error("disk full");
  };

  await enqueueNewChat({
    environmentId: EnvironmentId.make("offline-env"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    commandId: CommandId.make("command-1"),
    text: "hello",
    attachments: [],
    title: "hello",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    projectId: ProjectId.make("project-1"),
    projectTitle: "Project",
    projectCwd: "/project",
    workspaceMode: "local",
    branch: null,
    startFromOrigin: false,
    createdAt: "2026-12-01T00:00:00.000Z",
  }).catch(() => undefined);

  // The reconnect drain would otherwise send a chat the user was told did not save.
  expect(appAtomRegistry.get(threadOutboxAtom)).toEqual([]);
});
