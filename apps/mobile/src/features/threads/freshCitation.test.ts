import { AssistantCitation } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { freshCitationStart, type FreshCitation } from "./freshCitation";

const citation = Schema.decodeSync(AssistantCitation)({
  version: 1,
  environmentId: "environment-1",
  threadId: "thread-1",
  messageId: "message-1",
  text: "manifest",
  start: 10,
  end: 18,
  prefix: "Reads the ",
  suffix: " first",
});
const source = serializeAssistantCitation(citation);
const fresh: FreshCitation = { draftKey: "draft", citation, source, start: 4 };

describe("freshCitationStart", () => {
  it.each([
    ["where Cite put it", `see ${source} `, 4],
    ["after a paste lands before it", `see pasted text ${source} `, 16],
    ["the copy nearest its old place", `see ${source} and later ${source}`, 4],
    ["nowhere once it is removed", "see ", null],
  ])("finds the chip %s", (_, text, expected) => {
    expect(freshCitationStart(text, fresh)).toBe(expected);
  });
});
