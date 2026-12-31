import { assert, it } from "@effect/vitest";
import {
  DEFAULT_TURNS_MAX_STEPS,
  MAX_TEAM_MEMBERS,
  MAX_TURNS_MAX_STEPS,
  MIN_TURNS_MAX_STEPS,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  buildPeerRound1Prompt,
  buildPeerRound2Prompt,
  buildSharedRound1Transcript,
  buildTurnsDriverInitialPrompt,
  buildTurnsDriverRevisionPrompt,
  buildTurnsReviewerPrompt,
  turnsReminder,
  isSuppressedPeerAddition,
  isTurnsApproved,
  normalizeTeamMembers,
  resolveTeamMaxTurns,
  resolveTeamMode,
} from "./teamCollaborationContext.ts";

const peer = { instanceId: ProviderInstanceId.make("a"), model: "Model" };
const other = { ...peer, instanceId: ProviderInstanceId.make("b") };
const input = { peer, allPeers: [peer, other], userPrompt: "solve this" };

it("retains equal peers across instances, drops one-model rooms, and bounds roster size", () => {
  const duplicate = { ...peer, model: " MODEL " };
  assert.deepEqual(normalizeTeamMembers([peer, duplicate, other]), [peer, other]);
  assert.deepEqual(normalizeTeamMembers([peer, duplicate]), []);
  const oversized = Array.from({ length: MAX_TEAM_MEMBERS + 4 }, (_, i) => ({
    instanceId: ProviderInstanceId.make(`p${i}`),
    model: `m${i}`,
  }));
  assert.lengthOf(normalizeTeamMembers(oversized), MAX_TEAM_MEMBERS);
});

it("frames two equal rounds", () => {
  const first = buildPeerRound1Prompt(input);
  assert.include(first, '<t3_peer_room round="1">');
  assert.include(first, "a/Model, b/Model");
  assert.notMatch(first, /lead|delegate_task/i);
  const second = buildPeerRound2Prompt({ ...input, sharedTranscript: "evidence here" });
  assert.include(second, '<t3_peer_room round="2">');
  assert.include(second, "evidence here");
  assert.include(second, "[NO_ADDITION]");
  assert.include(second, input.userPrompt);
});

it("frames alternating Turns prompts, clamps bounds, and detects explicit approval", () => {
  assert.equal(resolveTeamMode({}), "team");
  assert.equal(resolveTeamMode({ teamMode: "turns" }), "turns");
  assert.equal(resolveTeamMaxTurns({}), DEFAULT_TURNS_MAX_STEPS);
  assert.equal(resolveTeamMaxTurns({ teamMaxTurns: 1 }), MIN_TURNS_MAX_STEPS);
  assert.equal(resolveTeamMaxTurns({ teamMaxTurns: 99 }), MAX_TURNS_MAX_STEPS);

  const driverPrompt = buildTurnsDriverInitialPrompt({
    userPrompt: "implement feature",
    driver: peer,
    reviewers: [other],
    step: 1,
    maxTurns: 8,
  });
  assert.include(driverPrompt, '<t3_turns_room role="driver" turn="1" max_turns="8">');
  assert.include(driverPrompt, "implement feature");

  const reviewerPrompt = buildTurnsReviewerPrompt({
    userPrompt: "implement feature",
    driver: peer,
    reviewer: other,
    reviewers: [other],
    step: 2,
    maxTurns: 8,
    driverReply: "edited src/a.ts",
  });
  assert.include(reviewerPrompt, '<t3_turns_room role="reviewer" turn="2" max_turns="8">');
  assert.include(reviewerPrompt, "[APPROVED]");
  assert.include(reviewerPrompt, "edited src/a.ts");

  const revisionPrompt = buildTurnsDriverRevisionPrompt({
    userPrompt: "implement feature",
    driver: peer,
    reviewers: [other],
    step: 3,
    maxTurns: 8,
    reviewerFeedback: [{ speaker: "b/Model", text: "missing null check" }],
  });
  for (const prompt of [driverPrompt, reviewerPrompt, revisionPrompt]) {
    const remind = turnsReminder(prompt);
    const compact = { type: "compaction", status: "completed", id: "first" };
    assert.isUndefined(remind({ ...compact, status: "running" }));
    assert.isUndefined(remind({ ...compact, status: "failed" }));
    const rules = prompt.split("</t3_turns_room>")[0] + "</t3_turns_room>";
    assert.equal(remind(compact), rules);
    assert.isUndefined(remind(compact));
    assert.equal(remind({ ...compact, id: "second" }), rules);
  }
  assert.include(revisionPrompt, '<t3_turns_room role="driver" turn="3" max_turns="8">');
  assert.include(revisionPrompt, "missing null check");

  assert.isTrue(isTurnsApproved("[APPROVED]"));
  assert.isTrue(isTurnsApproved("Everything checks out.\n[APPROVED] Looks clean."));
  assert.isFalse(isTurnsApproved("This is not [APPROVED] yet."));
  assert.isFalse(isTurnsApproved("Please fix the null check."));
});

it("attributes replies within one shared budget", () => {
  const entries = [
    { speaker: "A", text: "abc" },
    { speaker: "B", text: "xyz" },
  ];
  assert.equal(buildSharedRound1Transcript(entries), "[A]\nabc\n\n[B]\nxyz");
  const clipped = buildSharedRound1Transcript([
    { speaker: "A", text: "z".repeat(16000) },
    ...entries,
  ]);
  assert.isAtMost(clipped.length, 12000);
  const multilingual = buildSharedRound1Transcript(
    entries.map((e) => ({ ...e, text: "界🌍".repeat(4000) })),
  );
  assert.isAtMost(new TextEncoder().encode(multilingual).length, 12000);
  assert.notInclude(multilingual, "\uFFFD");
  assert.include(multilingual, "[B]");
  assert.include(clipped, "[B]");
  assert.equal(buildSharedRound1Transcript(entries, 0), "");
});

it("suppresses only empty replies and exact abstentions", () => {
  for (const text of ["", "  ", " [NO_ADDITION]\n"]) assert.isTrue(isSuppressedPeerAddition(text));
  assert.isFalse(isSuppressedPeerAddition("[NO_ADDITION] except..."));
});
