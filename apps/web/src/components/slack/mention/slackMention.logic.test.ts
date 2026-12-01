import { EnvironmentId, ProjectId, SlackChannelId, SlackTs, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { beforeEach, expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import type { ThreadRouteTarget } from "~/threadRoutes";
import { makeThreadFixture } from "~/test-fixtures";
import type { ThreadShell } from "~/types";

import {
  isAnsweringQuestion,
  latestMentionTargetThread,
  mentionComposerTarget,
  mentionRouteTargetOnEnvironment,
  slackMentionLabel,
} from "./slackMention.logic";
import { projectionWithRequest } from "./slackMention.fixtures";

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

it.each([
  ["has a pending question", projectionWithRequest("user_input", "pending"), false, true],
  ["has only an answered question", projectionWithRequest("user_input", "resolved"), false, false],
  ["has only a pending approval", projectionWithRequest("command", "pending"), false, false],
  ["is not loaded", null, false, false],
  ["is not loaded but its shell awaits an answer", null, true, true],
] as const)(
  "detects an answer box when the thread %s",
  (_case, projection, shellAwaiting, answering) => {
    expect(isAnsweringQuestion(projection, { hasPendingUserInput: shellAwaiting })).toBe(answering);
  },
);

const sameEnvironment = EnvironmentId.make("devbox-personal");
const otherEnvironment = EnvironmentId.make("devbox-work");

const serverTarget = (environmentId: EnvironmentId): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef(environmentId, ThreadId.make("thread-open")),
});

const draftTarget = (draftId: DraftId): ThreadRouteTarget => ({ kind: "draft", draftId });

beforeEach(() => {
  useComposerDraftStore.setState({
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

it("keeps a chat open on the Slack environment as the mention target", () => {
  const target = serverTarget(sameEnvironment);
  expect(mentionRouteTargetOnEnvironment(target, sameEnvironment)).toBe(target);
});

it("drops a chat open on another environment", () => {
  expect(
    mentionRouteTargetOnEnvironment(serverTarget(otherEnvironment), sameEnvironment),
  ).toBeNull();
});

it("has no target when no chat is open", () => {
  expect(mentionRouteTargetOnEnvironment(null, sameEnvironment)).toBeNull();
});

it.each([
  ["on the Slack environment", sameEnvironment, true],
  ["on another environment", otherEnvironment, false],
] as const)("handles a draft %s", (_name, draftEnvironment, kept) => {
  const draftId = DraftId.make("draft-open");
  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      "project-key",
      scopeProjectRef(draftEnvironment, ProjectId.make("project-1")),
      draftId,
    );
  const target = draftTarget(draftId);
  expect(mentionRouteTargetOnEnvironment(target, sameEnvironment)).toBe(kept ? target : null);
});

it("drops a draft the store has no record of", () => {
  expect(
    mentionRouteTargetOnEnvironment(draftTarget(DraftId.make("draft-unknown")), sameEnvironment),
  ).toBeNull();
});
