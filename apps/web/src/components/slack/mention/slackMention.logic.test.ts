import {
  EnvironmentId,
  NodeId,
  RuntimeRequestId,
  SlackChannelId,
  SlackTs,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { expect, it } from "vite-plus/test";

import { DraftId } from "~/composerDraftStore";
import { makeThreadFixture, makeThreadProjectionFixture } from "~/test-fixtures";
import type { ThreadShell } from "~/types";

import {
  isAnsweringQuestion,
  latestMentionTargetThread,
  mentionComposerTarget,
  slackMentionLabel,
} from "./slackMention.logic";

const channelId = SlackChannelId.make("C0000000001");
const dmId = SlackChannelId.make("D0000000001");
const groupId = SlackChannelId.make("G0000000001");
const threadTs = SlackTs.make("1764400000.123456");
const copy = { thread: "hilo", directMessage: "Mensaje directo", groupMessage: "Mensaje de grupo" };

it.each([
  ["channel", channelId, "deploys", "#deploys", "#deploys · hilo"],
  ["private-channel", channelId, "incidents", "#incidents", "#incidents · hilo"],
  ["channel", channelId, null, "#C0000000001", "#C0000000001 · hilo"],
  ["private-channel", channelId, null, "#C0000000001", "#C0000000001 · hilo"],
  ["channel", channelId, "", "#C0000000001", "#C0000000001 · hilo"],
  ["dm", dmId, "Ada Park", "Ada Park", "Ada Park · hilo"],
  ["dm", dmId, null, "Mensaje directo", "Mensaje directo · hilo"],
  ["dm", dmId, " ", "Mensaje directo", "Mensaje directo · hilo"],
  [
    "group-dm",
    groupId,
    "Ada Park, Ben Ortiz, Chen Wu",
    "Ada Park, Ben Ortiz, Chen Wu",
    "Ada Park, Ben Ortiz, Chen Wu · hilo",
  ],
  ["group-dm", groupId, null, "Mensaje de grupo", "Mensaje de grupo · hilo"],
] as const)(
  "labels a %s named %s (%s) both with and without a thread timestamp",
  (kind, id, name, base, threaded) => {
    const summary = { kind, id, name };
    expect(slackMentionLabel({ summary, ref: { channelId: id }, copy })).toBe(base);
    expect(slackMentionLabel({ summary, ref: { channelId: id, threadTs }, copy })).toBe(threaded);
  },
);

it.each([199, 200, 250])(
  "keeps the # prefix and the first 199 characters of a %i-character channel name",
  (length) => {
    expect(
      slackMentionLabel({
        summary: { id: channelId, kind: "channel", name: "a".repeat(length) },
        ref: { channelId },
        copy,
      }),
    ).toBe(`#${"a".repeat(199)}`);
  },
);

it("preserves the translated thread suffix when a long channel name needs truncation", () => {
  expect(
    slackMentionLabel({
      summary: { id: channelId, kind: "channel", name: "a".repeat(250) },
      ref: { channelId, threadTs },
      copy,
    }),
  ).toBe(`#${"a".repeat(192)} · hilo`);
});

it("truncates a long thread label without cutting a surrogate pair", () => {
  expect(
    slackMentionLabel({
      summary: { id: channelId, kind: "channel", name: `${"a".repeat(191)}😀deploys` },
      ref: { channelId, threadTs },
      copy,
    }),
  ).toBe(`#${"a".repeat(191)} · hilo`);
});

it("sanitizes names for a composer reference", () => {
  expect(
    slackMentionLabel({
      summary: { id: dmId, kind: "dm", name: " Ada\n[Park] " },
      ref: { channelId: dmId, threadTs },
      copy,
    }),
  ).toBe("Ada Park · hilo");
});

const environmentId = EnvironmentId.make("local");
const otherEnvironmentId = EnvironmentId.make("other");
const now = "2026-11-29T12:00:00.000Z";

function thread(id: string, overrides: Partial<ThreadShell> = {}) {
  return {
    ...makeThreadFixture({ id: ThreadId.make(id), environmentId }),
    createdAt: "2026-11-01T12:00:00.000Z",
    latestUserAuthoredMessageAt: "2026-11-02T12:00:00.000Z",
    ...overrides,
  };
}

it("picks the latest eligible thread by the configured sort order regardless of input order", () => {
  const newerCreation = thread("newer-creation", { createdAt: "2026-11-04T12:00:00.000Z" });
  const newerMessage = thread("newer-message", {
    latestUserAuthoredMessageAt: "2026-11-05T12:00:00.000Z",
    settledOverride: "active",
  });
  expect(
    latestMentionTargetThread([newerCreation, newerMessage], environmentId, "updated_at", now),
  ).toBe(newerMessage);
  expect(
    latestMentionTargetThread([newerMessage, newerCreation], environmentId, "created_at", now),
  ).toBe(newerCreation);
});

it.each([
  ["archived", { archivedAt: now }],
  ["settled", { settledOverride: "settled" }],
  ["snoozed", { snoozedUntil: "2026-11-29T12:00:00.001Z" }],
  ["on another environment", { environmentId: otherEnvironmentId }],
] as const)("skips a newer thread that is %s", (_reason, overrides) => {
  const older = thread("eligible");
  const newer = thread("excluded", { ...overrides, createdAt: "2026-11-05T12:00:00.000Z" });
  expect(latestMentionTargetThread([older, newer], environmentId, "created_at", now)).toBe(older);
});

it.each([
  ["wakes at the current time", { snoozedUntil: now }],
  ["already woke", { snoozedUntil: "2026-11-29T11:59:59.999Z" }],
  ["has an invalid snooze time", { snoozedUntil: "invalid" }],
  [
    "raised a hand during snooze",
    { snoozedUntil: "2026-11-30T12:00:00.000Z", hasPendingApprovals: true },
  ],
] as const)("opens a thread that %s", (_reason, overrides) => {
  const eligible = thread("eligible", overrides);
  expect(latestMentionTargetThread([eligible], environmentId, "created_at", now)).toBe(eligible);
});

it("uses the shared tie break for equal timestamps", () => {
  const first = thread("a");
  const last = thread("z");
  expect(latestMentionTargetThread([first, last], environmentId, "created_at", now)).toBe(last);
});

it("returns null when the thread list is empty", () => {
  expect(latestMentionTargetThread([], environmentId, "created_at", now)).toBeNull();
});

it("returns null when every thread in the environment is excluded", () => {
  const archived = thread("archived", { archivedAt: now });
  const remote = thread("remote", { environmentId: otherEnvironmentId });
  expect(
    latestMentionTargetThread([archived, remote], environmentId, "created_at", now),
  ).toBeNull();
});

it("mentions into the queued-edit draft while a server thread is being edited", () => {
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread"));
  const editDraft = DraftId.make("queued-edit-draft");
  expect(mentionComposerTarget({ kind: "server", threadRef }, editDraft)).toBe(editDraft);
  expect(mentionComposerTarget({ kind: "server", threadRef }, null)).toBe(threadRef);
});

it("mentions into the draft thread the route shows, ignoring any queued edit", () => {
  const draftId = DraftId.make("route-draft");
  const routeTarget = { kind: "draft", draftId } as const;
  expect(mentionComposerTarget(routeTarget, DraftId.make("queued-edit-draft"))).toBe(draftId);
});

function projectionWithRequest(kind: "user_input" | "command", status: "pending" | "resolved") {
  const projection = makeThreadProjectionFixture();
  const id = RuntimeRequestId.make("request");
  return {
    ...projection,
    runtimeRequests: [
      {
        id,
        nodeId: NodeId.make("node"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status,
        responseCapability: { type: "message" as const },
        createdAt: projection.updatedAt,
        resolvedAt: null,
      },
    ],
    turnItems: [
      {
        id: TurnItemId.make("item"),
        threadId: projection.thread.id,
        runId: null,
        nodeId: NodeId.make("node"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed" as const,
        title: null,
        startedAt: projection.updatedAt,
        completedAt: projection.updatedAt,
        updatedAt: projection.updatedAt,
        type: "user_input_request" as const,
        requestId: id,
        questions: [
          {
            id: "q",
            header: "Q",
            question: "Which?",
            options: [{ label: "A", description: "a" }],
            multiSelect: false,
          },
        ],
      },
    ],
  };
}

it.each([
  ["has a pending question", projectionWithRequest("user_input", "pending"), true],
  ["has only an answered question", projectionWithRequest("user_input", "resolved"), false],
  ["has only a pending approval", projectionWithRequest("command", "pending"), false],
  ["is not loaded", null, false],
] as const)("detects an answer box when the thread %s", (_case, projection, answering) => {
  expect(isAnsweringQuestion(projection)).toBe(answering);
});
