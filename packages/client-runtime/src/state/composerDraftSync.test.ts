import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ComposerDraftsEvent,
  ComposerDraftWriteInput,
  ComposerNewChat,
} from "@t3tools/contracts/composerDraft";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import { reconcileComposerDraft, startComposerDraftSync } from "./composerDraftSync.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const environmentId = EnvironmentId.make("laptop");
const threadId = ThreadId.make("thread-1");
const key = `${environmentId}:${threadId}`;
const chatIn = (projectId: string, runtimeMode?: ComposerNewChat["runtimeMode"]) => ({
  projectId: ProjectId.make(projectId),
  ...(runtimeMode ? { runtimeMode } : {}),
});

describe("reconcileComposerDraft", () => {
  const base = { text: "fix", revision: 1 };
  it.each([
    ["shows what another device typed", "fix", "fix the bug", undefined, "fix the bug"],
    ["clears a draft another device sent", "fix", "", undefined, ""],
    ["keeps typing on after another device sent it", "fix the", "", undefined, "fix the"],
    ["keeps both sides of a conflict", "fix a", "fix b", undefined, "fix b\n\nfix a"],
    ["keeps an edit when only the settings changed elsewhere", "fax", "fix", undefined, "fax"],
    ["does not bring back a sent draft whose reply was lost", "", "fix it", "fix it", ""],
  ])("%s", (_name, local, text, unanswered, expected) => {
    const remote = { text, revision: 2 };
    const lost = new Set(unanswered === undefined ? [] : [unanswered]);
    expect(reconcileComposerDraft({ local, base, remote, unanswered: lost })).toEqual({
      local: expected,
      base: remote,
    });
  });
});

/** A device whose drafts and last sync were read from disk, connected to a server it can drive. */
async function openDevice(
  drafts: Record<string, string | null>,
  saved: Record<string, { text: string; revision: number }>,
  newChat?: ComposerNewChat,
) {
  vi.useFakeTimers();
  const registry = AtomRegistry.make();
  const draftsAtom = Atom.make(drafts).pipe(Atom.keepAlive);
  const newChatsAtom = Atom.make<Record<string, ComposerNewChat>>(
    newChat ? { [key]: newChat } : {},
  ).pipe(Atom.keepAlive);
  const events = Atom.make<AsyncResult.AsyncResult<ComposerDraftsEvent>>(
    AsyncResult.initial(),
  ).pipe(Atom.keepAlive);
  const catalogOf = (...entries: Array<[EnvironmentId, { enabled: boolean }]>) =>
    ({ isReady: true, entries: new Map(entries) }) as unknown as EnvironmentCatalogState;
  const catalogValueAtom = Atom.make(catalogOf([environmentId, { enabled: true }])).pipe(
    Atom.keepAlive,
  );
  const writes: Array<ComposerDraftWriteInput> = [];
  const saves: Array<string> = [];
  let server = { threadId, ...(saved[key] ?? { text: "", revision: 0 }) };
  let reply = Promise.withResolvers<void>();
  const sync = startComposerDraftSync({
    registry,
    atoms: {
      changes: () => events as never,
      write: {
        label: "write",
        run: (_registry, { input }) =>
          Effect.suspend(() => {
            writes.push(input);
            const applied = input.baseRevision === server.revision;
            if (applied) server = { threadId, text: input.text, revision: server.revision + 1 };
            return Effect.promise(() => reply.promise).pipe(Effect.as({ applied, draft: server }));
          }),
      },
    },
    catalogValueAtom,
    draftsAtom,
    newChatsAtom,
    apply: (_thread, text, remoteChat) => {
      registry.update(draftsAtom, (current) => ({ ...current, [key]: text }));
      if (remoteChat) {
        registry.update(newChatsAtom, ({ [key]: local }) => ({
          [key]: local ? { ...local, projectId: remoteChat.projectId } : remoteChat,
        }));
      }
    },
    load: async () => JSON.stringify(saved),
    save: (text) => saves.push(text),
  });
  await vi.advanceTimersByTimeAsync(0);
  return {
    sync,
    writes,
    text: () => registry.get(draftsAtom)[key],
    type: (text: string | null) => registry.update(draftsAtom, (all) => ({ ...all, [key]: text })),
    newChat: () => registry.get(newChatsAtom)[key],
    setNewChat: (next: ComposerNewChat) => registry.set(newChatsAtom, { [key]: next }),
    saves,
    answerWrites: () => reply.resolve(),
    loseReply: () => {
      reply.reject(new Error("disconnected"));
      reply = Promise.withResolvers();
      reply.resolve();
    },
    setCatalog: (...entries: Parameters<typeof catalogOf>) =>
      registry.set(catalogValueAtom, catalogOf(...entries)),
    receive: (event: ComposerDraftsEvent) => registry.set(events, AsyncResult.success(event)),
    [Symbol.dispose]: () => {
      sync.dispose();
      vi.useRealTimers();
    },
  };
}

describe("startComposerDraftSync", () => {
  it("drops a draft sent elsewhere while this device was closed", async () => {
    using device = await openDevice({ [key]: "fix" }, { [key]: { text: "fix", revision: 4 } });
    device.receive({ snapshot: true, drafts: [] });
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("");
    expect(device.writes).toEqual([]);
  });

  it("a message sent while its draft is still saving does not come back", async () => {
    using device = await openDevice({}, {});
    device.receive({ snapshot: true, drafts: [] });
    device.type("f");
    device.type("fix");
    device.sync.flush();
    device.type("");
    device.answerWrites();
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("");
    expect(device.writes).toEqual([
      { threadId, text: "fix", baseRevision: 0 },
      { threadId, text: "", baseRevision: 1 },
    ]);
  });

  it("a message sent while a save loses its reply is cleared on the server too", async () => {
    const old = { text: "old", revision: 1 };
    using device = await openDevice({ [key]: "old" }, { [key]: old });
    device.receive({ snapshot: true, drafts: [{ threadId, ...old }] });
    device.type("fix");
    device.sync.flush();
    device.type("");
    await vi.runAllTimersAsync();
    device.loseReply();
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("");
    expect(device.writes.at(-1)).toEqual({ threadId, text: "", baseRevision: 2 });
  });

  it("a message sent before its save was answered stays sent after a restart", async () => {
    let saved = "";
    {
      using device = await openDevice({}, {});
      device.receive({ snapshot: true, drafts: [] });
      device.type("fix");
      device.sync.flush();
      device.type("");
      device.sync.flush();
      saved = device.saves.at(-1) ?? "";
    }
    using device = await openDevice({}, JSON.parse(saved));
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 1 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(device.text() ?? "").toBe("");
    expect(device.writes).toEqual([{ threadId, text: "", baseRevision: 1 }]);
  });

  it("forgets a removed environment's drafts, even disabled or still saving", async () => {
    using saving = await openDevice({}, {});
    saving.receive({ snapshot: true, drafts: [] });
    saving.type("fix");
    saving.sync.flush();
    saving.setCatalog();
    saving.answerWrites();
    await vi.runAllTimersAsync();
    expect(saving.saves.at(-1)).toBe("{}");

    using disabled = await openDevice({ [key]: "fix" }, { [key]: { text: "fix", revision: 1 } });
    disabled.setCatalog([environmentId, { enabled: false }]);
    disabled.setCatalog();
    expect(disabled.saves.at(-1)).toBe("{}");
  });

  it("leaves a draft with attachments alone until it is sent", async () => {
    const saved = { [key]: { text: "fix", revision: 1 } };
    using device = await openDevice({ [key]: null }, saved);
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 1 }] });
    device.receive({ snapshot: false, drafts: [{ threadId, text: "other", revision: 2 }] });
    await vi.runAllTimersAsync();
    expect(device.text()).toBeNull();
    expect(device.writes).toEqual([]);
  });

  it("signing out of an environment does not clear its drafts on the server", async () => {
    using device = await openDevice({ [key]: "fix" }, { [key]: { text: "fix", revision: 1 } });
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 1 }] });
    const resume = device.sync.release([environmentId]);
    device.type("");
    await vi.runAllTimersAsync();
    expect(device.writes).toEqual([]);
    resume();
    expect(device.text()).toBe("fix");
  });

  it("shows a new chat typed on another device and says what it starts with", async () => {
    using device = await openDevice({}, {});
    const newChat = chatIn("app", "approval-required");
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 3, newChat }] });
    await vi.runAllTimersAsync();
    expect([device.text(), device.newChat()]).toEqual(["fix", newChat]);
    expect(device.writes).toEqual([]);
  });

  it("saves a setting picked after the text was", async () => {
    const saved = { text: "fix", revision: 3 };
    using device = await openDevice({ [key]: "fix" }, { [key]: saved }, chatIn("app"));
    device.receive({
      snapshot: true,
      drafts: [{ threadId, ...saved, newChat: chatIn("app") }],
    });
    device.answerWrites();
    const newChat = chatIn("app", "approval-required");
    device.setNewChat(newChat);
    await vi.runAllTimersAsync();
    expect(device.writes).toEqual([{ threadId, text: "fix", baseRevision: 3, newChat }]);
  });

  it("follows a new chat to another project but keeps its own settings, without echoing", async () => {
    const saved = { text: "fix", revision: 3 };
    using device = await openDevice(
      { [key]: "fix" },
      { [key]: saved },
      chatIn("app", "full-access"),
    );
    device.receive({
      snapshot: true,
      drafts: [{ threadId, ...saved, newChat: chatIn("app", "full-access") }],
    });
    device.receive({
      snapshot: false,
      drafts: [
        { threadId, text: "fix", revision: 4, newChat: chatIn("docs", "approval-required") },
      ],
    });
    await vi.runAllTimersAsync();
    expect(device.newChat()).toEqual(chatIn("docs", "full-access"));
    expect(device.writes).toEqual([]);
  });

  it("keeps a project picked here when another device edits the text meanwhile", async () => {
    const saved = { text: "fix", revision: 3 };
    using device = await openDevice({ [key]: "fix" }, { [key]: saved }, chatIn("app"));
    device.receive({ snapshot: true, drafts: [{ threadId, ...saved, newChat: chatIn("app") }] });
    device.setNewChat(chatIn("docs"));
    device.receive({
      snapshot: false,
      drafts: [{ threadId, text: "fix the bug", revision: 4, newChat: chatIn("app") }],
    });
    expect([device.text(), device.newChat()]).toEqual(["fix the bug", chatIn("docs")]);
    expect(device.writes).toEqual([
      { threadId, text: "fix the bug", baseRevision: 4, newChat: chatIn("docs") },
    ]);
  });
});
