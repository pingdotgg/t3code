import { describe, expect, it } from "vite-plus/test";

import { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";

import {
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
  splitUserMessageFileQuotes,
  withoutVoiceReferences,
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

it("lifts recordings and quoted file lines out of a code block", () => {
  const fenced = (link: string) => `Look\n\`\`\`\n${link}\n\`\`\``;
  const voice = {
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("voice"),
    label: "Voice",
    attachmentId: "voice",
    name: "recording-1790000000000-3000ms.m4a",
    mimeType: "audio/mp4",
    sizeBytes: 10,
  };
  expect(
    withoutVoiceReferences(
      fenced("[voice](t3-context://v1/file/voice)"),
      { version: 1, records: [voice] },
      [{ id: "voice" }],
    ),
  ).toBe(fenced(""));

  const quote = {
    version: 1 as const,
    kind: "review-comment" as const,
    contextId: ComposerContextId.make("quote"),
    label: "notes.md:L5",
    sectionId: "file:notes.md",
    sectionTitle: "File comment",
    filePath: "notes.md",
    startIndex: 4,
    endIndex: 4,
    rangeLabel: "L5",
    text: "",
    diff: "retry twice",
  };
  const split = splitUserMessageFileQuotes(
    fenced("[notes.md:L5](t3-context://v1/review-comment/quote)"),
    [quote],
  );
  expect(split.text).toBe(fenced(""));
  expect(split.quotes.map(({ record }) => record.contextId)).toEqual(["quote"]);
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
