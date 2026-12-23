import { describe, expect, it } from "vite-plus/test";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { formatThreadTitleContext, VOICE_MESSAGE } from "./threadTitleContext.ts";

describe("thread title context", () => {
  it.each([""])("keeps attachments without bootstrap text (%j)", (prefix) => {
    const attachments = [
      {
        type: "image" as const,
        id: ChatAttachmentId.make("diagram"),
        name: "diagram.png",
        mimeType: "image/png",
        sizeBytes: 10,
      },
    ];
    const text = prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT;
    expect(formatThreadTitleContext([{ role: "user", text, attachments }])).toEqual({
      message: "USER:\n[Attachments: diagram.png]",
      attachments,
    });
    expect(formatThreadTitleContext([{ role: "user", text }])).toEqual({
      message: "",
      attachments: [],
    });
  });

  it("names a recorded voice message instead of its file", () => {
    const file = (name: string) => ({
      type: "file" as const,
      id: ChatAttachmentId.make(name.replace(".wav", "")),
      name,
      mimeType: "audio/wav",
      sizeBytes: 155_528,
    });
    const attachments = [file("recording-1734300000000.wav"), file("interview.wav")];
    expect(formatThreadTitleContext([{ role: "user", text: "", attachments }]).message).toBe(
      `USER:\n[Attachments: ${VOICE_MESSAGE}, interview.wav]`,
    );
  });

  it("keeps a user's scope change despite long assistant output", () => {
    const scopeChange = `Focus on pairing expiry instead. Keep remote access working. ${"Spec detail. ".repeat(110)}`;
    const result = formatThreadTitleContext([
      { role: "user", text: "Review QR sharing" },
      { role: "assistant", text: "Old findings. ".repeat(2_000) },
      { role: "user", text: scopeChange },
      { role: "assistant", text: "Plan details. ".repeat(2_000) },
      { role: "assistant", text: "Review details. ".repeat(2_000) },
      { role: "assistant", text: "Implementation details. ".repeat(2_000) },
      {
        role: "user",
        text: "Delegated task task_1 reached a terminal state.",
        createdBy: "agent",
        creationSource: "server",
      },
      { role: "user", text: "/compact" },
      { role: "user", text: "Merge it when green." },
    ]);
    expect(result.message).not.toContain("Delegated task");
    expect(result.message).not.toContain("/compact");
    expect(
      formatThreadTitleContext([
        {
          role: "user",
          text: "Audit the reconnect backoff",
          createdBy: "agent",
          creationSource: "provider",
        },
      ]).message,
    ).toBe("USER:\nAudit the reconnect backoff");
    expect(result.message.length).toBeLessThanOrEqual(8_000);
    expect(result.message).toContain("USER:\nReview QR sharing");
    expect(result.message).toContain(`USER:\n${scopeChange.trim()}`);
    expect(result.message).toContain("USER:\nMerge it when green.");
    expect(result.message).toContain("ASSISTANT:\nImplementation details.");
  });

  it("keeps every request of a long run of detailed follow-ups", () => {
    const requests = Array.from(
      { length: 16 },
      (_, index) => `Request ${index}: ${"x".repeat(800)}`,
    );
    const result = formatThreadTitleContext([
      { role: "user", text: "Add a font picker" },
      ...requests.flatMap((text) => [
        { role: "user" as const, text },
        { role: "assistant" as const, text: "Done." },
      ]),
    ]);
    expect(result.message.length).toBeLessThanOrEqual(8_000);
    for (const index of requests.keys()) expect(result.message).toContain(`Request ${index}:`);
  });
});
