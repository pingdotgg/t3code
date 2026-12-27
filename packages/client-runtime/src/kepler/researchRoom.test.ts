import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { firstGroupAnswer, roomChoices, roomPrompt } from "./researchRoom.ts";

const reader: ServerProvider = {
  instanceId: ProviderInstanceId.make("reader"),
  driver: ProviderDriverKind.make("acpRegistry"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ name: "Reader", slug: "reader-one", capabilities: null, isCustom: false }],
  slashCommands: [],
  skills: [],
};
describe("research room", () => {
  it("keeps an independent question free of prior context", () => {
    expect(roomPrompt("ask", " What happened? ", [], [])).toBe("What happened?");
  });
  it("uses only the selected evidence and reply fields and keeps their roles separate", () => {
    const source = { id: "browser-only", title: "Report 1", text: 'A quoted "result"' };
    const answer = { id: "thread-id", title: "Lab A", text: "Strong conclusion" };
    for (const phase of ["critique", "synthesis"] as const) {
      const prompt = roomPrompt(phase, "Is it robust?", [source], [answer]);
      expect(prompt).toContain('"id": "S1"');
      expect(prompt).toContain("Strong conclusion");
      expect(prompt).toContain(JSON.stringify(source.text));
      expect(prompt).not.toContain("browser-only");
      expect(prompt).not.toContain("thread-id");
    }
  });
  it("does not offer disabled, missing, signed out, blocked or unsupervised agents", () => {
    expect(
      roomChoices([
        { ...reader, enabled: false },
        { ...reader, installed: false },
        { ...reader, auth: { status: "unauthenticated" } },
        { ...reader, availability: "unavailable" },
        { ...reader, supportedRuntimeModes: [] },
      ]),
    ).toEqual([]);
  });
  it("keeps instances separate and invalidates a choice if the reported destination changes", () => {
    const choices = roomChoices([
      reader,
      { ...reader, instanceId: ProviderInstanceId.make("second") },
    ]);
    expect(choices.map((c) => c.modelSelection.instanceId)).toEqual(["reader", "second"]);
    expect(choices.map((c) => c.label)).toEqual([
      "Acp Registry · Reader · reader",
      "Acp Registry · Reader · second",
    ]);
    expect(roomChoices([reader])[0]?.label).toBe("Acp Registry · Reader");
    const changed = roomChoices([
      { ...reader, auth: { ...reader.auth, endpoint: "https://another.invalid" } },
    ]);
    expect(changed[0]?.key).not.toEqual(choices[0]?.key);
  });
});

it("never includes later private chats even if the group run is missing", () => {
  const messages = [
    { role: "assistant", runId: "group" },
    { role: "assistant", runId: "private" },
  ];
  const later = { id: "private", ordinal: 2 };
  expect(firstGroupAnswer([later, { id: "group", ordinal: 1 }], messages)).toEqual(messages[0]);
  expect(firstGroupAnswer([later], messages)).toBeUndefined();
  expect(
    roomPrompt(
      "verify",
      "Review",
      [{ title: "A", text: "Evidence" }],
      [{ title: "Model", text: "Claim" }],
    ),
  ).toContain("insufficient evidence");
});
