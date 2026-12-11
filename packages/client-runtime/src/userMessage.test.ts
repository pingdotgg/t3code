import { describe, expect, it } from "vite-plus/test";

import {
  ComposerContextId,
  GuestMessageId,
  ScheduledTaskId,
  USAGE_LIMIT_RESUME_TEXT,
} from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import type { M } from "gt-i18n";

import { resolveUserMessageFileCards, resolveUserMessagePresentation } from "./userMessage.ts";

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

  it("shows T3 Code's usage-limit resume prompt in the reader's language, not the agent's English", () => {
    const resume = {
      role: "user",
      createdBy: "agent" as const,
      creationSource: "server" as const,
      text: USAGE_LIMIT_RESUME_TEXT,
    };
    expect(resolveUserMessagePresentation(resume)).toEqual({
      text: USAGE_LIMIT_RESUME_TEXT,
      attribution: "t3code",
      scheduledTaskId: undefined,
    });
    const german = ((message, options) => {
      const english = mFallback(message, options);
      return english === USAGE_LIMIT_RESUME_TEXT
        ? "Mach da weiter, wo du aufgehört hast."
        : english;
    }) as M;
    expect(resolveUserMessagePresentation(resume, german)).toMatchObject({
      text: "Mach da weiter, wo du aufgehört hast.",
      attribution: "t3code",
    });
    for (const sender of [
      { createdBy: "user" as const },
      { createdBy: "user" as const, creationSource: "server" as const },
      { createdBy: "agent" as const, creationSource: "mcp" as const },
    ]) {
      expect(
        resolveUserMessagePresentation(
          { role: "user", ...sender, text: USAGE_LIMIT_RESUME_TEXT },
          german,
        ).text,
      ).toBe(USAGE_LIMIT_RESUME_TEXT);
    }
    expect(
      resolveUserMessagePresentation(
        { ...resume, scheduledTaskId: ScheduledTaskId.make("task:resume") },
        german,
      ),
    ).toEqual({
      text: USAGE_LIMIT_RESUME_TEXT,
      attribution: "automation",
      scheduledTaskId: "task:resume",
    });
  });
});
