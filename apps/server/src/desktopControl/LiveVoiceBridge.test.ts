import { describe, expect, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import {
  formatLiveVoiceThreadPrompt,
  makeLiveVoiceBridge,
  summarizeForLiveVoice,
} from "./LiveVoiceBridge.ts";
import type * as TruSphereVoiceClient from "./TruSphereVoiceClient.ts";

describe("LiveVoiceBridge", () => {
  const threadA = "thread-a" as ThreadId;
  const threadB = "thread-b" as ThreadId;

  it.effect(
    "starts a session, resolves handoffs FIFO per thread without double-speaking, and reports usage on close",
    () =>
      Effect.gen(function* () {
        const reported: Array<{ sessionId: string; closed: boolean }> = [];
        const fakeClient: TruSphereVoiceClient.TruSphereVoiceClient["Service"] = {
          getAvailability: () => Effect.succeed({ allowed: true, providers: [] }),
          createSession: ({ provider }) =>
            Effect.succeed({
              sessionId: "vs-1",
              provider,
              model: "gemini-live-1",
              authMode: "ephemeral_token",
              endpoint: "wss://example.test/ws",
              token: "auth_tokens/ephemeral_1",
              expiresAt: "2026-12-28T23:30:00Z",
              newSessionExpiresAt: "2026-12-28T23:16:00Z",
              maxDurationSeconds: 900,
              setup: {},
              privacyNotice: "Audio goes to Google.",
            }),
          reportUsage: (sessionId, usage) => {
            reported.push({ sessionId, closed: usage.closed });
            return Effect.succeedNone;
          },
        };

        const bridge = yield* makeLiveVoiceBridge(fakeClient);
        expect(yield* bridge.isActive).toBe(false);

        const grant = yield* bridge.startSession("gemini_live");
        expect(grant.sessionId).toBe("vs-1");
        expect(yield* bridge.isActive).toBe(true);

        yield* bridge.registerHandoff("call-1", threadA);
        yield* bridge.registerHandoff("call-2", threadB);

        const resolvedA = yield* bridge.resolveHandoff(threadA, "Merged PR #170 cleanly.");
        const secondA = yield* bridge.resolveHandoff(threadA, "Should not double resolve");
        const resolvedB = yield* bridge.resolveHandoff(threadB, "   ");

        yield* bridge.reportUsage("vs-1", {
          durationSeconds: 30,
          audioInputTokens: 500,
          audioCachedInputTokens: 100,
          textInputTokens: 100,
          textCachedInputTokens: 0,
          audioOutputTokens: 200,
          textOutputTokens: 50,
          closed: true,
          closeReason: "user_stopped",
        });

        expect(resolvedA).toEqual({ callId: "call-1", summary: "Merged PR #170 cleanly." });
        expect(secondA).toBeNull();
        expect(resolvedB).toEqual({ callId: "call-2", summary: "Done." });
        expect(yield* bridge.isActive).toBe(false);
        expect(reported).toEqual([{ sessionId: "vs-1", closed: true }]);
      }),
  );

  it("summarizes long markdown replies cleanly and preserves verbatim user words in thread prompts", () => {
    const longReply =
      "First sentence succeeded cleanly. Second sentence explains the details with `code` and [link](https://example.com). " +
      "A".repeat(300);
    const summary = summarizeForLiveVoice(longReply);
    expect(summary.length).toBeLessThanOrEqual(241);
    expect(summary).toContain("First sentence succeeded cleanly.");
    expect(summary).not.toContain("https://example.com");

    const prompt = formatLiveVoiceThreadPrompt({
      userVerbatim: "hey merge those two PRs and let me know",
      request: "Merge the open PRs and report back",
    });
    expect(prompt).toBe(
      "hey merge those two PRs and let me know\n\n[Live voice summary: Merge the open PRs and report back]",
    );
  });
});
