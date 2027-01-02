import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import {
  compactionBlocksSteering,
  composerRunsDraftLocally,
  queuedFollowUpModelSelection,
  queuedRunFollowsThread,
  queuedRunModel,
} from "./composerDispatch.ts";

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    holdsOnlyText: true,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
    fork: false,
    captain: false,
  };
  const all = {
    ...none,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
    fork: true,
    captain: true,
  };
  for (const text of [
    "/btw why?",
    "/usage-limits",
    "/feedback slow",
    "/clear",
    "/fork",
    "/captain",
  ]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, text: "/captain fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/side why?" })).toBe(true);
});

it("names a queued follow-up's model only when the thread would not be on it at start", () => {
  const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet" };
  const pinned: {
    readonly run: { readonly modelSelection: typeof claude };
    readonly message?: { readonly followsThreadSelection?: true };
  } = { run: { modelSelection: claude }, message: {} };
  const follower = {
    run: { modelSelection: claude },
    message: { followsThreadSelection: true as const },
  };
  const named = (waitingAhead: ReadonlyArray<typeof pinned>, pick = codex) =>
    queuedFollowUpModelSelection({
      pick,
      threadSelection: codex,
      waitingAhead,
      modelOf: queuedRunModel,
      followsThread: queuedRunFollowsThread,
    });

  expect(named([])).toBeUndefined();
  expect(named([], claude)).toEqual(claude);
  // A follower shows the model it was queued behind, which the thread may have left since.
  expect(named([follower])).toBeUndefined();
  expect(named([follower, pinned])).toEqual(codex);
  // Web's pick carries Fast mode off where the thread has no Fast choice stored.
  const fastOff = { ...codex, options: [{ id: "fastMode", value: false }] };
  expect(named([], fastOff)).toBeUndefined();
  expect(named([{ run: { modelSelection: fastOff } }])).toBeUndefined();
  // A message still on this device moves the thread only when it names another model.
  const unsent = (modelSelection?: typeof codex) =>
    queuedFollowUpModelSelection({
      pick: codex,
      threadSelection: codex,
      waitingAhead: [follower],
      modelOf: queuedRunModel,
      followsThread: queuedRunFollowsThread,
      unsentAhead: [modelSelection === undefined ? {} : { modelSelection }],
    });
  expect(unsent()).toBeUndefined();
  expect(unsent(codex)).toBeUndefined();
  expect(unsent(claude)).toEqual(codex);
  // A message the client has not attributed yet counts as naming its model.
  expect(named([{ run: { modelSelection: claude } }])).toEqual(codex);
});
