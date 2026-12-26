import type { AuthPairingLink } from "@t3tools/contracts/auth";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { connectDeviceApprovalPrompts, createApprovalPromptQueue } from "./connectDeviceApproval";

const link = (id: string, createdAtMs: number, request?: AuthPairingLink["connectDeviceRequest"]) =>
  ({
    id,
    scopes: [],
    subject: "cloud-connect",
    createdAt: DateTime.makeUnsafe(createdAtMs),
    expiresAt: DateTime.makeUnsafe(createdAtMs + 600_000),
    ...(request ? { connectDeviceRequest: request } : {}),
  }) as unknown as AuthPairingLink;

describe("connectDeviceApprovalPrompts", () => {
  it("prompts once per waiting device, oldest first, and skips ordinary pairing links", () => {
    const pairingLinks = [
      link("newer", 2_000, { verificationCode: "WXYZ-2345" }),
      link("plain", 500),
      link("older", 1_000, {
        verificationCode: "ABCD-EFGH",
        client: { deviceType: "desktop", browser: "Chrome", os: "macOS" },
      }),
    ];

    const prompts = connectDeviceApprovalPrompts({
      environmentLabel: "Mac mini",
      pairingLinks,
      shownIds: new Set(["newer"]),
    });

    expect(prompts.map((prompt) => prompt.pairingLinkId)).toEqual(["older"]);
    expect(prompts[0]?.message).toContain("Chrome on macOS wants to connect to Mac mini");
    expect(prompts[0]?.message).toContain("ABCD-EFGH");
  });
});

describe("createApprovalPromptQueue", () => {
  it("shows one prompt at a time and offers a failed one again before the rest", () => {
    const shown: string[] = [];
    const answers: Array<(outcome: "done" | "retry" | "later") => void> = [];
    const queue = createApprovalPromptQueue<{ pairingLinkId: string }>((prompt, answer) => {
      shown.push(prompt.pairingLinkId);
      answers.push(answer);
    });

    queue.offer([{ pairingLinkId: "a" }, { pairingLinkId: "b" }]);
    queue.offer([{ pairingLinkId: "a" }]);
    expect(shown).toEqual(["a"]);

    answers.at(-1)!("retry");
    expect(shown).toEqual(["a", "a"]);
    answers.at(-1)!("done");
    expect(shown).toEqual(["a", "a", "b"]);
  });

  it("opens a request again on demand, and never beside the prompt on screen", () => {
    const shown: string[] = [];
    const answers: Array<(outcome: "done" | "retry" | "later") => void> = [];
    const queue = createApprovalPromptQueue<{ pairingLinkId: string }>((prompt, answer) => {
      shown.push(prompt.pairingLinkId);
      answers.push(answer);
    });
    queue.offer([{ pairingLinkId: "a" }, { pairingLinkId: "b" }, { pairingLinkId: "c" }]);
    queue.open({ pairingLinkId: "a" });
    queue.open({ pairingLinkId: "c" });
    expect(shown).toEqual(["a"]);

    answers.at(-1)!("later");
    expect(shown).toEqual(["a"]);
    queue.open({ pairingLinkId: "a" });
    answers.at(-1)!("done");
    answers.at(-1)!("done");
    answers.at(-1)!("done");
    expect(shown).toEqual(["a", "a", "c", "b"]);
  });
});
