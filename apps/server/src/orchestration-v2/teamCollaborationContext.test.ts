import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import {
  buildPeerRound1Prompt,
  buildPeerRound2Prompt,
  buildSharedRound1Transcript,
  normalizeTeamMembers,
  isSuppressedPeerAddition,
} from "./teamCollaborationContext.ts";
const peer = { instanceId: ProviderInstanceId.make("a"), model: "Model" };
const other = { ...peer, instanceId: ProviderInstanceId.make("b") };
const input = { peer, allPeers: [peer, other], userPrompt: "solve this" };
it("retains equal peers across instances and drops one-model rooms", () => {
  const duplicate = { ...peer, model: " MODEL " };
  assert.deepEqual(normalizeTeamMembers([peer, duplicate, other]), [peer, other]);
  assert.deepEqual(normalizeTeamMembers([peer, duplicate]), []);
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
  assert.notInclude(multilingual, "�");
  assert.include(multilingual, "[B]");
  assert.include(clipped, "[B]");
  assert.equal(buildSharedRound1Transcript(entries, 0), "");
});
it("suppresses only empty replies and exact abstentions", () => {
  for (const text of ["", "  ", " [NO_ADDITION]\n"]) assert.isTrue(isSuppressedPeerAddition(text));
  assert.isFalse(isSuppressedPeerAddition("[NO_ADDITION] except..."));
});
