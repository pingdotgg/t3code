import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ComposerDraftsEvent,
  ComposerDraftWriteInput,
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

describe("reconcileComposerDraft", () => {
  const base = { text: "fix", revision: 1 };
  it.each([
    ["shows what another device typed", "fix", "fix the bug", undefined, "fix the bug"],
    ["clears a draft another device sent", "fix", "", undefined, ""],
    ["keeps typing on after another device sent it", "fix the", "", undefined, "fix the"],
    ["keeps both sides of a conflict", "fix a", "fix b", undefined, "fix b\n\nfix a"],
    ["does not bring back a sent draft whose reply was lost", "", "fix it", "fix it", ""],
  ])("%s", (_name, local, text, unanswered, expected) => {
    const remote = { text, revision: 2 };
    expect(reconcileComposerDraft({ local, base, remote, unanswered })).toEqual({
      local: expected,
      base: remote,
    });
  });
});

/** A device whose drafts and last sync were read from disk, connected to a server it can drive. */
async function openDevice(drafts: Record<string, string | null>, saved: object) {
  vi.useFakeTimers();
  const registry = AtomRegistry.make();
  const draftsAtom = Atom.make(drafts).pipe(Atom.keepAlive);
  const events = Atom.make<AsyncResult.AsyncResult<ComposerDraftsEvent>>(
    AsyncResult.initial(),
  ).pipe(Atom.keepAlive);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([[environmentId, { enabled: true }]]),
  } as unknown as EnvironmentCatalogState).pipe(Atom.keepAlive);
  const writes: Array<ComposerDraftWriteInput> = [];
  const online = Promise.withResolvers<void>();
  const sync = startComposerDraftSync({
    registry,
    atoms: {
      changes: () => events as never,
      write: {
        label: "write",
        run: (_registry, { input }) =>
          Effect.suspend(() => {
            writes.push(input);
            const { text } = input;
            return Effect.promise(() => online.promise).pipe(
              Effect.as({
                applied: true,
                draft: { threadId, text, revision: input.baseRevision + 1 },
              }),
            );
          }),
      },
    },
    catalogValueAtom,
    draftsAtom,
    apply: (_thread, text) =>
      registry.update(draftsAtom, (current) => ({ ...current, [key]: text })),
    load: async () => JSON.stringify(saved),
    save: () => {},
  });
  await vi.advanceTimersByTimeAsync(0);
  return {
    sync,
    writes,
    text: () => registry.get(draftsAtom)[key],
    type: (text: string | null) => registry.update(draftsAtom, (all) => ({ ...all, [key]: text })),
    answerWrites: () => online.resolve(),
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
    device.sync.release([environmentId]);
    device.type("");
    await vi.runAllTimersAsync();
    expect(device.writes).toEqual([]);
  });
});
