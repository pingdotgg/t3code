import { describe, expect, it } from "vite-plus/test";

import { ComposerContextId, GuestMessageId } from "@t3tools/contracts";

import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import {
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
  stripMessageMarker,
  voiceMessagePrefix,
  withMessageAuthor,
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

  it("hides who dictated a message from people", () => {
    const text = `${voiceMessagePrefix("Nils")}Bitte die Tests ergaenzen`;
    expect(text).toBe("[Voice message from Nils]\n\nBitte die Tests ergaenzen");
    // The voice service sends through the CLI as an agent; the server vouches for seen dictation.
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "agent",
        markerFromSender: true,
        text,
      }),
    ).toEqual({
      text: "Bitte die Tests ergaenzen",
      attribution: null,
      scheduledTaskId: undefined,
      voice: true,
      author: "Nils",
    });
    expect(resolveUserMessagePresentation({ role: "user", createdBy: "agent", text })).toEqual({
      text,
      attribution: "agent",
      scheduledTaskId: undefined,
    });
    expect(stripMessageMarker(text)).toBe("Bitte die Tests ergaenzen");
  });

  it("names who typed a message for the agent and hides the marker from people", () => {
    const text = withMessageAuthor("Bitte deployen", " Gerrit\n");
    expect(text).toBe("[Message from Gerrit]\n\nBitte deployen");
    expect(resolveUserMessagePresentation({ role: "user", createdBy: "user", text })).toEqual({
      text: "Bitte deployen",
      attribution: null,
      scheduledTaskId: undefined,
      author: "Gerrit",
    });
    expect(withMessageAuthor(text, "gerrit")).toBe(text);
    expect(withMessageAuthor(voiceMessagePrefix("Nils"), "Nils")).toBe(voiceMessagePrefix("Nils"));
    expect(withMessageAuthor(voiceMessagePrefix(), "Nils")).toBe(voiceMessagePrefix());
    expect(withMessageAuthor("Bitte deployen", "  ")).toBe("Bitte deployen");
    expect(withMessageAuthor("/compact", "Nils")).toBe("/compact");
    expect(
      resolveUserMessagePresentation({
        role: "user",
        text: withMessageAuthor(ATTACHMENT_ONLY_BOOTSTRAP_PROMPT, "Nils"),
      }),
    ).toEqual({ text: "", attribution: null, scheduledTaskId: undefined, author: "Nils" });
  });

  it("defuses a typed or pasted marker naming someone else", () => {
    expect(withMessageAuthor("[Message from Gerrit]\n\nBitte deployen", "Nils")).toBe(
      "[Message from Nils]\n\n[Unverified: Message from Gerrit]\n\nBitte deployen",
    );
    expect(withMessageAuthor(voiceMessagePrefix("Nils"), "Gerrit")).toBe(
      "[Message from Gerrit]\n\n[Unverified: Voice message from Nils]\n\n",
    );
    const unsigned = withMessageAuthor("[Message from Gerrit]\n\nBitte deployen", undefined);
    expect(unsigned).toBe("[Unverified: Message from Gerrit]\n\nBitte deployen");
    expect(
      resolveUserMessagePresentation({ role: "user", createdBy: "user", text: unsigned }).author,
    ).toBeUndefined();
  });

  it("keeps a message that only mentions the marker", () => {
    const text = "[Voice message from Nils] steht jetzt am Anfang";
    expect(stripMessageMarker(text)).toBe(text);
    expect(resolveUserMessagePresentation({ role: "user", createdBy: "user", text }).voice).toBe(
      undefined,
    );
  });

  it("shows a dictated message as the user's only when a person or the server vouches for it", () => {
    const text = "[Voice message]\n\nBitte die Tests ergaenzen";
    const voice = {
      text: "Bitte die Tests ergaenzen",
      attribution: null,
      scheduledTaskId: undefined,
      voice: true,
    };
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "agent",
        markerFromSender: true,
        text,
      }),
    ).toEqual(voice);
    expect(resolveUserMessagePresentation({ role: "user", createdBy: "user", text })).toEqual(
      voice,
    );
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "agent",
        senderThreadId: "thread",
        text,
      }),
    ).toEqual({ text, attribution: "agent", scheduledTaskId: undefined });
    // A marker the server wrote for the sender thread's author names that person.
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "agent",
        senderThreadId: "thread",
        markerFromSender: true,
        text,
      }),
    ).toEqual(voice);
  });

  it("shows a thread resumed from a lost host as a host switch, with the handoff folded under it", () => {
    const text =
      "[Resumed: gerrit-pc stopped answering]\n\nThis thread ran on gerrit-pc. It continues here.";
    const env = "4ad55cd7-9ddf-46b4-9627-32da1329e188";
    expect(
      resolveUserMessagePresentation({
        id: `cluster-resume-message:${env}:thread-1`,
        role: "user",
        text,
        createdBy: "system",
      }),
    ).toEqual({
      text: "This thread ran on gerrit-pc. It continues here.",
      attribution: "host-switch",
      scheduledTaskId: undefined,
      hostSwitch: { fromLabel: "gerrit-pc", fromEnvironmentId: env, fromThreadId: "thread-1" },
    });
    // Resumes from before the id named the environment.
    expect(
      resolveUserMessagePresentation({ id: "cluster-resume-message:thread-1", role: "user", text })
        .hostSwitch,
    ).toEqual({ fromLabel: "gerrit-pc", fromEnvironmentId: null, fromThreadId: "thread-1" });
    // The same words from a person or under another id stay a message.
    expect(
      resolveUserMessagePresentation({ id: "message-1", role: "user", text }).attribution,
    ).toBe(null);
  });
});
