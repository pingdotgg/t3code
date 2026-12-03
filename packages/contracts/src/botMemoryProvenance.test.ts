import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  BotMemoryProposal,
  formatMemoryProposalCitation,
  mergeAcceptedMemory,
} from "./botMemoryProvenance.ts";
import { BotId } from "./bot.ts";
import { ProjectId, ThreadId } from "./baseSchemas.ts";

const decodeProposal = Schema.decodeSync(BotMemoryProposal);
const encodeProposal = Schema.encodeSync(BotMemoryProposal);

const proposal = decodeProposal({
  id: "prop-1",
  botId: "triage-bot",
  projectId: "project-1",
  mode: "append",
  category: "lesson",
  text: "Ask before posting externally.",
  provenance: {
    threadId: "thread-1",
    runId: "run-1",
    fromUntrustedInput: false,
  },
  status: "pending",
  createdAt: "2026-06-20T10:00:00.000Z",
  resolvedAt: null,
});

describe("BotMemoryProposal", () => {
  it("round-trips through decode and encode", () => {
    const encoded = encodeProposal(proposal);
    expect(encoded.botId).toBe("triage-bot");
    expect(decodeProposal(encoded)).toEqual(proposal);
  });

  it("formats the citation with thread and run", () => {
    const note = formatMemoryProposalCitation({
      category: "lesson",
      text: "  Ask first.  ",
      provenance: {
        threadId: ThreadId.make("thread-1"),
        runId: "run-1",
        fromUntrustedInput: false,
      },
    });
    expect(note).toBe("Ask first. (source: thread thread-1, run run-1)");
  });

  it("formats the citation without a run", () => {
    const note = formatMemoryProposalCitation({
      category: "fact",
      text: "Deploys freeze on Fridays.",
      provenance: { threadId: ThreadId.make("thread-1"), fromUntrustedInput: false },
    });
    expect(note).toBe("Deploys freeze on Fridays. (source: thread thread-1)");
  });

  it("appends to empty and existing memory, and replaces", () => {
    const base = {
      category: "lesson" as const,
      text: "Ask before posting.",
      provenance: { threadId: ThreadId.make("thread-1"), fromUntrustedInput: false },
    };
    const note = "Ask before posting. (source: thread thread-1)";
    expect(mergeAcceptedMemory("", { ...base, mode: "append" })).toBe(note);
    expect(mergeAcceptedMemory("Existing note.", { ...base, mode: "append" })).toBe(
      `Existing note.\n\n${note}`,
    );
    expect(mergeAcceptedMemory("Old memory.", { ...base, mode: "replace" })).toBe(note);
    expect(BotId).toBeDefined();
    expect(ProjectId).toBeDefined();
  });
});
