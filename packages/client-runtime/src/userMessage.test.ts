import { describe, expect, it } from "vite-plus/test";

import { ComposerContextId, EnvironmentId, GuestMessageId, ThreadId } from "@t3tools/contracts";

import {
  collapseThreadGroupReferences,
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
  threadGroupMembers,
} from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });
});

describe("collapseThreadGroupReferences", () => {
  const thread = (id: string) => ({
    version: 1 as const,
    kind: "thread" as const,
    contextId: ComposerContextId.make(id),
    label: id,
    environmentId: EnvironmentId.make("environment-1"),
    threadId: ThreadId.make(id),
    title: id,
  });
  const records = new Map([
    ["a", thread("a")],
    ["b", thread("b")],
  ]);
  const group = { id: "g", name: "Release" };

  it("swaps a run of same-group threads for one group reference that keeps its source", () => {
    const run = "[a](t3-context://v1/thread/a) [b](t3-context://v1/thread/b)";
    const result = collapseThreadGroupReferences(`Look at ${run} now`, records, () => group);
    expect(result.text).toBe("Look at [Release](t3-context://v1/thread-group/group-0) now");
    expect(result.groups.get("group-0")).toEqual({
      name: "Release",
      source: run,
      members: [thread("a"), thread("b")],
    });
  });

  it("counts a thread named twice in a run once", () => {
    const run =
      "[a](t3-context://v1/thread/a) [a](t3-context://v1/thread/a) [b](t3-context://v1/thread/b)";
    const result = collapseThreadGroupReferences(run, records, () => group);
    expect(result.groups.get("group-0")?.members).toEqual([thread("a"), thread("b")]);
    expect(threadGroupMembers(run, [...records.values()]).map((m) => m.contextId)).toEqual([
      "a",
      "b",
    ]);
  });

  it("leaves threads apart or without a group alone", () => {
    const text = "[a](t3-context://v1/thread/a) and [b](t3-context://v1/thread/b)";
    expect(collapseThreadGroupReferences(text, records, () => group).text).toBe(text);
    const adjacent = "[a](t3-context://v1/thread/a) [b](t3-context://v1/thread/b)";
    expect(collapseThreadGroupReferences(adjacent, records, () => null).text).toBe(adjacent);
  });
});
