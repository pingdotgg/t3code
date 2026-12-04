import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, beforeEach, vi } from "vite-plus/test";

const harness = vi.hoisted(() => {
  const files = new Map<string, string>();
  const events: Array<string> = [];
  let failClassicWrite = false;

  class MockDirectory {
    readonly path: string;
    constructor(parent: string | { readonly path?: string }, name: string) {
      const base = typeof parent === "string" ? parent : (parent.path ?? "");
      this.path = `${base}/${name}`;
    }
    create() {}
  }

  class MockFile {
    readonly parentDirectory: MockDirectory;
    readonly name: string;
    constructor(parent: MockDirectory, name: string) {
      this.parentDirectory = parent;
      this.name = name;
    }
    get fullPath() {
      return `${this.parentDirectory.path}/${this.name}`;
    }
    get exists() {
      return files.has(this.fullPath);
    }
    create() {}
    delete() {
      files.delete(this.fullPath);
    }
    async text() {
      return files.get(this.fullPath) ?? "";
    }
    async write(contents: string) {
      if (failClassicWrite && this.name.startsWith("classic-drafts.json")) {
        throw new Error("classic store disk full");
      }
      files.set(this.fullPath, contents);
    }
    moveSync(target: MockFile) {
      const data = files.get(this.fullPath) ?? "";
      files.delete(this.fullPath);
      files.set(target.fullPath, data);
      events.push(`disk:${target.name}`);
    }
  }

  return {
    files,
    events,
    manager: null as unknown as ReturnType<
      typeof import("../../state/thread-outbox-manager").createThreadOutboxManager
    >,
    Directory: MockDirectory,
    File: MockFile,
    setFailClassicWrite(value: boolean) {
      failClassicWrite = value;
    },
    reset() {
      files.clear();
      events.length = 0;
      failClassicWrite = false;
      files.set(
        "/documents/composer-drafts/drafts.json",
        JSON.stringify({ schemaVersion: 1, drafts: {} }),
      );
    },
  };
});

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("expo-file-system", () => ({
  Directory: harness.Directory,
  File: harness.File,
  Paths: { document: "/documents" },
}));
vi.mock("../../lib/composerImages", () => ({
  removePersistedComposerAttachmentFile: vi.fn(async () => undefined),
}));
vi.mock("../../lib/uuid", () => ({
  uuidv4: () => "00000000-0000-4000-8000-000000000000",
  randomHex: () => "abcd",
}));
vi.mock("../../lib/attachmentUpload", () => ({
  prepareTurnAttachments: vi.fn(),
}));
vi.mock("../../state/composer-attachment-uploads", () => ({
  uploadComposerAttachmentShared: vi.fn(),
}));
vi.mock("../../state/projects", () => ({ environmentProjects: {} }));
vi.mock("../../state/workspace", () => ({ workspaceConnections: {} }));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return { serverEnvironment: { configValueAtom: Atom.family(() => Atom.make(null)) } };
});
vi.mock("../../state/git", () => ({ gitEnvironment: {} }));
vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    threadEnvironment: {},
    environmentThreadDetails: {
      stateAtom: () => Atom.make({ data: Option.none(), sequence: 0 }).pipe(Atom.keepAlive),
    },
  };
});
vi.mock("../../state/session", () => ({
  environmentSession: {},
  readEnvironmentScope: () => true,
  sessionHasScope: () => true,
}));
vi.mock("../../state/use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editingQueuedMessageIdsAtom: Atom.make<Record<string, boolean>>({}).pipe(Atom.keepAlive),
    dispatchingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    retryingQueuedMessageIdsAtom: Atom.make({}).pipe(Atom.keepAlive),
    threadOutboxShellStatusesAtom: Atom.make(new Map()),
  };
});
vi.mock("../../state/thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("../../state/thread-outbox-manager");
  const { appAtomRegistry } = await import("../../state/atom-registry");
  harness.manager = createThreadOutboxManager({
    registry: appAtomRegistry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: async () => undefined,
      remove: async () => undefined,
    },
  });
  const manager = harness.manager;
  return {
    threadOutboxManager: manager,
    flushThreadOutbox: async () => undefined,
    confirmThreadOutboxMessageQueued: (message: never) => manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: never, expectedRevision?: number) =>
      manager.update(message, expectedRevision),
    threadOutboxRevision: (messageId: never) => manager.revisionOf(messageId),
  };
});

import { appAtomRegistry } from "../../state/atom-registry";
import { restoredNewTaskDraftKey } from "../../state/new-task-draft-key";
import { pendingThreadCreationOutcomesAtom } from "../../state/pending-thread-creation";
import { threadComposerErrorsAtom } from "../../state/thread-composer-error";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { restoreRejectedQueuedMessage } from "../../state/threadOutboxDelivery";
import * as composerDrafts from "../../state/use-composer-drafts";
import {
  readClassicDraft,
  resetClassicDraftStoreForTests,
  waitForClassicDraftsLoaded,
} from "./classicDraftStore";

function failedLaunchMessage(messageId: string, chat: boolean | undefined): QueuedThreadMessage {
  return {
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make(messageId),
    commandId: CommandId.make(`cmd-${messageId}`),
    text: "Failed launch prompt",
    attachments: [],
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    creation: {
      projectId: ProjectId.make("project-1"),
      workspaceMode: "local",
      branch: null,
      worktreePath: null,
      ...(chat === undefined ? {} : { chat }),
    },
    createdAt: "2026-11-21T00:00:00.000Z",
  };
}

describe("failed-launch recovery Classic persistence (#585)", () => {
  beforeEach(() => {
    harness.reset();
    resetClassicDraftStoreForTests();
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {});
    appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
    appAtomRegistry.set(threadComposerErrorsAtom, {});
    appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  });

  afterEach(() => {
    harness.reset();
    resetClassicDraftStoreForTests();
    appAtomRegistry.set(composerDrafts.composerDraftsAtom, {});
    appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
    appAtomRegistry.set(threadComposerErrorsAtom, {});
    appAtomRegistry.set(harness.manager.queuedMessagesByThreadKeyAtom, {});
  });

  it.effect("persists classic mode durably before publishing a restored Classic draft (#585)", () =>
    Effect.gen(function* () {
      const message = failedLaunchMessage("msg-classic-fail", false);
      const draftKey = restoredNewTaskDraftKey(message.messageId);
      let firstPublishSawClassic: boolean | null = null;
      const unsubscribe = appAtomRegistry.subscribe(composerDrafts.composerDraftsAtom, (drafts) => {
        if (firstPublishSawClassic === null && drafts[draftKey] !== undefined) {
          harness.events.push("atom:draft-published");
          firstPublishSawClassic = readClassicDraft(draftKey);
        }
      });

      try {
        yield* Effect.promise(() => harness.manager.enqueue(message));
        expect(yield* restoreRejectedQueuedMessage(message, "rejected")).toBe("restored");
      } finally {
        unsubscribe();
      }

      expect(firstPublishSawClassic).toBe(true);
      expect(harness.events.indexOf("disk:classic-drafts.json")).toBeGreaterThanOrEqual(0);
      expect(harness.events.indexOf("disk:classic-drafts.json")).toBeLessThan(
        harness.events.indexOf("atom:draft-published"),
      );

      // Survives cold-start reload.
      resetClassicDraftStoreForTests();
      yield* Effect.promise(() => waitForClassicDraftsLoaded());
      expect(readClassicDraft(draftKey)).toBe(true);
    }),
  );

  it.effect(
    "keeps restored Chat launches in Chat mode and retries if classic persistence fails",
    () =>
      Effect.gen(function* () {
        const chatMessage = failedLaunchMessage("msg-chat-fail", true);
        const chatDraftKey = restoredNewTaskDraftKey(chatMessage.messageId);
        yield* Effect.promise(() => harness.manager.enqueue(chatMessage));
        expect(yield* restoreRejectedQueuedMessage(chatMessage, "rejected")).toBe("restored");
        expect(readClassicDraft(chatDraftKey)).toBe(false);

        // Disk failure on classic-drafts.json retries without publishing the draft.
        const classicMessage = failedLaunchMessage("msg-classic-retry", false);
        const classicDraftKey = restoredNewTaskDraftKey(classicMessage.messageId);
        harness.setFailClassicWrite(true);
        yield* Effect.promise(() => harness.manager.enqueue(classicMessage));
        expect(yield* restoreRejectedQueuedMessage(classicMessage, "rejected")).toBe("retry");
        expect(
          appAtomRegistry.get(composerDrafts.composerDraftsAtom)[classicDraftKey],
        ).toBeUndefined();
        expect(readClassicDraft(classicDraftKey)).toBe(false);

        harness.setFailClassicWrite(false);
        expect(yield* restoreRejectedQueuedMessage(classicMessage, "rejected")).toBe("restored");
        expect(readClassicDraft(classicDraftKey)).toBe(true);
      }),
  );
});
