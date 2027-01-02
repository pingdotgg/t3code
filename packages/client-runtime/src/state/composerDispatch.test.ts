import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import {
  compactionBlocksSteering,
  composerModelSelectionOverride,
  composerRunsDraftLocally,
  queuedRunModelSelections,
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

it("keeps a queued pick when a queued run ahead selects another model", () => {
  const threadModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const aheadModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet",
  };

  expect(composerModelSelectionOverride(threadModel, threadModel)).toBeUndefined();
  expect(composerModelSelectionOverride(aheadModel, threadModel)).toEqual(aheadModel);
  expect(composerModelSelectionOverride(threadModel, threadModel, [threadModel])).toBeUndefined();
  expect(composerModelSelectionOverride(threadModel, threadModel, [aheadModel])).toEqual(
    threadModel,
  );
});

it("collects only queued runs with a pinned model when checking models ahead", () => {
  const queued = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const running = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet" };

  expect(
    queuedRunModelSelections(
      [
        { status: "completed", userMessageId: "completed", modelSelection: running },
        { status: "running", userMessageId: "running", modelSelection: running },
        { status: "queued", userMessageId: "pinned", modelSelection: queued },
        { status: "queued", userMessageId: "follows", modelSelection: running },
        { status: "queued", userMessageId: "delegated", modelSelection: running },
        { status: "queued", userMessageId: "monitor", modelSelection: running },
        { status: "queued", userMessageId: "buffered", modelSelection: queued },
      ],
      [
        { id: "pinned" },
        { id: "follows", followsThreadSelection: true },
        { id: "delegated", delegatedCompletion: {} },
        { id: "monitor", notification: { source: { kind: "monitor" } } },
        {
          id: "buffered",
          createdBy: "agent",
          creationSource: "provider",
          notification: { source: { kind: "monitor" } },
        },
      ],
    ),
  ).toEqual([queued, queued]);
});
