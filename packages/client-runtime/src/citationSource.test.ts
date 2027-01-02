import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { expect, it } from "vite-plus/test";

import { citationFromViewedThread } from "./citationSource.ts";
import { v2MessageRow, v2ThreadId } from "./state/orchestrationV2TestFixtures.ts";

it("keeps an inherited quote in the fork before its reply is loaded, and a foreign quote out", () => {
  const environmentId = EnvironmentId.make("environment");
  const viewed = { environmentId, threadId: ThreadId.make("fork") };
  const citation: AssistantCitation = {
    version: 1,
    environmentId,
    threadId: v2ThreadId,
    messageId: MessageId.make("reply"),
    text: "quoted",
    start: 0,
    end: 6,
    prefix: "",
    suffix: "",
  };
  const row = v2MessageRow(`${serializeAssistantCitation(citation)} Explain`, 0);

  expect(citationFromViewedThread(citation, viewed, [{ ...row, visibility: "inherited" }])).toEqual(
    { ...citation, threadId: viewed.threadId },
  );
  // The same quote pasted into a message of the fork's own says nothing about the fork's history.
  expect(
    citationFromViewedThread(citation, viewed, [{ ...row, sourceThreadId: viewed.threadId }]),
  ).toBe(citation);
});
