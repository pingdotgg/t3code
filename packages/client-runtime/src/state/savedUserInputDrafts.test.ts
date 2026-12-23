import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { PendingUserInputDraftAnswer } from "./pendingUserInput.ts";
import { makeSavedUserInputDrafts, type UserInputDraftState } from "./savedUserInputDrafts.ts";
import {
  makeThreadRequestsResolvedAnnouncer,
  pruneResolvedUserInputDrafts,
  userInputDraftKey,
} from "./threadRequests.ts";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const request = RuntimeRequestId.make("request-1");
const key = userInputDraftKey(environmentId, threadId, request);
const pending = (id: RuntimeRequestId) => ({
  id,
  status: "pending" as const,
  kind: "user_input" as const,
});

function makeStorage(initial?: string) {
  const storage = { text: initial, reads: 0, writes: 0 };
  return storage;
}

/** One window or app run: its own memory over storage that outlives it. */
function makeClient(
  storage: ReturnType<typeof makeStorage>,
  read: () => string | undefined | PromiseLike<string | undefined> = () => storage.text,
) {
  let state: UserInputDraftState = { answers: {}, questionIndex: {} };
  const saved = makeSavedUserInputDrafts({
    read: () => {
      storage.reads += 1;
      return read();
    },
    write: (text) => {
      storage.writes += 1;
      storage.text = text;
    },
    get: () => state,
    set: (next) => {
      state = next;
    },
  });
  return {
    saved,
    state: () => state,
    answer: (requestKey: string, questionId: string, draft: PendingUserInputDraftAnswer) => {
      state = {
        ...state,
        answers: {
          ...state.answers,
          [requestKey]: { ...state.answers[requestKey], [questionId]: draft },
        },
      };
    },
    showQuestion: (requestKey: string, index: number) => {
      state = { ...state, questionIndex: { ...state.questionIndex, [requestKey]: index } };
    },
    prune: (pendingRequestIds: ReadonlyArray<string>) => {
      state = {
        ...state,
        answers: pruneResolvedUserInputDrafts(
          state.answers,
          environmentId,
          threadId,
          pendingRequestIds,
        ),
      };
    },
  };
}

describe("makeSavedUserInputDrafts", () => {
  it("brings an open question's answers and position back after a reload", () => {
    const storage = makeStorage();
    const before = makeClient(storage);
    before.saved.save();
    expect(storage).toMatchObject({ reads: 0, writes: 0 });

    before.answer(key, "color", { selectedOptionValues: ["Red"] });
    before.answer(key, "why", { customAnswer: "It is warm", attachmentCount: 2 });
    before.showQuestion(key, 1);
    expect(storage).toMatchObject({ reads: 0, writes: 0 });
    before.saved.save();
    before.saved.save();
    expect(storage.writes).toBe(1);

    const after = makeClient(storage);
    const reads = storage.reads;
    // A thread with nothing pending has nothing to bring back, so it costs no read.
    makeThreadRequestsResolvedAnnouncer(environmentId, ThreadId.make("thread-idle"))([]);
    expect(storage.reads).toBe(reads);

    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([pending(request)]);
    expect(after.state()).toEqual({
      answers: {
        [key]: { color: { selectedOptionValues: ["Red"] }, why: { customAnswer: "It is warm" } },
      },
      questionIndex: { [key]: 1 },
    });
    // What was restored is what storage holds: hiding again writes nothing.
    after.saved.save();
    expect(storage.writes).toBe(1);
  });

  it("drops saved answers whose question closed while the client was away", () => {
    const storage = makeStorage();
    const before = makeClient(storage);
    before.answer(key, "why", { customAnswer: "Never sent" });
    before.saved.save();

    const after = makeClient(storage);
    const other = RuntimeRequestId.make("request-2");
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([{ id: request, status: "cancelled" }, pending(other)]);
    expect(after.state().answers).toEqual({});
    after.saved.save();
    expect(JSON.parse(storage.text ?? "")).toEqual({ version: 1, answers: {} });
  });

  it("removes a saved answer once its question is answered", () => {
    const storage = makeStorage();
    const client = makeClient(storage);
    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
    announce([pending(request)]);
    client.answer(key, "why", { customAnswer: "Sent" });
    client.saved.save();
    expect(storage.text).toContain("Sent");

    announce([{ id: request, status: "resolved", answers: { why: "Sent" } }]);
    client.prune([]);
    client.saved.save();
    expect(JSON.parse(storage.text ?? "")).toEqual({ version: 1, answers: {} });
  });

  it("keeps answers typed before a slow read finishes, and tries a failed read again", async () => {
    const storage = makeStorage();
    const before = makeClient(storage);
    before.answer(key, "color", { selectedOptionValues: ["Red"] });
    before.answer(key, "why", { customAnswer: "saved" });
    before.saved.save();

    let fail = true;
    const after = makeClient(storage, () =>
      fail ? Promise.reject(new Error("unreadable")) : Promise.resolve(storage.text),
    );
    const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
    const second = RuntimeRequestId.make("request-2");
    announce([pending(request), pending(second)]);
    after.answer(key, "why", { customAnswer: "typed after launch" });
    await Promise.resolve();
    await Promise.resolve();
    // The failed read changed nothing the user typed in this run.
    expect(after.state().answers).toEqual({
      [key]: { why: { customAnswer: "typed after launch" } },
    });

    fail = false;
    announce([pending(request), { id: second, status: "cancelled" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(after.state().answers).toEqual({
      [key]: {
        color: { selectedOptionValues: ["Red"] },
        why: { customAnswer: "typed after launch" },
      },
    });
  });

  it("merges two windows' answers to the same request when each saves", () => {
    const storage = makeStorage();
    const first = makeClient(storage);
    const second = makeClient(storage);
    first.answer(key, "color", { selectedOptionValues: ["Red"] });
    second.answer(key, "why", { customAnswer: "From the other window" });
    first.saved.save();
    second.saved.save();

    const reloaded = makeClient(storage);
    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([pending(request)]);
    expect(reloaded.state().answers[key]).toEqual({
      color: { selectedOptionValues: ["Red"] },
      why: { customAnswer: "From the other window" },
    });
  });

  it("keeps another window's newer answer to a question this window only restored", () => {
    const storage = makeStorage();
    const seed = makeClient(storage);
    seed.answer(key, "color", { customAnswer: "old" });
    seed.saved.save();

    const first = makeClient(storage);
    const second = makeClient(storage);
    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([pending(request)]);
    expect(second.state().answers[key]).toEqual({ color: { customAnswer: "old" } });

    first.answer(key, "color", { customAnswer: "new" });
    first.saved.save();
    second.answer(key, "why", { customAnswer: "typed in the second window" });
    second.saved.save();

    const reloaded = makeClient(storage);
    makeThreadRequestsResolvedAnnouncer(environmentId, threadId)([pending(request)]);
    expect(reloaded.state().answers[key]).toEqual({
      color: { customAnswer: "new" },
      why: { customAnswer: "typed in the second window" },
    });
  });

  it("does not read storage for a thread whose only pending request is an approval", () => {
    const storage = makeStorage();
    makeClient(storage);
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([{ id: request, status: "pending", kind: "command" }]);
    expect(storage.reads).toBe(0);
  });

  it("resolves a save once its write is done, and says when it failed", async () => {
    const storage = makeStorage();
    let fail = false;
    let state: UserInputDraftState = { answers: {} };
    const saved = makeSavedUserInputDrafts({
      read: () => Promise.resolve(storage.text),
      write: async (text) => {
        if (fail) throw new Error("disk full");
        storage.text = text;
      },
      get: () => state,
      set: (next) => {
        state = next;
      },
    });
    state = { answers: { [key]: { why: { customAnswer: "first" } } } };
    const first = saved.save();
    // An edit during the write is written by the save that waits for it.
    state = { answers: { [key]: { why: { customAnswer: "second" } } } };
    expect(await saved.save()).toBe(true);
    expect(await first).toBe(true);
    expect(storage.text).toContain("second");

    fail = true;
    state = { answers: { [key]: { why: { customAnswer: "third" } } } };
    expect(await saved.save()).toBe(false);
    fail = false;
    expect(await saved.save()).toBe(true);
    expect(storage.text).toContain("third");
  });

  it("forgets a removed environment's answers and keeps the others", () => {
    const storage = makeStorage();
    const client = makeClient(storage);
    const otherKey = userInputDraftKey(EnvironmentId.make("environment-2"), threadId, request);
    client.answer(key, "why", { customAnswer: "removed" });
    client.answer(otherKey, "why", { customAnswer: "kept" });
    client.saved.save();

    client.saved.removeEnvironment(environmentId);
    expect(client.state().answers).toEqual({ [otherKey]: { why: { customAnswer: "kept" } } });
    expect(JSON.parse(storage.text ?? "").answers).toEqual({
      [otherKey]: { why: { customAnswer: "kept" } },
    });
  });
});
