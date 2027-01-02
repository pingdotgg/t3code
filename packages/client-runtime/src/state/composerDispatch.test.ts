import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import {
  compactionBlocksSteering,
  composerModelSelectionOverride,
  composerRunsDraftLocally,
  modelPickTarget,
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

it("names a follow-up's model only when the thread would not be on it", () => {
  const thread = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const other = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet" };
  const queuedOn = (
    modelSelection: ModelSelection,
    message: Partial<OrchestrationV2ConversationMessage> = {},
    status = "queued",
  ) =>
    ({
      runs: [{ status, userMessageId: "ahead", modelSelection }],
      messages: [{ id: "ahead", ...message }],
    }) as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

  expect(composerModelSelectionOverride(thread, thread)).toBeUndefined();
  expect(composerModelSelectionOverride(other, thread)).toEqual(other);
  // Web adds `fastMode: false` to a pick for a thread that another client started without it.
  const fastOff = { ...thread, options: [{ id: "fastMode", value: false }] };
  expect(composerModelSelectionOverride(fastOff, thread)).toBeUndefined();

  expect(composerModelSelectionOverride(thread, thread, queuedOn(thread))).toBeUndefined();
  expect(composerModelSelectionOverride(thread, thread, queuedOn(other))).toEqual(thread);
  expect(
    composerModelSelectionOverride(thread, thread, queuedOn(other, {}, "completed")),
  ).toBeUndefined();
  expect(
    composerModelSelectionOverride(
      thread,
      thread,
      queuedOn(other, { followsThreadSelection: true }),
    ),
  ).toBeUndefined();
  const followsAPick = queuedOn(thread, { followsThreadSelection: true });
  expect(
    composerModelSelectionOverride(thread, thread, {
      ...followsAPick,
      runs: followsAPick.runs.map((run) => ({ ...run, pickedModelSelection: other })),
    }),
  ).toEqual(thread);
  expect(
    composerModelSelectionOverride(thread, thread, {
      runs: [],
      messages: [],
      undelivered: [{}, { modelSelection: other }],
    }),
  ).toEqual(thread);
});

it("sends a pick on another provider to the queue only where the server takes it", () => {
  const thread = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const other = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet" };
  expect(modelPickTarget({ ...thread, model: "gpt-5.5" }, thread, undefined)).toBe("thread");
  expect(modelPickTarget(other, thread, { queueModelSelection: true })).toBe("queue");
  expect(modelPickTarget(other, thread, {})).toBeNull();
});
