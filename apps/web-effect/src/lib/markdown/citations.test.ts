import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_ID_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  EnvironmentId,
  MessageId,
  ThreadId,
  type AssistantCitation,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { citationFromHash, citationPath } from "./citations.ts";

it("Go to source works for the longest Chinese, Japanese and Korean quotes, as apps/web (#51730)", () => {
  // Each CJK character percent-encodes to nine href characters before base64url.
  const cjk = (length: number) => "引".repeat(length);
  const longest: AssistantCitation = {
    version: 1,
    environmentId: EnvironmentId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
    threadId: ThreadId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
    messageId: MessageId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
    text: cjk(ASSISTANT_CITATION_MAX_TEXT_LENGTH),
    comment: cjk(ASSISTANT_CITATION_MAX_COMMENT_LENGTH),
    start: 0,
    end: ASSISTANT_CITATION_MAX_TEXT_LENGTH,
    prefix: cjk(ASSISTANT_CITATION_CONTEXT_LENGTH),
    suffix: cjk(ASSISTANT_CITATION_CONTEXT_LENGTH),
  };
  const path = citationPath(longest);
  assert.deepStrictEqual(citationFromHash(path.slice(path.indexOf("#"))), longest);
});
